# tokenshare
Slack app that lends scoped LLM keys between coworkers. Notifications go to
the requester, never the key owner. Gateway = LiteLLM proxy.

Plan: https://claude.ai/artifact/Ez69cETU24cFcprTbw7JzK

## Rules
- Only edit files inside the directory your task names.
- Never edit packages/contracts or packages/db/migrations. Need a change?
  Stop and say exactly what and why.
- Never use real provider keys. Tests hit services/mock-llm.
- Never log, store or send a plaintext key. Store hashes only.
- Run `pnpm --filter <your-package> test` before saying you're done.
- Small commits with clear messages. Don't merge to main.

## Layout
- packages/contracts  zod schemas + types (lead only)
- packages/db         migrations (lead only), Store (memory + Postgres), one-time reveals
- packages/slack      SlackDM wrapper + FakeSlack
- packages/fakes      FakeKeyService, FakeNotifier
- packages/keys       workstream A (not started)
- services/slack-app  workstream B
- services/notifier   workstream C (not started)
- services/mock-llm   workstream E (not started)
- cli/                workstream D (not started)
- e2e/                workstream E (not started)

## Commands
- `pnpm install`, `pnpm typecheck`, `pnpm test`
- `pnpm dev:slack` runs the Slack app (needs .env; see .env.example)
