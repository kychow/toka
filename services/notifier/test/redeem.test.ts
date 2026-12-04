import { createReveal, MemoryStore, REVEAL_TTL_MS, type GrantRecord } from '@tokenshare/db';
import { afterEach, describe, expect, it } from 'vitest';
import { RedeemResponse, startNotifier } from '../src/server.ts';

const T0 = new Date('2026-12-04T21:00:00Z');
const FAKE_KEY = 'sk-fakekey0123456789abcdef';

function grant(over: Partial<GrantRecord> = {}): GrantRecord {
  return {
    id: 'g1',
    ownerSlackId: 'USEAN',
    requesterSlackId: 'UKARENA',
    provider: 'anthropic',
    models: ['claude-sonnet-5-5'],
    budgetTokens: 500_000,
    expiresAt: new Date(T0.getTime() + 3 * 86400_000).toISOString(),
    status: 'active',
    litellmKeyId: 'key_1',
    createdAt: T0.toISOString(),
    durationSec: 3 * 86400,
    ...over,
  };
}

let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function setup(opts: { grant?: Partial<GrantRecord>; now?: Date } = {}) {
  const store = new MemoryStore();
  await store.createGrant(grant(opts.grant));
  const { token, record } = createReveal('g1', FAKE_KEY, T0);
  await store.insertReveal(record);
  const logs: string[] = [];
  const { server, url } = await startNotifier({
    store,
    gatewayUrl: 'http://gateway.test:4000',
    port: 0,
    now: () => opts.now ?? T0,
    log: (l) => logs.push(l),
  });
  stop = () => server.close();
  const post = (body: unknown, init: RequestInit = {}) =>
    fetch(`${url}/cli/redeem`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...init });
  return { token, url, post, logs };
}

describe('POST /cli/redeem', () => {
  it('trades a valid code for the key, grant details and gateway URL', async () => {
    const { token, post } = await setup();
    const res = await post({ code: token });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = RedeemResponse.parse(await res.json());
    expect(body).toEqual({
      grantId: 'g1',
      provider: 'anthropic',
      models: ['claude-sonnet-5-5'],
      budgetTokens: 500_000,
      expiresAt: grant().expiresAt,
      baseUrl: 'http://gateway.test:4000',
      key: FAKE_KEY,
    });
  });

  it('works once: a second redeem of the same code is refused', async () => {
    const { token, post } = await setup();
    expect((await post({ code: token })).status).toBe(200);
    const again = await post({ code: token });
    expect(again.status).toBe(410);
    expect(await again.json()).toEqual({ error: 'code_invalid_used_or_expired' });
  });

  it('refuses a code older than 15 minutes', async () => {
    const { token, post } = await setup({ now: new Date(T0.getTime() + REVEAL_TTL_MS + 1) });
    expect((await post({ code: token })).status).toBe(410);
  });

  it('refuses unknown and malformed codes', async () => {
    const { post } = await setup();
    expect((await post({ code: 'tsr_' + 'a'.repeat(64) })).status).toBe(410);
    expect((await post({ code: 'nope' })).status).toBe(410);
    expect((await post({})).status).toBe(400);
    expect((await post(undefined, { body: '{not json' })).status).toBe(400);
  });

  it('refuses a code whose grant was revoked after approval', async () => {
    const { token, post } = await setup({ grant: { status: 'revoked' } });
    const res = await post({ code: token });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: 'grant_not_active' });
  });

  it('rejects other methods, paths and oversized bodies', async () => {
    const { url, post } = await setup();
    expect((await fetch(`${url}/cli/redeem`)).status).toBe(405);
    expect((await fetch(`${url}/elsewhere`, { method: 'POST' })).status).toBe(404);
    expect((await post({ code: 'x'.repeat(10_000) })).status).toBe(413);
  });

  it('never logs the key or the code', async () => {
    const { token, post, logs } = await setup();
    await post({ code: token });
    await post({ code: token });
    const all = logs.join('\n');
    expect(logs.length).toBeGreaterThan(0);
    expect(all).not.toContain(FAKE_KEY);
    expect(all).not.toContain(token);
    expect(all).not.toMatch(/sk-/);
  });
});
