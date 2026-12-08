import type { Grant, GrantStatus } from '@tokenshare/contracts';

/** A grant plus the columns only the Slack workflow needs. */
export type GrantRecord = Grant & {
  /** Requested lifetime; `expiresAt` is recomputed from it at approval. */
  durationSec: number;
  /** Set when this grant is a renewal of an earlier one. */
  renewsGrantId?: string;
  /** The owner's approval DM, so it can be updated once decided. */
  ownerMessage?: { channel: string; ts: string };
};

export type GrantPatch = Partial<Pick<GrantRecord, 'status' | 'expiresAt' | 'budgetTokens' | 'durationSec'>>;

export type OwnerSettings = {
  ownerSlackId: string;
  vacationMode: boolean;
  /** Requests at or under this many tokens auto-approve while on vacation. 0 = never. */
  autoApproveLimitTokens: number;
  backupApproverSlackId?: string;
};

/** Someone who has joined Toka. */
export type Person = {
  slackId: string;
  /** SHA-256 hex of the person's Toka key. */
  tokaKeyHash: string;
  /** `encryptSecret()` output; undefined means no Anthropic key (borrow-only). */
  anthropicKeyEnc?: string;
  /** Tokens per UTC month. */
  monthlyLimit: number;
  joinedAt: string;
  updatedAt: string;
};

/** A one-time setup link. Only the code's SHA-256 is stored. */
export type JoinCode = {
  codeHash: string;
  slackId: string;
  expiresAt: string;
  usedAt?: string;
};

/** One proxied request. `counted` is `countTokens()` of the four raw numbers. */
export type UsageRow = {
  at: string;
  requesterSlackId: string;
  payerSlackId: string;
  grantId?: string;
  model: string;
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  counted: number;
};

export type AuditAction = 'requested' | 'approved' | 'auto_approved' | 'denied' | 'revoked' | 'renewal_requested' | 'renewed';

export type AuditEntry = {
  at: string;
  actorSlackId: string;
  action: AuditAction;
  grantId?: string;
  detail: Record<string, unknown>;
};

export interface Store {
  createGrant(g: GrantRecord): Promise<void>;
  getGrant(id: string): Promise<GrantRecord | null>;
  /**
   * Compare-and-set: applies `patch` only if the grant is still in `from`.
   * Returns the updated grant, or null if it was not in `from` (someone else won).
   */
  transitionGrant(id: string, from: GrantStatus, patch: GrantPatch): Promise<GrantRecord | null>;
  setOwnerMessage(id: string, ref: { channel: string; ts: string }): Promise<void>;
  /** Grants where the user is owner or requester, newest first. */
  listGrantsFor(slackId: string): Promise<GrantRecord[]>;
  /** Every active grant where the user is owner or requester, with no limit, newest first. */
  listActiveGrants(slackId: string): Promise<GrantRecord[]>;
  getOwnerSettings(ownerSlackId: string): Promise<OwnerSettings>;
  putOwnerSettings(s: OwnerSettings): Promise<void>;
  audit(e: Omit<AuditEntry, 'at' | 'detail'> & { detail?: Record<string, unknown> }): Promise<void>;
  listAudit(grantId?: string): Promise<AuditEntry[]>;

  getPerson(slackId: string): Promise<Person | null>;
  getPersonByKeyHash(tokaKeyHash: string): Promise<Person | null>;
  /** Insert, or replace the person with the same `slackId`. */
  upsertPerson(p: Person): Promise<void>;

  insertJoinCode(c: JoinCode): Promise<void>;
  /** The code if it is unexpired and unused at `now`; null otherwise. */
  peekJoinCode(codeHash: string, now: Date): Promise<JoinCode | null>;
  /** Compare-and-set: marks the code used only if it is unexpired and unused, and returns it; null otherwise. */
  useJoinCode(codeHash: string, now: Date): Promise<JoinCode | null>;

  recordUsage(u: UsageRow): Promise<void>;
  /** Sum of `counted` paid by `payerSlackId` with `at` in [from, to). */
  sumCountedByPayer(payerSlackId: string, from: Date, to: Date): Promise<number>;
  sumCountedByGrant(grantId: string): Promise<number>;
  /** The latest `limit` usage rows where the person is requester or payer, newest first. */
  listUsage(slackId: string, limit: number): Promise<UsageRow[]>;
}

export const defaultOwnerSettings = (ownerSlackId: string): OwnerSettings => ({
  ownerSlackId,
  vacationMode: false,
  autoApproveLimitTokens: 0,
});
