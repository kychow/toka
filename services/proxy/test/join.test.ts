import { MemoryStore, decryptSecret, sha256Hex } from '@tokenshare/db';
import { startMockLlm, type MockLlm } from '@tokenshare/mock-llm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseLimit } from '../src/index.ts';
import { TEST_SECRET, ask, extractTokaKey, makeJoinCode, postForm, postMessages, startProxy, type Harness } from './helpers.ts';

let mock: MockLlm;
let h: Harness;

beforeAll(async () => {
  mock = await startMockLlm();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  await fetch(`${mock.url}/admin/reset`, { method: 'POST' });
  h = await startProxy(mock.url);
});
afterEach(async () => {
  await h.close();
});

const EXPIRED = 'This link has expired. Run <code>/toka join</code> in Slack for a new one.';

async function joinFirstTime(slackId: string, fields: Record<string, string>) {
  const code = await makeJoinCode(h, slackId);
  const res = await postForm(`${h.url}/join/${code}`, fields);
  const html = await res.text();
  return { code, res, html, tokaKey: extractTokaKey(html) };
}

describe('GET /join/<code>', () => {
  it('shows page 1 with the name escaped, the default limit, the banner and safe headers', async () => {
    const code = await makeJoinCode(h, 'U_JACKY');
    const res = await fetch(`${h.url}/join/${code}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    expect(html).toContain('Join Toka, Jacky &lt;b&gt;');
    expect(html).toContain('value="2,000,000"');
    expect(html).toContain('Test mode: replies are fake and cost nothing.');
    expect(html).toContain('name="anthropic_key"');
    expect(html).not.toContain('Give me a new Toka key');
  });

  it('shows the expired page for unknown codes', async () => {
    const res = await fetch(`${h.url}/join/nope`);
    expect(res.status).toBe(410);
    expect(await res.text()).toContain(EXPIRED);
  });

  it('shows the expired page once the code is 15 minutes old', async () => {
    const code = await makeJoinCode(h, 'U_JACKY');
    h.clock.now = new Date(h.clock.now.getTime() + 15 * 60_000);
    expect(await (await fetch(`${h.url}/join/${code}`)).text()).toContain(EXPIRED);
    const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'mock-jacky', monthly_limit: '10000' });
    expect(await res.text()).toContain(EXPIRED);
    expect(await h.store.getPerson('U_JACKY')).toBeNull();
  });

  it('omits the banner outside test mode', async () => {
    const real = await startProxy(mock.url, { testMode: false });
    try {
      const code = await makeJoinCode(real, 'U_JACKY');
      expect(await (await fetch(`${real.url}/join/${code}`)).text()).not.toContain('Test mode');
    } finally {
      await real.close();
    }
  });
});

describe('POST /join/<code>', () => {
  it('joins, shows the Toka key once with the Claude Code snippet, and burns the code', async () => {
    const { code, res, html, tokaKey } = await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10,000' });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(tokaKey).toBeDefined();
    expect(html).toContain("You're in");
    expect(html).toContain('&quot;ANTHROPIC_BASE_URL&quot;: &quot;http://toka-computer:8787&quot;');
    expect(html).toContain(`&quot;ANTHROPIC_AUTH_TOKEN&quot;: &quot;${tokaKey}&quot;`);
    expect(html).toContain('claude -p "say hi"');
    expect(html).toContain('id="copy"');
    expect(html).toContain('Test mode');

    const person = await h.store.getPerson('U_JACKY');
    expect(person?.tokaKeyHash).toBe(sha256Hex(tokaKey!));
    expect(person?.monthlyLimit).toBe(10_000);
    expect(person?.anthropicKeyEnc).not.toContain('mock-jacky');
    expect(decryptSecret(person!.anthropicKeyEnc!, TEST_SECRET)).toBe('mock-jacky');
    expect(h.joined).toEqual([{ slackId: 'U_JACKY', firstTime: true }]);

    expect(await (await fetch(`${h.url}/join/${code}`)).text()).toContain(EXPIRED);
    const again = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'mock-other', monthly_limit: '5' });
    expect(await again.text()).toContain(EXPIRED);
    expect((await h.store.getPerson('U_JACKY'))?.monthlyLimit).toBe(10_000);

    const reply = await postMessages(h.url, tokaKey!, ask('hi'));
    expect(reply.status).toBe(200);
    expect(JSON.stringify(await reply.json())).toContain('Paid by mock-jacky');
  });

  it('lets someone join without a key', async () => {
    const { tokaKey } = await joinFirstTime('U_BORROWER', { anthropic_key: '', monthly_limit: '2,000,000' });
    expect(tokaKey).toBeDefined();
    expect((await h.store.getPerson('U_BORROWER'))?.anthropicKeyEnc).toBeUndefined();
  });

  it('refuses a real-looking key in test mode, keeps what was typed, and keeps the code usable', async () => {
    const code = await makeJoinCode(h, 'U_JACKY');
    const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'sk-ant-api03-abc', monthly_limit: '12,345' });
    const html = await res.text();
    expect(res.status).toBe(400);
    expect(html).toContain('Real Anthropic keys (sk-ant-...) are refused in test mode.');
    expect(html).toContain('value="12,345"');
    expect(html).toContain('value="sk-ant-api03-abc"');
    expect(await h.store.getPerson('U_JACKY')).toBeNull();
    expect(h.joined).toEqual([]);

    const other = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'abc', monthly_limit: '1' });
    expect(await other.text()).toContain('starts with mock-');

    const ok = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'mock-jacky', monthly_limit: '12,345' });
    expect(extractTokaKey(await ok.text())).toBeDefined();
  });

  it('rejects bad limits', async () => {
    const code = await makeJoinCode(h, 'U_JACKY');
    for (const limit of ['', '0', '-5', '1.5', 'lots']) {
      const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: 'mock-jacky', monthly_limit: limit });
      expect(res.status).toBe(400);
      expect(await res.text()).toContain('must be a whole number above 0');
    }
    expect(parseLimit('2,000,000')).toBe(2_000_000);
    expect(parseLimit(' 50 000 ')).toBe(50_000);
  });

  it('changes settings: prefills the limit, never the key, and a blank key keeps the old one', async () => {
    const { tokaKey } = await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10000' });
    const code = await makeJoinCode(h, 'U_JACKY');
    const page = await (await fetch(`${h.url}/join/${code}`)).text();
    expect(page).toContain('value="10,000"');
    expect(page).toContain('You have a key saved. Leave this blank to keep it.');
    expect(page).toContain('name="remove_key"');
    expect(page).toContain('Give me a new Toka key');
    expect(page).not.toContain('value="mock-jacky"');
    expect(page).toContain('value=""');

    const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: '', monthly_limit: '20,000' });
    const html = await res.text();
    expect(html).toContain('Settings saved');
    expect(extractTokaKey(html)).toBeUndefined();
    const person = await h.store.getPerson('U_JACKY');
    expect(person?.monthlyLimit).toBe(20_000);
    expect(decryptSecret(person!.anthropicKeyEnc!, TEST_SECRET)).toBe('mock-jacky');
    expect(person?.tokaKeyHash).toBe(sha256Hex(tokaKey!));
    expect(h.joined).toEqual([
      { slackId: 'U_JACKY', firstTime: true },
      { slackId: 'U_JACKY', firstTime: false },
    ]);
  });

  it('replaces and removes the Anthropic key', async () => {
    await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10000' });
    const replace = await makeJoinCode(h, 'U_JACKY');
    await postForm(`${h.url}/join/${replace}`, { anthropic_key: 'mock-jacky-2', monthly_limit: '10000' });
    expect(decryptSecret((await h.store.getPerson('U_JACKY'))!.anthropicKeyEnc!, TEST_SECRET)).toBe('mock-jacky-2');

    const remove = await makeJoinCode(h, 'U_JACKY');
    const html = await (await postForm(`${h.url}/join/${remove}`, { anthropic_key: '', monthly_limit: '10000', remove_key: '1' })).text();
    expect(html).toContain('Settings saved');
    expect((await h.store.getPerson('U_JACKY'))?.anthropicKeyEnc).toBeUndefined();
  });

  it('gives a new Toka key on request, and the old one stops working', async () => {
    const { tokaKey: oldKey } = await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10000' });
    const code = await makeJoinCode(h, 'U_JACKY');
    const html = await (await postForm(`${h.url}/join/${code}`, { anthropic_key: '', monthly_limit: '10000', new_toka_key: '1' })).text();
    const newKey = extractTokaKey(html);
    expect(newKey).toBeDefined();
    expect(newKey).not.toBe(oldKey);

    expect((await postMessages(h.url, oldKey!, ask('hi'))).status).toBe(401);
    expect((await postMessages(h.url, newKey!, ask('hi'))).status).toBe(200);
    expect(h.joined.at(-1)).toEqual({ slackId: 'U_JACKY', firstTime: false });
  });

  it('shows the expired page if the code was used between check and save', async () => {
    class RacingStore extends MemoryStore {
      override async peekJoinCode(codeHash: string, now: Date) {
        const found = await super.peekJoinCode(codeHash, now);
        if (found) await super.useJoinCode(codeHash, now);
        return found;
      }
    }
    const racing = await startProxy(mock.url, { store: new RacingStore() });
    try {
      const code = await makeJoinCode(racing, 'U_JACKY');
      const res = await postForm(`${racing.url}/join/${code}`, { anthropic_key: 'mock-jacky', monthly_limit: '1' });
      expect(res.status).toBe(410);
      expect(await res.text()).toContain(EXPIRED);
      expect(await racing.store.getPerson('U_JACKY')).toBeNull();
      expect(racing.joined).toEqual([]);
    } finally {
      await racing.close();
    }
  });

  it('shows an HTML error page if saving fails after the code is burned', async () => {
    class BrokenStore extends MemoryStore {
      override async upsertPerson(): Promise<void> {
        throw new Error('disk full');
      }
    }
    const broken = await startProxy(mock.url, { store: new BrokenStore() });
    try {
      const code = await makeJoinCode(broken, 'U_JACKY');
      const res = await postForm(`${broken.url}/join/${code}`, { anthropic_key: 'mock-jacky', monthly_limit: '1' });
      expect(res.status).toBe(500);
      expect(res.headers.get('content-type')).toContain('text/html');
      expect(await res.text()).toContain('Something went wrong. Run <code>/toka join</code> in Slack for a new link.');
      expect(broken.joined).toEqual([]);
    } finally {
      await broken.close();
    }
  });

  it('does not need a limit when the person ends up with no Anthropic key', async () => {
    const { tokaKey } = await joinFirstTime('U_BORROWER', { anthropic_key: '', monthly_limit: '' });
    expect(tokaKey).toBeDefined();
    expect((await h.store.getPerson('U_BORROWER'))?.monthlyLimit).toBe(2_000_000);

    await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10,000' });
    const code = await makeJoinCode(h, 'U_JACKY');
    const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: '', monthly_limit: 'oops', remove_key: '1' });
    expect(await res.text()).toContain('Settings saved');
    const person = await h.store.getPerson('U_JACKY');
    expect(person?.anthropicKeyEnc).toBeUndefined();
    expect(person?.monthlyLimit).toBe(10_000);
  });

  it('still needs a valid limit when a saved key stays', async () => {
    await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10,000' });
    const code = await makeJoinCode(h, 'U_JACKY');
    const res = await postForm(`${h.url}/join/${code}`, { anthropic_key: '', monthly_limit: '' });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('must be a whole number above 0');
  });

  it('never logs keys', async () => {
    const { tokaKey } = await joinFirstTime('U_JACKY', { anthropic_key: 'mock-jacky', monthly_limit: '10000' });
    await postMessages(h.url, tokaKey!, ask('secret prompt'));
    const logs = h.logs.join('\n');
    expect(logs).not.toContain('mock-jacky');
    expect(logs).not.toContain(tokaKey!);
    expect(logs).not.toContain('secret prompt');
  });
});

describe('POST /join/<code> outside test mode', () => {
  it('checks the key with GET /v1/models and rejects a 401', async () => {
    const real = await startProxy(mock.url, { testMode: false });
    try {
      const code = await makeJoinCode(real, 'U_JACKY');
      const bad = await postForm(`${real.url}/join/${code}`, { anthropic_key: 'not-a-working-key', monthly_limit: '10000' });
      expect(bad.status).toBe(400);
      expect(await bad.text()).toContain('That key didn&#39;t work with Anthropic.');
      expect(await real.store.getPerson('U_JACKY')).toBeNull();

      const good = await postForm(`${real.url}/join/${code}`, { anthropic_key: 'mock-works', monthly_limit: '10000' });
      expect(extractTokaKey(await good.text())).toBeDefined();

      const log = (await (await fetch(`${mock.url}/admin/requests`)).json()) as { requests: Array<{ path: string; apiKey: string }> };
      expect(log.requests.filter((r) => r.path === '/v1/models').map((r) => r.apiKey)).toEqual(['not-a-working-key', 'mock-works']);
    } finally {
      await real.close();
    }
  });

  it('says so when the key check cannot reach Anthropic', async () => {
    const real = await startProxy('http://127.0.0.1:1', { testMode: false });
    try {
      const code = await makeJoinCode(real, 'U_JACKY');
      const res = await postForm(`${real.url}/join/${code}`, { anthropic_key: 'whatever', monthly_limit: '10000' });
      expect(await res.text()).toContain('Couldn&#39;t reach Anthropic');
    } finally {
      await real.close();
    }
  });
});
