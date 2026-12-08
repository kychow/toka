-- Toka schema. The app runs this on startup; edit this file rather than adding migrations.
CREATE SCHEMA IF NOT EXISTS ts;

CREATE TABLE IF NOT EXISTS ts.people (
  slack_id           text PRIMARY KEY,
  toka_key_hash      text NOT NULL UNIQUE,
  anthropic_key_enc  text,
  monthly_limit      bigint NOT NULL CHECK (monthly_limit >= 0),
  joined_at          timestamptz NOT NULL,
  updated_at         timestamptz NOT NULL
);

CREATE TABLE IF NOT EXISTS ts.join_codes (
  code_hash   text PRIMARY KEY,
  slack_id    text NOT NULL,
  expires_at  timestamptz NOT NULL,
  used_at     timestamptz
);
CREATE INDEX IF NOT EXISTS join_codes_slack_idx ON ts.join_codes (slack_id);

CREATE TABLE IF NOT EXISTS ts.grants (
  id                  text PRIMARY KEY,
  owner_slack_id      text NOT NULL,
  requester_slack_id  text NOT NULL,
  provider            text NOT NULL CHECK (provider IN ('anthropic')),
  budget_tokens       bigint NOT NULL CHECK (budget_tokens > 0),
  duration_sec        integer NOT NULL CHECK (duration_sec > 0),
  expires_at          timestamptz NOT NULL,
  status              text NOT NULL CHECK (status IN ('pending', 'active', 'denied', 'revoked', 'expired')),
  renews_grant_id     text REFERENCES ts.grants (id),
  owner_msg_channel   text,
  owner_msg_ts        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS grants_owner_idx ON ts.grants (owner_slack_id, status);
CREATE INDEX IF NOT EXISTS grants_requester_idx ON ts.grants (requester_slack_id, status);

CREATE TABLE IF NOT EXISTS ts.usage (
  id                  bigserial PRIMARY KEY,
  at                  timestamptz NOT NULL,
  requester_slack_id  text NOT NULL,
  payer_slack_id      text NOT NULL,
  grant_id            text REFERENCES ts.grants (id),
  model               text NOT NULL,
  input               bigint NOT NULL CHECK (input >= 0),
  output              bigint NOT NULL CHECK (output >= 0),
  cache_write         bigint NOT NULL CHECK (cache_write >= 0),
  cache_read          bigint NOT NULL CHECK (cache_read >= 0),
  counted             bigint NOT NULL CHECK (counted >= 0)
);
CREATE INDEX IF NOT EXISTS usage_payer_idx ON ts.usage (payer_slack_id, at);
CREATE INDEX IF NOT EXISTS usage_grant_idx ON ts.usage (grant_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS usage_requester_idx ON ts.usage (requester_slack_id, at);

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
