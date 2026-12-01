use std::net::SocketAddr;
use std::time::{Duration, Instant};

use anyhow::{anyhow, ensure, Result};
use dashmap::DashMap;
use reqwest::header::{HeaderMap, CONTENT_TYPE, RETRY_AFTER};
use reqwest::{Client, RequestBuilder, Response, StatusCode};
use serde_json::{json, Map, Value};
use url::{Host, Url};

use crate::routing::Outcome;
use crate::types::{Api, Channel, Provider, Settings};

const USER_AGENT: &str = concat!("light-relay/", env!("CARGO_PKG_VERSION"));
const DIAGNOSTIC_TIMEOUT: Duration = Duration::from_secs(10);
const CATALOG_LIMIT: usize = 4 * 1024 * 1024;
const USAGE_LIMIT: usize = 64 * 1024;
const PROBE_LIMIT: usize = 256 * 1024;
const GO_PREFIX: &str = "/inference/go";
const GO_OPENAI: &str = "/openai/v1";

pub(crate) struct Clients {
    profiles: DashMap<u64, Client>,
}

impl Clients {
    pub(crate) fn new() -> Self {
        Self {
            profiles: DashMap::new(),
        }
    }

    pub(crate) fn client(&self, channel: &Channel) -> Result<Client> {
        let profile = channel.connect_timeout_ms;
        if let Some(client) = self.profiles.get(&profile) {
            return Ok(client.clone());
        }
        let entry = self.profiles.entry(profile);
        match entry {
            dashmap::mapref::entry::Entry::Occupied(entry) => Ok(entry.get().clone()),
            dashmap::mapref::entry::Entry::Vacant(entry) => {
                let client = Client::builder()
                    .connect_timeout(Duration::from_millis(profile))
                    .redirect(reqwest::redirect::Policy::none())
                    .retry(reqwest::retry::never())
                    .pool_max_idle_per_host(16)
                    .http2_keep_alive_interval(Duration::from_secs(30))
                    .http2_keep_alive_timeout(Duration::from_secs(10))
                    .http2_keep_alive_while_idle(true)
                    .no_proxy()
                    .resolve("localhost", SocketAddr::from(([127, 0, 0, 1], 0)))
                    .user_agent(USER_AGENT)
                    .build()
                    .map_err(|_| anyhow!("could not initialize upstream HTTP client"))?;
                entry.insert(client.clone());
                Ok(client)
            }
        }
    }
}

pub(crate) fn validate_base_url(base_url: &str, allow_http: bool) -> Result<Url> {
    let url = Url::parse(base_url).map_err(|_| anyhow!("invalid upstream base URL"))?;
    ensure!(
        url.host().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "upstream base URL must have a host and omit credentials, query and fragment"
    );
    let loopback = match url.host() {
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        Some(Host::Domain(host)) => host == "localhost",
        None => false,
    };
    ensure!(
        url.scheme() == "https" || (allow_http && url.scheme() == "http" && loopback),
        "upstream base URL must use HTTPS (HTTP is limited to explicit loopback testing)"
    );
    Ok(url)
}

fn api_key(api: Api) -> &'static str {
    match api {
        Api::Chat => "chat-completions",
        Api::Responses => "responses",
    }
}

fn api_path(api: Api) -> &'static str {
    match api {
        Api::Chat => "chat/completions",
        Api::Responses => "responses",
    }
}

fn append_path(url: &mut Url, suffix: &str) {
    url.path_segments_mut()
        .expect("validated HTTP URL is hierarchical")
        .pop_if_empty()
        .extend(suffix.trim_start_matches('/').split('/'));
}

fn go_base(mut base: Url) -> Url {
    let path = base.path().trim_end_matches('/');
    let path = path.strip_suffix(GO_OPENAI).unwrap_or(path);
    let path = path.strip_suffix("/v1").unwrap_or(path);
    if path.ends_with(GO_PREFIX) {
        if path != base.path() {
            let path = path.to_owned();
            base.set_path(&path);
        }
    } else {
        let path = format!("{path}{GO_PREFIX}");
        base.set_path(&path);
    }
    base
}

fn inference_base(mut base: Url, provider: Provider) -> Url {
    match provider {
        Provider::Openai if base.path() == "/" => base.set_path("/v1"),
        Provider::OpencodeGo => {
            base = go_base(base);
            append_path(&mut base, GO_OPENAI);
        }
        _ => {}
    }
    base
}

/// Capability flags the gateway verified itself. Upstream listings never carry them, so they are
/// stripped from fresh listings and carried over from the saved catalog on every refresh.
const VERIFIED_FIELDS: [&str; 2] = ["verified_conversions", "verified_features"];

fn copy_verified_flags(entry: &mut Value, saved: &Value) {
    for field in VERIFIED_FIELDS {
        if let Some(flags) = saved.get(field) {
            entry[field] = flags.clone();
        }
    }
}

pub(crate) fn keep_verified_flags(catalog: &mut [Value], saved: &[Value]) {
    for entry in catalog {
        if let Some(previous) = entry["id"]
            .as_str()
            .and_then(|id| model_metadata(saved, id))
        {
            copy_verified_flags(entry, previous);
        }
    }
}

fn model_metadata<'a>(catalog: &'a [Value], model: &str) -> Option<&'a Value> {
    catalog
        .iter()
        .find(|item| item["id"].as_str() == Some(model))
}

fn go_native(model: &Value, api: Api) -> Option<&Value> {
    model
        .get("api")?
        .get(api_key(api))
        .filter(|api| api.is_object())
}

fn go_conversion(model: &Value, api: Api) -> bool {
    let non_chat = matches!(
        model["type"].as_str(),
        Some("embedding" | "embeddings" | "decision")
    );
    !non_chat && model["verified_conversions"][api_key(api)].as_bool() == Some(true)
}

pub(crate) fn endpoint(
    channel: &Channel,
    api: Api,
    upstream_model: &str,
    allow_http: bool,
) -> Result<Url> {
    let model = if channel.provider == Provider::OpencodeGo {
        model_metadata(&channel.catalog, upstream_model)
    } else {
        None
    };
    inference_endpoint(channel, api, model, allow_http)
}

fn inference_endpoint(
    channel: &Channel,
    api: Api,
    model: Option<&Value>,
    allow_http: bool,
) -> Result<Url> {
    let base = validate_base_url(&channel.base_url, allow_http)?;
    let mut url = if channel.provider == Provider::OpencodeGo {
        let model = model.ok_or_else(|| anyhow!("model is missing from the Go catalog"))?;
        if let Some(native) = go_native(model, api) {
            match native.get("base_url") {
                Some(raw) => {
                    let endpoint = validate_base_url(
                        raw.as_str()
                            .ok_or_else(|| anyhow!("invalid Go catalog base URL"))?,
                        allow_http,
                    )?;
                    ensure!(
                        endpoint.origin() == base.origin(),
                        "Go catalog endpoint is outside the configured origin"
                    );
                    endpoint
                }
                None => inference_base(base, channel.provider),
            }
        } else {
            ensure!(
                go_conversion(model, api),
                "Go catalog has no verified entry for this API"
            );
            inference_base(base, channel.provider)
        }
    } else {
        inference_base(base, channel.provider)
    };
    append_path(&mut url, api_path(api));
    Ok(url)
}

fn metadata_endpoint(channel: &Channel, resource: &str, allow_http: bool) -> Result<Url> {
    let base = validate_base_url(&channel.base_url, allow_http)?;
    let mut url = if channel.provider == Provider::OpencodeGo {
        let mut url = go_base(base);
        append_path(&mut url, "v1");
        url
    } else {
        inference_base(base, channel.provider)
    };
    append_path(&mut url, resource);
    Ok(url)
}

pub(crate) fn authenticate(
    mut builder: RequestBuilder,
    provider: Provider,
    key: &str,
    session: Option<&str>,
) -> RequestBuilder {
    if !key.is_empty() {
        builder = builder.bearer_auth(key);
    }
    if provider == Provider::OpencodeGo {
        builder = builder.header(reqwest::header::USER_AGENT, USER_AGENT);
        if let Some(session) = session {
            builder = builder.header("x-opencode-session", session);
        }
    }
    builder
}

const CACHE_CONTROLS: &[&str] = &[
    "prompt_cache_key",
    "prompt_cache_retention",
    "prompt_cache_options",
];
const DEEPSEEK_RESPONSES_IGNORED: &[&str] = &[
    "previous_response_id",
    "conversation",
    "metadata",
    "include",
    "prompt",
    "truncation",
    "service_tier",
    "safety_identifier",
    "context_management",
    "stream_options",
    "max_tool_calls",
];

fn effective(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::String(value) => !value.is_empty(),
        Value::Array(value) => !value.is_empty(),
        Value::Object(value) => !value.is_empty(),
        _ => true,
    }
}

fn set_other_than(value: &Value, default: Value) -> bool {
    !value.is_null() && value != &default
}

fn content_parts(item: &Value) -> impl Iterator<Item = &Value> {
    for_items(&item["content"]).chain(for_items(&item["output"]))
}

fn has_cache_breakpoint(items: &Value) -> bool {
    for_items(items)
        .flat_map(content_parts)
        .any(|part| effective(&part["prompt_cache_breakpoint"]))
}

fn for_items(value: &Value) -> impl Iterator<Item = &Value> {
    value.as_array().into_iter().flatten()
}

fn deepseek_supports(api: Api, model: &str, body: &Value) -> std::result::Result<(), &'static str> {
    if let Some(field) = CACHE_CONTROLS
        .iter()
        .find(|field| effective(&body[**field]))
    {
        return Err(field);
    }
    let flash = model.starts_with("deepseek-flash") || model.starts_with("deepseek-v4.1-flash");
    let pro = model.starts_with("deepseek-v4-pro");
    let items = match api {
        Api::Chat => {
            if for_items(&body["messages"])
                .any(|item| matches!(item["role"].as_str(), Some("developer" | "function")))
            {
                return Err("messages");
            }
            for field in [
                "audio",
                "prediction",
                "max_completion_tokens",
                "functions",
                "function_call",
                "n",
                "metadata",
            ] {
                if effective(&body[field]) && !(field == "n" && body[field].as_u64() == Some(1)) {
                    return Err(field);
                }
            }
            if set_other_than(&body["store"], Value::Bool(false)) {
                return Err("store");
            }
            if for_items(&body["modalities"]).any(|value| value.as_str() != Some("text")) {
                return Err("modalities");
            }
            if body["response_format"]["type"].as_str() == Some("json_schema") {
                return Err("response_format");
            }
            &body["messages"]
        }
        Api::Responses => {
            if let Some(field) = DEEPSEEK_RESPONSES_IGNORED.iter().find(|field| {
                effective(&body[**field])
                    && !(**field == "truncation" && body[**field] == "disabled")
            }) {
                return Err(field);
            }
            for field in ["store", "background"] {
                if set_other_than(&body[field], Value::Bool(false)) {
                    return Err(field);
                }
            }
            if set_other_than(&body["parallel_tool_calls"], Value::Bool(true)) {
                return Err("parallel_tool_calls");
            }
            if effective(&body["reasoning"]["summary"])
                || effective(&body["reasoning"]["generate_summary"])
            {
                return Err("reasoning");
            }
            if effective(&body["text"]["verbosity"]) {
                return Err("text");
            }
            if for_items(&body["tools"]).any(|tool| match tool["type"].as_str() {
                Some("function" | "deepseek_web_search" | "deepseek_read_url") => false,
                Some("custom") => tool["name"].as_str() != Some("apply_patch"),
                Some("web_search") => !pro,
                Some("tool_search") => !flash || tool["execution"].as_str() != Some("client"),
                _ => true,
            }) {
                return Err("tools");
            }
            if for_items(&body["input"]).any(|item| match item["type"].as_str() {
                Some("reasoning") => {
                    effective(&item["encrypted_content"]) || effective(&item["summary"])
                }
                Some(
                    "item_reference"
                    | "image_generation_call"
                    | "mcp_call"
                    | "file_search_call"
                    | "code_interpreter_call"
                    | "computer_call",
                ) => true,
                _ => false,
            }) {
                return Err("input");
            }
            &body["input"]
        }
    };
    let item_param = if api == Api::Chat {
        "messages"
    } else {
        "input"
    };
    if has_cache_breakpoint(items) {
        return Err(item_param);
    }
    for item in for_items(items) {
        for part in content_parts(item) {
            let supported = match part["type"].as_str() {
                Some("image_url" | "input_image") => {
                    flash && item["role"].as_str() != Some("assistant")
                }
                Some("file" | "input_file") => flash && !effective(&part["file_url"]),
                Some("audio" | "input_audio" | "video" | "input_video" | "video_url") => false,
                _ => true,
            };
            if !supported {
                return Err(item_param);
            }
        }
    }
    Ok(())
}

fn go_supports(
    model: Option<&Value>,
    api: Api,
    body: &Value,
) -> std::result::Result<(), &'static str> {
    let model = model.ok_or("model")?;
    let native = go_native(model, api);
    if native.is_none() && !go_conversion(model, api) {
        return Err("model");
    }
    let verified = &model["verified_features"][api_key(api)];
    for field in [
        "previous_response_id",
        "conversation",
        "prompt",
        "context_management",
        "prompt_cache_options",
        "prompt_cache_retention",
    ] {
        if effective(&body[field]) && verified[field].as_bool() != Some(true) {
            return Err(field);
        }
    }
    for field in ["store", "background"] {
        if set_other_than(&body[field], Value::Bool(false))
            && verified[field].as_bool() != Some(true)
        {
            return Err(field);
        }
    }
    let capabilities = native.and_then(|native| native.get("capabilities"));
    for (field, capability) in [
        ("tools", "tools"),
        ("temperature", "temperature"),
        ("top_p", "top_p"),
        ("top_k", "top_k"),
    ] {
        let support = capabilities
            .and_then(|capabilities| capabilities.get(capability))
            .or_else(|| model["capabilities"].get(capability));
        if effective(&body[field])
            && support.is_some_and(|value| {
                value.as_bool() == Some(false) || value["supported"].as_bool() == Some(false)
            })
        {
            return Err(field);
        }
    }
    let (item_param, items) = if api == Api::Chat {
        ("messages", &body["messages"])
    } else {
        ("input", &body["input"])
    };
    if has_cache_breakpoint(items) && verified["prompt_cache_breakpoint"].as_bool() != Some(true) {
        return Err(item_param);
    }
    let input_modalities = &model["modalities"]["input"];
    for item in for_items(items) {
        for part in content_parts(item) {
            let modality = match part["type"].as_str() {
                Some("image_url" | "input_image") => "image",
                Some("file" | "input_file") => "application/pdf",
                Some("audio" | "input_audio") => "audio",
                Some("video" | "input_video" | "video_url") => "video",
                _ => continue,
            };
            if verified[modality].as_bool() == Some(true) {
                continue;
            }
            if native.is_none()
                || !for_items(input_modalities).any(|value| {
                    value.as_str().is_some_and(|value| {
                        value == modality
                            || value
                                .strip_prefix(modality)
                                .is_some_and(|rest| rest.starts_with('/'))
                    })
                })
            {
                return Err(item_param);
            }
        }
    }
    Ok(())
}

pub(crate) fn supports(
    channel: &Channel,
    api: Api,
    upstream_model: &str,
    body: &Value,
) -> std::result::Result<(), String> {
    let result = match channel.provider {
        Provider::Openai => Ok(()),
        Provider::Deepseek => deepseek_supports(api, upstream_model, body),
        Provider::OpencodeGo => {
            go_supports(model_metadata(&channel.catalog, upstream_model), api, body)
        }
    };
    result.map_err(str::to_owned)
}

#[derive(Clone, Copy)]
pub(crate) enum CacheRetention {
    Default,
    InMemory,
    Extended,
    LongResponses,
}

impl CacheRetention {
    pub(crate) fn from_request(api: Api, body: &Value) -> Self {
        if api == Api::Responses && body["prompt_cache_options"]["ttl"] == "12h" {
            Self::LongResponses
        } else {
            match body["prompt_cache_retention"].as_str() {
                Some("in_memory") => Self::InMemory,
                Some("24h") => Self::Extended,
                _ => Self::Default,
            }
        }
    }

    pub(crate) fn affinity_seconds(self, provider: Provider, model: &str) -> (u64, u64) {
        let minutes = match provider {
            Provider::Deepseek => 120,
            Provider::OpencodeGo => 20,
            Provider::Openai => {
                let mut version = model.strip_prefix("gpt-").unwrap_or_default().split(['.', '-']);
                let major = version.next().and_then(|part| part.parse::<u32>().ok()).unwrap_or(0);
                let minor = version.next().and_then(|part| part.parse::<u32>().ok()).unwrap_or(0);
                if major >= 6 || (major == 5 && minor >= 6) {
                    return (if matches!(self, Self::LongResponses) { 12 * 3600 } else { 1800 }, 1800);
                }
                if (major == 5 && minor == 5) || matches!(self, Self::Extended) { 30 } else { 10 }
            }
        };
        (minutes * 60, minutes * 60)
    }

    /// Settings with affinity TTLs left at 0 ("automatic") resolved for this provider and model.
    pub(crate) fn affinity_settings(self, settings: &Settings, provider: Provider, model: &str) -> Settings {
        let (session_secs, prefix_secs) = self.affinity_seconds(provider, model);
        let mut resolved = settings.clone();
        if settings.session_ttl_secs == 0 {
            resolved.session_ttl_secs = session_secs;
        }
        if settings.prefix_ttl_secs == 0 {
            resolved.prefix_ttl_secs = prefix_secs;
        }
        resolved
    }
}

fn retry_after(headers: &HeaderMap) -> Duration {
    let seconds = headers
        .get(RETRY_AFTER)
        .and_then(|raw| raw.to_str().ok())
        .and_then(|raw| {
            let raw = raw.trim();
            raw.parse::<u64>().ok().or_else(|| {
                let date = chrono::DateTime::parse_from_rfc2822(raw).ok()?;
                Some(
                    date.timestamp()
                        .saturating_sub(chrono::Utc::now().timestamp())
                        .max(0) as u64,
                )
            })
        });
    Duration::from_secs(seconds.unwrap_or(1))
}

pub(crate) fn outcome(
    channel: &Channel,
    status: StatusCode,
    headers: &HeaderMap,
    body: Option<&[u8]>,
) -> Outcome {
    let error = || {
        body.filter(|body| body.len() <= USAGE_LIMIT)
            .and_then(|body| serde_json::from_slice::<Value>(body).ok())
    };
    match status.as_u16() {
        200..=299 => Outcome::Success,
        401 => Outcome::Credential,
        402 if channel.provider == Provider::Deepseek => Outcome::Credential,
        403 if channel.provider == Provider::OpencodeGo
            && error().is_some_and(|body| body["error"]["type"] == "EntitlementError") => Outcome::Credential,
        429 if channel.provider == Provider::Openai && error().is_some_and(|body| {
            let error = &body["error"];
            error["type"] == "insufficient_quota" || matches!(error["code"].as_str(), Some(
                "insufficient_quota" | "credit_balance_exhausted" | "organization_spend_limit_exceeded"
                | "project_spend_limit_exceeded" | "organization_usage_limit_exceeded"
            ))
        }) => Outcome::Credential,
        429 => Outcome::Throttle(retry_after(headers)),
        503 if channel.provider == Provider::Openai && error().is_some_and(|body| {
            body["error"]["type"] == "service_unavailable_error" && body["error"]["code"] == "server_is_overloaded"
        }) => Outcome::Throttle(retry_after(headers)),
        408 | 500..=599 => Outcome::Failure,
        _ => Outcome::Neutral,
    }
}

pub(crate) fn usage(provider: Provider, api: Api, response: &Value) -> Option<Value> {
    let raw = response
        .get("usage")
        .filter(|usage| usage.is_object())
        .or_else(|| {
            response
                .pointer("/response/usage")
                .filter(|usage| usage.is_object())
        })?;
    let (input_field, output_field, input_details, output_details) = match api {
        Api::Chat => (
            "prompt_tokens",
            "completion_tokens",
            "prompt_tokens_details",
            "completion_tokens_details",
        ),
        Api::Responses => (
            "input_tokens",
            "output_tokens",
            "input_tokens_details",
            "output_tokens_details",
        ),
    };
    let mut input = raw[input_field].as_u64();
    let mut output = raw[output_field].as_u64();
    let mut total = raw["total_tokens"].as_u64();
    let mut cached = raw[input_details]["cached_tokens"].as_u64();
    let mut write = raw[input_details]["cache_write_tokens"].as_u64();
    let mut miss = None;
    let mut eligible = None;
    let mut reasoning = raw[output_details]["reasoning_tokens"].as_u64();
    let mut billed_uncached = None;
    let mut mismatch = false;
    let mut source = match provider {
        Provider::Openai => "openai.usage",
        Provider::Deepseek => "deepseek.usage",
        Provider::OpencodeGo => "opencode_go.usage",
    };

    if provider == Provider::Deepseek && api == Api::Chat {
        let hit = raw["prompt_cache_hit_tokens"].as_u64();
        miss = raw["prompt_cache_miss_tokens"].as_u64();
        mismatch = hit.zip(cached).is_some_and(|(hit, cached)| hit != cached);
        cached = hit.or(cached);
        if let Some(sum) = hit.zip(miss).and_then(|(hit, miss)| hit.checked_add(miss)) {
            mismatch |= input.is_some_and(|input| input != sum);
            if !mismatch {
                eligible = Some(sum);
            }
        }
    }

    let billing = &raw["opencode"];
    let tokens = &billing["tokens"];
    if provider == Provider::OpencodeGo && tokens.is_object() {
        source = "opencode_go.usage.opencode.tokens";
        billed_uncached = tokens["input"].as_u64();
        cached = tokens["cache_read"].as_u64();
        write = tokens["cache_write"].as_u64().or_else(|| {
            tokens["cache_write_5m"]
                .as_u64()?
                .checked_add(tokens["cache_write_1h"].as_u64()?)
        });
        output = tokens["output"].as_u64().or(output);
        reasoning = tokens["reasoning"].as_u64().or(reasoning);
        miss = billed_uncached.and_then(|uncached| uncached.checked_add(write?));
        eligible = miss.and_then(|miss| miss.checked_add(cached?));
        input = eligible.or(input);
        total = eligible
            .and_then(|input| input.checked_add(tokens["output"].as_u64()?))
            .or(total);
    }

    if cached
        .zip(input)
        .is_some_and(|(cached, input)| cached > input)
    {
        mismatch = true;
    }

    let mut normalized = json!({
        "input_tokens": input,
        "output_tokens": output,
        "total_tokens": total,
        "cached_tokens": cached,
        "cache_write_tokens": write,
        "cache_miss_tokens": miss,
        "billed_uncached_input_tokens": billed_uncached,
        "eligible_input_tokens": eligible,
        "reasoning_tokens": reasoning,
        "source": source,
        "meter_mismatch": mismatch,
        "raw": raw,
        "cost": raw.get("cost").filter(|cost| cost.is_number()),
    });
    if provider == Provider::OpencodeGo {
        let normalized = normalized
            .as_object_mut()
            .expect("normalized usage is an object");
        for field in ["allowance", "list_cost", "estimated", "billing_source"] {
            if let Some(value) = billing.get(field) {
                normalized.insert(field.to_owned(), value.clone());
            }
        }
    }
    Some(normalized)
}

#[derive(Debug, thiserror::Error)]
enum DiagnosticError {
    #[error("upstream request timed out")]
    Timeout,
    #[error("upstream transport failed")]
    Transport,
    #[error("upstream returned HTTP {0}")]
    Status(StatusCode),
    #[error("upstream response exceeded diagnostic size limit")]
    Size,
    #[error("upstream returned an invalid diagnostic response")]
    Invalid,
}

#[derive(Debug, thiserror::Error)]
#[error("{error}")]
struct MetadataBodyError {
    status: StatusCode,
    error: DiagnosticError,
}

impl From<reqwest::Error> for DiagnosticError {
    fn from(error: reqwest::Error) -> Self {
        if error.is_timeout() {
            Self::Timeout
        } else {
            Self::Transport
        }
    }
}

async fn bounded_json(
    mut response: Response,
    limit: usize,
) -> std::result::Result<Value, DiagnosticError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(DiagnosticError::Size);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > limit - bytes.len() {
            return Err(DiagnosticError::Size);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| DiagnosticError::Invalid)
}

fn diagnostic_timeout(channel: &Channel) -> Duration {
    Duration::from_millis(channel.timeout_ms).min(DIAGNOSTIC_TIMEOUT)
}

async fn fetch_metadata(
    clients: &Clients,
    channel: &Channel,
    resource: &str,
    allow_http: bool,
    limit: usize,
) -> Result<(StatusCode, Value)> {
    let url = metadata_endpoint(channel, resource, allow_http)?;
    let response = authenticate(clients.client(channel)?.get(url), channel.provider, &channel.key, None)
        .timeout(diagnostic_timeout(channel))
        .send()
        .await
        .map_err(DiagnosticError::from)?;
    let status = response.status();
    if !status.is_success() {
        return Err(DiagnosticError::Status(status).into());
    }
    let body = bounded_json(response, limit)
        .await
        .map_err(|error| MetadataBodyError { status, error })?;
    Ok((status, body))
}

fn catalog_items(body: Value) -> std::result::Result<Vec<Value>, DiagnosticError> {
    let Value::Object(mut root) = body else {
        return Err(DiagnosticError::Invalid);
    };
    let Some(Value::Array(mut items)) = root.remove("data") else {
        return Err(DiagnosticError::Invalid);
    };
    let mut ids = std::collections::HashSet::with_capacity(items.len());
    for item in &mut items {
        let fields = item.as_object_mut().ok_or(DiagnosticError::Invalid)?;
        for field in VERIFIED_FIELDS {
            fields.remove(field);
        }
    }
    for item in &items {
        let id = item["id"]
            .as_str()
            .filter(|id| !id.is_empty())
            .ok_or(DiagnosticError::Invalid)?;
        if !ids.insert(id) {
            return Err(DiagnosticError::Invalid);
        }
    }
    Ok(items)
}

async fn fetch_catalog(
    clients: &Clients,
    channel: &Channel,
    allow_http: bool,
) -> Result<(StatusCode, Vec<Value>)> {
    let (status, body) =
        fetch_metadata(clients, channel, "models", allow_http, CATALOG_LIMIT).await?;
    Ok((
        status,
        catalog_items(body).map_err(|error| MetadataBodyError { status, error })?,
    ))
}

pub(crate) async fn discover(
    clients: &Clients,
    channel: &Channel,
    allow_http: bool,
) -> Result<Vec<Value>> {
    fetch_catalog(clients, channel, allow_http)
        .await
        .map(|(_, items)| items)
}

async fn fetch_usage_limit(
    clients: &Clients,
    channel: &Channel,
    allow_http: bool,
) -> Result<(StatusCode, Value)> {
    ensure!(
        channel.provider == Provider::OpencodeGo,
        "account usage is available only for OpenCode Go"
    );
    let (status, body) = fetch_metadata(clients, channel, "usage", allow_http, USAGE_LIMIT).await?;
    ensure!(
        body["usage"].is_object(),
        MetadataBodyError {
            status,
            error: DiagnosticError::Invalid
        }
    );
    Ok((status, body))
}

pub(crate) async fn usage_limit(
    clients: &Clients,
    channel: &Channel,
    allow_http: bool,
) -> Result<Value> {
    fetch_usage_limit(clients, channel, allow_http)
        .await
        .map(|(_, body)| body)
}

fn elapsed_ms(start: Instant) -> u64 {
    start.elapsed().as_millis() as u64
}

fn failure(error: &anyhow::Error, start: Instant) -> Value {
    let status = match error.downcast_ref::<DiagnosticError>() {
        Some(DiagnosticError::Status(status)) => Some(status.as_u16()),
        _ => error
            .downcast_ref::<MetadataBodyError>()
            .map(|error| error.status.as_u16()),
    };
    json!({"ok": false, "status": status, "elapsed_ms": elapsed_ms(start), "error": error.to_string()})
}

#[derive(Default)]
struct ProbeStream {
    line: Vec<u8>,
    data: Vec<u8>,
    previous_cr: bool,
    event: Option<String>,
    terminal: Option<&'static str>,
    first_payload_ms: Option<u64>,
    usage: Option<Value>,
}

fn has_text(value: &Value) -> bool {
    value.as_str().is_some_and(|value| !value.is_empty())
}

impl ProbeStream {
    fn feed(
        &mut self,
        chunk: &[u8],
        provider: Provider,
        api: Api,
        start: Instant,
    ) -> std::result::Result<(), DiagnosticError> {
        for &byte in chunk {
            if byte == b'\n' && self.previous_cr {
                self.previous_cr = false;
                continue;
            }
            self.previous_cr = byte == b'\r';
            if matches!(byte, b'\r' | b'\n') {
                self.finish_line(provider, api, start)?;
            } else {
                self.line.push(byte);
            }
            if self.terminal.is_some() {
                break;
            }
        }
        Ok(())
    }

    fn finish_line(
        &mut self,
        provider: Provider,
        api: Api,
        start: Instant,
    ) -> std::result::Result<(), DiagnosticError> {
        if self.line.is_empty() {
            if self.data.is_empty() {
                self.event = None;
                return Ok(());
            }
            if api == Api::Chat && self.data == b"[DONE]" {
                self.terminal = Some("completed");
            } else if self.data != b"[DONE]" {
                let payload: Value =
                    serde_json::from_slice(&self.data).map_err(|_| DiagnosticError::Invalid)?;
                if let Some(usage) = usage(provider, api, &payload) {
                    self.usage = Some(usage);
                }
                let kind = payload["type"].as_str().or(self.event.as_deref());
                let model_payload = match api {
                    Api::Chat => for_items(&payload["choices"]).any(|choice| {
                        let delta = &choice["delta"];
                        ["content", "refusal", "reasoning_content"]
                            .iter()
                            .any(|key| has_text(&delta[*key]))
                            || ["tool_calls", "function_call", "audio"]
                                .iter()
                                .any(|key| effective(&delta[*key]))
                    }),
                    Api::Responses => kind.is_some_and(|kind| {
                        kind.starts_with("response.")
                            && kind.ends_with(".delta")
                            && effective(&payload["delta"])
                    }),
                };
                if model_payload {
                    self.first_payload_ms
                        .get_or_insert_with(|| elapsed_ms(start));
                }
                self.terminal = match (api, kind) {
                    (Api::Responses, Some("response.completed")) => Some("completed"),
                    (Api::Responses, Some("response.incomplete")) => Some("incomplete"),
                    (_, Some("response.failed" | "error")) => Some("failed"),
                    _ if effective(&payload["error"]) => Some("failed"),
                    _ => None,
                };
            }
            self.data.clear();
            self.event = None;
        } else if let Some(value) = self.line.strip_prefix(b"data:") {
            if !self.data.is_empty() {
                self.data.push(b'\n');
            }
            self.data
                .extend_from_slice(value.strip_prefix(b" ").unwrap_or(value));
        } else if let Some(value) = self.line.strip_prefix(b"event:") {
            let value = value.strip_prefix(b" ").unwrap_or(value);
            self.event = std::str::from_utf8(value).ok().map(str::to_owned);
        }
        self.line.clear();
        Ok(())
    }
}

async fn read_probe_stream(
    mut response: Response,
    provider: Provider,
    api: Api,
    start: Instant,
    parsed: &mut ProbeStream,
) -> std::result::Result<(), DiagnosticError> {
    if !response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|raw| raw.to_str().ok())
        .is_some_and(|value| {
            value
                .split(';')
                .next()
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"))
        })
    {
        return Err(DiagnosticError::Invalid);
    }
    let mut bytes = 0;
    while let Some(chunk) = response.chunk().await? {
        if chunk.len() > PROBE_LIMIT - bytes {
            return Err(DiagnosticError::Size);
        }
        bytes += chunk.len();
        parsed.feed(&chunk, provider, api, start)?;
        if parsed.terminal.is_some() {
            break;
        }
    }
    Ok(())
}

fn probe_payload(provider: Provider, api: Api, model: &str, stream: bool) -> Value {
    let prompt = "Reply with only OK.";
    match api {
        Api::Chat => {
            let mut body = json!({"model": model, "messages": [{"role": "user", "content": prompt}], "stream": stream});
            let limit = if provider == Provider::Openai {
                "max_completion_tokens"
            } else {
                "max_tokens"
            };
            body[limit] = json!(32);
            if stream {
                body["stream_options"] = json!({"include_usage": true});
            }
            body
        }
        Api::Responses => {
            json!({"model": model, "input": prompt, "stream": stream, "store": false, "max_output_tokens": 32})
        }
    }
}

async fn infer_for_probe(
    client: &Client,
    channel: &Channel,
    key: &str,
    url: Url,
    body: Value,
    api: Api,
    stream: bool,
) -> Value {
    let start = Instant::now();
    let session =
        (channel.provider == Provider::OpencodeGo).then(|| uuid::Uuid::new_v4().to_string());
    let response = match authenticate(client.post(url), channel.provider, key, session.as_deref())
        .timeout(diagnostic_timeout(channel))
        .json(&body)
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => return failure(&DiagnosticError::from(error).into(), start),
    };
    let headers_ms = elapsed_ms(start);
    let status = response.status();
    if !status.is_success() {
        let mut result = failure(&DiagnosticError::Status(status).into(), start);
        result["headers_ms"] = json!(headers_ms);
        return result;
    }
    let mut parsed = ProbeStream::default();
    let read = if stream {
        read_probe_stream(response, channel.provider, api, start, &mut parsed)
            .await
            .map(|()| {
                (
                    parsed.terminal.unwrap_or("truncated"),
                    parsed.first_payload_ms,
                    parsed.usage.take(),
                )
            })
    } else {
        bounded_json(response, PROBE_LIMIT).await.and_then(|body| {
            let terminal = if effective(&body["error"]) {
                "failed"
            } else {
                match api {
                    Api::Chat
                        if body["choices"]
                            .as_array()
                            .is_some_and(|choices| !choices.is_empty()) =>
                    {
                        "completed"
                    }
                    Api::Responses => match body["status"].as_str() {
                        Some("completed") => "completed",
                        Some("incomplete") => "incomplete",
                        Some("failed") => "failed",
                        _ => return Err(DiagnosticError::Invalid),
                    },
                    _ => return Err(DiagnosticError::Invalid),
                }
            };
            let model_payload = match api {
                Api::Chat => {
                    for_items(&body["choices"]).any(|choice| effective(&choice["message"]))
                }
                Api::Responses => effective(&body["output"]),
            };
            Ok((
                terminal,
                model_payload.then(|| elapsed_ms(start)),
                usage(channel.provider, api, &body),
            ))
        })
    };
    match read {
        Ok((terminal, first_payload_ms, usage)) => json!({
            "ok": terminal == "completed", "status": status.as_u16(), "terminal": terminal,
            "headers_ms": headers_ms, "first_payload_ms": first_payload_ms,
            "elapsed_ms": elapsed_ms(start), "usage": usage,
        }),
        Err(error) => json!({
            "ok": false, "status": status.as_u16(), "headers_ms": headers_ms,
            "first_payload_ms": parsed.first_payload_ms, "usage": parsed.usage,
            "elapsed_ms": elapsed_ms(start), "error": error.to_string(),
        }),
    }
}

pub(crate) async fn health_probe(
    clients: &Clients,
    channel: &Channel,
    key: &str,
    model: &str,
    api: Api,
    allow_http: bool,
) -> Value {
    match (
        endpoint(channel, api, model, allow_http),
        clients.client(channel),
    ) {
        (Ok(url), Ok(client)) => {
            infer_for_probe(
                &client,
                channel,
                key,
                url,
                probe_payload(channel.provider, api, model, false),
                api,
                false,
            )
            .await
        }
        (Err(error), _) | (_, Err(error)) => failure(&error, Instant::now()),
    }
}

pub(crate) async fn probe(
    clients: &Clients,
    channel: &Channel,
    model: &str,
    allow_http: bool,
) -> Value {
    let listing = async {
        let start = Instant::now();
        match fetch_catalog(clients, channel, allow_http).await {
            Ok((status, items)) => (
                json!({"ok": true, "status": status.as_u16(), "elapsed_ms": elapsed_ms(start),
                    "count": items.len(), "model_available": model_metadata(&items, model).is_some()}),
                Some(items),
            ),
            Err(error) => (failure(&error, start), None),
        }
    };
    let account_usage = async {
        if channel.provider != Provider::OpencodeGo {
            return json!({"supported": false});
        }
        let start = Instant::now();
        match fetch_usage_limit(clients, channel, allow_http).await {
            Ok((status, usage)) => {
                json!({"ok": true, "status": status.as_u16(), "elapsed_ms": elapsed_ms(start), "data": usage})
            }
            Err(error) => failure(&error, start),
        }
    };
    let ((listing, discovered), account_usage) = tokio::join!(listing, account_usage);
    let saved = model_metadata(&channel.catalog, model);
    let model_info = match discovered.as_deref() {
        Some(items) => model_metadata(items, model).map(|entry| {
            let mut entry = entry.clone();
            if let Some(saved) = saved {
                copy_verified_flags(&mut entry, saved);
            }
            entry
        }),
        None => saved.cloned(),
    };
    let client = clients.client(channel);
    let mut result = json!({"model_listing": listing, "usage_limit": account_usage});
    for (api, key) in [(Api::Chat, "chat"), (Api::Responses, "responses")] {
        let mut variants = Map::new();
        let endpoint = if model.is_empty() {
            Err(anyhow!("choose an upstream model to probe inference"))
        } else {
            inference_endpoint(channel, api, model_info.as_ref(), allow_http)
        };
        for (stream, key) in [(false, "non_stream"), (true, "stream")] {
            let variant = match (&endpoint, &client) {
                (Ok(url), Ok(client)) => {
                    infer_for_probe(
                        client,
                        channel,
                        &channel.key,
                        url.clone(),
                        probe_payload(channel.provider, api, model, stream),
                        api,
                        stream,
                    )
                    .await
                }
                (Err(error), _) | (_, Err(error)) => failure(error, Instant::now()),
            };
            variants.insert(key.to_owned(), variant);
        }
        result[key] = Value::Object(variants);
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::response::IntoResponse;
    use axum::routing::{get, post};
    use axum::{Json, Router};

    fn go_channel() -> Channel {
        Channel {
            provider: Provider::OpencodeGo,
            base_url: "https://opencode.ai/inference/go/openai/v1/".into(),
            catalog: vec![json!({
                "id": "coding-model", "type": "chat",
                "api": {"chat-completions": {"base_url": "https://opencode.ai/native/v1/"}},
                "modalities": {"input": ["text", "image/png"]},
            })],
            ..Channel::default()
        }
    }

    #[test]
    fn native_go_origin_and_verified_conversion() {
        let mut channel = go_channel();
        let model = "coding-model";
        assert_eq!(
            endpoint(&channel, Api::Chat, model, false)
                .unwrap()
                .as_str(),
            "https://opencode.ai/native/v1/chat/completions"
        );
        assert!(endpoint(&channel, Api::Responses, model, false).is_err());
        assert_eq!(
            supports(&channel, Api::Responses, model, &json!({})).unwrap_err(),
            "model"
        );

        channel.catalog[0]["verified_conversions"] = json!({"responses": true});
        assert_eq!(
            endpoint(&channel, Api::Responses, model, false)
                .unwrap()
                .as_str(),
            "https://opencode.ai/inference/go/openai/v1/responses"
        );
        assert!(supports(&channel, Api::Responses, model, &json!({"store": false})).is_ok());
        assert_eq!(
            supports(
                &channel,
                Api::Responses,
                model,
                &json!({"previous_response_id": "r"})
            )
            .unwrap_err(),
            "previous_response_id"
        );
        assert_eq!(supports(&channel, Api::Responses, model, &json!({
            "input": [{"content": [{"type": "input_image", "image_url": "https://example.com/image"}]}],
        })).unwrap_err(), "input");

        for untrusted in [
            "https://other.example/v1",
            "https://opencode.ai:444/v1",
            "https://a:secret@opencode.ai/v1",
        ] {
            channel.catalog[0]["api"]["chat-completions"]["base_url"] = json!(untrusted);
            assert!(endpoint(&channel, Api::Chat, model, false).is_err());
        }
        assert!(validate_base_url("http://127.0.0.1:3000", false).is_err());
        assert!(validate_base_url("http://127.0.0.1:3000", true).is_ok());
        assert!(validate_base_url("http://[::1]:3000", true).is_ok());
        assert!(validate_base_url("http://example.com", true).is_err());
        assert!(validate_base_url("https://opencode.ai/v1?token=secret", false).is_err());
    }

    #[test]
    fn deepseek_filters_semantic_loss() {
        let channel = Channel {
            provider: Provider::Deepseek,
            ..Channel::default()
        };
        let model = "deepseek-flash";
        assert!(supports(
            &channel,
            Api::Responses,
            model,
            &json!({
                "previous_response_id": null, "store": false, "background": false,
                "include": [], "truncation": "disabled", "parallel_tool_calls": true,
            })
        )
        .is_ok());
        for (body, parameter) in [
            (json!({"store": true}), "store"),
            (json!({"parallel_tool_calls": false}), "parallel_tool_calls"),
            (json!({"tools": [{"type": "file_search"}]}), "tools"),
            (
                json!({"input": [{"type": "reasoning", "encrypted_content": "ciphertext"}]}),
                "input",
            ),
        ] {
            assert_eq!(
                supports(&channel, Api::Responses, model, &body).unwrap_err(),
                parameter
            );
        }
        assert_eq!(
            supports(
                &channel,
                Api::Chat,
                model,
                &json!({"messages": [{"role": "developer"}]})
            )
            .unwrap_err(),
            "messages"
        );
    }

    #[test]
    fn preserves_billing_and_validates_cache_meters() {
        let go = usage(Provider::OpencodeGo, Api::Chat, &json!({"usage": {
            "prompt_tokens": 10, "completion_tokens": 30, "cost": 0,
            "opencode": {"billing_source": "go", "allowance": 0.01, "list_cost": 0.02, "tokens": {
                "input": 10, "output": 30, "cache_read": 50,
                "cache_write_5m": 15, "cache_write_1h": 5, "reasoning": 20, "new_meter": 12,
            }},
        }})).unwrap();
        assert_eq!(go["input_tokens"], 80);
        assert_eq!(go["output_tokens"], 30);
        assert_eq!(go["total_tokens"], 110);
        assert_eq!(go["eligible_input_tokens"], 80);
        assert_eq!(go["cached_tokens"], 50);
        assert_eq!(go["cache_write_tokens"], 20);
        assert_eq!(go["cache_miss_tokens"], 30);
        assert_eq!(go["billed_uncached_input_tokens"], 10);
        assert_eq!(go["cost"], 0);
        assert_eq!(go["allowance"], 0.01);
        assert_eq!(go["raw"]["opencode"]["tokens"]["new_meter"], 12);

        let deepseek = usage(
            Provider::Deepseek,
            Api::Chat,
            &json!({"usage": {
                "prompt_tokens": 18, "prompt_cache_hit_tokens": 12, "prompt_cache_miss_tokens": 6,
                "prompt_tokens_details": {"cached_tokens": 11},
            }}),
        )
        .unwrap();
        assert_eq!(deepseek["cached_tokens"], 12);
        assert!(deepseek["eligible_input_tokens"].is_null());
        assert_eq!(deepseek["meter_mismatch"], true);

        let nested = usage(Provider::Openai, Api::Responses, &json!({"response": {"usage": {
            "input_tokens": 80, "output_tokens": 12, "input_tokens_details": {"cached_tokens": 40},
        }}})).unwrap();
        assert_eq!(nested["input_tokens"], 80);
        assert_eq!(nested["cached_tokens"], 40);
        assert!(nested["eligible_input_tokens"].is_null());
        assert!(usage(Provider::Openai, Api::Chat, &json!({"usage": null})).is_none());
    }

    #[test]
    fn outcome_distinguishes_credentials_throttle_and_parameters() {
        let channel = Channel::default();
        let mut headers = HeaderMap::new();
        headers.insert(RETRY_AFTER, "20".parse().unwrap());
        assert!(
            matches!(outcome(&channel, StatusCode::TOO_MANY_REQUESTS, &headers, None),
            Outcome::Throttle(delay) if delay == Duration::from_secs(20))
        );
        assert!(matches!(
            outcome(
                &channel,
                StatusCode::TOO_MANY_REQUESTS,
                &headers,
                Some(br#"{"error":{"code":"insufficient_quota"}}"#)
            ),
            Outcome::Credential
        ));
        assert!(matches!(
            outcome(
                &go_channel(),
                StatusCode::FORBIDDEN,
                &headers,
                Some(br#"{"type":"error","error":{"type":"EntitlementError"}}"#)
            ),
            Outcome::Credential
        ));
        assert!(matches!(
            outcome(&channel, StatusCode::UNPROCESSABLE_ENTITY, &headers, None),
            Outcome::Neutral
        ));
        assert!(matches!(
            outcome(&channel, StatusCode::SERVICE_UNAVAILABLE, &headers, None),
            Outcome::Failure
        ));
    }

    #[test]
    fn probe_stream_handles_keepalives_and_split_multiline_events() {
        let start = Instant::now();
        let mut parsed = ProbeStream::default();
        parsed
            .feed(
                b": keep-alive\r\n\r\nevent: response.created\r\ndata: {}\r\n\r\n",
                Provider::Deepseek,
                Api::Responses,
                start,
            )
            .unwrap();
        assert_eq!(parsed.first_payload_ms, None);
        for chunk in b"event: response.output_text.delta\r\ndata: {\r\ndata: \"delta\":\"OK\"}\r\n\r\nevent: response.completed\r\ndata: {\"response\":{\"usage\":{\"input_tokens\":5}}}\r\n\r\n".chunks(13) {
            parsed.feed(chunk, Provider::Deepseek, Api::Responses, start).unwrap();
        }
        assert_eq!(parsed.terminal, Some("completed"));
        assert!(parsed.first_payload_ms.is_some());
        assert_eq!(parsed.usage.unwrap()["input_tokens"], 5);
    }

    #[tokio::test]
    async fn upstream_connections_are_reused_across_request_timeouts() {
        use axum::extract::ConnectInfo;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let upstream = Router::new().route(
            "/",
            get(|ConnectInfo(peer): ConnectInfo<SocketAddr>, headers: HeaderMap| async move {
                Json(json!({"peer": peer.to_string(), "auth": headers["authorization"].to_str().unwrap()}))
            }),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, upstream.into_make_service_with_connect_info::<SocketAddr>())
                .await
                .unwrap();
        });
        let clients = Clients::new();
        let mut channel = Channel {
            key: "first-account".into(),
            ..Channel::default()
        };
        let request = |channel: &Channel| {
            authenticate(clients.client(channel).unwrap().get(&origin), channel.provider, &channel.key, None)
                .timeout(Duration::from_millis(channel.timeout_ms))
        };
        let first: Value = request(&channel).send().await.unwrap().json().await.unwrap();

        channel.key = "second-account".into();
        channel.timeout_ms += 1_000;
        let second: Value = request(&channel).send().await.unwrap().json().await.unwrap();
        assert_eq!(first["peer"], second["peer"]);
        assert_eq!(first["auth"], "Bearer first-account");
        assert_eq!(second["auth"], "Bearer second-account");

        channel.connect_timeout_ms += 1_000;
        let third: Value = request(&channel).send().await.unwrap().json().await.unwrap();
        assert_ne!(second["peer"], third["peer"]);
        server.abort();
    }

    #[tokio::test]
    async fn probe_walks_go_endpoints_and_reports_safe_redirect_status() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let catalog = json!({"object": "list", "data": [{
            "id": "coding-model", "api": {"chat-completions": {"base_url": format!("{origin}/native")}},
            "verified_features": {"chat-completions": {"store": true}},
        }]});
        let upstream = Router::new()
            .route("/inference/go/v1/models", get(move |headers: HeaderMap| async move {
                assert_eq!(headers["authorization"], "Bearer probe-secret");
                Json(catalog)
            }))
            .route("/inference/go/v1/usage", get(|headers: HeaderMap| async move {
                match headers["authorization"].to_str().unwrap() {
                    "Bearer limit-secret" => Json(json!({"usage": {"rolling": {
                        "status": "ok", "percent": 30, "resetsAt": "2027-01-01T00:00:00Z",
                    }}})).into_response(),
                    "Bearer oversized" => " ".repeat(USAGE_LIMIT + 1).into_response(),
                    _ => (StatusCode::TEMPORARY_REDIRECT, [("location", "/never-follow")], "probe-secret").into_response(),
                }
            }))
            .route("/never-follow", get(|| async { Json(json!({"usage": {}})) }))
            .route("/native/chat/completions", post(|headers: HeaderMap, Json(body): Json<Value>| async move {
                assert_eq!(headers["authorization"], "Bearer probe-secret");
                assert_eq!(headers["user-agent"], USER_AGENT);
                assert!(uuid::Uuid::parse_str(headers["x-opencode-session"].to_str().unwrap()).is_ok());
                if body["stream"] == true {
                    assert_eq!(body["stream_options"]["include_usage"], true);
                    return ([("content-type", "text/event-stream")], concat!(
                        "data: {\"choices\":[{\"delta\":{\"content\":\"OK\"}}]}\n\n",
                        "data: {\"choices\":[],\"usage\":{\"completion_tokens\":1}}\n\n",
                        "data: [DONE]\n\n",
                    )).into_response();
                }
                Json(json!({"choices": [{"message": {"content": "OK"}}], "usage": {"completion_tokens": 1}})).into_response()
            }))
            .route("/inference/go/openai/v1/responses", post(|Json(body): Json<Value>| async move {
                if body["stream"] == true {
                    return ([("content-type", "text/event-stream")], concat!(
                        "data: {\"type\":\"response.output_text.delta\",\"delta\":\"OK\"}\n\n",
                        "data: {\"type\":\"response.completed\",\"response\":{\"usage\":{\"output_tokens\":1}}}\n\n",
                    )).into_response();
                }
                Json(json!({"status": "completed", "output": [{"type": "message"}], "usage": {"output_tokens": 1}})).into_response()
            }));
        let server = tokio::spawn(async move { axum::serve(listener, upstream).await.unwrap() });
        let channel = Channel {
            provider: Provider::OpencodeGo,
            base_url: origin,
            key: "probe-secret".into(),
            timeout_ms: 2_000,
            catalog: vec![
                json!({"id": "coding-model", "verified_conversions": {"responses": true}}),
            ],
            ..Channel::default()
        };
        let clients = Clients::new();
        let catalog = discover(&clients, &channel, true).await.unwrap();
        assert!(catalog[0]["verified_features"].is_null());
        let report = probe(&clients, &channel, "coding-model", true).await;
        assert_eq!(report["model_listing"]["status"], 200);
        assert_eq!(report["usage_limit"]["status"], 307);
        assert!(!report.to_string().contains("probe-secret"));
        for api in ["chat", "responses"] {
            for mode in ["stream", "non_stream"] {
                assert_eq!(report[api][mode]["status"], 200, "{report}");
                assert_eq!(report[api][mode]["ok"], true, "{report}");
                assert_eq!(report[api][mode]["usage"]["output_tokens"], 1);
                assert!(report[api][mode]["first_payload_ms"].is_number());
            }
        }
        let mut account = channel.clone();
        account.key = "limit-secret".into();
        let meters = usage_limit(&clients, &account, true).await.unwrap();
        assert_eq!(meters["usage"]["rolling"]["percent"], 30);
        account.key = "oversized".into();
        let error = usage_limit(&clients, &account, true).await.unwrap_err();
        assert_eq!(
            error.to_string(),
            "upstream response exceeded diagnostic size limit"
        );
        assert_eq!(clients.profiles.len(), 1);
        server.abort();
    }
}
