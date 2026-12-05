/**
 * Shared contracts for Toka. Every payload that crosses a package boundary
 * must parse with these schemas.
 */
import { z } from 'zod';

export const CONTRACTS_VERSION = 'contracts-v2';

export const Provider = z.enum(['anthropic']);
export type Provider = z.infer<typeof Provider>;

export const GrantStatus = z.enum(['pending', 'active', 'denied', 'revoked', 'expired']);
export type GrantStatus = z.infer<typeof GrantStatus>;

const isoDate = z.string().datetime({ offset: true });

/** A loan: the owner (lender) lets the requester (borrower) spend `budgetTokens` until `expiresAt`. */
export const Grant = z.object({
  id: z.string().min(1),
  ownerSlackId: z.string().min(1),
  requesterSlackId: z.string().min(1),
  provider: Provider,
  budgetTokens: z.number().int().positive(),
  expiresAt: isoDate,
  status: GrantStatus,
  createdAt: isoDate,
});
export type Grant = z.infer<typeof Grant>;

export const NotifyEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('denied'), grantId: z.string().min(1) }),
  z.object({ kind: z.literal('revoked'), grantId: z.string().min(1) }),
]);
export type NotifyEvent = z.infer<typeof NotifyEvent>;

export interface Notifier {
  send(e: NotifyEvent): Promise<void>;
}
