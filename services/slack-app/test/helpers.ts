import { expect } from 'vitest';
import { encryptSecret, newTokaKey, sha256Hex, type Store } from '@tokenshare/db';
import type { GrantsConfig } from '../src/grants.ts';

/** Anything shaped like a provider key or a Toka key. */
export const KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}|\btoka_[0-9a-f]{16,}/;

export const config: GrantsConfig = {
  limits: { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 },
  publicUrl: 'http://toka.test:8787',
  testMode: true,
};

const TEST_SECRET = 'f'.repeat(64);

export type JoinOptions = { monthlyLimit?: number; withKey?: boolean };

/** Joins each person with a fresh Toka key and (by default) a mock Anthropic key, and returns every plaintext. */
export async function joinPeople(store: Store, slackIds: string[], opts: JoinOptions = {}): Promise<string[]> {
  const secrets: string[] = [];
  for (const slackId of slackIds) {
    const tokaKey = newTokaKey();
    const anthropicKey = `mock-${slackId.toLowerCase()}-${sha256Hex(tokaKey).slice(0, 24)}`;
    secrets.push(tokaKey, anthropicKey);
    const now = new Date().toISOString();
    await store.upsertPerson({
      slackId,
      tokaKeyHash: sha256Hex(tokaKey),
      ...(opts.withKey === false ? {} : { anthropicKeyEnc: encryptSecret(anthropicKey, TEST_SECRET) }),
      monthlyLimit: opts.monthlyLimit ?? 10_000_000,
      joinedAt: now,
      updatedAt: now,
    });
  }
  return secrets;
}

/** Records usage paid by `payerSlackId`, optionally against a loan. */
export async function spend(store: Store, payerSlackId: string, counted: number, opts: { requester?: string; grantId?: string; at?: Date } = {}) {
  await store.recordUsage({
    at: (opts.at ?? new Date()).toISOString(),
    requesterSlackId: opts.requester ?? payerSlackId,
    payerSlackId,
    ...(opts.grantId ? { grantId: opts.grantId } : {}),
    model: 'claude-test',
    input: counted,
    output: 0,
    cacheWrite: 0,
    cacheRead: 0,
    counted,
  });
}

/** Fails if any of `secrets` appears in `haystack`, or, with `pattern`, anything key-shaped does. */
export function expectNoKeys(haystack: unknown, secrets: string[], opts: { pattern?: boolean } = { pattern: true }) {
  const s = typeof haystack === 'string' ? haystack : JSON.stringify(haystack);
  expect(secrets.length, 'test should have created at least one key').toBeGreaterThan(0);
  for (const secret of secrets) expect(s).not.toContain(secret);
  if (opts.pattern) expect(s).not.toMatch(KEY_PATTERN);
}
