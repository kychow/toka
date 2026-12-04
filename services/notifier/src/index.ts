/**
 * Entry point: `pnpm --filter @tokenshare/notifier dev`.
 *
 * Needs Postgres: the login codes are written by the Slack app, so a separate
 * process can only see them through a shared database. With no DATABASE_URL,
 * the Slack app serves /cli/redeem itself instead (see services/slack-app).
 */
import { fileURLToPath } from 'node:url';
import { PgStore, migrate } from '@tokenshare/db';
import pg from 'pg';
import { z } from 'zod';
import { startNotifier } from './server.ts';

try {
  process.loadEnvFile(fileURLToPath(new URL('../../../.env', import.meta.url)));
} catch {}

const env = z
  .object({
    DATABASE_URL: z.string({ error: 'required: the notifier reads login codes from Postgres' }),
    NOTIFIER_PORT: z.coerce.number().int().default(8787),
    NOTIFIER_HOST: z.string().default('127.0.0.1'),
    GATEWAY_URL: z.string().default('http://localhost:4000'),
  })
  .parse(process.env);

const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
await migrate(pool);
const { url } = await startNotifier({
  store: new PgStore(pool),
  gatewayUrl: env.GATEWAY_URL,
  port: env.NOTIFIER_PORT,
  host: env.NOTIFIER_HOST,
  log: (line) => console.log(`[notifier] ${line}`),
});
console.log(`[notifier] listening on ${url}`);
