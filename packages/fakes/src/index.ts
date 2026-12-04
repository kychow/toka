import { randomBytes } from 'node:crypto';
import type { Grant, KeyService, Notifier, NotifyEvent } from '@tokenshare/contracts';

/** In-memory KeyService. Plaintext keys look like real LiteLLM keys so leak tests can catch them. */
export class FakeKeyService implements KeyService {
  readonly minted: { grant: Grant; keyId: string; plaintext: string }[] = [];
  readonly revoked: string[] = [];
  failNextMint = false;

  async mint(grant: Grant) {
    if (this.failNextMint) {
      this.failNextMint = false;
      throw new Error('fake mint failure');
    }
    const keyId = `key_${this.minted.length + 1}`;
    const plaintext = `sk-${randomBytes(16).toString('hex')}`;
    this.minted.push({ grant, keyId, plaintext });
    return { keyId, plaintext };
  }

  async revoke(keyId: string) {
    this.revoked.push(keyId);
  }

  async usage(_keyId: string) {
    return { spentUsd: 0, tokens: 0 };
  }
}

export class FakeNotifier implements Notifier {
  readonly sent: NotifyEvent[] = [];
  async send(e: NotifyEvent) {
    this.sent.push(e);
  }
}
