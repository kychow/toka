import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startMockLlm, type MockLlm, type RequestLogEntry } from '../src/index.ts';
import { latestUserText, parseTag } from '../src/tags.ts';

let mock: MockLlm;

beforeAll(async () => {
  mock = await startMockLlm();
});

afterAll(async () => {
  await mock.close();
});

beforeEach(async () => {
  await fetch(`${mock.url}/admin/reset`, { method: 'POST' });
});

function post(body: unknown, headers: Record<string, string> = { 'x-api-key': 'mock-alice' }, path = '/v1/messages') {
  return fetch(`${mock.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
    body: JSON.stringify(body),
  });
}

function ask(text: unknown, extra: Record<string, unknown> = {}) {
  return { model: 'claude-test-1', max_tokens: 100, messages: [{ role: 'user', content: text }], ...extra };
}

type SseEvent = { event: string; data: any };

async function readStream(res: Response): Promise<{ events: SseEvent[]; chunks: number; arrivals: number[] }> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const arrivals: number[] = [];
  let text = '';
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks++;
    const decoded = decoder.decode(value, { stream: true });
    for (const _ of decoded.matchAll(/^event: content_block_delta$/gm)) arrivals.push(Date.now());
    text += decoded;
  }
  const events = text
    .split('\n\n')
    .filter((block) => block.trim())
    .map((block) => {
      const event = /^event: (.+)$/m.exec(block)?.[1] ?? '';
      const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null');
      return { event, data };
    });
  return { events, chunks, arrivals };
}

describe('tags', () => {
  it('reads all fields and defaults omitted numbers to 0', () => {
    expect(parseTag('hi [mock input=4000 output=500 cache_write=7 cache_read=40000] there')).toEqual({
      input: 4000,
      output: 500,
      cacheWrite: 7,
      cacheRead: 40000,
    });
    expect(parseTag('[mock output=3]')).toEqual({ input: 0, output: 3, cacheWrite: 0, cacheRead: 0 });
    expect(parseTag('[mock error=429]')).toMatchObject({ error: 429, input: 0, output: 0 });
  });

  it('uses 100 input and 100 output without a tag', () => {
    expect(parseTag('plain text')).toEqual({ input: 100, output: 100, cacheWrite: 0, cacheRead: 0 });
  });

  it('takes text from the latest user message only, string or blocks', () => {
    const messages = [
      { role: 'user', content: '[mock input=1]' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: [{ type: 'tool_result', content: '[mock input=2]' }, { type: 'text', text: 'now [mock input=3]' }] },
    ];
    expect(latestUserText(messages)).toBe('now [mock input=3]');
  });
});

describe('POST /v1/messages without streaming', () => {
  it('returns a full Message with usage, echoing the model and naming the payer', async () => {
    const res = await post(ask('[mock input=4000 output=500 cache_write=10 cache_read=40000]'));
    expect(res.status).toBe(200);
    expect(res.headers.get('request-id')).toMatch(/^req_mock_/);
    const body = await res.json();
    expect(body).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'claude-test-1',
      content: [{ type: 'text', text: 'Paid by mock-alice' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 4000, output_tokens: 500, cache_creation_input_tokens: 10, cache_read_input_tokens: 40000 },
    });
    expect(body.id).toMatch(/^msg_mock_/);
  });

  it('ignores the query string', async () => {
    const res = await post(ask('hi'), { 'x-api-key': 'mock-bob' }, '/v1/messages?beta=true');
    expect(res.status).toBe(200);
    expect((await res.json()).content[0].text).toBe('Paid by mock-bob');
  });

  it('defaults to 100 input and 100 output without a tag', async () => {
    const body = await (await post(ask('hello'))).json();
    expect(body.usage).toEqual({ input_tokens: 100, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
  });

  it('ignores tags in older messages', async () => {
    const res = await post({
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'user', content: '[mock input=9999 output=9999]' },
        { role: 'assistant', content: 'sure' },
        { role: 'user', content: 'no tag here' },
      ],
    });
    expect((await res.json()).usage).toMatchObject({ input_tokens: 100, output_tokens: 100 });
  });

  it('reads tags from array-form content', async () => {
    const res = await post(ask([{ type: 'text', text: 'hi' }, { type: 'text', text: '[mock input=7 output=8]' }]));
    expect((await res.json()).usage).toEqual({ input_tokens: 7, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
  });
});

describe('POST /v1/messages with streaming', () => {
  it('sends Anthropic events in order with usage, a ping and separate text chunks', async () => {
    const res = await post(ask('[mock input=4000 output=500 cache_write=0 cache_read=40000]', { stream: true }));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    const { events, chunks, arrivals } = await readStream(res);

    const names = events.map((e) => e.event);
    expect(names).toEqual([
      'message_start',
      'content_block_start',
      'ping',
      'content_block_delta',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    for (const e of events) expect(e.data.type).toBe(e.event);

    const start = events[0]!.data.message;
    expect(start.model).toBe('claude-test-1');
    expect(start.usage).toEqual({ input_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 40000, output_tokens: 1 });
    expect(events[6]!.data.usage).toEqual({ input_tokens: 4000, cache_creation_input_tokens: 0, cache_read_input_tokens: 40000, output_tokens: 500 });
    expect(events[6]!.data.delta.stop_reason).toBe('end_turn');

    const text = events.filter((e) => e.event === 'content_block_delta').map((e) => e.data.delta);
    expect(text.every((d) => d.type === 'text_delta')).toBe(true);
    expect(text.map((d) => d.text).join('')).toBe('Paid by mock-alice');

    expect(chunks).toBeGreaterThanOrEqual(4);
    expect(arrivals).toHaveLength(2);
    expect(arrivals[1]! - arrivals[0]!).toBeGreaterThanOrEqual(5);
  });
});

describe('robustness', () => {
  it('keeps serving after a client aborts mid-stream', async () => {
    const controller = new AbortController();
    const res = await fetch(`${mock.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'mock-alice' },
      body: JSON.stringify(ask('hi', { stream: true })),
      signal: controller.signal,
    });
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    await reader.read().catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 100));

    const next = await post(ask('[mock output=3]'));
    expect(next.status).toBe(200);
    expect((await next.json()).usage.output_tokens).toBe(3);
  });

  it('ignores a tag inside a tool_result block of the latest message', async () => {
    const res = await post(
      ask([
        { type: 'tool_result', tool_use_id: 'toolu_1', content: '[mock input=9999 output=9999]' },
        { type: 'tool_result', tool_use_id: 'toolu_2', content: [{ type: 'text', text: '[mock error=500]' }] },
      ]),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).usage).toMatchObject({ input_tokens: 100, output_tokens: 100 });
  });

  it('returns 413 request_too_large for bodies over 32 MB', async () => {
    const res = await post(ask('x'.repeat(33 * 1024 * 1024)));
    expect(res.status).toBe(413);
    expect((await res.json()).error.type).toBe('request_too_large');
  });
});

describe('errors', () => {
  it.each([200, 302, 399, 600, 999])('ignores error=%i outside 400-599', async (status) => {
    const res = await post(ask(`[mock error=${status} output=5]`));
    expect(res.status).toBe(200);
    expect((await res.json()).usage.output_tokens).toBe(5);
  });

  it.each([
    [429, 'rate_limit_error'],
    [529, 'overloaded_error'],
    [500, 'api_error'],
    [401, 'authentication_error'],
    [400, 'invalid_request_error'],
    [403, 'permission_error'],
  ])('error=%i returns that status with type %s', async (status, type) => {
    const res = await post(ask(`[mock error=${status}]`));
    expect(res.status).toBe(status);
    expect(res.headers.get('request-id')).toMatch(/^req_mock_/);
    if (status === 429) expect(res.headers.get('retry-after')).toBe('1');
    expect(await res.json()).toEqual({ type: 'error', error: { type, message: expect.any(String) } });
  });

  it('error tags also apply when streaming', async () => {
    const res = await post(ask('[mock error=529]', { stream: true }));
    expect(res.status).toBe(529);
    expect((await res.json()).error.type).toBe('overloaded_error');
  });

  it('returns 401 without x-api-key', async () => {
    const res = await post(ask('hi'), {});
    expect(res.status).toBe(401);
    expect((await res.json()).error.type).toBe('authentication_error');
  });

  it('returns 404 not_found_error for other paths', async () => {
    const res = await post(ask('hi'), { 'x-api-key': 'mock-alice' }, '/v1/messages/count_tokens');
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ type: 'error', error: { type: 'not_found_error', message: expect.any(String) } });
  });
});

describe('GET /v1/models', () => {
  it('accepts mock- keys and rejects others', async () => {
    const ok = await fetch(`${mock.url}/v1/models`, { headers: { 'x-api-key': 'mock-alice' } });
    expect(ok.status).toBe(200);
    expect((await ok.json()).data[0].type).toBe('model');

    const bad = await fetch(`${mock.url}/v1/models`, { headers: { 'x-api-key': 'sk-ant-nope' } });
    expect(bad.status).toBe(401);
    expect((await bad.json()).error.type).toBe('authentication_error');

    const none = await fetch(`${mock.url}/v1/models`);
    expect(none.status).toBe(401);
  });
});

describe('admin', () => {
  it('limits requests per minute, then reset clears it', async () => {
    const put = await fetch(`${mock.url}/admin/rate-limits`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ global: { requests: 2 } }),
    });
    expect(await put.json()).toEqual({ global: { requests: 2 }, keys: {} });

    const first = await post(ask('hi'));
    expect(first.status).toBe(200);
    expect(first.headers.get('anthropic-ratelimit-requests-limit')).toBe('2');
    expect(first.headers.get('anthropic-ratelimit-requests-remaining')).toBe('1');
    expect((await post(ask('hi'))).status).toBe(200);

    const third = await post(ask('hi'));
    expect(third.status).toBe(429);
    expect((await third.json()).error.type).toBe('rate_limit_error');
    expect(Number(third.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(third.headers.get('anthropic-ratelimit-requests-limit')).toBe('2');
    expect(third.headers.get('anthropic-ratelimit-requests-remaining')).toBe('0');
    expect(Date.parse(third.headers.get('anthropic-ratelimit-requests-reset')!)).toBeGreaterThan(Date.now());

    await fetch(`${mock.url}/admin/reset`, { method: 'POST' });
    expect(await (await fetch(`${mock.url}/admin/rate-limits`)).json()).toEqual({ global: {}, keys: {} });
    const after = await post(ask('hi'));
    expect(after.status).toBe(200);
    expect(after.headers.get('anthropic-ratelimit-requests-limit')).toBeNull();
  });

  it('limits per api key and by tokens', async () => {
    await fetch(`${mock.url}/admin/rate-limits`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ keys: { 'mock-alice': { inputTokens: 1000, outputTokens: 50 } } }),
    });
    const first = await post(ask('[mock input=600 output=60]'));
    expect(first.status).toBe(200);
    expect(first.headers.get('anthropic-ratelimit-input-tokens-remaining')).toBe('400');
    expect(first.headers.get('anthropic-ratelimit-output-tokens-remaining')).toBe('0');

    const blocked = await post(ask('[mock input=1]'));
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('anthropic-ratelimit-output-tokens-limit')).toBe('50');

    expect((await post(ask('[mock input=600 output=60]'), { 'x-api-key': 'mock-bob' })).status).toBe(200);
  });

  it('returns 413 when one request alone exceeds an input token limit', async () => {
    await fetch(`${mock.url}/admin/rate-limits`, { method: 'PUT', body: JSON.stringify({ global: { inputTokens: 1000 } }) });
    const res = await post(ask('[mock input=1001]'));
    expect(res.status).toBe(413);
    expect(res.headers.get('retry-after')).toBeNull();
    expect((await res.json()).error.type).toBe('request_too_large');
  });

  it('clears usage counters when limits are set', async () => {
    const put = () => fetch(`${mock.url}/admin/rate-limits`, { method: 'PUT', body: JSON.stringify({ global: { requests: 1 } }) });
    await put();
    expect((await post(ask('hi'))).status).toBe(200);
    expect((await post(ask('hi'))).status).toBe(429);
    await put();
    expect((await post(ask('hi'))).status).toBe(200);
  });

  it('rejects invalid limits', async () => {
    const res = await fetch(`${mock.url}/admin/rate-limits`, {
      method: 'PUT',
      body: JSON.stringify({ global: { requests: 'lots' } }),
    });
    expect(res.status).toBe(400);
  });

  it('lists recent requests without message content', async () => {
    await post(ask('secret prompt', { stream: true })).then((r) => r.text());
    await post(ask('hi'), {});
    const { requests } = (await (await fetch(`${mock.url}/admin/requests`)).json()) as { requests: RequestLogEntry[] };
    expect(requests).toEqual([
      { at: expect.any(String), method: 'POST', path: '/v1/messages', apiKey: 'mock-alice', model: 'claude-test-1', stream: true, status: 200 },
      { at: expect.any(String), method: 'POST', path: '/v1/messages', apiKey: null, model: 'claude-test-1', stream: false, status: 401 },
    ]);
    expect(JSON.stringify(requests)).not.toContain('secret');
  });
});
