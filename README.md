# tokenshare

Lend a teammate a scoped, budgeted, expiring LLM key from Slack. The owner
approves in a DM; every job, budget and expiry notification goes to the
borrower, not the owner. LiteLLM proxy does the key swapping and budgets;
this repo is the approval flow, key delivery and notification routing.

Engineering plan: https://claude.ai/artifact/Ez69cETU24cFcprTbw7JzK

## Status

| Workstream | Directory | State |
| --- | --- | --- |
| Phase 0 pieces B needs | `packages/contracts`, `packages/db`, `packages/slack`, `packages/fakes` | Done |
| B · Slack app | `services/slack-app` | Done, tested against fakes |
| A · Keys | `packages/keys` | Not started (Slack app runs with `TOKENSHARE_FAKE_KEYS=1`) |
| C · Notifier | `services/notifier` | Not started (Slack app sends denied/revoked DMs itself meanwhile) |
| D · CLI | `cli/` | Not started |
| E · Mock LLM + e2e | `services/mock-llm`, `e2e/` | Not started |

## What the Slack app does

- `/borrow @owner <anthropic|openai> <tokens> <duration>`, e.g. `/borrow @sean anthropic 500k 3d`.
  Bad input gets a usage hint. Bots, unknown users and self-borrowing are refused.
- The owner gets a DM with **Approve**, **Edit limits** (modal: tokens, duration, models) and **Deny**.
  Once decided, that DM is replaced so the buttons can't be pressed twice.
- Approve mints a key through `KeyService`, records the grant and audit rows, and DMs the borrower
  `tokenshare login --code tsr_…`. The code works once, for 15 minutes.
- `/tokens` and App Home list keys you lent and borrowed, with **Revoke** / **Give back** and
  **Extend** / **Ask to extend**. Extending creates a renewal grant; approving it mints a new key and
  revokes the old one.
- Vacation mode: if the owner's `owner_settings` has vacation on and the request is at or under their
  auto-approve limit, it's approved without a click and the backup approver is told. The owner gets
  no DM.

### How the key reaches the CLI without ever being stored

On approval the plaintext key is encrypted with AES-256-GCM under a key derived (HKDF) from a random
one-time token, and only `sha256(token)` plus the ciphertext are stored in `ts.key_reveals`. The token
goes to the borrower in Slack; the key never does. The notifier's `POST /cli/redeem` (workstream C)
calls `redeemReveal(store, token)` from `@tokenshare/db`, which burns the token and decrypts.

## Run it

1. Create the Slack app from `manifest.json` (api.slack.com/apps → Create New App → From a manifest),
   or with the Slack CLI (`slack run`, which uses `.slack/`). Install it to your workspace.
2. Create an app-level token with `connections:write` for Socket Mode.
3. Set up and start:

```bash
pnpm install
cp .env.example .env   # fill in SLACK_BOT_TOKEN and SLACK_APP_TOKEN
docker compose up -d   # Postgres; or leave DATABASE_URL unset for in-memory
pnpm dev:slack
```

Migrations run on startup. To try vacation mode, insert a row into `ts.owner_settings`.

## Test

```bash
pnpm typecheck && pnpm test
```

- `packages/db/test`: the store contract, run against the in-memory store and real Postgres SQL (PGlite).
- `services/slack-app/test/grants.test.ts`: the workflow, including races, mint failures and renewals.
- `services/slack-app/test/bolt.test.ts`: the real Bolt app driven with Slack-shaped payloads from
  `test/fixtures` against a local fake Slack API that records every call. A security test fails if
  any outgoing Slack request, ack or stored row contains a minted key or anything `sk-`-shaped.
