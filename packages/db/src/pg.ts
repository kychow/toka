import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GrantStatus } from '@tokenshare/contracts';
import {
  defaultOwnerSettings,
  type AuditEntry,
  type GrantPatch,
  type GrantRecord,
  type JoinCode,
  type OwnerSettings,
  type Person,
  type Store,
  type UsageRow,
} from './types.ts';

/** Anything with pg's `query` shape: a pg Pool/Client, or PGlite in tests. */
export interface Queryable {
  query(text: string, params?: unknown[]): Promise<{ rows: any[] }>;
  /** Multi-statement SQL (PGlite needs this; pg's `query` handles it without params). */
  exec?(sql: string): Promise<unknown>;
}

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export async function migrate(db: Queryable) {
  const run = (sql: string) => (db.exec ? db.exec(sql) : db.query(sql));
  await run('CREATE SCHEMA IF NOT EXISTS ts; CREATE TABLE IF NOT EXISTS ts.migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());');
  const done = new Set((await db.query('SELECT name FROM ts.migrations')).rows.map((r) => r.name as string));
  if (done.has('001_init.sql') && !(await db.query("SELECT to_regclass('ts.people') AS t")).rows[0]?.t) {
    throw new Error('database has the old tokenshare schema; drop schema ts and restart');
  }
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()) {
    if (done.has(file)) continue;
    await run(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    await db.query('INSERT INTO ts.migrations (name) VALUES ($1)', [file]);
  }
}

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : new Date(String(v)).toISOString());

function rowToGrant(r: any): GrantRecord {
  return {
    id: r.id,
    ownerSlackId: r.owner_slack_id,
    requesterSlackId: r.requester_slack_id,
    provider: r.provider,
    budgetTokens: Number(r.budget_tokens),
    durationSec: Number(r.duration_sec),
    expiresAt: iso(r.expires_at),
    status: r.status,
    createdAt: iso(r.created_at),
    ...(r.renews_grant_id ? { renewsGrantId: r.renews_grant_id } : {}),
    ...(r.owner_msg_channel && r.owner_msg_ts ? { ownerMessage: { channel: r.owner_msg_channel, ts: r.owner_msg_ts } } : {}),
  };
}

function rowToPerson(r: any): Person {
  return {
    slackId: r.slack_id,
    tokaKeyHash: r.toka_key_hash,
    ...(r.anthropic_key_enc ? { anthropicKeyEnc: r.anthropic_key_enc } : {}),
    monthlyLimit: Number(r.monthly_limit),
    joinedAt: iso(r.joined_at),
    updatedAt: iso(r.updated_at),
  };
}

function rowToUsage(r: any): UsageRow {
  return {
    at: iso(r.at),
    requesterSlackId: r.requester_slack_id,
    payerSlackId: r.payer_slack_id,
    ...(r.grant_id ? { grantId: r.grant_id } : {}),
    model: r.model,
    input: Number(r.input),
    output: Number(r.output),
    cacheWrite: Number(r.cache_write),
    cacheRead: Number(r.cache_read),
    counted: Number(r.counted),
  };
}

function rowToJoinCode(r: any): JoinCode {
  return {
    codeHash: r.code_hash,
    slackId: r.slack_id,
    expiresAt: iso(r.expires_at),
    ...(r.used_at ? { usedAt: iso(r.used_at) } : {}),
  };
}

const PATCH_COLUMNS: Record<keyof GrantPatch, string> = {
  status: 'status',
  expiresAt: 'expires_at',
  budgetTokens: 'budget_tokens',
  durationSec: 'duration_sec',
};

export class PgStore implements Store {
  constructor(private db: Queryable) {}

  async createGrant(g: GrantRecord) {
    await this.db.query(
      `INSERT INTO ts.grants (id, owner_slack_id, requester_slack_id, provider, budget_tokens, duration_sec,
         expires_at, status, renews_grant_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [g.id, g.ownerSlackId, g.requesterSlackId, g.provider, g.budgetTokens, g.durationSec, g.expiresAt, g.status,
        g.renewsGrantId ?? null, g.createdAt],
    );
  }

  async getGrant(id: string) {
    const { rows } = await this.db.query('SELECT * FROM ts.grants WHERE id = $1', [id]);
    return rows[0] ? rowToGrant(rows[0]) : null;
  }

  async transitionGrant(id: string, from: GrantStatus, patch: GrantPatch) {
    const sets: string[] = ['updated_at = now()'];
    const params: unknown[] = [id, from];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${PATCH_COLUMNS[k as keyof GrantPatch]} = $${params.length}`);
    }
    const { rows } = await this.db.query(`UPDATE ts.grants SET ${sets.join(', ')} WHERE id = $1 AND status = $2 RETURNING *`, params);
    return rows[0] ? rowToGrant(rows[0]) : null;
  }

  async setOwnerMessage(id: string, ref: { channel: string; ts: string }) {
    await this.db.query('UPDATE ts.grants SET owner_msg_channel = $2, owner_msg_ts = $3, updated_at = now() WHERE id = $1', [id, ref.channel, ref.ts]);
  }

  async listGrantsFor(slackId: string) {
    const { rows } = await this.db.query(
      'SELECT * FROM ts.grants WHERE owner_slack_id = $1 OR requester_slack_id = $1 ORDER BY created_at DESC LIMIT 100',
      [slackId],
    );
    return rows.map(rowToGrant);
  }

  async listActiveGrants(slackId: string) {
    const { rows } = await this.db.query(
      "SELECT * FROM ts.grants WHERE (owner_slack_id = $1 OR requester_slack_id = $1) AND status = 'active' ORDER BY created_at DESC",
      [slackId],
    );
    return rows.map(rowToGrant);
  }

  async getOwnerSettings(ownerSlackId: string): Promise<OwnerSettings> {
    const { rows } = await this.db.query('SELECT * FROM ts.owner_settings WHERE owner_slack_id = $1', [ownerSlackId]);
    const r = rows[0];
    if (!r) return defaultOwnerSettings(ownerSlackId);
    return {
      ownerSlackId,
      vacationMode: r.vacation_mode,
      autoApproveLimitTokens: Number(r.auto_approve_limit_tokens),
      ...(r.backup_approver_slack_id ? { backupApproverSlackId: r.backup_approver_slack_id } : {}),
    };
  }

  async putOwnerSettings(s: OwnerSettings) {
    await this.db.query(
      `INSERT INTO ts.owner_settings (owner_slack_id, vacation_mode, auto_approve_limit_tokens, backup_approver_slack_id)
       VALUES ($1,$2,$3,$4)
       ON CONFLICT (owner_slack_id) DO UPDATE SET vacation_mode = $2, auto_approve_limit_tokens = $3,
         backup_approver_slack_id = $4, updated_at = now()`,
      [s.ownerSlackId, s.vacationMode, s.autoApproveLimitTokens, s.backupApproverSlackId ?? null],
    );
  }

  async audit(e: Omit<AuditEntry, 'at' | 'detail'> & { detail?: Record<string, unknown> }) {
    await this.db.query('INSERT INTO ts.audit_log (actor_slack_id, action, grant_id, detail) VALUES ($1,$2,$3,$4)', [
      e.actorSlackId, e.action, e.grantId ?? null, JSON.stringify(e.detail ?? {}),
    ]);
  }

  async listAudit(grantId?: string) {
    const { rows } = grantId
      ? await this.db.query('SELECT * FROM ts.audit_log WHERE grant_id = $1 ORDER BY id', [grantId])
      : await this.db.query('SELECT * FROM ts.audit_log ORDER BY id');
    return rows.map((r) => ({
      at: iso(r.at),
      actorSlackId: r.actor_slack_id,
      action: r.action,
      detail: typeof r.detail === 'string' ? JSON.parse(r.detail) : r.detail,
      ...(r.grant_id ? { grantId: r.grant_id } : {}),
    }));
  }

  async getPerson(slackId: string) {
    const { rows } = await this.db.query('SELECT * FROM ts.people WHERE slack_id = $1', [slackId]);
    return rows[0] ? rowToPerson(rows[0]) : null;
  }

  async getPersonByKeyHash(tokaKeyHash: string) {
    const { rows } = await this.db.query('SELECT * FROM ts.people WHERE toka_key_hash = $1', [tokaKeyHash]);
    return rows[0] ? rowToPerson(rows[0]) : null;
  }

  async upsertPerson(p: Person) {
    await this.db.query(
      `INSERT INTO ts.people (slack_id, toka_key_hash, anthropic_key_enc, monthly_limit, joined_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6)
       ON CONFLICT (slack_id) DO UPDATE SET toka_key_hash = $2, anthropic_key_enc = $3, monthly_limit = $4,
         joined_at = $5, updated_at = $6`,
      [p.slackId, p.tokaKeyHash, p.anthropicKeyEnc ?? null, p.monthlyLimit, p.joinedAt, p.updatedAt],
    );
  }

  async insertJoinCode(c: JoinCode) {
    await this.db.query('INSERT INTO ts.join_codes (code_hash, slack_id, expires_at, used_at) VALUES ($1,$2,$3,$4)', [
      c.codeHash, c.slackId, c.expiresAt, c.usedAt ?? null,
    ]);
  }

  async peekJoinCode(codeHash: string, now: Date) {
    const { rows } = await this.db.query(
      'SELECT * FROM ts.join_codes WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2',
      [codeHash, now.toISOString()],
    );
    return rows[0] ? rowToJoinCode(rows[0]) : null;
  }

  async useJoinCode(codeHash: string, now: Date) {
    const { rows } = await this.db.query(
      `UPDATE ts.join_codes SET used_at = $2
       WHERE code_hash = $1 AND used_at IS NULL AND expires_at > $2 RETURNING *`,
      [codeHash, now.toISOString()],
    );
    return rows[0] ? rowToJoinCode(rows[0]) : null;
  }

  async recordUsage(u: UsageRow) {
    await this.db.query(
      `INSERT INTO ts.usage (at, requester_slack_id, payer_slack_id, grant_id, model, input, output, cache_write, cache_read, counted)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [u.at, u.requesterSlackId, u.payerSlackId, u.grantId ?? null, u.model, u.input, u.output, u.cacheWrite, u.cacheRead, u.counted],
    );
  }

  async sumCountedByPayer(payerSlackId: string, from: Date, to: Date) {
    const { rows } = await this.db.query(
      'SELECT COALESCE(SUM(counted), 0) AS total FROM ts.usage WHERE payer_slack_id = $1 AND at >= $2 AND at < $3',
      [payerSlackId, from.toISOString(), to.toISOString()],
    );
    return Number(rows[0].total);
  }

  async sumCountedByGrant(grantId: string) {
    const { rows } = await this.db.query('SELECT COALESCE(SUM(counted), 0) AS total FROM ts.usage WHERE grant_id = $1', [grantId]);
    return Number(rows[0].total);
  }

  async listUsage(slackId: string, limit: number) {
    const { rows } = await this.db.query(
      'SELECT * FROM ts.usage WHERE requester_slack_id = $1 OR payer_slack_id = $1 ORDER BY at DESC, id DESC LIMIT $2',
      [slackId, limit],
    );
    return rows.map(rowToUsage);
  }
}
