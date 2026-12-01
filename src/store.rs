use std::collections::HashMap;

use anyhow::{bail, Context, Result};
use serde::de::DeserializeOwned;
use serde_json::{json, Value};
use sqlx::{postgres::PgPoolOptions, PgPool, Postgres, QueryBuilder};

use crate::{crypto::Crypto, now, types::*};

#[derive(Clone)]
pub(crate) struct Store {
    pool: PgPool,
}

type Filters = HashMap<String, String>;

impl Store {
    pub(crate) async fn connect(url: &str) -> Result<Self> {
        let pool = PgPoolOptions::new().connect(url).await?;
        sqlx::migrate!().run(&pool).await?;
        Ok(Self { pool })
    }

    pub(crate) async fn admin_credential(&self) -> Result<Option<(String, i64, bool)>> {
        Ok(sqlx::query_as("SELECT password_hash, revision, must_change_password FROM admin_credentials WHERE singleton")
            .fetch_optional(&self.pool).await?)
    }

    pub(crate) async fn initialize_admin(&self, password_hash: &str) -> Result<()> {
        sqlx::query("INSERT INTO admin_credentials (password_hash) VALUES ($1) ON CONFLICT (singleton) DO NOTHING")
            .bind(password_hash).execute(&self.pool).await?;
        Ok(())
    }

    pub(crate) async fn admin_session(&self, digest: &str) -> Result<Option<(i64, bool)>> {
        Ok(sqlx::query_as(
            "SELECT c.revision, c.must_change_password FROM admin_sessions s
             JOIN admin_credentials c ON c.singleton AND c.revision = s.credential_revision
             WHERE s.digest = $1 AND s.expires_at > $2",
        )
        .bind(digest)
        .bind(now())
        .fetch_optional(&self.pool)
        .await?)
    }

    pub(crate) async fn issue_admin_session(
        &self,
        digest: &str,
        revision: i64,
        expires_at: i64,
    ) -> Result<bool> {
        let inserted = sqlx::query(
            "WITH expired AS (DELETE FROM admin_sessions WHERE expires_at <= $4)
             INSERT INTO admin_sessions (digest, credential_revision, expires_at)
             SELECT $1, revision, $3 FROM admin_credentials WHERE singleton AND revision = $2",
        )
        .bind(digest)
        .bind(revision)
        .bind(expires_at)
        .bind(now())
        .execute(&self.pool)
        .await?;
        Ok(inserted.rows_affected() == 1)
    }

    pub(crate) async fn revoke_admin_session(&self, digest: &str) -> Result<()> {
        sqlx::query("DELETE FROM admin_sessions WHERE digest = $1")
            .bind(digest)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub(crate) async fn change_admin_password(
        &self,
        revision: i64,
        hash: &str,
        digest: &str,
        expires_at: i64,
    ) -> Result<bool> {
        let mut tx = self.pool.begin().await?;
        let changed = sqlx::query_scalar::<_, i64>(
            "UPDATE admin_credentials SET password_hash = $2, revision = revision + 1, must_change_password = false
             WHERE singleton AND revision = $1 RETURNING revision",
        ).bind(revision).bind(hash).fetch_optional(&mut *tx).await?;
        let Some(revision) = changed else {
            return Ok(false);
        };
        sqlx::query("DELETE FROM admin_sessions")
            .execute(&mut *tx)
            .await?;
        sqlx::query("INSERT INTO admin_sessions (digest, credential_revision, expires_at) VALUES ($1, $2, $3)")
            .bind(digest).bind(revision).bind(expires_at).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(true)
    }

    pub(crate) async fn snapshot(&self, crypto: &Crypto) -> Result<Snapshot> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *tx)
            .await?;
        let (version, settings): (i64, Option<Value>) =
            sqlx::query_as("SELECT revision, settings FROM relay_config WHERE singleton")
                .fetch_one(&mut *tx)
                .await?;
        let channels: Vec<(Value, String)> =
            sqlx::query_as("SELECT data, encrypted_key FROM channels ORDER BY id")
                .fetch_all(&mut *tx)
                .await?;
        let routes = sqlx::query_scalar("SELECT data FROM model_routes ORDER BY id")
            .fetch_all(&mut *tx)
            .await?;
        let keys: Vec<(Value, String)> =
            sqlx::query_as("SELECT data, digest FROM access_keys ORDER BY id")
                .fetch_all(&mut *tx)
                .await?;
        tx.commit().await?;

        let channels = channels
            .into_iter()
            .map(|(mut data, encrypted_key)| {
                data["key"] = Value::String(crypto.open(&encrypted_key)?);
                Ok(serde_json::from_value(data)?)
            })
            .collect::<Result<_>>()?;
        let keys = keys
            .into_iter()
            .map(|(mut data, digest)| {
                data["digest"] = Value::String(digest);
                Ok(serde_json::from_value(data)?)
            })
            .collect::<Result<_>>()?;
        Ok(Snapshot {
            version,
            channels,
            routes: deserialize_rows(routes)?,
            keys,
            settings: settings
                .map(serde_json::from_value)
                .transpose()?
                .unwrap_or_default(),
        })
    }

    pub(crate) async fn save_channel(&self, channel: &Channel, crypto: &Crypto) -> Result<()> {
        let encrypted_key = crypto.seal(&channel.key)?;
        let mut data = serde_json::to_value(channel)?;
        data.as_object_mut()
            .context("channel must serialize as an object")?
            .remove("key");
        sqlx::query(
            "WITH saved AS (
                INSERT INTO channels (id, data, encrypted_key) VALUES ($1, $2, $3)
                ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, encrypted_key = EXCLUDED.encrypted_key
            ) UPDATE relay_config SET revision = revision + 1 WHERE singleton",
        )
        .bind(&channel.id)
        .bind(data)
        .bind(encrypted_key)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub(crate) async fn refresh_catalog(
        &self,
        channel: &Channel,
        catalog: &[Value],
    ) -> Result<bool> {
        let result = sqlx::query(
            "WITH saved AS (
                UPDATE channels SET data = jsonb_set(data, '{catalog}', $4)
                WHERE id=$1 AND data->>'generation'=$2 AND data->'catalog'=$3 AND data->'catalog'<>$4
                RETURNING id
            ) UPDATE relay_config SET revision=revision+1 WHERE singleton AND EXISTS (SELECT 1 FROM saved)",
        ).bind(&channel.id).bind(&channel.generation).bind(json!(channel.catalog)).bind(json!(catalog))
            .execute(&self.pool).await?;
        Ok(result.rows_affected() == 1)
    }

    pub(crate) async fn save_route(&self, route: &ModelRoute) -> Result<()> {
        sqlx::query(
            "WITH saved AS (
                INSERT INTO model_routes (id, channel_id, data) VALUES ($1, $2, $3)
                ON CONFLICT (id) DO UPDATE SET channel_id = EXCLUDED.channel_id, data = EXCLUDED.data
            ) UPDATE relay_config SET revision = revision + 1 WHERE singleton",
        )
        .bind(&route.id)
        .bind(&route.channel_id)
        .bind(serde_json::to_value(route)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub(crate) async fn save_channel_routes(
        &self,
        channel_id: &str,
        routes: &[ModelRoute],
    ) -> Result<()> {
        let mut tx = self.pool.begin().await?;
        sqlx::query("DELETE FROM model_routes WHERE channel_id = $1")
            .bind(channel_id)
            .execute(&mut *tx)
            .await?;
        for chunk in routes.chunks(500) {
            let mut query = QueryBuilder::<Postgres>::new(
                "INSERT INTO model_routes (id, channel_id, data) ",
            );
            let rows = chunk
                .iter()
                .map(|route| Ok((&route.id, &route.channel_id, serde_json::to_value(route)?)))
                .collect::<Result<Vec<_>>>()?;
            query.push_values(rows, |mut row, (id, ch_id, data)| {
                row.push_bind(id).push_bind(ch_id).push_bind(data);
            });
            query.build().execute(&mut *tx).await?;
        }
        sqlx::query("UPDATE relay_config SET revision = revision + 1 WHERE singleton")
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn save_key(&self, key: &AccessKey) -> Result<()> {
        let mut data = serde_json::to_value(key)?;
        data.as_object_mut()
            .context("access key must serialize as an object")?
            .remove("digest");
        sqlx::query(
            "WITH saved AS (
                INSERT INTO access_keys (id, digest, data) VALUES ($1, $2, $3)
                ON CONFLICT (id) DO UPDATE SET digest = EXCLUDED.digest, data = EXCLUDED.data
            ) UPDATE relay_config SET revision = revision + 1 WHERE singleton",
        )
        .bind(&key.id)
        .bind(&key.digest)
        .bind(data)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub(crate) async fn save_settings(&self, settings: &Settings) -> Result<()> {
        sqlx::query(
            "UPDATE relay_config SET settings = $1, revision = revision + 1 WHERE singleton",
        )
        .bind(serde_json::to_value(settings)?)
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    pub(crate) async fn delete(&self, kind: &str, id: &str) -> Result<()> {
        let table = match kind {
            "channel" | "channels" => "channels",
            "route" | "routes" => "model_routes",
            "key" | "keys" => "access_keys",
            _ => bail!("unknown configuration kind: {kind}"),
        };
        let sql = format!(
            "WITH deleted AS (DELETE FROM {table} WHERE id = $1 RETURNING id)
             UPDATE relay_config SET revision = revision + 1
             WHERE singleton AND EXISTS (SELECT FROM deleted)"
        );
        sqlx::query(&sql).bind(id).execute(&self.pool).await?;
        Ok(())
    }

    pub(crate) async fn version(&self) -> Result<i64> {
        Ok(
            sqlx::query_scalar("SELECT revision FROM relay_config WHERE singleton")
                .fetch_one(&self.pool)
                .await?,
        )
    }

    pub(crate) async fn append_events(&self, events: &[RouteEvent]) -> Result<()> {
        if events.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        // Serialize cursor allocation through commit so replay cannot skip an in-flight batch.
        sqlx::query("LOCK TABLE routing_events IN SHARE ROW EXCLUSIVE MODE")
            .execute(&mut *tx)
            .await?;
        for chunk in events.chunks(1_000) {
            let mut query = QueryBuilder::<Postgres>::new(
                "INSERT INTO routing_events (request_id, source_seq, at, stage, channel_id, detail) ",
            );
            query.push_values(chunk, |mut row, event| {
                row.push_bind(&event.request_id)
                    .push_bind(event.seq)
                    .push_bind(event.at)
                    .push_bind(&event.stage)
                    .push_bind(&event.channel_id)
                    .push_bind(&event.detail);
            });
            query.push(" ON CONFLICT (request_id, source_seq) DO NOTHING");
            query.build().execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn append_logs(&self, logs: &[Value]) -> Result<()> {
        if logs.is_empty() {
            return Ok(());
        }
        let mut tx = self.pool.begin().await?;
        for chunk in logs.chunks(1_000) {
            let rows = chunk
                .iter()
                .map(|log| {
                    let id = log["request_id"]
                        .as_str()
                        .filter(|id| !id.is_empty())
                        .context("request log missing request_id")?;
                    let at = log["at"]
                        .as_i64()
                        .context("request log missing integer at")?;
                    Ok((id, at, log))
                })
                .collect::<Result<Vec<_>>>()?;
            let mut query =
                QueryBuilder::<Postgres>::new("INSERT INTO request_logs (request_id, at, data) ");
            query.push_values(rows, |mut row, (id, at, log)| {
                row.push_bind(id).push_bind(at).push_bind(log);
            });
            query.push(" ON CONFLICT (request_id) DO NOTHING");
            query.build().execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    pub(crate) async fn load_affinity(&self, kind: &str) -> Result<Vec<(String, Value)>> {
        Ok(sqlx::query_as(
            "SELECT key, data FROM affinity_records WHERE kind = $1 AND expires_at > $2 ORDER BY key",
        )
        .bind(kind)
        .bind(now())
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn affinity(&self, kind: &str, key: &str) -> Result<Option<Value>> {
        Ok(sqlx::query_scalar(
            "SELECT data || jsonb_build_object('expires_at', expires_at) FROM affinity_records WHERE kind = $1 AND key = $2 AND expires_at > $3",
        )
        .bind(kind)
        .bind(key)
        .bind(now())
        .fetch_optional(&self.pool)
        .await?)
    }

    pub(crate) async fn list(&self, kind: &str, filters: &Filters) -> Result<Value> {
        match kind {
            "logs" => {
                let mut query = QueryBuilder::new("SELECT data FROM request_logs WHERE true");
                filter_logs(&mut query, filters)?;
                query.push(" ORDER BY at DESC, request_id DESC");
                paginate(&mut query, filters, 100)?;
                let rows: Vec<Value> = query.build_query_scalar().fetch_all(&self.pool).await?;
                Ok(Value::Array(rows))
            }
            "stats" | "key_usage" => self.aggregate(kind, filters).await,
            "sessions" => {
                let mut query = QueryBuilder::new(
                    "SELECT data || jsonb_build_object('session_id', key, 'expires_at', expires_at)
                     FROM affinity_records WHERE kind = 'session' AND expires_at > ",
                );
                query.push_bind(now());
                for (field, column) in
                    [("session_id", "key"), ("channel_id", "data->>'channel_id'")]
                {
                    equal_filter(&mut query, filters, field, column);
                }
                query.push(" ORDER BY expires_at DESC, key");
                paginate(&mut query, filters, 100)?;
                let rows: Vec<Value> = query.build_query_scalar().fetch_all(&self.pool).await?;
                Ok(Value::Array(rows))
            }
            "events" | "migrations" | "health" => self.list_events(kind, filters).await,
            _ => bail!("unknown list kind: {kind}"),
        }
    }

    async fn list_events(&self, kind: &str, filters: &Filters) -> Result<Value> {
        let mut query = QueryBuilder::new(
            "SELECT seq, request_id, at, stage, channel_id, detail FROM (
             SELECT seq, request_id, at, stage, channel_id, detail FROM routing_events WHERE true",
        );
        match kind {
            "migrations" => {
                query.push(" AND stage = 'migration'");
            }
            "health" => {
                query.push(" AND stage = 'health'");
            }
            _ => {}
        }
        for (field, column) in [
            ("request_id", "request_id"),
            ("channel_id", "channel_id"),
            ("stage", "stage"),
            ("session_id", "detail->>'session_id'"),
        ] {
            equal_filter(&mut query, filters, field, column);
        }
        filter_number(&mut query, filters, "from", "at >= ")?;
        filter_number(&mut query, filters, "to", "at <= ")?;
        filter_number(&mut query, filters, "after", "seq > ")?;
        filter_number(&mut query, filters, "before", "seq < ")?;
        let replay = filters.contains_key("after");
        query.push(if replay {
            " ORDER BY seq ASC"
        } else {
            " ORDER BY seq DESC"
        });
        paginate(&mut query, filters, 100)?;
        query.push(") AS page ORDER BY seq ASC");
        let events = query
            .build_query_as::<(i64, String, i64, String, Option<String>, Value)>()
            .fetch_all(&self.pool)
            .await?;
        let events: Vec<_> = events
            .into_iter()
            .map(
                |(seq, request_id, at, stage, channel_id, detail)| RouteEvent {
                    seq,
                    request_id,
                    at,
                    stage,
                    channel_id,
                    detail,
                },
            )
            .collect();
        Ok(serde_json::to_value(events)?)
    }

    async fn aggregate(&self, kind: &str, filters: &Filters) -> Result<Value> {
        let mut query = QueryBuilder::new(
            "WITH filtered AS (
                SELECT at, data, data->>'model' AS model, data->>'channel_id' AS channel_id, data->>'key_id' AS key_id
                FROM request_logs WHERE true",
        );
        filter_logs(&mut query, filters)?;
        if kind == "stats" {
            query.push(") SELECT grouping(model), grouping(channel_id), grouping(key_id), model, channel_id, key_id,");
        } else {
            query.push(") SELECT 1, 1, 1, NULL::text, NULL::text, NULL::text,");
        }
        query.push(
            " jsonb_build_object(
                'requests', count(*),
                'success', count(*) FILTER (WHERE data->>'outcome' = 'success'),
                'failed', count(*) FILTER (WHERE data->>'outcome' = 'failed'),
                'incomplete', count(*) FILTER (WHERE data->>'outcome' = 'incomplete'),
                'cancelled', count(*) FILTER (WHERE data->>'outcome' = 'cancelled'),
                'input_tokens', sum((data->'usage'->>'input_tokens')::numeric),
                'output_tokens', sum((data->'usage'->>'output_tokens')::numeric),
                'total_tokens', sum((data->'usage'->>'total_tokens')::numeric),
                'cached_tokens', sum((data->'usage'->>'cached_tokens')::numeric),
                'cache_write_tokens', sum((data->'usage'->>'cache_write_tokens')::numeric),
                'cache_miss_tokens', sum((data->'usage'->>'cache_miss_tokens')::numeric),
                'eligible_input_tokens', sum((data->'usage'->>'eligible_input_tokens')::numeric),
                'billed_uncached_input_tokens', sum((data->'usage'->>'billed_uncached_input_tokens')::numeric),
                'reasoning_tokens', sum((data->'usage'->>'reasoning_tokens')::numeric),
                'cost', sum((data->'usage'->>'cost')::double precision),
                'avg_elapsed_ms', avg((data->>'elapsed_ms')::double precision),
                'p95_elapsed_ms', percentile_cont(0.95) WITHIN GROUP (ORDER BY (data->>'elapsed_ms')::double precision),
                'avg_ttft_ms', avg((data->>'ttft_ms')::double precision),
                'p95_ttft_ms', percentile_cont(0.95) WITHIN GROUP (ORDER BY (data->>'ttft_ms')::double precision),
                'attempts', coalesce(sum(CASE WHEN jsonb_typeof(data->'attempts') = 'array'
                                              THEN jsonb_array_length(data->'attempts') END), 0),
                'retries', coalesce(sum((data->>'retries')::bigint), 0),
                'failover', count(*) FILTER (WHERE data->'failover' = 'true'::jsonb),
                'affinity', count(*) FILTER (WHERE data->'affinity' = 'true'::jsonb),
                'prefix_hits', count(*) FILTER (WHERE (data->>'prefix_depth')::integer > 0),
                'last_used_at', max(at)
            ) FROM filtered",
        );
        if kind == "stats" {
            query.push(
                " GROUP BY GROUPING SETS ((), (model), (channel_id), (key_id)) ORDER BY model, channel_id, key_id",
            );
        }
        let rows = query
            .build_query_as::<(i32, i32, i32, Option<String>, Option<String>, Option<String>, Value)>()
            .fetch_all(&self.pool)
            .await?;
        let mut total = Value::Null;
        let mut by_model = Vec::new();
        let mut by_channel = Vec::new();
        let mut by_key = Vec::new();
        for (g_model, g_channel, g_key, model, channel_id, key_id, mut metrics) in rows {
            match (g_model, g_channel, g_key) {
                (0, 1, 1) => {
                    metrics["model"] = json!(model);
                    by_model.push(metrics);
                }
                (1, 0, 1) => {
                    metrics["channel_id"] = json!(channel_id);
                    by_channel.push(metrics);
                }
                (1, 1, 0) => {
                    metrics["key_id"] = json!(key_id);
                    by_key.push(metrics);
                }
                _ => total = metrics,
            }
        }
        if kind == "stats" {
            total["by_model"] = Value::Array(by_model);
            total["by_channel"] = Value::Array(by_channel);
            total["by_key"] = Value::Array(by_key);
        }
        Ok(total)
    }

    pub(crate) async fn timeseries(
        &self,
        filters: &Filters,
        bucket_secs: i64,
    ) -> Result<Vec<(i64, Option<String>, Value)>> {
        let bucket = bucket_secs.max(60);
        let mut query = QueryBuilder::new("SELECT ((at / ");
        query.push_bind(bucket);
        query.push(") * ");
        query.push_bind(bucket);
        query.push(")::bigint AS bucket, data->>'model' AS model, jsonb_build_object(
            'requests', count(*),
            'success', count(*) FILTER (WHERE data->>'outcome' = 'success'),
            'failed', count(*) FILTER (WHERE data->>'outcome' = 'failed'),
            'incomplete', count(*) FILTER (WHERE data->>'outcome' = 'incomplete'),
            'cancelled', count(*) FILTER (WHERE data->>'outcome' = 'cancelled'),
            'failover', count(*) FILTER (WHERE data->'failover' = 'true'::jsonb),
            'retries', coalesce(sum((data->>'retries')::bigint), 0),
            'input_tokens', coalesce(sum((data->'usage'->>'input_tokens')::numeric), 0),
            'output_tokens', coalesce(sum((data->'usage'->>'output_tokens')::numeric), 0),
            'cached_tokens', coalesce(sum((data->'usage'->>'cached_tokens')::numeric), 0),
            'cache_write_tokens', coalesce(sum((data->'usage'->>'cache_write_tokens')::numeric), 0),
            'reasoning_tokens', coalesce(sum((data->'usage'->>'reasoning_tokens')::numeric), 0),
            'total_tokens', coalesce(sum((data->'usage'->>'total_tokens')::numeric), 0),
            'cost', sum((data->'usage'->>'cost')::double precision),
            'sum_elapsed_ms', coalesce(sum((data->>'elapsed_ms')::double precision), 0),
            'cnt_elapsed', count(data->>'elapsed_ms'),
            'sum_ttft_ms', coalesce(sum((data->>'ttft_ms')::double precision), 0),
            'cnt_ttft', count(data->>'ttft_ms')
        ) FROM request_logs WHERE true");
        filter_logs(&mut query, filters)?;
        query.push(" GROUP BY bucket, model ORDER BY bucket ASC");
        Ok(query
            .build_query_as::<(i64, Option<String>, Value)>()
            .fetch_all(&self.pool)
            .await?)
    }

    pub(crate) async fn put_affinity(
        &self,
        kind: &str,
        key: &str,
        value: &Value,
        expires_at: i64,
    ) -> Result<()> {
        let result = sqlx::query(
            "INSERT INTO affinity_records (kind, key, data, expires_at) VALUES ($1, $2, $3, $4)
             ON CONFLICT (kind, key) DO UPDATE SET data = EXCLUDED.data, expires_at = GREATEST(affinity_records.expires_at, EXCLUDED.expires_at)
             WHERE EXCLUDED.kind <> 'resource' OR affinity_records.data = EXCLUDED.data
                OR affinity_records.expires_at <= floor(extract(epoch FROM clock_timestamp()))",
        )
        .bind(kind)
        .bind(key)
        .bind(value)
        .bind(expires_at)
        .execute(&self.pool)
        .await?;
        anyhow::ensure!(
            result.rows_affected() == 1,
            "resource already belongs to a different channel generation"
        );
        Ok(())
    }

    pub(crate) async fn cas_session(
        &self,
        key: &str,
        expected: i64,
        value: &Value,
        expires_at: i64,
    ) -> Result<bool> {
        let next = expected
            .checked_add(1)
            .filter(|_| expected >= 0)
            .context("invalid session version")?;
        if value["version"].as_i64() != Some(next) {
            bail!("session value version must follow the expected version");
        }
        // Only the initial version can create a row. Updating an existing row always
        // checks its version under the row lock, including after a concurrent update.
        let result = if expected == 0 {
            sqlx::query(
                "INSERT INTO affinity_records (kind, key, data, expires_at) VALUES ('session', $1, $2, $3)
                 ON CONFLICT (kind, key) DO UPDATE SET data = EXCLUDED.data, expires_at = EXCLUDED.expires_at
                 WHERE affinity_records.expires_at <= floor(extract(epoch FROM clock_timestamp()))",
            )
            .bind(key)
            .bind(value)
            .bind(expires_at)
            .execute(&self.pool)
            .await?
        } else {
            sqlx::query(
                "UPDATE affinity_records SET data = $2, expires_at = $3
                 WHERE kind = 'session' AND key = $1 AND data->'version' = to_jsonb($4::bigint)
                 AND expires_at > floor(extract(epoch FROM clock_timestamp()))",
            )
            .bind(key)
            .bind(value)
            .bind(expires_at)
            .bind(expected)
            .execute(&self.pool)
            .await?
        };
        Ok(result.rows_affected() == 1)
    }
}

fn deserialize_rows<T: DeserializeOwned>(rows: Vec<Value>) -> Result<Vec<T>> {
    rows.into_iter()
        .map(|row| Ok(serde_json::from_value(row)?))
        .collect()
}

fn filter_logs<'args>(
    query: &mut QueryBuilder<'args, Postgres>,
    filters: &'args Filters,
) -> Result<()> {
    for (field, column) in [
        ("request_id", "request_id"),
        ("model", "data->>'model'"),
        ("channel_id", "data->>'channel_id'"),
        ("key_id", "data->>'key_id'"),
        ("provider", "data->>'provider'"),
        ("api", "data->>'api'"),
        ("outcome", "data->>'outcome'"),
        ("status", "data->>'status'"),
        ("session_id", "data->>'session_digest'"),
    ] {
        equal_filter(query, filters, field, column);
    }
    if let Some(q) = filters.get("q").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        let pattern = format!("%{q}%");
        query
            .push(" AND (request_id ILIKE ")
            .push_bind(pattern.clone())
            .push(" OR data->>'model' ILIKE ")
            .push_bind(pattern.clone())
            .push(" OR data->>'upstream_request_id' ILIKE ")
            .push_bind(pattern)
            .push(")");
    }
    filter_number(query, filters, "from", "at >= ")?;
    filter_number(query, filters, "to", "at <= ")
}

fn equal_filter<'args>(
    query: &mut QueryBuilder<'args, Postgres>,
    filters: &'args Filters,
    field: &str,
    column: &str,
) {
    if let Some(value) = filters.get(field) {
        query
            .push(" AND ")
            .push(column)
            .push(" = ")
            .push_bind(value);
    }
}

fn filter_number(
    query: &mut QueryBuilder<'_, Postgres>,
    filters: &Filters,
    field: &str,
    clause: &str,
) -> Result<()> {
    if let Some(value) = number(filters, field)? {
        query.push(" AND ").push(clause).push_bind(value);
    }
    Ok(())
}

fn paginate(query: &mut QueryBuilder<'_, Postgres>, filters: &Filters, default: i64) -> Result<()> {
    query
        .push(" LIMIT ")
        .push_bind(number(filters, "limit")?.unwrap_or(default).clamp(1, 1_000));
    query
        .push(" OFFSET ")
        .push_bind(number(filters, "offset")?.unwrap_or_default().max(0));
    Ok(())
}

fn number(filters: &Filters, field: &str) -> Result<Option<i64>> {
    filters
        .get(field)
        .map(|value| value.parse().with_context(|| format!("invalid {field}")))
        .transpose()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL DATABASE_URL with database creation privileges"]
    async fn configuration_round_trips_credentials(pool: PgPool) -> Result<()> {
        let store = Store { pool };
        let crypto = Crypto::new("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")?;
        let channel = Channel {
            id: "channel".into(),
            key: "provider-secret".into(),
            ..Channel::default()
        };
        let route = ModelRoute {
            id: "route".into(),
            channel_id: channel.id.clone(),
            ..ModelRoute::default()
        };
        let initial = store.version().await?;
        store.save_channel(&channel, &crypto).await?;
        store.save_route(&route).await?;
        let (data, encrypted): (Value, String) =
            sqlx::query_as("SELECT data, encrypted_key FROM channels")
                .fetch_one(&store.pool)
                .await?;
        assert!(data.get("key").is_none());
        assert_ne!(encrypted, channel.key);

        let snapshot = store.snapshot(&crypto).await?;
        assert_eq!(snapshot.version, initial + 2);
        assert_eq!(snapshot.channels[0].key, channel.key);
        assert_eq!(snapshot.routes[0].id, route.id);

        store.delete("channel", &channel.id).await?;
        let snapshot = store.snapshot(&crypto).await?;
        assert_eq!(snapshot.version, initial + 3);
        assert!(snapshot.channels.is_empty());
        assert!(snapshot.routes.is_empty());
        Ok(())
    }

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL DATABASE_URL with database creation privileges"]
    async fn session_cas_fences_concurrent_and_expired_updates(pool: PgPool) -> Result<()> {
        let store = Store { pool };
        let expires = now() + 60;
        let first = json!({"version": 1, "channel_id": "first"});
        let second = json!({"version": 1, "channel_id": "second"});
        let (a, b) = tokio::try_join!(
            store.cas_session("session", 0, &first, expires),
            store.cas_session("session", 0, &second, expires),
        )?;
        assert_ne!(a, b);
        let mut winner = if a { first } else { second };
        winner["expires_at"] = json!(expires);
        assert_eq!(store.affinity("session", "session").await?, Some(winner));
        assert!(
            store
                .cas_session("session", 1, &json!({"version": 2}), now() - 1)
                .await?
        );
        assert!(store.affinity("session", "session").await?.is_none());
        assert!(store.load_affinity("session").await?.is_empty());
        assert!(
            !store
                .cas_session("session", 2, &json!({"version": 3}), expires)
                .await?
        );
        assert!(
            store
                .cas_session("session", 0, &json!({"version": 1}), expires)
                .await?
        );
        Ok(())
    }

    #[sqlx::test]
    #[ignore = "requires a PostgreSQL DATABASE_URL with database creation privileges"]
    async fn telemetry_deduplicates_batches_and_replays_in_order(pool: PgPool) -> Result<()> {
        let store = Store { pool };
        let at = now();
        let mut event = RouteEvent {
            seq: 30,
            request_id: "request".into(),
            at,
            stage: "migration".into(),
            channel_id: Some("channel".into()),
            detail: json!({"session_id": "session"}),
        };
        store.append_events(&[event.clone(), event.clone()]).await?;
        let migration_filter = Filters::from([("session_id".into(), "session".into())]);
        let migrations = store.list("migrations", &migration_filter).await?;
        assert_eq!(migrations.as_array().unwrap().len(), 1);
        let cursor = migrations[0]["seq"].as_i64().unwrap();
        event.seq += 1;
        event.stage = "health".into();
        store.append_events(&[event]).await?;
        let replay = store
            .list(
                "events",
                &Filters::from([("after".into(), cursor.to_string())]),
            )
            .await?;
        assert_eq!(replay.as_array().unwrap().len(), 1);
        assert_eq!(replay[0]["stage"], "health");

        let log = json!({"request_id": "request", "at": at, "outcome": "success", "key_id": "key",
                         "model": "model", "channel_id": "channel", "usage": {"input_tokens": 10}});
        store.append_logs(&[log.clone(), log]).await?;
        let stats = store.list("stats", &Filters::new()).await?;
        assert_eq!(stats["requests"], 1);
        assert_eq!(stats["input_tokens"], 10);
        assert_eq!(stats["by_model"][0]["model"], "model");
        let usage = store
            .list(
                "key_usage",
                &Filters::from([("key_id".into(), "key".into())]),
            )
            .await?;
        assert_eq!(usage["requests"], 1);
        Ok(())
    }
}
