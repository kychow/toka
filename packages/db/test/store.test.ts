import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { describe, expect, it } from 'vitest';
import {
  JOIN_CODE_TTL_MS,
  MemoryStore,
  PgStore,
  choosePayer,
  countTokens,
  decryptSecret,
  encryptSecret,
  isActiveLoan,
  loanLeft,
  migrate,
  monthStart,
  newJoinCode,
  newTokaKey,
  nextMonthStart,
  openStore,
  ownLeft,
  sha256Hex,
  type GrantRecord,
  type Person,
  type Store,
  type UsageRow,
} from '../src/index.ts';

const NOW = new Date('2026-12-04T10:00:00Z');
const SECRET = 'a'.repeat(64);
const KEY_ENC = encryptSecret('mock-test-key', SECRET);

const grant = (over: Partial<GrantRecord> = {}): GrantRecord => ({
  id: 'g1',
  ownerSlackId: 'UOWNER',
  requesterSlackId: 'UREQ',
  provider: 'anthropic',
  budgetTokens: 500_000,
  durationSec: 3 * 86400,
  expiresAt: '2026-12-07T00:00:00.000Z',
  status: 'pending',
  createdAt: '2026-12-04T00:00:00.000Z',
  ...over,
});

const person = (slackId: string, over: Partial<Person> = {}): Person => ({
  slackId,
  tokaKeyHash: sha256Hex(`toka_${slackId}`),
  anthropicKeyEnc: KEY_ENC,
  monthlyLimit: 1_000_000,
  joinedAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...over,
});

const borrowOnly = (slackId: string): Person => {
  const { anthropicKeyEnc: _, ...rest } = person(slackId);
  return rest;
};

const usage = (over: Partial<UsageRow> = {}): UsageRow => ({
  at: NOW.toISOString(),
  requesterSlackId: 'UREQ',
  payerSlackId: 'UREQ',
  model: 'claude-sonnet-5-5',
  input: 0,
  output: 0,
  cacheWrite: 0,
  cacheRead: 0,
  counted: 0,
  ...over,
});

const stores: [string, () => Promise<Store>][] = [
  ['MemoryStore', async () => new MemoryStore()],
  [
    'PgStore (PGlite)',
    async () => {
      const db = new PGlite();
      await migrate(db);
      await migrate(db);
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
    const active = await s.transitionGrant('g1', 'pending', { status: 'active', budgetTokens: 10 });
    expect(active).toMatchObject({ status: 'active', budgetTokens: 10 });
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

  it('appends audit entries', async () => {
    const s = await make();
    await s.createGrant(grant());
    await s.audit({ actorSlackId: 'UREQ', action: 'requested', grantId: 'g1', detail: { budgetTokens: 5 } });
    await s.audit({ actorSlackId: 'UOWNER', action: 'approved', grantId: 'g1' });
    const log = await s.listAudit('g1');
    expect(log.map((e) => e.action)).toEqual(['requested', 'approved']);
    expect(log[0]?.detail).toEqual({ budgetTokens: 5 });
  });

  describe('people', () => {
    it('upserts by slack id and finds by key hash', async () => {
      const s = await make();
      expect(await s.getPerson('UA')).toBeNull();
      await s.upsertPerson(person('UA'));
      expect(await s.getPerson('UA')).toEqual(person('UA'));
      expect(await s.getPersonByKeyHash(sha256Hex('toka_UA'))).toEqual(person('UA'));

      const updated = person('UA', { tokaKeyHash: sha256Hex('toka_new'), monthlyLimit: 5, updatedAt: '2026-12-02T00:00:00.000Z' });
      await s.upsertPerson(updated);
      expect(await s.getPerson('UA')).toEqual(updated);
      expect(await s.getPersonByKeyHash(sha256Hex('toka_UA'))).toBeNull();
      expect(await s.getPersonByKeyHash(sha256Hex('toka_new'))).toEqual(updated);
    });

    it('stores a borrow-only person without an Anthropic key', async () => {
      const s = await make();
      const noKey = borrowOnly('UB');
      await s.upsertPerson(noKey);
      expect(await s.getPerson('UB')).toEqual(noKey);
      await s.upsertPerson(person('UB'));
      await s.upsertPerson(noKey);
      expect((await s.getPerson('UB'))?.anthropicKeyEnc).toBeUndefined();
    });

    it('refuses a Toka key hash that belongs to someone else', async () => {
      const s = await make();
      await s.upsertPerson(person('UA'));
      await expect(s.upsertPerson(person('UB', { tokaKeyHash: sha256Hex('toka_UA') }))).rejects.toThrow();
    });
  });

  describe('join codes', () => {
    const code = { codeHash: sha256Hex('code1'), slackId: 'UA', expiresAt: new Date(NOW.getTime() + JOIN_CODE_TTL_MS).toISOString() };

    it('peeks without using, then is usable once', async () => {
      const s = await make();
      await s.insertJoinCode(code);
      expect(await s.peekJoinCode(code.codeHash, NOW)).toEqual(code);
      expect(await s.peekJoinCode(code.codeHash, NOW)).toEqual(code);
      expect(await s.useJoinCode(code.codeHash, NOW)).toEqual({ ...code, usedAt: NOW.toISOString() });
      expect(await s.useJoinCode(code.codeHash, NOW)).toBeNull();
      expect(await s.peekJoinCode(code.codeHash, NOW)).toBeNull();
      expect(await s.peekJoinCode(sha256Hex('unknown'), NOW)).toBeNull();
      expect(await s.useJoinCode(sha256Hex('unknown'), NOW)).toBeNull();
    });

    it('expires after its TTL', async () => {
      const s = await make();
      await s.insertJoinCode(code);
      const later = new Date(NOW.getTime() + JOIN_CODE_TTL_MS);
      expect(await s.peekJoinCode(code.codeHash, later)).toBeNull();
      expect(await s.useJoinCode(code.codeHash, later)).toBeNull();
      expect(await s.useJoinCode(code.codeHash, new Date(later.getTime() - 1))).not.toBeNull();
    });

    it('lets only one of two concurrent uses win', async () => {
      const s = await make();
      await s.insertJoinCode(code);
      const results = await Promise.all([s.useJoinCode(code.codeHash, NOW), s.useJoinCode(code.codeHash, NOW)]);
      expect(results.filter(Boolean)).toHaveLength(1);
    });
  });

  describe('usage', () => {
    it('sums counted tokens by payer within [from, to) in UTC months', async () => {
      const s = await make();
      await s.recordUsage(usage({ at: '2026-11-30T23:59:59.999Z', counted: 1 }));
      await s.recordUsage(usage({ at: '2026-12-01T00:00:00.000Z', counted: 10 }));
      await s.recordUsage(usage({ at: '2026-12-31T23:59:59.999Z', counted: 100 }));
      await s.recordUsage(usage({ at: '2027-01-01T00:00:00.000Z', counted: 1000 }));
      await s.recordUsage(usage({ at: '2026-12-15T00:00:00.000Z', payerSlackId: 'UOTHER', counted: 10_000 }));
      expect(await s.sumCountedByPayer('UREQ', monthStart(NOW), nextMonthStart(NOW))).toBe(110);
      expect(await s.sumCountedByPayer('UREQ', new Date('2026-11-01T00:00:00Z'), new Date('2026-12-01T00:00:00Z'))).toBe(1);
      expect(await s.sumCountedByPayer('UNOBODY', monthStart(NOW), nextMonthStart(NOW))).toBe(0);
    });

    it('sums counted tokens by grant', async () => {
      const s = await make();
      await s.createGrant(grant());
      await s.createGrant(grant({ id: 'g2' }));
      await s.recordUsage(usage({ grantId: 'g1', payerSlackId: 'UOWNER', counted: 7 }));
      await s.recordUsage(usage({ grantId: 'g1', payerSlackId: 'UOWNER', counted: 8 }));
      await s.recordUsage(usage({ grantId: 'g2', payerSlackId: 'UOWNER', counted: 100 }));
      await s.recordUsage(usage({ counted: 1000 }));
      expect(await s.sumCountedByGrant('g1')).toBe(15);
      expect(await s.sumCountedByGrant('g3')).toBe(0);
    });

    it('lists the latest usage rows where the person is requester or payer', async () => {
      const s = await make();
      await s.createGrant(grant());
      const lent = usage({ at: '2026-12-02T00:00:00.000Z', grantId: 'g1', payerSlackId: 'UOWNER', counted: 7 });
      const own = usage({ at: '2026-12-03T00:00:00.000Z', counted: 5 });
      const latest = usage({ at: '2026-12-04T00:00:00.000Z', counted: 9 });
      await s.recordUsage(usage({ at: '2026-12-01T00:00:00.000Z', counted: 1 }));
      await s.recordUsage(lent);
      await s.recordUsage(latest);
      await s.recordUsage(own);
      await s.recordUsage(usage({ requesterSlackId: 'UOTHER', payerSlackId: 'UOTHER', counted: 100 }));
      expect(await s.listUsage('UREQ', 3)).toEqual([latest, own, lent]);
      expect(await s.listUsage('UOWNER', 10)).toEqual([lent]);
      expect(await s.listUsage('UNOBODY', 10)).toEqual([]);
    });
  });

  describe('accounting', () => {
    const active = (over: Partial<GrantRecord>) => grant({ status: 'active', ...over });

    it('computes loanLeft and isActiveLoan', async () => {
      const s = await make();
      const g = active({ budgetTokens: 100 });
      await s.createGrant(g);
      expect(await loanLeft(s, g)).toBe(100);
      expect(await isActiveLoan(s, g, NOW)).toBe(true);
      expect(await isActiveLoan(s, g, new Date(g.expiresAt))).toBe(false);
      expect(await isActiveLoan(s, { ...g, status: 'revoked' }, NOW)).toBe(false);
      await s.recordUsage(usage({ grantId: 'g1', payerSlackId: 'UOWNER', counted: 60 }));
      expect(await loanLeft(s, g)).toBe(40);
      await s.recordUsage(usage({ grantId: 'g1', payerSlackId: 'UOWNER', counted: 60 }));
      expect(await loanLeft(s, g)).toBe(0);
      expect(await isActiveLoan(s, g, NOW)).toBe(false);
    });

    it('ownLeft subtracts this month’s spending and what active loans still reserve', async () => {
      const s = await make();
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(0);
      await s.upsertPerson(person('UOWNER', { monthlyLimit: 1000 }));
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(1000);

      await s.recordUsage(usage({ at: '2026-11-30T12:00:00Z', payerSlackId: 'UOWNER', counted: 500 }));
      await s.recordUsage(usage({ payerSlackId: 'UOWNER', counted: 50 }));
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(950);

      await s.createGrant(active({ id: 'live', budgetTokens: 300 }));
      await s.createGrant(active({ id: 'expired', budgetTokens: 1, expiresAt: '2026-12-01T00:00:00.000Z' }));
      await s.createGrant(active({ id: 'revoked', budgetTokens: 1, status: 'revoked' }));
      await s.createGrant(grant({ id: 'pending', budgetTokens: 1 }));
      await s.createGrant(active({ id: 'borrowed', ownerSlackId: 'UOTHER', requesterSlackId: 'UOWNER', budgetTokens: 1 }));
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(650);

      await s.recordUsage(usage({ grantId: 'live', payerSlackId: 'UOWNER', counted: 100 }));
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(650);
      expect(await ownLeft(s, 'UOWNER', new Date('2027-01-01T00:00:00Z'))).toBe(1000);
    });

    it('ownLeft never goes below 0', async () => {
      const s = await make();
      await s.upsertPerson(person('UOWNER', { monthlyLimit: 10 }));
      await s.recordUsage(usage({ payerSlackId: 'UOWNER', counted: 50 }));
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(0);
    });

    it('choosePayer picks self while own tokens last', async () => {
      const s = await make();
      expect(await choosePayer(s, 'UREQ', NOW)).toBeNull();
      await s.upsertPerson(person('UREQ', { monthlyLimit: 100 }));
      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'UREQ' });
      await s.recordUsage(usage({ counted: 100 }));
      expect(await choosePayer(s, 'UREQ', NOW)).toBeNull();
    });

    it('choosePayer falls back to the earliest-expiring active loan', async () => {
      const s = await make();
      await s.upsertPerson(borrowOnly('UREQ'));
      await s.upsertPerson(person('ULATE'));
      await s.upsertPerson(person('USOON'));
      await s.upsertPerson(person('UGONE'));
      await s.upsertPerson(person('UREVOKED'));
      await s.upsertPerson(person('UUSED'));
      await s.createGrant(active({ id: 'late', ownerSlackId: 'ULATE', expiresAt: '2026-12-10T00:00:00.000Z' }));
      await s.createGrant(active({ id: 'soon', ownerSlackId: 'USOON', expiresAt: '2026-12-06T00:00:00.000Z' }));
      await s.createGrant(active({ id: 'gone', ownerSlackId: 'UGONE', expiresAt: '2026-12-04T09:00:00.000Z' }));
      await s.createGrant(active({ id: 'revoked', ownerSlackId: 'UREVOKED', status: 'revoked', expiresAt: '2026-12-05T00:00:00.000Z' }));
      await s.createGrant(active({ id: 'used', ownerSlackId: 'UUSED', budgetTokens: 10, expiresAt: '2026-12-05T00:00:00.000Z' }));
      await s.recordUsage(usage({ grantId: 'used', payerSlackId: 'UUSED', counted: 10 }));

      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'USOON', grantId: 'soon' });
      await s.transitionGrant('soon', 'active', { status: 'revoked' });
      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'ULATE', grantId: 'late' });
      expect(await choosePayer(s, 'UREQ', new Date('2026-12-10T00:00:00Z'))).toBeNull();
    });

    it('choosePayer uses a loan when the borrower has a key but no tokens left', async () => {
      const s = await make();
      await s.upsertPerson(person('UREQ', { monthlyLimit: 10 }));
      await s.upsertPerson(person('UOWNER'));
      await s.recordUsage(usage({ counted: 10 }));
      await s.createGrant(active({}));
      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'UOWNER', grantId: 'g1' });
    });

    it('lists every active grant and keeps accounting right past 100 newer grants', async () => {
      const s = await make();
      await s.upsertPerson(person('UOWNER', { monthlyLimit: 100_000 }));
      await s.upsertPerson(borrowOnly('UREQ'));
      await s.createGrant(active({ id: 'old', budgetTokens: 72_000, createdAt: '2026-11-01T00:00:00.000Z' }));
      for (let i = 0; i < 105; i++) {
        await s.createGrant(grant({ id: `p${i}`, createdAt: new Date(Date.UTC(2026, 11, 2, 0, i)).toISOString() }));
      }
      expect((await s.listGrantsFor('UOWNER')).map((g) => g.id)).not.toContain('old');
      expect((await s.listActiveGrants('UOWNER')).map((g) => g.id)).toEqual(['old']);
      expect((await s.listActiveGrants('UREQ')).map((g) => g.id)).toEqual(['old']);
      expect(await ownLeft(s, 'UOWNER', NOW)).toBe(28_000);
      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'UOWNER', grantId: 'old' });
    });

    it('choosePayer skips a lender who no longer has a key', async () => {
      const s = await make();
      await s.upsertPerson(borrowOnly('USOON'));
      await s.upsertPerson(person('ULATE'));
      await s.createGrant(active({ id: 'soon', ownerSlackId: 'USOON', expiresAt: '2026-12-05T00:00:00.000Z' }));
      await s.createGrant(active({ id: 'late', ownerSlackId: 'ULATE', expiresAt: '2026-12-06T00:00:00.000Z' }));
      expect(await choosePayer(s, 'UREQ', NOW)).toEqual({ payerSlackId: 'ULATE', grantId: 'late' });
      await s.upsertPerson(borrowOnly('ULATE'));
      expect(await choosePayer(s, 'UREQ', NOW)).toBeNull();
    });
  });
});

describe('countTokens', () => {
  it('counts cache reads at 1/20th, rounded up', () => {
    expect(countTokens({ input: 0, output: 0, cacheWrite: 0, cacheRead: 40_000 })).toBe(2000);
    expect(countTokens({ input: 10, output: 20, cacheWrite: 30, cacheRead: 1 })).toBe(61);
    expect(countTokens({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 })).toBe(0);
  });
});

describe('months', () => {
  it('uses UTC calendar months', () => {
    const lateNightNyc = new Date('2027-01-01T03:00:00Z');
    expect(monthStart(lateNightNyc).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(nextMonthStart(new Date('2026-12-31T23:59:59Z')).toISOString()).toBe('2027-01-01T00:00:00.000Z');
  });
});

describe('crypto', () => {
  it('round-trips a secret, and a wrong secret fails', () => {
    const enc = encryptSecret('mock-anthropic-key-123', SECRET);
    expect(enc).not.toContain('mock-anthropic-key-123');
    expect(encryptSecret('mock-anthropic-key-123', SECRET)).not.toBe(enc);
    expect(decryptSecret(enc, SECRET)).toBe('mock-anthropic-key-123');
    expect(() => decryptSecret(enc, 'b'.repeat(64))).toThrow();
    expect(() => decryptSecret(enc.slice(0, -2) + (enc.endsWith('A') ? 'BB' : 'AA'), SECRET)).toThrow();
    expect(() => encryptSecret('x', 'short')).toThrow('TOKA_SECRET');
    const [format, iv, tag, ciphertext] = enc.split('.');
    const shortTag = Buffer.from(tag!, 'base64url').subarray(0, 4).toString('base64url');
    expect(() => decryptSecret([format, iv, shortTag, ciphertext].join('.'), SECRET)).toThrow('not an encrypted secret');
  });

  it('makes Toka keys and join codes', () => {
    expect(newTokaKey()).toMatch(/^toka_[0-9a-f]{64}$/);
    expect(newTokaKey()).not.toBe(newTokaKey());
    expect(newJoinCode()).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
});

describe('migrate', () => {
  it('refuses a database that has the old tokenshare schema', async () => {
    const db = new PGlite();
    await db.exec("CREATE SCHEMA ts; CREATE TABLE ts.migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now()); INSERT INTO ts.migrations (name) VALUES ('001_init.sql');");
    await expect(migrate(db)).rejects.toThrow('database has the old tokenshare schema; drop schema ts and restart');
    await db.close();
  });
});

describe('openStore', () => {
  it('persists PGlite data on disk across reopen', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'toka-db-'));
    try {
      const a = await openStore({ dataDir });
      await a.store.upsertPerson(person('UA'));
      await a.close();
      const b = await openStore({ dataDir });
      expect(await b.store.getPerson('UA')).toEqual(person('UA'));
      await b.close();
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
