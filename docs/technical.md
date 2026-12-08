# Toka: technical design

How the prototype works. [user-flow.md](user-flow.md) covers what people see.

## Architecture

```
  Developer's computer                  Toka computer (always on)                 Anthropic
 +---------------------+  Tailscale   +-----------------------------------+
 | Claude Code         |------------->| Proxy  :8787                      |  HTTPS   +----------------------+
 |  sends the Toka key |<-------------|   POST /v1/messages ------------------------>| api.anthropic.com    |
 +---------------------+   streamed   |   GET/POST /join/<code>           |<---------| or the fake server   |
 +---------------------+   reply      |            |                      |          | (services/mock-llm)  |
 | Browser             |------------->|            v                      |          +----------------------+
 |  setup page         |              |   Postgres: people, join codes,   |
 +---------------------+              |             loans, usage          |
 +---------------------+  Socket Mode |            ^                      |
 | Slack               |<------------>| Slack bot (/toka, buttons, DMs)   |
 +---------------------+  bot dials   +-----------------------------------+
                          out to Slack
```

- The Slack bot and the proxy are **one Node process** sharing one database. `pnpm dev` starts both.
- **Socket Mode:** the bot connects out to Slack, so Slack never needs to reach the Toka computer.
- **Tailscale:** testers reach the proxy and the setup page over a private network, so nothing is on the public internet.
- **`UPSTREAM_URL`** chooses between real Anthropic and the fake server. The proxy code is the same for both.

## Repo layout

The existing monorepo at github.com/kychow/toka already has the borrow and approve flow.

| Path | Status | Job |
| --- | --- | --- |
| `services/slack-app` | Change | Move `/borrow` and `/tokens` under `/toka`. Add `join`. Approval no longer creates a key. |
| `services/proxy` | New | Setup page, `/v1/messages`, routing, usage |
| `services/mock-llm` | New | Fake Anthropic server |
| `packages/db` | Change | Rewrite the schema for Toka, and add the new store methods, in memory and Postgres |
| `packages/contracts` | Change | Drop what only the LiteLLM design needed (`KeyService`, key reveals) |

## Phase 1: joining

```
Jacky in Slack   Toka (bot + proxy)                    Jacky's browser        Anthropic
      |                   |                                   |                   |
      |-- /toka join ---->|                                   |                   |
      |                   | make a one-time code;             |                   |
      |                   | store its hash, 15 min            |                   |
      |<- private link ---|                                   |                   |
      |                   |<- GET /join/<code> ---------------|                   |
      |                   |-- setup form -------------------->|                   |
      |                   |<- POST: Anthropic key, limit -----|                   |
      |                   |-- GET /v1/models with the key ----------------------->|
      |                   |<- 200 = key works ------------------------------------|
      |                   | burn the code; save person:       |                   |
      |                   | key encrypted, Toka key hashed    |                   |
      |                   |-- Toka key + settings ----------->|                   |
      |<- DM: joined -----|                                   |                   |
      |                   |                                   |                   |
```

- The link goes in an ephemeral Slack reply. Keys never go through Slack.
- The code is only usable once, and the POST must use the same code as the GET.
- In test mode, accept only keys starting `mock-` and skip the check with Anthropic.
- If Jacky has already joined, prefill the form and follow the rules in user-flow.md.

## Phase 2: borrowing

```
 Jacky                        Slack bot                   Database              Sean
   |                              |                           |                   |
   |-- /toka borrow @sean 50k --->|                           |                   |
   |                              | both joined?              |                   |
   |                              | Sean has a key?           |                   |
   |                              |-- save loan: pending ---->|                   |
   |<- "Asked @sean" -------------|                           |                   |
   |                              |-- DM: Approve / Edit / Deny ----------------->|
   |                              |<- Approve ------------------------------------|
   |                              | Sean has >= 50k left?     |                   |
   |                              |-- loan: active, 3 days -->|                   |
   |                              |-- replace the buttons ----------------------->|
   |<- DM: lent ------------------|                           |                   |
   |                              |                           |                   |
```

Approving only changes the loan's status. No key is created or sent. Use the existing compare-and-set (`transitionGrant`) so two clicks can't both win.

## Phase 3: a Claude Code request

```
Claude Code                Toka proxy                   Database              Anthropic or fake
     |                          |                           |                         |
     |-- POST /v1/messages ---->|                           |                         |
     |                          | Bearer toka_...           |                         |
     |                          |-- person for hash(key) -->|                         |
     |                          | none: 401                 |                         |
     |                          |-- own left? loans? ------>|                         |
     |                          | nobody can pay: 402       |                         |
     |                          | swap in payer's key       |                         |
     |                          |-- same body + anthropic-* ------------------------->|
     |                          |<- streamed reply -----------------------------------|
     |<- streamed back ---------|                           |                         |
     |                          | usage from message_start  |                         |
     |                          | and message_delta         |                         |
     |                          |-- save usage row -------->|                         |
     |                          |                           |                         |
```

### Who pays

```
own_left(p)  = p.monthly_limit
             - sum(usage.counted where payer = p, this month, UTC)
             - sum(loan_left(L) for active loans L where lender = p)

loan_left(L) = L.tokens - sum(usage.counted where loan = L)

active loan  = status active, expires_at > now, loan_left > 0

payer for a request from p:
  1. p, if p has an Anthropic key and own_left(p) > 0
  2. else the lender of p's active loan that expires first, if that lender still has a key
  3. else nobody: return 402
```

- Compute these numbers from `usage` every time. Don't store running totals.
- Check before each request. A request already running can go over, and that's fine for the prototype.
- When approving, refuse if `own_left(lender) < tokens`.

### Counting

```
counted = input_tokens + output_tokens + cache_creation_input_tokens
        + ceil(cache_read_input_tokens / 20)
```

### Proxy rules

Claude Code's requirements are described in [what Claude Code expects from a proxy](https://code.claude.com/docs/en/llm-gateway-protocol).

- **Endpoints:** handle `POST /v1/messages` and ignore anything after `?`. Other API paths get a 404 in Anthropic's error format. Claude Code falls back without `count_tokens`.
- **Auth:** accept the Toka key from `Authorization: Bearer` or `x-api-key`. Remove both before forwarding.
- **Forward unchanged:** the body and every `anthropic-*` header. Never rewrite the body.
- **Streaming:** pass each chunk on as soon as it arrives, including `ping` events. Buffering makes Claude Code stall.
- **Usage when streaming:** take `usage` from `message_start`. Then, for each `message_delta`, overwrite any fields it includes, because they're running totals. Without streaming, read `usage` from the reply.
- **Compression:** send `accept-encoding: identity` upstream so the proxy can read the stream.
- **Errors from Anthropic:** pass the status, headers and body back unchanged. Don't fall back to a loan, and don't record usage.
- **Client disconnects:** stop the upstream request and record whatever usage was seen.
- **Out of tokens:** return status 402 with header `x-should-retry: false` and this body:
  ```json
  {"type":"error","error":{"type":"billing_error","message":"Toka: you're out of tokens. ..."}}
  ```
- **Never store or log** prompts, replies or keys.

### Keys

| Key | Stored as |
| --- | --- |
| Toka key (`toka_` + 32 random bytes as hex) | SHA-256 hash only |
| Anthropic key | AES-256-GCM, encrypted with `TOKA_SECRET` from `.env` |
| Join code | SHA-256 hash, expiry, used time |

## Data

There's no database yet, so there's nothing to migrate. Rewrite `packages/db/migrations/001_init.sql` as the Toka schema below, and don't add more migration files. The app still runs that file on startup to create the tables.

Remove what only the LiteLLM design used: the `key_reveals`, `usage_events` and `sessions` tables, and the `models` and `litellm_key_id` columns. Loans stay in `ts.grants`: `budget_tokens` is the amount, `expires_at` the end, and `revoked` means ended.

| Table | Columns |
| --- | --- |
| `ts.people` | `slack_id` (key), `toka_key_hash` (unique), `anthropic_key_enc` (nullable), `monthly_limit`, `joined_at`, `updated_at` |
| `ts.join_codes` | `code_hash` (key), `slack_id`, `expires_at`, `used_at` |
| `ts.usage` | `id`, `at`, `requester_slack_id`, `payer_slack_id`, `grant_id` (nullable), `model`, `input`, `output`, `cache_write`, `cache_read`, `counted` |
| `ts.grants` | the existing loan columns, minus `models` and `litellm_key_id` |
| `ts.owner_settings`, `ts.audit_log` | as they are now |

## Fake server (`services/mock-llm`)

It implements `POST /v1/messages`, both streaming and normal, in Anthropic's format.

- **Token counts:** a tag in the latest user message sets the reported usage. Ignore older messages, because Claude Code resends them.
  ```
  [mock input=4000 output=500 cache_write=0 cache_read=40000]
  [mock error=429]
  ```
  Numbers left out are 0. With no tag, use 100 input and 100 output.
- **Reply text:** "Paid by <x-api-key>", so tests can see who paid.
- **Errors:** `error=<status>` returns that status with an Anthropic-style error body.

Also give the fake server some admin commands that can get/set rate limits so we can properly simulate various scenarios we might hit
in practice against actual Anthropic.

## Settings (`.env`)

| Variable | Example | Purpose |
| --- | --- | --- |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | `xoxb-...`, `xapp-...` | Slack, Socket Mode |
| `DATABASE_URL` | `postgres://...` | Optional. Leave empty to store data with PGlite in `./data`, so there's no database to install. |
| `UPSTREAM_URL` | `http://localhost:9000` | The fake server, or `https://api.anthropic.com` |
| `PUBLIC_URL` | `http://toka-computer:8787` | Used in setup links and the Claude Code settings |
| `PORT` | `8787` | Proxy and setup page |
| `TOKA_SECRET` | 64 hex characters | Encrypts Anthropic keys |

Test mode is on whenever `UPSTREAM_URL` isn't `https://api.anthropic.com`.

## Testing

**Automated**, with the fake server and the repo's fake Slack API. Sean joins with `mock-sean` and a 100k limit, Jacky with `mock-jacky` and 10k. Run in order:

1. Jacky uses 4k. Jacky's key pays, and he has 6k left.
2. Jacky uses 8k. It goes through, and he has 0 left.
3. Jacky's next request gets the 402 "out of tokens" error.
4. Jacky asks Sean for 50k and Sean denies it. Jacky is told, and requests still fail.
5. Jacky asks again without a duration and Sean approves. The loan lasts 3 days, and Sean has 50k left.
6. Jacky uses 20k. Sean's key pays, the loan has 30k left, and Sean still has 50k.
7. Jacky sends `[mock cache_read=40000]`. It counts as 2k.
8. Jacky sends `[mock error=429]`. Jacky gets the 429, and nothing is counted.
9. Sean ends the loan. Jacky's next request fails, and Sean has 78k left.
10. Jacky asks for 200k. Sean can't approve it and is told why.
11. A setup link works once, and not after 15 minutes. A real-looking key is refused in test mode.
12. No Slack message, log line or stored row contains an Anthropic key or a Toka key. Extend the existing leak test.

**By hand, with the $5 test key.** Sean creates an Anthropic API key with a $5 spend limit and joins with it. Jacky joins without a key, borrows from Sean, and uses Claude Code with `claude-haiku-5-5`. Check that:
- replies stream normally
- `/toka status` shows the usage
- the "out of tokens" message appears in Claude Code once the loan is used up

To switch to the real key: set `UPSTREAM_URL=https://api.anthropic.com`, clear the database, and have everyone join again.

**By hand, manually cURLing the toka proxy**
Also in a reasonable place to put docs (e.g. the PR description or issue description) provide us curl commands we can use to manually
hit the toka proxy to test the routes, e.g. the "control-plane" routes (e.g. getting usage, lending a key, etc.), and the "data-plane"
routes, e.g. POST /v1/messages

## Not building yet

LiteLLM, the `tokenshare` CLI, the notifier service, OpenAI, a shared pool, billing, notifications before a loan runs out.
