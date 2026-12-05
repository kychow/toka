import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { MemoryStore, monthStart, nextMonthStart, type GrantRecord, type Person } from '@tokenshare/db';
import { startMockLlm, type MockLlm } from '@tokenshare/mock-llm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { SseUsageParser, outOfTokensMessage } from '../src/index.ts';
import { addPerson, ask, postMessages, startProxy, waitFor, type Harness } from './helpers.ts';

let mock: MockLlm;
let h: Harness;

beforeAll(async () => {
  mock = await startMockLlm();
});
afterAll(async () => {
  await mock.close();
});
beforeEach(async () => {
  await fetch(`${mock.url}/admin/reset`, { method: 'POST' });
  h = await startProxy(mock.url);
});
afterEach(async () => {
  await h.close();
});

const paidBy = (slackId: string) => h.store.sumCountedByPayer(slackId, monthStart(h.clock.now), nextMonthStart(h.clock.now));

function loan(overrides: Partial<GrantRecord> = {}): GrantRecord {
  return {
    id: 'G1',
    ownerSlackId: 'U_SEAN',
    requesterSlackId: 'U_JACKY',
    provider: 'anthropic',
    budgetTokens: 50_000,
    expiresAt: new Date(h.clock.now.getTime() + 3 * 86_400_000).toISOString(),
    status: 'active',
    createdAt: h.clock.now.toISOString(),
    durationSec: 3 * 86_400,
    ...overrides,
  };
}

const streamedText = (sse: string) =>
  [...sse.matchAll(/"text_delta","text":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string).join('');

type Recorded = { headers: IncomingHttpHeaders; body: Buffer; url: string };

async function inlineUpstream(reply: (res: ServerResponse, req: IncomingMessage) => void) {
  const seen: Recorded[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ headers: req.headers, body: Buffer.concat(chunks), url: req.url ?? '' });
      reply(res, req);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    seen,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

describe('POST /v1/messages', () => {
  it('streams through with ping and every chunk, and records usage including cache_read/20', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky', monthlyLimit: 100_000 });
    const res = await postMessages(h.url, key, ask('[mock input=4000 output=500 cache_write=100 cache_read=40000]', { stream: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('request-id')).toBeTruthy();
    expect(res.headers.get('content-length')).toBeNull();

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(decoder.decode(value, { stream: true }));
    }
    const text = chunks.join('');
    expect(chunks.length).toBeGreaterThan(3);
    for (const event of ['message_start', 'content_block_start', 'ping', 'content_block_delta', 'message_delta', 'message_stop']) {
      expect(text).toContain(`event: ${event}`);
    }
    expect(streamedText(text)).toBe('Paid by mock-jacky');

    await waitFor(async () => (await paidBy('U_JACKY')) > 0);
    expect(await paidBy('U_JACKY')).toBe(4000 + 500 + 100 + 2000);
  });

  it('records non-streaming usage from the JSON reply', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    const res = await postMessages(h.url, key, ask('[mock input=300 output=20 cache_read=41]'));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: Array<{ text: string }> };
    expect(body.content[0]?.text).toBe('Paid by mock-jacky');
    await waitFor(async () => (await paidBy('U_JACKY')) > 0);
    expect(await paidBy('U_JACKY')).toBe(300 + 20 + 3);
  });

  it('overwrites usage from message_delta instead of adding it', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    const res = await postMessages(h.url, key, ask('[mock input=1000 output=200 cache_write=50 cache_read=400]', { stream: true }));
    const text = await res.text();
    expect(text).toMatch(/"type":"message_delta"[^\n]*"input_tokens":1000/);
    await waitFor(async () => (await paidBy('U_JACKY')) > 0);
    expect(await paidBy('U_JACKY')).toBe(1000 + 200 + 50 + 20);
  });

  it('parses SSE split at any byte, including inside multibyte text', () => {
    const stream = [
      'event: message_start\r\ndata: {"type":"message_start","message":{"model":"m-1","usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":40}}}\r\n\r\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"héllo 😀"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":10,"output_tokens":7}}\n\n',
    ].join('');
    const bytes = new TextEncoder().encode(stream);
    for (const size of [1, 2, 3, 7, 50]) {
      const parser = new SseUsageParser();
      for (let i = 0; i < bytes.length; i += size) parser.push(bytes.subarray(i, i + size));
      parser.end();
      expect(parser.usage()).toEqual({ input: 10, output: 7, cacheWrite: 0, cacheRead: 40, model: 'm-1' });
    }
  });

  it('does not dispatch a multi-line data event early when CRLF is split across chunks', () => {
    const parser = new SseUsageParser();
    const enc = new TextEncoder();
    parser.push(enc.encode('event: message_start\r\ndata: {"type":"message_start",\r'));
    parser.push(enc.encode('\ndata: "message":{"usage":{"input_tokens":5,"output_tokens":2}}}\r\n\r\n'));
    parser.end();
    expect(parser.usage()).toEqual({ input: 5, output: 2, cacheWrite: 0, cacheRead: 0 });
  });

  it('accepts the Toka key as x-api-key or Bearer', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    const viaApiKey = await fetch(`${h.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(ask('hi')),
    });
    expect(viaApiKey.status).toBe(200);
    expect((await postMessages(h.url, key, ask('hi'))).status).toBe(200);
  });

  it('returns 401 in Anthropic format for an unknown or missing key', async () => {
    await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    for (const res of [
      await postMessages(h.url, 'toka_wrong', ask('hi')),
      await fetch(`${h.url}/v1/messages`, { method: 'POST', body: '{}' }),
    ]) {
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'authentication_error' } });
    }
    const log = (await (await fetch(`${mock.url}/admin/requests`)).json()) as { requests: unknown[] };
    expect(log.requests).toEqual([]);
  });

  it('returns the 402 billing error when nobody can pay', async () => {
    const key = await addPerson(h, 'U_JACKY', { monthlyLimit: 10_000 });
    const res = await postMessages(h.url, key, ask('hi'));
    expect(res.status).toBe(402);
    expect(res.headers.get('x-should-retry')).toBe('false');
    expect(await res.json()).toEqual({
      type: 'error',
      error: {
        type: 'billing_error',
        message: "Toka: you're out of tokens. Your limit resets on Jan 1. To keep going, ask a teammate with `/toka borrow` in Slack.",
      },
    });
    expect(outOfTokensMessage(new Date('2027-02-28T23:59:59Z'))).toContain('resets on Mar 1.');
  });

  it('switches from the own key to a loan once the limit is used, and charges the loan', async () => {
    const jacky = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky', monthlyLimit: 10_000 });
    await addPerson(h, 'U_SEAN', { anthropicKey: 'mock-sean', monthlyLimit: 100_000 });
    await h.store.createGrant(loan());

    const first = await postMessages(h.url, jacky, ask('[mock input=9000 output=1000]'));
    expect(JSON.stringify(await first.json())).toContain('Paid by mock-jacky');
    await waitFor(async () => (await paidBy('U_JACKY')) === 10_000);

    const second = await postMessages(h.url, jacky, ask('[mock input=2000 output=0]', { stream: true }));
    expect(streamedText(await second.text())).toBe('Paid by mock-sean');
    await waitFor(async () => (await h.store.sumCountedByGrant('G1')) === 2000);
    expect(await paidBy('U_SEAN')).toBe(2000);
    expect(await paidBy('U_JACKY')).toBe(10_000);
  });

  it('passes an upstream 429 back unchanged and records nothing', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    await addPerson(h, 'U_SEAN', { anthropicKey: 'mock-sean' });
    await h.store.createGrant(loan());
    const res = await postMessages(h.url, key, ask('[mock error=429 input=500]', { stream: true }));
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } });
    await new Promise((r) => setTimeout(r, 50));
    expect(await paidBy('U_JACKY')).toBe(0);
    expect(await paidBy('U_SEAN')).toBe(0);
    const log = (await (await fetch(`${mock.url}/admin/requests`)).json()) as { requests: Array<{ apiKey: string }> };
    expect(log.requests.map((r) => r.apiKey)).toEqual(['mock-jacky']);
  });

  it('records the usage seen so far when the client disconnects mid-stream', async () => {
    const key = await addPerson(h, 'U_JACKY', { anthropicKey: 'mock-jacky' });
    const res = await postMessages(h.url, key, ask('[mock input=1000 output=500]', { stream: true }));
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (!text.includes('message_start')) text += decoder.decode((await reader.read()).value, { stream: true });
    await reader.cancel();

    await waitFor(async () => (await paidBy('U_JACKY')) > 0);
    expect(await paidBy('U_JACKY')).toBe(1000 + 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(await paidBy('U_JACKY')).toBe(1001);
  });

  it('forwards the body byte for byte with the right headers', async () => {
    const upstream = await inlineUpstream((res) => {
      const body = JSON.stringify({ type: 'message', model: 'from-reply', usage: { input_tokens: 7, output_tokens: 3 } });
      res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes', connection: 'close' });
      res.end(body);
    });
    const proxy = await startProxy(upstream.url);
    try {
      const key = await addPerson(proxy, 'U_JACKY', { anthropicKey: 'mock-jacky' });
      const raw = '{ "model" : "claude-x",\n  "messages":[{"role":"user","content":"héllo"}], "max_tokens":5 }  ';
      const res = await fetch(`${proxy.url}/v1/messages?beta=true`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
          'x-api-key': key,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': 'a-1,b-2',
          'x-claude-code-session-id': 'sess',
          'accept-encoding': 'gzip, br',
        },
        body: raw,
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-upstream')).toBe('yes');
      await res.text();

      const [got] = upstream.seen;
      expect(got?.url).toBe('/v1/messages');
      expect(got?.body.equals(Buffer.from(raw))).toBe(true);
      expect(got?.headers['x-api-key']).toBe('mock-jacky');
      expect(got?.headers.authorization).toBeUndefined();
      expect(got?.headers['anthropic-version']).toBe('2023-06-01');
      expect(got?.headers['anthropic-beta']).toBe('a-1,b-2');
      expect(got?.headers['accept-encoding']).toBe('identity');
      expect(got?.headers['content-type']).toBe('application/json');
      expect(got?.headers['x-claude-code-session-id']).toBeUndefined();

      await waitFor(async () => (await proxy.store.sumCountedByPayer('U_JACKY', monthStart(proxy.clock.now), nextMonthStart(proxy.clock.now))) === 10);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('re-runs choosePayer once if the payer key vanishes before it is read', async () => {
    class VanishingKeyStore extends MemoryStore {
      armed = new Set(['U_SEAN']);
      override async getPerson(slackId: string): Promise<Person | null> {
        const p = await super.getPerson(slackId);
        if (p?.anthropicKeyEnc && this.armed.delete(slackId)) await super.upsertPerson({ ...p, anthropicKeyEnc: undefined });
        return p;
      }
    }
    const store = new VanishingKeyStore();
    const proxy = await startProxy(mock.url, { store });
    try {
      const jacky = await addPerson(proxy, 'U_JACKY', {});
      await addPerson(proxy, 'U_SEAN', { anthropicKey: 'mock-sean' });
      await addPerson(proxy, 'U_ANN', { anthropicKey: 'mock-ann' });
      const day = 86_400_000;
      await store.createGrant({ ...loan(), id: 'G_SEAN', expiresAt: new Date(proxy.clock.now.getTime() + day).toISOString() });
      await store.createGrant({ ...loan(), id: 'G_ANN', ownerSlackId: 'U_ANN', expiresAt: new Date(proxy.clock.now.getTime() + 2 * day).toISOString() });
      store.armed = new Set(['U_SEAN']);

      const res = await postMessages(proxy.url, jacky, ask('hi'));
      expect(JSON.stringify(await res.json())).toContain('Paid by mock-ann');

      store.armed = new Set(['U_ANN']);
      const none = await postMessages(proxy.url, jacky, ask('hi'));
      expect(none.status).toBe(402);
      expect(none.headers.get('x-should-retry')).toBe('false');
    } finally {
      await proxy.close();
    }
  });

  it('closes the upstream request when the client disconnects', async () => {
    let upstreamClosed!: () => void;
    const closed = new Promise<void>((r) => (upstreamClosed = r));
    const upstream = await inlineUpstream((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":40,"output_tokens":1}}}\n\n');
      res.on('close', () => upstreamClosed());
    });
    const proxy = await startProxy(upstream.url);
    try {
      const key = await addPerson(proxy, 'U_JACKY', { anthropicKey: 'mock-jacky' });
      const res = await postMessages(proxy.url, key, ask('hi', { stream: true }));
      const reader = res.body!.getReader();
      await reader.read();
      await reader.cancel();
      await closed;
      await waitFor(async () => (await proxy.store.sumCountedByPayer('U_JACKY', monthStart(proxy.clock.now), nextMonthStart(proxy.clock.now))) === 41);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('delivers every byte of a large stream to a slow reader and records usage', async () => {
    const piece = 'x'.repeat(4096);
    let expected = '';
    const upstream = await inlineUpstream((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const events = [
        'event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
        ...Array.from({ length: 2000 }, (_, i) => `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"${i}${piece}"}}\n\n`),
        'event: message_delta\ndata: {"type":"message_delta","usage":{"input_tokens":10,"output_tokens":2000}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ];
      expected = events.join('');
      let i = 0;
      const pump = () => {
        while (i < events.length) if (!res.write(events[i++])) return void res.once('drain', pump);
        res.end();
      };
      pump();
    });
    const proxy = await startProxy(upstream.url);
    try {
      const key = await addPerson(proxy, 'U_JACKY', { anthropicKey: 'mock-jacky' });
      const res = await postMessages(proxy.url, key, ask('hi', { stream: true }));
      await new Promise((r) => setTimeout(r, 100));
      const reader = res.body!.getReader();
      const parts: Uint8Array[] = [];
      for (let n = 0; ; n++) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        if (n % 50 === 0) await new Promise((r) => setTimeout(r, 5));
      }
      expect(Buffer.concat(parts).toString('utf8')).toBe(expected);
      await waitFor(async () => (await proxy.store.sumCountedByPayer('U_JACKY', monthStart(proxy.clock.now), nextMonthStart(proxy.clock.now))) === 2010);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('fails the client body when upstream drops mid-stream, and records partial usage', async () => {
    const upstream = await inlineUpstream((res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"m","usage":{"input_tokens":70,"output_tokens":1}}}\n\n');
      setTimeout(() => res.socket?.destroy(), 30);
    });
    const proxy = await startProxy(upstream.url);
    try {
      const key = await addPerson(proxy, 'U_JACKY', { anthropicKey: 'mock-jacky' });
      const res = await postMessages(proxy.url, key, ask('hi', { stream: true }));
      expect(res.status).toBe(200);
      await expect(res.text()).rejects.toThrow();
      await waitFor(async () => (await proxy.store.sumCountedByPayer('U_JACKY', monthStart(proxy.clock.now), nextMonthStart(proxy.clock.now))) === 71);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it('returns 502 in Anthropic format when upstream is unreachable', async () => {
    const proxy = await startProxy('http://127.0.0.1:1');
    try {
      const key = await addPerson(proxy, 'U_JACKY', { anthropicKey: 'mock-jacky' });
      const res = await postMessages(proxy.url, key, ask('hi'));
      expect(res.status).toBe(502);
      expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'api_error' } });
    } finally {
      await proxy.close();
    }
  });

  it('returns 404 in Anthropic format for other paths', async () => {
    for (const [method, path] of [
      ['POST', '/v1/messages/count_tokens'],
      ['GET', '/v1/models'],
      ['GET', '/v1/messages'],
      ['GET', '/'],
    ] as const) {
      const res = await fetch(`${h.url}${path}`, { method });
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ type: 'error', error: { type: 'not_found_error' } });
    }
  });
});
