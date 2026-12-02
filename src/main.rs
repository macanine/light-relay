mod admin;
mod alerts;
mod analytics;
mod anthropic;
mod crypto;
mod limits;
mod pricing;
mod protocol;
mod provider;
mod proxy;
mod routing;
mod store;
mod types;
#[cfg(feature = "embedded-ui")]
mod ui;
mod version;

use std::{
    env,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use anyhow::{ensure, Context, Result};
use arc_swap::ArcSwap;
use axum::{
    extract::{DefaultBodyLimit, State},
    http::{header, HeaderValue, Method},
    response::IntoResponse,
    routing::{get, post},
    Json, Router,
};
use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, Mutex, Semaphore};
use tower_http::cors::CorsLayer;

use crate::{
    crypto::Crypto,
    provider::Clients,
    routing::Routing,
    store::Store,
    types::{RouteEvent, Snapshot},
};

pub(crate) struct App {
    pub store: Store,
    pub snapshot: ArcSwap<Snapshot>,
    pub runtime: Routing,
    pub clients: Clients,
    pub events: broadcast::Sender<RouteEvent>,
    pub crypto: Crypto,
    pub allow_http: bool,
    pub limits: limits::KeyLimits,
    /// Read client IPs from X-Forwarded-For / X-Real-IP (only behind a trusted reverse proxy).
    pub trust_proxy_headers: bool,
    refresh_lock: Mutex<()>,
    event_no: AtomicI64,
    audit: mpsc::Sender<Write>,
    request_budget: Arc<Semaphore>,
    body_limit: usize,
}

pub(crate) enum Write {
    Event(RouteEvent),
    Log(Value),
    Prefixes(Vec<(String, Value, i64)>),
}

impl App {
    pub async fn refresh(&self) -> Result<()> {
        let _guard = self.refresh_lock.lock().await;
        if self.store.version().await? > self.snapshot.load().version {
            let snapshot = self.store.snapshot(&self.crypto).await?;
            self.runtime.observe(&snapshot);
            self.snapshot.store(Arc::new(snapshot));
        }
        Ok(())
    }

    pub fn body_limit(&self) -> usize {
        self.body_limit
    }

    pub fn emit(&self, request_id: &str, stage: &str, channel_id: Option<&str>, detail: Value) {
        let event = RouteEvent {
            seq: self.event_no.fetch_add(1, Ordering::Relaxed),
            at: now(),
            request_id: request_id.to_owned(),
            stage: stage.to_owned(),
            channel_id: channel_id.map(str::to_owned),
            detail,
        };
        if self.audit.try_send(Write::Event(event.clone())).is_err() {
            tracing::warn!(stage, "route event queue is full");
        }
        let _ = self.events.send(event);
    }
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64
}

/// Rows flushed per write; a full batch is written immediately instead of waiting for the tick.
const WRITE_BATCH: usize = 512;
/// Telemetry is best effort: a batch that keeps failing is dropped so it can never stall the writer.
const WRITE_ATTEMPTS: u32 = 3;

#[derive(Default)]
struct Batch {
    logs: Vec<Value>,
    events: Vec<RouteEvent>,
    prefixes: Vec<(String, Value, i64)>,
    failures: u32,
    retry_at: Option<tokio::time::Instant>,
}

impl Batch {
    fn push(&mut self, item: Write) {
        match item {
            Write::Event(mut event) => {
                store::scrub_nul(&mut event.detail);
                self.events.push(event);
            }
            Write::Log(mut log) => {
                store::scrub_nul(&mut log);
                self.logs.push(log);
            }
            Write::Prefixes(entries) => self.prefixes.extend(entries),
        }
    }

    fn len(&self) -> usize {
        self.logs.len() + self.events.len() + self.prefixes.len()
    }

    async fn write(&mut self, store: &Store) -> Result<()> {
        store.append_events(&self.events).await?;
        self.events.clear();
        store.append_logs(&self.logs).await?;
        self.logs.clear();
        let current = now();
        self.prefixes.retain(|(_, _, until)| *until > current);
        store.put_prefixes(&self.prefixes).await?;
        self.prefixes.clear();
        Ok(())
    }

    async fn flush(&mut self, store: &Store, force: bool) {
        if self.len() == 0
            || (!force && self.retry_at.is_some_and(|at| tokio::time::Instant::now() < at))
        {
            return;
        }
        match self.write(store).await {
            Ok(()) => {
                self.failures = 0;
                self.retry_at = None;
            }
            Err(error) => {
                self.failures += 1;
                if self.failures >= WRITE_ATTEMPTS || force {
                    tracing::warn!(%error, dropped = self.len(), "dropping unpersisted telemetry batch");
                    *self = Self::default();
                } else {
                    tracing::warn!(%error, attempt = self.failures, "telemetry persistence failed; retrying");
                    self.retry_at = Some(
                        tokio::time::Instant::now() + Duration::from_millis(500 << self.failures),
                    );
                }
            }
        }
    }
}

async fn writer(store: Store, mut input: mpsc::Receiver<Write>) {
    let mut batch = Batch::default();
    let mut tick = tokio::time::interval(Duration::from_millis(200));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        let closed = tokio::select! {
            received = input.recv() => match received {
                Some(item) => {
                    batch.push(item);
                    while batch.len() < WRITE_BATCH {
                        let Ok(item) = input.try_recv() else { break };
                        batch.push(item);
                    }
                    if batch.len() < WRITE_BATCH {
                        continue;
                    }
                    false
                }
                None => true,
            },
            _ = tick.tick() => false,
        };
        batch.flush(&store, closed).await;
        if closed {
            return;
        }
    }
}

/// Request-log and routing-event retention in days. Logs default to 30 (0 keeps them forever);
/// events default to 7 and keep at least 2, since health views read the last 24 hours.
fn retention_days() -> Result<(u64, u64)> {
    let read = |name: &str, default: u64| -> Result<u64> {
        env::var(name).map_or(Ok(default), |value| {
            value.parse().with_context(|| format!("invalid {name}"))
        })
    };
    Ok((
        read("RELAY_LOG_RETENTION_DAYS", 30)?,
        read("RELAY_EVENT_RETENTION_DAYS", 7)?.max(2),
    ))
}

async fn prune(store: Store, (log_days, event_days): (u64, u64)) {
    let mut cycle = tokio::time::interval_at(
        tokio::time::Instant::now() + Duration::from_secs(60),
        Duration::from_secs(3600),
    );
    cycle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        cycle.tick().await;
        let current = now();
        let logs_before = (log_days > 0).then(|| current - (log_days * 86_400) as i64);
        let events_before = current - (event_days * 86_400) as i64;
        match store.prune(logs_before, events_before).await {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "pruned expired telemetry"),
            Err(error) => tracing::warn!(%error, "telemetry pruning failed"),
        }
    }
}

async fn ready(State(app): State<Arc<App>>) -> impl IntoResponse {
    let ok = app.store.version().await.is_ok();
    let status = if ok {
        axum::http::StatusCode::OK
    } else {
        axum::http::StatusCode::SERVICE_UNAVAILABLE
    };
    (
        status,
        Json(json!({"ready": ok, "config_version": app.snapshot.load().version})),
    )
}

#[tokio::main]
async fn main() -> Result<()> {
    if version::run().await? {
        return Ok(());
    }
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "light_relay=info".into()),
        )
        .init();
    let secret = env::var("RELAY_SECRET").context("RELAY_SECRET is required")?;
    let store =
        Store::connect(&env::var("DATABASE_URL").context("DATABASE_URL is required")?).await?;
    admin::initialize(&store).await?;
    let crypto = Crypto::new(&secret)?;
    let snapshot = store.snapshot(&crypto).await?;
    let runtime = Routing::new();
    let slots: usize = env::var("RELAY_CONCURRENCY_SLOTS")
        .unwrap_or_else(|_| "1".into())
        .parse()
        .context("invalid RELAY_CONCURRENCY_SLOTS")?;
    let slot: usize = env::var("RELAY_CONCURRENCY_SLOT")
        .unwrap_or_else(|_| "0".into())
        .parse()
        .context("invalid RELAY_CONCURRENCY_SLOT")?;
    ensure!(
        slot < slots,
        "RELAY_CONCURRENCY_SLOT must be lower than RELAY_CONCURRENCY_SLOTS"
    );
    runtime.set_slots(slot, slots);
    runtime.restore(&store).await?;
    runtime.observe(&snapshot);
    let (audit, input) = mpsc::channel(4096);
    let writer = tokio::spawn(writer(store.clone(), input));
    let app = Arc::new(App {
        store,
        snapshot: ArcSwap::from_pointee(snapshot),
        runtime,
        clients: Clients::new(),
        events: broadcast::channel(1024).0,
        crypto,
        allow_http: env::var("RELAY_ALLOW_HTTP").as_deref() == Ok("1"),
        limits: limits::KeyLimits::default(),
        trust_proxy_headers: env::var("RELAY_TRUST_PROXY_HEADERS").as_deref() == Ok("1"),
        refresh_lock: Mutex::new(()),
        event_no: AtomicI64::new(1),
        audit,
        request_budget: Arc::new(Semaphore::new(
            env::var("RELAY_MAX_ACTIVE_REQUESTS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(128),
        )),
        body_limit: env::var("RELAY_MAX_BODY_BYTES")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(16 * 1024 * 1024),
    });
    let refresh = tokio::spawn({
        let weak = Arc::downgrade(&app);
        async move {
            let mut cycle = tokio::time::interval(Duration::from_secs(2));
            cycle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                cycle.tick().await;
                let Some(app) = weak.upgrade() else {
                    break;
                };
                if let Err(error) = app.refresh().await {
                    tracing::warn!(%error, "configuration refresh failed");
                }
            }
        }
    });
    let health = tokio::spawn(proxy::health_checks(Arc::downgrade(&app)));
    let alerting = tokio::spawn(alerts::watch(Arc::downgrade(&app)));
    let retention = tokio::spawn(prune(app.store.clone(), retention_days()?));
    let spend = tokio::spawn({
        let weak = Arc::downgrade(&app);
        async move {
            let mut cycle = tokio::time::interval(limits::SPEND_REFRESH);
            cycle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                cycle.tick().await;
                let Some(app) = weak.upgrade() else { break };
                if let Err(error) = app.limits.refresh(&app.store).await {
                    tracing::warn!(%error, "key spend refresh failed");
                }
            }
        }
    });
    let mut api = Router::new()
        .route("/v1/chat/completions", post(proxy::chat))
        .route("/v1/responses", post(proxy::responses))
        .route("/v1/messages", post(anthropic::messages))
        .route("/v1/messages/count_tokens", post(anthropic::count_tokens))
        .route("/v1/models", get(proxy::models));
    if let Ok(origins) = env::var("RELAY_CORS_ORIGINS") {
        let origins: Vec<HeaderValue> = origins
            .split(',')
            .map(|origin| origin.trim().parse())
            .collect::<std::result::Result<_, _>>()?;
        api = api.layer(
            CorsLayer::new()
                .allow_origin(origins)
                .allow_methods([Method::GET, Method::POST])
                .allow_headers([
                    header::AUTHORIZATION,
                    header::CONTENT_TYPE,
                    axum::http::HeaderName::from_static("x-api-key"),
                    axum::http::HeaderName::from_static("anthropic-version"),
                    axum::http::HeaderName::from_static("x-session-id"),
                ]),
        );
    }
    let router = api
        .nest(
            "/admin/v1",
            admin::router(app.clone()).layer(DefaultBodyLimit::max(1024 * 1024)),
        )
        .route("/livez", get(|| async { "ok" }))
        .route("/readyz", get(ready))
        .route("/version", get(version::info))
        .with_state(app);
    #[cfg(feature = "embedded-ui")]
    let router = router.fallback(ui::serve);
    let listener = tokio::net::TcpListener::bind(
        env::var("RELAY_LISTEN").unwrap_or_else(|_| "127.0.0.1:8080".into()),
    )
    .await?;
    tracing::info!(address = %listener.local_addr()?, "light-relay listening");
    axum::serve(
        listener,
        router.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown())
    .await?;
    refresh.abort();
    health.abort();
    retention.abort();
    spend.abort();
    alerting.abort();
    let _ = tokio::time::timeout(Duration::from_secs(5), writer).await;
    Ok(())
}

async fn shutdown() {
    #[cfg(unix)]
    {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            tokio::select! { _ = signal.recv() => {}, _ = tokio::signal::ctrl_c() => {} }
            return;
        }
    }
    let _ = tokio::signal::ctrl_c().await;
}
