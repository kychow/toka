import { describe, expect, it } from 'vitest';
import { MemoryStore } from '@tokenshare/db';
import { FakeSlack } from '@tokenshare/slack';
import { GrantService } from '../src/grants.ts';
import { config, expectNoKeys, joinPeople, spend } from './helpers.ts';

const OWNER = 'UOWNER';
const REQ = 'UREQ';
const borrow = { ownerSlackId: OWNER, budgetTokens: 50_000, durationSec: 3 * 86400 };
const START = new Date('2026-12-04T15:00:00Z');

async function setup(opts: { ownerLimit?: number } = {}) {
  let t = START.getTime();
  let n = 0;
  const store = new MemoryStore();
  const slack = new FakeSlack();
  const svc = new GrantService({ store, slack, config, now: () => new Date(t), newId: () => `g${++n}` });
  const secrets = [
    ...(await joinPeople(store, [OWNER], { monthlyLimit: opts.ownerLimit ?? 1_200_000 })),
    ...(await joinPeople(store, [REQ], { withKey: false, monthlyLimit: 10_000 })),
  ];
  return { store, slack, svc, secrets, advance: (ms: number) => (t += ms), now: () => new Date(t) };
}

const lastDmTo = (slack: FakeSlack, user: string) => slack.dmsTo(user).at(-1)?.text;

describe('borrow and approve', () => {
  it('DMs the lender with their tokens left, then on approval activates the loan and DMs the borrower', async () => {
    const { svc, store, slack, secrets } = await setup();
    const r = await svc.requestBorrow(REQ, borrow);
    expect(r).toMatchObject({ ok: true, grant: { status: 'pending' } });
    expect(lastDmTo(slack, OWNER)).toBe('<@UREQ> wants to borrow 50k tokens for 3 days. You have 1.2M tokens left this month.');
    expect(JSON.stringify(slack.dmsTo(OWNER)[0]?.blocks)).toContain('*<@UREQ> wants to borrow 50k tokens for 3 days.*');
    expect(slack.dmsTo(REQ)).toHaveLength(0);

    const a = await svc.approve('g1', OWNER);
    expect(a).toMatchObject({ ok: true, grant: { status: 'active', budgetTokens: 50_000 } });
    expect((await store.getGrant('g1'))?.expiresAt).toBe('2026-12-07T15:00:00.000Z');
    expect(lastDmTo(slack, REQ)).toBe(
      '<@UOWNER> lent you 50k tokens until <!date^1796655600^{date_short_pretty} at {time}|Mon Dec 7 at 3:00 PM UTC>. ' +
        'Toka uses them once your own limit runs out. Nothing to set up.',
    );

    const update = slack.calls.find((c) => c.method === 'update');
    expect(JSON.stringify(update?.blocks)).not.toContain('loan_approve');
    expect(update?.text).toContain('You lent <@UREQ> 50k tokens until');
    expect((await store.listAudit('g1')).map((e) => e.action)).toEqual(['requested', 'approved']);

    expectNoKeys(slack.calls, secrets);
    expectNoKeys(store.dump(), secrets, { pattern: false });
  });

  it('only the lender can approve, and only once', async () => {
    const { svc, slack } = await setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', REQ)).toEqual({ ok: false, error: 'Only <@UOWNER> can approve this request.' });
    const [a, b] = await Promise.all([svc.approve('g1', OWNER), svc.approve('g1', OWNER)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(slack.dmsTo(REQ)).toHaveLength(1);
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already approved.' });
  });

  it('loses cleanly if the loan was decided elsewhere first', async () => {
    const { svc, store, slack } = await setup();
    await svc.requestBorrow(REQ, borrow);
    const realTransition = store.transitionGrant.bind(store);
    store.transitionGrant = async (id, from, patch) => {
      await realTransition(id, 'pending', { status: 'denied' });
      return realTransition(id, from, patch);
    };
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already denied.' });
    expect(slack.dmsTo(REQ)).toHaveLength(0);
  });

  it('refuses to approve more than the lender has left', async () => {
    const { svc, store } = await setup({ ownerLimit: 100_000 });
    await spend(store, OWNER, 70_000);
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'You only have 30k left this month. Use Edit to lend less.' });
    expect((await store.getGrant('g1'))?.status).toBe('pending');
    expect(await svc.approve('g1', OWNER, { budgetTokens: 30_000, durationSec: 86400 })).toMatchObject({ ok: true, grant: { budgetTokens: 30_000 } });
  });

  it('applies edits, and rejects edits over the maximum', async () => {
    const { svc, store } = await setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', OWNER, { budgetTokens: 60_000_000, durationSec: 86400 })).toEqual({
      ok: false,
      error: 'Loans can be at most 50M tokens and 30 days.',
    });
    expect((await store.getGrant('g1'))?.status).toBe('pending');
    expect(await svc.approve('g1', OWNER, { budgetTokens: 100_000, durationSec: 86400 })).toMatchObject({
      ok: true,
      grant: { budgetTokens: 100_000, durationSec: 86400, expiresAt: '2026-12-05T15:00:00.000Z' },
    });
  });
});

describe('borrow refusals', () => {
  it('borrower has not joined', async () => {
    const { svc } = await setup();
    expect(await svc.requestBorrow('UNEW', borrow)).toEqual({ ok: false, error: 'Run `/toka join` first.' });
  });

  it('lender has not joined, or has no key', async () => {
    const { svc } = await setup();
    const expected = { ok: false, error: "<@UNEW> can't lend yet: they haven't added an Anthropic key to Toka." };
    expect(await svc.requestBorrow(REQ, { ...borrow, ownerSlackId: 'UNEW' })).toEqual(expected);
    expect(await svc.requestBorrow(OWNER, { ...borrow, ownerSlackId: REQ })).toEqual({ ...expected, error: expected.error.replace('UNEW', REQ) });
  });

  it('asking yourself', async () => {
    const { svc } = await setup();
    expect(await svc.requestBorrow(OWNER, borrow)).toEqual({ ok: false, error: "You can't borrow from yourself." });
  });

  it('over the maximum', async () => {
    const { svc } = await setup();
    expect(await svc.requestBorrow(REQ, { ...borrow, durationSec: 31 * 86400 })).toEqual({ ok: false, error: 'Loans can be at most 50M tokens and 30 days.' });
  });
});

describe('deny', () => {
  it('marks the loan denied, DMs the borrower, and updates the lender DM', async () => {
    const { svc, slack } = await setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.deny('g1', REQ)).toMatchObject({ ok: false });
    expect(await svc.deny('g1', OWNER)).toMatchObject({ ok: true, grant: { status: 'denied' } });
    expect(lastDmTo(slack, REQ)).toBe('<@UOWNER> declined your request for 50k tokens.');
    expect(slack.calls.at(-1)).toMatchObject({ method: 'update', text: "You declined <@UREQ>'s request for 50k tokens." });
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already denied.' });
  });
});

describe('end, give back and extend', () => {
  async function active(opts: { ownerLimit?: number } = {}) {
    const s = await setup(opts);
    await s.svc.requestBorrow(REQ, borrow);
    await s.svc.approve('g1', OWNER);
    return s;
  }

  it('the lender ends a loan and the borrower is told', async () => {
    const { svc, slack } = await active();
    expect(await svc.revoke('g1', 'USTRANGER')).toMatchObject({ ok: false });
    expect(await svc.revoke('g1', OWNER)).toMatchObject({ ok: true, grant: { status: 'revoked' } });
    expect(lastDmTo(slack, REQ)).toBe('<@UOWNER> ended your loan of 50k tokens.');
    expect(await svc.revoke('g1', REQ)).toEqual({ ok: false, error: 'This loan has already ended.' });
  });

  it('the borrower gives a loan back and the lender is told', async () => {
    const { svc, slack, store } = await active();
    expect(await svc.revoke('g1', REQ)).toMatchObject({ ok: true, grant: { status: 'revoked' } });
    expect(lastDmTo(slack, OWNER)).toBe("<@UREQ> gave back your loan of 50k tokens. Anything they didn't use is yours again.");
    expect((await store.listAudit('g1')).at(-1)).toMatchObject({ action: 'revoked', detail: { by: 'borrower' } });
  });

  it('asking to extend sends the lender an approval request; approving it replaces the old loan', async () => {
    const { svc, slack, store, advance } = await active();
    advance(86400_000);
    const r = await svc.extend('g1', REQ);
    expect(r).toMatchObject({ ok: true, grant: { id: 'g2', status: 'pending', renewsGrantId: 'g1' } });
    expect(lastDmTo(slack, OWNER)).toContain('<@UREQ> wants to extend their loan: 50k tokens for 3 days.');
    expect(JSON.stringify(slack.dmsTo(OWNER).at(-1)?.blocks)).toContain('loan_approve');
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('already waiting') });

    await svc.approve('g2', OWNER);
    expect((await store.getGrant('g1'))?.status).toBe('revoked');
    expect(await store.getGrant('g2')).toMatchObject({ status: 'active', expiresAt: '2026-12-08T15:00:00.000Z' });
    expect(lastDmTo(slack, REQ)).toContain('This replaces your previous loan.');
    expect((await store.listAudit('g1')).at(-1)).toMatchObject({ action: 'renewed', detail: { replacedBy: 'g2' } });
  });

  it('the lender extends straight away, counting the old loan as freed', async () => {
    const { svc, store, slack } = await active({ ownerLimit: 60_000 });
    await spend(store, OWNER, 10_000, { requester: REQ, grantId: 'g1' });
    expect(await svc.extend('g1', OWNER)).toMatchObject({ ok: true, grant: { id: 'g2', status: 'active', budgetTokens: 50_000 } });
    expect((await store.getGrant('g1'))?.status).toBe('revoked');
    expect(lastDmTo(slack, REQ)).toContain('<@UOWNER> lent you 50k tokens until');
  });

  it('the lender cannot extend past what they have left', async () => {
    const { svc, store } = await active({ ownerLimit: 60_000 });
    await spend(store, OWNER, 20_000);
    expect(await svc.extend('g1', OWNER)).toEqual({ ok: false, error: 'You only have 40k left this month.' });
    expect((await store.getGrant('g1'))?.status).toBe('active');
    expect(await store.getGrant('g2')).toBeNull();
  });

  it('Approve on a requested extension also points to Edit when short', async () => {
    const { svc, store } = await active({ ownerLimit: 60_000 });
    await svc.extend('g1', REQ);
    await spend(store, OWNER, 20_000);
    expect(await svc.approve('g2', OWNER)).toEqual({ ok: false, error: 'You only have 40k left this month. Use Edit to lend less.' });
  });

  it('cannot extend an expired loan', async () => {
    const { svc, advance } = await active();
    advance(4 * 86400_000);
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('Only an active loan') });
  });
});

describe('status', () => {
  it('computes limit, used, lent out, left and the loans from usage', async () => {
    const { svc, store } = await active();
    await spend(store, OWNER, 640_000);
    await spend(store, OWNER, 12_000, { requester: REQ, grantId: 'g1' });
    await spend(store, OWNER, 99_000, { at: new Date('2026-11-30T23:00:00Z') });
    const s = await svc.status(OWNER);
    expect(s).toMatchObject({ joined: true, limit: 1_200_000, used: 640_000, lentOut: 50_000, left: 510_000, resets: new Date('2027-01-01T00:00:00Z') });
    expect(s.lent.map((r) => [r.grant.id, r.left])).toEqual([['g1', 38_000]]);
    expect(s.borrowed).toEqual([]);
    const b = await svc.status(REQ);
    expect(b.borrowed.map((r) => [r.grant.id, r.left])).toEqual([['g1', 38_000]]);
    expect((await svc.status('UNEW')).joined).toBe(false);
  });

  it("reproduces user-flow.md's example", async () => {
    const { svc, store } = await active({ ownerLimit: 2_000_000 });
    await spend(store, OWNER, 640_000);
    await spend(store, OWNER, 12_000, { requester: REQ, grantId: 'g1' });
    expect(await svc.status(OWNER)).toMatchObject({ limit: 2_000_000, used: 640_000, lentOut: 50_000, left: 1_310_000 });
  });

  it('always has Limit - Used - Lent out equal to ownLeft', async () => {
    const { svc, store } = await active({ ownerLimit: 2_000_000 });
    await joinPeople(store, ['UOTHER'], { withKey: false });
    await svc.requestBorrow('UOTHER', { ...borrow, budgetTokens: 30_000 });
    await svc.approve('g2', OWNER);
    await svc.requestBorrow('UOTHER', { ...borrow, budgetTokens: 20_000 });
    await svc.approve('g3', OWNER);
    const steps: [number, string | undefined][] = [
      [100_000, undefined],
      [12_000, 'g1'],
      [30_000, 'g2'],
      [5_000, 'g3'],
      [38_000, 'g1'],
      [7_000, undefined],
    ];
    for (const [counted, grantId] of steps) {
      await spend(store, OWNER, counted, grantId ? { grantId, requester: REQ } : {});
      const s = await svc.status(OWNER);
      expect(s.limit - s.used - s.lentOut).toBe(s.left);
    }
    expect(await svc.status(OWNER)).toMatchObject({ used: 187_000, lentOut: 20_000, left: 1_793_000 });
  });

  async function active(opts: { ownerLimit?: number } = {}) {
    const s = await setup(opts);
    await s.svc.requestBorrow(REQ, borrow);
    await s.svc.approve('g1', OWNER);
    return s;
  }
});

describe('one lender at a time', () => {
  async function active() {
    const s = await setup({ ownerLimit: 1_000_000 });
    await s.svc.requestBorrow(REQ, borrow);
    await s.svc.approve('g1', OWNER);
    return s;
  }

  it('a double-clicked Extend makes one new loan', async () => {
    const { svc, store } = await active();
    const results = await Promise.all([svc.extend('g1', OWNER), svc.extend('g1', OWNER)]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect((await store.listActiveGrants(REQ)).map((g) => g.id)).toEqual(['g2']);
  });

  it('a double-clicked Ask to extend sends one request', async () => {
    const { svc, store, slack } = await active();
    const results = await Promise.all([svc.extend('g1', REQ), svc.extend('g1', REQ)]);
    expect(results.map((r) => r.ok).sort()).toEqual([false, true]);
    expect((await store.listGrantsFor(REQ)).filter((g) => g.status === 'pending')).toHaveLength(1);
    expect(slack.dmsTo(OWNER)).toHaveLength(2);
  });

  it('two requests approved at once cannot both exceed what the lender has left', async () => {
    const { svc, store } = await setup({ ownerLimit: 100_000 });
    await joinPeople(store, ['UOTHER'], { withKey: false });
    await svc.requestBorrow(REQ, { ...borrow, budgetTokens: 60_000 });
    await svc.requestBorrow('UOTHER', { ...borrow, budgetTokens: 60_000 });
    const [a, b] = await Promise.all([svc.approve('g1', OWNER), svc.approve('g2', OWNER)]);
    expect(a.ok).toBe(true);
    expect(b).toEqual({ ok: false, error: 'You only have 40k left this month. Use Edit to lend less.' });
  });

  it('a failed approval does not block the next one', async () => {
    const { svc } = await setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', REQ)).toMatchObject({ ok: false });
    expect(await svc.approve('g1', OWNER)).toMatchObject({ ok: true });
  });
});
