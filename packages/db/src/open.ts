import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import pg from 'pg';
import { PgStore, migrate } from './pg.ts';
import type { Store } from './types.ts';

export type OpenStoreOptions = {
  /** Postgres connection string. When unset, an on-disk PGlite database is used. */
  databaseUrl?: string;
  /** Where PGlite keeps its files. Defaults to `./data`. */
  dataDir?: string;
};

/** Opens the database, runs the migration, and returns a Store over it. */
export async function openStore(opts: OpenStoreOptions = {}): Promise<{ store: Store; close(): Promise<void> }> {
  if (opts.databaseUrl) {
    const pool = new pg.Pool({ connectionString: opts.databaseUrl });
    try {
      await migrate(pool);
    } catch (err) {
      await pool.end();
      throw err;
    }
    return { store: new PgStore(pool), close: () => pool.end() };
  }
  const dir = resolve(opts.dataDir ?? './data');
  mkdirSync(dir, { recursive: true });
  const db = await PGlite.create(dir);
  try {
    await migrate(db);
  } catch (err) {
    await db.close();
    throw err;
  }
  return { store: new PgStore(db), close: () => db.close() };
}
