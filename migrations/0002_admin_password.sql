CREATE TABLE admin_credentials (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    password_hash text NOT NULL,
    revision bigint NOT NULL DEFAULT 1 CHECK (revision > 0),
    must_change_password boolean NOT NULL DEFAULT true
);

CREATE TABLE admin_sessions (
    digest text PRIMARY KEY,
    credential_revision bigint NOT NULL,
    expires_at bigint NOT NULL
);

CREATE INDEX admin_sessions_expires_at_idx ON admin_sessions (expires_at);
