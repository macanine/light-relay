use std::{
    collections::HashMap,
    convert::Infallible,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use argon2::{
    password_hash::{PasswordHash, SaltString},
    Argon2, PasswordHasher, PasswordVerifier,
};
use axum::{
    extract::{Path, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, StatusCode},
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
use url::Url;
use uuid::Uuid;

use crate::{
    now, provider,
    types::{AccessKey, Channel, ModelRoute, Provider, RouteEvent, Settings},
    App,
};

const COOKIE: &str = "light_relay_admin";
const SESSION_SECS: i64 = 8 * 60 * 60;
const INITIAL_PASSWORD: &str = "123456";
const MAX_PASSWORD_BYTES: usize = 1024;
const LOGIN_WINDOW: Duration = Duration::from_secs(60);
const MAX_LOGIN_ATTEMPTS: usize = 12;

#[derive(Default)]
struct Admin {
    attempts: Mutex<Vec<Instant>>,
    writes: tokio::sync::Mutex<()>,
    origin: Option<Url>,
}

pub(crate) fn router() -> Router<Arc<App>> {
    let admin = Arc::new(Admin {
        origin: std::env::var("LIGHT_RELAY_ADMIN_ORIGIN")
            .ok()
            .and_then(|origin| Url::parse(&origin).ok()),
        ..Admin::default()
    });
    let protected = Router::new()
        .route("/channels", get(channels).post(create_channel))
        .route("/channels/{id}", put(update_channel).delete(delete_channel))
        .route("/channels/{id}/models/refresh", post(refresh_models))
        .route("/channels/{id}/usage-limit", get(usage_limit))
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
        .route("/logs/{id}", get(log_detail))
        .route("/stats", get(stats))
        .route("/routing/events", get(routing_events))
        .route("/routing/history", get(routing_history))
        .route("/health", get(health))
        .route("/logout", post(logout));
    protected
        .merge(
            Router::new()
                .route("/session", get(session))
                .route("/login", post(login))
                .route("/password", put(change_password)),
        )
        .layer(Extension(admin))
        .layer(middleware::from_fn(no_store))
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
    value
}

fn update_channel_fields(app: &App, previous: &Channel, body: Value) -> Result<Channel> {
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
    provider::validate_base_url(&channel.base_url, app.allow_http)
        .map_err(|_| bad("上游 API 根地址无效"))?;
    if previous.generation.is_empty()
        || previous.provider != channel.provider
        || previous.base_url != channel.base_url
        || previous.key != channel.key
    {
        channel.generation = Uuid::new_v4().to_string();
    }
    Ok(channel)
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
    let channel = update_channel_fields(&app, &base, body)?;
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
    let channel = update_channel_fields(&app, &find_channel(&app, &id)?, body)?;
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
) -> Result<StatusCode> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    find_channel(&app, &id)?;
    if app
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
        let previous: HashMap<_, _> = channel
            .catalog
            .iter()
            .filter_map(|entry| Some((entry.get("id")?.as_str()?, entry)))
            .collect();
        for entry in &mut catalog {
            let Some(saved) = entry
                .get("id")
                .and_then(Value::as_str)
                .and_then(|id| previous.get(id))
            else {
                continue;
            };
            for field in ["verified_conversions", "verified_features"] {
                if let Some(flags) = saved.get(field) {
                    entry[field] = flags.clone();
                }
            }
        }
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
        update_channel_fields(&app, &base, candidate)?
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
    Ok(Json(
        provider::probe(&app.clients, &channel, model, app.allow_http).await,
    ))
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
            "breaker_failures",
            "breaker_cooldown_secs",
            "probe_interval_secs",
        ],
    )?;
    if !(1..=8).contains(&settings.max_attempts)
        || settings.breaker_failures == 0
        || settings.breaker_cooldown_secs == 0
        || settings.probe_interval_secs == 0
        || [
            settings.session_ttl_secs,
            settings.prefix_ttl_secs,
            settings.breaker_cooldown_secs,
            settings.probe_interval_secs,
        ]
        .into_iter()
        .any(|ttl| ttl > i32::MAX as u64)
    {
        return Err(bad("路由设置无效"));
    }
    app.store.save_settings(&settings).await.map_err(failed)?;
    app.refresh().await.map_err(failed)?;
    Ok(configuration(&app, json!(settings)))
}

fn public_key(key: &AccessKey) -> Value {
    json!({"id": key.id, "name": key.name, "enabled": key.enabled, "models": key.models, "created_at": key.created_at})
}

fn key_fields(base: &AccessKey, body: Value) -> Result<AccessKey> {
    let key: AccessKey = patch(base, body, &["name", "enabled", "models"])?;
    if key.name.trim().is_empty() || key.models.iter().any(|model| model.trim().is_empty()) {
        return Err(bad("密钥名称或模型范围无效"));
    }
    Ok(key)
}

async fn keys(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result<Response> {
    authorize(&app, &admin, &headers, false).await?;
    let snapshot = app.snapshot.load();
    let values: Vec<_> = snapshot.keys.iter().map(public_key).collect();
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
        created_at: now(),
    };
    let key = key_fields(&base, body)?;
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
    let key = key_fields(base, body)?;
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
    ttl_secs: Option<i64>,
}

async fn resource_binding(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Json(body): Json<ResourceBinding>,
) -> Result<Response> {
    let _guard = write_guard(&app, &admin, &headers).await?;
    if !app
        .snapshot
        .load()
        .keys
        .iter()
        .any(|key| key.id == body.key_id)
    {
        return Err(missing());
    }
    let channel = find_channel(&app, &body.channel_id)?;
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
    let value = json!({"channel_id": channel.id, "generation": channel.generation});
    let expires_at = now() + ttl;
    app.store
        .put_affinity("resource", &key, &value, expires_at)
        .await
        .map_err(failed)?;
    Ok((
        StatusCode::CREATED,
        Json(json!({"channel_id": channel.id, "expires_at": expires_at})),
    )
        .into_response())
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

async fn stats(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    list(&app, &admin, &headers, "stats", &filters).await
}

async fn routing_history(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
    Query(filters): Query<Filters>,
) -> Result {
    list(&app, &admin, &headers, "events", &filters).await
}

async fn health(
    State(app): State<Arc<App>>,
    Extension(admin): Extension<Arc<Admin>>,
    headers: HeaderMap,
) -> Result {
    let Json(channels) = list(&app, &admin, &headers, "health", &Filters::new()).await?;
    Ok(Json(
        json!({"status": "ok", "version": app.snapshot.load().version, "channels": channels, "routing": app.runtime.status()}),
    ))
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
