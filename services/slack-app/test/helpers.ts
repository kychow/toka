import { expect } from 'vitest';
import { FakeKeyService } from '@tokenshare/fakes';
import type { GrantsConfig } from '../src/grants.ts';

/** Anything shaped like a provider or LiteLLM key. */
export const KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}/;

export const config: GrantsConfig = {
  defaultModels: { anthropic: ['claude-sonnet-5-5', 'claude-haiku-5-5'], openai: ['gpt-test'] },
  limits: { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 },
  cliCommand: 'tokenshare',
};

/** Fails if any minted plaintext, or anything key-shaped, appears in `haystack`. */
export function expectNoKeys(haystack: unknown, keys: FakeKeyService) {
  const s = typeof haystack === 'string' ? haystack : JSON.stringify(haystack);
  expect(keys.minted.length, 'test should have minted at least one key').toBeGreaterThan(0);
  for (const m of keys.minted) expect(s).not.toContain(m.plaintext);
  expect(s).not.toMatch(KEY_PATTERN);
}

export const LOGIN_CODE = /tokenshare login --code (tsr_[0-9a-f]{64})/;
