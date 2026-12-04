/**
 * Frozen shared contracts (tag: contracts-v1). Workers read these; only the
 * lead changes them. Every event and payload must parse with these schemas.
 */
import { z } from 'zod';

export const CONTRACTS_VERSION = 'contracts-v1';

export const Provider = z.enum(['anthropic', 'openai']);
export type Provider = z.infer<typeof Provider>;

export const GrantStatus = z.enum(['pending', 'active', 'denied', 'revoked', 'expired']);
export type GrantStatus = z.infer<typeof GrantStatus>;

const isoDate = z.string().datetime({ offset: true });

export const Grant = z.object({
  id: z.string().min(1),
  ownerSlackId: z.string().min(1),
  requesterSlackId: z.string().min(1),
  provider: Provider,
  models: z.array(z.string().min(1)).min(1),
  budgetTokens: z.number().int().positive(),
  expiresAt: isoDate,
  status: GrantStatus,
  litellmKeyId: z.string().min(1).optional(),
  createdAt: isoDate,
});
export type Grant = z.infer<typeof Grant>;

export interface KeyService {
  mint(grant: Grant): Promise<{ keyId: string; plaintext: string }>;
  revoke(keyId: string): Promise<void>;
  usage(keyId: string): Promise<{ spentUsd: number; tokens: number }>;
}

export const UsageEvent = z.object({
  grantId: z.string().min(1),
  requesterSlackId: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  model: z.string().min(1),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  at: isoDate,
});
export type UsageEvent = z.infer<typeof UsageEvent>;

export const NotifyEvent = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('approved'), grantId: z.string().min(1) }),
  z.object({ kind: z.literal('denied'), grantId: z.string().min(1) }),
  z.object({ kind: z.literal('revoked'), grantId: z.string().min(1) }),
  z.object({ kind: z.literal('expired'), grantId: z.string().min(1) }),
  z.object({ kind: z.literal('budget'), grantId: z.string().min(1), pct: z.union([z.literal(80), z.literal(100)]) }),
  z.object({ kind: z.literal('expiring'), grantId: z.string().min(1), hoursLeft: z.number().nonnegative() }),
  z.object({
    kind: z.literal('job_done'),
    grantId: z.string().min(1),
    sessionId: z.string().min(1),
    tokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
    durationSec: z.number().nonnegative(),
  }),
]);
export type NotifyEvent = z.infer<typeof NotifyEvent>;

export interface Notifier {
  send(e: NotifyEvent): Promise<void>;
}
