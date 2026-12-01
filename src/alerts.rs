//! Operator notifications. A watcher compares channel health between ticks and posts a webhook
//! when a channel breaks or recovers, and when a key crosses its monthly budget thresholds.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::Duration,
};

use anyhow::{ensure, Context, Result};
use serde_json::{json, Value};

use crate::{limits::month_start, now, App};

const TICK: Duration = Duration::from_secs(20);

pub(crate) struct Alert {
    pub event: &'static str,
    pub title: String,
    pub text: String,
    pub channel_id: Option<String>,
}

/// Body for each supported webhook flavor; `generic` carries structured fields for automation.
fn payload(format: &str, alert: &Alert) -> Value {
    let message = format!("[Light Relay] {}\n{}", alert.title, alert.text);
    match format {
        "slack" => json!({ "text": message }),
        "feishu" => json!({ "msg_type": "text", "content": { "text": message } }),
        "dingtalk" | "wecom" => json!({ "msgtype": "text", "text": { "content": message } }),
        _ => json!({
            "event": alert.event,
            "title": alert.title,
            "text": alert.text,
            "channel_id": alert.channel_id,
            "at": now(),
        }),
    }
}

pub(crate) async fn send(client: &reqwest::Client, url: &str, format: &str, alert: &Alert) -> Result<()> {
    let response = client
        .post(url)
        .json(&payload(format, alert))
        .send()
        .await
        .context("webhook request failed")?;
    ensure!(response.status().is_success(), "webhook returned HTTP {}", response.status());
    Ok(())
}

pub(crate) fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("static webhook client configuration is valid")
}

/// Why a channel is currently unable to serve, or `None` when it is healthy.
fn channel_problem(status: &Value) -> Option<String> {
    if status["enabled"] == false {
        return None;
    }
    if status["quarantined"] == true {
        return Some("上游凭据被拒绝，渠道已隔离".into());
    }
    if status["unreachable_ms"].as_u64().is_some_and(|ms| ms > 0) {
        return Some("无法连接上游".into());
    }
    let open: Vec<&str> = status["models"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|model| model["circuit"] == "open")
        .filter_map(|model| model["model"].as_str())
        .collect();
    (!open.is_empty()).then(|| format!("模型熔断：{}", open.join("、")))
}

pub(crate) async fn watch(app: Weak<App>) {
    let client = client();
    let mut problems: HashMap<String, String> = HashMap::new();
    let mut budget_sent: HashSet<(String, u8, i64)> = HashSet::new();
    let mut cycle = tokio::time::interval(TICK);
    cycle.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        cycle.tick().await;
        let Some(app) = app.upgrade() else { break };
        let alerts = collect(&app, &mut problems, &mut budget_sent);
        let snapshot = app.snapshot.load();
        let url = snapshot.settings.alert_webhook_url.trim();
        if url.is_empty() {
            continue;
        }
        for alert in alerts {
            if let Err(error) = send(&client, url, &snapshot.settings.alert_webhook_format, &alert).await {
                tracing::warn!(%error, event = alert.event, "alert webhook delivery failed");
            }
        }
    }
}

fn collect(
    app: &Arc<App>,
    problems: &mut HashMap<String, String>,
    budget_sent: &mut HashSet<(String, u8, i64)>,
) -> Vec<Alert> {
    let snapshot = app.snapshot.load();
    let status = app.runtime.status();
    let mut alerts = Vec::new();
    let name = |id: &str| {
        snapshot
            .channels
            .iter()
            .find(|channel| channel.id == id)
            .map_or_else(|| id.to_owned(), |channel| channel.name.clone())
    };
    let current: HashMap<String, String> = status["channels"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(id, _)| snapshot.channels.iter().any(|channel| channel.id == **id))
        .filter_map(|(id, state)| channel_problem(state).map(|problem| (id.clone(), problem)))
        .collect();
    for (id, problem) in &current {
        if problems.get(id) != Some(problem) {
            alerts.push(Alert {
                event: "channel_unhealthy",
                title: format!("渠道异常：{}", name(id)),
                text: problem.clone(),
                channel_id: Some(id.clone()),
            });
        }
    }
    for id in problems.keys().filter(|id| !current.contains_key(*id)) {
        alerts.push(Alert {
            event: "channel_recovered",
            title: format!("渠道已恢复：{}", name(id)),
            text: "渠道重新可用".into(),
            channel_id: Some(id.clone()),
        });
    }
    *problems = current;

    let month = month_start(now());
    budget_sent.retain(|(_, _, sent_month)| *sent_month == month);
    for key in snapshot.keys.iter().filter(|key| key.enabled) {
        let Some(budget) = key.monthly_budget_usd else { continue };
        let spent = app.limits.spent(&key.id);
        for (threshold, percent) in [(1.0, 100u8), (0.8, 80u8)] {
            if spent >= budget * threshold {
                if budget_sent.insert((key.id.clone(), percent, month)) {
                    alerts.push(Alert {
                        event: if percent == 100 { "key_budget_exhausted" } else { "key_budget_warning" },
                        title: format!("密钥「{}」本月用量达到预算 {percent}%", key.name),
                        text: format!("已用 ${spent:.2} / 预算 ${budget:.2}"),
                        channel_id: None,
                    });
                }
                break;
            }
        }
    }
    alerts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn channel_problems_cover_quarantine_outage_and_open_circuits() {
        assert_eq!(channel_problem(&json!({"enabled": true, "models": []})), None);
        assert_eq!(channel_problem(&json!({"enabled": false, "quarantined": true})), None);
        assert!(channel_problem(&json!({"enabled": true, "quarantined": true})).unwrap().contains("隔离"));
        assert!(channel_problem(&json!({"enabled": true, "unreachable_ms": 900})).unwrap().contains("无法连接"));
        let open = json!({"enabled": true, "models": [{"model": "a", "circuit": "open"}, {"model": "b", "circuit": "closed"}]});
        assert_eq!(channel_problem(&open).as_deref(), Some("模型熔断：a"));
    }

    #[test]
    fn payloads_match_each_webhook_flavor() {
        let alert = Alert { event: "x", title: "t".into(), text: "b".into(), channel_id: None };
        assert_eq!(payload("feishu", &alert)["msg_type"], "text");
        assert!(payload("dingtalk", &alert)["text"]["content"].as_str().unwrap().contains("t"));
        assert!(payload("slack", &alert)["text"].is_string());
        assert_eq!(payload("generic", &alert)["event"], "x");
    }
}
