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

export type GrantPatch = Partial<Pick<GrantRecord, 'status' | 'litellmKeyId' | 'expiresAt' | 'budgetTokens' | 'durationSec' | 'models'>>;

export type OwnerSettings = {
  ownerSlackId: string;
  vacationMode: boolean;
  /** Requests at or under this many tokens auto-approve while on vacation. 0 = never. */
  autoApproveLimitTokens: number;
  backupApproverSlackId?: string;
};

export type RevealRecord = {
  tokenHash: string;
  grantId: string;
  ciphertext: string;
  iv: string;
  authTag: string;
  expiresAt: string;
  redeemedAt?: string;
};

export type AuditAction =
  | 'requested'
  | 'approved'
  | 'auto_approved'
  | 'denied'
  | 'revoked'
  | 'renewal_requested'
  | 'renewed'
  | 'mint_failed';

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
  getOwnerSettings(ownerSlackId: string): Promise<OwnerSettings>;
  putOwnerSettings(s: OwnerSettings): Promise<void>;
  insertReveal(r: RevealRecord): Promise<void>;
  /** Marks an unexpired, unredeemed reveal as redeemed and returns it; null otherwise. */
  takeReveal(tokenHash: string, now: Date): Promise<RevealRecord | null>;
  audit(e: Omit<AuditEntry, 'at' | 'detail'> & { detail?: Record<string, unknown> }): Promise<void>;
  listAudit(grantId?: string): Promise<AuditEntry[]>;
}

export const defaultOwnerSettings = (ownerSlackId: string): OwnerSettings => ({
  ownerSlackId,
  vacationMode: false,
  autoApproveLimitTokens: 0,
});
