/** Entry point: `pnpm --filter @tokenshare/slack-app dev`. */
import { LogLevel } from '@slack/bolt';
import { openStore } from '@tokenshare/db';
import { fileURLToPath } from 'node:url';
import { createSlackApp } from './app.ts';
import { grantsConfig, loadEnv } from './config.ts';

// Repo-root .env, if present. Variables already set in the environment win.
try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {}

const env = loadEnv();

const { store } = await openStore({ databaseUrl: env.DATABASE_URL });

const socketMode = env.SOCKET_MODE === 'true';
const { app } = createSlackApp({
  bolt: {
    token: env.SLACK_BOT_TOKEN,
    ...(socketMode ? { socketMode: true, appToken: env.SLACK_APP_TOKEN! } : { signingSecret: env.SLACK_SIGNING_SECRET!, port: env.PORT }),
    logLevel: LogLevel.INFO,
  },
  store,
  config: grantsConfig(env),
});

if (socketMode) await app.start();
else await app.start(env.PORT);
app.logger.info(`tokenshare Slack app running (${socketMode ? 'Socket Mode' : `HTTP on :${env.PORT}`})`);
