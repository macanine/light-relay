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
pub(crate) struct UpstreamKey {
    pub id: String,
    pub generation: String,
    #[serde(default)]
    pub name: String,
    pub key: String,
}

#[derive(Clone, Copy)]
pub(crate) struct UpstreamAccount<'a> {
    pub channel_id: &'a str,
    pub id: &'a str,
    pub generation: &'a str,
    pub key: &'a str,
}

impl UpstreamAccount<'_> {
    pub(crate) fn binding(self) -> Value {
        let mut binding = serde_json::json!({
            "channel_id": self.channel_id,
            "generation": self.generation,
        });
        if self.id != self.channel_id {
            binding["upstream_key_id"] = serde_json::json!(self.id);
        }
        binding
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(default)]
pub(crate) struct Channel {
    pub id: String,
    pub name: String,
    pub provider: Provider,
    pub base_url: String,
    pub key: String,
    pub upstream_keys: Vec<UpstreamKey>,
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
            upstream_keys: Vec::new(),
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

impl Channel {
    pub(crate) fn accounts(&self) -> impl Iterator<Item = UpstreamAccount<'_>> {
        std::iter::once(self.account_at(0)).chain(self.upstream_keys.iter().map(|key| {
            UpstreamAccount {
                channel_id: &self.id,
                id: &key.id,
                generation: &key.generation,
                key: &key.key,
            }
        }))
    }

    pub(crate) fn account_at(&self, index: usize) -> UpstreamAccount<'_> {
        if index == 0 {
            return UpstreamAccount {
                channel_id: &self.id,
                id: &self.id,
                generation: &self.generation,
                key: &self.key,
            };
        }
        let key = &self.upstream_keys[index - 1];
        UpstreamAccount {
            channel_id: &self.id,
            id: &key.id,
            generation: &key.generation,
            key: &key.key,
        }
    }

    pub(crate) fn account(&self, id: &str) -> Option<UpstreamAccount<'_>> {
        self.accounts().find(|account| account.id == id)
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
    /// Unix seconds after which the key is rejected.
    #[serde(default)]
    pub expires_at: Option<i64>,
    /// Spending cap in USD per calendar month (UTC), measured from recorded request costs.
    #[serde(default)]
    pub monthly_budget_usd: Option<f64>,
    /// Requests per minute, enforced per gateway replica.
    #[serde(default)]
    pub rpm_limit: Option<u32>,
    /// Allowed client IPs or CIDR ranges; empty allows every address.
    #[serde(default)]
    pub ip_allowlist: Vec<String>,
}

impl AccessKey {
    pub(crate) fn allows_ip(&self, ip: Option<std::net::IpAddr>) -> bool {
        self.ip_allowlist.is_empty()
            || ip.is_some_and(|ip| self.ip_allowlist.iter().any(|rule| ip_matches(rule, ip)))
    }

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

impl ModelPrice {
    /// USD cost of normalized usage token counts (fields named as in `provider::usage`).
    pub(crate) fn cost(&self, usage: &Value) -> f64 {
        let field = |name: &str| usage[name].as_f64().unwrap_or(0.0);
        let (cached, cache_write) = (field("cached_tokens"), field("cache_write_tokens"));
        // Normalized `input_tokens` already includes cache reads and writes (OpenCode Go reports
        // uncached + write + read), so both are removed before applying the plain input price.
        let uncached = (field("input_tokens") - cached - cache_write).max(0.0);
        (uncached * self.input_per_1m
            + cached * self.cached_per_1m
            + cache_write * self.cache_write_per_1m
            + field("output_tokens") * self.output_per_1m)
            / 1_000_000.0
    }
}

/// Whether `ip` matches an address or CIDR rule such as `10.0.0.0/8` or `2001:db8::/32`.
pub(crate) fn ip_matches(rule: &str, ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    let (address, bits) = rule.trim().split_once('/').map_or((rule.trim(), None), |(a, b)| (a, Some(b)));
    let Ok(network) = address.parse::<IpAddr>() else {
        return false;
    };
    // Compare IPv4-mapped IPv6 clients against IPv4 rules.
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(ip, IpAddr::V4),
        v4 => v4,
    };
    let (network, ip, width) = match (network, ip) {
        (IpAddr::V4(n), IpAddr::V4(i)) => (u128::from(u32::from(n)), u128::from(u32::from(i)), 32),
        (IpAddr::V6(n), IpAddr::V6(i)) => (u128::from(n), u128::from(i), 128),
        _ => return false,
    };
    let Some(bits) = bits.map_or(Some(width), |bits| bits.parse::<u32>().ok().filter(|bits| *bits <= width)) else {
        return false;
    };
    if bits == 0 {
        return true;
    }
    let shift = width - bits;
    network >> shift == ip >> shift
}

#[test]
fn ip_rules_match_addresses_and_cidrs() {
    let ip = |text: &str| text.parse().unwrap();
    assert!(ip_matches("10.0.0.0/8", ip("10.2.3.4")));
    assert!(!ip_matches("10.0.0.0/8", ip("11.0.0.1")));
    assert!(ip_matches("192.168.1.7", ip("192.168.1.7")));
    assert!(ip_matches("192.168.1.0/24", ip("::ffff:192.168.1.9")));
    assert!(ip_matches("2001:db8::/32", ip("2001:db8:1::1")));
    assert!(!ip_matches("2001:db8::/32", ip("10.0.0.1")));
    assert!(!ip_matches("not-an-ip", ip("10.0.0.1")));
    assert!(ip_matches("0.0.0.0/0", ip("8.8.8.8")));
}

/// Exact price entry first, otherwise the longest matching `prefix*` pattern.
pub(crate) fn match_price<'a>(
    prices: &'a BTreeMap<String, ModelPrice>,
    model: &str,
) -> Option<&'a ModelPrice> {
    prices.get(model).or_else(|| {
        prices
            .iter()
            .filter_map(|(pattern, price)| {
                let prefix = pattern.strip_suffix('*')?;
                model.starts_with(prefix).then_some((prefix.len(), price))
            })
            .max_by_key(|(len, _)| *len)
            .map(|(_, price)| price)
    })
}

/// Cost of one request: the upstream-reported amount when present, else the configured price.
/// `None` means the request cannot be priced, which dashboards report as partial coverage.
pub(crate) fn request_cost(
    prices: &BTreeMap<String, ModelPrice>,
    model: &str,
    usage: &Value,
) -> Option<(f64, &'static str)> {
    if let Some(reported) = usage["cost"].as_f64().filter(|cost| *cost > 0.0) {
        return Some((reported, "upstream"));
    }
    match_price(prices, model).map(|price| (price.cost(usage), "price_table"))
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
    /// Empty disables alerts.
    pub alert_webhook_url: String,
    /// One of `generic`, `slack`, `feishu`, `dingtalk`, `wecom`.
    pub alert_webhook_format: String,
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
            alert_webhook_url: String::new(),
            alert_webhook_format: "generic".into(),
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
