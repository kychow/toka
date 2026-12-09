import { afterEach, describe, expect, it } from 'vitest';
import { BORROWER_KEY, LENDER_KEY, MADE_UP_BORROWER, runFlow } from '../../scripts/flow.ts';
import { startStack, type Stack } from './stack.ts';

const ADMIN_TOKEN = 'flow-test-admin-token';
const ME = 'UMEFLOW';
const TEAMMATE = 'UTEAMMATE';

describe('pnpm test:flow / test:pair (scripts/flow.ts)', () => {
  let stack: Stack | undefined;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  const run = (s: Stack, lender: string, borrower: string, approveInSlack: boolean, lines: string[]) =>
    runFlow({ toka: s.proxyUrl, mock: s.mock.url, adminToken: ADMIN_TOKEN, lender, borrower, approveInSlack, pollMs: 10, print: (l) => lines.push(l) });

  it('runs every curl.md step, twice in a row, without printing a key', async () => {
    stack = await startStack(new Date(), { adminToken: ADMIN_TOKEN });
    const lines: string[] = [];
    const first = await run(stack, ME, MADE_UP_BORROWER, false, lines);
    const second = await run(stack, ME, MADE_UP_BORROWER, false, lines);
    expect(second.checks).toBeGreaterThanOrEqual(first.checks);
    expect(lines.join('\n')).not.toMatch(/toka_[0-9a-f]{16,}/);
    expect(lines.join('\n')).toContain(`paid by the lender's key (${LENDER_KEY})`);
  });

  it('waits for the teammate to press Approve in Slack', async () => {
    const s = (stack = await startStack(new Date(), { adminToken: ADMIN_TOKEN }));
    const lines: string[] = [];
    const flow = run(s, TEAMMATE, ME, true, lines);
    // The teammate presses Approve once the request reaches them.
    let pressed = false;
    while (!pressed) {
      const pending = (await s.store.listGrantsFor(ME)).find((g) => g.status === 'pending' && g.ownerSlackId === TEAMMATE);
      if (pending) pressed = (await s.slackApp.grants.approve(pending.id, TEAMMATE)).ok;
      else await new Promise((r) => setTimeout(r, 10));
    }
    await flow;
    const out = lines.join('\n');
    expect(out).toContain('the lender pressed Approve in Slack');
    expect(out).toContain(`paid by the lender's key (${LENDER_KEY})`);
    expect(out).toContain(`paid by ${BORROWER_KEY}`);
  });
});
