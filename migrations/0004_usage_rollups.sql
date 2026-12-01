-- Hourly usage facts that outlive request-log retention. Rows are maintained in the same
-- statement that inserts request logs, so a log row and its rollup can never diverge.
CREATE TABLE usage_hourly (
    hour bigint NOT NULL,
    key_id text NOT NULL,
    model text NOT NULL,
    channel_id text NOT NULL,
    requests bigint NOT NULL DEFAULT 0,
    success bigint NOT NULL DEFAULT 0,
    failed bigint NOT NULL DEFAULT 0,
    input_tokens double precision NOT NULL DEFAULT 0,
    output_tokens double precision NOT NULL DEFAULT 0,
    cached_tokens double precision NOT NULL DEFAULT 0,
    cache_write_tokens double precision NOT NULL DEFAULT 0,
    reasoning_tokens double precision NOT NULL DEFAULT 0,
    total_tokens double precision NOT NULL DEFAULT 0,
    cost_usd double precision NOT NULL DEFAULT 0,
    priced bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (hour, key_id, model, channel_id)
);
CREATE INDEX usage_hourly_key ON usage_hourly (key_id, hour);

INSERT INTO usage_hourly (hour, key_id, model, channel_id, requests, success, failed,
    input_tokens, output_tokens, cached_tokens, cache_write_tokens, reasoning_tokens, total_tokens)
SELECT (at / 3600) * 3600, coalesce(data->>'key_id', ''), coalesce(data->>'model', ''),
       coalesce(data->>'channel_id', ''), count(*),
       count(*) FILTER (WHERE data->>'outcome' = 'success'),
       count(*) FILTER (WHERE data->>'outcome' = 'failed'),
       coalesce(sum((data->'usage'->>'input_tokens')::double precision), 0),
       coalesce(sum((data->'usage'->>'output_tokens')::double precision), 0),
       coalesce(sum((data->'usage'->>'cached_tokens')::double precision), 0),
       coalesce(sum((data->'usage'->>'cache_write_tokens')::double precision), 0),
       coalesce(sum((data->'usage'->>'reasoning_tokens')::double precision), 0),
       coalesce(sum((data->'usage'->>'total_tokens')::double precision), 0)
FROM request_logs
GROUP BY 1, 2, 3, 4;

-- Admin configuration changes, newest first. Details never contain secrets.
CREATE TABLE audit_log (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    at bigint NOT NULL,
    action text NOT NULL,
    target text,
    detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_log_time ON audit_log (at DESC, id DESC);
