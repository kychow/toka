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

const dataDir = repoRoot('data');
const db = await openStore({ ...(settings.databaseUrl ? { databaseUrl: settings.databaseUrl } : {}), dataDir });
log(settings.databaseUrl ? 'Database: Postgres from DATABASE_URL' : `Database: PGlite in ${dataDir}`);

const toka = createToka({ settings, store: db.store, log });
const { url } = await toka.start();
log(`Slack bot connected (Socket Mode). Proxy listening on ${url}, public URL ${settings.publicUrl}`);
if (toka.adminEnabled) log(`Admin API on ${url}/admin (test mode only; see docs/curl.md)`);

let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log(`${signal}: shutting down`);
  await toka.stop().catch(() => {});
  await db.close().catch(() => {});
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
