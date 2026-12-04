/**
 * The key-delivery half of the definition of done, with no human:
 * /borrow -> owner clicks Approve -> requester copies the code from the DM ->
 * `tokenshare login` redeems it at the notifier -> `tokenshare key` returns
 * exactly the key that was minted, and the code can't be used again.
 *
 * Real Bolt app, real notifier HTTP server, real CLI; fake Slack API and fake
 * KeyService. The job-done half (gateway, mock-llm) is e2e/full-flow, later.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LogLevel, type Receiver, type ReceiverEvent } from '@slack/bolt';
import { MemoryStore } from '@tokenshare/db';
import { FakeKeyService } from '@tokenshare/fakes';
import { startNotifier } from '@tokenshare/notifier';
import { createSlackApp } from '@tokenshare/slack-app/src/app.ts';
import { run, type Io } from 'tokenshare/src/main.ts';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { FakeSlackApi } from '../services/slack-app/test/fake-slack-api.ts';

const fixtures = new URL('../services/slack-app/test/fixtures/', import.meta.url);
const KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{8,}/;

class TestReceiver implements Receiver {
  init() {}
  async start() {}
  async stop() {}
}

const api = new FakeSlackApi();
let notifier: Awaited<ReturnType<typeof startNotifier>>;
const store = new MemoryStore();
const keys = new FakeKeyService();

beforeAll(async () => {
  await api.start();
  notifier = await startNotifier({ store, gatewayUrl: 'http://litellm.test:4000', port: 0 });
});
afterAll(async () => {
  notifier.server.close();
  await api.stop();
});

function fixture(name: string, vars: Record<string, string> = {}) {
  let s = readFileSync(new URL(`${name}.json`, fixtures), 'utf8');
  for (const [k, v] of Object.entries({ RESPONSE_URL: `${api.base}/respond`, ...vars })) s = s.replaceAll(`{{${k}}}`, v);
  return JSON.parse(s) as Record<string, unknown>;
}

function cli(home: string) {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    stdout: (s) => out.push(s),
    stderr: (s) => err.push(s),
    env: { TOKENSHARE_HOME: home, TOKENSHARE_SECRET_STORE: 'file', TOKENSHARE_SERVER: notifier.url },
    platform: 'linux',
    fetch: globalThis.fetch,
    run: () => ({ status: null, stdout: '' }),
    now: () => new Date(),
  };
  return { io, out, err };
}

it('borrow, approve, login: the requester ends up holding exactly the minted key', async () => {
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
    keys,
    config: {
      defaultModels: { anthropic: ['claude-sonnet-5-5'], openai: [] },
      limits: { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 },
      cliCommand: 'tokenshare',
    },
    newId: () => 'g1',
  });
  const send = (body: Record<string, unknown>) => app.processEvent({ body, ack: async () => {} } as ReceiverEvent);

  await send(fixture('slash_borrow'));
  await send(fixture('block_actions_dm', { ACTION_ID: 'grant_approve', GRANT_ID: 'g1' }));

  const dm = api.calls('chat.postMessage').find((c) => c.body.channel === 'UREQ' && /login --code/.test(JSON.stringify(c.body)));
  const code = /tokenshare login --code (tsr_[0-9a-f]{64})/.exec(JSON.stringify(dm?.body))?.[1];
  expect(code, 'requester DM should carry a login command').toBeDefined();

  const home = mkdtempSync(join(tmpdir(), 'tokenshare-e2e-'));
  const login = cli(home);
  expect(await run(['login', '--code', code!], login.io), login.err.join('\n')).toBe(0);
  expect(login.out).toEqual(['export ANTHROPIC_BASE_URL=http://litellm.test:4000', 'export ANTHROPIC_API_KEY="$(tokenshare key anthropic)"']);

  const key = cli(home);
  expect(await run(['key'], key.io)).toBe(0);
  expect(keys.minted).toHaveLength(1);
  expect(key.out).toEqual([keys.minted[0]!.plaintext]);

  const again = cli(mkdtempSync(join(tmpdir(), 'tokenshare-e2e-')));
  expect(await run(['login', '--code', code!], again.io)).toBe(1);
  expect(again.err.join('\n')).toMatch(/already used/);

  const everythingSlackSaw = JSON.stringify(api.requests);
  expect(everythingSlackSaw).not.toContain(keys.minted[0]!.plaintext);
  expect(everythingSlackSaw).not.toMatch(KEY_PATTERN);
  expect([...login.out, ...login.err].join('\n')).not.toContain(keys.minted[0]!.plaintext);
});
