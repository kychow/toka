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

const LIST_LIMIT = 100;

const clone = <T>(v: T): T => structuredClone(v);

const isLive = (c: JoinCode, now: Date) => !c.usedAt && new Date(c.expiresAt) > now;

/** In-memory Store for unit tests and local runs without Postgres. */
export class MemoryStore implements Store {
  private grants = new Map<string, GrantRecord>();
  private settings = new Map<string, OwnerSettings>();
  private people = new Map<string, Person>();
  private joinCodes = new Map<string, JoinCode>();
  private usage: UsageRow[] = [];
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
      .slice(0, LIST_LIMIT)
      .map(clone);
  }

  async listActiveGrants(slackId: string) {
    return [...this.grants.values()]
      .filter((g) => g.status === 'active' && (g.ownerSlackId === slackId || g.requesterSlackId === slackId))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(clone);
  }

  async getOwnerSettings(ownerSlackId: string) {
    return clone(this.settings.get(ownerSlackId) ?? defaultOwnerSettings(ownerSlackId));
  }

  async putOwnerSettings(s: OwnerSettings) {
    this.settings.set(s.ownerSlackId, clone(s));
  }

  async audit(e: Omit<AuditEntry, 'at' | 'detail'> & { detail?: Record<string, unknown> }) {
    this.auditLog.push({ at: new Date().toISOString(), detail: {}, ...clone(e) } as AuditEntry);
  }

  async listAudit(grantId?: string) {
    return this.auditLog.filter((e) => !grantId || e.grantId === grantId).map(clone);
  }

  async getPerson(slackId: string) {
    const p = this.people.get(slackId);
    return p ? clone(p) : null;
  }

  async getPersonByKeyHash(tokaKeyHash: string) {
    const p = [...this.people.values()].find((x) => x.tokaKeyHash === tokaKeyHash);
    return p ? clone(p) : null;
  }

  async upsertPerson(p: Person) {
    const clash = [...this.people.values()].find((x) => x.tokaKeyHash === p.tokaKeyHash && x.slackId !== p.slackId);
    if (clash) throw new Error('toka key hash already in use');
    this.people.set(p.slackId, clone(p));
  }

  async insertJoinCode(c: JoinCode) {
    if (this.joinCodes.has(c.codeHash)) throw new Error('join code exists');
    this.joinCodes.set(c.codeHash, clone(c));
  }

  async peekJoinCode(codeHash: string, now: Date) {
    const c = this.joinCodes.get(codeHash);
    return c && isLive(c, now) ? clone(c) : null;
  }

  async useJoinCode(codeHash: string, now: Date) {
    const c = this.joinCodes.get(codeHash);
    if (!c || !isLive(c, now)) return null;
    c.usedAt = now.toISOString();
    return clone(c);
  }

  async recordUsage(u: UsageRow) {
    this.usage.push(clone(u));
  }

  async sumCountedByPayer(payerSlackId: string, from: Date, to: Date) {
    return this.usage
      .filter((u) => u.payerSlackId === payerSlackId && new Date(u.at) >= from && new Date(u.at) < to)
      .reduce((sum, u) => sum + u.counted, 0);
  }

  async sumCountedByGrant(grantId: string) {
    return this.usage.filter((u) => u.grantId === grantId).reduce((sum, u) => sum + u.counted, 0);
  }

  async listUsage(slackId: string, limit: number) {
    return this.usage
      .map((u, i) => ({ u, i }))
      .filter(({ u }) => u.requesterSlackId === slackId || u.payerSlackId === slackId)
      .sort((a, b) => b.u.at.localeCompare(a.u.at) || b.i - a.i)
      .slice(0, limit)
      .map(({ u }) => clone(u));
  }

  /** Test helper: every stored value, for leak scans. */
  dump() {
    return {
      grants: [...this.grants.values()],
      people: [...this.people.values()],
      joinCodes: [...this.joinCodes.values()],
      usage: this.usage,
      audit: this.auditLog,
      settings: [...this.settings.values()],
    };
  }
}
