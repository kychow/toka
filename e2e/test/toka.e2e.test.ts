/**
 * The 12-step automated scenario from docs/technical.md ("Testing"), run in order
 * against the fake Anthropic server, the real proxy, the real Bolt app on the
 * fake Slack API, and one PGlite store.
 */
import { loanLeft, ownLeft, sha256Hex, type GrantRecord } from '@tokenshare/db';
import { format } from 'node:util';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PUBLIC_URL, buttonClick, buttonValue, dumpTables, replyText, slashCommand, startStack, waitFor, type Stack } from './stack.ts';

const SEAN = 'USEAN';
const JACKY = 'UJACKY';
const SEAN_KEY = 'mock-sean';
const JACKY_KEY = 'mock-jacky';
const REAL_LOOKING_KEY = 'sk-ant-api03-FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE-notreal';
const START = new Date('2026-12-05T12:00:00Z');
const OUT_OF_TOKENS =
  "Toka: you're out of tokens. Your limit resets on Jan 1. To keep going, ask a teammate with `/toka borrow` in Slack.";

type Reply = { status: number; headers: Headers; body: string };

let s: Stack;
const tokaKeys: Record<string, string> = {};
const replies: Reply[] = [];
const setupPages: string[] = [];
const consoleLines: string[] = [];

beforeAll(async () => {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void consoleLines.push(format(...args)));
  }
  s = await startStack(START);
  s.api.profiles = { [SEAN]: { real_name: 'Sean Park' }, [JACKY]: { profile: { first_name: 'Jacky' } } };
});

afterAll(async () => {
  await s?.close();
  vi.restoreAllMocks();
});

const now = () => s.clock.now;
const toka = (user: string, text: string) => s.send(slashCommand(s.api.base, user, text));
const lastResponse = () => s.api.responses().at(-1)?.body ?? {};
const dmsTo = (user: string) => s.api.calls('chat.postMessage').filter((c) => c.body.channel === user);
const lastDm = (user: string) => dmsTo(user).at(-1)?.body ?? {};

async function usageRows() {
  return Number((await s.db.query<{ n: number }>('SELECT count(*)::int AS n FROM ts.usage')).rows[0]?.n);
}

async function setupLinkFor(user: string): Promise<string> {
  await toka(user, 'join');
  const text = String(lastResponse().text);
  const m = /It works once, for the next 15 minutes: (\S+)/.exec(text);
  expect(m, text).not.toBeNull();
  return m![1]!.replace(PUBLIC_URL, s.proxyUrl);
}

async function getPage(url: string) {
  const res = await fetch(url);
  const body = await res.text();
  setupPages.push(body);
  return { status: res.status, body };
}

async function postPage(url: string, fields: Record<string, string>) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  const body = await res.text();
  setupPages.push(body);
  return { status: res.status, body };
}

async function joinThroughSlack(user: string, name: string, anthropicKey: string, monthlyLimit: string) {
  const link = await setupLinkFor(user);
  const page1 = await getPage(link);
  expect(page1.status).toBe(200);
  expect(page1.body).toContain(`Join Toka, ${name}`);
  expect(page1.body).toContain('Test mode: replies are fake and cost nothing.');
  const page2 = await postPage(link, { anthropic_key: anthropicKey, monthly_limit: monthlyLimit });
  expect(page2.status).toBe(200);
  expect(page2.body).toContain("You're in");
  const key = /toka_[0-9a-f]{64}/.exec(page2.body)?.[0];
  expect(key).toBeDefined();
  tokaKeys[user] = key!;
  expect(lastDm(user).text).toBe("You've joined Toka. You can borrow tokens with `/toka borrow`.");
}

async function ask(user: string, text: string, opts: { stream?: boolean } = {}): Promise<Reply> {
  const before = await usageRows();
  const res = await fetch(`${s.proxyUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': tokaKeys[user]! },
    body: JSON.stringify({ model: 'claude-haiku-5-5', max_tokens: 100, stream: Boolean(opts.stream), messages: [{ role: 'user', content: text }] }),
  });
  const reply = { status: res.status, headers: res.headers, body: await res.text() };
  replies.push(reply);
  if (reply.status === 200) await waitFor(async () => (await usageRows()) > before);
  return reply;
}

function expectOutOfTokens(r: Reply) {
  expect(r.status).toBe(402);
  expect(r.headers.get('x-should-retry')).toBe('false');
  expect(JSON.parse(r.body)).toEqual({ type: 'error', error: { type: 'billing_error', message: OUT_OF_TOKENS } });
}

async function statusText(user: string) {
  await toka(user, 'status');
  const body = lastResponse();
  return { text: String(body.text), blocks: JSON.stringify(body.blocks) };
}

async function grantsBetween(owner: string, requester: string): Promise<GrantRecord[]> {
  return (await s.store.listGrantsFor(requester)).filter((g) => g.ownerSlackId === owner);
}

async function borrowFromSean(text: string) {
  const before = dmsTo(SEAN).length;
  await toka(JACKY, `borrow <@${SEAN}|sean> ${text}`);
  const dms = dmsTo(SEAN);
  expect(dms.length).toBe(before + 1);
  const grantId = buttonValue(dms.at(-1)!.body.blocks, 'loan_approve');
  expect(grantId).toBeDefined();
  return grantId!;
}

const dmButton = (actionId: string, grantId: string) => buttonClick(s.api.base, SEAN, actionId, grantId, { channel: `D_${SEAN}`, ts: '1700000000.000101', ephemeral: false });

let grantId = '';

describe('Toka end to end', () => {
  it('Sean and Jacky join through /toka join and the setup page', async () => {
    await joinThroughSlack(SEAN, 'Sean Park', SEAN_KEY, '100,000');
    await joinThroughSlack(JACKY, 'Jacky', JACKY_KEY, '10000');
    expect((await s.store.getPerson(SEAN))?.monthlyLimit).toBe(100_000);
    expect((await s.store.getPerson(JACKY))?.monthlyLimit).toBe(10_000);
    expect(await ownLeft(s.store, JACKY, now())).toBe(10_000);
  });

  it('1. Jacky uses 4k on his own key and has 6k left', async () => {
    const r = await ask(JACKY, 'hello [mock input=3000 output=1000]');
    expect(r.status).toBe(200);
    expect(replyText(r.body)).toBe('Paid by mock-jacky');
    expect(await ownLeft(s.store, JACKY, now())).toBe(6_000);
    expect((await statusText(JACKY)).text).toMatch(/^6,000 tokens left this month\./);
  });

  it('2. Jacky uses 8k; it goes through and he has 0 left', async () => {
    const r = await ask(JACKY, 'more [mock input=6000 output=2000]', { stream: true });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    expect(replyText(r.body)).toBe('Paid by mock-jacky');
    expect(await ownLeft(s.store, JACKY, now())).toBe(0);
    expect((await statusText(JACKY)).text).toMatch(/^0 tokens left this month\./);
  });

  it('3. the next request gets the 402 "out of tokens" error', async () => {
    expectOutOfTokens(await ask(JACKY, 'again [mock input=10 output=10]'));
    expectOutOfTokens(await ask(JACKY, 'again [mock input=10 output=10]', { stream: true }));
  });

  it('4. Sean denies 50k; Jacky is told and requests still fail', async () => {
    const id = await borrowFromSean('50k');
    expect(lastResponse().text).toBe(`Asked <@${SEAN}> to lend you 50k tokens for 3 days. I'll message you when they decide.`);
    await s.send(dmButton('loan_deny', id));
    expect((await s.store.getGrant(id))?.status).toBe('denied');
    expect(lastDm(JACKY).text).toBe(`<@${SEAN}> declined your request for 50k tokens.`);
    expectOutOfTokens(await ask(JACKY, 'please [mock input=10 output=10]'));
  });

  it('5. asked again without a duration, Sean approves a 3-day loan and has 50k left', async () => {
    grantId = await borrowFromSean('50k');
    await s.send(dmButton('loan_approve', grantId));
    const g = await s.store.getGrant(grantId);
    expect(g).toMatchObject({ status: 'active', budgetTokens: 50_000 });
    expect(new Date(g!.expiresAt).getTime() - now().getTime()).toBe(3 * 86400_000);
    expect(lastDm(JACKY).text).toContain(`<@${SEAN}> lent you 50k tokens until`);
    expect(await ownLeft(s.store, SEAN, now())).toBe(50_000);
    expect((await statusText(SEAN)).text).toMatch(/^50,000 tokens left this month\./);
  });

  it("6. Jacky uses 20k on Sean's key; the loan has 30k left and Sean still has 50k", async () => {
    const r = await ask(JACKY, 'big job [mock input=15000 output=5000]', { stream: true });
    expect(r.status).toBe(200);
    expect(replyText(r.body)).toBe('Paid by mock-sean');
    const g = (await s.store.getGrant(grantId))!;
    expect(await loanLeft(s.store, g)).toBe(30_000);
    expect(await ownLeft(s.store, SEAN, now())).toBe(50_000);
    const sean = await statusText(SEAN);
    expect(sean.text).toMatch(/^50,000 tokens left this month\./);
    expect(sean.blocks).toContain(`<@${JACKY}>  50k, 30k left`);
    expect((await statusText(JACKY)).blocks).toContain(`<@${SEAN}>  50k, 30k left`);
  });

  it('7. [mock cache_read=40000] counts as 2k', async () => {
    const r = await ask(JACKY, 'cached [mock cache_read=40000]');
    expect(r.status).toBe(200);
    expect(replyText(r.body)).toBe('Paid by mock-sean');
    const last = (await s.db.query<{ counted: string; cache_read: string }>('SELECT counted, cache_read FROM ts.usage ORDER BY id DESC LIMIT 1')).rows[0];
    expect(Number(last?.cache_read)).toBe(40_000);
    expect(Number(last?.counted)).toBe(2_000);
    expect(await loanLeft(s.store, (await s.store.getGrant(grantId))!)).toBe(28_000);
  });

  it('8. [mock error=429] reaches Jacky and nothing is counted', async () => {
    const before = await usageRows();
    const r = await ask(JACKY, 'busy [mock error=429]');
    expect(r.status).toBe(429);
    expect(JSON.parse(r.body).error.type).toBe('rate_limit_error');
    const streamed = await ask(JACKY, 'busy [mock error=429]', { stream: true });
    expect(streamed.status).toBe(429);
    expect(await usageRows()).toBe(before);
    expect(await loanLeft(s.store, (await s.store.getGrant(grantId))!)).toBe(28_000);
  });

  it("9. Sean ends the loan; Jacky's next request fails and Sean has 78k left", async () => {
    const status = await statusText(SEAN);
    expect(buttonValue(JSON.parse(status.blocks), 'loan_end')).toBe(grantId);
    await s.send(buttonClick(s.api.base, SEAN, 'loan_end', grantId, { channel: 'C0GENERAL', ts: '1700000000.000200', ephemeral: true }));
    expect((await s.store.getGrant(grantId))?.status).toBe('revoked');
    expect(lastDm(JACKY).text).toBe(`<@${SEAN}> ended your loan of 50k tokens.`);
    expectOutOfTokens(await ask(JACKY, 'one more [mock input=10 output=10]', { stream: true }));
    expect(await ownLeft(s.store, SEAN, now())).toBe(78_000);
    expect((await statusText(SEAN)).text).toMatch(/^78,000 tokens left this month\./);
  });

  it("10. Sean can't approve 200k and is told why; the request stays pending", async () => {
    const id = await borrowFromSean('200k');
    await s.send(dmButton('loan_approve', id));
    expect(lastResponse()).toMatchObject({ response_type: 'ephemeral', text: 'You only have 78k left this month. Use Edit to lend less.' });
    expect((await s.store.getGrant(id))?.status).toBe('pending');
    expect(await grantsBetween(SEAN, JACKY)).toHaveLength(3);
    expectOutOfTokens(await ask(JACKY, 'still out [mock input=10 output=10]'));
  });

  it('11. a setup link works once and not after 15 minutes; a real-looking key is refused', async () => {
    const once = await setupLinkFor(JACKY);
    expect((await getPage(once)).status).toBe(200);
    const saved = await postPage(once, { anthropic_key: '', monthly_limit: '10,000' });
    expect(saved.status).toBe(200);
    expect(saved.body).toContain('Settings saved');
    expect(lastDm(JACKY).text).toBe('Your Toka settings were updated.');
    const reused = await getPage(once);
    expect(reused.status).toBe(410);
    expect(reused.body).toContain('This link has expired.');
    expect((await postPage(once, { anthropic_key: '', monthly_limit: '10,000' })).status).toBe(410);

    const refused = await setupLinkFor(JACKY);
    const before = await s.store.getPerson(JACKY);
    const r = await postPage(refused, { anthropic_key: REAL_LOOKING_KEY, monthly_limit: '10,000' });
    expect(r.status).toBe(400);
    expect(r.body).toContain('Real Anthropic keys (sk-ant-...) are refused in test mode.');
    expect(await s.store.getPerson(JACKY)).toEqual(before);

    const late = await setupLinkFor(JACKY);
    s.clock.now = new Date(START.getTime() + 15 * 60_000);
    expect((await getPage(late)).status).toBe(410);
    expect((await postPage(late, { anthropic_key: '', monthly_limit: '10,000' })).status).toBe(410);
    s.clock.now = new Date(START.getTime() + 15 * 60_000 - 1);
    expect((await getPage(late)).status).toBe(200);
    s.clock.now = START;
  });

  it('12. no Anthropic key or Toka key leaks into Slack, logs or stored rows', async () => {
    const anthropicKeys = [SEAN_KEY, JACKY_KEY, REAL_LOOKING_KEY];
    const allTokaKeys = Object.values(tokaKeys);
    expect(allTokaKeys).toHaveLength(2);
    const everyKey = [...anthropicKeys, ...allTokaKeys];

    const slackTraffic = JSON.stringify([s.api.requests.map((r) => r.raw), s.acks]);
    const logs = JSON.stringify([s.logs, consoleLines]);
    const tables = await dumpTables(s.db);
    const rows = JSON.stringify(tables);

    expect(s.api.requests.length).toBeGreaterThan(20);
    expect(s.logs.length).toBeGreaterThan(5);
    expect(Object.keys(tables)).toEqual(expect.arrayContaining(['people', 'join_codes', 'grants', 'usage', 'audit_log']));
    for (const key of everyKey) {
      expect(slackTraffic).not.toContain(key);
      expect(logs).not.toContain(key);
      expect(rows).not.toContain(key);
    }
    for (const haystack of [slackTraffic, logs, rows]) expect(haystack).not.toMatch(/sk-ant-|toka_[0-9a-f]{16,}|mock-(sean|jacky)/);

    for (const key of allTokaKeys) for (const r of replies) expect(r.body).not.toContain(key);
    for (const key of anthropicKeys) for (const body of repliesNotEchoedByTheFakeServer()) expect(body).not.toContain(key);
    expect(setupPages.filter((p) => allTokaKeys.some((k) => p.includes(k)))).toHaveLength(2);

    for (const p of tables.people as Record<string, unknown>[]) {
      expect(p.toka_key_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(p.anthropic_key_enc).toMatch(/^v1\./);
    }
    expect((tables.people as Record<string, unknown>[]).map((p) => p.toka_key_hash).sort()).toEqual(allTokaKeys.map(sha256Hex).sort());
    for (const c of tables.join_codes as Record<string, unknown>[]) expect(c.code_hash).toMatch(/^[0-9a-f]{64}$/);
  });
});

/** Successful replies say "Paid by <key>" because the fake server echoes the payer's key by design; only the other replies are checked for Anthropic keys. */
function repliesNotEchoedByTheFakeServer() {
  return replies.filter((r) => r.status !== 200).map((r) => r.body);
}
