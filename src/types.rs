use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Api {
    Chat,
    Responses,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Hash)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Provider {
    Openai,
    Deepseek,
    OpencodeGo,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Channel {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    pub base_url: String,
    pub key: String,
    pub enabled: bool,
    pub priority: i32,
    pub weight: u32,
    pub max_concurrency: usize,
    pub timeout_ms: u64,
    pub connect_timeout_ms: u64,
    pub generation: String,
    pub catalog: Vec<Value>,
}

impl Default for Channel {
    fn default() -> Self {
        Self {
            id: String::new(),
            name: String::new(),
            provider: Provider::Openai,
            base_url: String::new(),
            key: String::new(),
            enabled: true,
            priority: 0,
            weight: 1,
            max_concurrency: 32,
            timeout_ms: 180_000,
            connect_timeout_ms: 5_000,
            generation: String::new(),
            catalog: Vec::new(),
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct ModelRoute {
    pub id: String,
    pub model: String,
    pub upstream_model: String,
    pub channel_id: String,
    pub apis: Vec<Api>,
    pub enabled: bool,
    pub priority: Option<i32>,
    pub weight: Option<u32>,
}

impl Default for ModelRoute {
    fn default() -> Self {
        Self {
            id: String::new(),
            model: String::new(),
            upstream_model: String::new(),
            channel_id: String::new(),
            apis: vec![Api::Chat, Api::Responses],
            enabled: true,
            priority: None,
            weight: None,
        }
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct AccessKey {
    pub id: String,
    pub digest: String,
    pub name: String,
    pub enabled: bool,
    pub models: Vec<String>,
    #[serde(default)]
    pub channel_ids: Vec<String>,
    pub created_at: i64,
}

impl AccessKey {
    pub(crate) fn allows_channel(&self, id: &str) -> bool {
        self.channel_ids.is_empty() || self.channel_ids.iter().any(|channel_id| channel_id == id)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(default)]
pub(crate) struct ModelPrice {
    pub input_per_1m: f64,
    pub output_per_1m: f64,
    pub cached_per_1m: f64,
    pub cache_write_per_1m: f64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Settings {
    pub affinity: bool,
    pub prefix: bool,
    pub session_ttl_secs: u64,
    pub prefix_ttl_secs: u64,
    pub max_attempts: usize,
    pub failover: bool,
    pub failover_on_5xx: bool,
    pub breaker_failures: u32,
    pub breaker_cooldown_secs: u64,
    pub quarantine_cooldown_secs: u64,
    pub probe_interval_secs: u64,
    pub model_prices: BTreeMap<String, ModelPrice>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            affinity: true,
            prefix: true,
            session_ttl_secs: 0,
            prefix_ttl_secs: 0,
            max_attempts: 2,
            failover: true,
            failover_on_5xx: false,
            breaker_failures: 3,
            breaker_cooldown_secs: 30,
            quarantine_cooldown_secs: 300,
            probe_interval_secs: 300,
            model_prices: BTreeMap::new(),
        }
    }
}

#[derive(Default)]
pub(crate) struct Snapshot {
    pub version: i64,
    pub channels: Vec<Channel>,
    pub routes: Vec<ModelRoute>,
    pub keys: Vec<AccessKey>,
    pub settings: Settings,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct RouteEvent {
    pub seq: i64,
    pub request_id: String,
    pub at: i64,
    pub stage: String,
    pub channel_id: Option<String>,
    pub detail: Value,
}
