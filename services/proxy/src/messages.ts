import { request as httpRequest, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { choosePayer, countTokens, decryptSecret, nextMonthStart, sha256Hex, type Person } from '@tokenshare/db';
import { BodyTooLarge, HOP_BY_HOP, headerValue, readBody, sendApiError } from './http.ts';
import { upstream, type ProxyContext } from './options.ts';
import { SseUsageParser, usageFromJson, type SeenUsage } from './usage.ts';

const MAX_REQUEST_BYTES = 32 * 1024 * 1024;
const MAX_JSON_REPLY_BYTES = 16 * 1024 * 1024;

/** The 402 message, naming the 1st of next month (UTC), e.g. "Jan 1". */
export function outOfTokensMessage(now: Date) {
  const month = nextMonthStart(now).toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  return `Toka: you're out of tokens. Your limit resets on ${month} 1. To keep going, ask a teammate with \`/toka borrow\` in Slack.`;
}

function presentedKeys(req: IncomingMessage): string[] {
  const keys: string[] = [];
  const bearer = /^Bearer\s+(\S+)\s*$/i.exec(headerValue(req, 'authorization') ?? '')?.[1];
  if (bearer) keys.push(bearer);
  const apiKey = headerValue(req, 'x-api-key')?.trim();
  if (apiKey && apiKey !== bearer) keys.push(apiKey);
  return keys;
}

async function authenticate(ctx: ProxyContext, req: IncomingMessage): Promise<Person | null> {
  for (const key of presentedKeys(req)) {
    const person = await ctx.store.getPersonByKeyHash(sha256Hex(key));
    if (person) return person;
  }
  return null;
}

function requestModel(body: Buffer): string | undefined {
  try {
    const parsed: unknown = JSON.parse(body.toString('utf8'));
    if (typeof parsed === 'object' && parsed !== null && 'model' in parsed && typeof parsed.model === 'string') return parsed.model;
  } catch {
    return undefined;
  }
  return undefined;
}

/** choosePayer, retried once if the chosen payer's key vanished before it could be read. */
async function choosePayerWithKey(ctx: ProxyContext, person: Person, now: Date) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const payer = await choosePayer(ctx.store, person.slackId, now);
    if (!payer) return null;
    const payerPerson = await ctx.store.getPerson(payer.payerSlackId);
    if (payerPerson?.anthropicKeyEnc) return { payer, keyEnc: payerPerson.anthropicKeyEnc };
  }
  return null;
}

function upstreamHeaders(req: IncomingMessage, payerKey: string, bodyLength: number): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (name.startsWith('anthropic-') && value !== undefined) out[name] = value;
  }
  const contentType = headerValue(req, 'content-type');
  if (contentType) out['content-type'] = contentType;
  out['x-api-key'] = payerKey;
  out['accept-encoding'] = 'identity';
  out['content-length'] = bodyLength;
  return out;
}

function replyHeaders(headers: IncomingHttpHeaders, streaming: boolean): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || HOP_BY_HOP.has(name)) continue;
    if (streaming && name === 'content-length') continue;
    out[name] = value;
  }
  return out;
}

/** `POST /v1/messages`: authenticate, pick a payer, forward, stream back, record usage. */
export async function handleMessages(ctx: ProxyContext, req: IncomingMessage, res: ServerResponse) {
  const person = await authenticate(ctx, req);
  if (!person) {
    req.resume();
    return sendApiError(res, 401, 'authentication_error', 'Toka: invalid Toka key. Run `/toka join` in Slack to get one.');
  }

  let body: Buffer;
  try {
    body = await readBody(req, MAX_REQUEST_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLarge) return sendApiError(res, 413, 'request_too_large', 'Toka: request body too large.');
    throw err;
  }

  const now = ctx.now();
  const chosen = await choosePayerWithKey(ctx, person, now);
  if (!chosen) {
    ctx.log(`proxy: ${person.slackId} is out of tokens`);
    return sendApiError(res, 402, 'billing_error', outOfTokensMessage(now), { 'x-should-retry': 'false' });
  }
  const { payer } = chosen;
  let payerKey: string;
  try {
    payerKey = decryptSecret(chosen.keyEnc, ctx.tokaSecret);
  } catch {
    ctx.log(`proxy: could not read the Anthropic key of ${payer.payerSlackId}`);
    return sendApiError(res, 500, 'api_error', "Toka: couldn't read the payer's Anthropic key.");
  }

  const fallbackModel = requestModel(body) ?? 'unknown';
  let recorded = false;
  const record = async (seen: SeenUsage | null) => {
    if (recorded || !seen) return;
    recorded = true;
    const counts = { input: seen.input, output: seen.output, cacheWrite: seen.cacheWrite, cacheRead: seen.cacheRead };
    try {
      await ctx.store.recordUsage({
        at: now.toISOString(),
        requesterSlackId: person.slackId,
        payerSlackId: payer.payerSlackId,
        grantId: payer.grantId,
        model: seen.model ?? fallbackModel,
        ...counts,
        counted: countTokens(counts),
      });
    } catch {
      ctx.log(`proxy: failed to record usage for ${person.slackId}`);
    }
  };

  const target = new URL(upstream(ctx, '/v1/messages'));
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

  await new Promise<void>((resolve) => {
    const upstreamReq = send(target, { method: 'POST', headers: upstreamHeaders(req, payerKey, body.length) });
    let finish: () => SeenUsage | null = () => null;

    res.on('close', () => {
      if (res.writableFinished) return;
      upstreamReq.destroy();
      void record(finish()).then(resolve);
    });

    upstreamReq.on('error', () => {
      if (res.destroyed) return;
      if (!res.headersSent) {
        ctx.log('proxy: upstream unreachable');
        sendApiError(res, 502, 'api_error', "Toka: couldn't reach the Anthropic API.");
        resolve();
      } else {
        res.destroy();
      }
    });

    upstreamReq.on('response', (upRes) => {
      const status = upRes.statusCode ?? 502;
      const ok = status >= 200 && status < 300;
      const streaming = (upRes.headers['content-type'] ?? '').includes('text/event-stream');
      res.writeHead(status, replyHeaders(upRes.headers, streaming));
      res.flushHeaders();

      if (ok && streaming) {
        const parser = new SseUsageParser();
        upRes.on('data', (chunk: Buffer) => parser.push(chunk));
        finish = () => {
          parser.end();
          return parser.usage();
        };
      } else if (ok) {
        const chunks: Buffer[] = [];
        let size = 0;
        upRes.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size <= MAX_JSON_REPLY_BYTES) chunks.push(chunk);
        });
        finish = () => usageFromJson(Buffer.concat(chunks));
      }

      upRes.on('data', (chunk: Buffer) => {
        if (res.write(chunk)) return;
        upRes.pause();
        res.once('drain', () => upRes.resume());
      });
      upRes.on('end', () => {
        res.end();
        ctx.log(`proxy: ${person.slackId} paid by ${payer.payerSlackId} status ${status}`);
        void record(finish()).then(resolve);
      });
      upRes.on('error', () => res.destroy());
      upRes.on('close', () => {
        if (!upRes.complete) res.destroy();
      });
    });

    upstreamReq.end(body);
  });
}
