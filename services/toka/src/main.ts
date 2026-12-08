import { fileURLToPath } from 'node:url';
import { openStore } from '@tokenshare/db';
import { loadSettings, type Settings } from './settings.ts';
import { createToka } from './toka.ts';

const repoRoot = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const log = (msg: string) => console.log(`[toka] ${msg}`);

try {
  process.loadEnvFile(repoRoot('.env'));
} catch {}

let settings: Settings;
try {
  settings = loadSettings();
} catch (err) {
  console.error((err as Error).message);
  process.exit(1);
}

if (settings.testMode) {
  log(`TEST MODE: requests go to ${settings.upstreamUrl}, not Anthropic. Only made-up keys starting mock- are accepted.`);
} else {
  log(`REAL MODE: requests go to ${settings.upstreamUrl} and spend real tokens.`);
}

function reason(err: unknown): string {
  const e = err as { code?: unknown; name?: unknown; data?: { error?: unknown } };
  const slackError = typeof e?.data?.error === 'string' ? ` (${e.data.error})` : '';
  const code = typeof e?.code === 'string' ? e.code : typeof e?.name === 'string' ? e.name : 'unknown error';
  return `${code}${slackError}`;
}

const dataDir = repoRoot('data');
let db: Awaited<ReturnType<typeof openStore>>;
try {
  db = await openStore({ ...(settings.databaseUrl ? { databaseUrl: settings.databaseUrl } : {}), dataDir });
} catch (err) {
  console.error(`[toka] Couldn't open the database: ${reason(err)}`);
  process.exit(1);
}
log(settings.databaseUrl ? 'Database: Postgres from DATABASE_URL' : `Database: PGlite in ${dataDir}`);

const toka = createToka({ settings, store: db.store, log });

let stopping = false;
async function shutdown(signal: string, exitCode = 0) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  setTimeout(() => process.exit(1), 5000).unref();
  await toka.stop().catch(() => {});
  await db.close().catch(() => {});
  process.exit(exitCode);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await toka.start();
} catch (err) {
  console.error(`[toka] Couldn't start (check PORT and the Slack tokens): ${reason(err)}`);
  await shutdown('startup failure', 1);
}
