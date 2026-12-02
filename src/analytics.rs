//! Usage analytics for the console: windows, buckets and grouped aggregates.
//!
//! Every analytics view is a projection of one aggregation over a single row source. Recent
//! windows read the request logs, which carry latency and the upstream model and key; a window
//! that reaches past log retention reads the permanent hourly rollups instead. Calendar windows
//! and calendar buckets are resolved by Postgres in the viewer's IANA time zone, so a day that
//! crosses a daylight-saving change is still one local day.

use std::collections::{BTreeMap, HashMap};

use serde_json::{json, Value};
use sqlx::{postgres::PgRow, PgPool, Postgres, QueryBuilder, Row};

use crate::types::Snapshot;

pub(crate) enum Fault {
    Bad(&'static str),
    Failed(anyhow::Error),
}

impl From<sqlx::Error> for Fault {
    fn from(error: sqlx::Error) -> Self {
        Fault::Failed(error.into())
    }
}

type Result<T> = std::result::Result<T, Fault>;
type Filters = HashMap<String, String>;

/// A resolved window, in Unix seconds: `from` inclusive, `to` exclusive.
#[derive(Clone, Debug)]
pub(crate) struct Window {
    pub preset: Option<String>,
    pub from: i64,
    pub to: i64,
    pub open_end: bool,
    pub tz: String,
}

impl Window {
    fn json(&self) -> Value {
        json!({
            "preset": self.preset,
            "from": self.from * 1000,
            "to": self.to * 1000,
            "open_end": self.open_end,
        })
    }
}

/// Calendar presets: the unit they truncate to and how many units back they start.
const CALENDAR_PRESETS: [(&str, &str, i32); 6] = [
    ("today", "day", 0),
    ("yesterday", "day", -1),
    ("this_week", "week", 0),
    ("last_week", "week", -1),
    ("this_month", "month", 0),
    ("last_month", "month", -1),
];

const SPAN_PRESETS: [(&str, i64); 7] = [
    ("15m", 900),
    ("1h", 3_600),
    ("6h", 21_600),
    ("24h", 86_400),
    ("7d", 7 * 86_400),
    ("30d", 30 * 86_400),
    ("90d", 90 * 86_400),
];

async fn time_zone(pool: &PgPool, filters: &Filters) -> Result<String> {
    let tz = filters
        .get("tz")
        .map(|tz| tz.trim())
        .filter(|tz| !tz.is_empty())
        .unwrap_or("UTC");
    if tz.len() > 64 {
        return Err(Fault::Bad("时区无效"));
    }
    let known: bool =
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = $1)")
            .bind(tz)
            .fetch_one(pool)
            .await?;
    if known || tz == "UTC" {
        Ok(tz.to_owned())
    } else {
        Err(Fault::Bad("时区无效"))
    }
}

/// The bounds of the calendar unit `shift` units away from the current one, in `tz`.
async fn calendar_bounds(pool: &PgPool, unit: &str, shift: i32, tz: &str) -> Result<(i64, i64)> {
    Ok(sqlx::query_as(
        "SELECT extract(epoch FROM (date_trunc($1, now() AT TIME ZONE $2) + $3::interval) AT TIME ZONE $2)::bigint,
                extract(epoch FROM (date_trunc($1, now() AT TIME ZONE $2) + $4::interval) AT TIME ZONE $2)::bigint",
    )
    .bind(unit)
    .bind(tz)
    .bind(format!("{shift} {unit}"))
    .bind(format!("{} {unit}", shift + 1))
    .fetch_one(pool)
    .await?)
}

fn millis(filters: &Filters, field: &str) -> Result<Option<i64>> {
    filters
        .get(field)
        .filter(|value| !value.is_empty())
        .map(|value| {
            value
                .parse::<i64>()
                .map(|ms| ms.div_euclid(1000))
                .map_err(|_| Fault::Bad("时间范围无效"))
        })
        .transpose()
}

/// Resolves the window a request names: a custom `from`/`to` in epoch milliseconds, or a preset.
pub(crate) async fn resolve_window(
    pool: &PgPool,
    filters: &Filters,
    default_preset: &str,
    now: i64,
) -> Result<Window> {
    let tz = time_zone(pool, filters).await?;
    if let Some(from) = millis(filters, "from")? {
        let to = millis(filters, "to")?;
        let end = to.map_or(now + 1, |to| to + 1);
        if end <= from {
            return Err(Fault::Bad("时间范围无效"));
        }
        return Ok(Window {
            preset: None,
            from,
            to: end,
            open_end: to.is_none(),
            tz,
        });
    }
    let preset = filters
        .get("preset")
        .map(String::as_str)
        .filter(|preset| !preset.is_empty())
        .unwrap_or(default_preset);
    if let Some(&(_, unit, shift)) = CALENDAR_PRESETS.iter().find(|(name, ..)| *name == preset) {
        let (from, to) = calendar_bounds(pool, unit, shift, &tz).await?;
        let open_end = shift == 0;
        return Ok(Window {
            preset: Some(preset.to_owned()),
            from,
            to: if open_end { now + 1 } else { to },
            open_end,
            tz,
        });
    }
    if let Some(&(_, span)) = SPAN_PRESETS.iter().find(|(name, _)| *name == preset) {
        return Ok(Window {
            preset: Some(preset.to_owned()),
            from: now + 1 - span,
            to: now + 1,
            open_end: true,
            tz,
        });
    }
    if preset == "all" {
        let first: Option<i64> = sqlx::query_scalar("SELECT min(hour) FROM usage_hourly")
            .fetch_one(pool)
            .await?;
        let from = first.unwrap_or(now - 86_400).min(now - 3_600);
        return Ok(Window {
            preset: Some("all".into()),
            from,
            to: now + 1,
            open_end: true,
            tz,
        });
    }
    Err(Fault::Bad("时间范围无效"))
}

/// The window a reading is compared against, and whether it is the same elapsed stretch of the
/// previous calendar unit rather than a whole one.
pub(crate) async fn comparison_window(
    pool: &PgPool,
    window: &Window,
    now: i64,
) -> Result<Option<(i64, i64, bool)>> {
    match window.preset.as_deref() {
        Some("all") => Ok(None),
        Some(preset) => {
            if let Some(&(_, unit, shift)) =
                CALENDAR_PRESETS.iter().find(|(name, ..)| *name == preset)
            {
                let (from, to) = calendar_bounds(pool, unit, shift - 1, &window.tz).await?;
                if shift == 0 {
                    let stretch = (now + 1 - window.from).max(1);
                    return Ok(Some((from, (from + stretch).min(to), true)));
                }
                return Ok(Some((from, to, false)));
            }
            let span = window.to - window.from;
            Ok(Some((window.from - span, window.from, false)))
        }
        None => {
            let span = window.to - window.from;
            Ok(Some((window.from - span, window.from, false)))
        }
    }
}

/// How a window is cut into buckets: fixed seconds (aligned to the zone's offset at the window's
/// start), or a calendar unit truncated in the zone.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Bucket {
    Secs(i64),
    Calendar(&'static str),
}

const SECOND_BUCKETS: [i64; 11] = [
    60, 120, 300, 600, 900, 1_800, 3_600, 7_200, 10_800, 21_600, 43_200,
];

/// The finest bucket that draws a window in at most `points` buckets.
pub(crate) fn auto_bucket(span: i64, points: i64) -> Bucket {
    SECOND_BUCKETS
        .iter()
        .find(|&&secs| span / secs <= points)
        .map(|&secs| Bucket::Secs(secs))
        .unwrap_or_else(|| {
            if span / 86_400 <= points {
                Bucket::Calendar("day")
            } else if span / (7 * 86_400) <= points {
                Bucket::Calendar("week")
            } else {
                Bucket::Calendar("month")
            }
        })
}

impl Bucket {
    /// The nominal width, for rates and live polling; a calendar month is taken as 30 days.
    pub(crate) fn secs(self) -> i64 {
        match self {
            Bucket::Secs(secs) => secs,
            Bucket::Calendar("day") => 86_400,
            Bucket::Calendar("week") => 7 * 86_400,
            Bucket::Calendar(_) => 30 * 86_400,
        }
    }

    pub(crate) fn name(self) -> &'static str {
        match self {
            Bucket::Secs(_) => "hour",
            Bucket::Calendar(unit) => unit,
        }
    }
}

/// The zone's offset from UTC, in seconds, at instant `at`.
async fn utc_offset(pool: &PgPool, at: i64, tz: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(
        "SELECT (extract(epoch FROM to_timestamp($1) AT TIME ZONE $2) - $1)::bigint",
    )
    .bind(at)
    .bind(tz)
    .fetch_one(pool)
    .await?)
}

/// A bucket grid over a window: the bucket kind, the zone it is cut in, and every bucket start.
pub(crate) struct Grid {
    pub bucket: Bucket,
    pub tz: String,
    pub offset: i64,
    pub starts: Vec<i64>,
}

impl Grid {
    pub(crate) async fn new(
        pool: &PgPool,
        bucket: Bucket,
        from: i64,
        to: i64,
        tz: &str,
    ) -> Result<Self> {
        let offset = utc_offset(pool, from, tz).await?;
        let starts = match bucket {
            Bucket::Secs(secs) => {
                let first = (from + offset).div_euclid(secs) * secs - offset;
                (0..).map(|i| first + i * secs).take_while(|start| *start < to).collect()
            }
            Bucket::Calendar(unit) => sqlx::query_scalar(
                "SELECT extract(epoch FROM g AT TIME ZONE $1)::bigint
                 FROM generate_series(date_trunc($2, to_timestamp($3) AT TIME ZONE $1),
                                      to_timestamp($4 - 1) AT TIME ZONE $1, ('1 ' || $2)::interval) g",
            )
            .bind(tz)
            .bind(unit)
            .bind(from)
            .bind(to)
            .fetch_all(pool)
            .await?,
        };
        Ok(Self {
            bucket,
            tz: tz.to_owned(),
            offset,
            starts,
        })
    }

    fn index(&self) -> HashMap<i64, usize> {
        self.starts
            .iter()
            .enumerate()
            .map(|(i, start)| (*start, i))
            .collect()
    }

    fn push_expr(&self, query: &mut QueryBuilder<'_, Postgres>) {
        match self.bucket {
            Bucket::Secs(secs) => {
                query.push("(((ts + ");
                query.push_bind(self.offset);
                query.push(") / ");
                query.push_bind(secs);
                query.push(") * ");
                query.push_bind(secs);
                query.push(" - ");
                query.push_bind(self.offset);
                query.push(")::bigint");
            }
            Bucket::Calendar(unit) => {
                query.push("extract(epoch FROM date_trunc(");
                query.push_bind(unit);
                query.push(", to_timestamp(ts) AT TIME ZONE ");
                query.push_bind(self.tz.clone());
                query.push(") AT TIME ZONE ");
                query.push_bind(self.tz.clone());
                query.push(")::bigint");
            }
        }
    }
}

/// The display name of a request's key: an access key's own name, or the console's own callers.
pub(crate) fn key_label(snapshot: &Snapshot, id: &str) -> Option<String> {
    match id {
        "" => Some("控制台".into()),
        "playground" => Some("操练场".into()),
        _ => snapshot
            .keys
            .iter()
            .find(|key| key.id == id)
            .map(|key| key.name.clone()),
    }
}

/// The dimensions a reading can be grouped by.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Dim {
    Key,
    Model,
    Upstream,
    Channel,
    Credential,
}

impl Dim {
    fn column(self) -> &'static str {
        match self {
            Dim::Key => "key_id",
            Dim::Model => "model",
            Dim::Upstream => "upstream",
            Dim::Channel => "channel_id",
            Dim::Credential => "credential",
        }
    }
}

/// One group's usage. Token counts are normalised: input is the whole prompt including cache
/// reads and writes, output the whole completion.
#[derive(Clone, Debug, Default)]
pub(crate) struct Measures {
    pub requests: f64,
    pub success: f64,
    pub input: f64,
    pub output: f64,
    pub cached: f64,
    pub cache_write: f64,
    pub reasoning: f64,
    pub total: f64,
    pub cost: f64,
    pub priced: f64,
    pub latency: f64,
    pub latency_n: f64,
    pub ttft: f64,
    pub ttft_n: f64,
    pub peak_tps: f64,
}

const MEASURE_COLUMNS: &str = "sum(requests), sum(success), sum(input), sum(output), sum(cached), sum(cache_write),
    sum(reasoning), sum(total), sum(cost), sum(priced), sum(latency), sum(latency_n), sum(ttft), sum(ttft_n), max(tps)";

impl Measures {
    fn read(row: &PgRow, first: usize) -> std::result::Result<Self, sqlx::Error> {
        let get = |i: usize| {
            row.try_get::<Option<f64>, _>(first + i)
                .map(|v| v.unwrap_or(0.0))
        };
        Ok(Self {
            requests: get(0)?,
            success: get(1)?,
            input: get(2)?,
            output: get(3)?,
            cached: get(4)?,
            cache_write: get(5)?,
            reasoning: get(6)?,
            total: get(7)?,
            cost: get(8)?,
            priced: get(9)?,
            latency: get(10)?,
            latency_n: get(11)?,
            ttft: get(12)?,
            ttft_n: get(13)?,
            peak_tps: get(14)?,
        })
    }

    pub(crate) fn add(&mut self, other: &Measures) {
        self.requests += other.requests;
        self.success += other.success;
        self.input += other.input;
        self.output += other.output;
        self.cached += other.cached;
        self.cache_write += other.cache_write;
        self.reasoning += other.reasoning;
        self.total += other.total;
        self.cost += other.cost;
        self.priced += other.priced;
        self.latency += other.latency;
        self.latency_n += other.latency_n;
        self.ttft += other.ttft;
        self.ttft_n += other.ttft_n;
        self.peak_tps = self.peak_tps.max(other.peak_tps);
    }

    pub(crate) fn failures(&self) -> f64 {
        (self.requests - self.success).max(0.0)
    }

    /// Tokens outside the cache traffic: the uncached prompt and the completion.
    pub(crate) fn net(&self) -> f64 {
        (self.input - self.cached - self.cache_write).max(0.0) + self.output
    }

    pub(crate) fn cost_nanos(&self) -> i64 {
        (self.cost * 1e9).round() as i64
    }

    /// Share of the prompt served from cache, as a percentage below 100.
    pub(crate) fn cache_rate(&self) -> Option<f64> {
        (self.input > 0.0).then(|| (self.cached / self.input * 100.0).min(99.9))
    }
}

/// Narrowing applied to the source rows before grouping.
#[derive(Default)]
pub(crate) struct Scope {
    pub key_id: Option<String>,
}

impl Scope {
    pub(crate) fn from_filters(filters: &Filters) -> Self {
        Self {
            key_id: filters
                .get("key_id")
                .map(|key| key.trim().to_owned())
                .filter(|key| !key.is_empty()),
        }
    }
}

/// Whether request logs still cover a window starting at `from`, or it must read the rollups.
pub(crate) async fn logs_cover(pool: &PgPool, from: i64) -> Result<bool> {
    let horizon: Option<i64> = sqlx::query_scalar("SELECT min(at) FROM request_logs")
        .fetch_one(pool)
        .await?;
    // A log row an hour past `from` still means the logs were never pruned that far: retention cuts
    // whole days, so allow the first hour of slack before falling back to the coarser rollups.
    Ok(horizon.is_some_and(|horizon| horizon <= from + 3_600))
}

fn push_source(
    query: &mut QueryBuilder<'_, Postgres>,
    logs: bool,
    from: i64,
    to: i64,
    scope: &Scope,
) {
    if logs {
        query.push(
            "SELECT at AS ts,
                coalesce(data->>'key_id', '') AS key_id,
                coalesce(data->>'model', '') AS model,
                coalesce(data->>'upstream_model', data->>'model', '') AS upstream,
                coalesce(data->>'channel_id', '') AS channel_id,
                coalesce(data->>'upstream_key_id', data->>'channel_id', '') AS credential,
                1::float8 AS requests,
                (data->>'outcome' = 'success')::int::float8 AS success,
                coalesce((data->'usage'->>'input_tokens')::float8, 0) AS input,
                coalesce((data->'usage'->>'output_tokens')::float8, 0) AS output,
                coalesce((data->'usage'->>'cached_tokens')::float8, 0) AS cached,
                coalesce((data->'usage'->>'cache_write_tokens')::float8, 0) AS cache_write,
                coalesce((data->'usage'->>'reasoning_tokens')::float8, 0) AS reasoning,
                coalesce((data->'usage'->>'total_tokens')::float8, 0) AS total,
                coalesce((data->>'cost_usd')::float8, 0) AS cost,
                (data->>'cost_usd' IS NOT NULL)::int::float8 AS priced,
                coalesce((data->>'elapsed_ms')::float8, 0) AS latency,
                (data->>'elapsed_ms' IS NOT NULL)::int::float8 AS latency_n,
                coalesce((data->>'ttft_ms')::float8, 0) AS ttft,
                (data->>'ttft_ms' IS NOT NULL)::int::float8 AS ttft_n,
                CASE WHEN (data->'usage'->>'output_tokens')::float8 > 0
                       AND (data->>'elapsed_ms')::float8 > coalesce((data->>'ttft_ms')::float8, 0) + 50
                     THEN (data->'usage'->>'output_tokens')::float8
                          / (((data->>'elapsed_ms')::float8 - coalesce((data->>'ttft_ms')::float8, 0)) / 1000.0)
                     ELSE 0 END AS tps
             FROM request_logs WHERE at >= ",
        );
        query.push_bind(from).push(" AND at < ").push_bind(to);
        if let Some(key) = &scope.key_id {
            query.push(" AND data->>'key_id' = ").push_bind(key.clone());
        }
    } else {
        query.push(
            "SELECT hour AS ts, key_id, model, model AS upstream, channel_id, channel_id AS credential,
                requests::float8, success::float8, input_tokens AS input, output_tokens AS output,
                cached_tokens AS cached, cache_write_tokens AS cache_write, reasoning_tokens AS reasoning,
                total_tokens AS total, cost_usd AS cost, priced::float8,
                0::float8 AS latency, 0::float8 AS latency_n, 0::float8 AS ttft, 0::float8 AS ttft_n, 0::float8 AS tps
             FROM usage_hourly WHERE hour >= ",
        );
        query
            .push_bind(from.div_euclid(3_600) * 3_600)
            .push(" AND hour < ")
            .push_bind(to);
        if let Some(key) = &scope.key_id {
            query.push(" AND key_id = ").push_bind(key.clone());
        }
    }
}

/// One aggregated group: its bucket start (when bucketed), its dimension values and its usage.
#[derive(Debug)]
pub(crate) struct Group {
    pub t: Option<i64>,
    pub dims: Vec<String>,
    pub m: Measures,
}

/// The one aggregation every view projects: usage over `[from, to)`, per bucket of `grid` when
/// given, and per value of each of `dims`.
pub(crate) async fn aggregate(
    pool: &PgPool,
    logs: bool,
    from: i64,
    to: i64,
    scope: &Scope,
    grid: Option<&Grid>,
    dims: &[Dim],
) -> Result<Vec<Group>> {
    let mut query = QueryBuilder::new("WITH src AS (");
    push_source(&mut query, logs, from, to, scope);
    query.push(") SELECT ");
    match grid {
        Some(grid) => grid.push_expr(&mut query),
        None => {
            query.push("NULL::bigint");
        }
    }
    query.push(" AS t");
    for dim in dims {
        query.push(", ").push(dim.column());
    }
    query.push(", ").push(MEASURE_COLUMNS).push(" FROM src");
    if grid.is_some() || !dims.is_empty() {
        query.push(" GROUP BY ");
        let mut columns: Vec<&str> = Vec::new();
        if grid.is_some() {
            columns.push("t");
        }
        columns.extend(dims.iter().map(|dim| dim.column()));
        query.push(columns.join(", "));
    }
    let rows = query.build().fetch_all(pool).await?;
    let mut groups = Vec::with_capacity(rows.len());
    for row in rows {
        let t: Option<i64> = row.try_get(0)?;
        let dims = (0..dims.len())
            .map(|i| {
                row.try_get::<Option<String>, _>(1 + i)
                    .map(Option::unwrap_or_default)
            })
            .collect::<std::result::Result<Vec<_>, _>>()?;
        let m = Measures::read(&row, 1 + dims.len())?;
        if m.requests > 0.0 || m.total > 0.0 {
            groups.push(Group { t, dims, m });
        }
    }
    Ok(groups)
}

fn total(groups: &[Group]) -> Measures {
    let mut sum = Measures::default();
    for group in groups {
        sum.add(&group.m);
    }
    sum
}

async fn has_usage(pool: &PgPool) -> Result<bool> {
    Ok(
        sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM usage_hourly)")
            .fetch_one(pool)
            .await?,
    )
}

fn round2(value: f64) -> f64 {
    (value * 100.0).round() / 100.0
}

/// The dashboard's window response: totals, per-bucket series, rates and the previous period.
pub(crate) async fn dashboard(pool: &PgPool, filters: &Filters, now: i64) -> Result<Value> {
    let window = resolve_window(pool, filters, "today", now).await?;
    let scope = Scope::from_filters(filters);
    let logs = logs_cover(pool, window.from).await?;
    let mut bucket = auto_bucket(window.to - window.from, 120);
    if !logs {
        bucket = match bucket {
            Bucket::Secs(secs) if secs < 3_600 => Bucket::Secs(3_600),
            other => other,
        };
    }
    let grid = Grid::new(pool, bucket, window.from, window.to, &window.tz).await?;
    let groups = aggregate(pool, logs, window.from, window.to, &scope, Some(&grid), &[]).await?;
    let by_bucket: HashMap<i64, &Measures> = groups
        .iter()
        .filter_map(|g| g.t.map(|t| (t, &g.m)))
        .collect();
    let sum = total(&groups);
    let empty = Measures::default();
    let mut request_series = Vec::with_capacity(grid.starts.len());
    let mut token_series = Vec::with_capacity(grid.starts.len());
    for start in &grid.starts {
        let m = by_bucket.get(start).copied().unwrap_or(&empty);
        request_series.push(json!({"t": start * 1000, "v": m.requests, "f": m.failures()}));
        token_series.push(json!({
            "t": start * 1000,
            "tokens": m.total,
            "cache_read": m.cached,
            "cache_rate": m.cache_rate(),
            "cost_nanos": m.cost_nanos(),
        }));
    }
    let elapsed = (window.to.min(now + 1) - window.from).max(60);
    let minutes = elapsed as f64 / 60.0;
    let cost_source = if sum.requests == 0.0 {
        "estimated"
    } else if sum.priced == 0.0 {
        "none"
    } else if sum.priced >= sum.requests {
        "estimated"
    } else {
        "partial"
    };
    let comparison = match comparison_window(pool, &window, now).await? {
        Some((from, to, same_stretch)) => {
            let logs = logs_cover(pool, from).await?;
            let previous = total(&aggregate(pool, logs, from, to, &scope, None, &[]).await?);
            Some(json!({
                "from": from * 1000,
                "to": to * 1000,
                "same_stretch": same_stretch,
                "requests": previous.requests,
                "tokens": previous.total,
                "cost_nanos": previous.cost_nanos(),
                "costed_requests": previous.priced,
            }))
        }
        None => None,
    };
    let mut window_json = window.json();
    window_json["bucket_ms"] = json!(grid.bucket.secs() * 1000);
    window_json["minutes"] = json!((elapsed / 60).max(1));
    window_json["complete"] = json!(!window.open_end);
    Ok(json!({
        "window": window_json,
        "requests": {
            "total": sum.requests,
            "success": sum.success,
            "failed": sum.failures(),
            "success_rate": (sum.requests > 0.0).then(|| round2(sum.success / sum.requests * 100.0)),
            "series": request_series,
        },
        "tokens": {
            "total": sum.total,
            "input": sum.input,
            "output": sum.output,
            "reasoning": sum.reasoning,
            "cached": sum.cached,
            "cache_read": sum.cached,
            "cache_creation": sum.cache_write,
            "series": token_series,
        },
        "metrics": {
            "rpm": sum.requests / minutes,
            "tpm": sum.total / minutes,
            "cache_rate": sum.cache_rate(),
            "cost": sum.cost,
            "cost_nanos": sum.cost_nanos(),
            "costed_requests": sum.priced,
            "cost_source": cost_source,
            "cost_note": "",
            "avg_latency_ms": (sum.latency_n > 0.0).then(|| sum.latency / sum.latency_n),
            "avg_ttft_ms": (sum.ttft_n > 0.0).then(|| sum.ttft / sum.ttft_n),
        },
        "comparison": comparison,
        "coverage": {
            "rollup_requests": if logs { 0.0 } else { sum.requests },
            "detail_requests": if logs { sum.requests } else { 0.0 },
            "pending_inbox": 0,
            "has_usage": has_usage(pool).await?,
        },
        "partial_errors": [],
    }))
}

/// How many named groups a ranking keeps before folding the rest into one.
const RANKED_GROUPS: usize = 8;

/// The dashboard's per-model token trend and usage ranking, grouped by the upstream model the
/// gateway called (`call`), the model the client requested (`model`) or the access key (`client`).
pub(crate) async fn dashboard_models(
    pool: &PgPool,
    filters: &Filters,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let window = resolve_window(pool, filters, "today", now).await?;
    let scope = Scope::from_filters(filters);
    let grouping = filters
        .get("group_by")
        .map(String::as_str)
        .unwrap_or("call");
    let dim = match grouping {
        "call" => Dim::Upstream,
        "model" => Dim::Model,
        "client" => Dim::Key,
        _ => return Err(Fault::Bad("分组方式无效")),
    };
    let logs = logs_cover(pool, window.from).await?;
    let mut bucket = auto_bucket(window.to - window.from, 60);
    if !logs {
        bucket = match bucket {
            Bucket::Secs(secs) if secs < 3_600 => Bucket::Secs(3_600),
            other => other,
        };
    }
    let grid = Grid::new(pool, bucket, window.from, window.to, &window.tz).await?;
    let index = grid.index();
    let groups = aggregate(
        pool,
        logs,
        window.from,
        window.to,
        &scope,
        Some(&grid),
        &[dim],
    )
    .await?;
    let mut by_name: BTreeMap<String, (Measures, Vec<f64>)> = BTreeMap::new();
    for group in &groups {
        let entry = by_name
            .entry(group.dims[0].clone())
            .or_insert_with(|| (Measures::default(), vec![0.0; grid.starts.len()]));
        entry.0.add(&group.m);
        if let Some(i) = group.t.and_then(|t| index.get(&t)) {
            entry.1[*i] += group.m.total;
        }
    }
    let mut ranked: Vec<(String, Measures, Vec<f64>)> = by_name
        .into_iter()
        .map(|(name, (m, s))| (name, m, s))
        .collect();
    ranked.sort_by(|a, b| b.1.total.total_cmp(&a.1.total).then_with(|| a.0.cmp(&b.0)));
    let render = |name: &str, folded: bool, m: &Measures, series: &[f64]| {
        let label = if dim == Dim::Key && !folded {
            key_label(snapshot, name)
                .unwrap_or_else(|| format!("已删除密钥 {}", &name[..name.len().min(8)]))
        } else {
            name.to_owned()
        };
        let mut value = json!({
            "model": label,
            "folded": folded,
            "tokens": m.total,
            "requests": m.requests,
            "priced_requests": m.priced,
            "series": grid.starts.iter().zip(series).map(|(t, tokens)| json!({"t": t * 1000, "tokens": tokens})).collect::<Vec<_>>(),
        });
        if m.priced > 0.0 {
            value["cost_usd"] = json!(m.cost);
        }
        if dim == Dim::Key {
            value["category"] = json!("other");
        }
        value
    };
    let mut models: Vec<Value> = ranked
        .iter()
        .take(RANKED_GROUPS)
        .map(|(name, m, series)| render(name, false, m, series))
        .collect();
    if ranked.len() > RANKED_GROUPS {
        let mut rest = Measures::default();
        let mut series = vec![0.0; grid.starts.len()];
        for (_, m, s) in &ranked[RANKED_GROUPS..] {
            rest.add(m);
            for (i, tokens) in s.iter().enumerate() {
                series[i] += tokens;
            }
        }
        models.push(render("", true, &rest, &series));
    }
    let mut window_json = window.json();
    window_json["bucket_ms"] = json!(grid.bucket.secs() * 1000);
    window_json["minutes"] = json!(((window.to.min(now + 1) - window.from) / 60).max(1));
    window_json["complete"] = json!(!window.open_end);
    Ok(json!({
        "window": window_json,
        "total_tokens": ranked.iter().map(|(_, m, _)| m.total).sum::<f64>(),
        "models": models,
        "partial_errors": [],
    }))
}

/// Per-channel and per-upstream-key traffic over the dashboard's window, with the buckets that
/// served requests for each row's activity strip.
pub(crate) async fn dashboard_channels(
    pool: &PgPool,
    filters: &Filters,
    now: i64,
) -> Result<Value> {
    let window = resolve_window(pool, filters, "today", now).await?;
    let scope = Scope::from_filters(filters);
    let logs = logs_cover(pool, window.from).await?;
    let mut bucket = auto_bucket(window.to - window.from, 48);
    if !logs {
        bucket = match bucket {
            Bucket::Secs(secs) if secs < 3_600 => Bucket::Secs(3_600),
            other => other,
        };
    }
    let grid = Grid::new(pool, bucket, window.from, window.to, &window.tz).await?;
    let rows = |groups: Vec<Group>| {
        let mut by_id: BTreeMap<String, (Measures, Vec<Value>)> = BTreeMap::new();
        for group in groups {
            let entry = by_id.entry(group.dims[0].clone()).or_default();
            entry.0.add(&group.m);
            if let Some(t) = group.t {
                entry.1.push(json!({"start_ms": t * 1000, "total": group.m.requests, "failure": group.m.failures()}));
            }
        }
        by_id
    };
    let channels = rows(
        aggregate(
            pool,
            logs,
            window.from,
            window.to,
            &scope,
            Some(&grid),
            &[Dim::Channel],
        )
        .await?,
    );
    let credentials = rows(
        aggregate(
            pool,
            logs,
            window.from,
            window.to,
            &scope,
            Some(&grid),
            &[Dim::Credential],
        )
        .await?,
    );
    let mut window_json = window.json();
    window_json["bucket_ms"] = json!(grid.bucket.secs() * 1000);
    window_json["minutes"] = json!(((window.to.min(now + 1) - window.from) / 60).max(1));
    window_json["complete"] = json!(!window.open_end);
    Ok(json!({
        "window": window_json,
        "bucket_ms": grid.bucket.secs() * 1000,
        "bucket_starts": grid.starts.iter().map(|start| start * 1000).collect::<Vec<_>>(),
        "providers": channels.into_iter().map(|(id, (m, buckets))| json!({
            "id": id,
            "total": m.requests,
            "success": m.success,
            "failure": m.failures(),
            "success_rate": (m.requests > 0.0).then(|| round2(m.success / m.requests * 100.0)),
            "buckets": buckets,
        })).collect::<Vec<_>>(),
        "credentials": credentials.into_iter().map(|(id, (m, buckets))| json!({
            "auth_index": id,
            "total": m.requests,
            "failure": m.failures(),
            "buckets": buckets,
        })).collect::<Vec<_>>(),
        "partial_errors": [],
    }))
}

/// One local day: its date, bounds, and token, request and failure totals.
type HeatmapRow = (String, i64, i64, f64, f64, f64, f64, f64, f64, f64, f64);

/// Daily token totals for the last 53 whole weeks in the viewer's zone, every day listed.
pub(crate) async fn token_heatmap(pool: &PgPool, filters: &Filters, now: i64) -> Result<Value> {
    let tz = time_zone(pool, filters).await?;
    let scope = Scope::from_filters(filters);
    let rows: Vec<HeatmapRow> = sqlx::query_as(
        "WITH bounds AS (
             SELECT (now() AT TIME ZONE $1)::date AS today,
                    date_trunc('week', now() AT TIME ZONE $1)::date - 52 * 7 AS first
         ), days AS (
             SELECT d::date AS day FROM bounds, generate_series(bounds.first, bounds.today, interval '1 day') d
         ), usage AS (
             SELECT (to_timestamp(hour) AT TIME ZONE $1)::date AS day,
                    sum(requests)::float8 AS requests, sum(success)::float8 AS success,
                    sum(total_tokens) AS tokens, sum(input_tokens) AS input, sum(output_tokens) AS output,
                    sum(reasoning_tokens) AS reasoning, sum(cached_tokens) AS cache_read,
                    sum(cache_write_tokens) AS cache_creation
             FROM usage_hourly, bounds
             WHERE hour >= extract(epoch FROM bounds.first::timestamp AT TIME ZONE $1)::bigint - 86400
               AND ($2::text IS NULL OR key_id = $2)
             GROUP BY 1
         )
         SELECT to_char(days.day, 'YYYY-MM-DD'),
                extract(epoch FROM days.day::timestamp AT TIME ZONE $1)::bigint,
                extract(epoch FROM (days.day + 1)::timestamp AT TIME ZONE $1)::bigint,
                coalesce(tokens, 0), coalesce(requests, 0), coalesce(requests - success, 0), coalesce(input, 0),
                coalesce(output, 0), coalesce(reasoning, 0), coalesce(cache_read, 0), coalesce(cache_creation, 0)
         FROM days LEFT JOIN usage USING (day) ORDER BY days.day",
    )
    .bind(&tz)
    .bind(scope.key_id.as_deref())
    .fetch_all(pool)
    .await?;
    let first: Option<i64> = sqlx::query_scalar("SELECT min(hour) FROM usage_hourly")
        .fetch_one(pool)
        .await?;
    Ok(json!({
        "as_of_ms": now * 1000,
        "timezone": tz,
        "first_stored_ms": first.map(|hour| hour * 1000),
        "days": rows.into_iter().map(|(day, from, to, tokens, requests, failures, input, output, reasoning, cache_read, cache_creation)| json!({
            "day": day,
            "from_ms": from * 1000,
            "to_ms": to * 1000 - 1,
            "tokens": tokens,
            "requests": requests,
            "failures": failures,
            "input": input,
            "output": output,
            "reasoning": reasoning,
            "cache_read": cache_read,
            "cache_creation": cache_creation,
        })).collect::<Vec<_>>(),
    }))
}

const CUBE_COLUMNS: [&str; 23] = [
    "bucket",
    "key",
    "call_point",
    "model",
    "provider",
    "credential",
    "requests",
    "failures",
    "input_tokens",
    "output_tokens",
    "reasoning_tokens",
    "cached_tokens",
    "cache_read_tokens",
    "cache_creation_tokens",
    "total_tokens",
    "net_tokens",
    "latency_sum_ms",
    "ttft_sum_ms",
    "ttft_count",
    "cost_nanos",
    "priced_requests",
    "costed_requests",
    "peak_tps_milli",
];

const CUBE_DIMS: [Dim; 5] = [
    Dim::Key,
    Dim::Model,
    Dim::Upstream,
    Dim::Channel,
    Dim::Credential,
];

fn insights_bucket(filters: &Filters, span: i64) -> Result<Bucket> {
    Ok(
        match filters.get("bucket").map(String::as_str).unwrap_or("auto") {
            "auto" | "" if span <= 2 * 86_400 => Bucket::Secs(3_600),
            "auto" | "" if span <= 92 * 86_400 => Bucket::Calendar("day"),
            "auto" | "" if span <= 2 * 366 * 86_400 => Bucket::Calendar("week"),
            "auto" | "" => Bucket::Calendar("month"),
            "hour" => Bucket::Secs(3_600),
            "day" => Bucket::Calendar("day"),
            "week" => Bucket::Calendar("week"),
            "month" => Bucket::Calendar("month"),
            _ => return Err(Fault::Bad("时间粒度无效")),
        },
    )
}

/// The Insights cube: every dimension tuple's usage per bucket, for the window and the period
/// before it, with dictionary-encoded dimension values.
pub(crate) async fn insights_cube(
    pool: &PgPool,
    filters: &Filters,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let window = resolve_window(pool, filters, "7d", now).await?;
    let scope = Scope::from_filters(filters);
    let mut bucket = insights_bucket(filters, window.to - window.from)?;
    if bucket == Bucket::Secs(3_600) && (window.to - window.from) / 3_600 > 24 * 92 {
        bucket = Bucket::Calendar("day");
    }
    let logs = logs_cover(pool, window.from).await?;
    let grid = Grid::new(pool, bucket, window.from, window.to, &window.tz).await?;
    let groups = aggregate(
        pool,
        logs,
        window.from,
        window.to,
        &scope,
        Some(&grid),
        &CUBE_DIMS,
    )
    .await?;
    let compare = comparison_window(pool, &window, now).await?;
    let (previous, previous_grid) = match compare {
        Some((from, to, _)) => {
            let logs = logs_cover(pool, from).await?;
            let grid = Grid::new(pool, bucket, from, to, &window.tz).await?;
            (
                aggregate(pool, logs, from, to, &scope, Some(&grid), &CUBE_DIMS).await?,
                Some(grid),
            )
        }
        None => (Vec::new(), None),
    };

    let mut dictionaries: [Vec<String>; 5] = Default::default();
    let mut lookup: [HashMap<String, usize>; 5] = Default::default();
    let mut encode = |dim: usize, value: &str| -> usize {
        if let Some(&index) = lookup[dim].get(value) {
            return index;
        }
        let index = dictionaries[dim].len();
        dictionaries[dim].push(value.to_owned());
        lookup[dim].insert(value.to_owned(), index);
        index
    };
    let mut encode_rows = |groups: &[Group], grid: &Grid| -> Vec<Vec<f64>> {
        let index = grid.index();
        groups
            .iter()
            .filter_map(|group| {
                let bucket = *index.get(&group.t?)?;
                let m = &group.m;
                let mut cells = vec![bucket as f64];
                for (dim, value) in group.dims.iter().enumerate() {
                    cells.push(encode(dim, value) as f64);
                }
                cells.extend([
                    m.requests,
                    m.failures(),
                    m.input,
                    m.output,
                    m.reasoning,
                    m.cached,
                    m.cached,
                    m.cache_write,
                    m.total,
                    m.net(),
                    m.latency,
                    m.ttft,
                    m.ttft_n,
                    m.cost_nanos() as f64,
                    m.priced,
                    m.priced,
                    (m.peak_tps * 1000.0).round(),
                ]);
                Some(cells)
            })
            .collect()
    };
    let rows = encode_rows(&groups, &grid);
    let previous_rows = previous_grid
        .as_ref()
        .map(|grid| encode_rows(&previous, grid))
        .unwrap_or_default();
    let [keys, call_points, models, providers, credentials] = dictionaries;
    Ok(json!({
        "window": {
            "preset": window.preset.clone().unwrap_or_else(|| "custom".into()),
            "from": window.from * 1000,
            "to": window.to * 1000 - 1,
            "open_end": window.open_end,
            "bucket": grid.bucket.name(),
            "timezone": window.tz,
            "widened": false,
        },
        "compare_window": compare.map(|(from, to, _)| json!({"from": from * 1000, "to": to * 1000 - 1})),
        "bucket_starts": grid.starts.iter().map(|start| start * 1000).collect::<Vec<_>>(),
        "dims": {
            "keys": keys.iter().map(|id| match key_label(snapshot, id) {
                Some(name) => json!({"id": id, "alias": name, "is_client_key": true}),
                None => json!({"id": id, "is_client_key": true}),
            }).collect::<Vec<_>>(),
            "call_points": call_points,
            "models": models,
            "providers": providers,
            "credentials": credentials.iter().map(|id| json!({"auth_index": id, "auth_type": "api_key"})).collect::<Vec<_>>(),
        },
        "columns": CUBE_COLUMNS,
        "rows": rows,
        "previous_rows": previous_rows,
        "coverage": {
            "fact_requests": if logs { 0.0 } else { total(&groups).requests },
            "detail_requests": if logs { total(&groups).requests } else { 0.0 },
        },
    }))
}

/// Usage by weekday and hour of day in the viewer's zone, over the window.
pub(crate) async fn insights_rhythm(pool: &PgPool, filters: &Filters, now: i64) -> Result<Value> {
    let window = resolve_window(pool, filters, "7d", now).await?;
    let scope = Scope::from_filters(filters);
    let logs = logs_cover(pool, window.from).await?;
    let mut query = QueryBuilder::new("WITH src AS (");
    push_source(&mut query, logs, window.from, window.to, &scope);
    query.push(") SELECT (extract(isodow FROM to_timestamp(ts) AT TIME ZONE ");
    query.push_bind(window.tz.clone());
    query.push(") - 1)::int, extract(hour FROM to_timestamp(ts) AT TIME ZONE ");
    query.push_bind(window.tz.clone());
    query.push(
        ")::int, sum(requests), sum(total),
           sum(greatest(input - cached - cache_write, 0) + output), sum(cost)
         FROM src GROUP BY 1, 2 ORDER BY 1, 2",
    );
    let rows = query.build().fetch_all(pool).await?;
    let mut cells = Vec::with_capacity(rows.len());
    for row in rows {
        let cost: Option<f64> = row.try_get(5)?;
        cells.push(json!({
            "weekday": row.try_get::<i32, _>(0)?,
            "hour": row.try_get::<i32, _>(1)?,
            "requests": row.try_get::<Option<f64>, _>(2)?.unwrap_or(0.0),
            "total_tokens": row.try_get::<Option<f64>, _>(3)?.unwrap_or(0.0),
            "net_tokens": row.try_get::<Option<f64>, _>(4)?.unwrap_or(0.0),
            "cost_nanos": (cost.unwrap_or(0.0) * 1e9).round(),
        }));
    }
    Ok(json!({
        "window": {
            "preset": window.preset.clone().unwrap_or_else(|| "custom".into()),
            "from": window.from * 1000,
            "to": window.to * 1000 - 1,
            "open_end": window.open_end,
            "bucket": "hour",
            "timezone": window.tz,
            "widened": false,
        },
        "cells": cells,
    }))
}

/// A request-list query: every value of every parameter, since list filters repeat a key to mean
/// "any of these".
pub(crate) struct ListQuery {
    pairs: Vec<(String, String)>,
}

impl ListQuery {
    pub(crate) fn parse(raw: Option<&str>) -> Self {
        Self {
            pairs: url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes())
                .into_owned()
                .filter(|(_, value)| !value.is_empty())
                .collect(),
        }
    }

    fn all(&self, key: &str) -> Vec<String> {
        self.pairs
            .iter()
            .filter(|(k, _)| k == key)
            .map(|(_, v)| v.clone())
            .collect()
    }

    fn one(&self, key: &str) -> Option<&str> {
        self.pairs
            .iter()
            .rev()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    fn filters(&self) -> Filters {
        self.pairs.iter().cloned().collect()
    }

    fn number(&self, key: &str) -> Result<Option<f64>> {
        self.one(key)
            .map(|v| v.parse::<f64>().map_err(|_| Fault::Bad("筛选条件无效")))
            .transpose()
    }
}

/// The list's multi-value filters and the log columns they match. `model` is the upstream model
/// the gateway called; `model_alias` is the model the client asked for.
const LIST_FILTERS: [(&str, &str); 7] = [
    ("model", "coalesce(data->>'upstream_model', data->>'model')"),
    (
        "response_model",
        "coalesce(data->>'upstream_model', data->>'model')",
    ),
    ("model_alias", "data->>'model'"),
    ("provider", "data->>'channel_id'"),
    (
        "auth_index",
        "coalesce(data->>'upstream_key_id', data->>'channel_id')",
    ),
    ("api_key", "coalesce(data->>'key_id', '')"),
    ("executor", "data->>'api'"),
];

fn push_list_filters(
    query: &mut QueryBuilder<'_, Postgres>,
    list: &ListQuery,
    window: &Window,
) -> Result<()> {
    query
        .push(" WHERE at >= ")
        .push_bind(window.from)
        .push(" AND at < ")
        .push_bind(window.to);
    for (key, column) in LIST_FILTERS {
        let values = list.all(key);
        if !values.is_empty() {
            query
                .push(" AND ")
                .push(column)
                .push(" = ANY(")
                .push_bind(values)
                .push(")");
        }
    }
    let sources = list.all("source");
    if !sources.is_empty() {
        query
            .push(" AND coalesce(data->>'origin', 'openai') = ANY(")
            .push_bind(sources)
            .push(")");
    }
    match list.one("result") {
        Some("success") => {
            query.push(" AND data->>'outcome' = 'success'");
        }
        Some("failed") => {
            query.push(" AND data->>'outcome' <> 'success'");
        }
        _ => {}
    }
    match list.one("failure") {
        Some("rate_limited_429") => {
            query.push(" AND data->>'outcome' <> 'success' AND (data->>'status')::int = 429");
        }
        Some("upstream_5xx") => {
            query.push(" AND data->>'outcome' <> 'success' AND (data->>'status')::int >= 500");
        }
        Some("stream_truncated") => {
            query.push(" AND data->>'outcome' IN ('incomplete', 'cancelled')");
        }
        Some("other_failures") => {
            query.push(
                " AND data->>'outcome' = 'failed' AND coalesce((data->>'status')::int, 0) <> 429
                  AND coalesce((data->>'status')::int, 0) < 500",
            );
        }
        _ => {}
    }
    match list.one("transport") {
        Some("stream") => {
            query.push(" AND data->>'ttft_ms' IS NOT NULL");
        }
        Some("non_stream") => {
            query.push(" AND data->>'ttft_ms' IS NULL");
        }
        _ => {}
    }
    match list.one("cost") {
        Some("priced") => {
            query.push(" AND data->>'cost_usd' IS NOT NULL");
        }
        Some("unpriced") => {
            query.push(" AND data->>'cost_usd' IS NULL");
        }
        _ => {}
    }
    for (key, column) in [("request_id", "request_id"), ("endpoint", "data->>'api'")] {
        if let Some(value) = list.one(key) {
            query
                .push(" AND ")
                .push(column)
                .push(" ILIKE ")
                .push_bind(format!("%{value}%"));
        }
    }
    if let Some(q) = list.one("q").map(str::trim).filter(|q| !q.is_empty()) {
        let pattern = format!("%{q}%");
        query
            .push(" AND (request_id ILIKE ")
            .push_bind(pattern.clone());
        for column in [
            "data->>'model'",
            "data->>'upstream_model'",
            "data->>'upstream_request_id'",
            "data->>'error'",
        ] {
            query
                .push(" OR ")
                .push(column)
                .push(" ILIKE ")
                .push_bind(pattern.clone());
        }
        query.push(")");
    }
    for (range, column) in [
        ("latency", "(data->>'elapsed_ms')::float8"),
        ("tokens", "(data->'usage'->>'total_tokens')::float8"),
        ("cost", "(data->>'cost_usd')::float8"),
    ] {
        if let Some(min) = list.number(&format!("{range}_min"))? {
            query.push(" AND ").push(column).push(" >= ").push_bind(min);
        }
        if let Some(max) = list.number(&format!("{range}_max"))? {
            query.push(" AND ").push(column).push(" <= ").push_bind(max);
        }
    }
    Ok(())
}

/// A stable numeric id for a request, for list selection and keyed rendering.
fn request_number(request_id: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in request_id.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash & ((1 << 52) - 1)
}

fn usage_event(data: &Value, snapshot: &Snapshot) -> Value {
    let text = |key: &str| data[key].as_str().unwrap_or_default();
    let number = |value: &Value| value.as_f64().unwrap_or(0.0);
    let usage = &data["usage"];
    let request_id = text("request_id");
    let key_id = text("key_id");
    let channel_id = text("channel_id");
    let upstream_key = data["upstream_key_id"].as_str().unwrap_or(channel_id);
    let model = data["upstream_model"]
        .as_str()
        .filter(|m| !m.is_empty())
        .unwrap_or(text("model"));
    let failed = text("outcome") != "success";
    let input = number(&usage["input_tokens"]);
    let output = number(&usage["output_tokens"]);
    let cached = number(&usage["cached_tokens"]);
    let total = usage["total_tokens"].as_f64().unwrap_or(input + output);
    json!({
        "id": request_number(request_id),
        "event_key": request_id,
        "request_id": request_id,
        "timestamp_ms": data["at"].as_i64().unwrap_or_default() * 1000,
        "provider": channel_id,
        "endpoint": text("api"),
        "executor_type": text("api"),
        "auth_type": "api_key",
        "auth_index": upstream_key,
        "api_group_key": key_id,
        "api_group_label": key_label(snapshot, key_id),
        "api_key_alias": key_label(snapshot, key_id),
        "source": data["origin"].as_str().unwrap_or("openai"),
        "model": model,
        "model_alias": text("model"),
        "response_model": data["upstream_model"],
        "failed": failed,
        "fail_status_code": if failed { data["status"].clone() } else { Value::Null },
        "generate": true,
        "stream": !data["ttft_ms"].is_null(),
        "latency_ms": number(&data["elapsed_ms"]).round(),
        "ttft_ms": data["ttft_ms"].as_f64().map(f64::round),
        "tokens": {
            "input": input,
            "output": output,
            "reasoning": number(&usage["reasoning_tokens"]),
            "cached": cached,
            "cache_read": cached,
            "cache_creation": number(&usage["cache_write_tokens"]),
            "total": total,
        },
        "has_request_log": false,
        "cost_usd": data["cost_usd"],
        "pricing_status": if data["cost_usd"].is_null() { "unpriced" } else { "priced" },
        "outcome": text("outcome"),
        "error": data["error"],
    })
}

/// One page of the request list, newest first, in the shape the console's request list reads.
pub(crate) async fn requests(
    pool: &PgPool,
    raw: Option<&str>,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let list = ListQuery::parse(raw);
    let window = resolve_window(pool, &list.filters(), "1h", now).await?;
    let limit = list
        .one("limit")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(100)
        .clamp(1, 500);
    let offset = list
        .one("cursor")
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(0)
        .max(0);
    let mut query = QueryBuilder::new("SELECT data FROM request_logs");
    push_list_filters(&mut query, &list, &window)?;
    query
        .push(" ORDER BY at DESC, request_id DESC LIMIT ")
        .push_bind(limit + 1)
        .push(" OFFSET ")
        .push_bind(offset);
    let mut rows: Vec<Value> = query.build_query_scalar().fetch_all(pool).await?;
    let has_more = rows.len() as i64 > limit;
    rows.truncate(limit as usize);
    let mut page = json!({
        "window": {"from": window.from * 1000, "to": window.to * 1000, "preset": window.preset},
        "items": rows.iter().map(|row| usage_event(row, snapshot)).collect::<Vec<_>>(),
        "has_more": has_more,
        "limit": limit,
        "total": Value::Null,
    });
    if has_more {
        page["next_cursor"] = json!((offset + limit).to_string());
    }
    let mut count = QueryBuilder::new("SELECT count(*) FROM request_logs");
    push_list_filters(&mut count, &list, &window)?;
    let total: i64 = count.build_query_scalar().fetch_one(pool).await?;
    page["total"] = json!(total);
    Ok(page)
}

/// One stored request in the request list's shape, with the gateway's own record beside it.
pub(crate) async fn request_detail(
    pool: &PgPool,
    request_id: &str,
    snapshot: &Snapshot,
) -> Result<Option<Value>> {
    let row: Option<Value> =
        sqlx::query_scalar("SELECT data FROM request_logs WHERE request_id = $1")
            .bind(request_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|data| json!({"event": usage_event(&data, snapshot), "record": data})))
}

/// The values each list filter can take within the window, with how many requests carry each.
pub(crate) async fn request_facets(
    pool: &PgPool,
    raw: Option<&str>,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let list = ListQuery::parse(raw);
    let window = resolve_window(pool, &list.filters(), "1h", now).await?;
    let mut facets = serde_json::Map::new();
    let columns = [
        (
            "models",
            "coalesce(data->>'upstream_model', data->>'model')",
        ),
        ("model_aliases", "data->>'model'"),
        ("providers", "data->>'channel_id'"),
        (
            "auth_indexes",
            "coalesce(data->>'upstream_key_id', data->>'channel_id')",
        ),
        ("api_group_keys", "coalesce(data->>'key_id', '')"),
        ("sources", "coalesce(data->>'origin', 'openai')"),
        ("executors", "data->>'api'"),
    ];
    for (name, column) in columns {
        let mut query = QueryBuilder::new("SELECT ");
        query
            .push(column)
            .push(" AS value, count(*) FROM request_logs WHERE at >= ");
        query
            .push_bind(window.from)
            .push(" AND at < ")
            .push_bind(window.to);
        query.push(" GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 200");
        let rows: Vec<(Option<String>, i64)> = query.build_query_as().fetch_all(pool).await?;
        let values: Vec<Value> = rows
            .into_iter()
            .filter_map(|(value, requests)| {
                let value = value?;
                let mut entry = json!({"value": value, "requests": requests});
                if name == "api_group_keys" {
                    if let Some(label) = key_label(snapshot, &value) {
                        entry["alias"] = json!(label);
                    }
                }
                Some(entry)
            })
            .collect();
        facets.insert(name.into(), Value::Array(values));
    }
    for name in [
        "auth_types",
        "reasoning_efforts",
        "service_tiers",
        "resolved_service_tiers",
    ] {
        facets.insert(name.into(), json!([]));
    }
    let bucket = auto_bucket(window.to - window.from, 120);
    Ok(json!({
        "window": {"from": window.from * 1000, "to": window.to * 1000, "bucket_ms": bucket.secs() * 1000},
        "facets": facets,
    }))
}

/// The log column a trends grouping reads, and how its ids are named.
fn trend_dimension(group_by: &str) -> Result<&'static str> {
    Ok(match group_by {
        "model" => "coalesce(data->>'upstream_model', data->>'model', '')",
        "call_point" => "coalesce(data->>'model', '')",
        "key" => "coalesce(data->>'key_id', '')",
        "provider" => "coalesce(data->>'channel_id', '')",
        "credential" => "coalesce(data->>'upstream_key_id', data->>'channel_id', '')",
        _ => return Err(Fault::Bad("分组方式无效")),
    })
}

fn group_name(group_by: &str, id: &str, snapshot: &Snapshot) -> Value {
    let label = match group_by {
        "key" => key_label(snapshot, id)
            .unwrap_or_else(|| format!("已删除密钥 {}", &id[..id.len().min(8)])),
        "provider" => snapshot
            .channels
            .iter()
            .find(|channel| channel.id == id)
            .map(|channel| channel.name.clone())
            .unwrap_or_else(|| {
                if id.is_empty() {
                    "未路由".into()
                } else {
                    format!("已删除渠道 {}", &id[..id.len().min(8)])
                }
            }),
        "credential" => snapshot
            .channels
            .iter()
            .find_map(|channel| {
                if channel.id == id {
                    return Some(format!("{}（主密钥）", channel.name));
                }
                channel
                    .upstream_keys
                    .iter()
                    .find(|key| key.id == id)
                    .map(|key| {
                        format!(
                            "{}（{}）",
                            channel.name,
                            if key.name.is_empty() {
                                &key.id
                            } else {
                                &key.name
                            }
                        )
                    })
            })
            .unwrap_or_else(|| {
                if id.is_empty() {
                    "未路由".into()
                } else {
                    id.to_owned()
                }
            }),
        _ => {
            if id.is_empty() {
                "未记录".into()
            } else {
                id.to_owned()
            }
        }
    };
    let mut name = json!({"id": id, "label": label});
    if group_by == "key" {
        if let Some(key) = snapshot.keys.iter().find(|key| key.id == id) {
            name["alias"] = json!(key.name);
        }
    }
    if id.is_empty() {
        name["filter_disabled"] = json!(true);
    }
    name
}

fn insights_window_json(window: &Window, grid: &Grid) -> Value {
    json!({
        "preset": window.preset.clone().unwrap_or_else(|| "custom".into()),
        "from": window.from * 1000,
        "to": window.to * 1000 - 1,
        "open_end": window.open_end,
        "bucket": grid.bucket.name(),
        "timezone": window.tz,
        "widened": false,
    })
}

#[derive(Default, Clone)]
struct TrendCell {
    requests: f64,
    failures: f64,
    input: f64,
    output: f64,
    reasoning: f64,
    cached: f64,
    cache_write: f64,
    total: f64,
    cost: f64,
    priced: f64,
}

impl TrendCell {
    fn net(&self) -> f64 {
        (self.input - self.cached - self.cache_write).max(0.0) + self.output
    }

    fn add(&mut self, other: &TrendCell) {
        self.requests += other.requests;
        self.failures += other.failures;
        self.input += other.input;
        self.output += other.output;
        self.reasoning += other.reasoning;
        self.cached += other.cached;
        self.cache_write += other.cache_write;
        self.total += other.total;
        self.cost += other.cost;
        self.priced += other.priced;
    }

    fn measures(&self) -> Value {
        json!({
            "requests": self.requests,
            "net_tokens": self.net(),
            "total_tokens": self.total,
            "cost_nanos": (self.cost * 1e9).round(),
        })
    }
}

/// Per-bucket, per-group usage rows from the request logs inside `[from, to)`.
async fn trend_cells(
    pool: &PgPool,
    list: &ListQuery,
    window: &Window,
    grid: &Grid,
    dimension: &str,
) -> Result<Vec<(i64, String, TrendCell)>> {
    let mut query = QueryBuilder::new("WITH src AS (SELECT at AS ts, data FROM request_logs");
    push_list_filters(&mut query, list, window)?;
    query.push(") SELECT ");
    grid.push_expr(&mut query);
    query.push(" AS t, ").push(dimension.replace("data->", "src.data->")).push(
        " AS g, count(*)::float8, count(*) FILTER (WHERE data->>'outcome' <> 'success')::float8,
           coalesce(sum((data->'usage'->>'input_tokens')::float8), 0), coalesce(sum((data->'usage'->>'output_tokens')::float8), 0),
           coalesce(sum((data->'usage'->>'reasoning_tokens')::float8), 0), coalesce(sum((data->'usage'->>'cached_tokens')::float8), 0),
           coalesce(sum((data->'usage'->>'cache_write_tokens')::float8), 0), coalesce(sum((data->'usage'->>'total_tokens')::float8), 0),
           coalesce(sum((data->>'cost_usd')::float8), 0), count(data->>'cost_usd')::float8
         FROM src GROUP BY 1, 2",
    );
    let rows = query.build().fetch_all(pool).await?;
    let mut cells = Vec::with_capacity(rows.len());
    for row in rows {
        let get = |i: usize| row.try_get::<Option<f64>, _>(i).map(|v| v.unwrap_or(0.0));
        cells.push((
            row.try_get::<i64, _>(0)?,
            row.try_get::<Option<String>, _>(1)?.unwrap_or_default(),
            TrendCell {
                requests: get(2)?,
                failures: get(3)?,
                input: get(4)?,
                output: get(5)?,
                reasoning: get(6)?,
                cached: get(7)?,
                cache_write: get(8)?,
                total: get(9)?,
                cost: get(10)?,
                priced: get(11)?,
            },
        ));
    }
    Ok(cells)
}

/// The trends page's usage read: cumulative net tokens against the previous period, each group's
/// share per bucket, and the groups that moved most.
pub(crate) async fn trends_usage(
    pool: &PgPool,
    raw: Option<&str>,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let list = ListQuery::parse(raw);
    let filters = list.filters();
    let window = resolve_window(pool, &filters, "7d", now).await?;
    let group_by = list.one("group_by").unwrap_or("model").to_owned();
    let dimension = trend_dimension(&group_by)?;
    let grid = Grid::new(
        pool,
        insights_bucket(&filters, window.to - window.from)?,
        window.from,
        window.to,
        &window.tz,
    )
    .await?;
    let cells = trend_cells(pool, &list, &window, &grid, dimension).await?;
    let compare = comparison_window(pool, &window, now).await?;
    let (previous, previous_grid) = match compare {
        Some((from, to, _)) => {
            let previous_window = Window {
                from,
                to,
                ..window.clone()
            };
            let grid = Grid::new(pool, grid.bucket, from, to, &window.tz).await?;
            (
                trend_cells(pool, &list, &previous_window, &grid, dimension).await?,
                Some(grid),
            )
        }
        None => (Vec::new(), None),
    };
    let index = grid.index();
    let mut totals = TrendCell::default();
    let mut per_bucket = vec![TrendCell::default(); grid.starts.len()];
    let mut per_group: BTreeMap<String, (TrendCell, Vec<TrendCell>)> = BTreeMap::new();
    for (t, group, cell) in &cells {
        totals.add(cell);
        let Some(&i) = index.get(t) else { continue };
        per_bucket[i].add(cell);
        let entry = per_group.entry(group.clone()).or_insert_with(|| {
            (
                TrendCell::default(),
                vec![TrendCell::default(); grid.starts.len()],
            )
        });
        entry.0.add(cell);
        entry.1[i].add(cell);
    }
    let mut previous_total = TrendCell::default();
    let mut previous_buckets =
        vec![TrendCell::default(); previous_grid.as_ref().map_or(0, |g| g.starts.len())];
    let mut previous_groups: HashMap<String, TrendCell> = HashMap::new();
    if let Some(previous_grid) = &previous_grid {
        let previous_index = previous_grid.index();
        for (t, group, cell) in &previous {
            previous_total.add(cell);
            if let Some(&i) = previous_index.get(t) {
                previous_buckets[i].add(cell);
            }
            previous_groups.entry(group.clone()).or_default().add(cell);
        }
    }
    let mut cumulative = TrendCell::default();
    let mut previous_cumulative = TrendCell::default();
    let buckets: Vec<Value> = grid
        .starts
        .iter()
        .zip(&per_bucket)
        .enumerate()
        .map(|(i, (start, cell))| {
            cumulative.add(cell);
            let mut bucket = cell.measures();
            bucket["start_ms"] = json!(start * 1000);
            bucket["cum_net_tokens"] = json!(cumulative.net());
            bucket["cum_total_tokens"] = json!(cumulative.total);
            bucket["cum_requests"] = json!(cumulative.requests);
            bucket["cum_cost_nanos"] = json!((cumulative.cost * 1e9).round());
            bucket["prompt_tokens"] = json!(cell.input);
            bucket["completion_tokens"] = json!(cell.output);
            bucket["reasoning_tokens"] = json!(cell.reasoning);
            bucket["cache_read_tokens"] = json!(cell.cached);
            if cell.input > 0.0 {
                bucket["cache_rate"] = json!((cell.cached / cell.input * 100.0).min(99.9));
            }
            if cell.output > 0.0 {
                bucket["reasoning_share"] =
                    json!((cell.reasoning / cell.output * 100.0).min(100.0));
            }
            if let Some(prev) = previous_buckets.get(i) {
                previous_cumulative.add(prev);
                bucket["compare_net_tokens"] = json!(prev.net());
                bucket["compare_cum_net_tokens"] = json!(previous_cumulative.net());
                bucket["compare_total_tokens"] = json!(prev.total);
                bucket["compare_cum_total_tokens"] = json!(previous_cumulative.total);
                bucket["compare_requests"] = json!(prev.requests);
                bucket["compare_cum_requests"] = json!(previous_cumulative.requests);
            }
            bucket
        })
        .collect();
    let mut ranked: Vec<(String, TrendCell, Vec<TrendCell>)> =
        per_group.into_iter().map(|(g, (c, b))| (g, c, b)).collect();
    ranked.sort_by(|a, b| b.1.net().total_cmp(&a.1.net()).then_with(|| a.0.cmp(&b.0)));
    let series_of = |id: &str, folded: bool, cell: &TrendCell, buckets: &[TrendCell]| {
        let mut value = if folded {
            json!({"id": "", "label": "其他"})
        } else {
            group_name(&group_by, id, snapshot)
        };
        let measures = cell.measures();
        for (k, v) in measures.as_object().unwrap() {
            value[k] = v.clone();
        }
        value["folded"] = json!(folded);
        value["buckets"] = json!(grid
            .starts
            .iter()
            .zip(buckets)
            .filter(|(_, c)| c.requests > 0.0)
            .map(|(start, c)| {
                let mut b = c.measures();
                b["start_ms"] = json!(start * 1000);
                b
            })
            .collect::<Vec<_>>());
        value
    };
    let mut series: Vec<Value> = ranked
        .iter()
        .take(RANKED_GROUPS)
        .map(|(id, c, b)| series_of(id, false, c, b))
        .collect();
    if ranked.len() > RANKED_GROUPS {
        let mut rest = TrendCell::default();
        let mut rest_buckets = vec![TrendCell::default(); grid.starts.len()];
        for (_, c, b) in &ranked[RANKED_GROUPS..] {
            rest.add(c);
            for (i, cell) in b.iter().enumerate() {
                rest_buckets[i].add(cell);
            }
        }
        series.push(series_of("", true, &rest, &rest_buckets));
    }
    // Movers: groups whose net tokens changed most against the previous period, with a Poisson-ish
    // z score on request counts so a handful of calls does not read as a trend.
    let mut movers: Vec<Value> = Vec::new();
    let mut ids: Vec<&String> = ranked.iter().map(|(id, ..)| id).collect();
    for id in previous_groups.keys() {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    for id in ids {
        let current = ranked
            .iter()
            .find(|(g, ..)| g == id)
            .map(|(_, c, _)| c.clone())
            .unwrap_or_default();
        let before = previous_groups.get(id).cloned().unwrap_or_default();
        let delta = current.net() - before.net();
        let z = (current.requests - before.requests)
            / (current.requests + before.requests).max(1.0).sqrt();
        let status = if before.requests == 0.0 && current.requests > 0.0 {
            "new"
        } else if z.abs() < 1.0 {
            "quiet"
        } else if delta > 0.0 {
            "rising"
        } else {
            "falling"
        };
        let mut item = group_name(&group_by, id, snapshot);
        item["net_tokens"] = json!(current.net());
        item["requests"] = json!(current.requests);
        item["baseline_net_tokens"] = json!(before.net());
        item["baseline_requests"] = json!(before.requests);
        item["delta_net_tokens"] = json!(delta);
        item["delta_requests"] = json!(current.requests - before.requests);
        if before.net() > 0.0 {
            item["delta_percent"] = json!(delta / before.net() * 100.0);
        }
        item["z_score"] = json!(z);
        item["status"] = json!(status);
        movers.push(item);
    }
    let delta_of = |item: &Value| item["delta_net_tokens"].as_f64().unwrap_or(0.0);
    let mut risers: Vec<Value> = movers
        .iter()
        .filter(|m| delta_of(m) > 0.0 && m["status"] != "quiet")
        .cloned()
        .collect();
    let mut fallers: Vec<Value> = movers
        .iter()
        .filter(|m| delta_of(m) < 0.0 && m["status"] != "quiet")
        .cloned()
        .collect();
    risers.sort_by(|a, b| delta_of(b).total_cmp(&delta_of(a)));
    fallers.sort_by(|a, b| delta_of(a).total_cmp(&delta_of(b)));
    risers.truncate(5);
    fallers.truncate(5);
    let groups: Vec<Value> = ranked
        .iter()
        .map(|(id, c, _)| {
            let mut name = group_name(&group_by, id, snapshot);
            name["requests"] = json!(c.requests);
            name
        })
        .collect();
    let mut totals_json = totals.measures();
    for (k, v) in [
        ("failures", totals.failures),
        ("prompt_tokens", totals.input),
        ("completion_tokens", totals.output),
        ("reasoning_tokens", totals.reasoning),
        ("cache_read_tokens", totals.cached),
        ("cache_creation_tokens", totals.cache_write),
        ("priced_requests", totals.priced),
        ("costed_requests", totals.priced),
    ] {
        totals_json[k] = json!(v);
    }
    totals_json["cache_rate"] =
        json!((totals.input > 0.0).then(|| (totals.cached / totals.input * 100.0).min(99.9)));
    totals_json["reasoning_share"] =
        json!((totals.output > 0.0).then(|| totals.reasoning / totals.output * 100.0));
    let compare_totals = compare.map(|_| {
        let mut value = previous_total.measures();
        value["baseline_requests"] = json!(previous_total.requests);
        value["baseline_net_tokens"] = json!(previous_total.net());
        value["baseline_total_tokens"] = json!(previous_total.total);
        value["baseline_cost_nanos"] = json!((previous_total.cost * 1e9).round());
        value
    });
    Ok(json!({
        "window": insights_window_json(&window, &grid),
        "compare_window": compare.map(|(from, to, _)| json!({"from": from * 1000, "to": to * 1000 - 1})),
        "group_by": group_by,
        "totals": totals_json,
        "compare_totals": compare_totals,
        "buckets": buckets,
        "groups": groups,
        "series": series,
        "movers": {"metric": "net_tokens", "risers": risers, "fallers": fallers},
        "coverage": {"fact_requests": 0, "detail_requests": totals.requests},
    }))
}

const TELEMETRY_COLUMNS: &str = "count(*)::float8,
    count(*) FILTER (WHERE data->>'outcome' = 'success')::float8,
    count(*) FILTER (WHERE data->>'outcome' <> 'success')::float8,
    count(*) FILTER (WHERE data->>'outcome' <> 'success' AND (data->>'status')::int = 429)::float8,
    count(*) FILTER (WHERE data->>'outcome' <> 'success' AND (data->>'status')::int >= 500)::float8,
    count(*) FILTER (WHERE data->>'outcome' IN ('incomplete', 'cancelled'))::float8,
    count(*) FILTER (WHERE data->>'outcome' = 'failed' AND coalesce((data->>'status')::int, 0) <> 429
                     AND coalesce((data->>'status')::int, 0) < 500)::float8,
    avg(tps), percentile_cont(0.5) WITHIN GROUP (ORDER BY tps), count(tps)::float8,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY ttft), percentile_cont(0.95) WITHIN GROUP (ORDER BY ttft), count(ttft)::float8,
    percentile_cont(0.5) WITHIN GROUP (ORDER BY latency), percentile_cont(0.95) WITHIN GROUP (ORDER BY latency), count(latency)::float8";

fn telemetry_summary(row: &PgRow, first: usize) -> std::result::Result<Value, sqlx::Error> {
    let get = |i: usize| row.try_get::<Option<f64>, _>(first + i);
    Ok(json!({
        "total_requests": get(0)?.unwrap_or(0.0),
        "success_requests": get(1)?.unwrap_or(0.0),
        "failed_requests": get(2)?.unwrap_or(0.0),
        "rate_limited_429": get(3)?.unwrap_or(0.0),
        "upstream_5xx": get(4)?.unwrap_or(0.0),
        "stream_truncated": get(5)?.unwrap_or(0.0),
        "force_cooldown": 0,
        "other_failures": get(6)?.unwrap_or(0.0),
        "model_substituted": 0,
        "tps_mean": get(7)?,
        "tps_p50": get(8)?,
        "tps_samples": get(9)?.unwrap_or(0.0),
        "ttft_p50_ms": get(10)?,
        "ttft_p95_ms": get(11)?,
        "ttft_samples": get(12)?.unwrap_or(0.0),
        "latency_p50_ms": get(13)?,
        "latency_p95_ms": get(14)?,
        "latency_samples": get(15)?.unwrap_or(0.0),
    }))
}

/// The trends page's telemetry read: streaming speed, latency percentiles and failures, for the
/// window, per bucket and per group, with a sample of individual requests for the scatter plot.
pub(crate) async fn trends_telemetry(
    pool: &PgPool,
    raw: Option<&str>,
    snapshot: &Snapshot,
    now: i64,
) -> Result<Value> {
    let list = ListQuery::parse(raw);
    let filters = list.filters();
    let window = resolve_window(pool, &filters, "7d", now).await?;
    let group_by = list.one("group_by").unwrap_or("model").to_owned();
    let dimension = trend_dimension(&group_by)?;
    let include_ttft = list.one("tps_mode") == Some("include_ttft");
    let grid = Grid::new(
        pool,
        insights_bucket(&filters, window.to - window.from)?,
        window.from,
        window.to,
        &window.tz,
    )
    .await?;
    let tps = if include_ttft {
        "CASE WHEN (data->'usage'->>'output_tokens')::float8 > 0 AND (data->>'elapsed_ms')::float8 > 0
              THEN (data->'usage'->>'output_tokens')::float8 / ((data->>'elapsed_ms')::float8 / 1000.0) END"
    } else {
        "CASE WHEN data->>'ttft_ms' IS NOT NULL AND (data->'usage'->>'output_tokens')::float8 > 0
                   AND (data->>'elapsed_ms')::float8 > (data->>'ttft_ms')::float8 + 50
              THEN (data->'usage'->>'output_tokens')::float8 / (((data->>'elapsed_ms')::float8 - (data->>'ttft_ms')::float8) / 1000.0) END"
    };
    let mut query = QueryBuilder::new("WITH src AS (SELECT at AS ts, data, ");
    query.push(tps).push(
        " AS tps, (data->>'ttft_ms')::float8 AS ttft, (data->>'elapsed_ms')::float8 AS latency, ",
    );
    query.push(dimension).push(" AS g FROM request_logs");
    push_list_filters(&mut query, &list, &window)?;
    query
        .push(") SELECT grouping(t)::int, grouping(g)::int, t, g, ")
        .push(TELEMETRY_COLUMNS);
    query.push(" FROM (SELECT *, ");
    grid.push_expr(&mut query);
    query.push(" AS t FROM src) AS bucketed GROUP BY GROUPING SETS ((), (t), (g), (t, g))");
    let rows = query.build().fetch_all(pool).await?;
    let mut summary = Value::Null;
    let mut buckets: Vec<Value> = Vec::new();
    let mut groups: BTreeMap<String, (Value, Vec<Value>)> = BTreeMap::new();
    for row in &rows {
        let (gt, gg): (i32, i32) = (row.try_get(0)?, row.try_get(1)?);
        let t: Option<i64> = row.try_get(2)?;
        let g: Option<String> = row.try_get(3)?;
        let mut value = telemetry_summary(row, 4)?;
        match (gt, gg) {
            (1, 1) => summary = value,
            (0, 1) => {
                value["start_ms"] = json!(t.unwrap_or_default() * 1000);
                buckets.push(value);
            }
            (1, 0) => {
                groups
                    .entry(g.unwrap_or_default())
                    .or_insert_with(|| (Value::Null, Vec::new()))
                    .0 = value
            }
            _ => {
                value["start_ms"] = json!(t.unwrap_or_default() * 1000);
                groups
                    .entry(g.unwrap_or_default())
                    .or_insert_with(|| (Value::Null, Vec::new()))
                    .1
                    .push(value);
            }
        }
    }
    if summary.is_null() {
        summary = json!({
            "total_requests": 0, "success_requests": 0, "failed_requests": 0, "rate_limited_429": 0, "upstream_5xx": 0,
            "stream_truncated": 0, "force_cooldown": 0, "other_failures": 0, "model_substituted": 0,
            "tps_mean": null, "tps_p50": null, "tps_samples": 0, "ttft_p50_ms": null, "ttft_p95_ms": null, "ttft_samples": 0,
            "latency_p50_ms": null, "latency_p95_ms": null, "latency_samples": 0,
        });
    }
    buckets.sort_by_key(|b| b["start_ms"].as_i64());
    let mut ranked: Vec<(String, Value, Vec<Value>)> =
        groups.into_iter().map(|(g, (s, b))| (g, s, b)).collect();
    ranked.sort_by(|a, b| {
        b.1["total_requests"]
            .as_f64()
            .unwrap_or(0.0)
            .total_cmp(&a.1["total_requests"].as_f64().unwrap_or(0.0))
    });
    let series: Vec<Value> = ranked
        .iter()
        .take(RANKED_GROUPS)
        .map(|(id, summary, b)| {
            let mut value = group_name(&group_by, id, snapshot);
            for (k, v) in summary.as_object().into_iter().flatten() {
                value[k] = v.clone();
            }
            let mut b = b.clone();
            b.sort_by_key(|x| x["start_ms"].as_i64());
            value["buckets"] = json!(b);
            value
        })
        .collect();
    let names: Vec<Value> = ranked
        .iter()
        .map(|(id, ..)| group_name(&group_by, id, snapshot))
        .collect();

    let mut scatter_query = QueryBuilder::new("SELECT at, data, ");
    scatter_query
        .push(tps)
        .push(" AS tps, ")
        .push(dimension)
        .push(" FROM request_logs");
    push_list_filters(&mut scatter_query, &list, &window)?;
    scatter_query.push(" ORDER BY random() LIMIT 600");
    let sample = scatter_query.build().fetch_all(pool).await?;
    let mut scatter = Vec::with_capacity(sample.len());
    for row in sample {
        let at: i64 = row.try_get(0)?;
        let data: Value = row.try_get(1)?;
        let tps: Option<f64> = row.try_get(2)?;
        let group: Option<String> = row.try_get(3)?;
        scatter.push(json!({
            "timestamp_ms": at * 1000,
            "group_id": group.unwrap_or_default(),
            "model": data["upstream_model"].as_str().or(data["model"].as_str()).unwrap_or_default(),
            "provider": data["channel_id"].as_str().unwrap_or_default(),
            "ttft_ms": data["ttft_ms"].as_f64(),
            "latency_ms": data["elapsed_ms"].as_f64(),
            "tps": tps,
            "output_tokens": data["usage"]["output_tokens"].as_f64().unwrap_or(0.0),
            "failed": data["outcome"] != "success",
            "model_substituted": false,
        }));
    }
    scatter.sort_by_key(|p| p["timestamp_ms"].as_i64());

    let mut failure_query = QueryBuilder::new(
        "SELECT coalesce(data->>'upstream_model', data->>'model', ''), coalesce(data->>'channel_id', ''), count(*)::float8,
                count(*) FILTER (WHERE data->>'outcome' <> 'success')::float8,
                count(*) FILTER (WHERE data->>'outcome' <> 'success' AND (data->>'status')::int = 429)::float8,
                count(*) FILTER (WHERE data->>'outcome' <> 'success' AND (data->>'status')::int >= 500)::float8,
                count(*) FILTER (WHERE data->>'outcome' IN ('incomplete', 'cancelled'))::float8,
                max(at) FILTER (WHERE data->>'outcome' <> 'success')
         FROM request_logs",
    );
    push_list_filters(&mut failure_query, &list, &window)?;
    failure_query.push(" GROUP BY 1, 2 HAVING count(*) FILTER (WHERE data->>'outcome' <> 'success') > 0 ORDER BY 4 DESC LIMIT 50");
    let failure_rows = failure_query.build().fetch_all(pool).await?;
    let mut failure_groups = Vec::with_capacity(failure_rows.len());
    for row in failure_rows {
        let model: String = row.try_get(0)?;
        let channel: String = row.try_get(1)?;
        let get = |i: usize| row.try_get::<Option<f64>, _>(i).map(|v| v.unwrap_or(0.0));
        let (total, failed, limited, server, truncated) =
            (get(2)?, get(3)?, get(4)?, get(5)?, get(6)?);
        let last: Option<i64> = row.try_get(7)?;
        failure_groups.push(json!({
            "model": model,
            "model_id": model,
            "provider": group_name("provider", &channel, snapshot)["label"],
            "provider_id": channel,
            "total_requests": total,
            "model_total_requests": total,
            "provider_total_requests": total,
            "failed_requests": failed,
            "rate_limited_429": limited,
            "upstream_5xx": server,
            "stream_truncated": truncated,
            "force_cooldown": 0,
            "other_failures": (failed - limited - server - truncated).max(0.0),
            "last_failed_at_ms": last.map(|at| at * 1000),
        }));
    }
    let horizon: Option<i64> = sqlx::query_scalar("SELECT min(at) FROM request_logs")
        .fetch_one(pool)
        .await?;
    Ok(json!({
        "window": insights_window_json(&window, &grid),
        "tps_mode": if include_ttft { "include_ttft" } else { "exclude_ttft" },
        "group_by": group_by,
        "summary": summary,
        "buckets": buckets,
        "groups": names,
        "series": series,
        "scatter": scatter,
        "substitution_pairs": [],
        "failure_groups": failure_groups,
        "coverage": {
            "fact_requests": 0,
            "retained_requests": summary["total_requests"],
            "retention_start_ms": horizon.map(|at| at * 1000),
            "is_truncated_by_retention": horizon.is_some_and(|at| at > window.from + 3_600),
        },
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn auto_bucket_keeps_points_bounded() {
        assert_eq!(auto_bucket(3_600, 120), Bucket::Secs(60));
        assert_eq!(auto_bucket(86_400, 120), Bucket::Secs(900));
        assert_eq!(auto_bucket(7 * 86_400, 120), Bucket::Secs(7_200));
        assert_eq!(auto_bucket(30 * 86_400, 120), Bucket::Secs(21_600));
        assert_eq!(auto_bucket(90 * 86_400, 120), Bucket::Calendar("day"));
        assert_eq!(auto_bucket(2 * 365 * 86_400, 120), Bucket::Calendar("week"));
        assert_eq!(
            auto_bucket(3 * 365 * 86_400, 120),
            Bucket::Calendar("month")
        );
    }

    #[test]
    fn net_tokens_leave_out_cache_traffic() {
        let m = Measures {
            input: 1_000.0,
            cached: 600.0,
            cache_write: 100.0,
            output: 50.0,
            ..Measures::default()
        };
        assert_eq!(m.net(), 350.0);
        assert_eq!(m.cache_rate(), Some(60.0));
    }
}
