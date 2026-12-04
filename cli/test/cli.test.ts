import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run, type Io } from '../src/main.ts';
import { MacKeychain, type Runner } from '../src/secrets.ts';

const CODE = 'tsr_' + 'ab'.repeat(32);
const KEY = 'sk-borrowedfake0123456789';
const NOW = new Date('2026-12-04T21:30:00Z');
const EXPIRES = '2026-12-07T21:25:00.000Z';

let server: Server;
let base = '';
let unused = new Set<string>();
let provider: 'anthropic' | 'openai' = 'anthropic';
let redeemCalls = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      redeemCalls++;
      res.setHeader('content-type', 'application/json');
      const { code } = JSON.parse(raw) as { code: string };
      if (req.url !== '/cli/redeem' || !unused.delete(code)) {
        res.statusCode = 410;
        return res.end(JSON.stringify({ error: 'code_invalid_used_or_expired' }));
      }
      res.end(JSON.stringify({ grantId: 'g7', provider, models: ['claude-sonnet-5-5'], budgetTokens: 500_000, expiresAt: EXPIRES, baseUrl: 'http://gateway.test:4000', key: KEY }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'tokenshare-'));
  unused = new Set([CODE]);
  provider = 'anthropic';
  redeemCalls = 0;
});

function io(over: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: { TOKENSHARE_HOME: home, TOKENSHARE_SECRET_STORE: 'file', TOKENSHARE_SERVER: base },
    platform: 'linux',
    fetch: globalThis.fetch,
    run: () => ({ status: null, stdout: '' }),
    now: () => NOW,
    ...over,
  };
  return { io: value, out, err, all: () => [...out, ...err].join('\n') };
}

describe('tokenshare login', () => {
  it('redeems the code, saves the key privately and prints export lines without the key', async () => {
    const t = io();
    expect(await run(['login', '--code', CODE], t.io)).toBe(0);
    expect(t.out).toEqual(['export ANTHROPIC_BASE_URL=http://gateway.test:4000', 'export ANTHROPIC_API_KEY="$(tokenshare key anthropic)"']);
    expect(t.all()).not.toContain(KEY);
    expect(t.all()).toMatch(/500k tokens/);

    expect(statSync(home).mode & 0o777).toBe(0o700);
    const secrets = join(home, 'secrets.json');
    expect(statSync(secrets).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(secrets, 'utf8'))).toEqual({ anthropic: KEY });
    expect(readFileSync(join(home, 'borrowed.json'), 'utf8')).not.toContain(KEY);
  });

  it('a redeemed code cannot be redeemed twice', async () => {
    expect(await run(['login', '--code', CODE], io().io)).toBe(0);
    const t = io();
    expect(await run(['login', '--code', CODE], t.io)).toBe(1);
    expect(t.err.join('\n')).toMatch(/already used/);
    expect(t.out).toEqual([]);
  });

  it('rejects a malformed code without calling the server', async () => {
    const t = io();
    expect(await run(['login', '--code', 'tsr_nope'], t.io)).toBe(2);
    expect(redeemCalls).toBe(0);
  });

  it('refuses plain http to anything but localhost', async () => {
    const t = io();
    expect(await run(['login', '--code', CODE, '--server', 'http://tokenshare.example.com'], t.io)).toBe(2);
    expect(t.err.join('\n')).toMatch(/use https:\/\//);
    expect(redeemCalls).toBe(0);
  });

  it('does not echo a corrupted secrets file', async () => {
    await run(['login', '--code', CODE], io().io);
    writeFileSync(join(home, 'secrets.json'), `{"anthropic": "${KEY}"`);
    const t = io();
    expect(await run(['key'], t.io)).toBe(1);
    expect(t.all()).not.toContain(KEY);
    expect(t.err.join('\n')).toMatch(/unreadable/);
  });

  it('explains when the server is unreachable', async () => {
    const t = io();
    expect(await run(['login', '--code', CODE, '--server', 'http://127.0.0.1:1'], t.io)).toBe(1);
    expect(t.err.join('\n')).toMatch(/Couldn't reach the tokenshare server at http:\/\/127\.0\.0\.1:1/);
  });

  it('uses OPENAI_* names for an OpenAI grant', async () => {
    provider = 'openai';
    const t = io();
    expect(await run(['login', '--code', CODE], t.io)).toBe(0);
    expect(t.out).toEqual(['export OPENAI_BASE_URL=http://gateway.test:4000', 'export OPENAI_API_KEY="$(tokenshare key openai)"']);
  });
});

describe('tokenshare key, status, logout', () => {
  it('key prints only the key, status never shows it, logout forgets it', async () => {
    await run(['login', '--code', CODE], io().io);

    const k = io();
    expect(await run(['key'], k.io)).toBe(0);
    expect(k.out).toEqual([KEY]);
    expect(k.err).toEqual([]);

    const s = io();
    expect(await run(['status'], s.io)).toBe(0);
    expect(s.all()).toMatch(/anthropic: 500k tokens/);
    expect(s.all()).not.toContain(KEY);

    expect(await run(['logout', 'anthropic'], io().io)).toBe(0);
    const gone = io();
    expect(await run(['key'], gone.io)).toBe(1);
    expect(JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))).toEqual({});
  });

  it('key refuses after the grant expires', async () => {
    await run(['login', '--code', CODE], io().io);
    const t = io({ now: () => new Date('2026-12-08T00:00:00Z') });
    expect(await run(['key'], t.io)).toBe(1);
    expect(t.out).toEqual([]);
    expect(t.err.join('\n')).toMatch(/expired/);
  });
});

describe('keyring', () => {
  function fakeSecurity() {
    const items = new Map<string, string>();
    const calls: { args: string[]; input?: string }[] = [];
    const runner: Runner = (cmd, args, input) => {
      calls.push({ args, ...(input ? { input } : {}) });
      if (cmd !== 'security') return { status: null, stdout: '' };
      if (args[0] === '-i') {
        const m = /-a "(\w+)" -s "tokenshare" -w "([^"]+)"/.exec(input ?? '');
        if (m) items.set(m[1]!, m[2]!);
        return { status: 0, stdout: '' };
      }
      if (args[0] === 'find-generic-password') {
        const v = items.get(args[2]!);
        return v ? { status: 0, stdout: v + '\n' } : { status: 44, stdout: '' };
      }
      if (args[0] === 'delete-generic-password') items.delete(args[2]!);
      return { status: 0, stdout: '' };
    };
    return { runner, items, calls };
  }

  it('on macOS, stores the key in the keychain via stdin, never as an argument', async () => {
    const sec = fakeSecurity();
    const t = io({ platform: 'darwin', run: sec.runner, env: { TOKENSHARE_HOME: home, TOKENSHARE_SERVER: base } });
    expect(await run(['login', '--code', CODE], t.io)).toBe(0);
    expect(sec.items.get('anthropic')).toBe(KEY);
    for (const c of sec.calls) expect(c.args.join(' ')).not.toContain(KEY);
    expect(t.err.join('\n')).toMatch(/macOS keychain/);

    const k = io({ platform: 'darwin', run: sec.runner, env: { TOKENSHARE_HOME: home } });
    expect(await run(['key'], k.io)).toBe(0);
    expect(k.out).toEqual([KEY]);
  });

  it('falls back to the private file when the keychain does not keep the key', async () => {
    const broken: Runner = () => ({ status: 0, stdout: '' });
    const t = io({ platform: 'darwin', run: broken, env: { TOKENSHARE_HOME: home, TOKENSHARE_SERVER: base } });
    expect(await run(['login', '--code', CODE], t.io)).toBe(0);
    expect(t.err.join('\n')).toMatch(/Couldn't use the macOS keychain/);
    expect(JSON.parse(readFileSync(join(home, 'secrets.json'), 'utf8'))).toEqual({ anthropic: KEY });
  });

  it('refuses to pass a key with shell-special characters to security -i', () => {
    const sec = fakeSecurity();
    expect(new MacKeychain(sec.runner).set('anthropic', 'sk-bad"key')).toBe(false);
    expect(sec.calls).toEqual([]);
  });
});

describe('usage', () => {
  it('prints usage for no command and errors on unknown ones', async () => {
    const none = io();
    expect(await run([], none.io)).toBe(2);
    expect(none.out.join('\n')).toMatch(/tokenshare login --code/);
    expect(await run(['frobnicate'], io().io)).toBe(2);
    expect(await run(['login', '--bogus'], io().io)).toBe(2);
  });
});
