import { JOIN_CODE_TTL_MS, MemoryStore, encryptSecret, newJoinCode, sha256Hex, type Person } from '@tokenshare/db';
import { createProxy, type ProxyOptions } from '../src/index.ts';

export const TEST_SECRET = '0123456789abcdef'.repeat(4);

export type Harness = {
  url: string;
  store: MemoryStore;
  clock: { now: Date };
  joined: Array<{ slackId: string; firstTime: boolean }>;
  logs: string[];
  close(): Promise<void>;
};

export async function startProxy(upstreamUrl: string, overrides: Partial<ProxyOptions> & { store?: MemoryStore } = {}): Promise<Harness> {
  const store = overrides.store ?? new MemoryStore();
  const clock = { now: new Date('2026-12-05T12:00:00Z') };
  const joined: Harness['joined'] = [];
  const logs: string[] = [];
  const proxy = createProxy({
    upstreamUrl,
    publicUrl: 'http://toka-computer:8787',
    tokaSecret: TEST_SECRET,
    testMode: true,
    now: () => clock.now,
    log: (m) => logs.push(m),
    displayName: async (id) => (id === 'U_JACKY' ? 'Jacky <b>' : undefined),
    onJoined: async (slackId, firstTime) => {
      joined.push({ slackId, firstTime });
    },
    ...overrides,
    store,
  });
  const { url } = await proxy.listen(0);
  return { url, store, clock, joined, logs, close: () => proxy.close() };
}

export async function makeJoinCode(h: Harness, slackId: string) {
  const code = newJoinCode();
  await h.store.insertJoinCode({ codeHash: sha256Hex(code), slackId, expiresAt: new Date(h.clock.now.getTime() + JOIN_CODE_TTL_MS).toISOString() });
  return code;
}

/** Saves a person directly and returns their plain Toka key. */
export async function addPerson(h: Harness, slackId: string, opts: { anthropicKey?: string; monthlyLimit?: number } = {}) {
  const tokaKey = `toka_test_${slackId}`;
  const person: Person = {
    slackId,
    tokaKeyHash: sha256Hex(tokaKey),
    anthropicKeyEnc: opts.anthropicKey ? encryptSecret(opts.anthropicKey, TEST_SECRET) : undefined,
    monthlyLimit: opts.monthlyLimit ?? 100_000,
    joinedAt: h.clock.now.toISOString(),
    updatedAt: h.clock.now.toISOString(),
  };
  await h.store.upsertPerson(person);
  return tokaKey;
}

export function postForm(url: string, fields: Record<string, string>) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString(),
  });
}

export function ask(text: string, extra: Record<string, unknown> = {}) {
  return { model: 'claude-test-1', max_tokens: 100, messages: [{ role: 'user', content: text }], ...extra };
}

export function postMessages(url: string, tokaKey: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${url}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', authorization: `Bearer ${tokaKey}`, ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const extractTokaKey = (html: string) => /toka_[0-9a-f]{64}/.exec(html)?.[0];
