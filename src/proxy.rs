use std::{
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
use serde_json::{json, Value};
use tokio::sync::mpsc::OwnedPermit;
use uuid::Uuid;

use crate::{
    now,
    protocol::{self, Frame, Frames},
    provider,
    routing::{self, Outcome},
    types::{AccessKey, Api, Channel, Provider, Settings, Snapshot},
    App, Write,
};

const MAX_JSON_RESPONSE: usize = 32 * 1024 * 1024;
const MAX_ERROR_RESPONSE: usize = 128 * 1024;
const RESPONSE_TTL: i64 = 30 * 86400;

pub(crate) async fn chat(State(app): State<Arc<App>>, request: Request) -> Response {
    forward(app, request, Api::Chat).await
}

pub(crate) async fn responses(State(app): State<Arc<App>>, request: Request) -> Response {
    forward(app, request, Api::Responses).await
}

fn access_key<'a>(app: &App, snapshot: &'a Snapshot, headers: &HeaderMap) -> Option<&'a AccessKey> {
    let auth = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, key) = auth.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") || key.len() != 46 || !key.starts_with("lr_") {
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
    let Some(key) = access_key(&app, &snapshot, &headers) else {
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
    slot: Option<OwnedPermit<Write>>,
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

    fn attempt(
        &mut self,
        channel: &Channel,
        upstream_model: &str,
        status: Option<StatusCode>,
        reason: &str,
        ambiguous: bool,
        elapsed: Duration,
    ) {
        let attempts = self.detail["attempts"]
            .as_array_mut()
            .expect("attempts initialized as an array");
        attempts.push(json!({"channel_id":channel.id,"provider":channel.provider,"upstream_model":upstream_model,
            "status":status.map(|status|status.as_u16()),"reason":reason,"possibly_billed":ambiguous,"elapsed_ms":ms(elapsed)}));
        let attempts = attempts.len();
        self.detail["retries"] = json!(attempts - 1);
        self.detail["failover"] = json!(attempts > 1);
    }
}

impl Drop for Audit {
    fn drop(&mut self) {
        self.detail["status"] = json!(self.status.as_u16());
        self.detail["outcome"] = json!(self.outcome);
        self.detail["elapsed_ms"] = json!(ms(self.started.elapsed()));
        self.app.emit(&self.id, "finished", self.detail["channel_id"].as_str(), json!({"outcome":self.outcome,"status":self.status.as_u16(),"elapsed_ms":self.detail["elapsed_ms"],"error":self.detail["error"]}));
        if let Some(slot) = self.slot.take() {
            slot.send(Write::Log(std::mem::take(&mut self.detail)));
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
    payload: &Value,
    store_response: bool,
) -> anyhow::Result<()> {
    if !store_response || channel.provider == Provider::Deepseek {
        return Ok(());
    }
    if let Some(id) = payload["id"].as_str() {
        let digest = resource_digest(app, key, "response", id);
        app.store
            .put_affinity(
                "resource",
                &digest,
                &json!({"channel_id":channel.id,"generation":channel.generation}),
                now() + RESPONSE_TTL,
            )
            .await?;
    }
    Ok(())
}

async fn forward(app: Arc<App>, request: Request, api: Api) -> Response {
    let started = Instant::now();
    let snapshot = app.snapshot.load_full();
    let Some(credential) = access_key(&app, &snapshot, request.headers()) else {
        return unauthorized();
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
    let Ok(slot) = app.audit.clone().try_reserve_owned() else {
        return error(
            StatusCode::SERVICE_UNAVAILABLE,
            "audit_busy",
            "Gateway audit queue is full",
            None,
        );
    };
    let id = Uuid::new_v4().to_string();
    let mut audit = Audit {
        app: app.clone(),
        id: id.clone(),
        slot: Some(slot),
        started,
        status: StatusCode::from_u16(499).expect("valid status"),
        outcome: "cancelled",
        detail: json!({
            "id":id,"request_id":id,"at":now(),"api":api,"key_id":key_id,"attempts":[],"retries":0,"failover":false,"affinity":false,"prefix_depth":0,
        }),
    };
    app.emit(&id, "received", None, json!({"api":api}));
    let (parts, request_body) = request.into_parts();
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
    let mut hard = None;
    for (kind, resource) in &refs {
        let digest = resource_digest(&app, &key_id, kind, resource);
        let binding = match tokio::time::timeout(
            Duration::from_secs(2),
            app.store.affinity("resource", &digest),
        )
        .await
        {
            Ok(Ok(Some(binding))) => binding,
            Ok(Ok(None)) => {
                return audit.stop(
                    StatusCode::BAD_REQUEST,
                    "resource_not_bound",
                    "The upstream resource has no registered account binding",
                    Some(kind),
                )
            }
            _ => {
                return audit.stop(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "binding_unavailable",
                    "The resource binding store is temporarily unavailable",
                    None,
                )
            }
        };
        let Some(channel) = snapshot.channels.iter().find(|channel| {
            binding["channel_id"].as_str() == Some(&channel.id)
                && binding["generation"].as_str() == Some(&channel.generation)
        }) else {
            return audit.stop(
                StatusCode::SERVICE_UNAVAILABLE,
                "bound_channel_unavailable",
                "The account that owns this resource is unavailable",
                Some(kind),
            );
        };
        if !credential.allows_channel(&channel.id) {
            return audit.stop(
                StatusCode::FORBIDDEN,
                "bound_channel_forbidden",
                "The account that owns this resource is outside this key's channel scope",
                Some(kind),
            );
        }
        if hard.is_some_and(|existing| existing != channel.id) {
            return audit.stop(
                StatusCode::BAD_REQUEST,
                "resource_scope_conflict",
                "Referenced resources belong to different upstream accounts",
                Some(kind),
            );
        }
        hard = Some(channel.id.as_str());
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
    app.emit(&id,"session_identified", hard, json!({"present":session_digest.is_some(),"bound":preferred.is_some(),"hard_bound":hard.is_some()}));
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
                && hard.is_none_or(|id| id == channel.id)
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
                if unsupported.is_none() {
                    unsupported = Some(field);
                }
            }
            _ => {}
        }
    }
    app.emit(
        &id,
        "candidates_filtered",
        hard,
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
    let mut excluded = HashSet::new();
    let mut previous = None::<(String, &'static str)>;
    let mut last_error = None;
    for attempt in 0..max_attempts {
        if Instant::now() >= outer_deadline {
            break;
        }
        let Some(selection) = app.runtime.select(
            &snapshot,
            &model,
            api,
            &eligible,
            preferred_token,
            hard,
            &prefix,
            &excluded,
        ) else {
            break;
        };
        let channel = selection.channel;
        let upstream_model = routing::upstream_model(selection.route, &model).into_owned();
        let mut affinity_settings = settings.clone();
        let (session_secs, prefix_secs) =
            cache_retention.affinity_seconds(channel.provider, &upstream_model);
        if settings.session_ttl_secs == 0 {
            affinity_settings.session_ttl_secs = session_secs;
        }
        if settings.prefix_ttl_secs == 0 {
            affinity_settings.prefix_ttl_secs = prefix_secs;
        }
        let actual_prefix = selection.prefix_depth;
        let applied_affinity = selection.affinity;
        audit.detail["channel_id"] = json!(channel.id);
        audit.detail["provider"] = json!(channel.provider);
        audit.detail["upstream_model"] = json!(upstream_model);
        audit.detail["prefix_depth"] = json!(actual_prefix);
        audit.detail["affinity"] = json!(applied_affinity);
        if let Some((from, reason)) = &previous {
            app.emit(
                &id,
                "failover",
                Some(&channel.id),
                json!({"from":from,"attempt":attempt+1,"reason":reason}),
            );
        }
        app.emit(
            &id,
            "prefix_matched",
            Some(&channel.id),
            json!({"depth":actual_prefix,"affinity":applied_affinity}),
        );
        app.emit(&id,"channel_selected",Some(&channel.id),json!({"model":model,"upstream_model":upstream_model,"attempt":attempt+1,"affinity":applied_affinity}));
        let current = app.snapshot.load();
        if !current.channels.iter().any(|entry| {
            entry.id == channel.id && entry.generation == channel.generation && entry.enabled
        }) || !current
            .keys
            .iter()
            .any(|key| key.id == key_id && key.enabled && model_allowed(key, &model))
        {
            excluded.insert(channel.id.clone());
            continue;
        }
        drop(current);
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
        let mut request = client
            .post(endpoint)
            .timeout(Duration::from_millis(channel.timeout_ms))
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
        request = provider::authenticate(request, channel, Some(go_session));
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
                audit.attempt(
                    channel,
                    &upstream_model,
                    None,
                    if connect {
                        "connect_failure"
                    } else {
                        "delivery_unknown"
                    },
                    !connect,
                    start.elapsed(),
                );
                let timeout = matches!(&result, Err(_))
                    || matches!(&result, Ok(Err(error)) if error.is_timeout());
                if connect || (settings.failover_on_5xx && hard.is_none() && attempt + 1 < max_attempts) {
                    if hard.is_some() {
                        return audit.stop(
                            StatusCode::SERVICE_UNAVAILABLE,
                            "bound_channel_unavailable",
                            "The account that owns this resource could not be reached",
                            None,
                        );
                    }
                    previous = Some((
                        channel.id.clone(),
                        if connect {
                            "connect_failure"
                        } else {
                            "delivery_unknown"
                        },
                    ));
                    excluded.insert(channel.id.clone());
                    last_error = Some(error(
                        if timeout {
                            StatusCode::GATEWAY_TIMEOUT
                        } else {
                            StatusCode::BAD_GATEWAY
                        },
                        if connect {
                            "upstream_connect_failed"
                        } else {
                            "upstream_delivery_unknown"
                        },
                        if connect {
                            "Could not connect to the upstream"
                        } else {
                            "Upstream delivery could not be confirmed"
                        },
                        None,
                    ));
                    continue;
                }
                return audit.stop(
                    if timeout {
                        StatusCode::GATEWAY_TIMEOUT
                    } else {
                        StatusCode::BAD_GATEWAY
                    },
                    "upstream_delivery_unknown",
                    "Upstream delivery could not be confirmed",
                    None,
                );
            }
        };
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
                &upstream_model,
                Some(status),
                reason,
                !rejected && (status.is_server_error() || status == StatusCode::REQUEST_TIMEOUT),
                start.elapsed(),
            );
            let downstream = if let Some(bytes) = bytes {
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
                previous = Some((channel.id.clone(), reason));
                excluded.insert(channel.id.clone());
                last_error = Some(downstream);
                continue;
            }
            audit.set(status, "failed", Some("upstream_rejected"));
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
                &upstream_model,
                Some(status),
                "unexpected_content_type",
                true,
                start.elapsed(),
            );
            if settings.failover_on_5xx && hard.is_none() && attempt + 1 < max_attempts {
                previous = Some((channel.id.clone(), "unexpected_content_type"));
                excluded.insert(channel.id.clone());
                last_error = Some(error(
                    StatusCode::BAD_GATEWAY,
                    "unexpected_content_type",
                    "Upstream did not return an SSE stream",
                    None,
                ));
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
            &upstream_model,
            Some(status),
            "accepted",
            false,
            start.elapsed(),
        );
        if stream {
            // The body owns everything required by its lifetime, including the snapshot-backed permit.
            let channel = channel.clone();
            let route = selection.route.clone();
            let preserve = selection.preserve_affinity;
            let permit = selection.permit;
            let flow = StreamFlow {
                app: app.clone(),
                audit,
                api,
                key_id,
                channel,
                route,
                model,
                settings: affinity_settings,
                prefix,
                session_digest,
                preferred,
                store_response,
                preserve_affinity: preserve,
                deadline,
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
        if api == Api::Responses
            && bind_response(&app, &key_id, channel, &payload, store_response)
                .await
                .is_err()
        {
            return audit.stop(
                StatusCode::SERVICE_UNAVAILABLE,
                "binding_unavailable",
                "Could not persist the response account binding",
                None,
            );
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
            start.elapsed(),
            settings,
        );
        if outcome != "failed" {
            remember(
                &app,
                &audit.id,
                channel,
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
    if let Some(response) = last_error {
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
    channel: Channel,
    route: crate::types::ModelRoute,
    model: String,
    settings: Settings,
    prefix: Vec<String>,
    session_digest: Option<String>,
    preferred: Option<(String, i64)>,
    store_response: bool,
    preserve_affinity: bool,
    deadline: Instant,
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
        let upstream_model = routing::upstream_model(&flow.route,&flow.model).into_owned();
        let mut failure = None;
        loop {
            let read_window = terminal_at.map_or(Instant::now() + Duration::from_secs(45), |time|time + Duration::from_millis(150));
            let timeout = flow.deadline.min(read_window);
            let part = match tokio::time::timeout_at(timeout.into(),bytes.next()).await {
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
                            if bind_response(&flow.app,&flow.key_id,&flow.channel,response,flow.store_response).await.is_err() {
                                failure = Some("binding_unavailable");
                                break;
                            }
                            seen_id = true;
                        }
                        match payload["type"].as_str() {
                            Some("response.completed") => terminal = Some("success"),
                            Some("response.incomplete") => terminal = Some("incomplete"),
                            Some("response.failed") => terminal = Some("failed"),
                            Some("error") => error_seen = true,
                            _ => {},
                        }
                    } else if payload["error"].is_object() || payload_outcome(flow.api,payload) == "failed" { error_seen = true; }
                    if let Some(usage) = provider::usage(flow.channel.provider,flow.api,payload) {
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
                    flow.app.runtime.feedback_permit(&flow.channel, &permit, feedback, latency, &flow.settings);
                    if outcome != "failed" {
                        remember(&flow.app,&flow.audit.id,&flow.channel,&flow.settings,&flow.prefix,flow.session_digest.as_deref(),flow.preferred.as_ref(),flow.preserve_affinity).await;
                    }
                }
                yield if upstream_model != flow.model {frame.rewrite(raw,flow.api,&flow.model)} else {raw};
            }
            if failure.is_some() { break; }
        }
        let tail = frames.tail();
        if failure.is_none() && !tail.is_empty() { yield tail; }
        if terminal.is_none() {
            let reason = failure.unwrap_or(if error_seen {"upstream_stream_error"} else {"upstream_stream_truncated"});
            flow.audit.set(status,"failed",Some(reason));
            flow.app.runtime.feedback_permit(&flow.channel,&permit,Outcome::Failure,flow.upstream_started.elapsed(),&flow.settings);
            Err(std::io::Error::other(reason))?;
        }
    }
}

async fn remember(
    app: &App,
    request: &str,
    channel: &Channel,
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
                    id == channel.id && generation == channel.generation
                });
            if !same_generation || app.runtime.session_needs_refresh(session, settings) {
                match tokio::time::timeout(
                    Duration::from_secs(1),
                    app.runtime
                        .bind(&app.store, session, expected, channel, settings),
                )
                .await
                {
                    Ok(Ok(true)) if previous.is_some_and(|id| id != channel.id) => {
                        let from_depth = previous
                            .and_then(|id| {
                                app.snapshot
                                    .load()
                                    .channels
                                    .iter()
                                    .find(|candidate| candidate.id == id)
                                    .map(|candidate| app.runtime.prefix_depth(prefix, candidate))
                            })
                            .unwrap_or(0);
                        let to_depth = app.runtime.prefix_depth(prefix, channel);
                        app.emit(request,"migration",Some(&channel.id),json!({"from":previous,"session_id":session,"prefix_opportunity_loss":from_depth.saturating_sub(to_depth),"unit":"boundaries"}));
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
        let records = app.runtime.remember_prefix(prefix, channel, settings);
        if !records.is_empty() && app.audit.try_send(Write::Prefixes(records)).is_err() {
            tracing::warn!("prefix persistence queue is full");
        }
    }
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
                        for entry in &mut catalog {
                            if let Some(saved) = channel
                                .catalog
                                .iter()
                                .find(|saved| saved["id"] == entry["id"])
                            {
                                for field in ["verified_conversions", "verified_features"] {
                                    if let Some(value) = saved.get(field) {
                                        entry[field] = value.clone();
                                    }
                                }
                            }
                        }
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
                route.enabled
                    && route.channel_id == channel.id
                    && !route.upstream_model.ends_with('*')
            }) {
                for &api in &route.apis {
                    if !checked.insert((&channel.id, &route.upstream_model, api)) {
                        continue;
                    }
                    let sample = provider::health_probe(
                        &app.clients,
                        channel,
                        &route.upstream_model,
                        api,
                        app.allow_http,
                    )
                    .await;
                    app.emit(
                        &Uuid::new_v4().to_string(),
                        "health",
                        Some(&channel.id),
                        json!({"model":route.upstream_model,"api":api,"probe":sample}),
                    );
                    let Some(code) = sample["status"]
                        .as_u64()
                        .and_then(|code| StatusCode::from_u16(code as u16).ok())
                    else {
                        continue;
                    };
                    let outcome = if code.is_success() && sample["ok"] != true {
                        Outcome::Failure
                    } else {
                        provider::outcome(channel, code, &HeaderMap::new(), None)
                    };
                    let elapsed = Duration::from_secs_f64(
                        sample["elapsed_ms"].as_f64().unwrap_or(0.0) / 1000.0,
                    );
                    app.runtime.health_feedback(
                        channel,
                        &route.upstream_model,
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
