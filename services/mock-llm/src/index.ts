import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RateLimiter, parseConfig } from './rate-limits.ts';
import { latestUserText, parseTag, type MockTag } from './tags.ts';

export { parseTag, latestUserText, type MockTag } from './tags.ts';
export type { Limits, RateLimitConfig } from './rate-limits.ts';

/** One entry of `GET /admin/requests`. Message content is never kept. */
export type RequestLogEntry = {
  at: string;
  method: string;
  path: string;
  apiKey: string | null;
  model: string | null;
  stream: boolean;
  status: number;
};

export type MockLlm = { url: string; close(): Promise<void> };

const MAX_LOGGED_REQUESTS = 200;
const STREAM_DELAY_MS = 15;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const TOO_LARGE = Symbol('too large');
const INVALID = Symbol('invalid');

const ERROR_TYPES: Record<number, string> = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  402: 'billing_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  529: 'overloaded_error',
};

export function errorTypeFor(status: number): string {
  return ERROR_TYPES[status] ?? (status >= 500 ? 'api_error' : 'invalid_request_error');
}

/** Starts the fake Anthropic server. Port 0 or omitted picks a random free port. */
export async function startMockLlm(opts: { port?: number } = {}): Promise<MockLlm> {
  const limiter = new RateLimiter();
  const log: RequestLogEntry[] = [];

  const server = createServer((req, res) => {
    handle(req, res, limiter, log).catch(() => {
      if (!res.headersSent) sendError(res, 500, 'mock-llm internal error');
      else res.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, limiter: RateLimiter, log: RequestLogEntry[]) {
  const path = (req.url ?? '/').split('?')[0] ?? '/';
  const method = req.method ?? 'GET';
  const apiKey = headerValue(req, 'x-api-key');

  if (path.startsWith('/admin/')) return handleAdmin(req, res, method, path, limiter, log);

  const entry: RequestLogEntry = { at: new Date().toISOString(), method, path, apiKey, model: null, stream: false, status: 0 };
  res.on('finish', () => remember(log, entry));
  res.on('close', () => remember(log, entry));
  const send = (status: number) => (entry.status = status);

  if (method === 'POST' && path === '/v1/messages') {
    const parsed = await readJson(req);
    if (parsed === TOO_LARGE) return sendError(res, send(413), 'request body exceeds 32 MB');
    const body = parsed === INVALID ? undefined : parsed;
    const request = (body ?? {}) as { model?: unknown; stream?: unknown; messages?: unknown };
    entry.model = typeof request.model === 'string' ? request.model : null;
    entry.stream = request.stream === true;
    if (!apiKey) return sendError(res, send(401), 'x-api-key header is required');
    if (body === undefined) return sendError(res, send(400), 'request body must be JSON');
    if (!Array.isArray(request.messages)) return sendError(res, send(400), 'messages: field required');

    const tag = parseTag(latestUserText(request.messages));
    const admission = limiter.admit(apiKey, tag.input + tag.cacheWrite, tag.output, Date.now());
    for (const [name, value] of Object.entries(admission.headers)) res.setHeader(name, value);
    if (!admission.ok && admission.reason === 'too_large') {
      return sendError(res, send(413), `Request alone exceeds the mock ${admission.kind} per minute limit`);
    }
    if (!admission.ok) {
      res.setHeader('retry-after', String(admission.retryAfterSec));
      return sendError(res, send(429), `Mock rate limit exceeded (${admission.kind} per minute)`);
    }
    if (tag.error !== undefined && tag.error >= 400 && tag.error <= 599) {
      if (tag.error === 429) res.setHeader('retry-after', '1');
      return sendError(res, send(tag.error), `Mock error ${tag.error}`);
    }

    const model = entry.model ?? 'mock-model';
    const text = `Paid by ${apiKey}`;
    if (entry.stream) return stream(res, send(200), model, text, tag);
    return sendJson(res, send(200), message(model, text, tag));
  }

  if (method === 'GET' && path === '/v1/models') {
    if (!apiKey?.startsWith('mock-')) return sendError(res, send(401), 'invalid x-api-key');
    return sendJson(res, send(200), {
      data: [{ type: 'model', id: 'mock-model', display_name: 'Mock Model', created_at: '2026-01-01T00:00:00Z' }],
      has_more: false,
      first_id: 'mock-model',
      last_id: 'mock-model',
    });
  }

  return sendError(res, send(404), `Not found: ${method} ${path}`);
}

async function handleAdmin(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
  limiter: RateLimiter,
  log: RequestLogEntry[],
) {
  if (path === '/admin/rate-limits' && method === 'GET') return sendJson(res, 200, limiter.getConfig());
  if (path === '/admin/rate-limits' && (method === 'PUT' || method === 'POST')) {
    const parsed = await readJson(req);
    if (parsed === TOO_LARGE) return sendError(res, 413, 'request body exceeds 32 MB');
    const config = parseConfig(parsed === INVALID ? undefined : parsed);
    if (typeof config === 'string') return sendError(res, 400, config);
    limiter.setConfig(config);
    return sendJson(res, 200, limiter.getConfig());
  }
  if (path === '/admin/reset' && method === 'POST') {
    limiter.reset();
    log.length = 0;
    return sendJson(res, 200, { ok: true });
  }
  if (path === '/admin/requests' && method === 'GET') return sendJson(res, 200, { requests: log });
  return sendError(res, 404, `Not found: ${method} ${path}`);
}

function remember(log: RequestLogEntry[], entry: RequestLogEntry) {
  if (log.includes(entry)) return;
  log.push(entry);
  if (log.length > MAX_LOGGED_REQUESTS) log.splice(0, log.length - MAX_LOGGED_REQUESTS);
}

function usage(tag: MockTag, outputTokens: number) {
  return {
    input_tokens: tag.input,
    cache_creation_input_tokens: tag.cacheWrite,
    cache_read_input_tokens: tag.cacheRead,
    output_tokens: outputTokens,
  };
}

function message(model: string, text: string, tag: MockTag) {
  return {
    id: newId('msg_mock_'),
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: usage(tag, tag.output),
  };
}

async function stream(res: ServerResponse, status: number, model: string, text: string, tag: MockTag) {
  res.writeHead(status, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'request-id': newId('req_mock_'),
  });
  const half = Math.ceil(text.length / 2);
  const chunks = [text.slice(0, half), text.slice(half)];
  const events: [string, unknown][] = [
    ['message_start', { type: 'message_start', message: { ...message(model, '', tag), content: [], stop_reason: null, usage: usage(tag, 1) } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['ping', { type: 'ping' }],
    ...chunks.map((chunk): [string, unknown] => [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: chunk } },
    ]),
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: usage(tag, tag.output) },
    ],
    ['message_stop', { type: 'message_stop' }],
  ];
  for (const [index, [event, data]] of events.entries()) {
    if (res.destroyed) return;
    if (index > 0) await delay(STREAM_DELAY_MS);
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
  res.end();
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  if (!res.hasHeader('request-id')) res.setHeader('request-id', newId('req_mock_'));
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendError(res: ServerResponse, status: number, messageText: string) {
  sendJson(res, status, { type: 'error', error: { type: errorTypeFor(status), message: messageText } });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  if (size > MAX_BODY_BYTES) return TOO_LARGE;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return INVALID;
  }
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name];
  const first = Array.isArray(value) ? value[0] : value;
  return first ? first : null;
}

function newId(prefix: string): string {
  return prefix + randomBytes(12).toString('hex');
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
