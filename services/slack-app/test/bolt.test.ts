/**
 * Drives the real Bolt app with Slack-shaped payloads (test/fixtures) and a
 * local fake Slack API, so routing, ack, respond and Web API calls are all
 * exercised end to end inside the Slack app.
 */
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { LogLevel, type Receiver, type ReceiverEvent } from '@slack/bolt';
import { MemoryStore, sha256Hex } from '@tokenshare/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSlackApp } from '../src/app.ts';
import { FakeSlackApi } from './fake-slack-api.ts';
import { config, expectNoKeys, joinPeople, spend } from './helpers.ts';

class TestReceiver implements Receiver {
  init() {}
  async start() {}
  async stop() {}
}

const NOW = new Date('2026-12-04T15:00:00Z');

const api = new FakeSlackApi();
beforeAll(() => api.start());
afterAll(() => api.stop());

let ctx: Awaited<ReturnType<typeof setup>>;
beforeEach(async () => {
  api.clear();
  api.profiles = {};
  ctx = await setup();
});

async function setup() {
  const store = new MemoryStore();
  const acks: unknown[] = [];
  let n = 0;
  const slackApp = createSlackApp({
    bolt: {
      token: 'xoxb-test',
      receiver: new TestReceiver(),
      tokenVerificationEnabled: false,
      botId: 'B0TOKA',
      botUserId: 'UBOTAPP',
      clientOptions: { slackApiUrl: `${api.base}/api/` },
      logLevel: LogLevel.ERROR,
    },
    store,
    config,
    now: () => NOW,
    newId: () => `g${++n}`,
  });
  const send = async (body: Record<string, unknown>) => {
    const event: ReceiverEvent = { body, ack: async (r?: unknown) => void acks.push(r) };
    await slackApp.app.processEvent(event);
  };
  const secrets = [
    ...(await joinPeople(store, ['UOWNER'], { monthlyLimit: 1_200_000 })),
    ...(await joinPeople(store, ['UREQ'], { withKey: false, monthlyLimit: 10_000 })),
  ];
  return { store, acks, send, secrets, slackApp };
}

function fixture(name: string, vars: Record<string, string> = {}) {
  let s = readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8');
  for (const [k, v] of Object.entries({ RESPONSE_URL: `${api.base}/respond`, ...vars })) s = s.replaceAll(`{{${k}}}`, v);
  return JSON.parse(s) as Record<string, any>;
}

const toka = (text: string, user = 'UREQ') => ({ ...fixture('slash_toka_status'), text, user_id: user });
const click = (action: string, grantId = 'g1', user?: string) => {
  const body = fixture('block_actions_dm', { ACTION_ID: action, GRANT_ID: grantId });
  if (user) body.user.id = user;
  return body;
};
const homeClick = (action: string, grantId = 'g1', user = 'UREQ') => {
  const body = fixture('block_actions_home', { ACTION_ID: action, GRANT_ID: grantId });
  body.user.id = user;
  return body;
};
const lastResponse = () => api.responses().at(-1)?.body ?? {};
const lastResponseText = () => JSON.stringify(lastResponse());
const dmsTo = (user: string) => api.calls('chat.postMessage').filter((c) => c.body.channel === user);

async function borrowAndApprove() {
  await ctx.send(fixture('slash_toka_borrow'));
  await ctx.send(click('loan_approve'));
}

describe('/toka and /toka help', () => {
  it.each(['', 'help'])('%j lists the commands ephemerally', async (text) => {
    await ctx.send(toka(text));
    expect(lastResponse()).toMatchObject({ response_type: 'ephemeral' });
    for (const cmd of ['/toka join', '/toka borrow @sean 50k', '/toka status']) expect(lastResponse().text).toContain(cmd);
  });

  it('answers an unknown subcommand with the list', async () => {
    await ctx.send(toka('tokens'));
    expect(lastResponse().text).toMatch(/^I don't know `\/toka tokens`\.\n\*Toka commands\*/);
  });
});

describe('/toka join', () => {
  it('replies ephemerally with a one-time link and stores only its hash', async () => {
    await ctx.send(fixture('slash_toka_join'));
    expect(ctx.acks).toHaveLength(1);
    const body = lastResponse();
    expect(body.response_type).toBe('ephemeral');
    const m = /^Here's your private setup link\. It works once, for the next 15 minutes: http:\/\/toka\.test:8787\/join\/([A-Za-z0-9_-]{43})\n/.exec(body.text);
    expect(m).not.toBeNull();
    const code = m![1]!;
    expect(body.text).toContain('Test mode');
    expect(await ctx.store.peekJoinCode(sha256Hex(code), NOW)).toMatchObject({ slackId: 'UREQ', expiresAt: '2026-12-04T15:15:00.000Z' });
    expect(await ctx.store.peekJoinCode(sha256Hex(code), new Date(NOW.getTime() + 15 * 60_000))).toBeNull();
    expect(JSON.stringify(ctx.store.dump())).not.toContain(code);
    expect(api.calls('chat.postMessage')).toHaveLength(0);
  });

  it('issues a new code each time', async () => {
    await ctx.send(fixture('slash_toka_join'));
    await ctx.send(fixture('slash_toka_join'));
    const [a, b] = api.responses().map((r) => r.body.text);
    expect(a).not.toBe(b);
  });
});

describe('/toka borrow', () => {
  it('saves a pending loan, tells the borrower, and DMs the lender Approve / Edit / Deny', async () => {
    await ctx.send(fixture('slash_toka_borrow'));
    expect(ctx.acks).toHaveLength(1);
    expect(api.calls('users.info')[0]?.body.user).toBe('UOWNER');
    expect(await ctx.store.getGrant('g1')).toMatchObject({ status: 'pending', budgetTokens: 50_000, durationSec: 3 * 86400 });
    expect(lastResponse()).toMatchObject({
      response_type: 'ephemeral',
      text: "Asked <@UOWNER> to lend you 50k tokens for 3 days. I'll message you when they decide.",
    });
    const dm = dmsTo('UOWNER');
    expect(dm).toHaveLength(1);
    expect(JSON.stringify(dm[0]?.body.blocks)).toContain('*<@UREQ> wants to borrow 50k tokens for 3 days.*\\nYou have 1.2M tokens left this month.');
    const labels = dm[0]?.body.blocks[1].elements.map((e: any) => [e.action_id, e.text.text]);
    expect(labels).toEqual([
      ['loan_approve', 'Approve'],
      ['loan_edit', 'Edit'],
      ['loan_deny', 'Deny'],
    ]);
  });

  it.each([
    ['borrower has not joined', 'UNEW', 'borrow <@UOWNER> 50k', 'Run `/toka join` first.'],
    ['lender has not joined', 'UREQ', 'borrow <@UNEW> 50k', "<@UNEW> can't lend yet: they haven't added an Anthropic key to Toka."],
    ['lender has no key', 'UOWNER', 'borrow <@UREQ> 50k', "<@UREQ> can't lend yet: they haven't added an Anthropic key to Toka."],
    ['asking yourself', 'UREQ', 'borrow <@UREQ> 50k', "You can't borrow from yourself."],
    ['over the maximum amount', 'UREQ', 'borrow <@UOWNER> 51m', 'Loans can be at most 50M tokens and 30 days.'],
    ['over the maximum duration', 'UREQ', 'borrow <@UOWNER> 50k 5w', 'Loans can be at most 50M tokens and 30 days.'],
    ['a bot', 'UREQ', 'borrow <@UBOTAPP> 50k', "<@UBOTAPP> can't lend tokens. Pick a teammate."],
  ])('refuses: %s', async (_why, user, text, message) => {
    await ctx.send(toka(text, user));
    expect(lastResponse()).toEqual({ response_type: 'ephemeral', replace_original: false, text: message });
    expect(api.calls('chat.postMessage')).toHaveLength(0);
    expect(await ctx.store.getGrant('g1')).toBeNull();
  });

  it.each([
    ['borrow', 'Tell me who to borrow from and how much.'],
    ['borrow sean 50k', "`sean` isn't a Slack user."],
    ['borrow <@UOWNER> lots', "`lots` isn't an amount."],
    ['borrow <@UOWNER> 50k soon', "`soon` isn't a duration."],
  ])('says what was wrong with %j, plus an example', async (text, why) => {
    await ctx.send(toka(text));
    expect(lastResponse().text).toContain(why);
    expect(lastResponse().text).toContain('For example: `/toka borrow @sean 50k`');
    expect(api.calls('chat.postMessage')).toHaveLength(0);
  });

  it('refuses unknown users', async () => {
    await ctx.send(toka('borrow <@UGHOST> 50k'));
    expect(lastResponseText()).toContain("couldn't find <@UGHOST>");
  });
});

describe('approval DM buttons', () => {
  it('Approve activates the loan, DMs the borrower, and replaces the buttons', async () => {
    await borrowAndApprove();
    expect(await ctx.store.getGrant('g1')).toMatchObject({ status: 'active', expiresAt: '2026-12-07T15:00:00.000Z' });
    expect(dmsTo('UREQ')[0]?.body.text).toBe(
      '<@UOWNER> lent you 50k tokens until <!date^1796655600^{date_short_pretty} at {time}|Mon Dec 7 at 3:00 PM UTC>. ' +
        'Toka uses them once your own limit runs out. Nothing to set up.',
    );
    const upd = api.calls('chat.update');
    expect(upd).toHaveLength(1);
    expect(upd[0]?.body).toMatchObject({ channel: 'D_UOWNER' });
    expect(JSON.stringify(upd[0]?.body.blocks)).not.toContain('loan_approve');
    expect(upd[0]?.body.text).toContain('You lent <@UREQ> 50k tokens until');
  });

  it('refuses to approve more than the lender has left, and keeps the buttons', async () => {
    await spend(ctx.store, 'UOWNER', 1_170_000);
    await ctx.send(fixture('slash_toka_borrow'));
    await ctx.send(click('loan_approve'));
    expect(lastResponse()).toMatchObject({ response_type: 'ephemeral', replace_original: false, text: 'You only have 30k left this month. Use Edit to lend less.' });
    expect((await ctx.store.getGrant('g1'))?.status).toBe('pending');
    expect(api.calls('chat.update')).toHaveLength(0);
    expect(dmsTo('UREQ')).toHaveLength(0);
  });

  it('a double click approves once; the second gets "already approved"', async () => {
    await ctx.send(fixture('slash_toka_borrow'));
    await Promise.all([ctx.send(click('loan_approve')), ctx.send(click('loan_approve'))]);
    expect(dmsTo('UREQ')).toHaveLength(1);
    expect(api.calls('chat.update')).toHaveLength(1);
    expect(lastResponseText()).toContain('already approved');
  });

  it('nobody but the lender can approve', async () => {
    await ctx.send(fixture('slash_toka_borrow'));
    await ctx.send(click('loan_approve', 'g1', 'UREQ'));
    expect(lastResponseText()).toContain('Only <@UOWNER> can approve');
    expect((await ctx.store.getGrant('g1'))?.status).toBe('pending');
  });

  it('Deny DMs the borrower and replaces the buttons', async () => {
    await ctx.send(fixture('slash_toka_borrow'));
    await ctx.send(click('loan_deny'));
    expect((await ctx.store.getGrant('g1'))?.status).toBe('denied');
    expect(dmsTo('UREQ')[0]?.body.text).toBe('<@UOWNER> declined your request for 50k tokens.');
    const upd = api.calls('chat.update')[0]?.body;
    expect(JSON.stringify(upd?.blocks)).not.toContain('loan_deny');
    expect(upd?.text).toBe("You declined <@UREQ>'s request for 50k tokens.");
  });

  it('Edit opens a modal; bad input and too much show field errors; valid input approves with the edits', async () => {
    await ctx.send(fixture('slash_toka_borrow'));
    await ctx.send(click('loan_edit'));
    const open = api.calls('views.open')[0]?.body;
    expect(open?.trigger_id).toBe('1700000001.333.ccc');
    expect(open?.view).toMatchObject({ type: 'modal', callback_id: 'loan_edit_modal', private_metadata: JSON.stringify({ grantId: 'g1' }) });
    expect(JSON.stringify(open?.view)).toContain('At most 30 days.');

    await ctx.send(fixture('view_submission_edit', { GRANT_ID: 'g1', TOKENS: 'lots' }));
    expect(ctx.acks.at(-1)).toEqual({ response_action: 'errors', errors: { tokens: 'Use a number like 50k, 2m or 50000.' } });

    await ctx.send(fixture('view_submission_edit', { GRANT_ID: 'g1', TOKENS: '2m' }));
    expect(ctx.acks.at(-1)).toEqual({ response_action: 'errors', errors: { tokens: 'You only have 1.2M left this month.' } });
    expect((await ctx.store.getGrant('g1'))?.status).toBe('pending');

    await ctx.send(fixture('view_submission_edit', { GRANT_ID: 'g1', TOKENS: '100k' }));
    expect(ctx.acks.at(-1)).toBeUndefined();
    expect(await ctx.store.getGrant('g1')).toMatchObject({ status: 'active', budgetTokens: 100_000, durationSec: 86400 });
    expect(dmsTo('UREQ')[0]?.body.text).toContain('<@UOWNER> lent you 100k tokens until');
    expect(JSON.stringify(api.calls('chat.update')[0]?.body.blocks)).not.toContain('loan_approve');
  });
});

describe('/toka status and App Home', () => {
  async function withUsage() {
    await borrowAndApprove();
    await spend(ctx.store, 'UOWNER', 640_000);
    await spend(ctx.store, 'UOWNER', 12_000, { requester: 'UREQ', grantId: 'g1' });
  }

  it('shows the lender limit, used, lent out, left, the reset day and their loans', async () => {
    await withUsage();
    await ctx.send({ ...fixture('slash_toka_status'), user_id: 'UOWNER' });
    const body = lastResponse();
    expect(body.response_type).toBe('ephemeral');
    const s = JSON.stringify(body.blocks);
    expect(s).toContain('Limit     1,200,000');
    expect(s).toContain('Used        640,000');
    expect(s).toContain('Lent out     50,000');
    expect(s).toContain('Left        510,000    Resets Jan 1');
    expect(s).toContain('You lent');
    expect(s).toContain('<@UREQ>  50k, 38k left, until <!date^1796655600^{date_short_pretty}|Mon Dec 7>');
    expect(s).toContain('"End loan"');
    expect(s).toContain('"Extend"');
  });

  it('shows the borrower Give back / Ask to extend', async () => {
    await withUsage();
    await ctx.send(fixture('slash_toka_status'));
    const s = JSON.stringify(lastResponse().blocks);
    expect(s).toContain('You borrowed');
    expect(s).toContain('<@UOWNER>  50k, 38k left');
    expect(s).toContain('loan_give_back');
    expect(s).toContain('Ask to extend');
  });

  it('tells someone who has not joined to run /toka join', async () => {
    await ctx.send(toka('status', 'UNEW'));
    expect(lastResponseText()).toContain("You haven't joined Toka yet. Run `/toka join` to set up.");
  });

  it('App Home publishes the same view, and its buttons republish it', async () => {
    await borrowAndApprove();
    await ctx.send(fixture('event_app_home_opened'));
    expect(api.calls('views.publish')[0]?.body).toMatchObject({ user_id: 'UREQ', view: { type: 'home' } });
    expect(JSON.stringify(api.calls('views.publish')[0]?.body.view)).toContain('Your tokens this month');

    await ctx.send(homeClick('loan_ask_extend'));
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain(
      "Asked <@UOWNER> to extend your loan. I'll message you when they decide.",
    );
    expect(dmsTo('UOWNER').at(-1)?.body.text).toContain('<@UREQ> wants to extend their loan: 50k tokens for 3 days.');
    expect(JSON.stringify(dmsTo('UOWNER').at(-1)?.body.blocks)).toContain('loan_approve');

    await ctx.send(click('loan_approve', 'g2'));
    expect((await ctx.store.getGrant('g1'))?.status).toBe('revoked');
    expect((await ctx.store.getGrant('g2'))?.status).toBe('active');
  });

  it('End loan revokes and DMs the borrower', async () => {
    await borrowAndApprove();
    await ctx.send({ ...click('loan_end'), container: { type: 'message', message_ts: '1', channel_id: 'D0OWNER', is_ephemeral: true } });
    expect((await ctx.store.getGrant('g1'))?.status).toBe('revoked');
    expect(dmsTo('UREQ').at(-1)?.body.text).toBe('<@UOWNER> ended your loan of 50k tokens.');
    expect(lastResponse()).toMatchObject({ replace_original: true, text: expect.stringContaining('Loan ended. <@UREQ> has been told.') });
  });

  it('Give back revokes and DMs the lender', async () => {
    await borrowAndApprove();
    await ctx.send(homeClick('loan_give_back'));
    expect((await ctx.store.getGrant('g1'))?.status).toBe('revoked');
    expect(dmsTo('UOWNER').at(-1)?.body.text).toBe("<@UREQ> gave back your loan of 50k tokens. Anything they didn't use is yours again.");
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Gave the loan back.');
  });

  it("the notice matches what happened when a borrower sends the lender's button ids", async () => {
    await borrowAndApprove();
    await ctx.send(homeClick('loan_extend'));
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Asked <@UOWNER> to extend your loan.');
    await ctx.send(homeClick('loan_end'));
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Gave the loan back. <@UOWNER> has been told.');
  });

  it('Extend replaces the loan with a fresh one starting now', async () => {
    await borrowAndApprove();
    await ctx.send(homeClick('loan_extend', 'g1', 'UOWNER'));
    expect((await ctx.store.getGrant('g1'))?.status).toBe('revoked');
    expect(await ctx.store.getGrant('g2')).toMatchObject({ status: 'active', budgetTokens: 50_000, renewsGrantId: 'g1' });
    expect(dmsTo('UREQ').at(-1)?.body.text).toContain('This replaces your previous loan.');
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Extended. <@UREQ> has the new end date in their DMs.');
  });
});

describe('proxy hooks', () => {
  it('onJoined DMs a welcome the first time and a short notice after a settings change', async () => {
    await ctx.slackApp.onJoined('UREQ', true);
    await ctx.slackApp.onJoined('UREQ', false);
    expect(dmsTo('UREQ').map((c) => c.body.text)).toEqual([
      "You've joined Toka. You can borrow tokens with `/toka borrow`.",
      'Your Toka settings were updated.',
    ]);
  });

  it('displayName gives up after the timeout when Slack does not answer', async () => {
    const silent = createServer(() => {});
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', r));
    const { port } = silent.address() as AddressInfo;
    const slow = createSlackApp({
      bolt: {
        token: 'xoxb-test',
        receiver: new TestReceiver(),
        tokenVerificationEnabled: false,
        clientOptions: { slackApiUrl: `http://127.0.0.1:${port}/api/` },
        logLevel: LogLevel.ERROR,
      },
      store: new MemoryStore(),
      config,
      nameLookupTimeoutMs: 100,
    });
    const started = Date.now();
    try {
      expect(await slow.displayName('UA')).toBeUndefined();
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      silent.closeAllConnections();
      await new Promise((r) => silent.close(r));
    }
  });

  it('displayName prefers the first name, then the real name, then the display name', async () => {
    api.profiles = {
      UA: { real_name: 'Jacky Chow', profile: { first_name: 'Jacky', display_name: 'jc' } },
      UB: { real_name: 'Sean Park', profile: { display_name: 'sp' } },
      UC: { profile: { display_name: 'maya' } },
    };
    expect(await ctx.slackApp.displayName('UA')).toBe('Jacky');
    expect(await ctx.slackApp.displayName('UB')).toBe('Sean Park');
    expect(await ctx.slackApp.displayName('UC')).toBe('maya');
    expect(await ctx.slackApp.displayName('UGHOST')).toBeUndefined();
  });
});

describe('security', () => {
  it('no outgoing Slack request, ack, reply or stored value ever carries a key', async () => {
    const { secrets } = ctx;
    await borrowAndApprove();
    await ctx.send(fixture('slash_toka_status'));
    await ctx.send(fixture('event_app_home_opened'));
    await ctx.send(homeClick('loan_ask_extend'));
    await ctx.send(click('loan_approve', 'g2'));
    await ctx.send(homeClick('loan_give_back', 'g2'));
    await ctx.send(toka('borrow <@UOWNER> 20k 1w'));
    await ctx.send(click('loan_deny', 'g3'));
    await ctx.send(fixture('slash_toka_join'));
    await ctx.slackApp.onJoined('UREQ', true);
    expect((await ctx.store.getGrant('g2'))?.status).toBe('revoked');
    expect((await ctx.store.getGrant('g3'))?.status).toBe('denied');
    expect(api.requests.length).toBeGreaterThan(10);
    expectNoKeys(api.requests.map((r) => r.raw), secrets);
    expectNoKeys(api.responses().map((r) => r.body), secrets);
    expectNoKeys(ctx.acks, secrets);
    expectNoKeys(ctx.store.dump(), secrets, { pattern: false });
    expect(JSON.stringify(api.requests.map((r) => r.raw))).not.toMatch(/sk-ant|toka_[0-9a-f]/);
  });
});
