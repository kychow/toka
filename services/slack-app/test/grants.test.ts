import { describe, expect, it } from 'vitest';
import { FakeKeyService, FakeNotifier } from '@tokenshare/fakes';
import { MemoryStore, redeemReveal } from '@tokenshare/db';
import { FakeSlack } from '@tokenshare/slack';
import { GrantService } from '../src/grants.ts';
import { config, expectNoKeys, LOGIN_CODE } from './helpers.ts';

const OWNER = 'UOWNER';
const REQ = 'UREQ';
const borrow = { ownerSlackId: OWNER, provider: 'anthropic' as const, budgetTokens: 500_000, durationSec: 3 * 86400 };

function setup() {
  let t = new Date('2026-12-04T10:00:00Z').getTime();
  let n = 0;
  const store = new MemoryStore();
  const keys = new FakeKeyService();
  const slack = new FakeSlack();
  const notifier = new FakeNotifier();
  const svc = new GrantService({ store, keys, slack, notifier, config, now: () => new Date(t), newId: () => `g${++n}` });
  return { store, keys, slack, notifier, svc, advance: (ms: number) => (t += ms), now: () => new Date(t) };
}

const loginCodeIn = (slack: FakeSlack, user: string) => {
  const dm = slack.dmsTo(user).at(-1);
  return dm ? LOGIN_CODE.exec(JSON.stringify(dm.blocks))?.[1] : undefined;
};

describe('borrow and approve', () => {
  it('DMs the owner, then on approval mints a key and DMs the requester a one-time code', async () => {
    const { svc, store, keys, slack, now } = setup();
    const r = await svc.requestBorrow(REQ, borrow);
    expect(r).toMatchObject({ ok: true, autoApproved: false, grant: { status: 'pending' } });
    expect(slack.dmsTo(OWNER)).toHaveLength(1);
    expect(slack.dmsTo(REQ)).toHaveLength(0);
    expect(keys.minted).toHaveLength(0);

    const a = await svc.approve('g1', OWNER);
    expect(a).toMatchObject({ ok: true, grant: { status: 'active', litellmKeyId: 'key_1' } });
    expect(keys.minted[0]?.grant).toMatchObject({ id: 'g1', budgetTokens: 500_000, models: config.defaultModels.anthropic, status: 'active' });
    // Expiry counts from approval.
    expect((await store.getGrant('g1'))?.expiresAt).toBe(new Date(now().getTime() + 3 * 86400_000).toISOString());

    const code = loginCodeIn(slack, REQ);
    expect(code).toBeDefined();
    expect(await redeemReveal(store, code!, now())).toEqual({ grantId: 'g1', plaintext: keys.minted[0]!.plaintext });
    expect(await redeemReveal(store, code!, now())).toBeNull();

    // The owner's approval DM was replaced so its buttons are gone.
    const update = slack.calls.find((c) => c.method === 'update');
    expect(JSON.stringify(update?.blocks)).not.toContain('grant_approve');
    expect((await store.listAudit('g1')).map((e) => e.action)).toEqual(['requested', 'approved']);

    expectNoKeys(slack.calls, keys);
    expectNoKeys(store.dump(), keys);
  });

  it('only the owner can approve, and only once', async () => {
    const { svc, keys } = setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.approve('g1', REQ)).toEqual({ ok: false, error: 'Only the key owner can approve this request.' });
    const [a, b] = await Promise.all([svc.approve('g1', OWNER), svc.approve('g1', OWNER)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect(keys.minted).toHaveLength(1);
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already approved.' });
  });

  it("revokes the fresh key if the grant was decided while minting", async () => {
    const { svc, keys, store } = setup();
    await svc.requestBorrow(REQ, borrow);
    const realMint = keys.mint.bind(keys);
    keys.mint = async (g) => {
      const m = await realMint(g);
      await store.transitionGrant('g1', 'pending', { status: 'denied' }); // another process denied it
      return m;
    };
    expect(await svc.approve('g1', OWNER)).toEqual({ ok: false, error: 'This request was already denied.' });
    expect(keys.revoked).toEqual(['key_1']);
  });

  it('applies edited limits', async () => {
    const { svc, keys, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    const r = await svc.approve('g1', OWNER, { budgetTokens: 100_000, durationSec: 86400, models: ['claude-haiku-5-5'] });
    expect(r).toMatchObject({ ok: true, grant: { budgetTokens: 100_000, durationSec: 86400, models: ['claude-haiku-5-5'] } });
    expect(keys.minted[0]?.grant).toMatchObject({ budgetTokens: 100_000, models: ['claude-haiku-5-5'] });
    expect(slack.dmsTo(REQ)[0]?.text).toContain('edited limits');
    expect(await svc.approve('g1', OWNER, { budgetTokens: 1, durationSec: 1, models: [] })).toMatchObject({ ok: false });
  });

  it('keeps the request pending when minting fails', async () => {
    const { svc, keys, store, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    keys.failNextMint = true;
    expect(await svc.approve('g1', OWNER)).toMatchObject({ ok: false, error: expect.stringContaining("Couldn't create the key") });
    expect((await store.getGrant('g1'))?.status).toBe('pending');
    expect(slack.dmsTo(REQ)).toHaveLength(0);
    expect(await svc.approve('g1', OWNER)).toMatchObject({ ok: true });
  });

  it('refuses self-borrowing', async () => {
    const { svc } = setup();
    expect(await svc.requestBorrow(OWNER, borrow)).toEqual({ ok: false, error: "You can't borrow your own key." });
  });
});

describe('deny', () => {
  it('marks the grant denied, notifies, and updates the owner DM', async () => {
    const { svc, notifier, keys, slack } = setup();
    await svc.requestBorrow(REQ, borrow);
    expect(await svc.deny('g1', REQ)).toMatchObject({ ok: false });
    expect(await svc.deny('g1', OWNER)).toMatchObject({ ok: true, grant: { status: 'denied' } });
    expect(notifier.sent).toEqual([{ kind: 'denied', grantId: 'g1' }]);
    expect(keys.minted).toHaveLength(0);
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
    expect(loginCodeIn(slack, REQ)).toBeDefined();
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

  it('owner or requester can revoke; the key dies first', async () => {
    const { svc, keys, notifier, store } = await active();
    expect(await svc.revoke('g1', 'USTRANGER')).toMatchObject({ ok: false });
    expect(await svc.revoke('g1', REQ)).toMatchObject({ ok: true, grant: { status: 'revoked' } });
    expect(keys.revoked).toEqual(['key_1']);
    expect(notifier.sent).toEqual([{ kind: 'revoked', grantId: 'g1' }]);
    expect(await svc.revoke('g1', OWNER)).toEqual({ ok: false, error: 'This key is already revoked.' });
    expect((await store.listAudit('g1')).at(-1)).toMatchObject({ action: 'revoked', detail: { by: 'requester' } });
  });

  it('requester extension goes to the owner; approving it swaps keys', async () => {
    const { svc, keys, slack, store } = await active();
    const r = await svc.extend('g1', REQ);
    expect(r).toMatchObject({ ok: true, autoApproved: false, grant: { id: 'g2', status: 'pending', renewsGrantId: 'g1' } });
    expect(JSON.stringify(slack.dmsTo(OWNER).at(-1)?.blocks)).toContain('renew');
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('already waiting') });

    await svc.approve('g2', OWNER);
    expect(keys.revoked).toEqual(['key_1']);
    expect((await store.getGrant('g1'))?.status).toBe('revoked');
    expect((await store.getGrant('g2'))).toMatchObject({ status: 'active', litellmKeyId: 'key_2' });
    expect(loginCodeIn(slack, REQ)).toBeDefined();
    expectNoKeys(slack.calls, keys);
  });

  it('owner extension approves immediately', async () => {
    const { svc, keys } = await active();
    expect(await svc.extend('g1', OWNER)).toMatchObject({ ok: true, grant: { id: 'g2', status: 'active' } });
    expect(keys.minted).toHaveLength(2);
    expect(keys.revoked).toEqual(['key_1']);
  });

  it('cannot extend an expired key', async () => {
    const { svc, advance } = await active();
    advance(4 * 86400_000);
    expect(await svc.extend('g1', REQ)).toMatchObject({ ok: false, error: expect.stringContaining('Only an active key') });
  });
});
