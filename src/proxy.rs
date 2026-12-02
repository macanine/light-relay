use std::{
    borrow::Cow,
    collections::HashSet,
    sync::{Arc, Weak},
    time::{Duration, Instant},
};

use axum::{
    body::{to_bytes, Body, Bytes},
    extract::{Request, State},
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Json,
};
use bytes::BytesMut;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::{
    limits, now,
    protocol::{self, Frame, Frames},
    provider,
    routing::{self, Outcome},
    types::{
        request_cost, AccessKey, Api, Channel, ModelRoute, Provider, Settings, Snapshot,
        UpstreamAccount,
    },
    App, Write,
};

const MAX_JSON_RESPONSE: usize = 32 * 1024 * 1024;
const MAX_ERROR_RESPONSE: usize = 128 * 1024;
const RESPONSE_TTL: i64 = 30 * 86400;
const STREAM_IDLE: Duration = Duration::from_secs(45);

/// Who is calling the forwarding path; recorded in the request log as `origin`.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum Origin {
    /// OpenAI-compatible clients authenticating with a gateway key.
    OpenAi,
    /// Anthropic Messages clients, translated to Chat Completions by `anthropic`.
    Anthropic,
    /// The admin console playground, already authenticated by the admin session.
    Playground,
}

impl Origin {
    fn label(self) -> &'static str {
        match self {
            Self::OpenAi => "openai",
            Self::Anthropic => "anthropic",
            Self::Playground => "playground",
        }
    }
}

/// Key id recorded for console playground requests, which use no gateway key.
pub(crate) const PLAYGROUND_KEY_ID: &str = "playground";

pub(crate) async fn chat(State(app): State<Arc<App>>, request: Request) -> Response {
    forward(app, request, Api::Chat, Origin::OpenAi).await
}

pub(crate) async fn responses(State(app): State<Arc<App>>, request: Request) -> Response {
    forward(app, request, Api::Responses, Origin::OpenAi).await
}

/// Whether the headers carry a valid, unexpired gateway key.
pub(crate) fn authenticated(app: &App, headers: &HeaderMap) -> bool {
    let snapshot = app.snapshot.load();
    access_key(app, &snapshot, headers).is_some_and(|key| key.expires_at.is_none_or(|at| at > now()))
}

fn access_key<'a>(app: &App, snapshot: &'a Snapshot, headers: &HeaderMap) -> Option<&'a AccessKey> {
    // OpenAI clients send `Authorization: Bearer`, Anthropic clients send `x-api-key`.
    let key = match headers.get(header::AUTHORIZATION) {
        Some(auth) => {
            let (scheme, key) = auth.to_str().ok()?.split_once(' ')?;
            scheme.eq_ignore_ascii_case("bearer").then_some(key)?
        }
        None => headers.get("x-api-key")?.to_str().ok()?,
    };
    if key.len() != 46 || !key.starts_with("lr_") {
        return None;
    }
    let digest = app.crypto.digest(key);
    snapshot
        .keys
        .iter()
        .find(|entry| app.crypto.matches(&entry.digest, &digest))
        .filter(|entry| entry.enabled)
}

fn model_allowed(credential: &AccessKey, model: &str) -> bool {
    credential.models.is_empty() || credential.models.iter().any(|name| name == model)
}

pub(crate) async fn models(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let snapshot = app.snapshot.load();
    let Some(key) = access_key(&app, &snapshot, &headers)
        .filter(|key| key.expires_at.is_none_or(|at| at > now()))
    else {
        return unauthorized();
    };
    let mut names = std::collections::BTreeSet::new();
    for route in snapshot.routes.iter().filter(|route| route.enabled && key.allows_channel(&route.channel_id)) {
        let Some(channel) = snapshot
            .channels
            .iter()
            .find(|channel| channel.id == route.channel_id && channel.enabled)
        else {
            continue;
        };
        if let Some(prefix) = route.model.strip_suffix('*') {
            if let Some(upstream) = route.upstream_model.strip_suffix('*') {
                names.extend(
                    channel
                        .catalog
                        .iter()
                        .filter_map(|model| model["id"].as_str()?.strip_prefix(upstream))
                        .map(|suffix| format!("{prefix}{suffix}")),
                );
            }
        } else if route.apis.iter().any(|api| {
            provider::endpoint(channel, *api, &route.upstream_model, app.allow_http).is_ok()
        }) {
            names.insert(route.model.clone());
        }
    }
    let data: Vec<Value> = names
        .into_iter()
        .filter(|model| model_allowed(key, model))
        .map(|model| json!({"id":model,"object":"model","created":0,"owned_by":"light-relay"}))
        .collect();
    Json(json!({"object":"list","data":data})).into_response()
}

fn error(status: StatusCode, code: &str, message: &str, param: Option<&str>) -> Response {
    let kind = match status {
        StatusCode::UNAUTHORIZED => "authentication_error",
        StatusCode::TOO_MANY_REQUESTS => "rate_limit_error",
        status if status.is_client_error() => "invalid_request_error",
        _ => "server_error",
    };
    (
        status,
        Json(json!({"error":{"message":message,"type":kind,"param":param,"code":code}})),
    )
        .into_response()
}

fn unauthorized() -> Response {
    error(
        StatusCode::UNAUTHORIZED,
        "invalid_api_key",
        "A valid gateway Bearer API key is required",
        None,
    )
}

struct Audit {
    app: Arc<App>,
    started: Instant,
    id: String,
    status: StatusCode,
    outcome: &'static str,
    detail: Value,
}

impl Audit {
    fn set(&mut self, status: StatusCode, outcome: &'static str, error: Option<&str>) {
        self.status = status;
        self.outcome = outcome;
        self.detail["error"] = json!(error);
    }

    fn stop(
        &mut self,
        status: StatusCode,
        code: &str,
        message: &str,
        param: Option<&str>,
    ) -> Response {
        self.set(status, "failed", Some(code));
        error(status, code, message, param)
    }

    #[allow(clippy::too_many_arguments)]
    fn attempt(
        &mut self,
        channel: &Channel,
        account: UpstreamAccount<'_>,
        upstream_model: &str,
        status: Option<StatusCode>,
        reason: &str,
        ambiguous: bool,
        elapsed: Duration,
    ) {
        let attempts = self.detail["attempts"]
            .as_array_mut()
            .expect("attempts initialized as an array");
        attempts.push(json!({"channel_id":channel.id,"upstream_key_id":account.id,"provider":channel.provider,"upstream_model":upstream_model,
            "status":status.map(|status|status.as_u16()),"reason":reason,"possibly_billed":ambiguous,"elapsed_ms":ms(elapsed)}));
        let attempts = attempts.len();
        self.detail["retries"] = json!(attempts - 1);
        self.detail["failover"] = json!(attempts > 1);
    }
}

impl Drop for Audit {
    fn drop(&mut self) {
        // Price at request time so later price-table edits never rewrite historical spend.
        if self.detail["usage"].is_object() {
            let snapshot = self.app.snapshot.load();
            let model = self.detail["model"].as_str().unwrap_or_default();
            if let Some((cost, source)) =
                request_cost(&snapshot.settings.model_prices, model, &self.detail["usage"])
            {
                self.detail["cost_usd"] = json!(cost);
                self.detail["cost_source"] = json!(source);
            }
        }
        self.detail["status"] = json!(self.status.as_u16());
        self.detail["outcome"] = json!(self.outcome);
        self.detail["elapsed_ms"] = json!(ms(self.started.elapsed()));
        self.app.emit(&self.id, "finished", self.detail["channel_id"].as_str(), json!({"outcome":self.outcome,"status":self.status.as_u16(),"elapsed_ms":self.detail["elapsed_ms"],"error":self.detail["error"]}));
        // Logging is best effort: a saturated writer must never turn into rejected traffic.
        if self
            .app
            .audit
            .try_send(Write::Log(std::mem::take(&mut self.detail)))
            .is_err()
        {
            tracing::warn!(request_id = %self.id, "request log queue is full; dropping log");
        }
    }
}

fn ms(elapsed: Duration) -> f64 {
    elapsed.as_secs_f64() * 1000.0
}

fn session(headers: &HeaderMap, body: &Value) -> Option<(&'static str, String)> {
    [
        (
            "conversation",
            body["conversation"]
                .as_str()
                .or_else(|| body["conversation"]["id"].as_str()),
        ),
        (
            "previous_response_id",
            body["previous_response_id"].as_str(),
        ),
        ("prompt_cache_key", body["prompt_cache_key"].as_str()),
        ("metadata", body["metadata"]["session_id"].as_str()),
        (
            "x-session-id",
            headers.get("x-session-id").and_then(|v| v.to_str().ok()),
        ),
        (
            "x-opencode-session",
            headers
                .get("x-opencode-session")
                .and_then(|v| v.to_str().ok()),
        ),
    ]
    .into_iter()
    .find_map(|(source, value)| {
        value
            .filter(|value| !value.is_empty() && value.len() <= 512)
            .map(|value| (source, value.to_owned()))
    })
}

fn resource_digest(app: &App, key: &str, kind: &str, id: &str) -> String {
    app.crypto
        .digest(&json!(["resource", key, kind, id]).to_string())
}

fn resources(api: Api, body: &Value) -> Vec<(&'static str, &str)> {
    let mut refs = Vec::new();
    if api == Api::Responses {
        if let Some(id) = body["previous_response_id"].as_str() {
            refs.push(("response", id));
        }
        if let Some(id) = body["conversation"]
            .as_str()
            .or_else(|| body["conversation"]["id"].as_str())
        {
            refs.push(("conversation", id));
        }
        if let Some(id) = body["prompt_cache_options"]["comparison_response_id"].as_str() {
            refs.push(("response", id));
        }
        if let Some(id) = body["prompt"]["id"].as_str() {
            refs.push(("prompt", id));
        }
    }
    fn collect<'a>(value: &'a Value, refs: &mut Vec<(&'static str, &'a str)>) {
        if let Some(items) = value.as_array() {
            for item in items {
                collect(item, refs);
            }
        } else if let Some(object) = value.as_object() {
            if let Some(id) = value["file_id"].as_str() {
                refs.push(("file", id));
            }
            if let Some(id) = value["container_id"]
                .as_str()
                .or_else(|| value["container"].as_str())
            {
                refs.push(("container", id));
            }
            if let Some(ids) = value["vector_store_ids"].as_array() {
                refs.extend(
                    ids.iter()
                        .filter_map(Value::as_str)
                        .map(|id| ("vector_store", id)),
                );
            }
            if value["type"] == "item_reference" {
                if let Some(id) = value["id"].as_str() {
                    refs.push(("item", id));
                }
            }
            if value["role"] == "assistant" {
                if let Some(id) = value["audio"]["id"].as_str() {
                    refs.push(("audio", id));
                }
            }
            for (name, child) in object {
                if !matches!(
                    name.as_str(),
                    "parameters" | "schema" | "properties" | "metadata" | "arguments"
                ) {
                    collect(child, refs);
                }
            }
        }
    }
    for key in ["input", "instructions", "tools", "messages"] {
        collect(&body[key], &mut refs);
    }
    refs.sort_unstable();
    refs.dedup();
    refs
}

async fn bind_response(
    app: &App,
    key: &str,
    channel: &Channel,
    account: UpstreamAccount<'_>,
    payload: &Value,
    store_response: bool,
) -> anyhow::Result<()> {
    if !store_response || channel.provider == Provider::Deepseek {
        return Ok(());
    }
    if let Some(id) = payload["id"].as_str() {
        let digest = resource_digest(app, key, "response", id);
        tokio::time::timeout(
            Duration::from_secs(2),
            app.store.put_affinity(
                "resource",
                &digest,
                &account.binding(),
                now() + RESPONSE_TTL,
            ),
        )
        .await
        .map_err(|_| anyhow::anyhow!("response binding timed out"))??;
    }
    Ok(())
}

pub(crate) async fn forward(app: Arc<App>, request: Request, api: Api, origin: Origin) -> Response {
    let started = Instant::now();
    let snapshot = app.snapshot.load_full();
    // The playground acts with full scope; the admin session guarding it was checked by the caller.
    let playground = AccessKey {
        id: PLAYGROUND_KEY_ID.into(),
        digest: String::new(),
        name: "Playground".into(),
        enabled: true,
        models: Vec::new(),
        channel_ids: Vec::new(),
        created_at: 0,
        expires_at: None,
        monthly_budget_usd: None,
        rpm_limit: None,
        ip_allowlist: Vec::new(),
    };
    let credential = if origin == Origin::Playground {
        &playground
    } else {
        let Some(credential) = access_key(&app, &snapshot, request.headers()) else {
            return unauthorized();
        };
        credential
    };
    let key_id = credential.id.clone();
    let Ok(admission) = app.request_budget.clone().try_acquire_owned() else {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "gateway_busy",
            "Gateway request capacity is exhausted",
            None,
        );
    };
    let id = Uuid::new_v4().to_string();
    let mut audit = Audit {
        app: app.clone(),
        id: id.clone(),
        started,
        status: StatusCode::from_u16(499).expect("valid status"),
        outcome: "cancelled",
        detail: json!({
            "id":id,"request_id":id,"at":now(),"api":api,"key_id":key_id,"attempts":[],"retries":0,"failover":false,"affinity":false,"prefix_depth":0,
        }),
    };
    app.emit(&id, "received", None, json!({"api":api}));
    let (parts, request_body) = request.into_parts();
    audit.detail["origin"] = json!(origin.label());
    let ip = limits::client_ip(&parts.headers, &parts.extensions, app.trust_proxy_headers);
    if origin != Origin::Playground {
        if let Err(rejection) = app.limits.admit(credential, ip) {
            return reject_key(&mut audit, rejection);
        }
    }
    if parts
        .headers
        .get(header::CONTENT_ENCODING)
        .is_some_and(|v| v != "identity")
    {
        return audit.stop(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_content_encoding",
            "Send JSON with identity content encoding",
            None,
        );
    }
    let raw = match tokio::time::timeout(
        Duration::from_secs(30),
        to_bytes(request_body, app.body_limit),
    )
    .await
    {
        Ok(Ok(raw)) => raw,
        Ok(Err(_)) => {
            return audit.stop(
                StatusCode::PAYLOAD_TOO_LARGE,
                "body_limit",
                "Request could not be read within the JSON body limit",
                None,
            )
        }
        Err(_) => {
            return audit.stop(
                StatusCode::REQUEST_TIMEOUT,
                "request_body_timeout",
                "Request body timed out",
                None,
            )
        }
    };
    let routed = Instant::now();
    audit.detail["request_body_ms"] = json!(ms(routed.duration_since(started)));
    let body = match protocol::parse_request(&raw) {
        Ok(value) => value,
        Err(_) => {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "invalid_json",
                "Expected a valid JSON object",
                None,
            )
        }
    };
    let Some(model) = body["model"]
        .as_str()
        .filter(|value| !value.is_empty() && value.len() <= 512)
    else {
        return audit.stop(
            StatusCode::BAD_REQUEST,
            "model_required",
            "An explicit public model ID is required",
            Some("model"),
        );
    };
    let model = model.to_owned();
    audit.detail["model"] = json!(model);
    if !model_allowed(credential, &model) {
        return audit.stop(
            StatusCode::FORBIDDEN,
            "model_forbidden",
            "This key is not authorized for the requested model",
            Some("model"),
        );
    }
    if api == Api::Responses && body["background"] == true {
        return audit.stop(
            StatusCode::BAD_REQUEST,
            "unsupported_parameter",
            "Background mode requires a retrieve/cancel API",
            Some("background"),
        );
    }
    if api == Api::Responses
        && !body["conversation"].is_null()
        && !body["previous_response_id"].is_null()
    {
        return audit.stop(
            StatusCode::BAD_REQUEST,
            "conflicting_parameters",
            "Choose conversation or previous_response_id",
            Some("conversation"),
        );
    }
    let stream = match body.get("stream") {
        None | Some(Value::Null | Value::Bool(false)) => false,
        Some(Value::Bool(true)) => true,
        _ => {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "invalid_parameter",
                "stream must be a boolean or null",
                Some("stream"),
            )
        }
    };
    let store_response = api == Api::Responses && body["store"].as_bool().unwrap_or(true);
    let mapped = app.runtime.matching_routes(&snapshot, &model, api);
    app.emit(
        &id,
        "model_mapped",
        None,
        json!({"model":model,"candidate_count":mapped.len(),"config_version":snapshot.version}),
    );
    if mapped.is_empty() {
        return audit.stop(
            StatusCode::NOT_FOUND,
            "model_not_found",
            "No route is configured for the requested model and API",
            Some("model"),
        );
    }
    let refs = resources(api, &body);
    if refs.len() > 64 {
        return audit.stop(
            StatusCode::BAD_REQUEST,
            "too_many_resources",
            "Too many distinct upstream resource references",
            None,
        );
    }
    let digests: Vec<String> = refs
        .iter()
        .map(|(kind, resource)| resource_digest(&app, &key_id, kind, resource))
        .collect();
    let mut bindings = match tokio::time::timeout(
        Duration::from_secs(2),
        app.store.affinity_many("resource", &digests),
    )
    .await
    {
        Ok(Ok(bindings)) => bindings,
        _ => {
            return audit.stop(
                StatusCode::SERVICE_UNAVAILABLE,
                "binding_unavailable",
                "The resource binding store is temporarily unavailable",
                None,
            )
        }
    };
    let mut hard: Option<UpstreamAccount<'_>> = None;
    for ((kind, _), digest) in refs.iter().zip(&digests) {
        let Some(binding) = bindings.remove(digest) else {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "resource_not_bound",
                "The upstream resource has no registered account binding",
                Some(kind),
            );
        };
        let account = (|| {
            let channel_id = binding["channel_id"].as_str()?;
            let account_id = binding["upstream_key_id"].as_str().unwrap_or(channel_id);
            let channel = snapshot.channels.iter().find(|channel| channel.id == channel_id)?;
            channel.account(account_id).filter(|account| {
                binding["generation"].as_str() == Some(account.generation)
            })
        })();
        let Some(account) = account else {
            return audit.stop(
                StatusCode::SERVICE_UNAVAILABLE,
                "bound_channel_unavailable",
                "The account that owns this resource is unavailable",
                Some(kind),
            );
        };
        if !credential.allows_channel(account.channel_id) {
            return audit.stop(
                StatusCode::FORBIDDEN,
                "bound_channel_forbidden",
                "The account that owns this resource is outside this key's channel scope",
                Some(kind),
            );
        }
        if hard.is_some_and(|existing| existing.id != account.id) {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "resource_scope_conflict",
                "Referenced resources belong to different upstream accounts",
                Some(kind),
            );
        }
        hard = Some(account);
    }
    let soft = session(&parts.headers, &body);
    let session_digest = soft.as_ref().map(|(source, value)| {
        app.crypto
            .digest(&json!(["session", key_id, model, api, source, value]).to_string())
    });
    audit.detail["session_digest"] = json!(session_digest);
    let settings = &snapshot.settings;
    let preferred = if settings.affinity && hard.is_none() {
        if let Some(session) = &session_digest {
            app.runtime.preferred(&app.store, session).await
        } else {
            None
        }
    } else {
        None
    };
    let preferred_token = preferred.as_ref().map(|value| value.0.as_str());
    let bound_channel = hard.map(|account| account.channel_id);
    app.emit(&id,"session_identified", bound_channel, json!({"present":session_digest.is_some(),"bound":preferred.is_some(),"hard_bound":hard.is_some()}));
    let prefix = if settings.prefix && hard.is_none() {
        let scope = json!([key_id, model]).to_string();
        app.runtime.prefix(&app.crypto, &scope, api, &body)
    } else {
        Vec::new()
    };
    let mut unsupported = None;
    let mut enabled = 0;
    let mut eligible = Vec::new();
    for route in mapped {
        if !credential.allows_channel(&route.channel_id) {
            continue;
        }
        let Some(channel) = snapshot.channels.iter().find(|channel| {
            channel.id == route.channel_id
                && channel.enabled
                && bound_channel.is_none_or(|id| id == channel.id)
        }) else {
            continue;
        };
        enabled += 1;
        let upstream = routing::upstream_model(route, &model);
        match provider::supports(channel, api, &upstream, &body) {
            Ok(()) if provider::endpoint(channel, api, &upstream, app.allow_http).is_ok() => {
                eligible.push(route)
            }
            Err(field) => {
                unsupported.get_or_insert(field);
            }
            _ => {}
        }
    }
    app.emit(
        &id,
        "candidates_filtered",
        bound_channel,
        json!({"eligible":eligible.len(),"enabled":enabled}),
    );
    if eligible.is_empty() {
        if let Some(field) = unsupported {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "unsupported_parameter",
                "No eligible route supports the requested capability",
                Some(&field),
            );
        }
        return audit.stop(
            StatusCode::SERVICE_UNAVAILABLE,
            "no_channel",
            "No eligible upstream channel is available",
            None,
        );
    }
    let cache_retention = provider::CacheRetention::from_request(api, &body);
    drop(body);
    let max_attempts = if settings.failover {
        settings.max_attempts.clamp(1, 8)
    } else {
        1
    };
    let outer_deadline = routed + Duration::from_secs(600);
    let mut failover = Failover::default();
    for attempt in 0..max_attempts {
        if Instant::now() >= outer_deadline {
            break;
        }
        // A config reload can revoke the chosen account mid-request; skipping it must not use up
        // an attempt, otherwise a single-attempt request would fail with `no_channel`.
        let selection = loop {
            let Some(selection) = app.runtime.select(
                &snapshot,
                &model,
                api,
                &eligible,
                preferred_token,
                hard.map(|account| account.id),
                &prefix,
                &failover.excluded,
            ) else {
                break None;
            };
            let account = selection.channel.account_at(selection.account_index);
            if still_authorized(&app, (origin != Origin::Playground).then_some(key_id.as_str()), &model, selection.channel, account) {
                break Some(selection);
            }
            failover.excluded.insert(account.id.to_owned());
        };
        let Some(selection) = selection else {
            break;
        };
        let channel = selection.channel;
        let account = channel.account_at(selection.account_index);
        let upstream_model = routing::upstream_model(selection.route, &model).into_owned();
        let can_retry = hard.is_none() && attempt + 1 < max_attempts;
        let actual_prefix = selection.prefix_depth;
        let applied_affinity = selection.affinity;
        audit.detail["channel_id"] = json!(channel.id);
        audit.detail["upstream_key_id"] = json!(account.id);
        audit.detail["provider"] = json!(channel.provider);
        audit.detail["upstream_model"] = json!(upstream_model);
        audit.detail["prefix_depth"] = json!(actual_prefix);
        audit.detail["affinity"] = json!(applied_affinity);
        if let Some((channel_index, account_index, reason)) = failover.previous {
            let from = &snapshot.channels[channel_index];
            app.emit(
                &id,
                "failover",
                Some(&channel.id),
                json!({"from":from.id,"from_upstream_key_id":from.account_at(account_index).id,"upstream_key_id":account.id,"attempt":attempt+1,"reason":reason}),
            );
        }
        app.emit(
            &id,
            "prefix_matched",
            Some(&channel.id),
            json!({"depth":actual_prefix,"affinity":applied_affinity}),
        );
        app.emit(&id,"channel_selected",Some(&channel.id),json!({"model":model,"upstream_model":upstream_model,"upstream_key_id":account.id,"attempt":attempt+1,"affinity":applied_affinity,"reason":selection.reason,"priority":selection.priority,"degraded":selection.degraded,"effective_weight":selection.effective_weight,"tier_size":selection.tier_size,"excluded":failover.excluded.len()}));
        let start = Instant::now();
        let endpoint = match provider::endpoint(channel, api, &upstream_model, app.allow_http) {
            Ok(endpoint) => endpoint,
            Err(_) => {
                return audit.stop(
                    StatusCode::BAD_GATEWAY,
                    "endpoint_unavailable",
                    "Upstream endpoint is unavailable",
                    None,
                )
            }
        };
        let client = match app.clients.client(channel) {
            Ok(client) => client,
            Err(_) => {
                return audit.stop(
                    StatusCode::BAD_GATEWAY,
                    "client_unavailable",
                    "Upstream client is unavailable",
                    None,
                )
            }
        };
        let (outbound, length) = protocol::request_parts(&raw, &model, &upstream_model);
        // No whole-request timeout: it would also cap the body and cut off healthy long streams.
        // Headers are bounded by `deadline` below; bodies by `read_response` or the stream idle window.
        let mut request = client
            .post(endpoint)
            .header(header::CONTENT_TYPE, "application/json")
            .header(header::ACCEPT_ENCODING, "identity")
            .header(header::CONTENT_LENGTH, length)
            .body(outbound);
        if stream {
            request = request.header(header::ACCEPT, "text/event-stream");
        }
        if channel.provider == Provider::Openai {
            request = request.header("x-client-request-id", format!("{id}-{}", attempt + 1));
        }
        let go_session = session_digest
            .as_deref()
            .or_else(|| prefix.first().map(String::as_str))
            .unwrap_or(&id);
        request = provider::authenticate(request, channel.provider, account.key, Some(go_session));
        app.emit(
            &id,
            "upstream_sent",
            Some(&channel.id),
            json!({"attempt":attempt+1}),
        );
        let deadline = outer_deadline.min(start + Duration::from_millis(channel.timeout_ms));
        let response = match tokio::time::timeout_at(deadline.into(), request.send()).await {
            Ok(Ok(response)) => response,
            result => {
                let connect = matches!(&result, Ok(Err(error)) if error.is_connect());
                let timeout = result.is_err()
                    || matches!(&result, Ok(Err(error)) if error.is_timeout());
                let reason = if connect { "connect_failure" } else { "delivery_unknown" };
                app.runtime.feedback(
                    &selection,
                    if connect {
                        Outcome::ConnectFailure(Duration::from_secs(
                            settings.breaker_cooldown_secs.clamp(1, 5),
                        ))
                    } else {
                        Outcome::Failure
                    },
                    start.elapsed(),
                    settings,
                );
                audit.attempt(channel, account, &upstream_model, None, reason, !connect, start.elapsed());
                if hard.is_some() && connect {
                    return audit.stop(
                        StatusCode::SERVICE_UNAVAILABLE,
                        "bound_channel_unavailable",
                        "The account that owns this resource could not be reached",
                        None,
                    );
                }
                let status = if timeout {
                    StatusCode::GATEWAY_TIMEOUT
                } else {
                    StatusCode::BAD_GATEWAY
                };
                // A refused connection was never delivered, so it is always safe to retry; an
                // unconfirmed delivery may already be billed and retries only when 5xx failover is on.
                if connect || (settings.failover_on_5xx && can_retry) {
                    let response = if connect {
                        error(status, "upstream_connect_failed", "Could not connect to the upstream", None)
                    } else {
                        error(status, "upstream_delivery_unknown", "Upstream delivery could not be confirmed", None)
                    };
                    failover.retry(&selection, reason, response);
                    continue;
                }
                return audit.stop(
                    status,
                    "upstream_delivery_unknown",
                    "Upstream delivery could not be confirmed",
                    None,
                );
            }
        };
        // Weighting compares channels by responsiveness, so record time to headers rather than
        // total generation time, which mostly measures how long the answer was.
        let headers_latency = start.elapsed();
        let status = response.status();
        let headers = response.headers().clone();
        let mime = headers
            .get(header::CONTENT_TYPE)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        audit.detail["upstream_request_id"] = json!(headers
            .get("x-request-id")
            .and_then(|value| value.to_str().ok()));
        audit.detail["upstream_headers_ms"] = json!(ms(routed.elapsed()));
        app.emit(
            &id,
            "upstream_response",
            Some(&channel.id),
            json!({"status":status.as_u16(),"attempt":attempt+1}),
        );
        if !status.is_success() {
            let error_deadline = if matches!(status.as_u16(), 401 | 402 | 403 | 429 | 503)
                && hard.is_none()
                && attempt + 1 < max_attempts
            {
                deadline.min(Instant::now() + Duration::from_millis(500))
            } else {
                deadline
            };
            let bytes = read_response(response, MAX_ERROR_RESPONSE, error_deadline)
                .await
                .ok();
            let outcome =
                provider::outcome(channel, status, &headers, bytes.as_ref().map(Bytes::as_ref));
            let rejected = matches!(outcome, Outcome::Throttle(_) | Outcome::Credential);
            let credential_rejected = matches!(outcome, Outcome::Credential);
            let retryable_failure =
                settings.failover_on_5xx && matches!(outcome, Outcome::Failure);
            let reason = match &outcome {
                Outcome::Throttle(_) if status == StatusCode::SERVICE_UNAVAILABLE => {
                    "upstream_overloaded"
                }
                Outcome::Throttle(_) => "upstream_rate_limited",
                Outcome::Credential => "upstream_credential_rejected",
                Outcome::Failure => "upstream_delivery_unknown",
                _ => "upstream_rejected",
            };
            app.runtime
                .feedback(&selection, outcome, start.elapsed(), settings);
            audit.attempt(
                channel,
                account,
                &upstream_model,
                Some(status),
                reason,
                !rejected && (status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT),
                start.elapsed(),
            );
            // An upstream 401/402/403 means the gateway's upstream account is broken; passing it
            // through would make clients believe their gateway key is invalid and could leak
            // fragments of the upstream key that providers echo in error bodies.
            let downstream = if credential_rejected {
                error(
                    StatusCode::BAD_GATEWAY,
                    "upstream_credential_rejected",
                    "The upstream account rejected the gateway's credentials",
                    None,
                )
            } else if let Some(bytes) = bytes {
                response_body(status, &headers, Body::from(bytes), false, &id)
            } else {
                error(
                    status,
                    "upstream_error",
                    "Upstream returned an error response",
                    None,
                )
            };
            if (rejected || retryable_failure) && hard.is_none() {
                failover.retry(&selection, reason, downstream);
                continue;
            }
            audit.set(downstream.status(), "failed", Some(reason));
            return downstream;
        }
        if stream
            && !mime
                .split(';')
                .next()
                .is_some_and(|value| value.trim().eq_ignore_ascii_case("text/event-stream"))
        {
            app.runtime
                .feedback(&selection, Outcome::Failure, start.elapsed(), settings);
            audit.attempt(
                channel,
                account,
                &upstream_model,
                Some(status),
                "unexpected_content_type",
                true,
                start.elapsed(),
            );
            if settings.failover_on_5xx && can_retry {
                failover.retry(
                    &selection,
                    "unexpected_content_type",
                    error(
                        StatusCode::BAD_GATEWAY,
                        "unexpected_content_type",
                        "Upstream did not return an SSE stream",
                        None,
                    ),
                );
                continue;
            }
            return audit.stop(
                StatusCode::BAD_GATEWAY,
                "unexpected_content_type",
                "Upstream did not return an SSE stream",
                None,
            );
        }
        audit.attempt(
            channel,
            account,
            &upstream_model,
            Some(status),
            "accepted",
            false,
            start.elapsed(),
        );
        let affinity_settings = cache_retention.affinity_settings(settings, channel.provider, &upstream_model);
        if stream {
            let channel_index = selection.channel_index;
            let account_index = selection.account_index;
            let preserve = selection.preserve_affinity;
            let permit = selection.permit;
            let flow = StreamFlow {
                app: app.clone(),
                audit,
                api,
                key_id,
                snapshot,
                channel_index,
                account_index,
                upstream_model,
                model,
                settings: affinity_settings,
                prefix,
                session_digest,
                preferred,
                store_response,
                preserve_affinity: preserve,
                routed,
                upstream_started: start,
            };
            return response_body(
                status,
                &headers,
                Body::from_stream(relay_stream(flow, response, (permit, admission))),
                true,
                &id,
            );
        }
        let bytes = match read_response(response, MAX_JSON_RESPONSE, deadline).await {
            Ok(bytes) => bytes,
            Err(_) => {
                app.runtime
                    .feedback(&selection, Outcome::Failure, start.elapsed(), settings);
                return audit.stop(
                    StatusCode::BAD_GATEWAY,
                    "upstream_body_failed",
                    "Upstream response was incomplete or exceeded the response limit",
                    None,
                );
            }
        };
        let payload: Value = match serde_json::from_slice(&bytes) {
            Ok(payload) => payload,
            Err(_) => {
                app.runtime
                    .feedback(&selection, Outcome::Failure, start.elapsed(), settings);
                return audit.stop(
                    StatusCode::BAD_GATEWAY,
                    "invalid_upstream_response",
                    "Upstream response did not contain valid JSON",
                    None,
                );
            }
        };
        if api == Api::Responses {
            // The upstream already produced (and billed) this response; returning an error would
            // invite a duplicate retry. Losing the binding only affects later follow-ups.
            if let Err(error) =
                bind_response(&app, &key_id, channel, account, &payload, store_response).await
            {
                tracing::warn!(request_id = %id, %error, "response binding could not be persisted");
                audit.detail["binding_error"] = json!(true);
            }
        }
        let outcome = payload_outcome(api, &payload);
        audit.detail["usage"] = json!(provider::usage(channel.provider, api, &payload));
        audit.detail["ttft_ms"] = json!(ms(routed.elapsed()));
        audit.set(
            status,
            outcome,
            (outcome == "failed").then_some("upstream_generation_failed"),
        );
        app.runtime.feedback(
            &selection,
            if outcome == "failed" {
                Outcome::Failure
            } else {
                Outcome::Success
            },
            if outcome == "failed" {
                start.elapsed()
            } else {
                headers_latency
            },
            settings,
        );
        if outcome != "failed" {
            remember(
                &app,
                &audit.id,
                account,
                &affinity_settings,
                &prefix,
                session_digest.as_deref(),
                preferred.as_ref(),
                selection.preserve_affinity,
            )
            .await;
        }
        let bytes = if upstream_model != model {
            protocol::rewrite_response(bytes, api, &model)
        } else {
            bytes
        };
        return response_body(status, &headers, Body::from(bytes), false, &id);
    }
    if let Some(response) = failover.last_error {
        audit.set(response.status(), "failed", Some("attempts_exhausted"));
        return response;
    }
    audit.stop(
        StatusCode::SERVICE_UNAVAILABLE,
        "no_channel",
        "Upstream channels are unavailable, cooling down, or at capacity",
        None,
    )
}

/// Bookkeeping shared by every retryable failure in the attempt loop.
#[derive(Default)]
struct Failover {
    excluded: HashSet<String>,
    previous: Option<(usize, usize, &'static str)>,
    last_error: Option<Response>,
}

impl Failover {
    fn retry(&mut self, selection: &routing::Selection<'_>, reason: &'static str, response: Response) {
        let account = selection.channel.account_at(selection.account_index);
        self.previous = Some((selection.channel_index, selection.account_index, reason));
        self.excluded.insert(account.id.to_owned());
        self.last_error = Some(response);
    }
}

fn reject_key(audit: &mut Audit, rejection: limits::Rejection) -> Response {
    match rejection {
        limits::Rejection::Expired => audit.stop(
            StatusCode::UNAUTHORIZED,
            "key_expired",
            "This gateway API key has expired",
            None,
        ),
        limits::Rejection::IpDenied => audit.stop(
            StatusCode::FORBIDDEN,
            "ip_not_allowed",
            "This gateway API key is not allowed from this IP address",
            None,
        ),
        limits::Rejection::BudgetExceeded => audit.stop(
            StatusCode::TOO_MANY_REQUESTS,
            "insufficient_quota",
            "This gateway API key has reached its monthly budget",
            None,
        ),
        limits::Rejection::RateLimited { retry_after } => {
            let mut response = audit.stop(
                StatusCode::TOO_MANY_REQUESTS,
                "rate_limit_exceeded",
                "This gateway API key exceeded its requests-per-minute limit",
                None,
            );
            response
                .headers_mut()
                .insert(header::RETRY_AFTER, HeaderValue::from(retry_after));
            response
        }
    }
}

/// Re-checks the chosen account (and the key, unless `key_id` is `None` for the playground)
/// against the latest configuration snapshot.
fn still_authorized(
    app: &App,
    key_id: Option<&str>,
    model: &str,
    channel: &Channel,
    account: UpstreamAccount<'_>,
) -> bool {
    let current = app.snapshot.load();
    current.channels.iter().any(|entry| {
        entry.id == channel.id
            && entry.enabled
            && entry
                .account(account.id)
                .is_some_and(|current| current.generation == account.generation)
    }) && key_id.is_none_or(|key_id| current.keys.iter().any(|key| {
        key.id == key_id
            && key.enabled
            && key.allows_channel(&channel.id)
            && model_allowed(key, model)
    }))
}

async fn read_response(
    response: reqwest::Response,
    limit: usize,
    deadline: Instant,
) -> anyhow::Result<Bytes> {
    let mut stream = response.bytes_stream();
    let mut bytes = BytesMut::new();
    while let Some(part) = tokio::time::timeout_at(deadline.into(), stream.next()).await? {
        let part = part?;
        anyhow::ensure!(
            bytes.len().saturating_add(part.len()) <= limit,
            "upstream body exceeds limit"
        );
        bytes.extend_from_slice(&part);
    }
    Ok(bytes.freeze())
}

fn response_body(
    status: StatusCode,
    source: &HeaderMap,
    body: Body,
    stream: bool,
    id: &str,
) -> Response {
    let mut response = Response::new(body);
    *response.status_mut() = status;
    let headers = response.headers_mut();
    for (name, value) in source {
        let name_str = name.as_str();
        if matches!(
            name_str,
            "content-type" | "retry-after" | "x-request-id" | "openai-processing-ms"
        ) || name_str.starts_with("x-ratelimit-")
        {
            headers.append(name.clone(), value.clone());
        }
    }
    headers.insert(
        HeaderName::from_static("x-gateway-request-id"),
        HeaderValue::from_str(id).expect("UUID is a header value"),
    );
    if stream {
        headers.insert(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-cache, no-transform"),
        );
        headers.insert(
            HeaderName::from_static("x-accel-buffering"),
            HeaderValue::from_static("no"),
        );
    }
    response
}

fn payload_outcome(api: Api, payload: &Value) -> &'static str {
    if api == Api::Responses {
        return match payload["status"].as_str() {
            Some("failed" | "cancelled") => "failed",
            Some("incomplete") => "incomplete",
            _ => "success",
        };
    }
    if payload["choices"].as_array().is_some_and(|choices| {
        choices.iter().any(|choice| {
            matches!(
                choice["finish_reason"].as_str(),
                Some("aborted" | "insufficient_system_resource")
            )
        })
    }) {
        "failed"
    } else {
        "success"
    }
}

struct StreamFlow {
    app: Arc<App>,
    audit: Audit,
    api: Api,
    key_id: String,
    snapshot: Arc<Snapshot>,
    channel_index: usize,
    account_index: usize,
    upstream_model: String,
    model: String,
    settings: Settings,
    prefix: Vec<String>,
    session_digest: Option<String>,
    preferred: Option<(String, i64)>,
    store_response: bool,
    preserve_affinity: bool,
    routed: Instant,
    upstream_started: Instant,
}

fn relay_stream(
    mut flow: StreamFlow,
    response: reqwest::Response,
    (permit, admission): (routing::Permit, tokio::sync::OwnedSemaphorePermit),
) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> {
    async_stream::try_stream! {
        let _admission = admission;
        let status = response.status();
        let mut bytes = response.bytes_stream();
        let mut frames = Frames::default();
        let mut seen_id = false;
        let mut terminal = None;
        let mut error_seen = false;
        let mut terminal_at = None;
        let mut first_model = None;
        let mut first_text = false;
        let mut first_body = false;
        let mut first_event = false;
        let channel = &flow.snapshot.channels[flow.channel_index];
        let account = channel.account_at(flow.account_index);
        let mut failure = None;
        // Until the first byte the channel timeout applies (models may think silently); afterwards
        // only an idle gap fails the stream, so long generations are never cut off mid-flight.
        let first_wait = Duration::from_millis(channel.timeout_ms).max(STREAM_IDLE);
        loop {
            let idle = if first_body { STREAM_IDLE } else { first_wait };
            let read_window = terminal_at.map_or(Instant::now() + idle, |time|time + Duration::from_millis(150));
            let part = match tokio::time::timeout_at(read_window.into(),bytes.next()).await {
                Ok(Some(Ok(part))) => part,
                Ok(None) => break,
                _ => {failure = Some("upstream_stream_interrupted"); break;}
            };
            if !first_body { first_body = true; flow.audit.detail["upstream_first_byte_ms"] = json!(ms(flow.routed.elapsed())); }
            if frames.push(part).is_err() { failure = Some("upstream_frame_limit"); break; }
            while let Some(raw) = frames.next() {
                let frame = Frame::parse(&raw);
                if let Some(payload) = &frame.payload {
                    if !first_event { first_event = true; flow.audit.detail["first_event_ms"] = json!(ms(flow.routed.elapsed())); }
                    if flow.api == Api::Responses {
                        let response = &payload["response"];
                        if !seen_id && response["id"].is_string() {
                            seen_id = true;
                            if let Err(error) = bind_response(&flow.app,&flow.key_id,channel,account,response,flow.store_response).await {
                                tracing::warn!(request_id = %flow.audit.id, %error, "response binding could not be persisted");
                                flow.audit.detail["binding_error"] = json!(true);
                            }
                        }
                        match payload["type"].as_str() {
                            Some("response.completed") => terminal = Some("success"),
                            Some("response.incomplete") => terminal = Some("incomplete"),
                            Some("response.failed") => terminal = Some("failed"),
                            Some("error") => error_seen = true,
                            _ => {},
                        }
                    } else if payload["error"].is_object() || payload_outcome(flow.api,payload) == "failed" { error_seen = true; }
                    if let Some(usage) = provider::usage(channel.provider,flow.api,payload) {
                        flow.audit.detail["usage"] = usage;
                    }
                    if first_model.is_none() && protocol::effective_data(flow.api,payload) {
                        let now = Instant::now();
                        first_model = Some(now.duration_since(flow.upstream_started));
                        flow.audit.detail["ttft_ms"] = json!(ms(now.duration_since(flow.routed)));
                    }
                    if !first_text && protocol::visible_text(flow.api, payload) {
                        first_text = true;
                        flow.audit.detail["first_text_ms"] = json!(ms(flow.routed.elapsed()));
                    }
                }
                if flow.api == Api::Chat && frame.done { terminal = Some(if error_seen {"failed"} else {"success"}); }
                if flow.audit.detail["downstream_first_byte_ms"].is_null() { flow.audit.detail["downstream_first_byte_ms"] = json!(ms(flow.routed.elapsed())); }
                // A completed terminal frame may be the last thing the client reads before closing.
                if let Some(outcome) = terminal.filter(|_|terminal_at.is_none()) {
                    terminal_at = Some(Instant::now());
                    flow.audit.set(status,outcome,(outcome=="failed").then_some("upstream_generation_failed"));
                    let (feedback, latency) = if outcome == "failed" {
                        (Outcome::Failure, flow.upstream_started.elapsed())
                    } else {
                        (Outcome::Success, first_model.unwrap_or_else(|| flow.upstream_started.elapsed()))
                    };
                    flow.app.runtime.feedback_permit(channel, account, &permit, feedback, latency, &flow.settings);
                    if outcome != "failed" {
                        remember(&flow.app,&flow.audit.id,account,&flow.settings,&flow.prefix,flow.session_digest.as_deref(),flow.preferred.as_ref(),flow.preserve_affinity).await;
                    }
                }
                yield if flow.upstream_model != flow.model {frame.rewrite(raw,flow.api,&flow.model)} else {raw};
            }
            if failure.is_some() { break; }
        }
        let tail = frames.tail();
        if failure.is_none() && !tail.is_empty() { yield tail; }
        if terminal.is_none() {
            let reason = failure.unwrap_or(if error_seen {"upstream_stream_error"} else {"upstream_stream_truncated"});
            flow.audit.set(status,"failed",Some(reason));
            flow.app.runtime.feedback_permit(channel,account,&permit,Outcome::Failure,flow.upstream_started.elapsed(),&flow.settings);
            Err(std::io::Error::other(reason))?;
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn remember(
    app: &App,
    request: &str,
    account: UpstreamAccount<'_>,
    settings: &Settings,
    prefix: &[String],
    session: Option<&str>,
    preferred: Option<&(String, i64)>,
    preserve: bool,
) {
    if settings.affinity && !preserve {
        if let Some(session) = session {
            let previous = preferred.and_then(|(token, _)| routing::preferred_channel(token));
            let expected = preferred.map_or(0, |(_, version)| *version);
            let same_generation = preferred
                .and_then(|(token, _)| token.split_once('\0'))
                .is_some_and(|(id, generation)| {
                    id == account.id && generation == account.generation
                });
            if !same_generation || app.runtime.session_needs_refresh(session, settings) {
                match tokio::time::timeout(
                    Duration::from_secs(1),
                    app.runtime
                        .bind(&app.store, session, expected, account, settings),
                )
                .await
                {
                    Ok(Ok(true)) if previous.is_some_and(|id| id != account.id) => {
                        let snapshot = app.snapshot.load();
                        let from = previous.and_then(|id| {
                            snapshot.channels.iter().find_map(|candidate| candidate.account(id))
                        });
                        let from_depth = from.map_or(0, |old| app.runtime.prefix_depth(prefix, old));
                        let to_depth = app.runtime.prefix_depth(prefix, account);
                        app.emit(request,"migration",Some(account.channel_id),json!({"from":from.map(|old|old.channel_id),"from_upstream_key_id":previous,"upstream_key_id":account.id,"session_id":session,"prefix_opportunity_loss":from_depth.saturating_sub(to_depth),"unit":"boundaries"}));
                    }
                    Ok(Err(error)) => {
                        tracing::warn!(%error,"session binding could not be persisted")
                    }
                    _ => {}
                }
            }
        }
    }
    if settings.prefix && !prefix.is_empty() {
        let records = app.runtime.remember_prefix(prefix, account, settings);
        if !records.is_empty() && app.audit.try_send(Write::Prefixes(records)).is_err() {
            tracing::warn!("prefix persistence queue is full");
        }
    }
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ProbeSource {
    Automatic,
    Manual,
}

#[derive(Serialize)]
pub(crate) struct ModelProbeSample<'a> {
    channel_id: &'a str,
    upstream_key_id: &'a str,
    pub model: &'a str,
    pub api: Api,
    at: i64,
    source: ProbeSource,
    ok: bool,
    elapsed_ms: u64,
    status: Option<u16>,
    error: Option<&'a str>,
}

impl<'a> ModelProbeSample<'a> {
    pub(crate) fn from_event(at: i64, channel_id: &'a str, detail: &'a Value) -> Option<Self> {
        let probe = &detail["probe"];
        Some(Self {
            channel_id,
            upstream_key_id: detail["upstream_key_id"].as_str()?,
            model: detail["model"].as_str()?,
            api: Api::deserialize(&detail["api"]).ok()?,
            at,
            source: ProbeSource::deserialize(&detail["source"]).ok()?,
            ok: probe["ok"].as_bool()?,
            elapsed_ms: probe["elapsed_ms"].as_u64()?,
            status: probe["status"].as_u64().and_then(|code| u16::try_from(code).ok()),
            error: probe["error"].as_str(),
        })
    }
}

fn probe_pattern(model: &str) -> Option<&str> {
    model.strip_suffix('*').filter(|prefix| !prefix.contains('*'))
}

fn concrete_probe_model(model: &str) -> bool {
    !model.is_empty()
        && !model.contains(['*', '\\'])
        && !model.starts_with("//")
        && !model.contains("://")
        && !model.chars().any(|ch| ch.is_whitespace() || ch.is_control())
        && !model.split_once(':').is_some_and(|(scheme, _)| {
            scheme.eq_ignore_ascii_case("http") || scheme.eq_ignore_ascii_case("https")
        })
}

pub(crate) fn resolve_probe_model<'a>(
    route: &'a ModelRoute,
    public_model: Option<&str>,
) -> Option<Cow<'a, str>> {
    if let Some(model) = public_model {
        if !concrete_probe_model(model) {
            return None;
        }
        if let Some(prefix) = probe_pattern(&route.model) {
            if !model.strip_prefix(prefix).is_some_and(|suffix| !suffix.is_empty()) {
                return None;
            }
        } else if model != route.model {
            return None;
        }
    } else if route.upstream_model.contains('*')
        || (probe_pattern(&route.model).is_none() && !concrete_probe_model(&route.model))
    {
        return None;
    }

    let model = routing::upstream_model(route, public_model.unwrap_or(&route.model));
    concrete_probe_model(&model).then_some(model)
}

pub(crate) fn probe_target_matches(route: &ModelRoute, model: &str) -> bool {
    if let Some(prefix) = probe_pattern(&route.upstream_model) {
        probe_pattern(&route.model).is_some()
            && model.strip_prefix(prefix).is_some_and(|suffix| !suffix.is_empty())
    } else {
        route.upstream_model == model && resolve_probe_model(route, None).is_some()
    }
}

#[cfg(test)]
#[test]
fn model_probe_resolves_only_concrete_public_models_for_the_selected_route() {
    let mut route = ModelRoute {
        model: "public".into(),
        upstream_model: "provider/model:tag".into(),
        ..ModelRoute::default()
    };
    assert_eq!(
        resolve_probe_model(&route, None).as_deref(),
        Some("provider/model:tag")
    );
    assert_eq!(
        resolve_probe_model(&route, Some("public")).as_deref(),
        Some("provider/model:tag")
    );
    assert!(resolve_probe_model(&route, Some("provider/model:tag")).is_none());

    route.model = "public/*".into();
    assert_eq!(
        resolve_probe_model(&route, None).as_deref(),
        Some("provider/model:tag")
    );
    assert!(resolve_probe_model(&route, Some("other/model")).is_none());
    route.upstream_model = "provider/*".into();
    assert_eq!(
        resolve_probe_model(&route, Some("public/model:tag")).as_deref(),
        Some("provider/model:tag")
    );
    assert!(probe_target_matches(&route, "provider/model:tag"));
    assert!(!probe_target_matches(&route, "provider/"));
    assert!(resolve_probe_model(&route, None).is_none());
    for invalid in ["public/", "public/*", "public/  ", "public/https://example.com"] {
        assert!(
            resolve_probe_model(&route, Some(invalid)).is_none(),
            "{invalid}"
        );
    }

    route.model = "*".into();
    for invalid in ["", "https://example.com", "HTTP:foo", "//example.com"] {
        assert!(
            resolve_probe_model(&route, Some(invalid)).is_none(),
            "{invalid}"
        );
    }
}

pub(crate) async fn model_probe_detail(
    app: &App,
    channel: &Channel,
    account: UpstreamAccount<'_>,
    model: &str,
    api: Api,
    source: ProbeSource,
) -> Value {
    let mut probe =
        provider::health_probe(&app.clients, channel, account.key, model, api, app.allow_http).await;
    if probe["ok"] == false && probe["error"].is_null() {
        probe["error"] = json!(match probe["terminal"].as_str() {
            Some("incomplete") => "upstream inference did not complete",
            _ => "upstream inference failed",
        });
    }
    if let Some(usage) = probe.get_mut("usage").and_then(Value::as_object_mut) {
        // Keep normalized usage without arbitrary fields from the upstream response.
        usage.retain(|field, value| {
            field != "raw"
                && (value.is_null() || value.is_number() || value.is_boolean() || field == "source")
        });
    }
    json!({
        "model": model,
        "api": api,
        "upstream_key_id": account.id,
        "credential_generation": account.generation,
        "source": source,
        "probe": probe,
    })
}

pub(crate) async fn health_checks(app: Weak<App>) {
    let mut clock = tokio::time::interval(Duration::from_secs(1));
    let mut last = Instant::now();
    loop {
        clock.tick().await;
        let Some(app) = app.upgrade() else {
            break;
        };
        let snapshot = app.snapshot.load_full();
        let interval = snapshot.settings.probe_interval_secs;
        if interval == 0 || last.elapsed() < Duration::from_secs(interval) {
            continue;
        }
        last = Instant::now();
        let mut checked = HashSet::new();
        for channel in snapshot.channels.iter().filter(|item| item.enabled) {
            if channel.provider == Provider::OpencodeGo {
                match provider::discover(&app.clients, channel, app.allow_http).await {
                    Ok(mut catalog) => {
                        provider::keep_verified_flags(&mut catalog, &channel.catalog);
                        if let Err(error) = app.store.refresh_catalog(channel, &catalog).await {
                            tracing::warn!(%error,"catalog refresh write failed");
                        }
                    }
                    Err(error) => {
                        tracing::warn!(channel_id = %channel.id,%error,"Go catalog refresh failed; retaining last snapshot")
                    }
                }
            }
            for route in snapshot.routes.iter().filter(|route| {
                route.enabled && route.channel_id == channel.id
            }) {
                let Some(model) = resolve_probe_model(route, None) else {
                    continue;
                };
                for &api in &route.apis {
                    if !checked.insert((&channel.id, model.clone(), api)) {
                        continue;
                    }
                    for account in channel.accounts() {
                        let detail = model_probe_detail(
                            &app,
                            channel,
                            account,
                            &model,
                            api,
                            ProbeSource::Automatic,
                        )
                        .await;
                        let sample = &detail["probe"];
                        let code = sample["status"]
                            .as_u64()
                            .and_then(|code| u16::try_from(code).ok())
                            .and_then(|code| StatusCode::from_u16(code).ok());
                        let ok = sample["ok"] == true;
                        let elapsed = Duration::from_millis(sample["elapsed_ms"].as_u64().unwrap_or(0));
                        app.emit(&Uuid::new_v4().to_string(), "health", Some(&channel.id), detail);
                        // No status means the probe never got an HTTP response (DNS, connect,
                        // TLS or timeout), which is exactly the outage health checks must catch.
                        let outcome = match code {
                            None if ok => continue,
                            None => Outcome::Failure,
                            Some(code) if code.is_success() && !ok => Outcome::Failure,
                            Some(code) => provider::outcome(channel, code, &HeaderMap::new(), None),
                        };
                        app.runtime.health_feedback(
                            channel,
                            account,
                            &model,
                            api,
                            outcome,
                            elapsed,
                            &snapshot.settings,
                        );
                    }
                }
            }
        }
    }
}
