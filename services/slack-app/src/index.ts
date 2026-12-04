/** Entry point: `pnpm --filter @tokenshare/slack-app dev`. */
import { LogLevel } from '@slack/bolt';
import { FakeKeyService } from '@tokenshare/fakes';
import { MemoryStore, PgStore, migrate, type Store } from '@tokenshare/db';
import type { KeyService } from '@tokenshare/contracts';
import { startNotifier } from '@tokenshare/notifier';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createSlackApp } from './app.ts';
import { grantsConfig, loadEnv } from './config.ts';

// Repo-root .env, if present. Variables already set in the environment win.
try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {}

const env = loadEnv();

let store: Store;
if (env.DATABASE_URL) {
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  await migrate(pool);
  store = new PgStore(pool);
} else {
  console.warn('DATABASE_URL not set: using an in-memory store; grants vanish on restart.');
  store = new MemoryStore();
  const { url } = await startNotifier({
    store,
    gatewayUrl: env.GATEWAY_URL,
    port: env.NOTIFIER_PORT,
    log: (line) => console.log(`[notifier] ${line}`),
  });
  console.warn(`In-memory store: serving POST /cli/redeem at ${url} for \`tokenshare login\`.`);
}

let keys: KeyService;
if (env.TOKENSHARE_FAKE_KEYS === '1') {
  console.warn('TOKENSHARE_FAKE_KEYS=1: approvals mint fake keys that no gateway accepts.');
  keys = new FakeKeyService();
} else {
  // Workstream A (packages/keys) provides the LiteLLM-backed KeyService.
  throw new Error('No KeyService yet: set TOKENSHARE_FAKE_KEYS=1 until packages/keys lands.');
}

const socketMode = env.SOCKET_MODE === 'true';
const { app } = createSlackApp({
  bolt: {
    token: env.SLACK_BOT_TOKEN,
    ...(socketMode ? { socketMode: true, appToken: env.SLACK_APP_TOKEN! } : { signingSecret: env.SLACK_SIGNING_SECRET!, port: env.PORT }),
    logLevel: LogLevel.INFO,
  },
  store,
  keys,
  config: grantsConfig(env),
});

if (socketMode) await app.start();
else await app.start(env.PORT);
app.logger.info(`tokenshare Slack app running (${socketMode ? 'Socket Mode' : `HTTP on :${env.PORT}`})`);
