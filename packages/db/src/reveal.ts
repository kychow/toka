/**
 * One-time reveal tokens. The Slack app creates one at approval and DMs the
 * token (never the key). The CLI exchanges it once, within 15 minutes, at the
 * notifier's POST /cli/redeem, which calls `redeemReveal`.
 *
 * The database stores sha256(token) and the key encrypted with AES-256-GCM
 * under HKDF(token). Without the token the row is useless.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import type { RevealRecord, Store } from './types.ts';

export const REVEAL_TTL_MS = 15 * 60 * 1000;
// Hex body: no '-' or 's', so a reveal token can never look like an `sk-` key.
const TOKEN_RE = /^tsr_[0-9a-f]{64}$/;

export const hashRevealToken = (token: string) => createHash('sha256').update(token).digest('hex');

function deriveKey(token: string, tokenHash: string) {
  return Buffer.from(hkdfSync('sha256', token, tokenHash, 'tokenshare-reveal-v1', 32));
}

export function createReveal(grantId: string, plaintextKey: string, now = new Date()): { token: string; record: RevealRecord } {
  const token = `tsr_${randomBytes(32).toString('hex')}`;
  const tokenHash = hashRevealToken(token);
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(token, tokenHash), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintextKey, 'utf8'), cipher.final()]);
  return {
    token,
    record: {
      tokenHash,
      grantId,
      ciphertext: ciphertext.toString('base64'),
      iv: iv.toString('base64'),
      authTag: cipher.getAuthTag().toString('base64'),
      expiresAt: new Date(now.getTime() + REVEAL_TTL_MS).toISOString(),
    },
  };
}

/** Returns the key for a valid, unused, unexpired token; null otherwise. Burns the token. */
export async function redeemReveal(store: Store, token: string, now = new Date()): Promise<{ grantId: string; plaintext: string } | null> {
  if (!TOKEN_RE.test(token)) return null;
  const tokenHash = hashRevealToken(token);
  const r = await store.takeReveal(tokenHash, now);
  if (!r) return null;
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(token, tokenHash), Buffer.from(r.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(r.authTag, 'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(r.ciphertext, 'base64')), decipher.final()]).toString('utf8');
  return { grantId: r.grantId, plaintext };
}
