import { describe, expect, it } from 'vitest';
import { FakeNotifier } from '@tokenshare/fakes';
import { MemoryStore } from '@tokenshare/db';
import { FakeSlack } from '@tokenshare/slack';
import { GrantService } from '../src/grants.ts';
import { config, expectNoKeys, joinPeople } from './helpers.ts';

const OWNER = 'UOWNER';
const REQ = 'UREQ';
const borrow = { ownerSlackId: OWNER, provider: 'anthropic' as const, budgetTokens: 500_000, durationSec: 3 * 86400 };

function setup() {
  let t = new Date('2026-12-04T10:00:00Z').getTime();
  let n = 0;
  const store = new MemoryStore();
  const slack = new FakeSlack();
  const notifier = new FakeNotifier();
  const svc = new GrantService({ store, slack, notifier, config, now: () => new Date(t), newId: () => `g${++n}` });
  return { store, slack, notifier, svc, advance: (ms: number) => (t += ms), now: () => new Date(t) };
}

const approvalDmTo = (slack: FakeSlack, user: string) => slack.dmsTo(user).at(-1)?.text;

describe('borrow and approve', () => {
  it('DMs the owner, then on approval activates the loan and DMs the requester', async () => {
    const { svc, store, slack, now } = setup();
    const secrets = await joinPeople(store, [OWNER, REQ]);
    const r = await svc.requestBorrow(REQ, borrow);
    expect(r).toMatchObject({ ok: true, autoApproved: false, grant: { status: 'pending' } });
    expect(slack.dmsTo(OWNER)).toHaveLength(1);
    expect(slack.dmsTo(REQ)).toHaveLength(0);

    const a = await svc.approve('g1', OWNER);
    expect(a).toMatchObject({ ok: true, grant: { status: 'active', budgetTokens: 500_000 } });
    expect((await store.getGrant('g1'))?.expiresAt).toBe(new Date(now().getTime() + 3 * 86400_000).toISOString());
    expect(approvalDmTo(slack, REQ)).toContain('was approved');

    const update = slack.calls.find((c) => c.method === 'update');
    expect(JSON.stringify(update?.blocks)).not.toContain('grant_approve');
    expect((await store.listAudit('g1')).map((e) => e.action)).toEqual(['requested', 'approved']);

    expectNoKeys(slack.calls, secrets);
    expectNoKeys(store.dump(), secrets, { pattern: false });
  });

  it('only the owner can approve, and only once', async () => {
    const { svc, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', REQ)).toEqual({ ok: false, error: 'Only the key owner can approve this request.' });
    const [a, b] = await Promise.all([svc.approve('g1', OWNER), svc.approve('g1', OWNER)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(slack.dmsTo(REQ)).toHaveLength(1);
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already approved.' });
  });

  it('loses cleanly if the grant was decided elsewhere first', async () => {
    const { svc, store, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    const realTransition = store.transitionGrant.bind(store);
    store.transitionGrant = async (id, from, patch) => {
      await realTransition(id, 'pending', { status: 'denied' });
      return realTransition(id, from, patch);
    };
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already denied.' });
    expect(slack.dmsTo(REQ)).toHaveLength(0);
  });

  it('applies edited limits', async () => {
    const { svc, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    const r = await svc.approve('g1', OWNER, { budgetTokens: 100_000, durationSec: 86400 });
    expect(r).toMatchObject({ ok: true, grant: { budgetTokens: 100_000, durationSec: 86400 } });
    expect(slack.dmsTo(REQ)[0]?.text).toContain('edited limits');
    expect(await svc.approve('g1', OWNER, { budgetTokens: 1, durationSec: 1 })).toMatchObject({ ok: false });
  });

  it('rejects edits over the limits', async () => {
    const { svc, store } = setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', OWNER, { budgetTokens: 60_000_000, durationSec: 86400 })).toMatchObject({ ok: false, error: expect.stringContaining('at most') });
    expect((await store.getGrant('g1'))?.status).toBe('pending');
  });

  it('refuses self-borrowing', async () => {
    const { svc } = setup();
    expect(await svc.requestBorrow(OWNER, borrow)).toEqual({ ok: false, error: "You can't borrow your own key." });
  });
});

describe('deny', () => {
  it('marks the grant denied, notifies, and updates the owner DM', async () => {
    const { svc, notifier, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.deny('g1', REQ)).toMatchObject({ ok: false });
    expect(await svc.deny('g1', OWNER)).toMatchObject({ ok: true, grant: { status: 'denied' } });
    expect(notifier.sent).toEqual([{ kind: 'denied', grantId: 'g1' }]);
    expect(slack.calls.at(-1)).toMatchObject({ method: 'update' });
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already denied.' });
  });
});

describe('vacation auto-approve', () => {
  it('approves under the limit without a click and tells the backup approver, not the owner', async () => {
    const { svc, store, slack } = setup();
    await store.putOwnerSettings({ ownerSlackId: OWNER, vacationMode: true, autoApproveLimitTokens: 500_000, backupApproverSlackId: 'UBACK' });
    const r = await svc.requestBorrow(REQ, borrow);
    expect(r).toMatchObject({ ok: true, autoApproved: true, grant: { status: 'active' } });
    expect(slack.dmsTo(OWNER)).toHaveLength(0);
    expect(slack.dmsTo('UBACK')).toHaveLength(1);
    expect(approvalDmTo(slack, REQ)).toContain('auto-approved');
    expect((await store.listAudit('g1')).map((e) => e.action)).toEqual(['requested', 'auto_approved']);
  });

  it('asks the owner when over the limit or not on vacation', async () => {
    const { svc, store, slack } = setup();
    await store.putOwnerSettings({ ownerSlackId: OWNER, vacationMode: true, autoApproveLimitTokens: 100_000 });
    expect(await svc.requestBorrow(REQ, borrow)).toMatchObject({ autoApproved: false });
    await store.putOwnerSettings({ ownerSlackId: OWNER, vacationMode: false, autoApproveLimitTokens: 10_000_000 });
    expect(await svc.requestBorrow(REQ, borrow)).toMatchObject({ autoApproved: false });
    expect(slack.dmsTo(OWNER)).toHaveLength(2);
  });
});

describe('revoke and extend', () => {
  async function active() {
    const s = setup();
    await s.svc.requestBorrow(REQ, borrow);
    await s.svc.approve('g1', OWNER);
    return s;
  }

  it('owner or requester can revoke', async () => {
    const { svc, notifier, store } = await active();
    expect(await svc.revoke('g1', 'USTRANGER')).toMatchObject({ ok: false });
    expect(await svc.revoke('g1', REQ)).toMatchObject({ ok: true, grant: { status: 'revoked' } });
    expect(notifier.sent).toEqual([{ kind: 'revoked', grantId: 'g1' }]);
    expect(await svc.revoke('g1', OWNER)).toEqual({ ok: false, error: 'This key is already revoked.' });
    expect((await store.listAudit('g1')).at(-1)).toMatchObject({ action: 'revoked', detail: { by: 'requester' } });
  });

  it('requester extension goes to the owner; approving it replaces the old loan', async () => {
    const { svc, slack, store } = await active();
    const r = await svc.extend('g1', REQ);
    expect(r).toMatchObject({ ok: true, autoApproved: false, grant: { id: 'g2', status: 'pending', renewsGrantId: 'g1' } });
    expect(JSON.stringify(slack.dmsTo(OWNER).at(-1)?.blocks)).toContain('renew');
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('already waiting') });

    await svc.approve('g2', OWNER);
    expect((await store.getGrant('g1'))?.status).toBe('revoked');
    expect(await store.getGrant('g2')).toMatchObject({ status: 'active' });
    expect(approvalDmTo(slack, REQ)).toContain('renewal');
    expect((await store.listAudit('g1')).at(-1)).toMatchObject({ action: 'renewed', detail: { replacedBy: 'g2' } });
  });

  it('owner extension approves immediately', async () => {
    const { svc, store } = await active();
    expect(await svc.extend('g1', OWNER)).toMatchObject({ ok: true, grant: { id: 'g2', status: 'active' } });
    expect((await store.getGrant('g1'))?.status).toBe('revoked');
  });

  it('cannot extend an expired key', async () => {
    const { svc, advance } = await active();
    advance(4 * 86400_000);
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('Only an active key') });
  });
});
