import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import { MemoryStore, PgStore, createReveal, migrate, redeemReveal, type GrantRecord, type Store } from '../src/index.ts';

const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
  id: 'g1',
  ownerSlackId: 'UOWNER',
  requesterSlackId: 'UREQ',
  provider: 'anthropic',
  models: ['claude-sonnet-5-5'],
  budgetTokens: 500_000,
  durationSec: 3 * 86400,
  expiresAt: '2026-12-07T00:00:00.000Z',
  status: 'pending',
  createdAt: '2026-12-04T00:00:00.000Z',
  ...over,
});

const stores: [string, () => Promise<Store>][] = [
  ['MemoryStore', async () => new MemoryStore()],
  [
    'PgStore (PGlite)',
    async () => {
      const db = new PGlite();
      await migrate(db);
      await migrate(db); // idempotent
      return new PgStore(db);
    },
  ],
];

describe.each(stores)('%s', (_name, make) => {
  it('round-trips a grant', async () => {
    const s = await make();
    await s.createGrant(grant());
    expect(await s.getGrant('g1')).toEqual(grant());
    expect(await s.getGrant('nope')).toBeNull();
  });

  it('transitions only from the expected status', async () => {
    const s = await make();
    await s.createGrant(grant());
    const active = await s.transitionGrant('g1', 'pending', { status: 'active', litellmKeyId: 'k1', models: ['a', 'b'], budgetTokens: 10 });
    expect(active).toMatchObject({ status: 'active', litellmKeyId: 'k1', models: ['a', 'b'], budgetTokens: 10 });
    expect(await s.transitionGrant('g1', 'pending', { status: 'denied' })).toBeNull();
    expect((await s.getGrant('g1'))?.status).toBe('active');
  });

  it('stores the owner message and lists grants newest first for either party', async () => {
    const s = await make();
    await s.createGrant(grant());
    await s.createGrant(grant({ id: 'g2', createdAt: '2026-12-05T00:00:00.000Z', renewsGrantId: 'g1' }));
    await s.createGrant(grant({ id: 'g3', ownerSlackId: 'UOTHER', requesterSlackId: 'UOTHER2' }));
    await s.setOwnerMessage('g1', { channel: 'D1', ts: '1.2' });
    expect((await s.getGrant('g1'))?.ownerMessage).toEqual({ channel: 'D1', ts: '1.2' });
    expect((await s.listGrantsFor('UREQ')).map((g) => g.id)).toEqual(['g2', 'g1']);
    expect((await s.listGrantsFor('UOWNER')).map((g) => g.id)).toEqual(['g2', 'g1']);
    expect((await s.getGrant('g2'))?.renewsGrantId).toBe('g1');
  });

  it('defaults and upserts owner settings', async () => {
    const s = await make();
    expect(await s.getOwnerSettings('UOWNER')).toEqual({ ownerSlackId: 'UOWNER', vacationMode: false, autoApproveLimitTokens: 0 });
    await s.putOwnerSettings({ ownerSlackId: 'UOWNER', vacationMode: true, autoApproveLimitTokens: 100_000, backupApproverSlackId: 'UBACK' });
    await s.putOwnerSettings({ ownerSlackId: 'UOWNER', vacationMode: true, autoApproveLimitTokens: 200_000, backupApproverSlackId: 'UBACK' });
    expect(await s.getOwnerSettings('UOWNER')).toEqual({ ownerSlackId: 'UOWNER', vacationMode: true, autoApproveLimitTokens: 200_000, backupApproverSlackId: 'UBACK' });
  });

  it('redeems a reveal once, and not after 15 minutes', async () => {
    const s = await make();
    await s.createGrant(grant());
    const now = new Date('2026-12-04T10:00:00Z');
    const a = createReveal('g1', 'sk-secret-key-123', now);
    const b = createReveal('g1', 'sk-secret-key-456', now);
    await s.insertReveal(a.record);
    await s.insertReveal(b.record);
    expect(JSON.stringify([a.record, b.record])).not.toContain('sk-secret');

    expect(await redeemReveal(s, a.token, now)).toEqual({ grantId: 'g1', plaintext: 'sk-secret-key-123' });
    expect(await redeemReveal(s, a.token, now)).toBeNull();
    expect(await redeemReveal(s, b.token, new Date(now.getTime() + 15 * 60 * 1000))).toBeNull();
    expect(await redeemReveal(s, 'tsr_' + '0'.repeat(64), now)).toBeNull();
    expect(await redeemReveal(s, 'garbage', now)).toBeNull();
  });

  it('appends audit entries', async () => {
    const s = await make();
    await s.createGrant(grant());
    await s.audit({ actorSlackId: 'UREQ', action: 'requested', grantId: 'g1', detail: { budgetTokens: 5 } });
    await s.audit({ actorSlackId: 'UOWNER', action: 'approved', grantId: 'g1' });
    const log = await s.listAudit('g1');
    expect(log.map((e) => e.action)).toEqual(['requested', 'approved']);
    expect(log[0]?.detail).toEqual({ budgetTokens: 5 });
  });
});
