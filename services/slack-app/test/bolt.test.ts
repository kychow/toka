/**
 * Drives the real Bolt app with Slack-shaped payloads (test/fixtures) and a
 * local fake Slack API, so routing, ack, respond and Web API calls are all
 * exercised end to end inside the Slack app.
 */
import { readFileSync } from 'node:fs';
import { LogLevel, type Receiver, type ReceiverEvent } from '@slack/bolt';
import { MemoryStore } from '@tokenshare/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createSlackApp } from '../src/app.ts';
import { FakeSlackApi } from './fake-slack-api.ts';
import { config, expectNoKeys, joinPeople } from './helpers.ts';

class TestReceiver implements Receiver {
  init() {}
  async start() {}
  async stop() {}
}

const api = new FakeSlackApi();
beforeAll(() => api.start());
afterAll(() => api.stop());

let ctx: ReturnType<typeof setup>;
beforeEach(() => {
  api.clear();
  ctx = setup();
});

function setup() {
  const store = new MemoryStore();
  const acks: unknown[] = [];
  let n = 0;
  const { app } = createSlackApp({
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
    newId: () => `g${++n}`,
  });
  const send = async (body: Record<string, unknown>) => {
    const event: ReceiverEvent = { body, ack: async (r?: unknown) => void acks.push(r) };
    await app.processEvent(event);
  };
  return { store, acks, send };
}

function fixture(name: string, vars: Record<string, string> = {}) {
  let s = readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8');
  for (const [k, v] of Object.entries({ RESPONSE_URL: `${api.base}/respond`, ...vars })) s = s.replaceAll(`{{${k}}}`, v);
  return JSON.parse(s) as Record<string, any>;
}

const lastResponseText = () => JSON.stringify(api.responses().at(-1)?.body ?? {});

async function borrowAndApprove() {
  await ctx.send(fixture('slash_borrow'));
  await ctx.send(fixture('block_actions_dm', { ACTION_ID: 'grant_approve', GRANT_ID: 'g1' }));
}

describe('/borrow', () => {
  it('acks, checks the owner, DMs them Approve / Edit / Deny, and tells the requester', async () => {
    await ctx.send(fixture('slash_borrow'));
    expect(ctx.acks).toHaveLength(1);
    expect(api.calls('users.info')[0]?.body.user).toBe('UOWNER');
    const dm = api.calls('chat.postMessage');
    expect(dm).toHaveLength(1);
    expect(dm[0]?.body.channel).toBe('UOWNER');
    const actions = JSON.stringify(dm[0]?.body.blocks);
    for (const id of ['grant_approve', 'grant_edit', 'grant_deny']) expect(actions).toContain(id);
    expect(api.responses()[0]?.body).toMatchObject({ response_type: 'ephemeral', text: expect.stringContaining('Asked <@UOWNER> to approve') });
  });

  it('answers bad input with the usage hint and creates nothing', async () => {
    await ctx.send({ ...fixture('slash_borrow'), text: 'sean please' });
    expect(api.responses()[0]?.body.text).toContain('Usage: `/borrow @owner');
    expect(api.calls('chat.postMessage')).toHaveLength(0);
    expect(await ctx.store.listGrantsFor('UREQ')).toEqual([]);
  });

  it('refuses bots and unknown users as owners', async () => {
    await ctx.send({ ...fixture('slash_borrow'), text: '<@UBOTAPP> anthropic 500k 3d' });
    expect(lastResponseText()).toContain("can't lend keys");
    await ctx.send({ ...fixture('slash_borrow'), text: '<@UGHOST> anthropic 500k 3d' });
    expect(lastResponseText()).toContain("couldn't find");
    expect(api.calls('chat.postMessage')).toHaveLength(0);
  });
});

describe('approval DM buttons', () => {
  it('Approve activates the loan, DMs the requester, and replaces the owner DM', async () => {
    await borrowAndApprove();
    expect((await ctx.store.getGrant('g1'))?.status).toBe('active');
    const toReq = api.calls('chat.postMessage').find((c) => c.body.channel === 'UREQ');
    expect(toReq?.body.text).toContain('was approved');
    const upd = api.calls('chat.update');
    expect(upd).toHaveLength(1);
    expect(upd[0]?.body).toMatchObject({ channel: 'D_UOWNER' });
    expect(JSON.stringify(upd[0]?.body.blocks)).not.toContain('grant_approve');
  });

  it('a second click gets an ephemeral "already approved"', async () => {
    await borrowAndApprove();
    await ctx.send(fixture('block_actions_dm', { ACTION_ID: 'grant_approve', GRANT_ID: 'g1' }));
    expect(lastResponseText()).toContain('already approved');
    expect(api.calls('chat.postMessage').filter((c) => c.body.channel === 'UREQ')).toHaveLength(1);
  });

  it('nobody but the owner can approve', async () => {
    await ctx.send(fixture('slash_borrow'));
    const body = fixture('block_actions_dm', { ACTION_ID: 'grant_approve', GRANT_ID: 'g1' });
    body.user.id = 'UREQ';
    await ctx.send(body);
    expect(lastResponseText()).toContain('Only the key owner');
    expect((await ctx.store.getGrant('g1'))?.status).toBe('pending');
  });

  it('Deny DMs the requester and activates nothing', async () => {
    await ctx.send(fixture('slash_borrow'));
    await ctx.send(fixture('block_actions_dm', { ACTION_ID: 'grant_deny', GRANT_ID: 'g1' }));
    expect((await ctx.store.getGrant('g1'))?.status).toBe('denied');
    expect(api.calls('chat.postMessage').find((c) => c.body.channel === 'UREQ')?.body.text).toContain('declined');
  });

  it('Edit limits opens a modal; invalid input shows field errors; valid input approves with the edits', async () => {
    await ctx.send(fixture('slash_borrow'));
    await ctx.send(fixture('block_actions_dm', { ACTION_ID: 'grant_edit', GRANT_ID: 'g1' }));
    const open = api.calls('views.open')[0]?.body;
    expect(open?.trigger_id).toBe('1700000001.333.ccc');
    expect(open?.view).toMatchObject({ type: 'modal', callback_id: 'grant_edit_modal', private_metadata: JSON.stringify({ grantId: 'g1' }) });

    await ctx.send(fixture('view_submission_edit', { GRANT_ID: 'g1', TOKENS: 'lots' }));
    expect(ctx.acks.at(-1)).toEqual({ response_action: 'errors', errors: { tokens: 'Use a number like 500k or 2m.' } });
    expect((await ctx.store.getGrant('g1'))?.status).toBe('pending');

    await ctx.send(fixture('view_submission_edit', { GRANT_ID: 'g1', TOKENS: '100k' }));
    expect(ctx.acks.at(-1)).toBeUndefined();
    expect(await ctx.store.getGrant('g1')).toMatchObject({ status: 'active', budgetTokens: 100_000, durationSec: 86400 });
  });
});

describe('/tokens and App Home', () => {
  it('/tokens lists the grant with Give back / Ask to extend for the borrower', async () => {
    await borrowAndApprove();
    await ctx.send(fixture('slash_tokens'));
    const body = api.responses().at(-1)?.body;
    expect(body?.response_type).toBe('ephemeral');
    const s = JSON.stringify(body?.blocks);
    expect(s).toContain('Keys you borrowed');
    expect(s).toContain('grant_revoke');
    expect(s).toContain('Ask to extend');
  });

  it('App Home publishes the same list, and its buttons republish it', async () => {
    await borrowAndApprove();
    await ctx.send(fixture('event_app_home_opened'));
    expect(api.calls('views.publish')[0]?.body).toMatchObject({ user_id: 'UREQ', view: { type: 'home' } });

    await ctx.send(fixture('block_actions_home', { ACTION_ID: 'grant_extend', GRANT_ID: 'g1' }));
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Asked <@UOWNER> to extend');
    expect(api.calls('chat.postMessage').filter((c) => c.body.channel === 'UOWNER')).toHaveLength(2);

    await ctx.send(fixture('block_actions_home', { ACTION_ID: 'grant_revoke', GRANT_ID: 'g1' }));
    expect(JSON.stringify(api.calls('views.publish').at(-1)?.body.view)).toContain('Revoked');
    expect((await ctx.store.getGrant('g1'))?.status).toBe('revoked');
  });
});

describe('security', () => {
  it('no outgoing Slack request, ack or stored value ever carries a key', async () => {
    const secrets = await joinPeople(ctx.store, ['UOWNER', 'UREQ']);
    await borrowAndApprove();
    await ctx.send(fixture('slash_tokens'));
    await ctx.send(fixture('event_app_home_opened'));
    await ctx.send(fixture('block_actions_home', { ACTION_ID: 'grant_extend', GRANT_ID: 'g1' }));
    await ctx.send({ ...fixture('block_actions_dm', { ACTION_ID: 'grant_approve', GRANT_ID: 'g2' }) });
    expect((await ctx.store.getGrant('g2'))?.status).toBe('active');
    expectNoKeys(api.requests.map((r) => r.raw), secrets);
    expectNoKeys(ctx.acks, secrets);
    expectNoKeys(ctx.store.dump(), secrets, { pattern: false });
  });
});
