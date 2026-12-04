import type { GrantStatus } from '@tokenshare/contracts';
import { defaultOwnerSettings, type AuditEntry, type GrantPatch, type GrantRecord, type OwnerSettings, type RevealRecord, type Store } from './types.ts';

const clone = <T>(v: T): T => structuredClone(v);

/** In-memory Store for unit tests and local runs without Postgres. */
export class MemoryStore implements Store {
  private grants = new Map<string, GrantRecord>();
  private settings = new Map<string, OwnerSettings>();
  private reveals = new Map<string, RevealRecord>();
  private auditLog: AuditEntry[] = [];

  async createGrant(g: GrantRecord) {
    if (this.grants.has(g.id)) throw new Error(`grant ${g.id} exists`);
    this.grants.set(g.id, clone(g));
  }

  async getGrant(id: string) {
    const g = this.grants.get(id);
    return g ? clone(g) : null;
  }

  async transitionGrant(id: string, from: GrantStatus, patch: GrantPatch) {
    const g = this.grants.get(id);
    if (!g || g.status !== from) return null;
    const next = { ...g, ...clone(patch) };
    this.grants.set(id, next);
    return clone(next);
  }

  async setOwnerMessage(id: string, ref: { channel: string; ts: string }) {
    const g = this.grants.get(id);
    if (g) g.ownerMessage = { ...ref };
  }

  async listGrantsFor(slackId: string) {
    return [...this.grants.values()]
      .filter((g) => g.ownerSlackId === slackId || g.requesterSlackId === slackId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }

  async getOwnerSettings(ownerSlackId: string) {
    return clone(this.settings.get(ownerSlackId) ?? defaultOwnerSettings(ownerSlackId));
  }

  async putOwnerSettings(s: OwnerSettings) {
    this.settings.set(s.ownerSlackId, clone(s));
  }

  async insertReveal(r: RevealRecord) {
    this.reveals.set(r.tokenHash, clone(r));
  }

  async takeReveal(tokenHash: string, now: Date) {
    const r = this.reveals.get(tokenHash);
    if (!r || r.redeemedAt || new Date(r.expiresAt) <= now) return null;
    r.redeemedAt = now.toISOString();
    return clone(r);
  }

  async audit(e: Omit<AuditEntry, 'at' | 'detail'> & { detail?: Record<string, unknown> }) {
    this.auditLog.push({ at: new Date().toISOString(), detail: {}, ...clone(e) } as AuditEntry);
  }

  async listAudit(grantId?: string) {
    return this.auditLog.filter((e) => !grantId || e.grantId === grantId).map(clone);
  }

  /** Test helper: every stored value, for leak scans. */
  dump() {
    return { grants: [...this.grants.values()], reveals: [...this.reveals.values()], audit: this.auditLog, settings: [...this.settings.values()] };
  }
}
