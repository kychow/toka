import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { GrantStatus } from '@tokenshare/contracts';
import { defaultOwnerSettings, type AuditEntry, type GrantPatch, type GrantRecord, type OwnerSettings, type RevealRecord, type Store } from './types.ts';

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
    models: r.models,
    budgetTokens: Number(r.budget_tokens),
    durationSec: Number(r.duration_sec),
    expiresAt: iso(r.expires_at),
    status: r.status,
    createdAt: iso(r.created_at),
    ...(r.litellm_key_id ? { litellmKeyId: r.litellm_key_id } : {}),
    ...(r.renews_grant_id ? { renewsGrantId: r.renews_grant_id } : {}),
    ...(r.owner_msg_channel && r.owner_msg_ts ? { ownerMessage: { channel: r.owner_msg_channel, ts: r.owner_msg_ts } } : {}),
  };
}

const PATCH_COLUMNS: Record<keyof GrantPatch, string> = {
  status: 'status',
  litellmKeyId: 'litellm_key_id',
  expiresAt: 'expires_at',
  budgetTokens: 'budget_tokens',
  durationSec: 'duration_sec',
  models: 'models',
};

export class PgStore implements Store {
  constructor(private db: Queryable) {}

  async createGrant(g: GrantRecord) {
    await this.db.query(
      `INSERT INTO ts.grants (id, owner_slack_id, requester_slack_id, provider, models, budget_tokens, duration_sec,
         expires_at, status, litellm_key_id, renews_grant_id, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [g.id, g.ownerSlackId, g.requesterSlackId, g.provider, g.models, g.budgetTokens, g.durationSec, g.expiresAt, g.status,
        g.litellmKeyId ?? null, g.renewsGrantId ?? null, g.createdAt],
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

  async insertReveal(r: RevealRecord) {
    await this.db.query(
      'INSERT INTO ts.key_reveals (token_hash, grant_id, ciphertext, iv, auth_tag, expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [r.tokenHash, r.grantId, r.ciphertext, r.iv, r.authTag, r.expiresAt],
    );
  }

  async takeReveal(tokenHash: string, now: Date) {
    const { rows } = await this.db.query(
      `UPDATE ts.key_reveals SET redeemed_at = $2
       WHERE token_hash = $1 AND redeemed_at IS NULL AND expires_at > $2 RETURNING *`,
      [tokenHash, now.toISOString()],
    );
    const r = rows[0];
    if (!r) return null;
    return { tokenHash: r.token_hash, grantId: r.grant_id, ciphertext: r.ciphertext, iv: r.iv, authTag: r.auth_tag, expiresAt: iso(r.expires_at), redeemedAt: iso(r.redeemed_at) };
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
}
