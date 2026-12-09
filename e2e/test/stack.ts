import { LogLevel, type Receiver, type ReceiverEvent } from '@slack/bolt';
import { PGlite } from '@electric-sql/pglite';
import { PgStore, migrate } from '@tokenshare/db';
import { startMockLlm, type MockLlm } from '@tokenshare/mock-llm';
import { createProxy, type Proxy } from '@tokenshare/proxy';
import { createAdminRoutes } from '../../services/toka/src/admin.ts';
import { createSlackApp, type SlackApp } from '../../services/slack-app/src/app.ts';
import { FakeSlackApi } from '../../services/slack-app/test/fake-slack-api.ts';

class TestReceiver implements Receiver {
  init() {}
  async start() {}
  async stop() {}
}

export const TOKA_SECRET = '0123456789abcdef'.repeat(4);
export const PUBLIC_URL = 'http://toka-computer:8787';

export type Stack = {
  db: PGlite;
  store: PgStore;
  api: FakeSlackApi;
  mock: MockLlm;
  proxy: Proxy;
  proxyUrl: string;
  slackApp: SlackApp;
  clock: { now: Date };
  acks: unknown[];
  logs: string[];
  send(body: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
};

/**
 * Mock LLM, proxy, real Bolt app and fake Slack API sharing one PGlite-backed store, wired like the real entry.
 * With `adminToken`, the proxy also serves the test-mode admin API.
 */
export async function startStack(start: Date, opts: { adminToken?: string } = {}): Promise<Stack> {
  const db = new PGlite();
  await migrate(db);
  const store = new PgStore(db);
  const api = new FakeSlackApi();
  await api.start();
  const mock = await startMockLlm();
  const clock = { now: start };
  const now = () => clock.now;
  const logs: string[] = [];
  const acks: unknown[] = [];

  let slackApp: SlackApp | undefined;
  let admin: ReturnType<typeof createAdminRoutes> | undefined;
  const proxy = createProxy({
    store,
    upstreamUrl: mock.url,
    publicUrl: PUBLIC_URL,
    tokaSecret: TOKA_SECRET,
    testMode: true,
    now,
    log: (m) => logs.push(m),
    onJoined: (slackId, firstTime) => slackApp!.onJoined(slackId, firstTime),
    displayName: (slackId) => slackApp!.displayName(slackId),
    ...(opts.adminToken
      ? { extraRoutes: (req, res, path) => (admin ??= createAdminRoutes({ store, slackApp: slackApp!, token: opts.adminToken!, log: (m) => logs.push(m) }))(req, res, path) }
      : {}),
  });
  const { url: proxyUrl } = await proxy.listen(0);

  slackApp = createSlackApp({
    bolt: {
      token: 'xoxb-test',
      receiver: new TestReceiver(),
      tokenVerificationEnabled: false,
      botId: 'B0TOKA',
      botUserId: 'UBOTAPP',
      clientOptions: { slackApiUrl: `${api.base}/api/` },
      logLevel: LogLevel.INFO,
    },
    store,
    config: { limits: { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 }, publicUrl: PUBLIC_URL, testMode: true },
    now,
  });

  const send = async (body: Record<string, unknown>) => {
    const event: ReceiverEvent = { body, ack: async (r?: unknown) => void acks.push(r) };
    await slackApp!.app.processEvent(event);
  };

  return {
    db,
    store,
    api,
    mock,
    proxy,
    proxyUrl,
    slackApp,
    clock,
    acks,
    logs,
    send,
    close: async () => {
      await proxy.close();
      await mock.close();
      await api.stop();
      await db.close();
    },
  };
}

/** Every row of every table in the `ts` schema, as JSON text. */
export async function dumpTables(db: PGlite): Promise<Record<string, unknown[]>> {
  const tables = await db.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'ts' ORDER BY table_name");
  const out: Record<string, unknown[]> = {};
  for (const { table_name } of tables.rows) out[table_name] = (await db.query(`SELECT * FROM ts."${table_name}"`)).rows;
  return out;
}

export function slashCommand(base: string, userId: string, text: string) {
  return {
    token: 'verification-token',
    team_id: 'T0TOKA',
    team_domain: 'toka',
    channel_id: 'C0GENERAL',
    channel_name: 'general',
    user_id: userId,
    user_name: userId.toLowerCase(),
    command: '/toka',
    text,
    api_app_id: 'A0TOKA',
    is_enterprise_install: 'false',
    response_url: `${base}/respond`,
    trigger_id: '1700000000.666.fff',
  };
}

export function buttonClick(base: string, userId: string, actionId: string, value: string, container: { channel: string; ts: string; ephemeral: boolean }) {
  return {
    type: 'block_actions',
    user: { id: userId, username: userId.toLowerCase(), name: userId.toLowerCase(), team_id: 'T0TOKA' },
    api_app_id: 'A0TOKA',
    token: 'verification-token',
    container: { type: 'message', message_ts: container.ts, channel_id: container.channel, is_ephemeral: container.ephemeral },
    trigger_id: '1700000001.333.ccc',
    team: { id: 'T0TOKA', domain: 'toka' },
    enterprise: null,
    is_enterprise_install: false,
    channel: { id: container.channel, name: 'directmessage' },
    message: { type: 'message', user: 'UBOTAPP', bot_id: 'B0TOKA', ts: container.ts, text: '', blocks: [] },
    state: { values: {} },
    response_url: `${base}/respond`,
    actions: [{ action_id: actionId, block_id: `b:${value}`, text: { type: 'plain_text', text: actionId }, value, type: 'button', action_ts: '1700000001.000200' }],
  };
}

/** The `value` of the first button with this action_id anywhere in a Block Kit payload. */
export function buttonValue(blocks: unknown, actionId: string): string | undefined {
  if (Array.isArray(blocks)) {
    for (const b of blocks) {
      const v = buttonValue(b, actionId);
      if (v) return v;
    }
  } else if (blocks && typeof blocks === 'object') {
    const o = blocks as Record<string, unknown>;
    if (o.action_id === actionId && typeof o.value === 'string') return o.value;
    for (const v of Object.values(o)) {
      const found = buttonValue(v, actionId);
      if (found) return found;
    }
  }
  return undefined;
}

/** The reply text of a non-streaming JSON body or of an SSE stream's text deltas. */
export function replyText(body: string): string {
  if (body.trimStart().startsWith('{')) {
    const parsed = JSON.parse(body) as { content?: { type: string; text?: string }[] };
    return (parsed.content ?? []).map((c) => c.text ?? '').join('');
  }
  let text = '';
  for (const line of body.split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = JSON.parse(line.slice(5)) as { type: string; delta?: { type: string; text?: string } };
    if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') text += event.delta.text ?? '';
  }
  return text;
}

export async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}
