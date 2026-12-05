import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

export const JOIN_CODE_TTL_MS = 15 * 60_000;

const SECRET_RE = /^[0-9a-fA-F]{64}$/;
const FORMAT = 'v1';
const AUTH_TAG_BYTES = 16;

/** A person's Toka key: `toka_` + 32 random bytes as hex. */
export const newTokaKey = () => `toka_${randomBytes(32).toString('hex')}`;

/** A URL-safe one-time join code with 32 bytes of entropy. */
export const newJoinCode = () => randomBytes(32).toString('base64url');

export const sha256Hex = (s: string) => createHash('sha256').update(s).digest('hex');

function keyFrom(secretHex: string) {
  if (!SECRET_RE.test(secretHex)) throw new Error('TOKA_SECRET must be 64 hex characters');
  return Buffer.from(secretHex, 'hex');
}

/** AES-256-GCM. Returns `v1.<iv>.<tag>.<ciphertext>`, each part base64url. */
export function encryptSecret(plain: string, secretHex: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyFrom(secretHex), iv);
  const ciphertext = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [FORMAT, iv, cipher.getAuthTag(), ciphertext].map((p) => (typeof p === 'string' ? p : p.toString('base64url'))).join('.');
}

/** Reverses `encryptSecret`. Throws if the secret is wrong or the value was tampered with. */
export function decryptSecret(enc: string, secretHex: string): string {
  const [format, iv, tag, ciphertext, ...rest] = enc.split('.');
  if (format !== FORMAT || !iv || !tag || ciphertext === undefined || rest.length) throw new Error('not an encrypted secret');
  const authTag = Buffer.from(tag, 'base64url');
  if (authTag.length !== AUTH_TAG_BYTES) throw new Error('not an encrypted secret');
  const decipher = createDecipheriv('aes-256-gcm', keyFrom(secretHex), Buffer.from(iv, 'base64url'), { authTagLength: AUTH_TAG_BYTES });
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8');
}
