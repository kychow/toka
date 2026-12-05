/**
 * Who can spend what. Every number is computed from `usage` on each call;
 * nothing keeps running totals. Months are UTC calendar months.
 */
import type { GrantRecord, Store } from './types.ts';

export type TokenCounts = { input: number; output: number; cacheWrite: number; cacheRead: number };

/** Cache reads count at 1/20th, rounded up. */
export const countTokens = (u: TokenCounts) => u.input + u.output + u.cacheWrite + Math.ceil(u.cacheRead / 20);

export const monthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export const nextMonthStart = (now: Date) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

/** Tokens the borrower can still spend on this loan, never below 0. */
export async function loanLeft(store: Store, grant: GrantRecord): Promise<number> {
  return Math.max(0, grant.budgetTokens - (await store.sumCountedByGrant(grant.id)));
}

export async function isActiveLoan(store: Store, grant: GrantRecord, now: Date): Promise<boolean> {
  return grant.status === 'active' && new Date(grant.expiresAt) > now && (await loanLeft(store, grant)) > 0;
}

async function activeLoans(store: Store, slackId: string, role: 'ownerSlackId' | 'requesterSlackId', now: Date) {
  const mine = (await store.listActiveGrants(slackId)).filter((g) => g[role] === slackId);
  const active: GrantRecord[] = [];
  for (const g of mine) if (await isActiveLoan(store, g, now)) active.push(g);
  return active;
}

/**
 * The person's monthly limit, minus what they paid for this month, minus
 * what is still reserved by their active loans. 0 if they haven't joined.
 */
export async function ownLeft(store: Store, slackId: string, now: Date): Promise<number> {
  const person = await store.getPerson(slackId);
  if (!person) return 0;
  const spent = await store.sumCountedByPayer(slackId, monthStart(now), nextMonthStart(now));
  let reserved = 0;
  for (const g of await activeLoans(store, slackId, 'ownerSlackId', now)) reserved += await loanLeft(store, g);
  return Math.max(0, person.monthlyLimit - spent - reserved);
}

/**
 * Who pays for a request from `slackId`: themselves if they have a key and
 * tokens left, else the lender of their soonest-expiring active loan whose
 * lender still has a key, else nobody.
 */
export async function choosePayer(store: Store, slackId: string, now: Date): Promise<{ payerSlackId: string; grantId?: string } | null> {
  const person = await store.getPerson(slackId);
  if (person?.anthropicKeyEnc && (await ownLeft(store, slackId, now)) > 0) return { payerSlackId: slackId };
  const loans = (await activeLoans(store, slackId, 'requesterSlackId', now)).sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  for (const loan of loans) {
    const lender = await store.getPerson(loan.ownerSlackId);
    if (lender?.anthropicKeyEnc) return { payerSlackId: loan.ownerSlackId, grantId: loan.id };
  }
  return null;
}
