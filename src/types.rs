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
    pub created_at: i64,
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
    pub breaker_failures: u32,
    pub breaker_cooldown_secs: u64,
    pub probe_interval_secs: u64,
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
            breaker_failures: 3,
            breaker_cooldown_secs: 30,
            probe_interval_secs: 300,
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
