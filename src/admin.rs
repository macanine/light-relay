use std::{
    collections::{BTreeMap, HashMap, HashSet},
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use argon2::{
    password_hash::{PasswordHash, SaltString},
    Argon2, PasswordHasher, PasswordVerifier,
};
use axum::{
    extract::{Path, Query, RawQuery, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::{get, post, put},
    Extension, Json, Router,
};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::Semaphore;
use url::Url;
use uuid::Uuid;

use crate::{
    analytics, now, provider,
    proxy::{model_probe_detail, resolve_probe_model, ModelProbeSample, ProbeSource},
    types::{
        request_cost, AccessKey, Api, Channel, ModelPrice, ModelRoute, Provider, RouteEvent, Settings,
        UpstreamKey,
    },
    App,
};

const COOKIE: &str = "light_relay_admin";
const SESSION_SECS: i64 = 8 * 60 * 60;
const INITIAL_PASSWORD: &str = "123456";
const MAX_PASSWORD_BYTES: usize = 1024;
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const MAX_LOGIN_ATTEMPTS: usize = 12;
static MANUAL_PROBES: Semaphore = Semaphore::const_new(6);

#[derive(Default)]
struct Admin {
    attempts: Mutex<Vec<Instant>>,
    writes: tokio::sync::Mutex<()>,
    origin: Option<Url>,
}

pub(crate) fn router(app: Arc<App>) -> Router<Arc<App>> {
    let admin = Arc::new(Admin {
        origin: std::env::var("LIGHT_RELAY_ADMIN_ORIGIN")
            .ok()
            .and_then(|origin| Url::parse(&origin).ok()),
        ..Admin::default()
    });
    let protected = Router::new()
        .route("/channels", get(channels).post(create_channel))
        .route("/channels/{id}", put(update_channel).delete(delete_channel))
        .route("/channels/{id}/routes", put(sync_channel_routes))
        .route("/channels/{id}/reset", post(reset_channel))
        .route("/channels/{id}/catalog/verify", post(verify_catalog))
        .route("/channels/{id}/models/refresh", post(refresh_models))
        .route("/channels/{id}/usage-limit", get(usage_limit))
        .route("/channels/test-batch", post(batch_channel_test))
        .route("/channel-models", post(channel_models))
        .route("/channel-tests", post(channel_test))
        .route("/models", get(models).post(create_model))
        .route("/models/{id}", put(update_model).delete(delete_model))
        .route("/settings", get(settings).put(update_settings))
        .route("/keys", get(keys).post(create_key))
        .route("/keys/{id}", put(update_key).delete(delete_key))
        .route("/keys/{id}/usage", get(key_usage))
        .route("/sessions", get(sessions))
        .route("/sessions/{id}/migrations", get(migrations))
        .route("/resource-bindings", post(resource_binding))
        .route("/logs", get(logs))
        .route("/logs/summary", get(logs_summary))
        .route("/logs/{id}", get(log_detail))
        .route("/stats", get(stats))
        .route("/stats/timeseries", get(stats_timeseries))
        .route("/stats/daily", get(stats_daily))
        .route("/analytics/dashboard", get(analytics_dashboard))
        .route("/analytics/dashboard/models", get(analytics_dashboard_models))
        .route("/analytics/dashboard/channels", get(analytics_dashboard_channels))
        .route("/analytics/heatmap", get(analytics_heatmap))
        .route("/analytics/cube", get(analytics_cube))
        .route("/analytics/rhythm", get(analytics_rhythm))
        .route("/analytics/requests", get(analytics_requests))
        .route("/analytics/trends/usage", get(analytics_trends_usage))
        .route("/analytics/trends/telemetry", get(analytics_trends_telemetry))
        .route("/analytics/requests/facets", get(analytics_request_facets))
        .route("/analytics/requests/{id}", get(analytics_request))
        .route("/settings/alert-test", post(alert_test))
        .route("/routing/events", get(routing_events))
        .route("/routing/history", get(routing_history))
        .route("/routing/plan", get(routing_plan))
        .route("/health", get(health))
        .route("/health/probes", post(model_probe))
        .route("/audit", get(audit_log))
        .route("/playground/chat", post(playground))
        .route("/pricing/openrouter", get(openrouter_prices))
        .route("/config/export", get(export_config))
        .route("/logs/export", get(export_logs))
        .route("/logout", post(logout));
    protected
        .merge(
            Router::new()
                .route("/session", get(session))
                .route("/login", post(login))
                .route("/password", put(change_password)),
        )
        .layer(Extension(admin))
        .layer(middleware::from_fn_with_state(app, record_change))
        .layer(middleware::from_fn(no_store))
}

/// Writes that only read or test upstreams; they change nothing and are not audited.
const UNAUDITED_WRITES: [&str; 6] = [
    "/playground/chat",
    "/channel-models",
    "/channel-tests",
    "/channels/test-batch",
    "/health/probes",
    "/settings/alert-test",
];

/// Records every configuration-changing admin call (method, path, outcome, client IP). Bodies are
/// never stored, so secrets such as upstream keys or passwords cannot reach the audit log.
async fn record_change(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let path = request.uri().path().trim_start_matches("/admin/v1").to_owned();
    let ip = crate::limits::client_ip(request.headers(), request.extensions(), app.trust_proxy_headers);
    let response = next.run(request).await;
    if !matches!(method, Method::GET | Method::HEAD | Method::OPTIONS)
        && !UNAUDITED_WRITES.contains(&path.as_str())
    {
        let detail = json!({
            "method": method.as_str(),
            "status": response.status().as_u16(),
            "ip": ip.map(|ip| ip.to_string()),
        });
        let action = format!("{} {}", method.as_str(), path);
        if let Err(error) = app.store.append_audit(&action, &path, &detail).await {
            tracing::warn!(%error, "audit log write failed");
        }
    }
    response
}

/// Chat Completions on behalf of the signed-in admin, routed exactly like client traffic and
/// logged with key id `playground`.
async fn playground(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    request: Request,
) -> Result<Response> {
    authorize(&app, &admin, request.headers(), true).await?;
    Ok(crate::proxy::forward(app, request, Api::Chat, crate::proxy::Origin::Playground).await)
}

/// Suggested prices for every concrete public model, matched against the OpenRouter catalog.
async fn openrouter_prices(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let catalog = crate::pricing::catalog()
        .await
        .map_err(|_| Error(StatusCode::BAD_GATEWAY, "无法获取 OpenRouter 价格目录"))?;
    let snapshot = app.snapshot.load();
    let mut models: BTreeMap<&str, (Vec<&str>, Option<Provider>)> = BTreeMap::new();
    for route in snapshot.routes.iter().filter(|route| !route.model.contains('*')) {
        let provider = snapshot
            .channels
            .iter()
            .find(|channel| channel.id == route.channel_id)
            .map(|channel| channel.provider);
        let entry = models.entry(route.model.as_str()).or_insert((Vec::new(), provider));
        if !route.upstream_model.contains('*') {
            entry.0.push(route.upstream_model.as_str());
        }
    }
    let suggestions: Vec<Value> = models
        .into_iter()
        .map(|(model, (upstream, provider))| crate::pricing::suggest(&catalog, model, &upstream, provider))
        .collect();
    Ok(Json(json!({ "catalog_size": catalog.len(), "suggestions": suggestions })))
}

async fn audit_log(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let limit = filters.get("limit").and_then(|v| v.parse().ok()).unwrap_or(50_i64).clamp(1, 500);
    let offset = filters.get("offset").and_then(|v| v.parse().ok()).unwrap_or(0_i64).max(0);
    Ok(Json(app.store.audit_entries(limit, offset).await.map_err(failed)?))
}

/// Configuration snapshot for backup or review. Upstream secrets and key digests are omitted.
async fn export_config(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    let body = json!({
        "exported_at": now(),
        "config_version": snapshot.version,
        "channels": snapshot.channels.iter().map(public_channel).collect::<Vec<_>>(),
        "routes": snapshot.routes,
        "keys": snapshot.keys.iter().map(public_key).collect::<Vec<_>>(),
        "settings": snapshot.settings,
    });
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("application/json")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"light-relay-config.json\""),
            ),
        ],
        serde_json::to_string_pretty(&body).map_err(|error| failed(error.into()))?,
    )
        .into_response())
}

fn csv_field(value: &Value) -> String {
    let text = match value {
        Value::Null => String::new(),
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    // Quote every field and neutralize spreadsheet formula prefixes.
    let text = if text.starts_with(['=', '+', '-', '@']) && !text.parse::<f64>().is_ok() {
        format!("'{text}")
    } else {
        text
    };
    format!("\"{}\"", text.replace('"', "\"\""))
}

/// Request logs matching the usual log filters as CSV, newest first, capped at 50k rows.
async fn export_logs(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(mut filters): Query<Filters>,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    filters.insert("limit".into(), "50000".into());
    filters.remove("offset");
    let rows = app.store.list("logs_export", &filters).await.map_err(failed)?;
    // Column name and JSON pointer into the stored log record.
    const COLUMNS: [(&str, &str); 21] = [
        ("request_id", "/request_id"),
        ("at", "/at"),
        ("origin", "/origin"),
        ("api", "/api"),
        ("model", "/model"),
        ("upstream_model", "/upstream_model"),
        ("channel_id", "/channel_id"),
        ("key_id", "/key_id"),
        ("status", "/status"),
        ("outcome", "/outcome"),
        ("error", "/error"),
        ("input_tokens", "/usage/input_tokens"),
        ("output_tokens", "/usage/output_tokens"),
        ("cached_tokens", "/usage/cached_tokens"),
        ("cache_write_tokens", "/usage/cache_write_tokens"),
        ("reasoning_tokens", "/usage/reasoning_tokens"),
        ("cost_usd", "/cost_usd"),
        ("ttft_ms", "/ttft_ms"),
        ("elapsed_ms", "/elapsed_ms"),
        ("retries", "/retries"),
        ("failover", "/failover"),
    ];
    let mut csv = String::from("\u{feff}");
    csv.push_str(&COLUMNS.map(|(name, _)| name).join(","));
    csv.push('\n');
    for row in rows.as_array().into_iter().flatten() {
        let line: Vec<String> = COLUMNS
            .iter()
            .map(|(_, pointer)| csv_field(row.pointer(pointer).unwrap_or(&Value::Null)))
            .collect();
        csv.push_str(&line.join(","));
        csv.push('\n');
    }
    Ok((
        [
            (header::CONTENT_TYPE, HeaderValue::from_static("text/csv; charset=utf-8")),
            (
                header::CONTENT_DISPOSITION,
                HeaderValue::from_static("attachment; filename=\"light-relay-logs.csv\""),
            ),
        ],
        csv,
    )
        .into_response())
}

async fn no_store(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

type Filters = HashMap<String, String>;
type Result<T = Json<Value>> = std::result::Result<T, Error>;

struct Error(StatusCode, &'static str);

impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}

fn bad(message: &'static str) -> Error {
    Error(StatusCode::BAD_REQUEST, message)
}
fn missing() -> Error {
    Error(StatusCode::NOT_FOUND, "找不到该资源")
}
fn failed(error: anyhow::Error) -> Error {
    tracing::warn!(error = %error, "admin operation failed");
    Error(StatusCode::INTERNAL_SERVER_ERROR, "管理操作失败")
}
fn upstream_failed(_: anyhow::Error) -> Error {
    Error(StatusCode::BAD_GATEWAY, "上游操作失败")
}

fn text_header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers.get(name)?.to_str().ok()
}

fn cookie(headers: &HeaderMap) -> Option<&str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|value| value.to_str().ok())
        .flat_map(|value| value.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(name, value)| (name == COOKIE).then_some(value))
}

fn loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(domain)) => domain == "localhost",
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

// The configured public origin also covers reverse proxies that rewrite Host.
fn check_origin(admin: &Admin, headers: &HeaderMap) -> Result<bool> {
    let forbidden = || Error(StatusCode::FORBIDDEN, "请求来源不受信任");
    if headers.contains_key(header::ORIGIN) {
        let origin = text_header(headers, "origin")
            .and_then(|value| Url::parse(value).ok())
            .ok_or_else(forbidden)?;
        if origin.scheme() != "https" && !(origin.scheme() == "http" && loopback(&origin)) {
            return Err(forbidden());
        }
        let matches = if let Some(expected) = &admin.origin {
            origin.origin() == expected.origin()
        } else {
            text_header(headers, "host")
                .and_then(|host| Url::parse(&format!("{}://{host}", origin.scheme())).ok())
                .is_some_and(|host| origin.origin() == host.origin())
        };
        if !matches {
            return Err(forbidden());
        }
        return Ok(origin.scheme() == "https");
    }
    if text_header(headers, "sec-fetch-site")
        .is_some_and(|site| site != "same-origin" && site != "none")
    {
        return Err(forbidden());
    }
    Ok(admin.origin.as_ref().map_or_else(
        || {
            !text_header(headers, "host")
                .and_then(|host| Url::parse(&format!("http://{host}")).ok())
                .is_some_and(|url| loopback(&url))
        },
        |origin| origin.scheme() == "https",
    ))
}

fn csrf(app: &App, session: &str) -> String {
    app.crypto.digest(&format!("admin-csrf:{session}"))
}

fn session_digest(app: &App, cookie: &str) -> String {
    app.crypto.digest(&format!("admin-session:{cookie}"))
}

async fn lookup_session(app: &App, value: &str) -> Result<Option<(i64, bool)>> {
    if value.len() != 46 || !value.starts_with("lr_") {
        return Ok(None);
    }
    app.store
        .admin_session(&session_digest(app, value))
        .await
        .map_err(failed)
}

fn unauthorized() -> Error {
    Error(StatusCode::UNAUTHORIZED, "请先登录管理面板")
}

async fn require_session<'a>(
    app: &App,
    admin: &Admin,
    headers: &'a HeaderMap,
    write: bool,
) -> Result<(&'a str, i64, bool)> {
    let value = cookie(headers).ok_or_else(unauthorized)?;
    let (revision, must_change) = lookup_session(app, value).await?.ok_or_else(unauthorized)?;
    if write {
        check_origin(admin, headers)?;
        if !text_header(headers, "x-csrf-token")
            .is_some_and(|token| app.crypto.matches(&csrf(app, value), token))
        {
            return Err(Error(StatusCode::FORBIDDEN, "安全校验失败，请刷新后重试"));
        }
    }
    Ok((value, revision, must_change))
}

async fn authorize(app: &App, admin: &Admin, headers: &HeaderMap, write: bool) -> Result<()> {
    let (_, _, must_change) = require_session(app, admin, headers, write).await?;
    if must_change {
        return Err(Error(StatusCode::FORBIDDEN, "请先修改初始密码"));
    }
    Ok(())
}

async fn session(State(app): State<Arc<App>>, headers: HeaderMap) -> Result {
    if let Some(value) = cookie(&headers) {
        if let Some((_, must_change)) = lookup_session(&app, value).await? {
            return Ok(Json(session_payload(&app, value, must_change)));
        }
    }
    Ok(Json(
        json!({"authenticated": false, "csrf": null, "must_change_password": false}),
    ))
}

fn session_payload(app: &App, value: &str, must_change: bool) -> Value {
    json!({"authenticated": true, "csrf": csrf(app, value), "must_change_password": must_change})
}

fn session_response(app: &App, value: &str, must_change: bool, secure: bool) -> Response {
    (
        [(header::SET_COOKIE, set_cookie(value, secure, SESSION_SECS))],
        Json(session_payload(app, value, must_change)),
    )
        .into_response()
}

fn hash_password(password: &str) -> anyhow::Result<String> {
    let salt = SaltString::generate(&mut rand::rngs::OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|error| anyhow::anyhow!("password hashing failed: {error}"))
}

pub(crate) async fn initialize(store: &crate::store::Store) -> anyhow::Result<()> {
    if store.admin_credential().await?.is_none() {
        let hash = tokio::task::spawn_blocking(|| hash_password(INITIAL_PASSWORD)).await??;
        store.initialize_admin(&hash).await?;
    }
    Ok(())
}

async fn verify_password(password: String, hash: String) -> Result<bool> {
    tokio::task::spawn_blocking(move || {
        PasswordHash::new(&hash).is_ok_and(|hash| {
            Argon2::default()
                .verify_password(password.as_bytes(), &hash)
                .is_ok()
        })
    })
    .await
    .map_err(|error| failed(error.into()))
}

fn start_attempt(admin: &Admin) -> Result<Instant> {
    let mut attempts = admin.attempts.lock().unwrap();
    let attempt = Instant::now();
    attempts.retain(|previous| attempt.duration_since(*previous) < LOGIN_WINDOW);
    if attempts.len() >= MAX_LOGIN_ATTEMPTS {
        return Err(Error(
            StatusCode::TOO_MANY_REQUESTS,
            "尝试次数过多，请稍后重试",
        ));
    }
    attempts.push(attempt);
    Ok(attempt)
}

fn finish_attempt(admin: &Admin, attempt: Instant) {
    admin
        .attempts
        .lock()
        .unwrap()
        .retain(|previous| *previous != attempt);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Login {
    password: String,
}

async fn login(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Login>,
) -> Result<Response> {
    let secure = check_origin(&admin, &headers)?;
    if body.password.is_empty() || body.password.len() > MAX_PASSWORD_BYTES {
        return Err(bad("请输入有效的管理员密码"));
    }
    let attempt = start_attempt(&admin)?;
    let (hash, revision, must_change) = app
        .store
        .admin_credential()
        .await
        .map_err(failed)?
        .ok_or_else(|| failed(anyhow::anyhow!("administrator is not initialized")))?;
    if !verify_password(body.password, hash).await? {
        return Err(Error(StatusCode::UNAUTHORIZED, "管理员密码错误"));
    }
    finish_attempt(&admin, attempt);
    let value = app.crypto.issue_key();
    if !app
        .store
        .issue_admin_session(
            &session_digest(&app, &value),
            revision,
            now() + SESSION_SECS,
        )
        .await
        .map_err(failed)?
    {
        return Err(Error(StatusCode::CONFLICT, "密码已变更，请重新登录"));
    }
    if let Some(previous) = cookie(&headers) {
        app.store
            .revoke_admin_session(&session_digest(&app, previous))
            .await
            .map_err(failed)?;
    }
    Ok(session_response(&app, &value, must_change, secure))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PasswordChange {
    current_password: String,
    new_password: String,
}

async fn change_password(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<PasswordChange>,
) -> Result<Response> {
    let (_, session_revision, _) = require_session(&app, &admin, &headers, true).await?;
    let secure = check_origin(&admin, &headers)?;
    if body.current_password.is_empty() || body.current_password.len() > MAX_PASSWORD_BYTES {
        return Err(bad("请输入有效的当前密码"));
    }
    if body.new_password.chars().count() < 8
        || body.new_password.len() > MAX_PASSWORD_BYTES
        || body.new_password.trim().is_empty()
    {
        return Err(bad("新密码至少需要 8 个字符，且不能仅由空白组成"));
    }
    if body.new_password == INITIAL_PASSWORD || body.new_password == body.current_password {
        return Err(bad("新密码必须不同于当前密码和初始密码"));
    }
    let attempt = start_attempt(&admin)?;
    let (hash, revision, _) = app
        .store
        .admin_credential()
        .await
        .map_err(failed)?
        .ok_or_else(unauthorized)?;
    if revision != session_revision {
        return Err(unauthorized());
    }
    if !verify_password(body.current_password, hash).await? {
        return Err(Error(StatusCode::FORBIDDEN, "当前密码错误"));
    }
    finish_attempt(&admin, attempt);
    let hash = tokio::task::spawn_blocking(move || hash_password(&body.new_password))
        .await
        .map_err(|error| failed(error.into()))?
        .map_err(failed)?;
    let value = app.crypto.issue_key();
    if !app
        .store
        .change_admin_password(
            revision,
            &hash,
            &session_digest(&app, &value),
            now() + SESSION_SECS,
        )
        .await
        .map_err(failed)?
    {
        return Err(Error(
            StatusCode::CONFLICT,
            "密码已在其他会话中修改，请重新登录",
        ));
    }
    Ok(session_response(&app, &value, false, secure))
}

fn set_cookie(value: &str, secure: bool, max_age: i64) -> String {
    let secure = if secure { "; Secure" } else { "" };
    format!(
        "{COOKIE}={value}; Path=/admin/v1; Max-Age={max_age}; HttpOnly; SameSite=Strict{secure}"
    )
}

async fn logout(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    let (value, _, _) = require_session(&app, &admin, &headers, true).await?;
    let secure = check_origin(&admin, &headers)?;
    app.store
        .revoke_admin_session(&session_digest(&app, value))
        .await
        .map_err(failed)?;
    Ok((
        StatusCode::NO_CONTENT,
        [(header::SET_COOKIE, set_cookie("", secure, 0))],
    )
        .into_response())
}

// Merge only writable fields so IDs, generations and credential digests remain server-owned.
fn patch<T: Serialize + DeserializeOwned>(base: &T, body: Value, fields: &[&str]) -> Result<T> {
    let body = body
        .as_object()
        .ok_or_else(|| bad("请求体应为 JSON 对象"))?;
    let mut value = json!(base);
    for field in fields {
        if let Some(change) = body.get(*field) {
            value[*field] = change.clone();
        }
    }
    serde_json::from_value(value).map_err(|_| bad("字段值无效"))
}

async fn write_guard<'a>(
    app: &App,
    admin: &'a Admin,
    headers: &HeaderMap,
) -> Result<tokio::sync::MutexGuard<'a, ()>> {
    authorize(app, admin, headers, true).await?;
    let guard = admin.writes.lock().await;
    if let Some(revision) = text_header(headers, "if-match") {
        let revision = revision
            .trim_matches('"')
            .parse::<i64>()
            .map_err(|_| bad("配置版本无效"))?;
        if revision != app.snapshot.load().version {
            return Err(Error(
                StatusCode::PRECONDITION_FAILED,
                "配置已更新，请刷新后重试",
            ));
        }
    }
    Ok(guard)
}

fn configuration(app: &App, value: Value) -> Response {
    configuration_at(app.snapshot.load().version, value)
}

fn configuration_at(version: i64, value: Value) -> Response {
    ([(header::ETAG, format!("\"{version}\""))], Json(value)).into_response()
}

fn public_channel(channel: &Channel) -> Value {
    let mut value = json!(channel);
    let fields = value.as_object_mut().unwrap();
    fields.remove("key");
    fields.insert("has_key".into(), json!(!channel.key.is_empty()));
    let keys: Vec<_> = channel
        .upstream_keys
        .iter()
        .map(|key| json!({"id": key.id, "name": key.name}))
        .collect();
    fields.insert("upstream_keys".into(), Value::Array(keys));
    value
}

#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum UpstreamKeyChange {
    Retain { id: String, name: Option<String> },
    Add { key: String, name: Option<String> },
}

fn update_channel_fields(previous: &Channel, mut body: Value, allow_http: bool) -> Result<Channel> {
    let keys = body
        .as_object_mut()
        .ok_or_else(|| bad("请求体应为 JSON 对象"))?
        .remove("upstream_keys")
        .map(serde_json::from_value::<Vec<UpstreamKeyChange>>)
        .transpose()
        .map_err(|_| bad("上游 API 密钥列表无效"))?;
    let mut channel: Channel = patch(
        previous,
        body,
        &[
            "name",
            "provider",
            "base_url",
            "key",
            "enabled",
            "priority",
            "weight",
            "max_concurrency",
            "timeout_ms",
            "connect_timeout_ms",
            "catalog",
        ],
    )?;
    if channel.key.is_empty() {
        channel.key.clone_from(&previous.key);
    }
    if channel.name.trim().is_empty()
        || channel.key.trim().is_empty()
        || channel.weight == 0
        || channel.max_concurrency == 0
        || channel.connect_timeout_ms == 0
        || channel.timeout_ms == 0
        || channel.connect_timeout_ms > channel.timeout_ms
    {
        return Err(bad("渠道名称、密钥、权重、并发数或超时设置有误"));
    }
    provider::validate_base_url(&channel.base_url, allow_http)
        .map_err(|_| bad("上游 API 根地址无效"))?;
    let endpoint_changed =
        previous.provider != channel.provider || previous.base_url != channel.base_url;
    if previous.generation.is_empty() || endpoint_changed || previous.key != channel.key {
        channel.generation = Uuid::new_v4().to_string();
    }
    if let Some(keys) = keys {
        let mut retained: HashMap<_, _> = channel
            .upstream_keys
            .drain(..)
            .map(|key| (key.id.clone(), key))
            .collect();
        for change in keys {
            let key = match change {
                UpstreamKeyChange::Retain { id, name } => {
                    let mut key = retained
                        .remove(&id)
                        .ok_or_else(|| bad("未知或重复的上游 API 密钥 ID"))?;
                    if let Some(name) = name {
                        key.name = name;
                    }
                    key
                }
                UpstreamKeyChange::Add { key, name } => {
                    if key.trim().is_empty() {
                        return Err(bad("请输入新增的上游 API 密钥"));
                    }
                    UpstreamKey {
                        id: Uuid::new_v4().to_string(),
                        generation: String::new(),
                        key,
                        name: name.unwrap_or_default(),
                    }
                }
            };
            channel.upstream_keys.push(key);
        }
    }
    if !channel.upstream_keys.is_empty() {
        let mut seen = HashSet::with_capacity(channel.upstream_keys.len() + 1);
        seen.insert(channel.key.as_str());
        for key in &mut channel.upstream_keys {
            if !seen.insert(key.key.as_str()) {
                return Err(bad("同一渠道不能使用重复的上游 API 密钥"));
            }
            if endpoint_changed || key.generation.is_empty() {
                key.generation = Uuid::new_v4().to_string();
            }
        }
    }
    Ok(channel)
}

#[cfg(test)]
#[test]
fn channel_key_updates_keep_retained_credentials_and_redact_secrets() {
    let update = |channel: &Channel, body| {
        update_channel_fields(channel, body, false).unwrap_or_else(|error| panic!("{}", error.1))
    };
    let initial = update(
        &Channel::default(),
        json!({
            "name": "Channel",
            "base_url": "https://api.openai.com/v1",
            "key": "primary",
            "upstream_keys": [{"key": "extra", "name": "Extra"}],
        }),
    );
    let extra = &initial.upstream_keys[0];
    assert_eq!(
        public_channel(&initial)["upstream_keys"],
        json!([{"id": extra.id, "name": "Extra"}])
    );
    let rotated = update(&initial, json!({"key": "new-primary"}));
    assert_ne!(rotated.generation, initial.generation);
    assert_eq!(rotated.upstream_keys[0].generation, extra.generation);
    let moved = update(
        &rotated,
        json!({
            "base_url": "https://api.openai.com/v2",
            "upstream_keys": [{"id": extra.id, "name": "Renamed"}, {"key": "another"}],
        }),
    );
    assert_ne!(moved.generation, rotated.generation);
    assert_eq!(moved.upstream_keys[0].id, extra.id);
    assert_eq!(moved.upstream_keys[0].name, "Renamed");
    assert_eq!(moved.upstream_keys[0].key, extra.key);
    assert_ne!(moved.upstream_keys[0].generation, extra.generation);
    assert_eq!(moved.upstream_keys[1].key, "another");
    assert!(update(&moved, json!({"upstream_keys": []}))
        .upstream_keys
        .is_empty());

    for keys in [
        json!([{"id": "unknown"}]),
        json!([{"id": extra.id}, {"id": extra.id}]),
        json!([{"id": extra.id, "key": "another"}]),
        json!([{"key": "primary"}]),
        json!([{"id": extra.id}, {"key": "extra"}]),
        json!([{"key": " "}]),
    ] {
        assert!(update_channel_fields(&initial, json!({"upstream_keys": keys}), false).is_err());
    }
}

fn find_channel(app: &App, id: &str) -> Result<Channel> {
    app.snapshot
        .load()
        .channels
        .iter()
        .find(|channel| channel.id == id)
        .cloned()
        .ok_or_else(missing)
}

async fn channels(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    let values: Vec<_> = snapshot.channels.iter().map(public_channel).collect();
    Ok(configuration_at(snapshot.version, json!(values)))
}

async fn create_channel(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let base = Channel {
        id: Uuid::new_v4().to_string(),
        ..Channel::default()
    };
    let channel = update_channel_fields(&base, body, app.allow_http)?;
    app.store
        .save_channel(&channel, &app.crypto)
        .await
        .map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok((
        StatusCode::CREATED,
        configuration(&app, public_channel(&channel)),
    )
        .into_response())
}

async fn update_channel(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let channel = update_channel_fields(&find_channel(&app, &id)?, body, app.allow_http)?;
    app.store
        .save_channel(&channel, &app.crypto)
        .await
        .map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, public_channel(&channel)))
}

async fn delete_channel(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(filters): Query<Filters>,
) -> Result<StatusCode> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    find_channel(&app, &id)?;
    let cascade = filters
        .get("cascade")
        .is_some_and(|value| value == "true" || value == "1");
    if !cascade
        && app
            .snapshot
            .load()
            .routes
            .iter()
            .any(|route| route.channel_id == id)
    {
        return Err(Error(StatusCode::CONFLICT, "请先删除该渠道的模型路由"));
    }
    delete(&app, "channels", &id).await
}

#[derive(Deserialize)]
struct SyncRouteItem {
    id: Option<String>,
    model: String,
    upstream_model: String,
    #[serde(default = "default_apis")]
    apis: Vec<Api>,
    #[serde(default = "default_enabled")]
    enabled: bool,
    priority: Option<i32>,
    weight: Option<u32>,
}

fn default_apis() -> Vec<Api> {
    vec![Api::Chat, Api::Responses]
}

fn default_enabled() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SyncRoutesBody {
    List(Vec<SyncRouteItem>),
    Wrapped { routes: Vec<SyncRouteItem> },
}

async fn sync_channel_routes(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<SyncRoutesBody>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    find_channel(&app, &id)?;
    let items = match body {
        SyncRoutesBody::List(items) => items,
        SyncRoutesBody::Wrapped { routes } => routes,
    };
    let snapshot = app.snapshot.load();
    let existing: HashMap<String, &ModelRoute> = snapshot
        .routes
        .iter()
        .filter(|route| route.channel_id == id)
        .map(|route| (route.id.clone(), route))
        .collect();
    let existing_by_pair: HashMap<(&str, &str), &str> = existing
        .values()
        .map(|route| ((route.model.as_str(), route.upstream_model.as_str()), route.id.as_str()))
        .collect();
    let mut routes = Vec::with_capacity(items.len());
    let mut seen_ids = std::collections::HashSet::with_capacity(items.len());
    for item in items {
        let model = item.model.trim().to_owned();
        let upstream_model = item.upstream_model.trim().to_owned();
        if model.is_empty()
            || upstream_model.is_empty()
            || item.apis.is_empty()
            || item.weight == Some(0)
        {
            return Err(bad("模型名称、API 类型或权重无效"));
        }
        let route_id = item
            .id
            .filter(|candidate| existing.contains_key(candidate))
            .or_else(|| {
                existing_by_pair
                    .get(&(model.as_str(), upstream_model.as_str()))
                    .map(|id| (*id).to_owned())
            })
            .filter(|candidate| seen_ids.insert(candidate.clone()))
            .unwrap_or_else(|| {
                let generated = Uuid::new_v4().to_string();
                seen_ids.insert(generated.clone());
                generated
            });
        routes.push(ModelRoute {
            id: route_id,
            model,
            upstream_model,
            channel_id: id.clone(),
            apis: item.apis,
            enabled: item.enabled,
            priority: item.priority,
            weight: item.weight,
        });
    }
    app.store
        .save_channel_routes(&id, &routes)
        .await
        .map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, json!(routes)))
}

async fn reset_channel(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result {
    authorize(&app, &admin, &headers, true).await?;
    find_channel(&app, &id)?;
    let had_state = app.runtime.reset_channel(&id);
    Ok(Json(json!({
        "reset": had_state,
        "routing": app.runtime.status(),
    })))
}

#[derive(Deserialize)]
struct VerifyCatalogBody {
    model: String,
    verified_conversions: Option<Value>,
    verified_features: Option<Value>,
}

async fn verify_catalog(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<VerifyCatalogBody>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let mut channel = find_channel(&app, &id)?;
    let Some(entry) = channel
        .catalog
        .iter_mut()
        .find(|entry| entry["id"].as_str() == Some(body.model.as_str()))
    else {
        return Err(missing());
    };
    if let Some(conversions) = body.verified_conversions {
        entry["verified_conversions"] = conversions;
    }
    if let Some(features) = body.verified_features {
        entry["verified_features"] = features;
    }
    app.store
        .save_channel(&channel, &app.crypto)
        .await
        .map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, public_channel(&channel)))
}

#[derive(Deserialize)]
struct ChannelModels {
    provider: Provider,
    base_url: String,
    key: Option<String>,
    channel_id: Option<String>,
}

async fn channel_models(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<ChannelModels>,
) -> Result {
    authorize(&app, &admin, &headers, true).await?;
    let mut channel = Channel {
        provider: body.provider,
        base_url: body.base_url,
        key: body.key.unwrap_or_default(),
        ..Channel::default()
    };
    provider::validate_base_url(&channel.base_url, app.allow_http)
        .map_err(|_| bad("上游 API 根地址无效"))?;
    if channel.key.trim().is_empty() {
        let id = body.channel_id.ok_or_else(|| bad("请输入上游 API 密钥"))?;
        let saved = find_channel(&app, &id)?;
        if saved.provider != channel.provider || saved.base_url != channel.base_url {
            return Err(bad("提供商或基础 URL 已变更，请输入上游 API 密钥"));
        }
        channel = saved;
    }
    let catalog = provider::discover(&app.clients, &channel, app.allow_http)
        .await
        .map_err(upstream_failed)?;
    let models: Vec<_> = catalog
        .iter()
        .filter_map(|entry| entry["id"].as_str())
        .collect();
    Ok(Json(json!({ "models": models })))
}

async fn refresh_models(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<Response> {
    authorize(&app, &admin, &headers, true).await?;
    let selected = find_channel(&app, &id)?;
    let mut catalog = provider::discover(&app.clients, &selected, app.allow_http)
        .await
        .map_err(upstream_failed)?;
    let _guard = write_guard(&app, &admin, &headers).await?;
    let mut channel = find_channel(&app, &id)?;
    if channel.generation != selected.generation {
        return Err(Error(
            StatusCode::CONFLICT,
            "刷新期间渠道凭据已变更，请重试",
        ));
    }
    if channel.provider == Provider::OpencodeGo {
        provider::keep_verified_flags(&mut catalog, &channel.catalog);
    }
    channel.catalog = catalog;
    app.store
        .save_channel(&channel, &app.crypto)
        .await
        .map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, public_channel(&channel)))
}

async fn usage_limit(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let channel = find_channel(&app, &id)?;
    provider::usage_limit(&app.clients, &channel, app.allow_http)
        .await
        .map(Json)
        .map_err(upstream_failed)
}

async fn channel_test(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result {
    authorize(&app, &admin, &headers, true).await?;
    let channel = if let Some(id) = body
        .get("channel_id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
    {
        find_channel(&app, id)?
    } else {
        let candidate = body.get("channel").cloned().unwrap_or_else(|| body.clone());
        let base = Channel {
            name: "Test channel".into(),
            id: Uuid::new_v4().to_string(),
            ..Channel::default()
        };
        update_channel_fields(&base, candidate, app.allow_http)?
    };
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .filter(|model| !model.trim().is_empty())
        .or_else(|| {
            channel
                .catalog
                .iter()
                .find_map(|entry| entry.get("id")?.as_str())
        })
        .unwrap_or("");
    let report = provider::probe(&app.clients, &channel, model, app.allow_http).await;
    if body.get("save_verified").and_then(Value::as_bool) == Some(true)
        && channel.provider == Provider::OpencodeGo
        && !model.is_empty()
    {
        if let Some(saved_id) = body.get("channel_id").and_then(Value::as_str) {
            let chat_ok = report["chat"]["non_stream"]["ok"] == true
                || report["chat"]["stream"]["ok"] == true;
            let resp_ok = report["responses"]["non_stream"]["ok"] == true
                || report["responses"]["stream"]["ok"] == true;
            if chat_ok || resp_ok {
                let _guard = admin.writes.lock().await;
                if let Ok(mut saved) = find_channel(&app, saved_id) {
                    if let Some(entry) = saved
                        .catalog
                        .iter_mut()
                        .find(|entry| entry["id"].as_str() == Some(model))
                    {
                        let mut conv = entry["verified_conversions"]
                            .as_object()
                            .cloned()
                            .unwrap_or_default();
                        if chat_ok {
                            conv.insert("chat-completions".into(), json!(true));
                        }
                        if resp_ok {
                            conv.insert("responses".into(), json!(true));
                        }
                        entry["verified_conversions"] = Value::Object(conv);
                        if app.store.save_channel(&saved, &app.crypto).await.is_ok() {
                            let _ = app.refresh().await;
                        }
                    }
                }
            }
        }
    }
    Ok(Json(report))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum BatchTestMode {
    Catalog,
    Probe,
}

#[derive(Deserialize)]
struct BatchTestBody {
    channel_ids: Option<Vec<String>>,
    model: Option<String>,
    mode: Option<BatchTestMode>,
}

async fn batch_channel_test(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<BatchTestBody>,
) -> Result {
    use futures_util::stream::{self, StreamExt};

    authorize(&app, &admin, &headers, true).await?;
    let snapshot = app.snapshot.load_full();
    let targets: Vec<Channel> = match body.channel_ids {
        Some(ids) if !ids.is_empty() => snapshot
            .channels
            .iter()
            .filter(|ch| ids.iter().any(|id| id == &ch.id))
            .cloned()
            .collect(),
        _ => snapshot
            .channels
            .iter()
            .filter(|ch| ch.enabled)
            .cloned()
            .collect(),
    };
    let model = body.model.unwrap_or_default();
    let catalog_only = matches!(body.mode, Some(BatchTestMode::Catalog));
    let inference_only = matches!(body.mode, Some(BatchTestMode::Probe));
    let results: Vec<Value> = stream::iter(targets.into_iter().map(|channel| {
        let app = app.clone();
        let model = model.clone();
        async move {
            let started = Instant::now();
            let chosen_model = if !model.trim().is_empty() {
                model.trim().to_owned()
            } else {
                channel
                    .catalog
                    .iter()
                    .find_map(|entry| entry["id"].as_str().map(str::to_owned))
                    .unwrap_or_default()
            };
            if catalog_only || (chosen_model.is_empty() && !inference_only) {
                match provider::discover(&app.clients, &channel, app.allow_http).await {
                    Ok(items) => json!({
                        "channel_id": channel.id,
                        "ok": true,
                        "elapsed_ms": started.elapsed().as_millis() as u64,
                        "count": items.len(),
                        "mode": "catalog",
                    }),
                    Err(error) => json!({
                        "channel_id": channel.id,
                        "ok": false,
                        "elapsed_ms": started.elapsed().as_millis() as u64,
                        "error": error.to_string(),
                        "mode": "catalog",
                    }),
                }
            } else if chosen_model.is_empty() {
                json!({
                    "channel_id": channel.id,
                    "ok": false,
                    "elapsed_ms": started.elapsed().as_millis() as u64,
                    "error": "choose an upstream model to probe inference",
                    "mode": "probe",
                })
            } else {
                let probe = provider::probe(&app.clients, &channel, &chosen_model, app.allow_http).await;
                let ok = probe["chat"]["non_stream"]["ok"] == true
                    || probe["chat"]["stream"]["ok"] == true
                    || probe["responses"]["non_stream"]["ok"] == true
                    || probe["responses"]["stream"]["ok"] == true;
                json!({
                    "channel_id": channel.id,
                    "ok": ok,
                    "model": chosen_model,
                    "elapsed_ms": started.elapsed().as_millis() as u64,
                    "probe": probe,
                    "mode": "probe",
                })
            }
        }
    }))
    .buffer_unordered(6)
    .collect()
    .await;
    Ok(Json(json!({ "results": results })))
}

fn model_fields(app: &App, base: &ModelRoute, body: Value) -> Result<ModelRoute> {
    let route: ModelRoute = patch(
        base,
        body,
        &[
            "model",
            "upstream_model",
            "channel_id",
            "apis",
            "enabled",
            "priority",
            "weight",
        ],
    )?;
    if route.model.trim().is_empty()
        || route.upstream_model.trim().is_empty()
        || route.apis.is_empty()
        || route.weight == Some(0)
    {
        return Err(bad("模型名称、API 类型或权重无效"));
    }
    find_channel(app, &route.channel_id)?;
    Ok(route)
}

async fn models(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    Ok(configuration_at(snapshot.version, json!(snapshot.routes)))
}

async fn create_model(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let base = ModelRoute {
        id: Uuid::new_v4().to_string(),
        ..ModelRoute::default()
    };
    let route = model_fields(&app, &base, body)?;
    app.store.save_route(&route).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok((StatusCode::CREATED, configuration(&app, json!(route))).into_response())
}

async fn update_model(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let snapshot = app.snapshot.load_full();
    let base = snapshot
        .routes
        .iter()
        .find(|route| route.id == id)
        .ok_or_else(missing)?;
    let route = model_fields(&app, base, body)?;
    app.store.save_route(&route).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, json!(route)))
}

async fn delete_model(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    if !app
        .snapshot
        .load()
        .routes
        .iter()
        .any(|route| route.id == id)
    {
        return Err(missing());
    }
    delete(&app, "routes", &id).await
}

async fn settings(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    Ok(configuration_at(snapshot.version, json!(snapshot.settings)))
}

async fn update_settings(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let settings: Settings = patch(
        &app.snapshot.load().settings,
        body,
        &[
            "affinity",
            "prefix",
            "session_ttl_secs",
            "prefix_ttl_secs",
            "max_attempts",
            "failover",
            "failover_on_5xx",
            "breaker_failures",
            "breaker_cooldown_secs",
            "quarantine_cooldown_secs",
            "probe_interval_secs",
            "model_prices",
            "alert_webhook_url",
            "alert_webhook_format",
        ],
    )?;
    let webhook = settings.alert_webhook_url.trim();
    if !webhook.is_empty()
        && !url::Url::parse(webhook).is_ok_and(|url| matches!(url.scheme(), "https" | "http") && url.host().is_some())
    {
        return Err(bad("告警 Webhook 地址无效"));
    }
    if !matches!(settings.alert_webhook_format.as_str(), "generic" | "slack" | "feishu" | "dingtalk" | "wecom") {
        return Err(bad("告警 Webhook 格式无效"));
    }
    if !(1..=8).contains(&settings.max_attempts)
        || settings.breaker_failures == 0
        || settings.breaker_cooldown_secs == 0
        || settings.probe_interval_secs == 0
        || [
            settings.session_ttl_secs,
            settings.prefix_ttl_secs,
            settings.breaker_cooldown_secs,
            settings.quarantine_cooldown_secs,
            settings.probe_interval_secs,
        ]
        .into_iter()
        .any(|ttl| ttl > i32::MAX as u64)
        || settings.model_prices.iter().any(|(name, price)| {
            name.trim().is_empty()
                || ![
                    price.input_per_1m,
                    price.output_per_1m,
                    price.cached_per_1m,
                    price.cache_write_per_1m,
                ]
                .into_iter()
                .all(|value| value.is_finite() && value >= 0.0)
        })
    {
        return Err(bad("路由设置无效"));
    }
    app.store.save_settings(&settings).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, json!(settings)))
}

fn public_key(key: &AccessKey) -> Value {
    json!({"id": key.id, "name": key.name, "enabled": key.enabled, "models": key.models,
        "channel_ids": key.channel_ids, "created_at": key.created_at, "expires_at": key.expires_at,
        "monthly_budget_usd": key.monthly_budget_usd, "rpm_limit": key.rpm_limit,
        "ip_allowlist": key.ip_allowlist})
}

fn key_fields(app: &App, base: &AccessKey, body: Value) -> Result<AccessKey> {
    let mut key: AccessKey = patch(
        base,
        body,
        &["name", "enabled", "models", "channel_ids", "expires_at", "monthly_budget_usd", "rpm_limit", "ip_allowlist"],
    )?;
    if key.name.trim().is_empty() || key.models.iter().any(|model| model.trim().is_empty()) {
        return Err(bad("密钥名称或模型范围无效"));
    }
    if key.monthly_budget_usd.is_some_and(|budget| !budget.is_finite() || budget <= 0.0) {
        return Err(bad("月度预算必须为正数"));
    }
    if key.rpm_limit == Some(0) {
        return Err(bad("每分钟请求上限必须大于 0"));
    }
    key.ip_allowlist.retain(|rule| !rule.trim().is_empty());
    for rule in &mut key.ip_allowlist {
        *rule = rule.trim().to_owned();
        let address = rule.split('/').next().unwrap_or_default();
        if address.parse::<std::net::IpAddr>().is_err()
            || rule.split_once('/').is_some_and(|(_, bits)| bits.parse::<u8>().is_err())
        {
            return Err(bad("IP 白名单包含无效的地址或 CIDR"));
        }
    }
    let snapshot = app.snapshot.load();
    if key.channel_ids.iter().any(|id| {
        !base.channel_ids.contains(id) && !snapshot.channels.iter().any(|channel| channel.id == *id)
    }) {
        return Err(bad("密钥范围包含不存在的渠道"));
    }
    key.channel_ids.sort_unstable();
    key.channel_ids.dedup();
    Ok(key)
}

async fn keys(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    let values: Vec<_> = snapshot
        .keys
        .iter()
        .map(|key| {
            let mut value = public_key(key);
            value["spent_usd"] = json!(app.limits.spent(&key.id));
            value
        })
        .collect();
    Ok(configuration_at(snapshot.version, json!(values)))
}

async fn create_key(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let secret = app.crypto.issue_key();
    let base = AccessKey {
        id: Uuid::new_v4().to_string(),
        digest: app.crypto.digest(&secret),
        name: String::new(),
        enabled: true,
        models: Vec::new(),
        channel_ids: Vec::new(),
        created_at: now(),
        expires_at: None,
        monthly_budget_usd: None,
        rpm_limit: None,
        ip_allowlist: Vec::new(),
    };
    let key = key_fields(&app, &base, body)?;
    app.store.save_key(&key).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    let mut value = public_key(&key);
    value["key"] = json!(secret);
    Ok((StatusCode::CREATED, configuration(&app, value)).into_response())
}

async fn update_key(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let snapshot = app.snapshot.load_full();
    let base = snapshot
        .keys
        .iter()
        .find(|key| key.id == id)
        .ok_or_else(missing)?;
    let key = key_fields(&app, base, body)?;
    app.store.save_key(&key).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, public_key(&key)))
}

async fn delete_key(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result<StatusCode> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    if !app.snapshot.load().keys.iter().any(|key| key.id == id) {
        return Err(missing());
    }
    delete(&app, "keys", &id).await
}

async fn delete(app: &App, kind: &str, id: &str) -> Result<StatusCode> {
    app.store.delete(kind, id).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct ResourceBinding {
    key_id: String,
    kind: String,
    #[serde(alias = "resource_id")]
    raw_id: String,
    channel_id: String,
    upstream_key_id: Option<String>,
    ttl_secs: Option<i64>,
}

async fn resource_binding(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<ResourceBinding>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let snapshot = app.snapshot.load_full();
    let access_key = snapshot.keys.iter().find(|key| key.id == body.key_id).ok_or_else(missing)?;
    if !access_key.allows_channel(&body.channel_id) {
        return Err(bad("所选渠道不在密钥访问范围内"));
    }
    let channel = snapshot
        .channels
        .iter()
        .find(|channel| channel.id == body.channel_id)
        .ok_or_else(missing)?;
    let account = channel
        .account(body.upstream_key_id.as_deref().unwrap_or(&channel.id))
        .ok_or_else(|| bad("所选渠道没有此上游 API 密钥"))?;
    let ttl = body.ttl_secs.unwrap_or(30 * 24 * 60 * 60);
    if body.kind.trim().is_empty()
        || body.raw_id.trim().is_empty()
        || !(1..=i32::MAX as i64).contains(&ttl)
    {
        return Err(bad("资源类型、ID 或有效期无效"));
    }
    let key = app
        .crypto
        .digest(&json!(["resource", body.key_id, body.kind, body.raw_id]).to_string());
    let mut value = account.binding();
    let expires_at = now() + ttl;
    app.store
        .put_affinity("resource", &key, &value, expires_at)
        .await
        .map_err(failed)?;
    let fields = value.as_object_mut().unwrap();
    fields.remove("generation");
    fields.insert("expires_at".into(), json!(expires_at));
    Ok((StatusCode::CREATED, Json(value)).into_response())
}

async fn list(
    app: &App,
    admin: &Admin,
    headers: &HeaderMap,
    kind: &str,
    filters: &Filters,
) -> Result {
    authorize(app, admin, headers, false).await?;
    app.store
        .list(kind, filters)
        .await
        .map(Json)
        .map_err(failed)
}

async fn key_usage(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(mut filters): Query<Filters>,
) -> Result {
    filters.insert("key_id".into(), id);
    list(&app, &admin, &headers, "key_usage", &filters).await
}

async fn sessions(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    list(&app, &admin, &headers, "sessions", &filters).await
}

async fn migrations(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(mut filters): Query<Filters>,
) -> Result {
    filters.insert("session_id".into(), id);
    list(&app, &admin, &headers, "migrations", &filters).await
}

async fn logs(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    list(&app, &admin, &headers, "logs", &filters).await
}

/// Totals for the logs page's current filter, with request and token throughput averaged over the
/// filtered window (the requested range, or the span the matching rows cover).
async fn logs_summary(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let mut data = app
        .store
        .list("logs_summary", &filters)
        .await
        .map_err(failed)?;
    let bound = |field: &str, fallback: &str| {
        filters
            .get(field)
            .and_then(|v| v.parse::<i64>().ok())
            .or_else(|| data[fallback].as_i64())
    };
    let (from, to) = (bound("from", "first_used_at"), bound("to", "last_used_at"));
    if let (Some(from), Some(to)) = (from, to) {
        // At least a minute, so a single request does not read as an unbounded rate.
        let minutes = ((to - from) as f64 / 60.0).max(1.0);
        let requests = data["requests"].as_f64().unwrap_or(0.0);
        let tokens = data["total_tokens"].as_f64().unwrap_or(0.0);
        data["window_secs"] = json!(to - from);
        data["rpm"] = json!(requests / minutes);
        data["tpm"] = json!(tokens / minutes);
    }
    Ok(Json(data))
}

async fn log_detail(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result {
    let filters = HashMap::from([("request_id".into(), id), ("limit".into(), "1".into())]);
    let Json(mut rows) = list(&app, &admin, &headers, "logs", &filters).await?;
    rows.as_array_mut()
        .and_then(Vec::pop)
        .map(Json)
        .ok_or_else(missing)
}

/// Cost for an aggregated row: costs recorded per request, plus a price-table estimate for the
/// legacy (pre-cost-recording) rows that the aggregate reports separately as `legacy_*` tokens.
fn estimate_row_cost(row: &Value, model: Option<&str>, prices: &BTreeMap<String, ModelPrice>) -> f64 {
    let recorded = row["cost_usd"].as_f64().unwrap_or(0.0);
    let legacy = json!({
        "input_tokens": row["legacy_input_tokens"],
        "output_tokens": row["legacy_output_tokens"],
        "cached_tokens": row["legacy_cached_tokens"],
        "cache_write_tokens": row["legacy_cache_write_tokens"],
        "cost": row["legacy_cost"],
    });
    recorded + model.and_then(|name| request_cost(prices, name, &legacy)).map_or(0.0, |(cost, _)| cost)
}

async fn stats(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let mut data = app.store.list("stats", &filters).await.map_err(failed)?;
    let snapshot = app.snapshot.load();
    let prices = &snapshot.settings.model_prices;
    let mut total_estimated = 0.0_f64;
    if let Some(by_model) = data["by_model"].as_array_mut() {
        for entry in by_model {
            let cost = estimate_row_cost(entry, entry["model"].as_str(), prices);
            entry["estimated_cost"] = json!(cost);
            total_estimated += cost;
        }
    }
    if data["cost"].as_f64().is_some_and(|c| c > 0.0) && total_estimated == 0.0 {
        total_estimated = data["cost"].as_f64().unwrap_or(0.0);
    }
    data["estimated_cost"] = json!(total_estimated);
    Ok(Json(data))
}

async fn stats_timeseries(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let bucket_secs = if let Some(raw) = filters.get("bucket") {
        raw.parse::<i64>()
            .ok()
            .filter(|b| (5..=86400 * 7).contains(b))
            .ok_or_else(|| bad("时间粒度无效"))?
    } else {
        let now_ts = now();
        let from_ts = filters
            .get("from")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(now_ts - 86400);
        let to_ts = filters
            .get("to")
            .and_then(|v| v.parse::<i64>().ok())
            .unwrap_or(now_ts);
        let span = to_ts.saturating_sub(from_ts);
        if span <= 60 {
            5
        } else if span <= 300 {
            15
        } else if span <= 600 {
            30
        } else if span <= 7200 {
            60
        } else if span <= 172_800 {
            3600
        } else {
            86400
        }
    };
    let rows = app
        .store
        .timeseries(&filters, bucket_secs)
        .await
        .map_err(failed)?;
    let snapshot = app.snapshot.load();
    let prices = &snapshot.settings.model_prices;

    #[derive(Default)]
    struct BucketAgg {
        requests: i64,
        success: i64,
        failed: i64,
        incomplete: i64,
        cancelled: i64,
        failover: i64,
        retries: i64,
        input_tokens: f64,
        output_tokens: f64,
        cached_tokens: f64,
        cache_write_tokens: f64,
        reasoning_tokens: f64,
        total_tokens: f64,
        cost: f64,
        estimated_cost: f64,
        sum_elapsed_ms: f64,
        cnt_elapsed: i64,
        sum_ttft_ms: f64,
        cnt_ttft: i64,
    }

    let mut buckets: BTreeMap<i64, BucketAgg> = BTreeMap::new();
    // Per-bucket breakdowns for the dashboard's stacked model trend and channel activity strips.
    let mut by_model: BTreeMap<i64, serde_json::Map<String, Value>> = BTreeMap::new();
    let mut by_channel: BTreeMap<i64, serde_json::Map<String, Value>> = BTreeMap::new();
    for (ts, model, channel_id, row) in rows {
        let requests = row["requests"].as_i64().unwrap_or(0);
        let tokens = row["total_tokens"].as_f64().unwrap_or(0.0);
        let add = |map: &mut serde_json::Map<String, Value>, name: String, success: i64| {
            let entry = map.entry(name).or_insert_with(|| json!({"requests": 0, "tokens": 0.0, "success": 0}));
            entry["requests"] = json!(entry["requests"].as_i64().unwrap_or(0) + requests);
            entry["tokens"] = json!(entry["tokens"].as_f64().unwrap_or(0.0) + tokens);
            entry["success"] = json!(entry["success"].as_i64().unwrap_or(0) + success);
        };
        let success = row["success"].as_i64().unwrap_or(0);
        add(by_model.entry(ts).or_default(), model.clone().unwrap_or_default(), success);
        if let Some(channel) = &channel_id {
            add(by_channel.entry(ts).or_default(), channel.clone(), success);
        }
        let agg = buckets.entry(ts).or_default();
        agg.requests += row["requests"].as_i64().unwrap_or(0);
        agg.success += row["success"].as_i64().unwrap_or(0);
        agg.failed += row["failed"].as_i64().unwrap_or(0);
        agg.incomplete += row["incomplete"].as_i64().unwrap_or(0);
        agg.cancelled += row["cancelled"].as_i64().unwrap_or(0);
        agg.failover += row["failover"].as_i64().unwrap_or(0);
        agg.retries += row["retries"].as_i64().unwrap_or(0);
        agg.input_tokens += row["input_tokens"].as_f64().unwrap_or(0.0);
        agg.output_tokens += row["output_tokens"].as_f64().unwrap_or(0.0);
        agg.cached_tokens += row["cached_tokens"].as_f64().unwrap_or(0.0);
        agg.cache_write_tokens += row["cache_write_tokens"].as_f64().unwrap_or(0.0);
        agg.reasoning_tokens += row["reasoning_tokens"].as_f64().unwrap_or(0.0);
        agg.total_tokens += row["total_tokens"].as_f64().unwrap_or(0.0);
        agg.cost += row["cost"].as_f64().unwrap_or(0.0);
        agg.estimated_cost += estimate_row_cost(&row, model.as_deref(), prices);
        agg.sum_elapsed_ms += row["sum_elapsed_ms"].as_f64().unwrap_or(0.0);
        agg.cnt_elapsed += row["cnt_elapsed"].as_i64().unwrap_or(0);
        agg.sum_ttft_ms += row["sum_ttft_ms"].as_f64().unwrap_or(0.0);
        agg.cnt_ttft += row["cnt_ttft"].as_i64().unwrap_or(0);
    }

    let series: Vec<Value> = buckets
        .into_iter()
        .map(|(ts, agg)| {
            json!({
                "ts": ts,
                "requests": agg.requests,
                "success": agg.success,
                "failed": agg.failed,
                "incomplete": agg.incomplete,
                "cancelled": agg.cancelled,
                "failover": agg.failover,
                "retries": agg.retries,
                "input_tokens": agg.input_tokens,
                "output_tokens": agg.output_tokens,
                "cached_tokens": agg.cached_tokens,
                "cache_write_tokens": agg.cache_write_tokens,
                "reasoning_tokens": agg.reasoning_tokens,
                "total_tokens": agg.total_tokens,
                "cost": agg.cost,
                "estimated_cost": agg.estimated_cost,
                "avg_elapsed_ms": if agg.cnt_elapsed > 0 { Some(agg.sum_elapsed_ms / agg.cnt_elapsed as f64) } else { None },
                "avg_ttft_ms": if agg.cnt_ttft > 0 { Some(agg.sum_ttft_ms / agg.cnt_ttft as f64) } else { None },
                "by_model": by_model.remove(&ts).unwrap_or_default(),
                "by_channel": by_channel.remove(&ts).unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(json!({ "bucket_secs": bucket_secs, "series": series })))
}

#[derive(Deserialize)]
struct AlertTest {
    url: String,
    #[serde(default)]
    format: String,
}

async fn alert_test(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<AlertTest>,
) -> Result {
    let _guard = write_guard(&app, &admin, &headers).await?;
    let alert = crate::alerts::Alert {
        event: "test",
        title: "测试告警".into(),
        text: "如果你收到这条消息，说明告警 Webhook 配置正确。".into(),
        channel_id: None,
    };
    match crate::alerts::send(&crate::alerts::client(), body.url.trim(), &body.format, &alert).await {
        Ok(()) => Ok(Json(json!({"ok": true}))),
        Err(error) => Ok(Json(json!({"ok": false, "error": error.to_string()}))),
    }
}

async fn stats_daily(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let days: i64 = filters
        .get("days")
        .and_then(|value| value.parse().ok())
        .filter(|days| (1..=731).contains(days))
        .unwrap_or(371);
    // Minutes east of UTC, as the browser reports `-getTimezoneOffset()`.
    let tz_offset = filters
        .get("tz_offset")
        .and_then(|value| value.parse::<i64>().ok())
        .filter(|minutes| minutes.abs() <= 14 * 60)
        .unwrap_or(0)
        * 60;
    let since = (now() + tz_offset) / 86400 * 86400 - (days - 1) * 86400 - tz_offset;
    let rows = app
        .store
        .daily_usage(since, tz_offset, filters.get("key_id").map(String::as_str).filter(|id| !id.is_empty()))
        .await
        .map_err(failed)?;
    let data: Vec<Value> = rows
        .into_iter()
        .map(|(day, requests, tokens, cost)| json!({"day": day * 86400 - tz_offset, "requests": requests, "tokens": tokens, "cost_usd": cost}))
        .collect();
    Ok(Json(json!({ "since": since, "days": days, "data": data })))
}

fn analytics_result(result: std::result::Result<Value, analytics::Fault>) -> Result {
    match result {
        Ok(value) => Ok(Json(value)),
        Err(analytics::Fault::Bad(message)) => Err(bad(message)),
        Err(analytics::Fault::Failed(error)) => Err(failed(error)),
    }
}

async fn analytics_dashboard(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    analytics_result(analytics::dashboard(app.store.pool(), &filters, now()).await)
}

async fn analytics_dashboard_models(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::dashboard_models(app.store.pool(), &filters, &snapshot, now()).await)
}

async fn analytics_dashboard_channels(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    analytics_result(analytics::dashboard_channels(app.store.pool(), &filters, now()).await)
}

async fn analytics_heatmap(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    analytics_result(analytics::token_heatmap(app.store.pool(), &filters, now()).await)
}

async fn analytics_cube(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::insights_cube(app.store.pool(), &filters, &snapshot, now()).await)
}

async fn analytics_rhythm(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    analytics_result(analytics::insights_rhythm(app.store.pool(), &filters, now()).await)
}

async fn analytics_requests(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::requests(app.store.pool(), raw.as_deref(), &snapshot, now()).await)
}

async fn analytics_trends_usage(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::trends_usage(app.store.pool(), raw.as_deref(), &snapshot, now()).await)
}

async fn analytics_trends_telemetry(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::trends_telemetry(app.store.pool(), raw.as_deref(), &snapshot, now()).await)
}

async fn analytics_request_facets(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    analytics_result(analytics::request_facets(app.store.pool(), raw.as_deref(), &snapshot, now()).await)
}

async fn analytics_request(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    match analytics::request_detail(app.store.pool(), &id, &snapshot).await {
        Ok(Some(value)) => Ok(Json(value)),
        Ok(None) => Err(missing()),
        Err(analytics::Fault::Bad(message)) => Err(bad(message)),
        Err(analytics::Fault::Failed(error)) => Err(failed(error)),
    }
}

async fn routing_history(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    list(&app, &admin, &headers, "events", &filters).await
}

/// How the scheduler would route each public model right now (or only `model`, optionally only
/// on `api`), together with the settings that shape those decisions.
async fn routing_plan(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load_full();
    let api_filter = match filters.get("api").map(String::as_str) {
        None | Some("") => None,
        Some("chat") => Some(Api::Chat),
        Some("responses") => Some(Api::Responses),
        Some(_) => return Err(bad("接口协议无效")),
    };
    let mut targets: Vec<(String, Api)> = Vec::new();
    if let Some(model) = filters
        .get("model")
        .map(|m| m.trim())
        .filter(|m| !m.is_empty())
    {
        for api in [Api::Chat, Api::Responses] {
            if api_filter.is_none_or(|only| only == api) {
                targets.push((model.to_owned(), api));
            }
        }
    } else {
        for route in &snapshot.routes {
            for &api in &route.apis {
                if api_filter.is_none_or(|only| only == api)
                    && !targets.iter().any(|(m, a)| *m == route.model && *a == api)
                {
                    targets.push((route.model.clone(), api));
                }
            }
        }
        targets.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| (a.1 as u8).cmp(&(b.1 as u8))));
    }
    let allow_http = app.allow_http;
    let plans: Vec<Value> = targets
        .iter()
        .map(|(model, api)| {
            app.runtime
                .plan(&snapshot, model, *api, |channel, upstream| {
                    provider::endpoint(channel, *api, upstream, allow_http).is_ok()
                })
        })
        .filter(|plan| {
            plan["tiers"]
                .as_array()
                .is_some_and(|tiers| !tiers.is_empty())
        })
        .collect();
    let settings = &snapshot.settings;
    Ok(Json(json!({
        "version": snapshot.version,
        "settings": {
            "affinity": settings.affinity,
            "prefix": settings.prefix,
            "failover": settings.failover,
            "failover_on_5xx": settings.failover_on_5xx,
            "max_attempts": settings.max_attempts,
            "breaker_failures": settings.breaker_failures,
            "breaker_cooldown_secs": settings.breaker_cooldown_secs,
            "quarantine_cooldown_secs": settings.quarantine_cooldown_secs,
        },
        "plans": plans,
    })))
}

async fn health(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    let Json(channels) = list(&app, &admin, &headers, "health", &Filters::new()).await?;
    let snapshot = app.snapshot.load_full();
    let mut report = json!({
        "status": "ok",
        "version": snapshot.version,
        "channels": channels,
        "routing": app.runtime.status(),
    });
    if filters.get("probes").is_some_and(|value| value == "1") {
        report["probes"] = Value::Array(app.store.recent_model_probes(&snapshot).await.map_err(failed)?);
    }
    Ok(Json(report))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelProbeBody {
    route_id: String,
    api: Api,
    upstream_key_id: String,
    model: Option<String>,
}

async fn model_probe(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Result {
    authorize(&app, &admin, &headers, true).await?;
    let body: ModelProbeBody =
        serde_json::from_slice(&body).map_err(|_| bad("模型检测参数无效"))?;
    let snapshot = app.snapshot.load_full();
    let route = snapshot.routes.iter().find(|route| route.id == body.route_id).ok_or_else(missing)?;
    if !route.enabled || !route.apis.contains(&body.api) {
        return Err(bad("模型路由未启用或未声明所选协议"));
    }
    let channel = snapshot.channels.iter().find(|channel| channel.id == route.channel_id)
        .filter(|channel| channel.enabled)
        .ok_or_else(|| bad("上游渠道不存在或未启用"))?;
    let account = channel.account(&body.upstream_key_id)
        .ok_or_else(|| bad("该渠道没有所选的上游 API 密钥"))?;
    let model = resolve_probe_model(route, body.model.as_deref())
        .ok_or_else(|| bad("请提供与路由匹配的具体公开模型名称"))?;
    let _permit = MANUAL_PROBES
        .acquire()
        .await
        .expect("manual probe semaphore is never closed");
    let detail =
        model_probe_detail(&app, channel, account, &model, body.api, ProbeSource::Manual).await;
    let event = RouteEvent {
        seq: 1,
        request_id: Uuid::new_v4().to_string(),
        at: now(),
        stage: "health".into(),
        channel_id: Some(channel.id.clone()),
        detail,
    };
    let sample = ModelProbeSample::from_event(event.at, &channel.id, &event.detail)
        .ok_or_else(|| failed(anyhow::anyhow!("invalid model probe result")))?;
    let result = serde_json::to_value(sample).map_err(|error| failed(error.into()))?;
    app.store.append_events(std::slice::from_ref(&event)).await.map_err(failed)?;
    let _ = app.events.send(event);
    Ok(Json(result))
}

async fn routing_events(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(mut filters): Query<Filters>,
) -> Result<Response> {
    let (value, _, must_change) = require_session(&app, &admin, &headers, false).await?;
    if must_change {
        return Err(Error(StatusCode::FORBIDDEN, "请先修改初始密码"));
    }
    let authorization = session_digest(&app, value);
    let parse_cursor = |value: &str| {
        value
            .parse::<i64>()
            .ok()
            .filter(|cursor| *cursor >= 0)
            .ok_or_else(|| bad("路由事件游标无效"))
    };
    let query = filters
        .remove("after")
        .as_deref()
        .map(parse_cursor)
        .transpose()?;
    let last = text_header(&headers, "last-event-id")
        .filter(|value| !value.is_empty())
        .map(parse_cursor)
        .transpose()?;
    let mut cursor = query.into_iter().chain(last).max();
    filters.remove("offset");
    filters.insert("limit".into(), "100".into());
    let stream = async_stream::stream! {
        loop {
            if !matches!(app.store.admin_session(&authorization).await, Ok(Some((_, false)))) { break; }
            if let Some(after) = cursor { filters.insert("after".into(), after.to_string()); }
            let rows = match app.store.list("events", &filters).await {
                Ok(rows) => match serde_json::from_value::<Vec<RouteEvent>>(rows) {
                    Ok(rows) => rows,
                    Err(error) => { tracing::warn!(%error, "invalid persisted routing events"); break; }
                },
                Err(error) => { tracing::warn!(%error, "could not read routing events"); break; }
            };
            let page_full = rows.len() == 100;
            for row in rows {
                if cursor.is_some_and(|after| row.seq <= after) { continue; }
                cursor = Some(row.seq);
                yield Ok::<_, Infallible>(Event::default().id(row.seq.to_string()).data(json!(row).to_string()));
            }
            if cursor.is_none() { cursor = Some(0); }
            if !page_full { tokio::time::sleep(Duration::from_secs(1)).await; }
        }
    };
    Ok(Sse::new(stream)
        .keep_alive(KeepAlive::default())
        .into_response())
}
