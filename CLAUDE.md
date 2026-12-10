# Toka
Slack app that lets someone who has run out of AI tokens borrow some from a
teammate. One Node process runs the Slack bot and a small proxy in front of
Anthropic. Everyone has one Toka key; the proxy decides per request whose
Anthropic key pays. The lender approves each loan in Slack, and the borrower
never sees the lender's key.

Design: docs/user-flow.md (what people see) and docs/technical.md (how it works).
Where this file and those docs disagree, the docs win.

## Rules
- Never use real provider keys in tests or examples. Tests use the fake server
  (services/mock-llm) and made-up keys like `mock-sean`.
- Never log, store or send a plaintext key. Anthropic keys are stored
  AES-256-GCM-encrypted with `TOKA_SECRET`; Toka keys and join codes are stored
  as SHA-256 hashes only. Keys never go through Slack; a person sees their own
  Toka key once, on the setup page.
- Keep packages/db/migrations/001_init.sql as the only migration.
- Run `pnpm typecheck` and `pnpm test` before saying you're done.
- Small commits with clear messages. Don't merge to main.
- No merge commits; always rebase. Use `git pull --rebase`, rebase a branch
  onto main instead of merging main into it, and land PRs with rebase-merge.

## Layout
- packages/contracts  zod schemas + types (Grant = a loan)
- packages/db         schema, Store (memory + Postgres/PGlite), crypto, accounting, openStore()
- packages/slack      SlackDM wrapper
- services/toka       the entry: settings, one process running bot + proxy, test-mode admin API
- services/proxy      setup page /join/<code>, POST /v1/messages, routing, usage
- services/slack-app  /toka commands, loan approval, status and Home tab
- services/mock-llm   fake Anthropic server with rate-limit admin commands
- e2e/                end-to-end tests

`ts.owner_settings` and the `getOwnerSettings`/`putOwnerSettings` Store methods
are kept as they were but nothing uses them now.

## Commands
- `pnpm install`, `pnpm typecheck`, `pnpm test`
- `pnpm dev:mock` runs the fake Anthropic server on :9000
- `pnpm dev` runs Toka (bot + proxy on :8787) with reload; `pnpm start` without
- `pnpm dev:all` runs both
- Settings come from the repo-root `.env`; see `.env.example`
- curl recipes for every route: docs/curl.md
- `pnpm test:flow` runs all of them against the running stack; `pnpm test:pair` waits for a teammate to approve in Slack (docs/testing.md)
