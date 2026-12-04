-- tokenshare schema. Lead-owned: workers never edit migrations.
CREATE SCHEMA IF NOT EXISTS ts;

CREATE TABLE IF NOT EXISTS ts.grants (
  id                  text PRIMARY KEY,
  owner_slack_id      text NOT NULL,
  requester_slack_id  text NOT NULL,
  provider            text NOT NULL CHECK (provider IN ('anthropic', 'openai')),
  models              text[] NOT NULL,
  budget_tokens       bigint NOT NULL CHECK (budget_tokens > 0),
  duration_sec        integer NOT NULL CHECK (duration_sec > 0),
  expires_at          timestamptz NOT NULL,
  status              text NOT NULL CHECK (status IN ('pending', 'active', 'denied', 'revoked', 'expired')),
  litellm_key_id      text,
  renews_grant_id     text REFERENCES ts.grants (id),
  owner_msg_channel   text,
  owner_msg_ts        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS grants_owner_idx ON ts.grants (owner_slack_id);
CREATE INDEX IF NOT EXISTS grants_requester_idx ON ts.grants (requester_slack_id);
CREATE INDEX IF NOT EXISTS grants_key_idx ON ts.grants (litellm_key_id);

-- One-time CLI reveal tokens. Only the token's SHA-256 is stored; the key is
-- AES-256-GCM encrypted under a key derived from the token, so the database
-- never holds a usable plaintext key.
CREATE TABLE IF NOT EXISTS ts.key_reveals (
  token_hash   text PRIMARY KEY,
  grant_id     text NOT NULL REFERENCES ts.grants (id),
  ciphertext   text NOT NULL,
  iv           text NOT NULL,
  auth_tag     text NOT NULL,
  expires_at   timestamptz NOT NULL,
  redeemed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ts.usage_events (
  id                  bigserial PRIMARY KEY,
  grant_id            text NOT NULL REFERENCES ts.grants (id),
  requester_slack_id  text NOT NULL,
  session_id          text,
  model               text NOT NULL,
  input_tokens        integer NOT NULL,
  output_tokens       integer NOT NULL,
  cost_usd            numeric(12, 6) NOT NULL,
  at                  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_grant_idx ON ts.usage_events (grant_id, at);

CREATE TABLE IF NOT EXISTS ts.sessions (
  id             text PRIMARY KEY,
  grant_id       text NOT NULL REFERENCES ts.grants (id),
  started_at     timestamptz NOT NULL,
  last_event_at  timestamptz NOT NULL,
  closed_at      timestamptz,
  tokens         bigint NOT NULL DEFAULT 0,
  cost_usd       numeric(12, 6) NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ts.owner_settings (
  owner_slack_id             text PRIMARY KEY,
  vacation_mode              boolean NOT NULL DEFAULT false,
  auto_approve_limit_tokens  bigint NOT NULL DEFAULT 0,
  backup_approver_slack_id   text,
  updated_at                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ts.audit_log (
  id              bigserial PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  actor_slack_id  text NOT NULL,
  action          text NOT NULL,
  grant_id        text REFERENCES ts.grants (id),
  detail          jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_grant_idx ON ts.audit_log (grant_id, at);
