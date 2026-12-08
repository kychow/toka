import { LogLevel, type Receiver } from '@slack/bolt';
import { MemoryStore } from '@tokenshare/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { FakeSlackApi } from '../../slack-app/test/fake-slack-api.ts';
import { expectNoKeys, joinPeople, spend } from '../../slack-app/test/helpers.ts';
import { loadSettings, type Settings } from '../src/settings.ts';
import { createToka, type Toka } from '../src/toka.ts';

class TestReceiver implements Receiver {
  init() {}
  async start() {}
  async stop() {}
}

const ADMIN_TOKEN = 'admin-token-for-tests-only';
const NOW = new Date('2026-12-05T12:00:00Z');

const api = new FakeSlackApi();
beforeAll(() => api.start());
afterAll(() => api.stop());

let running: Toka[] = [];
afterEach(async () => {
  await Promise.all(running.map((t) => t.stop()));
  running = [];
  api.clear();
});

type Harness = { url: string; store: MemoryStore; secrets: string[]; bodies: string[]; logs: string[] };

async function start(env: Record<string, string> = {}): Promise<Harness> {
  const settings: Settings = {
    ...loadSettings({
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_APP_TOKEN: 'xapp-test',
      TOKA_SECRET: 'f'.repeat(64),
      TOKA_ADMIN_TOKEN: ADMIN_TOKEN,
      PUBLIC_URL: 'http://toka-computer:8787',
      ...env,
    }),
    port: 0,
  };
  const store = new MemoryStore();
  const logs: string[] = [];
  let n = 0;
  const toka = createToka({
    settings,
    store,
    bolt: {
      receiver: new TestReceiver(),
      tokenVerificationEnabled: false,
      botId: 'B0TOKA',
      botUserId: 'UBOTAPP',
      clientOptions: { slackApiUrl: `${api.base}/api/` },
      logLevel: LogLevel.ERROR,
    },
    now: () => NOW,
    newId: () => `g${++n}`,
    log: (m) => logs.push(m),
  });
  running.push(toka);
  const { url } = await toka.start();
  const secrets = [
    ...(await joinPeople(store, ['USEAN'], { monthlyLimit: 100_000 })),
    ...(await joinPeople(store, ['UJACKY'], { monthlyLimit: 10_000 })),
  ];
  return { url, store, secrets, bodies: [], logs };
}

async function call(h: Harness, method: string, path: string, body?: unknown, token: string | null = ADMIN_TOKEN) {
  const res = await fetch(`${h.url}${path}`, {
    method,
    headers: { ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  h.bodies.push(text);
  return { status: res.status, json: JSON.parse(text) as any };
}

const dmsTo = (user: string) => api.calls('chat.postMessage').filter((c) => c.body.channel === user);

describe('admin API availability', () => {
  it('is off when TOKA_ADMIN_TOKEN is unset', async () => {
    const h = await start({ TOKA_ADMIN_TOKEN: '' });
    const r = await call(h, 'GET', '/admin/status/USEAN');
    expect(r.status).toBe(404);
    expect(r.json.error.type).toBe('not_found_error');
  });

  it('is off in real mode even with a token', async () => {
    const h = await start({ UPSTREAM_URL: 'https://api.anthropic.com' });
    const r = await call(h, 'POST', '/admin/join-codes', { slackId: 'USEAN' });
    expect(r.status).toBe(404);
    expect(r.json.error.type).toBe('not_found_error');
    expect(await h.store.peekJoinCode('x', NOW)).toBeNull();
  });

  it('refuses a missing or wrong token', async () => {
    const h = await start();
    expect((await call(h, 'GET', '/admin/status/USEAN', undefined, null)).status).toBe(401);
    expect((await call(h, 'GET', '/admin/status/USEAN', undefined, 'wrong-token')).status).toBe(401);
    expect((await call(h, 'POST', '/admin/join-codes', { slackId: 'USEAN' }, `${ADMIN_TOKEN}x`)).status).toBe(401);
    expect(h.bodies.join()).not.toContain(ADMIN_TOKEN);
  });

  it('leaves the data plane alone', async () => {
    const h = await start();
    const r = await fetch(`${h.url}/v1/models`, { headers: { authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(r.status).toBe(404);
  });
});

describe('admin API', () => {
  it('makes a one-time setup link that opens the setup page', async () => {
    const h = await start();
    const r = await call(h, 'POST', '/admin/join-codes', { slackId: 'UNEW' });
    expect(r.status).toBe(201);
    expect(r.json.url).toMatch(/^http:\/\/toka-computer:8787\/join\/[A-Za-z0-9_-]{40,}$/);
    const page = await fetch(r.json.url.replace('http://toka-computer:8787', h.url));
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Join Toka');
    expect((await call(h, 'POST', '/admin/join-codes', {})).status).toBe(400);
  });

  it('refuses a setup link for someone who has joined unless rejoin is true', async () => {
    const h = await start();
    const r = await call(h, 'POST', '/admin/join-codes', { slackId: 'USEAN' });
    expect(r.status).toBe(409);
    expect(r.json.error).toMatch(/already joined.*"rejoin":true/);
    expect((await call(h, 'POST', '/admin/join-codes', { slackId: 'USEAN', rejoin: 'yes' })).status).toBe(409);
    const again = await call(h, 'POST', '/admin/join-codes', { slackId: 'USEAN', rejoin: true });
    expect(again.status).toBe(201);
    expect(again.json.url).toContain('/join/');
  });

  it('rejects anything that is not a Slack member ID', async () => {
    const h = await start();
    for (const bad of ['sean', 'u123abc', 'U1', 'B012ABCDEF', 'U012ABCDEF<script>', 42]) {
      expect((await call(h, 'POST', '/admin/join-codes', { slackId: bad })).status, String(bad)).toBe(400);
      expect((await call(h, 'POST', '/admin/loans', { lender: bad, borrower: 'UJACKY', tokens: '1k' })).json.error).toMatch(/lender must be a Slack member ID/);
      expect((await call(h, 'POST', '/admin/loans', { lender: 'USEAN', borrower: bad, tokens: '1k' })).json.error).toMatch(/borrower must be a Slack member ID/);
    }
    expect((await call(h, 'GET', '/admin/status/sean')).status).toBe(400);
    expect((await call(h, 'GET', '/admin/usage?slackId=sean')).status).toBe(400);
    expect((await call(h, 'GET', '/admin/status/WABC123')).status).toBe(200);
    expect(await h.store.getGrant('g1')).toBeNull();
  });

  it('logs each admin action with only the action and IDs', async () => {
    const h = await start();
    await call(h, 'POST', '/admin/join-codes', { slackId: 'UNEW' });
    await call(h, 'POST', '/admin/loans', { lender: 'USEAN', borrower: 'UJACKY', tokens: '5k' });
    await call(h, 'POST', '/admin/loans/g1/approve');
    await call(h, 'POST', '/admin/loans/g1/end');
    await call(h, 'GET', '/admin/status/UJACKY');
    await call(h, 'GET', '/admin/usage?slackId=UJACKY');
    expect(h.logs.filter((l) => l.startsWith('admin:'))).toEqual([
      'admin: join link for UNEW',
      'admin: borrow 5000 tokens for UJACKY from USEAN',
      'admin: approve g1 as USEAN',
      'admin: end g1 as USEAN',
      'admin: status for UJACKY',
      'admin: usage for UJACKY',
    ]);
    const all = h.logs.join('\n');
    expect(all).not.toContain(ADMIN_TOKEN);
    expect(all).not.toContain('/join/');
    expectNoKeys(all, h.secrets);
  });

  it('lends, approves, reports status and usage, and ends a loan with the Slack DMs', async () => {
    const h = await start();
    const asked = await call(h, 'POST', '/admin/loans', { lender: 'USEAN', borrower: 'UJACKY', tokens: '50k' });
    expect(asked.status).toBe(201);
    expect(asked.json.loan).toMatchObject({ id: 'g1', lender: 'USEAN', borrower: 'UJACKY', tokens: 50_000, durationSec: 3 * 86400, status: 'pending' });
    expect(dmsTo('USEAN')).toHaveLength(1);

    const approved = await call(h, 'POST', '/admin/loans/g1/approve');
    expect(approved.status).toBe(200);
    expect(approved.json.loan).toMatchObject({ status: 'active', expiresAt: '2026-12-08T12:00:00.000Z' });
    expect(dmsTo('UJACKY')).toHaveLength(1);
    expect(api.calls('chat.update')).toHaveLength(1);
    expect((await call(h, 'POST', '/admin/loans/g1/approve')).status).toBe(409);

    await spend(h.store, 'USEAN', 20_000, { requester: 'UJACKY', grantId: 'g1', at: NOW });
    await spend(h.store, 'UJACKY', 4_000, { at: NOW });

    const sean = await call(h, 'GET', '/admin/status/USEAN');
    expect(sean.status).toBe(200);
    expect(sean.json).toMatchObject({ slackId: 'USEAN', joined: true, limit: 100_000, left: 50_000, resetsAt: '2027-01-01T00:00:00.000Z', borrowed: [] });
    expect(sean.json.lent).toEqual([{ id: 'g1', borrower: 'UJACKY', tokens: 50_000, tokensLeft: 30_000, expiresAt: '2026-12-08T12:00:00.000Z', status: 'active' }]);

    const jacky = await call(h, 'GET', '/admin/status/UJACKY');
    expect(jacky.json).toMatchObject({ limit: 10_000, used: 4_000, left: 6_000, lent: [] });
    expect(jacky.json.borrowed).toEqual([{ id: 'g1', lender: 'USEAN', tokens: 50_000, tokensLeft: 30_000, expiresAt: '2026-12-08T12:00:00.000Z', status: 'active' }]);

    const usage = await call(h, 'GET', '/admin/usage?slackId=UJACKY&limit=1');
    expect(usage.status).toBe(200);
    expect(usage.json.usage).toHaveLength(1);
    expect(usage.json.usage[0]).toMatchObject({ requester: 'UJACKY', counted: expect.any(Number), model: 'claude-test' });
    expect((await call(h, 'GET', '/admin/usage?slackId=UJACKY')).json.usage).toHaveLength(2);
    expect((await call(h, 'GET', '/admin/usage')).status).toBe(400);

    const ended = await call(h, 'POST', '/admin/loans/g1/end');
    expect(ended.json.loan.status).toBe('revoked');
    expect(dmsTo('UJACKY')).toHaveLength(2);
    expect((await call(h, 'GET', '/admin/status/USEAN')).json.lent).toEqual([]);

    expectNoKeys([h.bodies, api.requests], h.secrets);
    for (const person of h.store.dump().people) {
      expect(h.bodies.join()).not.toContain(person.tokaKeyHash);
      expect(h.bodies.join()).not.toContain(person.anthropicKeyEnc!);
    }
    expect(h.bodies.join()).not.toMatch(/KeyHash|KeyEnc|anthropicKey|tokaKey/);
  });

  it('refuses to approve more than the lender has left, like the Approve button', async () => {
    const h = await start();
    await spend(h.store, 'USEAN', 70_000, { at: NOW });
    await call(h, 'POST', '/admin/loans', { lender: 'USEAN', borrower: 'UJACKY', tokens: 50_000 });
    const r = await call(h, 'POST', '/admin/loans/g1/approve');
    expect(r.status).toBe(409);
    expect(r.json.error).toBe('You only have 30k left this month. Use Edit to lend less.');
    expect((await h.store.getGrant('g1'))?.status).toBe('pending');
    expect(dmsTo('UJACKY')).toHaveLength(0);
  });

  it('denies a loan and tells the borrower', async () => {
    const h = await start();
    await call(h, 'POST', '/admin/loans', { lender: 'USEAN', borrower: 'UJACKY', tokens: '50k', duration: '1w' });
    const r = await call(h, 'POST', '/admin/loans/g1/deny');
    expect(r.json.loan).toMatchObject({ status: 'denied', durationSec: 7 * 86400 });
    expect(dmsTo('UJACKY')).toHaveLength(1);
    expect((await call(h, 'POST', '/admin/loans/nope/deny')).status).toBe(404);
  });

  it('validates loans like /toka borrow', async () => {
    const h = await start();
    const borrow = (body: unknown) => call(h, 'POST', '/admin/loans', body);
    expect((await borrow({ lender: 'USEAN', borrower: 'UJACKY', tokens: 'lots' })).json.error).toMatch(/isn't an amount/);
    expect((await borrow({ lender: 'USEAN', borrower: 'UJACKY', tokens: '50k', duration: 'soon' })).json.error).toMatch(/isn't a duration/);
    expect((await borrow({ lender: 'USEAN', borrower: 'UJACKY', tokens: '60m' })).json.error).toBe('Loans can be at most 50M tokens and 30 days.');
    expect((await borrow({ lender: 'UJACKY', borrower: 'UJACKY', tokens: '1k' })).json.error).toBe("You can't borrow from yourself.");
    expect((await borrow({ lender: 'USEAN', borrower: 'UNOBODY', tokens: '1k' })).json.error).toBe('Run `/toka join` first.');
    expect((await borrow({ lender: 'UNOBODY', borrower: 'UJACKY', tokens: '1k' })).json.error).toMatch(/can't lend yet/);
    expect((await borrow({ lender: 'USEAN' })).status).toBe(400);
    const notJson = await fetch(`${h.url}/admin/loans`, { method: 'POST', headers: { authorization: `Bearer ${ADMIN_TOKEN}` }, body: '{' });
    expect(notJson.status).toBe(400);
    expect(await h.store.getGrant('g1')).toBeNull();
  });
});
