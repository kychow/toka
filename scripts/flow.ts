/**
 * Runs every step of docs/curl.md against a running Toka and fake Anthropic
 * server, and checks each answer:
 *
 *   pnpm test:flow                 you lend to a made-up borrower; loans are approved by the script
 *   pnpm test:pair                 a teammate lends to you and presses Approve in Slack
 *
 * Needs `pnpm dev:all` (or `pnpm dev:mock` + `pnpm dev`) running in test mode
 * with TOKA_ADMIN_TOKEN set. Slack IDs come from --lender/--borrower or from
 * FLOW_LENDER/FLOW_BORROWER in .env. Safe to run again: each run gives both
 * people a fresh limit and ends earlier loans between them.
 *
 * Only made-up `mock-` Anthropic keys are used. Toka keys stay in memory and
 * are never printed.
 */
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const LENDER_KEY = 'mock-lender';
export const BORROWER_KEY = 'mock-borrower';
export const LENDER_LIMIT = 100_000;
export const BORROWER_LIMIT = 10_000;
export const LOAN = '50k';
/** Used as the borrower in solo mode. Its DMs fail quietly (Toka logs a warning). */
export const MADE_UP_BORROWER = 'UTOKAFLOW';

export type FlowOptions = {
  toka: string;
  mock: string;
  adminToken: string;
  lender: string;
  borrower: string;
  /** The lender presses Approve in Slack, instead of the script approving through the admin API. */
  approveInSlack: boolean;
  approveTimeoutMs?: number;
  pollMs?: number;
  print?: (line: string) => void;
};

export class FlowError extends Error {}

type Res = { status: number; text: string; headers: Headers };
type Status = {
  joined: boolean;
  limit: number;
  used: number;
  lentOut: number;
  left: number;
  lent: { id: string; borrower: string; tokens: number; tokensLeft: number }[];
  borrowed: { id: string; lender: string; tokens: number; tokensLeft: number }[];
};
type Loan = { id: string; tokens: number; status: string };

const MODEL = 'claude-haiku-5-5';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fmt = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${n / 1000}k` : String(n));

/** The reply text of a non-streaming JSON body or of an SSE stream's text deltas. */
export function replyText(body: string): string {
  if (body.trimStart().startsWith('{')) {
    const parsed = JSON.parse(body) as { content?: { text?: string }[] };
    return (parsed.content ?? []).map((c) => c.text ?? '').join('');
  }
  let text = '';
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = JSON.parse(line.slice(5)) as { type: string; delta?: { type: string; text?: string } };
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text ?? '';
  }
  return text;
}

export async function runFlow(o: FlowOptions): Promise<{ checks: number }> {
  const print = o.print ?? ((line: string) => console.log(line));
  const admin = { authorization: `Bearer ${o.adminToken}` };
  let checks = 0;
  const L = o.lender;
  const B = o.borrower;

  const step = (title: string) => print(`\n${title}`);
  const pass = (what: string) => {
    checks += 1;
    print(`  ✓ ${what}`);
  };
  const expect = (ok: boolean, what: string, got: string) => {
    if (!ok) throw new FlowError(`✗ ${what}\n    got: ${got.slice(0, 400)}`);
    pass(what);
  };

  async function call(url: string, init: { method?: string; headers?: Record<string, string>; json?: unknown; form?: Record<string, string>; raw?: string } = {}): Promise<Res> {
    const headers: Record<string, string> = { ...init.headers };
    let body: string | undefined = init.raw;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    }
    if (init.form) {
      headers['content-type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(init.form).toString();
    }
    const res = await fetch(url, { method: init.method ?? (body === undefined ? 'GET' : 'POST'), headers, ...(body === undefined ? {} : { body }) });
    return { status: res.status, text: await res.text(), headers: res.headers };
  }

  const json = <T>(r: Res) => JSON.parse(r.text) as T;
  const status = async (id: string) => {
    const r = await call(`${o.toka}/admin/status/${id}`, { headers: admin });
    if (r.status !== 200) throw new FlowError(`✗ GET /admin/status/${id}\n    got: ${r.status} ${r.text}`);
    return json<Status>(r);
  };
  const message = (key: string, content: string, extra: { stream?: boolean; bearer?: boolean } = {}) =>
    call(`${o.toka}/v1/messages`, {
      headers: { ...(extra.bearer ? { authorization: `Bearer ${key}` } : { 'x-api-key': key }), 'anthropic-version': '2023-06-01' },
      json: { model: MODEL, max_tokens: 100, ...(extra.stream ? { stream: true } : {}), messages: [{ role: 'user', content }] },
    });

  // ---------------------------------------------------------------- preflight
  step('0. Check the stack is running');
  if (L === B) throw new FlowError('✗ The lender and the borrower must be different people.');
  try {
    await call(`${o.mock}/admin/rate-limits`);
  } catch {
    throw new FlowError(`✗ The fake Anthropic server isn't answering at ${o.mock}. Start it with \`pnpm dev:mock\` (or \`pnpm dev:all\`).`);
  }
  pass(`fake Anthropic server answers at ${o.mock}`);
  let probe: Res;
  try {
    probe = await call(`${o.toka}/admin/status/${L}`, { headers: admin });
  } catch {
    throw new FlowError(`✗ Toka isn't answering at ${o.toka}. Start it with \`pnpm dev\` (or \`pnpm dev:all\`).`);
  }
  if (probe.status === 404) throw new FlowError('✗ The admin API is off. Set TOKA_ADMIN_TOKEN in .env, keep UPSTREAM_URL on the fake server, and restart Toka.');
  if (probe.status === 401) throw new FlowError("✗ TOKA_ADMIN_TOKEN doesn't match the running Toka. Restart Toka after changing .env.");
  expect(probe.status === 200, `Toka admin API answers at ${o.toka}`, `${probe.status} ${probe.text}`);
  await call(`${o.mock}/admin/reset`, { method: 'POST' });
  pass('cleared the fake server’s rate limits and request log');

  // End loans between these two from earlier runs, so the numbers below are exact.
  for (const [a, b] of [
    [L, B],
    [B, L],
  ] as const) {
    for (const loan of (await status(b)).borrowed.filter((g) => g.lender === a)) {
      await call(`${o.toka}/admin/loans/${loan.id}/end`, { method: 'POST', headers: admin });
      pass(`ended loan ${loan.id} left over from an earlier run`);
    }
  }

  // --------------------------------------------------------------------- join
  async function join(id: string, key: string, limitLeft: number, who: string, extraChecks: boolean) {
    const before = await status(id);
    // A limit that leaves exactly `limitLeft`, whatever was used earlier this month.
    const limit = before.used + before.lentOut + limitLeft;
    const r = await call(`${o.toka}/admin/join-codes`, { headers: admin, json: { slackId: id, rejoin: true } });
    expect(r.status === 201, `${who}: got a one-time setup link`, `${r.status} ${r.text}`);
    const code = new URL(json<{ url: string }>(r).url).pathname.split('/').pop()!;
    const page = await call(`${o.toka}/join/${code}`);
    expect(page.status === 200 && page.text.includes('<form'), `${who}: setup page opens`, `${page.status}`);
    if (extraChecks) {
      const real = await call(`${o.toka}/join/${code}`, { form: { anthropic_key: 'sk-ant-not-a-real-key', monthly_limit: String(limit) } });
      expect(real.status === 400 && real.text.includes('refused in test mode'), `${who}: a real-looking Anthropic key is refused`, `${real.status}`);
    }
    const done = await call(`${o.toka}/join/${code}`, { form: { anthropic_key: key, monthly_limit: String(limit), new_toka_key: '1' } });
    const tokaKey = /toka_[0-9a-f]{64}/.exec(done.text)?.[0];
    expect(done.status === 200 && Boolean(tokaKey), `${who}: joined with ${key} and got a Toka key (kept in memory, not printed)`, `${done.status}`);
    if (extraChecks) {
      const again = await call(`${o.toka}/join/${code}`);
      expect(again.status === 410, `${who}: the setup link only works once`, `${again.status}`);
    }
    const after = await status(id);
    expect(after.joined && after.left === limitLeft, `${who}: /toka status shows ${fmt(limitLeft)} left this month`, JSON.stringify(after));
    return tokaKey!;
  }

  step(`1. Join (setup page): lender ${L}, borrower ${B}`);
  await join(L, LENDER_KEY, LENDER_LIMIT, 'lender', false);
  const borrowerKey = await join(B, BORROWER_KEY, BORROWER_LIMIT, 'borrower', true);

  // -------------------------------------------------------------- data plane
  step('2. Borrower uses Claude Code: POST /v1/messages on their own key');
  let r = await message(borrowerKey, 'hi');
  expect(r.status === 200 && replyText(r.text) === `Paid by ${BORROWER_KEY}`, `non-streaming with x-api-key is paid by ${BORROWER_KEY}`, `${r.status} ${r.text}`);
  r = await message(borrowerKey, 'hi', { stream: true, bearer: true });
  expect(
    r.status === 200 && (r.headers.get('content-type') ?? '').includes('text/event-stream') && replyText(r.text) === `Paid by ${BORROWER_KEY}`,
    'streaming with Authorization: Bearer (what Claude Code sends) works',
    `${r.status} ${r.text}`,
  );
  let used = (await status(B)).used;
  r = await message(borrowerKey, '[mock input=4000 output=500 cache_read=40000]');
  let nowUsed = (await status(B)).used;
  expect(r.status === 200 && nowUsed - used === 6500, 'usage counts input + output + cache_read/20 (4000 + 500 + 2000 = 6500)', `counted ${nowUsed - used}`);
  used = nowUsed;
  r = await message(borrowerKey, '[mock error=429]');
  nowUsed = (await status(B)).used;
  expect(r.status === 429 && r.headers.get('retry-after') === '1' && nowUsed === used, 'an upstream 429 passes through unchanged and counts nothing', `${r.status} counted ${nowUsed - used}`);
  r = await message('toka_not_a_real_key', 'hi');
  expect(r.status === 401 && r.text.includes('authentication_error'), 'a wrong Toka key gets 401', `${r.status} ${r.text}`);
  const ct = await call(`${o.toka}/v1/messages/count_tokens`, { headers: { 'x-api-key': borrowerKey }, raw: '{}' });
  const models = await call(`${o.toka}/v1/models`, { headers: { 'x-api-key': borrowerKey } });
  expect(ct.status === 404 && models.status === 404 && ct.text.includes('not_found_error'), 'other paths get 404 in Anthropic’s format', `${ct.status} / ${models.status}`);
  const left = (await status(B)).left;
  r = await message(borrowerKey, `[mock input=${left}]`);
  expect(r.status === 200, `a request for the last ${fmt(left)} tokens still goes through`, `${r.status} ${r.text}`);
  r = await message(borrowerKey, 'hi');
  expect(
    r.status === 402 && r.headers.get('x-should-retry') === 'false' && r.text.includes("you're out of tokens"),
    'out of tokens: 402 with the "ask a teammate with /toka borrow" message',
    `${r.status} ${r.text}`,
  );

  // ------------------------------------------------------------ control plane
  step(`3. Borrow ${LOAN}: /toka borrow, then the lender approves`);
  r = await call(`${o.toka}/admin/loans`, { headers: admin, json: { lender: L, borrower: B, tokens: LOAN, duration: '1d' } });
  expect(r.status === 201, `asked the lender for ${LOAN}; Toka sent them the Approve / Edit / Deny DM`, `${r.status} ${r.text}`);
  const loan = json<{ loan: Loan }>(r).loan;

  let lent: number;
  if (o.approveInSlack) {
    print('');
    print(`  👉 Teammate (${L}): open Slack. Toka sent you a DM asking to lend ${LOAN} tokens.`);
    print('     Press Approve (or Edit to change the amount, then approve).');
    print('     Waiting… if they pressed Deny, press Ctrl-C and run this again.');
    const deadline = Date.now() + (o.approveTimeoutMs ?? 10 * 60_000);
    let found: Status['borrowed'][number] | undefined;
    while (!(found = (await status(B)).borrowed.find((g) => g.id === loan.id))) {
      if (Date.now() > deadline) throw new FlowError('✗ Nobody pressed Approve in time. Run this again when your teammate is ready.');
      await sleep(o.pollMs ?? 2000);
    }
    lent = found.tokens;
    pass(`the lender pressed Approve in Slack (${fmt(lent)} tokens)`);
  } else {
    r = await call(`${o.toka}/admin/loans/${loan.id}/approve`, { method: 'POST', headers: admin });
    expect(r.status === 200 && json<{ loan: Loan }>(r).loan.status === 'active', 'approved as the lender (like pressing Approve)', `${r.status} ${r.text}`);
    lent = loan.tokens;
  }
  r = await message(borrowerKey, 'hi');
  expect(r.status === 200 && replyText(r.text) === `Paid by ${LENDER_KEY}`, `the borrower's next request is paid by the lender's key (${LENDER_KEY})`, `${r.status} ${r.text}`);
  const ls = await status(L);
  const row = ls.lent.find((g) => g.id === loan.id);
  expect(Boolean(row) && row!.tokensLeft < lent && ls.lentOut === lent, `lender's /toka status shows the loan with ${fmt(lent)} lent out`, JSON.stringify(ls));
  r = await call(`${o.toka}/admin/usage?slackId=${B}&limit=1`, { headers: admin });
  const last = json<{ usage: { payer: string; loanId: string | null }[] }>(r).usage[0];
  expect(last?.payer === L && last.loanId === loan.id, 'the usage row records the lender as payer and the loan', r.text);

  if (!o.approveInSlack) {
    r = await call(`${o.toka}/admin/loans`, { headers: admin, json: { lender: L, borrower: B, tokens: '200k' } });
    const big = json<{ loan: Loan }>(r).loan;
    const tooBig = await call(`${o.toka}/admin/loans/${big.id}/approve`, { method: 'POST', headers: admin });
    expect(tooBig.status === 409 && tooBig.text.includes('Use Edit to lend less'), 'lending more than the lender has left is refused at Approve', `${tooBig.status} ${tooBig.text}`);
    const denied = await call(`${o.toka}/admin/loans/${big.id}/deny`, { method: 'POST', headers: admin });
    expect(denied.status === 200 && json<{ loan: Loan }>(denied).loan.status === 'denied', 'the lender can deny a request', `${denied.status} ${denied.text}`);
  }

  // ------------------------------------------------------- fake server admin
  step('4. Rate limits on the fake server pass through Toka');
  r = await call(`${o.mock}/admin/rate-limits`, { method: 'PUT', json: { keys: { [LENDER_KEY]: { requests: 1 } } } });
  expect(r.status === 200, `limited ${LENDER_KEY} to 1 request`, `${r.status} ${r.text}`);
  r = await message(borrowerKey, 'hi');
  expect(r.status === 200, 'the first request goes through', `${r.status}`);
  const loanLeftBefore = (await status(B)).borrowed.find((g) => g.id === loan.id)?.tokensLeft;
  r = await message(borrowerKey, 'hi');
  const loanLeftAfter = (await status(B)).borrowed.find((g) => g.id === loan.id)?.tokensLeft;
  expect(r.status === 429 && r.text.includes('rate_limit_error') && loanLeftAfter === loanLeftBefore, 'the second gets the 429 and costs the loan nothing', `${r.status} ${r.text}`);
  const log = json<{ requests: { apiKey: string | null }[] }>(await call(`${o.mock}/admin/requests`));
  expect(log.requests.some((q) => q.apiKey === LENDER_KEY) && !log.requests.some((q) => q.apiKey?.startsWith('toka_')), "the fake server saw the lender's key, never a Toka key", JSON.stringify(log).slice(0, 300));
  await call(`${o.mock}/admin/reset`, { method: 'POST' });
  pass('cleared the fake server’s rate limits');

  // --------------------------------------------------------------------- end
  step('5. The lender ends the loan');
  r = await call(`${o.toka}/admin/loans/${loan.id}/end`, { method: 'POST', headers: admin });
  expect(r.status === 200 && json<{ loan: Loan }>(r).loan.status === 'revoked', 'ended the loan; Toka DMed the borrower', `${r.status} ${r.text}`);
  r = await message(borrowerKey, 'hi');
  expect(r.status === 402, 'the borrower is out of tokens again', `${r.status}`);

  print(`\nAll ${checks} checks passed.`);
  if (o.approveInSlack) {
    print('In Slack you should now see:');
    print(`  borrower (${B}): "You've joined Toka" (first run only), "lent you ${fmt(lent)} tokens", then "ended your loan"`);
    print(`  lender (${L}): the request DM, now showing it was approved`);
  } else {
    print(`In Slack, ${L} should see two loan requests: one approved, one denied.`);
  }
  return { checks };
}

// ----------------------------------------------------------------------- CLI
const USAGE = `Usage:
  pnpm test:flow [--lender U...] [--borrower U...]   the script approves loans
  pnpm test:pair [--lender U...] [--borrower U...]   the lender presses Approve in Slack

Or set FLOW_LENDER and FLOW_BORROWER in .env. Find a Slack member ID with
profile → ⋯ → Copy member ID.`;

async function main() {
  if (existsSync('.env')) process.loadEnvFile('.env');
  const { values } = parseArgs({
    options: {
      lender: { type: 'string' },
      borrower: { type: 'string' },
      'approve-in-slack': { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  if (values.help) return console.log(USAGE);
  const env = process.env;
  const approveInSlack = values['approve-in-slack'] ?? false;
  const lender = values.lender ?? env.FLOW_LENDER;
  const borrower = values.borrower ?? env.FLOW_BORROWER ?? (approveInSlack ? undefined : MADE_UP_BORROWER);
  const adminToken = env.TOKA_ADMIN_TOKEN;
  const missing = [!lender && 'the lender (--lender or FLOW_LENDER)', !borrower && 'the borrower (--borrower or FLOW_BORROWER)', !adminToken && 'TOKA_ADMIN_TOKEN in .env'].filter(Boolean);
  if (missing.length) {
    console.error(`Missing ${missing.join(', ')}.\n\n${USAGE}`);
    process.exit(2);
  }
  const toka = (env.TOKA_URL ?? `http://localhost:${env.PORT || 8787}`).replace(/\/+$/, '');
  const mock = (env.MOCK_URL ?? env.UPSTREAM_URL ?? 'http://localhost:9000').replace(/\/+$/, '');
  try {
    await runFlow({ toka, mock, adminToken: adminToken!, lender: lender!, borrower: borrower!, approveInSlack });
  } catch (err) {
    console.error(err instanceof FlowError ? `\n${err.message}` : err);
    process.exit(1);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main();
