use std::time::Duration;

use anyhow::{Context, Result};
use axum::Json;
use serde_json::{json, Value};

const CURRENT: &str = env!("CARGO_PKG_VERSION");
const RELEASES: &str = "https://github.com/macanine/light-relay/releases";

pub(crate) async fn info() -> Json<Value> {
    Json(json!({"version": CURRENT, "releases": RELEASES}))
}

pub(crate) async fn run() -> Result<bool> {
    let Some(arg) = std::env::args().nth(1) else {
        return Ok(false);
    };
    match arg.as_str() {
        "-V" | "--version" => println!("light-relay {CURRENT}"),
        "--check-update" => {
            let latest: Value = reqwest::Client::builder().timeout(Duration::from_secs(8)).user_agent("light-relay").build()?
                .get("https://api.github.com/repos/macanine/light-relay/releases/latest")
                .send().await?.error_for_status()?.json().await?;
            let tag = latest["tag_name"].as_str().context("GitHub release has no version tag")?;
            let available = components(tag).zip(components(CURRENT)).is_some_and(|(latest, current)| latest > current);
            println!("{}", json!({"version":CURRENT,"latest":tag,"update_available":available,"releases":RELEASES}));
        }
        "-h" | "--help" => println!("light-relay {CURRENT}\n\n  --version       Print this build version\n  --check-update  Check GitHub for a newer release\n\nServer requires DATABASE_URL and RELAY_SECRET."),
        _ => anyhow::bail!("unknown option {arg}; use --help"),
    }
    Ok(true)
}

fn components(version: &str) -> Option<[u64; 3]> {
    let mut parts = version.trim_start_matches('v').split('.');
    let result = [
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ];
    if parts.next().is_some() {
        return None;
    }
    Some(result)
}
