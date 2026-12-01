//! Price suggestions from the public OpenRouter catalog. Nothing is applied automatically: the
//! console previews matches and the operator saves the ones they accept into the price table.

use std::time::Duration;

use anyhow::{Context, Result};
use serde_json::{json, Value};

use crate::types::{ModelPrice, Provider};

const CATALOG: &str = "https://openrouter.ai/api/v1/models";

/// Lowercase alphanumerics only, so `claude-sonnet-4.5`, `Claude Sonnet 4-5` and `claude_sonnet_45`
/// compare equal.
fn normalize(name: &str) -> String {
    name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

fn vendor(provider: Provider) -> &'static str {
    match provider {
        Provider::Openai => "openai",
        Provider::Deepseek => "deepseek",
        Provider::OpencodeGo => "",
    }
}

fn per_million(pricing: &Value, field: &str) -> f64 {
    pricing[field]
        .as_str()
        .and_then(|value| value.parse::<f64>().ok())
        .filter(|value| value.is_finite() && *value >= 0.0)
        .map_or(0.0, |per_token| (per_token * 1_000_000.0 * 1e6).round() / 1e6)
}

fn price_of(entry: &Value) -> ModelPrice {
    let pricing = &entry["pricing"];
    ModelPrice {
        input_per_1m: per_million(pricing, "prompt"),
        output_per_1m: per_million(pricing, "completion"),
        cached_per_1m: per_million(pricing, "input_cache_read"),
        cache_write_per_1m: per_million(pricing, "input_cache_write"),
    }
}

/// Best catalog entry for a model name: exact id, then `vendor/name`, then a normalized match on
/// the part after the vendor slash (preferring the channel's own vendor). Aliases (`~…`) and
/// variants (`…:free`, `…:batch`) only match exactly, since their prices differ from the base model.
pub(crate) fn find<'a>(catalog: &'a [Value], names: &[&str], provider: Option<Provider>) -> Option<&'a Value> {
    let id = |entry: &'a Value| entry["id"].as_str().unwrap_or_default();
    let base = |entry: &&'a Value| !id(entry).starts_with('~') && !id(entry).contains(':');
    let preferred = provider.map(vendor).filter(|vendor| !vendor.is_empty());
    for name in names {
        if let Some(entry) = catalog.iter().find(|entry| id(entry) == *name) {
            return Some(entry);
        }
    }
    for name in names {
        let wanted = normalize(name.rsplit('/').next().unwrap_or(name));
        if wanted.is_empty() {
            continue;
        }
        let mut matches = catalog
            .iter()
            .filter(base)
            .filter(|entry| normalize(id(entry).rsplit('/').next().unwrap_or_default()) == wanted);
        let first = matches.next();
        let vendor_match = first
            .into_iter()
            .chain(matches)
            .find(|entry| preferred.is_some_and(|vendor| id(entry).starts_with(&format!("{vendor}/"))));
        if let Some(entry) = vendor_match.or(first) {
            return Some(entry);
        }
    }
    None
}

pub(crate) async fn catalog() -> Result<Vec<Value>> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .build()
        .context("could not initialize pricing client")?;
    let body: Value = client
        .get(CATALOG)
        .send()
        .await
        .context("could not reach OpenRouter")?
        .error_for_status()
        .context("OpenRouter rejected the catalog request")?
        .json()
        .await
        .context("OpenRouter returned an invalid catalog")?;
    Ok(body["data"].as_array().cloned().unwrap_or_default())
}

/// One suggestion per public model; `matched` is null when nothing in the catalog fits.
pub(crate) fn suggest(catalog: &[Value], model: &str, upstream: &[&str], provider: Option<Provider>) -> Value {
    let mut names = vec![model];
    names.extend(upstream.iter().copied().filter(|name| *name != model));
    match find(catalog, &names, provider) {
        Some(entry) => json!({
            "model": model,
            "matched": entry["id"],
            "name": entry["name"],
            "price": price_of(entry),
        }),
        None => json!({"model": model, "matched": null}),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Vec<Value> {
        vec![
            json!({"id": "openai/gpt-5.1", "pricing": {"prompt": "0.00000125", "completion": "0.00001", "input_cache_read": "0.000000125"}}),
            json!({"id": "openai/gpt-5.1:free", "pricing": {"prompt": "0", "completion": "0"}}),
            json!({"id": "deepseek/deepseek-chat", "pricing": {"prompt": "0.00000027", "completion": "0.0000011"}}),
            json!({"id": "other/deepseek-chat", "pricing": {"prompt": "1", "completion": "1"}}),
            json!({"id": "anthropic/claude-sonnet-4.5", "pricing": {"prompt": "0.000003", "completion": "0.000015"}}),
        ]
    }

    #[test]
    fn matches_exact_normalized_and_vendor_preferred_entries() {
        let catalog = catalog();
        let suggestion = suggest(&catalog, "gpt-5.1", &[], Some(Provider::Openai));
        assert_eq!(suggestion["matched"], "openai/gpt-5.1", "variants never shadow the base model");
        assert_eq!(suggestion["price"]["input_per_1m"], 1.25);
        assert_eq!(suggestion["price"]["cached_per_1m"], 0.125);
        assert_eq!(suggestion["price"]["output_per_1m"], 10.0);

        let normalized = suggest(&catalog, "claude-sonnet-4-5", &[], None);
        assert_eq!(normalized["matched"], "anthropic/claude-sonnet-4.5");

        let preferred = suggest(&catalog, "my-alias", &["deepseek-chat"], Some(Provider::Deepseek));
        assert_eq!(preferred["matched"], "deepseek/deepseek-chat");

        assert!(suggest(&catalog, "unknown-model", &[], None)["matched"].is_null());
        assert_eq!(suggest(&catalog, "openai/gpt-5.1:free", &[], None)["matched"], "openai/gpt-5.1:free");
    }
}
