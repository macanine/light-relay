CREATE TABLE relay_config (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
    settings jsonb
);
INSERT INTO relay_config DEFAULT VALUES;

CREATE TABLE channels (
    id text PRIMARY KEY,
    data jsonb NOT NULL,
    encrypted_key text NOT NULL
);

CREATE TABLE model_routes (
    id text PRIMARY KEY,
    channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
    data jsonb NOT NULL
);
CREATE INDEX model_routes_channel ON model_routes (channel_id);

CREATE TABLE access_keys (
    id text PRIMARY KEY,
    digest text NOT NULL UNIQUE,
    data jsonb NOT NULL
);

CREATE TABLE routing_events (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id text NOT NULL,
    source_seq bigint NOT NULL,
    at bigint NOT NULL,
    stage text NOT NULL,
    channel_id text,
    detail jsonb NOT NULL,
    UNIQUE (request_id, source_seq)
);
CREATE INDEX routing_events_request ON routing_events (request_id, seq);
CREATE INDEX routing_events_channel ON routing_events (channel_id, seq);
CREATE INDEX routing_events_stage ON routing_events (stage, seq);
CREATE INDEX routing_events_time ON routing_events (at, seq);
CREATE INDEX routing_events_session ON routing_events ((detail->>'session_id'), seq);

CREATE TABLE request_logs (
    request_id text PRIMARY KEY,
    at bigint NOT NULL,
    data jsonb NOT NULL
);
CREATE INDEX request_logs_time ON request_logs (at DESC, request_id DESC);
CREATE INDEX request_logs_model ON request_logs ((data->>'model'), at DESC);
CREATE INDEX request_logs_channel ON request_logs ((data->>'channel_id'), at DESC);
CREATE INDEX request_logs_key ON request_logs ((data->>'key_id'), at DESC);
CREATE INDEX request_logs_outcome ON request_logs ((data->>'outcome'), at DESC);

CREATE TABLE affinity_records (
    kind text NOT NULL,
    key text NOT NULL,
    data jsonb NOT NULL,
    expires_at bigint NOT NULL,
    PRIMARY KEY (kind, key)
);
CREATE INDEX affinity_records_expiry ON affinity_records (kind, expires_at, key);
