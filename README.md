# Toka

Borrow AI tokens from a teammate, approved in Slack.

Everyone joins once and gets one Toka key, which they put in Claude Code. Toka
runs a small proxy in front of Anthropic: for each request it uses your own
Anthropic key while your monthly limit lasts, then a loan from a teammate,
starting with the one that expires first. Lenders approve each loan in a Slack
DM, and borrowers never see the lender's key.

- [docs/user-flow.md](docs/user-flow.md): what people see and do
- [docs/technical.md](docs/technical.md): how it works
- [docs/curl.md](docs/curl.md): copy-paste curl commands for every route
- [docs/testing.md](docs/testing.md): test the whole flow with one command, alone (`pnpm test:flow`) or with a teammate (`pnpm test:pair`)

## How it fits together

One Node process (`services/toka`) runs:

- the **Slack bot** (`/toka join`, `/toka borrow @sean 50k`, `/toka status`, the Home tab and the
  Approve / Edit / Deny buttons), connected to Slack with Socket Mode, so Slack never needs to reach
  the Toka computer
- the **proxy** on `PORT` (8787): the setup page at `/join/<code>` and `POST /v1/messages`

Both share one database: Postgres if `DATABASE_URL` is set, otherwise PGlite files in `./data`, so
there's nothing to install.

| Path | Job |
| --- | --- |
| `services/toka` | Entry point: settings, bot + proxy in one process, test-mode admin API |
| `services/proxy` | Setup page, `/v1/messages`, choosing who pays, usage |
| `services/slack-app` | `/toka` commands, loan approval, status and Home tab |
| `services/mock-llm` | Fake Anthropic server for tests and local runs |
| `packages/db` | Schema, Store (memory + Postgres), encryption, accounting |
| `packages/contracts`, `packages/slack` | Shared types, Slack DM helper |

### Keys

| Key | Stored as |
| --- | --- |
| Toka key (`toka_` + 64 hex) | SHA-256 hash only. Shown once, on the setup page. |
| Anthropic key | AES-256-GCM, encrypted with `TOKA_SECRET` |
| Join code (in the setup link) | SHA-256 hash, 15-minute expiry, usable once |

No key is ever sent through Slack or written to a log.

## Run it

1. Create the Slack app from `manifest.json` (api.slack.com/apps → Create New App → From a manifest),
   or with the Slack CLI (`slack run`, which uses `.slack/`). Install it to your workspace.
2. Create an app-level token with `connections:write` for Socket Mode.
3. Set up and start:

Needs Node 20.12 or newer and pnpm.

```bash
pnpm install
cp .env.example .env   # fill in SLACK_BOT_TOKEN, SLACK_APP_TOKEN and TOKA_SECRET (openssl rand -hex 32)
pnpm dev:mock          # terminal 1: the fake Anthropic server on :9000
pnpm dev               # terminal 2: Toka, the bot and the proxy on :8787
```

`pnpm dev:all` starts both in one terminal (don't `export PORT` in your shell for that one: the fake
server would pick it up too; setting it in `.env` is fine). `pnpm start` runs Toka without file
watching. The database tables are created on startup. For Postgres instead of PGlite,
`docker compose up -d` and set `DATABASE_URL`.

Settings, all in the repo-root `.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` | required | Slack, Socket Mode |
| `TOKA_SECRET` | required | 64 hex characters; encrypts Anthropic keys |
| `UPSTREAM_URL` | `http://localhost:9000` | The fake server, or `https://api.anthropic.com` |
| `PORT` | `8787` | Proxy and setup page |
| `PUBLIC_URL` | `http://localhost:<PORT>` | How testers reach the proxy (e.g. over Tailscale); used in setup links and the Claude Code settings |
| `DATABASE_URL` | empty: PGlite in `./data` | Postgres connection string |
| `TOKA_ADMIN_TOKEN` | empty: off | Test mode only: turns on the admin API (see [docs/curl.md](docs/curl.md)) |
| `MAX_TOKENS`, `MAX_DURATION` | `50m`, `30d` | Largest loan |

Startup stops with a list of every missing or invalid setting.

### Test mode and the fake server

Test mode is on whenever `UPSTREAM_URL` isn't `https://api.anthropic.com`. Toka logs a `TEST MODE`
line on startup, every setup page shows a banner, and only made-up keys starting `mock-` (like
`mock-sean`) are accepted; real keys (`sk-ant-...`) are refused. The fake server
(`services/mock-llm`, [README](services/mock-llm/README.md)) replies `Paid by <key>` and reports
whatever usage a tag in the latest message asks for, e.g. `[mock input=4000 output=500]` or
`[mock error=429]`. It also has admin commands to set rate limits.

With `TOKA_ADMIN_TOKEN` set, test mode also offers an admin API on the proxy port for making setup
links, lending, approving and checking usage with curl. It uses the same checks as the Slack buttons
and still sends the Slack DMs. It's off in real mode.

### Switching to real Anthropic

1. Set `UPSTREAM_URL=https://api.anthropic.com` in `.env`.
2. Clear the database (delete `./data`, or `DROP SCHEMA ts CASCADE` in Postgres), because the stored
   `mock-` keys won't work.
3. Restart Toka and have everyone run `/toka join` again with a real key. For a first try, use an
   Anthropic API key with a small spend limit (e.g. $5).

### Using Toka from Claude Code

The setup page shows the exact settings. In `~/.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://toka-computer:8787",
    "ANTHROPIC_AUTH_TOKEN": "toka_..."
  }
}
```

## Test

```bash
pnpm typecheck && pnpm test
```

Tests never use real keys or Slack: they run against the fake server, a local fake Slack API that
records every call, and the in-memory store or real Postgres SQL through PGlite.

- `packages/db/test`: the store contract (memory and PGlite), encryption and accounting
- `services/proxy/test`: the setup page and `/v1/messages` against the fake server
- `services/slack-app/test`: the loan workflow, and the real Bolt app driven with Slack-shaped
  payloads, including a check that nothing key-shaped reaches Slack, acks or stored rows
- `services/toka/test`: settings and the admin API
- `services/mock-llm/test`: the fake server
- `e2e/`: the whole flow from technical.md (join, borrow, approve, use, end) against the fake server

`pnpm check:claude-code` runs the real Claude Code CLI against Toka and the fake server, to check
that Claude Code works through the proxy. It never uses a real key.
