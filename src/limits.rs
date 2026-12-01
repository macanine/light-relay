//! Per-key admission limits that are not part of routing: expiry, IP allowlists, request rate and
//! monthly spend. Rate windows live in this replica's memory; spend is read from the shared
//! hourly rollups, so a budget holds across replicas within one refresh interval.

use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use axum::{
    extract::ConnectInfo,
    http::{Extensions, HeaderMap},
};
use chrono::{Datelike, TimeZone, Utc};
use dashmap::DashMap;

use crate::{now, store::Store, types::AccessKey};

pub(crate) const SPEND_REFRESH: Duration = Duration::from_secs(15);

#[derive(Debug, PartialEq)]
pub(crate) enum Rejection {
    Expired,
    IpDenied,
    RateLimited { retry_after: u64 },
    BudgetExceeded,
}

#[derive(Default)]
pub(crate) struct KeyLimits {
    /// Key id -> (minute start, requests admitted in that minute).
    windows: DashMap<String, (i64, u32)>,
    /// Key id -> USD spent since the start of the current UTC month.
    spend: DashMap<String, f64>,
}

impl KeyLimits {
    /// Checks every limit and, when admitted, counts the request against the rate window.
    pub(crate) fn admit(&self, key: &AccessKey, ip: Option<IpAddr>) -> Result<(), Rejection> {
        let instant = now();
        if key.expires_at.is_some_and(|at| at <= instant) {
            return Err(Rejection::Expired);
        }
        if !key.allows_ip(ip) {
            return Err(Rejection::IpDenied);
        }
        if let Some(budget) = key.monthly_budget_usd {
            if self.spent(&key.id) >= budget {
                return Err(Rejection::BudgetExceeded);
            }
        }
        if let Some(limit) = key.rpm_limit {
            let minute = instant - instant.rem_euclid(60);
            let mut window = self.windows.entry(key.id.clone()).or_insert((minute, 0));
            if window.0 != minute {
                *window = (minute, 0);
            }
            if window.1 >= limit {
                return Err(Rejection::RateLimited {
                    retry_after: (minute + 60 - instant).max(1) as u64,
                });
            }
            window.1 += 1;
        }
        Ok(())
    }

    pub(crate) fn spent(&self, key_id: &str) -> f64 {
        self.spend.get(key_id).map_or(0.0, |value| *value)
    }

    pub(crate) async fn refresh(&self, store: &Store) -> anyhow::Result<()> {
        let rows = store.key_spend(month_start(now())).await?;
        self.spend.retain(|id, _| rows.iter().any(|(key, _)| key == id));
        for (id, spent) in rows {
            self.spend.insert(id, spent);
        }
        // Drop rate windows that are no longer current so idle keys do not accumulate.
        let minute = now() - now().rem_euclid(60);
        self.windows.retain(|_, (start, _)| *start >= minute - 60);
        Ok(())
    }
}

/// Unix seconds at the start of the UTC calendar month containing `instant`.
pub(crate) fn month_start(instant: i64) -> i64 {
    let date = Utc.timestamp_opt(instant, 0).single().unwrap_or_default();
    Utc.with_ymd_and_hms(date.year(), date.month(), 1, 0, 0, 0)
        .single()
        .map_or(instant, |start| start.timestamp())
}

/// The client address: the socket peer, or the first forwarded hop when the operator declares
/// that a trusted reverse proxy sits in front (`RELAY_TRUST_PROXY_HEADERS=1`).
pub(crate) fn client_ip(headers: &HeaderMap, extensions: &Extensions, trust_headers: bool) -> Option<IpAddr> {
    if trust_headers {
        let forwarded = headers
            .get("x-forwarded-for")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.split(',').next())
            .or_else(|| headers.get("x-real-ip").and_then(|value| value.to_str().ok()))
            .and_then(|value| value.trim().parse().ok());
        if forwarded.is_some() {
            return forwarded;
        }
    }
    extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(address)| address.ip())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key() -> AccessKey {
        AccessKey {
            id: "k".into(),
            digest: String::new(),
            name: "k".into(),
            enabled: true,
            models: Vec::new(),
            channel_ids: Vec::new(),
            created_at: 0,
            expires_at: None,
            monthly_budget_usd: None,
            rpm_limit: None,
            ip_allowlist: Vec::new(),
        }
    }

    #[test]
    fn limits_reject_expired_denied_throttled_and_over_budget_keys() {
        let limits = KeyLimits::default();
        let mut expired = key();
        expired.expires_at = Some(now() - 1);
        assert_eq!(limits.admit(&expired, None), Err(Rejection::Expired));

        let mut scoped = key();
        scoped.ip_allowlist = vec!["10.0.0.0/8".into()];
        assert_eq!(limits.admit(&scoped, Some("192.168.0.1".parse().unwrap())), Err(Rejection::IpDenied));
        assert_eq!(limits.admit(&scoped, None), Err(Rejection::IpDenied));
        assert_eq!(limits.admit(&scoped, Some("10.1.1.1".parse().unwrap())), Ok(()));

        let mut limited = key();
        limited.rpm_limit = Some(2);
        assert!(limits.admit(&limited, None).is_ok());
        assert!(limits.admit(&limited, None).is_ok());
        assert!(matches!(limits.admit(&limited, None), Err(Rejection::RateLimited { .. })));

        let mut budget = key();
        budget.id = "spender".into();
        budget.monthly_budget_usd = Some(5.0);
        assert!(limits.admit(&budget, None).is_ok());
        limits.spend.insert("spender".into(), 5.0);
        assert_eq!(limits.admit(&budget, None), Err(Rejection::BudgetExceeded));
    }

    #[test]
    fn month_start_is_the_first_utc_second_of_the_month() {
        // 2026-12-01T15:00:00Z -> 2026-12-01T00:00:00Z
        assert_eq!(month_start(1_796_137_200), 1_796_083_200);
    }
}
