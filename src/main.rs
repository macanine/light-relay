mod admin;
mod crypto;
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

async fn writer(store: Store, mut input: mpsc::Receiver<Write>) {
    let mut logs = Vec::with_capacity(64);
    let mut events = Vec::with_capacity(64);
    let mut prefixes = Vec::new();
    let mut delay = tokio::time::interval(Duration::from_millis(75));
    delay.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        tokio::select! {
            count = input.recv_many_batch(&mut logs, &mut events, &mut prefixes), if logs.len() + events.len() < 64 && prefixes.len() < 512 => {
                if count == 0 {
                    let _ = store.append_events(&events).await;
                    let _ = store.append_logs(&logs).await;
                    for (key, value, until) in prefixes { let _ = store.put_affinity("prefix", &key, &value, until).await; }
                    return;
                }
            }
            _ = delay.tick() => {
                if !events.is_empty() {
                    match store.append_events(&events).await {
                        Ok(()) => events.clear(),
                        Err(error) => tracing::warn!(%error, "route event persistence unavailable"),
                    }
                }
                if !logs.is_empty() {
                    match store.append_logs(&logs).await {
                        Ok(()) => logs.clear(),
                        Err(error) => tracing::warn!(%error, "request log persistence unavailable"),
                    }
                }
                let mut finished = 0;
                for (key, value, until) in &prefixes {
                    if *until > now() && store.put_affinity("prefix", key, value, *until).await.is_err() { break; }
                    finished += 1;
                }
                prefixes.drain(..finished);
            }
        }
    }
}

trait WriteBatch {
    async fn recv_many_batch(
        &mut self,
        logs: &mut Vec<Value>,
        events: &mut Vec<RouteEvent>,
        prefixes: &mut Vec<(String, Value, i64)>,
    ) -> usize;
}

impl WriteBatch for mpsc::Receiver<Write> {
    async fn recv_many_batch(
        &mut self,
        logs: &mut Vec<Value>,
        events: &mut Vec<RouteEvent>,
        prefixes: &mut Vec<(String, Value, i64)>,
    ) -> usize {
        let Some(first) = self.recv().await else {
            return 0;
        };
        let mut current = Some(first);
        let mut count = 0;
        while let Some(item) = current {
            match item {
                Write::Event(event) => events.push(event),
                Write::Log(log) => logs.push(log),
                Write::Prefixes(entries) => prefixes.extend(entries),
            }
            count += 1;
            if logs.len() + events.len() >= 64 || prefixes.len() >= 512 {
                break;
            }
            current = self.try_recv().ok();
        }
        count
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
    let mut api = Router::new()
        .route("/v1/chat/completions", post(proxy::chat))
        .route("/v1/responses", post(proxy::responses))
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
                    axum::http::HeaderName::from_static("x-session-id"),
                ]),
        );
    }
    let router = api
        .nest(
            "/admin/v1",
            admin::router().layer(DefaultBodyLimit::max(1024 * 1024)),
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
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown())
        .await?;
    refresh.abort();
    health.abort();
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
