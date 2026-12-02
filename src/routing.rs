use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap, HashSet},
    sync::{
        atomic::{AtomicI64, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use dashmap::DashMap;
use serde::Serialize;
use serde_json::{json, Value};

use crate::{
    crypto::Crypto,
    now,
    store::Store,
    types::{Api, Channel, ModelRoute, Settings, Snapshot, UpstreamAccount},
};

const PREFIX_LOOKUP_LIMIT: usize = 64;
const PREFIX_CLEANUP_SECONDS: i64 = 60;
const SESSION_CACHE_LIMIT: usize = 10_000;
const PREFIX_CACHE_LIMIT: usize = 200_000;

struct CachedSession {
    token: String,
    version: i64,
    expires_at: i64,
    valid_until: Instant,
}

pub(crate) struct Routing {
    scheduler: Mutex<Scheduler>,
    prefixes: DashMap<String, HashMap<String, HashMap<String, i64>>>,
    next_prefix_cleanup: AtomicI64,
    sessions: DashMap<String, CachedSession>,
}

#[derive(Default)]
struct Scheduler {
    version: Option<i64>,
    channels: HashMap<String, ChannelState>,
    candidates: Vec<Candidate>,
    slot: usize,
    slots: usize,
}

struct ChannelState {
    generation: String,
    enabled: bool,
    in_flight: Arc<AtomicUsize>,
    max_concurrency: usize,
    keys: HashMap<String, KeyState>,
    selection_clock: u64,
    weights: HashMap<Api, HashMap<String, i64>>,
}

#[derive(Default)]
struct KeyState {
    generation: String,
    last_selected: u64,
    throttled_until: Option<Instant>,
    unreachable_until: Option<Instant>,
    quarantined_until: Option<Instant>,
    models: HashMap<Api, HashMap<Arc<str>, ModelHealth>>,
}

impl ChannelState {
    fn new(channel: &Channel) -> Self {
        Self {
            generation: channel.generation.clone(),
            enabled: channel.enabled,
            in_flight: Arc::default(),
            max_concurrency: channel.max_concurrency,
            keys: HashMap::new(),
            selection_clock: 0,
            weights: HashMap::new(),
        }
    }
}

impl KeyState {
    fn available(&self, instant: Instant) -> bool {
        self.quarantined_until.is_none_or(|until| until <= instant)
            && self.throttled_until.is_none_or(|until| until <= instant)
            && self.unreachable_until.is_none_or(|until| until <= instant)
    }

    fn model(&self, api: Api, model: &str) -> Option<&ModelHealth> {
        self.models.get(&api)?.get(model)
    }

    fn model_mut(&mut self, api: Api, model: &str) -> (&mut ModelHealth, Arc<str>) {
        let models = self.models.entry(api).or_default();
        let key = if let Some((key, _)) = models.get_key_value(model) {
            Arc::clone(key)
        } else {
            let key = Arc::<str>::from(model);
            models.insert(Arc::clone(&key), ModelHealth::default());
            key
        };
        (models.get_mut(model).expect("model health exists"), key)
    }

    fn success_or_failure(
        &mut self,
        outcome: Outcome,
        instant: Instant,
        settings: &Settings,
    ) -> Option<bool> {
        match outcome {
            Outcome::Neutral => None,
            Outcome::Throttle(delay) => {
                let until = deadline(instant, delay);
                self.throttled_until =
                    Some(self.throttled_until.map_or(until, |old| old.max(until)));
                None
            }
            Outcome::ConnectFailure(delay) => {
                let until = deadline(instant, delay);
                self.unreachable_until =
                    Some(self.unreachable_until.map_or(until, |old| old.max(until)));
                Some(false)
            }
            Outcome::Credential => {
                let delay = if settings.quarantine_cooldown_secs == 0 {
                    Duration::from_secs(u64::from(u32::MAX))
                } else {
                    Duration::from_secs(settings.quarantine_cooldown_secs)
                };
                let until = deadline(instant, delay);
                self.quarantined_until =
                    Some(self.quarantined_until.map_or(until, |old| old.max(until)));
                None
            }
            Outcome::Success => {
                self.quarantined_until = None;
                self.throttled_until = None;
                self.unreachable_until = None;
                Some(true)
            }
            Outcome::Failure => Some(false),
        }
    }
}

impl Scheduler {
    fn observe(&mut self, snapshot: &Snapshot) {
        if self
            .version
            .is_some_and(|version| version >= snapshot.version)
        {
            return;
        }
        self.version = Some(snapshot.version);
        self.channels
            .retain(|id, _| snapshot.channels.iter().any(|channel| channel.id == *id));
        for channel in &snapshot.channels {
            let state = self
                .channels
                .entry(channel.id.clone())
                .or_insert_with(|| ChannelState::new(channel));
            state.generation.clone_from(&channel.generation);
            state.keys.retain(|id, key| {
                channel
                    .account(id)
                    .is_some_and(|account| account.generation == key.generation)
            });
            for account in channel.accounts() {
                if !state.keys.contains_key(account.id) {
                    state.keys.insert(
                        account.id.to_owned(),
                        KeyState {
                            generation: account.generation.to_owned(),
                            ..KeyState::default()
                        },
                    );
                }
            }
            state.enabled = channel.enabled;
            let slots = self.slots.max(1);
            // Every replica keeps at least one slot; a zero share would make the channel
            // permanently unroutable on that replica (e.g. max_concurrency=1 with 2 replicas).
            state.max_concurrency = (channel.max_concurrency / slots
                + usize::from(self.slot < channel.max_concurrency % slots))
            .max(1);
            state.weights.clear();
        }
    }
}

struct ModelHealth {
    failures: u32,
    success_ewma: f64,
    latency_ms: f64,
    open_until: Option<Instant>,
    epoch: u64,
    probe: Option<Arc<()>>,
}

impl Default for ModelHealth {
    fn default() -> Self {
        Self {
            failures: 0,
            success_ewma: 1.0,
            latency_ms: 0.0,
            open_until: None,
            epoch: 0,
            probe: None,
        }
    }
}

impl ModelHealth {
    fn probe_active(&self) -> bool {
        self.probe
            .as_ref()
            .is_some_and(|probe| Arc::strong_count(probe) > 1)
    }

    fn available(&self, instant: Instant) -> bool {
        self.open_until.is_none_or(|until| until <= instant) && !self.probe_active()
    }

    fn effective_factor(&self) -> f64 {
        let latency_factor = 1.0 / (1.0 + self.latency_ms / 4_000.0);
        (self.success_ewma * latency_factor).clamp(0.1, 1.0)
    }

    fn record(&mut self, success: bool, elapsed: Duration, instant: Instant, settings: &Settings) {
        let latency_ms = elapsed.as_secs_f64() * 1_000.0;
        self.latency_ms = if self.latency_ms == 0.0 {
            latency_ms
        } else {
            0.8 * self.latency_ms + 0.2 * latency_ms
        };
        self.success_ewma = 0.8 * self.success_ewma + if success { 0.2 } else { 0.0 };
        if success {
            self.failures = 0;
            self.open_until = None;
            self.probe = None;
        } else {
            self.failures = self.failures.saturating_add(1);
            if self.open_until.is_some() || self.failures >= settings.breaker_failures.max(1) {
                let cooldown = Duration::from_secs(settings.breaker_cooldown_secs);
                self.open_until = Some(deadline(instant, cooldown));
                self.epoch = self.epoch.wrapping_add(1);
            }
        }
    }
}

pub(crate) struct Selection<'a> {
    pub route: &'a ModelRoute,
    pub channel: &'a Channel,
    pub channel_index: usize,
    pub account_index: usize,
    pub permit: Permit,
    pub prefix_depth: usize,
    pub affinity: bool,
    pub preserve_affinity: bool,
    /// Why this candidate won, for the routing trace: `hard_binding`, `session_affinity`,
    /// `prefix_affinity`, `only_candidate` or `weighted_round_robin`.
    pub reason: &'static str,
    pub priority: i32,
    /// True when a higher configured priority tier had no usable candidate.
    pub degraded: bool,
    pub effective_weight: i64,
    pub tier_size: usize,
}

pub(crate) struct Permit {
    in_flight: Arc<AtomicUsize>,
    probe: Option<Arc<()>>,
    api: Api,
    model: Arc<str>,
    epoch: u64,
}

impl Drop for Permit {
    fn drop(&mut self) {
        self.probe.take();
        self.in_flight.fetch_sub(1, Ordering::Relaxed);
    }
}

pub(crate) enum Outcome {
    Success,
    Failure,
    Neutral,
    Throttle(Duration),
    ConnectFailure(Duration),
    Credential,
}

struct Candidate {
    route_index: usize,
    channel_index: usize,
    account_index: usize,
    effective_weight: i64,
    prefix_depth: usize,
    affinity: bool,
}

impl Routing {
    pub(crate) fn new() -> Self {
        Self {
            scheduler: Mutex::default(),
            prefixes: DashMap::new(),
            next_prefix_cleanup: AtomicI64::new(0),
            sessions: DashMap::new(),
        }
    }

    pub(crate) fn set_slots(&self, slot: usize, slots: usize) {
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        scheduler.slot = slot;
        scheduler.slots = slots;
    }

    pub(crate) fn observe(&self, snapshot: &Snapshot) {
        self.scheduler
            .lock()
            .expect("routing state poisoned")
            .observe(snapshot);
    }

    pub(crate) async fn restore(&self, store: &Store) -> Result<()> {
        let records = store.load_affinity("prefix").await?;
        let instant = now();
        for (key, value) in records {
            let Some((prefix, _)) = key.split_once(':') else {
                continue;
            };
            let (Some(id), Some(generation), Some(expires_at)) = (
                affinity_account_id(&value),
                value["generation"].as_str(),
                value["expires_at"].as_i64(),
            ) else {
                continue;
            };
            if expires_at > instant {
                self.insert_prefix(prefix, id, generation, expires_at, instant);
            }
        }
        Ok(())
    }

    pub(crate) fn matching_routes<'a>(
        &self,
        snapshot: &'a Snapshot,
        model: &str,
        api: Api,
    ) -> Vec<&'a ModelRoute> {
        let exact = snapshot
            .routes
            .iter()
            .filter(|route| {
                route.enabled
                    && route.apis.contains(&api)
                    && route.model == model
                    && !route.model.contains('*')
            })
            .collect::<Vec<_>>();
        if !exact.is_empty() {
            return exact;
        }

        let best = snapshot
            .routes
            .iter()
            .filter(|route| route.enabled && route.apis.contains(&api))
            .filter_map(|route| {
                let prefix = terminal_pattern(&route.model)?;
                model
                    .starts_with(prefix)
                    .then_some((prefix.len(), route.model.as_str()))
            })
            .max_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.cmp(a.1)));
        let Some((_, pattern)) = best else {
            return Vec::new();
        };
        snapshot
            .routes
            .iter()
            .filter(|route| route.enabled && route.apis.contains(&api) && route.model == pattern)
            .collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn select<'a>(
        &self,
        snapshot: &'a Snapshot,
        model: &str,
        api: Api,
        eligible: &[&'a ModelRoute],
        preferred: Option<&str>,
        hard: Option<&str>,
        prefix: &[String],
        excluded: &HashSet<String>,
    ) -> Option<Selection<'a>> {
        let instant = Instant::now();
        // Prefix lookups touch the shared DashMap; do them before taking the global scheduler
        // lock so a concurrent prefix cleanup can never stall every routing decision.
        let depths = self.prefix_depths(snapshot, eligible, prefix);
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        scheduler.observe(snapshot);
        let Scheduler {
            channels,
            candidates,
            ..
        } = &mut *scheduler;
        candidates.clear();
        let mut highest_configured = None;
        let mut best_rank = None;
        let mut preserve_affinity = false;
        let preferred = preferred
            .filter(|_| hard.is_none() && snapshot.settings.affinity)
            .map(|token| {
                token.split_once('\0').map_or((token, None), |(id, generation)| {
                    (id, Some(generation))
                })
            });
        for (route_index, &route) in eligible.iter().enumerate() {
            if !route.enabled || !route.apis.contains(&api) {
                continue;
            }
            let Some((channel_index, channel)) = snapshot
                .channels
                .iter()
                .enumerate()
                .find(|(_, channel)| channel.enabled && channel.id == route.channel_id)
            else {
                continue;
            };
            if hard.is_some_and(|id| channel.account(id).is_none()) {
                continue;
            }
            let priority = route.priority.unwrap_or(channel.priority);
            let base_weight = route.weight.unwrap_or(channel.weight);
            if base_weight == 0 || channel.max_concurrency == 0 {
                continue;
            }
            highest_configured =
                Some(highest_configured.map_or(priority, |top: i32| top.max(priority)));
            let Some(state) = channels
                .get(&channel.id)
                .filter(|state| state.enabled && state.generation == channel.generation)
            else {
                continue;
            };
            let target = upstream_model(route, model);
            let mut best_account: Option<(_, _, _, _)> = None;
            let limit = channel.max_concurrency.min(state.max_concurrency);
            let active = state.in_flight.load(Ordering::Relaxed);
            for (account_index, account) in channel.accounts().enumerate() {
                if hard.is_some_and(|id| id != account.id) || excluded.contains(account.id) {
                    continue;
                }
                let Some(key) = state.keys.get(account.id).filter(|key| {
                    key.generation == account.generation && key.available(instant)
                }) else {
                    continue;
                };
                let health = key.model(api, &target);
                if health.is_some_and(|health| !health.available(instant)) {
                    continue;
                }
                let affinity = preferred.is_some_and(|(id, generation)| {
                    id == account.id && generation.map_or(account_index == 0, |generation| {
                        generation == account.generation
                    })
                });
                if active >= limit {
                    preserve_affinity |= affinity;
                    continue;
                }
                let prefix_depth = depths.get(account.id).copied().unwrap_or(0);
                let rank = (
                    snapshot.settings.failover && affinity,
                    if affinity { 0 } else { prefix_depth },
                    affinity,
                    std::cmp::Reverse(key.last_selected),
                );
                if best_account.as_ref().is_none_or(|(best, ..)| rank > *best) {
                    best_account = Some((rank, account_index, prefix_depth, health));
                }
            }
            let Some(((forced, prefix_rank, affinity, _), account_index, prefix_depth, health)) =
                best_account
            else {
                continue;
            };
            let rank = (forced, priority, prefix_rank);
            if best_rank.is_some_and(|best| rank < best) {
                continue;
            }
            if best_rank != Some(rank) {
                best_rank = Some(rank);
                candidates.clear();
            }
            let health_factor = health.map_or(1.0, ModelHealth::effective_factor);
            let load_factor = 1.0 - 0.5 * (active as f64 / limit as f64);
            let effective_weight = (f64::from(base_weight) * health_factor * load_factor * 100.0)
                .round()
                .max(1.0) as i64;
            candidates.push(Candidate {
                route_index,
                channel_index,
                account_index,
                effective_weight,
                prefix_depth,
                affinity,
            });
        }
        let (_, priority, _) = best_rank?;
        if !snapshot.settings.failover && highest_configured != Some(priority) {
            return None;
        }

        // Forced affinity and single-candidate selections leave round-robin credit untouched.
        let mut winner = 0;
        if candidates.len() > 1 {
            let mut best_score = i64::MIN;
            let mut total = 0_i64;
            for (index, candidate) in candidates.iter().enumerate() {
                let channel = &snapshot.channels[candidate.channel_index];
                let route = eligible[candidate.route_index];
                let weights = channels
                    .get_mut(&channel.id)
                    .expect("candidate channel exists")
                    .weights
                    .entry(api)
                    .or_default();
                let score = if let Some(score) = weights.get_mut(&route.id) {
                    *score = score.saturating_add(candidate.effective_weight);
                    *score
                } else {
                    weights.insert(route.id.clone(), candidate.effective_weight);
                    candidate.effective_weight
                };
                total = total.saturating_add(candidate.effective_weight);
                let wins_tie =
                    score == best_score && route.id < eligible[candidates[winner].route_index].id;
                if score > best_score || wins_tie {
                    winner = index;
                    best_score = score;
                }
            }
            let selected = &candidates[winner];
            let channel = &snapshot.channels[selected.channel_index];
            let route = eligible[selected.route_index];
            let score = channels
                .get_mut(&channel.id)
                .expect("candidate channel exists")
                .weights
                .get_mut(&api)
                .and_then(|weights| weights.get_mut(&route.id))
                .expect("winner has round-robin credit");
            *score = score.saturating_sub(total);
        }

        let tier_size = candidates.len();
        let Candidate {
            route_index,
            channel_index,
            account_index,
            prefix_depth,
            affinity,
            effective_weight,
        } = candidates[winner];
        let reason = if hard.is_some() {
            "hard_binding"
        } else if affinity {
            "session_affinity"
        } else if prefix_depth > 0 {
            "prefix_affinity"
        } else if tier_size == 1 {
            "only_candidate"
        } else {
            "weighted_round_robin"
        };
        let route = eligible[route_index];
        let channel = &snapshot.channels[channel_index];
        let state = channels
            .get_mut(&channel.id)
            .expect("winner channel exists");
        let target = upstream_model(route, model);
        let account = channel.account_at(account_index);
        let key = state.keys.get_mut(account.id).expect("winner account exists");
        if !affinity && prefix_depth == 0 && hard.is_none() {
            state.selection_clock += 1;
            key.last_selected = state.selection_clock;
        }
        let (health, model) = key.model_mut(api, &target);
        let probe = health
            .open_until
            .map(|_| Arc::clone(health.probe.get_or_insert_with(|| Arc::new(()))));
        let epoch = health.epoch;
        state.in_flight.fetch_add(1, Ordering::Relaxed);
        Some(Selection {
            route,
            channel,
            channel_index,
            account_index,
            permit: Permit {
                in_flight: Arc::clone(&state.in_flight),
                probe,
                api,
                model,
                epoch,
            },
            prefix_depth,
            affinity,
            preserve_affinity: preserve_affinity && !affinity,
            reason,
            priority,
            degraded: highest_configured.is_some_and(|top| top > priority),
            effective_weight,
            tier_size,
        })
    }

    /// A read-only explanation of how `select` would treat `model` on `api` right now, with no
    /// session, prefix or resource binding: every configured route, why it can or cannot take
    /// traffic, its priority tier, its effective weight and the share of traffic smooth weighted
    /// round-robin gives it within the tier that is currently serving. It mirrors `select`'s
    /// filters and arithmetic but changes no round-robin credit, selection clock or permit.
    pub(crate) fn plan(
        &self,
        snapshot: &Snapshot,
        model: &str,
        api: Api,
        endpoint_ok: impl Fn(&Channel, &str) -> bool,
    ) -> Value {
        let instant = Instant::now();
        let settings = &snapshot.settings;
        let enabled = self.matching_routes(snapshot, model, api);
        // Show disabled routes for the same public name too, so an operator can see why they are
        // idle; the matched pattern (exact name or wildcard) decides which name that is.
        let pattern = enabled.first().map_or(model, |route| route.model.as_str());
        let routes: Vec<&ModelRoute> = snapshot
            .routes
            .iter()
            .filter(|route| route.model == pattern && route.apis.contains(&api))
            .collect();
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        scheduler.observe(snapshot);
        let channels = &scheduler.channels;
        let mut candidates = Vec::new();
        let mut highest_configured: Option<i32> = None;
        for route in routes {
            let channel = snapshot.channels.iter().find(|c| c.id == route.channel_id);
            let priority = route
                .priority
                .unwrap_or(channel.map_or(0, |channel| channel.priority));
            let base_weight = route
                .weight
                .unwrap_or(channel.map_or(0, |channel| channel.weight));
            let target = upstream_model(route, model).into_owned();
            let mut entry = json!({
                "route_id": route.id,
                "channel_id": route.channel_id,
                "upstream_model": target,
                "priority": priority,
                "priority_source": if route.priority.is_some() { "route" } else { "channel" },
                "base_weight": base_weight,
                "weight_source": if route.weight.is_some() { "route" } else { "channel" },
                "keys": [],
            });
            let fail = |entry: &mut Value, reason: &str| {
                entry["status"] = json!("excluded");
                entry["reason"] = json!(reason);
            };
            let Some(channel) = channel else {
                fail(&mut entry, "channel_missing");
                candidates.push((priority, None, entry));
                continue;
            };
            entry["channel_name"] = json!(channel.name);
            entry["provider"] = json!(channel.provider);
            let state = channels
                .get(&channel.id)
                .filter(|state| state.generation == channel.generation);
            let limit = state.map_or(channel.max_concurrency, |state| {
                channel.max_concurrency.min(state.max_concurrency)
            });
            let active = state.map_or(0, |state| state.in_flight.load(Ordering::Relaxed));
            entry["in_flight"] = json!(active);
            entry["limit"] = json!(limit);
            entry["max_concurrency"] = json!(channel.max_concurrency);
            // Per-key readings, in the order `select` would consider them.
            let mut next_key: Option<(u64, usize, f64)> = None;
            let mut keys = Vec::new();
            for (index, account) in channel.accounts().enumerate() {
                let name = if index == 0 {
                    "主密钥".to_owned()
                } else {
                    channel.upstream_keys[index - 1].name.clone()
                };
                let key = state
                    .and_then(|state| state.keys.get(account.id))
                    .filter(|key| key.generation == account.generation);
                let health = key.and_then(|key| key.model(api, &target));
                let (status, remaining) = match key {
                    None => ("pending", 0),
                    Some(key) if key.quarantined_until.is_some_and(|t| t > instant) => {
                        ("quarantined", remaining_ms(key.quarantined_until, instant))
                    }
                    Some(key) if key.unreachable_until.is_some_and(|t| t > instant) => {
                        ("unreachable", remaining_ms(key.unreachable_until, instant))
                    }
                    Some(key) if key.throttled_until.is_some_and(|t| t > instant) => {
                        ("throttled", remaining_ms(key.throttled_until, instant))
                    }
                    Some(_) => match health {
                        Some(h) if h.open_until.is_some_and(|t| t > instant) => {
                            ("breaker_open", remaining_ms(h.open_until, instant))
                        }
                        Some(h) if h.probe_active() => ("probing", 0),
                        Some(h) if h.open_until.is_some() => ("half_open", 0),
                        _ => ("ready", 0),
                    },
                };
                let factor = health.map_or(1.0, ModelHealth::effective_factor);
                let selectable = matches!(status, "ready" | "half_open");
                if selectable {
                    let last = key.map_or(0, |key| key.last_selected);
                    if next_key.is_none_or(|(best, ..)| last < best) {
                        next_key = Some((last, index, factor));
                    }
                }
                keys.push(json!({
                    "id": account.id,
                    "name": name,
                    "status": status,
                    "remaining_ms": remaining,
                    "health_factor": factor,
                    "success_ewma": health.map_or(1.0, |h| h.success_ewma),
                    "latency_ms": health.map_or(0.0, |h| h.latency_ms),
                    "failures": health.map_or(0, |h| h.failures),
                }));
            }
            if let Some((_, index, _)) = next_key {
                keys[index]["next"] = json!(true);
            }
            entry["keys"] = Value::Array(keys);
            let reason = if !route.enabled {
                Some("route_disabled")
            } else if !channel.enabled {
                Some("channel_disabled")
            } else if base_weight == 0 {
                Some("weight_zero")
            } else if channel.max_concurrency == 0 {
                Some("concurrency_zero")
            } else if !endpoint_ok(channel, &target) {
                Some("endpoint_unavailable")
            } else {
                None
            };
            if let Some(reason) = reason {
                fail(&mut entry, reason);
                candidates.push((priority, None, entry));
                continue;
            }
            highest_configured = Some(highest_configured.map_or(priority, |top| top.max(priority)));
            let Some((_, _, health_factor)) = next_key else {
                fail(&mut entry, "no_available_key");
                candidates.push((priority, None, entry));
                continue;
            };
            if active >= limit {
                fail(&mut entry, "concurrency_full");
                candidates.push((priority, None, entry));
                continue;
            }
            let load_factor = 1.0 - 0.5 * (active as f64 / limit as f64);
            let effective = (f64::from(base_weight) * health_factor * load_factor * 100.0)
                .round()
                .max(1.0) as i64;
            let credit = state
                .and_then(|state| state.weights.get(&api))
                .and_then(|weights| weights.get(&route.id))
                .copied()
                .unwrap_or(0);
            entry["status"] = json!("ready");
            entry["health_factor"] = json!(health_factor);
            entry["load_factor"] = json!(load_factor);
            entry["effective_weight"] = json!(effective);
            candidates.push((priority, Some((effective, credit)), entry));
        }
        drop(scheduler);

        let serving = candidates
            .iter()
            .filter(|(_, ready, _)| ready.is_some())
            .map(|(priority, ..)| *priority)
            .max();
        let blocked = !settings.failover && serving.is_some() && serving != highest_configured;
        let active = serving.filter(|_| !blocked);
        let total: i64 = candidates
            .iter()
            .filter(|(priority, ready, _)| ready.is_some() && Some(*priority) == active)
            .map(|(_, ready, _)| ready.unwrap().0)
            .sum();
        // The next pick of one smooth weighted round-robin step, absent any affinity.
        let next_route = candidates
            .iter()
            .filter(|(priority, ready, _)| ready.is_some() && Some(*priority) == active)
            .max_by(|(_, a, x), (_, b, y)| {
                let (a, b) = (a.unwrap(), b.unwrap());
                (a.1 + a.0)
                    .cmp(&(b.1 + b.0))
                    .then_with(|| y["route_id"].as_str().cmp(&x["route_id"].as_str()))
            })
            .map(|(_, _, entry)| entry["route_id"].clone());
        let mut tiers: BTreeMap<std::cmp::Reverse<i32>, Vec<Value>> = BTreeMap::new();
        for (priority, ready, mut entry) in candidates {
            if let Some((effective, _)) = ready.filter(|_| Some(priority) == active) {
                entry["share"] = json!(effective as f64 / total.max(1) as f64);
                entry["next"] = json!(Some(&entry["route_id"]) == next_route.as_ref());
            } else if ready.is_some() {
                entry["status"] = json!("standby");
                entry["reason"] = json!(if blocked && Some(priority) == serving {
                    "failover_disabled"
                } else {
                    "lower_priority"
                });
            }
            tiers
                .entry(std::cmp::Reverse(priority))
                .or_default()
                .push(entry);
        }
        let tiers: Vec<Value> = tiers
            .into_iter()
            .map(|(std::cmp::Reverse(priority), mut candidates)| {
                candidates.sort_by(|a, b| {
                    let rank = |v: &Value| match v["status"].as_str() {
                        Some("ready") => 0,
                        Some("standby") => 1,
                        _ => 2,
                    };
                    rank(a).cmp(&rank(b)).then_with(|| {
                        b["effective_weight"]
                            .as_i64()
                            .cmp(&a["effective_weight"].as_i64())
                    })
                });
                json!({
                    "priority": priority,
                    "active": Some(priority) == active,
                    "candidates": candidates,
                })
            })
            .collect();
        json!({
            "model": model,
            "pattern": pattern,
            "api": api,
            "active_priority": active,
            "highest_priority": highest_configured,
            "failover_blocked": blocked,
            "tiers": tiers,
        })
    }

    pub(crate) fn feedback(
        &self,
        selection: &Selection<'_>,
        outcome: Outcome,
        elapsed: Duration,
        settings: &Settings,
    ) {
        self.feedback_permit(
            selection.channel,
            selection.channel.account_at(selection.account_index),
            &selection.permit,
            outcome,
            elapsed,
            settings,
        );
    }

    pub(crate) fn feedback_permit(
        &self,
        channel: &Channel,
        account: UpstreamAccount<'_>,
        permit: &Permit,
        outcome: Outcome,
        elapsed: Duration,
        settings: &Settings,
    ) {
        let instant = Instant::now();
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        let Some(state) = scheduler
            .channels
            .get_mut(&channel.id)
            .filter(|state| Arc::ptr_eq(&state.in_flight, &permit.in_flight))
            .and_then(|state| state.keys.get_mut(account.id))
            .filter(|key| account.channel_id == channel.id && key.generation == account.generation)
        else {
            return;
        };
        let Some(success) = state.success_or_failure(outcome, instant, settings) else {
            return;
        };
        let health = state
            .models
            .get_mut(&permit.api)
            .and_then(|models| models.get_mut(&permit.model))
            .expect("selected model has a health record");
        if health.epoch == permit.epoch {
            health.record(success, elapsed, instant, settings);
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn health_feedback(
        &self,
        channel: &Channel,
        account: UpstreamAccount<'_>,
        model: &str,
        api: Api,
        outcome: Outcome,
        elapsed: Duration,
        settings: &Settings,
    ) {
        let instant = Instant::now();
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        let Some(state) = scheduler
            .channels
            .get_mut(&channel.id)
            .filter(|state| state.generation == channel.generation)
            .and_then(|state| state.keys.get_mut(account.id))
            .filter(|key| account.channel_id == channel.id && key.generation == account.generation)
        else {
            return;
        };
        let Some(success) = state.success_or_failure(outcome, instant, settings) else {
            return;
        };
        let (health, _) = state.model_mut(api, model);
        if health.available(instant) {
            health.record(success, elapsed, instant, settings);
        }
    }

    pub(crate) fn reset_channel(&self, channel_id: &str) -> bool {
        let mut scheduler = self.scheduler.lock().expect("routing state poisoned");
        let Some(state) = scheduler.channels.get_mut(channel_id) else {
            return false;
        };
        for key in state.keys.values_mut() {
            key.throttled_until = None;
            key.unreachable_until = None;
            key.quarantined_until = None;
            for models in key.models.values_mut() {
                for health in models.values_mut() {
                    health.failures = 0;
                    health.open_until = None;
                    health.probe = None;
                    health.success_ewma = 1.0;
                    health.epoch = health.epoch.wrapping_add(1);
                }
            }
        }
        true
    }

    pub(crate) fn status(&self) -> Value {
        let instant = Instant::now();
        let scheduler = self.scheduler.lock().expect("routing state poisoned");
        let channels = scheduler
            .channels
            .iter()
            .map(|(id, state)| {
                let keys = state.keys.values();
                let cooldown = |until: fn(&KeyState) -> Option<Instant>| {
                    keys.clone()
                        .map(|key| remaining_ms(until(key), instant))
                        .min()
                        .unwrap_or(0)
                };
                let quarantine_ms = cooldown(|key| key.quarantined_until);
                let mut models = BTreeMap::new();
                for key in keys.clone() {
                    for (api, by_model) in &key.models {
                        for model in by_model.keys() {
                            models.entry((*api as u8, model.as_ref())).or_insert_with(|| {
                                let health = state.keys.iter().min_by_key(|(id, key)| {
                                    let health = key.model(*api, model);
                                    (
                                        !key.available(instant),
                                        health.is_some_and(|health| !health.available(instant)),
                                        health.and_then(|health| health.open_until),
                                        id.as_str(),
                                    )
                                }).and_then(|(_, key)| key.model(*api, model));
                                model_status(*api, model, health, instant)
                            });
                        }
                    }
                }
                let mut status = json!({
                    "generation": state.generation,
                    "enabled": state.enabled,
                    "in_flight": state.in_flight.load(Ordering::Relaxed),
                    "max_concurrency": state.max_concurrency,
                    "quarantined": quarantine_ms > 0,
                    "quarantine_ms": quarantine_ms,
                    "throttle_ms": cooldown(|key| key.throttled_until),
                    "unreachable_ms": cooldown(|key| key.unreachable_until),
                    "models": models.into_values().collect::<Vec<_>>(),
                });
                if state.keys.len() > 1 {
                    let upstream_keys = state
                        .keys
                        .iter()
                        .map(|(id, key)| {
                            let quarantine_ms = remaining_ms(key.quarantined_until, instant);
                            let models = key
                                .models
                                .iter()
                                .flat_map(|(api, models)| {
                                    models.iter().map(move |(model, health)| {
                                        model_status(*api, model, Some(health), instant)
                                    })
                                })
                                .collect::<Vec<_>>();
                            (id.clone(), json!({
                                "available": key.available(instant),
                                "quarantined": quarantine_ms > 0,
                                "quarantine_ms": quarantine_ms,
                                "throttle_ms": remaining_ms(key.throttled_until, instant),
                                "unreachable_ms": remaining_ms(key.unreachable_until, instant),
                                "models": models,
                            }))
                        })
                        .collect::<serde_json::Map<_, _>>();
                    status["upstream_keys"] = Value::Object(upstream_keys);
                    status["available"] =
                        json!(state.enabled && keys.clone().any(|key| key.available(instant)));
                }
                (id.clone(), status)
            })
            .collect::<serde_json::Map<_, _>>();
        drop(scheduler);
        json!({ "channels": channels, "prefixes": self.prefixes.len() })
    }

    pub(crate) fn prefix(
        &self,
        crypto: &Crypto,
        scope: &str,
        api: Api,
        request: &Value,
    ) -> Vec<String> {
        let mut chain = PrefixChain {
            crypto,
            seed: String::new(),
            input: Vec::new(),
            hashes: Vec::new(),
        };
        chain.append(&("routing-prefix-v2", scope, api, request.get("model")));
        for field in [
            "instructions",
            "tool_choice",
            "parallel_tool_calls",
            "response_format",
            "text",
            "reasoning",
            "reasoning_effort",
            "verbosity",
            "truncation",
            "prompt_cache_key",
            "user_id",
            "user",
            "thinking",
        ] {
            if let Some(value) = request.get(field) {
                chain.append(&(field, value));
            }
        }
        chain.seed = chain.hash();
        chain.input.clear();
        if let Some(tools) = request.get("tools").and_then(Value::as_array) {
            for tool in tools {
                chain.push("tool", tool);
            }
        }
        let field = match api {
            Api::Chat => "messages",
            Api::Responses => "input",
        };
        match request.get(field) {
            Some(Value::Array(items)) => {
                for item in items {
                    if let (Some(object), Some(parts)) = (
                        item.as_object(),
                        item.get("content").and_then(Value::as_array),
                    ) {
                        let envelope = object
                            .iter()
                            .filter(|(key, _)| *key != "content")
                            .collect::<BTreeMap<_, _>>();
                        chain.append(&("item-start", envelope));
                        for part in parts {
                            chain.push("content", part);
                        }
                        chain.push("item-end", &Value::Null);
                    } else {
                        chain.push("item", item);
                    }
                }
            }
            Some(input) => chain.push("input", input),
            None => {}
        }
        chain.hashes
    }

    pub(crate) fn prefix_depth(&self, prefix: &[String], account: UpstreamAccount<'_>) -> usize {
        self.prefix_depth_at(prefix, account, now())
    }

    fn prefix_depths<'a>(
        &self,
        snapshot: &'a Snapshot,
        eligible: &[&ModelRoute],
        prefix: &[String],
    ) -> HashMap<&'a str, usize> {
        let mut depths = HashMap::new();
        if !snapshot.settings.prefix || prefix.is_empty() {
            return depths;
        }
        let time = now();
        for route in eligible {
            let Some(channel) = snapshot
                .channels
                .iter()
                .find(|channel| channel.id == route.channel_id)
            else {
                continue;
            };
            for account in channel.accounts() {
                depths
                    .entry(account.id)
                    .or_insert_with(|| self.prefix_depth_at(prefix, account, time));
            }
        }
        depths
    }

    fn prefix_depth_at(&self, prefix: &[String], account: UpstreamAccount<'_>, instant: i64) -> usize {
        prefix
            .iter()
            .enumerate()
            .rev()
            .filter(|(index, _)| prefix_checkpoint(*index, prefix.len()))
            .find_map(|(index, digest)| {
                let buckets = self.prefixes.get(digest)?;
                let expires_at = buckets.get(account.id)?.get(account.generation)?;
                (*expires_at > instant).then_some(index + 1)
            })
            .unwrap_or(0)
    }

    pub(crate) async fn preferred(&self, store: &Store, key: &str) -> Option<(String, i64)> {
        if let Some(entry) = self.sessions.get(key) {
            if entry.valid_until > Instant::now() && entry.expires_at > now() {
                return Some((entry.token.clone(), entry.version));
            }
        }
        // Affinity is an optimization: a slow store must not delay routing the request.
        let record = match tokio::time::timeout(
            Duration::from_secs(1),
            store.affinity("session", key),
        )
        .await
        {
            Ok(Ok(record)) => record?,
            Ok(Err(error)) => {
                tracing::warn!(%error, "looking up session affinity failed");
                return None;
            }
            Err(_) => {
                tracing::warn!("looking up session affinity timed out");
                return None;
            }
        };
        let id = affinity_account_id(&record)?;
        let generation = record["generation"].as_str()?;
        let version = record["version"].as_i64()?;
        let expiry = record["expires_at"].as_i64()?;
        let token = format!("{id}\0{generation}");
        self.cache_session(key, token.clone(), version, expiry);
        Some((token, version))
    }

    fn cache_session(&self, key: &str, token: String, version: i64, expires_at: i64) {
        if self.sessions.len() >= SESSION_CACHE_LIMIT {
            let now = Instant::now();
            self.sessions.retain(|_, entry| entry.valid_until > now);
            if self.sessions.len() >= SESSION_CACHE_LIMIT {
                return;
            }
        }
        self.sessions.insert(
            key.to_owned(),
            CachedSession {
                token,
                version,
                expires_at,
                valid_until: Instant::now() + Duration::from_secs(2),
            },
        );
    }

    pub(crate) fn session_needs_refresh(&self, key: &str, settings: &Settings) -> bool {
        self.sessions.get(key).is_some_and(|entry| {
            entry.expires_at.saturating_sub(now()) <= (settings.session_ttl_secs / 2) as i64
        })
    }

    pub(crate) async fn bind(
        &self,
        store: &Store,
        key: &str,
        expected: i64,
        account: UpstreamAccount<'_>,
        settings: &Settings,
    ) -> Result<bool> {
        if !settings.affinity || settings.session_ttl_secs == 0 {
            return Ok(false);
        }
        let version = expected
            .checked_add(1)
            .context("session version overflow")?;
        let expires_at = expiration(now(), settings.session_ttl_secs);
        let mut data = account.binding();
        data["version"] = json!(version);
        let updated = store.cas_session(key, expected, &data, expires_at).await?;
        if updated {
            self.cache_session(
                key,
                format!("{}\0{}", account.id, account.generation),
                version,
                expires_at,
            );
        } else {
            self.sessions.remove(key);
        }
        Ok(updated)
    }

    pub(crate) fn remember_prefix(
        &self,
        prefix: &[String],
        account: UpstreamAccount<'_>,
        settings: &Settings,
    ) -> Vec<(String, Value, i64)> {
        if !settings.prefix || settings.prefix_ttl_secs == 0 || prefix.is_empty() {
            return Vec::new();
        }
        let instant = now();
        self.expire_prefixes(instant);
        let expires_at = expiration(instant, settings.prefix_ttl_secs);
        let renew_after = expiration(instant, settings.prefix_ttl_secs / 2);
        prefix
            .iter()
            .enumerate()
            .filter(|(index, _)| prefix_checkpoint(*index, prefix.len()))
            .filter_map(|(index, digest)| {
                if !self.insert_prefix(
                    digest,
                    account.id,
                    account.generation,
                    expires_at,
                    renew_after,
                ) {
                    return None;
                }
                let key = format!(
                    "{digest}:{}:{}:{}",
                    account.id.len(),
                    account.id,
                    account.generation
                );
                let mut value = account.binding();
                value["depth"] = json!(index + 1);
                value["expires_at"] = json!(expires_at);
                Some((key, value, expires_at))
            })
            .collect()
    }

    fn insert_prefix(
        &self,
        digest: &str,
        id: &str,
        generation: &str,
        expires_at: i64,
        renew_after: i64,
    ) -> bool {
        fn insert(
            by_channel: &mut HashMap<String, HashMap<String, i64>>,
            id: &str,
            generation: &str,
            expires_at: i64,
            renew_after: i64,
        ) -> bool {
            if let Some(entry) = by_channel
                .get_mut(id)
                .and_then(|by_generation| by_generation.get_mut(generation))
            {
                if *entry > renew_after || *entry >= expires_at {
                    return false;
                }
                *entry = expires_at;
            } else {
                by_channel
                    .entry(id.to_owned())
                    .or_default()
                    .insert(generation.to_owned(), expires_at);
            }
            true
        }
        if let Some(mut by_channel) = self.prefixes.get_mut(digest) {
            insert(&mut by_channel, id, generation, expires_at, renew_after)
        } else {
            if self.prefixes.len() >= PREFIX_CACHE_LIMIT {
                // Bound memory: reclaim expired entries (at most once per cleanup interval),
                // otherwise skip new digests until space frees up.
                self.expire_prefixes(now());
                if self.prefixes.len() >= PREFIX_CACHE_LIMIT {
                    return false;
                }
            }
            let mut by_channel = self.prefixes.entry(digest.to_owned()).or_default();
            insert(&mut by_channel, id, generation, expires_at, renew_after)
        }
    }

    fn expire_prefixes(&self, instant: i64) {
        let next = self.next_prefix_cleanup.load(Ordering::Relaxed);
        if instant < next
            || self
                .next_prefix_cleanup
                .compare_exchange(
                    next,
                    instant.saturating_add(PREFIX_CLEANUP_SECONDS),
                    Ordering::Relaxed,
                    Ordering::Relaxed,
                )
                .is_err()
        {
            return;
        }
        self.prefixes.retain(|_, channels| {
            channels.retain(|_, generations| {
                generations.retain(|_, expires_at| *expires_at > instant);
                !generations.is_empty()
            });
            !channels.is_empty()
        });
    }
}

fn model_status(api: Api, model: &str, health: Option<&ModelHealth>, instant: Instant) -> Value {
    let open_until = health.and_then(|health| health.open_until);
    let circuit = match open_until {
        None => "closed",
        Some(until) if until > instant => "open",
        Some(_) => "half_open",
    };
    json!({
        "model": model,
        "api": api,
        "circuit": circuit,
        "failures": health.map_or(0, |health| health.failures),
        "probe_active": health.is_some_and(ModelHealth::probe_active),
        "cooldown_ms": remaining_ms(open_until, instant),
        "success_ewma": health.map_or(1.0, |health| health.success_ewma),
        "latency_ms": health.map_or(0.0, |health| health.latency_ms),
    })
}

struct PrefixChain<'a> {
    crypto: &'a Crypto,
    seed: String,
    input: Vec<u8>,
    hashes: Vec<String>,
}

impl PrefixChain<'_> {
    fn append(&mut self, value: &impl Serialize) {
        if self.input.is_empty() {
            let previous = self.hashes.last().unwrap_or(&self.seed);
            self.input.extend_from_slice(previous.as_bytes());
        }
        self.input.push(b'\n');
        serde_json::to_writer(&mut self.input, value).expect("JSON value serializes to memory");
    }

    fn hash(&self) -> String {
        self.crypto
            .digest(std::str::from_utf8(&self.input).expect("JSON is UTF-8"))
    }

    fn push(&mut self, tag: &str, value: &Value) {
        self.append(&(tag, value));
        self.hashes.push(self.hash());
        self.input.clear();
    }
}

fn affinity_account_id(record: &Value) -> Option<&str> {
    record["upstream_key_id"]
        .as_str()
        .or_else(|| record["channel_id"].as_str())
}

pub(crate) fn preferred_channel(token: &str) -> Option<&str> {
    let id = token.split_once('\0').map_or(token, |(id, _)| id);
    (!id.is_empty()).then_some(id)
}

pub(crate) fn upstream_model<'a>(route: &'a ModelRoute, model: &str) -> Cow<'a, str> {
    if let (Some(public_prefix), Some(upstream_prefix)) = (
        terminal_pattern(&route.model),
        terminal_pattern(&route.upstream_model),
    ) {
        if let Some(suffix) = model.strip_prefix(public_prefix) {
            return Cow::Owned(format!("{upstream_prefix}{suffix}"));
        }
    }
    Cow::Borrowed(&route.upstream_model)
}

fn terminal_pattern(model: &str) -> Option<&str> {
    model
        .strip_suffix('*')
        .filter(|prefix| !prefix.contains('*'))
}

fn prefix_checkpoint(index: usize, len: usize) -> bool {
    index < 8 || (index + 1).is_power_of_two() || len - index <= PREFIX_LOOKUP_LIMIT
}

fn expiration(instant: i64, seconds: u64) -> i64 {
    instant.saturating_add(i64::try_from(seconds).unwrap_or(i64::MAX))
}

fn deadline(instant: Instant, delay: Duration) -> Instant {
    instant
        .checked_add(delay)
        .unwrap_or_else(|| instant + Duration::from_secs(u64::from(u32::MAX)))
}

fn remaining_ms(until: Option<Instant>, instant: Instant) -> u64 {
    until.map_or(0, |until| {
        until
            .saturating_duration_since(instant)
            .as_millis()
            .min(u128::from(u64::MAX)) as u64
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn channel(id: &str) -> Channel {
        Channel {
            id: id.to_owned(),
            generation: "v1".to_owned(),
            ..Channel::default()
        }
    }

    fn route(id: &str, model: &str, upstream: &str, channel_id: &str) -> ModelRoute {
        ModelRoute {
            id: id.to_owned(),
            model: model.to_owned(),
            upstream_model: upstream.to_owned(),
            channel_id: channel_id.to_owned(),
            ..ModelRoute::default()
        }
    }

    fn fixture() -> Snapshot {
        Snapshot {
            channels: vec![channel("b"), channel("a")],
            routes: vec![
                route("b", "chat", "vendor-chat", "b"),
                route("a", "chat", "vendor-chat", "a"),
            ],
            ..Snapshot::default()
        }
    }

    fn pick<'a>(
        runtime: &Routing,
        snapshot: &'a Snapshot,
        model: &str,
        api: Api,
        preferred: Option<&str>,
        hard: Option<&str>,
    ) -> Option<Selection<'a>> {
        runtime.select(
            snapshot,
            model,
            api,
            &runtime.matching_routes(snapshot, model, api),
            preferred,
            hard,
            &[],
            &HashSet::new(),
        )
    }

    #[test]
    fn smooth_weighted_round_robin_uses_stable_id_for_ties() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.routes[1].weight = Some(3);
        let choices = (0..8)
            .map(|_| {
                pick(&runtime, &snapshot, "chat", Api::Chat, None, None)
                    .unwrap()
                    .channel
                    .id
                    .as_str()
            })
            .collect::<Vec<_>>();
        assert_eq!(choices, ["a", "a", "b", "a", "a", "a", "b", "a"]);
    }

    fn plan_of(runtime: &Routing, snapshot: &Snapshot) -> Value {
        runtime.plan(snapshot, "chat", Api::Chat, |_, _| true)
    }

    fn candidate<'a>(plan: &'a Value, route: &str) -> &'a Value {
        plan["tiers"]
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|tier| tier["candidates"].as_array().unwrap())
            .find(|c| c["route_id"] == route)
            .unwrap()
    }

    #[test]
    fn plan_predicts_select_without_changing_it() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.routes[1].weight = Some(3);
        let plan = plan_of(&runtime, &snapshot);
        assert_eq!(candidate(&plan, "a")["share"], 0.75);
        assert_eq!(candidate(&plan, "b")["share"], 0.25);
        for _ in 0..8 {
            let plan = plan_of(&runtime, &snapshot);
            let predicted = ["a", "b"]
                .into_iter()
                .find(|id| candidate(&plan, id)["next"] == true)
                .unwrap();
            let chosen = pick(&runtime, &snapshot, "chat", Api::Chat, None, None).unwrap();
            assert_eq!(chosen.channel.id, predicted);
            assert_eq!(chosen.reason, "weighted_round_robin");
            assert_eq!(chosen.tier_size, 2);
        }
    }

    #[test]
    fn plan_explains_exclusions_and_standby_tiers() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.channels[1].max_concurrency = 1;
        snapshot.routes[1].priority = Some(1);
        let plan = plan_of(&runtime, &snapshot);
        assert_eq!(plan["active_priority"], 1);
        assert_eq!(candidate(&plan, "a")["status"], "ready");
        assert_eq!(candidate(&plan, "b")["status"], "standby");
        assert_eq!(candidate(&plan, "b")["reason"], "lower_priority");

        let held = pick(&runtime, &snapshot, "chat", Api::Chat, None, None).unwrap();
        assert_eq!(held.reason, "only_candidate");
        let plan = plan_of(&runtime, &snapshot);
        assert_eq!(candidate(&plan, "a")["reason"], "concurrency_full");
        assert_eq!(plan["active_priority"], 0);
        let degraded = pick(&runtime, &snapshot, "chat", Api::Chat, None, None).unwrap();
        assert!(degraded.degraded);
        drop(degraded);

        let strict = Snapshot {
            channels: snapshot.channels.clone(),
            routes: snapshot.routes.clone(),
            settings: Settings {
                failover: false,
                ..Settings::default()
            },
            ..Snapshot::default()
        };
        let plan = plan_of(&runtime, &strict);
        assert_eq!(plan["failover_blocked"], true);
        assert_eq!(plan["active_priority"], Value::Null);
        assert_eq!(candidate(&plan, "b")["reason"], "failover_disabled");
        drop(held);

        snapshot.channels[0].enabled = false;
        snapshot.routes[1].enabled = false;
        let plan = plan_of(&runtime, &snapshot);
        assert_eq!(candidate(&plan, "b")["reason"], "channel_disabled");
        assert_eq!(candidate(&plan, "a")["reason"], "route_disabled");
    }

    #[test]
    fn priority_and_overflow_respect_availability_and_failover() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.channels[1].max_concurrency = 1;
        snapshot.routes[1].priority = Some(1);
        let preferred = Some("a\0v1");
        let first = pick(&runtime, &snapshot, "chat", Api::Chat, preferred, None).unwrap();
        assert!(first.affinity);
        let overflow = pick(&runtime, &snapshot, "chat", Api::Chat, preferred, None).unwrap();
        assert_eq!(overflow.channel.id, "b");
        assert!(overflow.preserve_affinity);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("a")).is_none());
        drop(first);
        assert_eq!(
            pick(&runtime, &snapshot, "chat", Api::Chat, None, None)
                .unwrap()
                .channel
                .id,
            "a"
        );
        drop(overflow);

        snapshot.settings.failover = false;
        let first = pick(&runtime, &snapshot, "chat", Api::Chat, None, None).unwrap();
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, None).is_none());
        drop(first);
    }

    #[test]
    fn model_breaker_allows_one_cancellable_half_open_probe() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.settings.breaker_failures = 1;
        snapshot
            .routes
            .push(route("b-other", "other", "vendor-other", "b"));
        let held = pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).unwrap();
        let failing = pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).unwrap();
        runtime.feedback(
            &failing,
            Outcome::Failure,
            Duration::ZERO,
            &snapshot.settings,
        );
        drop(failing);
        runtime.feedback(&held, Outcome::Success, Duration::ZERO, &snapshot.settings);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).is_none());
        assert!(pick(&runtime, &snapshot, "other", Api::Chat, None, Some("b")).is_some());
        assert!(pick(&runtime, &snapshot, "chat", Api::Responses, None, Some("b")).is_some());

        {
            let mut scheduler = runtime.scheduler.lock().unwrap();
            let (health, _) = scheduler
                .channels
                .get_mut("b")
                .unwrap()
                .keys
                .get_mut("b")
                .unwrap()
                .model_mut(Api::Chat, "vendor-chat");
            health.open_until = Some(Instant::now());
        }
        let probe = pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).unwrap();
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).is_none());
        drop(probe);
        let probe = pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).unwrap();
        runtime.feedback(&probe, Outcome::Success, Duration::ZERO, &snapshot.settings);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).is_some());
    }

    #[test]
    fn account_throttle_and_credential_quarantine_are_generation_scoped() {
        let runtime = Routing::new();
        let snapshot = fixture();
        let selected = pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).unwrap();
        runtime.feedback(
            &selected,
            Outcome::Throttle(Duration::from_secs(30)),
            Duration::ZERO,
            &snapshot.settings,
        );
        assert!(pick(&runtime, &snapshot, "chat", Api::Responses, None, Some("b")).is_none());
        runtime.feedback(
            &selected,
            Outcome::Credential,
            Duration::ZERO,
            &snapshot.settings,
        );

        let mut next = fixture();
        next.version = 1;
        next.channels[0].enabled = false;
        runtime.observe(&next);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("b")).is_none());
        next.version = 2;
        next.channels[0].enabled = true;
        assert!(pick(&runtime, &next, "chat", Api::Chat, None, Some("b")).is_none());

        next.version = 3;
        next.channels[0].generation = "v2".to_owned();
        runtime.observe(&next);
        runtime.feedback(
            &selected,
            Outcome::Credential,
            Duration::ZERO,
            &snapshot.settings,
        );
        let rotated = pick(&runtime, &next, "chat", Api::Chat, Some("b\0v1"), Some("b")).unwrap();
        assert_eq!(rotated.channel.generation, "v2");
        let fresh = pick(&runtime, &next, "chat", Api::Chat, Some("b\0v1"), None).unwrap();
        assert!(!fresh.affinity);

        runtime.feedback(
            &fresh,
            Outcome::Credential,
            Duration::ZERO,
            &next.settings,
        );
        assert!(pick(&runtime, &next, "chat", Api::Chat, None, Some(fresh.channel.id.as_str())).is_none());
        assert!(runtime.reset_channel(&fresh.channel.id));
        assert!(pick(&runtime, &next, "chat", Api::Chat, None, Some(fresh.channel.id.as_str())).is_some());
    }

    #[test]
    fn keys_rotate_without_multiplying_route_weight_or_concurrency() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.settings.prefix_ttl_secs = 300;
        snapshot.settings.breaker_failures = 1;
        snapshot.channels[1].max_concurrency = 1;
        snapshot.channels[1].upstream_keys.push(crate::types::UpstreamKey {
            id: "a-extra".into(),
            generation: "v2".into(),
            name: "Extra".into(),
            key: "secret-extra".into(),
        });
        let sequence = (0..8)
            .map(|_| {
                let selected = pick(&runtime, &snapshot, "chat", Api::Chat, None, None).unwrap();
                (selected.channel_index, selected.account_index)
            })
            .collect::<Vec<_>>();
        assert_eq!(
            sequence,
            [(1, 0), (0, 0), (1, 1), (0, 0), (1, 0), (0, 0), (1, 1), (0, 0)]
        );

        let preferred = Some("a-extra\0v2");
        let held = pick(&runtime, &snapshot, "chat", Api::Chat, preferred, None).unwrap();
        assert_eq!(held.account_index, 1);
        assert!(held.affinity);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("a")).is_none());
        let overflow = pick(&runtime, &snapshot, "chat", Api::Chat, preferred, None).unwrap();
        assert_eq!(overflow.channel.id, "b");
        assert!(overflow.preserve_affinity);
        drop(held);
        drop(overflow);

        let prefix = ["digest".to_owned()];
        let account = snapshot.channels[1].account_at(1);
        let rows = runtime.remember_prefix(&prefix, account, &snapshot.settings);
        assert_eq!(rows[0].1["channel_id"], "a");
        assert_eq!(rows[0].1["upstream_key_id"], "a-extra");
        assert_eq!(runtime.prefix_depth(&prefix, snapshot.channels[1].account_at(0)), 0);
        let selected = runtime
            .select(
                &snapshot,
                "chat",
                Api::Chat,
                &runtime.matching_routes(&snapshot, "chat", Api::Chat),
                None,
                None,
                &prefix,
                &HashSet::new(),
            )
            .unwrap();
        assert_eq!(selected.account_index, 1);
        assert_eq!(selected.prefix_depth, 1);
        runtime.feedback(&selected, Outcome::Failure, Duration::ZERO, &snapshot.settings);
        assert_eq!(runtime.status()["channels"]["a"]["models"][0]["circuit"], "closed");
        runtime.feedback(
            &selected,
            Outcome::Throttle(Duration::from_secs(30)),
            Duration::ZERO,
            &snapshot.settings,
        );
        drop(selected);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("a-extra")).is_none());
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("a")).is_some());
        let status = runtime.status();
        assert_eq!(status["channels"]["a"]["throttle_ms"], 0);
        assert_eq!(status["channels"]["a"]["upstream_keys"]["a-extra"]["available"], false);
        assert!(!status.to_string().contains("secret-extra"));

        snapshot.version += 1;
        snapshot.channels[1].upstream_keys[0].generation = "v3".into();
        assert_eq!(runtime.prefix_depth(&prefix, snapshot.channels[1].account_at(1)), 0);
        let stale_preference = pick(&runtime, &snapshot, "chat", Api::Chat, preferred, None).unwrap();
        assert!(!stale_preference.affinity);
        drop(stale_preference);
        assert!(pick(&runtime, &snapshot, "chat", Api::Chat, None, Some("a-extra")).is_some());
    }

    #[test]
    fn alias_patterns_only_match_a_terminal_wildcard() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.routes.extend([
            route("invalid", "pub*-invalid*", "literal", "a"),
            route("broader-first", "pub*", "broader-*", "a"),
            route("exact", "public-one", "exact-vendor", "a"),
            route("wild-a", "public-*", "vendor-*", "a"),
            route("wild-b", "public-*", "vendor-*", "b"),
        ]);
        let ids = |model| {
            runtime
                .matching_routes(&snapshot, model, Api::Chat)
                .into_iter()
                .map(|route| route.id.as_str())
                .collect::<Vec<_>>()
        };
        assert_eq!(ids("public-one"), ["exact"]);
        assert_eq!(ids("public-two"), ["wild-a", "wild-b"]);
        assert_eq!(
            upstream_model(&snapshot.routes[5], "public-two"),
            "vendor-two"
        );
        assert_eq!(ids("pub*-invalid-tail"), ["broader-first"]);
    }

    #[test]
    fn prefix_hmac_tracks_forks_scope_and_channel_generation() {
        let runtime = Routing::new();
        let mut snapshot = fixture();
        snapshot.settings.prefix_ttl_secs = 300;
        let crypto = Crypto::new("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA").unwrap();
        let request = json!({"model": "chat", "messages": [{"role": "system", "content": "rules"},
            {"role": "user", "content": [{"type": "text", "text": "shared"}, {"type": "text", "text": "tail"}]}]});
        let prefix = runtime.prefix(&crypto, "tenant", Api::Chat, &request);
        assert_eq!(prefix.len(), 4);
        let mut fork = request.clone();
        fork["messages"][1]["content"][1]["text"] = json!("branch");
        let fork = runtime.prefix(&crypto, "tenant", Api::Chat, &fork);
        assert_eq!(&prefix[..2], &fork[..2]);
        assert_ne!(&prefix[2..], &fork[2..]);

        let mut streamed = request.clone();
        streamed["stream"] = json!(true);
        streamed["metadata"] = json!({"session": "ignored"});
        assert_eq!(
            runtime.prefix(&crypto, "tenant", Api::Chat, &streamed),
            prefix
        );
        assert_ne!(
            runtime.prefix(&crypto, "different-tenant", Api::Chat, &request)[0],
            prefix[0]
        );

        let records = runtime.remember_prefix(&prefix, snapshot.channels[0].account_at(0), &snapshot.settings);
        assert_eq!(records.len(), 4);
        assert_eq!(records[3].1["depth"], 4);
        assert!(runtime
            .remember_prefix(&prefix, snapshot.channels[0].account_at(0), &snapshot.settings)
            .is_empty());
        runtime.remember_prefix(&prefix[..1], snapshot.channels[1].account_at(0), &snapshot.settings);
        let selected = runtime
            .select(
                &snapshot,
                "chat",
                Api::Chat,
                &runtime.matching_routes(&snapshot, "chat", Api::Chat),
                None,
                None,
                &fork,
                &HashSet::new(),
            )
            .unwrap();
        assert_eq!(selected.channel.id, "b");
        assert_eq!(selected.prefix_depth, 2);
        let mut rotated = snapshot.channels[0].clone();
        rotated.generation = "v2".to_owned();
        assert_eq!(runtime.prefix_depth(&fork, rotated.account_at(0)), 0);
    }
}
