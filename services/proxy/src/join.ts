import type { IncomingMessage, ServerResponse } from 'node:http';
import { encryptSecret, newTokaKey, sha256Hex } from '@tokenshare/db';
import { BodyTooLarge, readBody } from './http.ts';
import { upstream, type ProxyContext } from './options.ts';
import { expiredPage, failedPage, tooLargePage, formatTokens, joinPage, keyPage, savedPage, type JoinFormState } from './pages.ts';

export const DEFAULT_MONTHLY_LIMIT = 2_000_000;
const MAX_FORM_BYTES = 16 * 1024;
const KEY_CHECK_TIMEOUT_MS = 10_000;

const PAGE_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
};

function sendPage(res: ServerResponse, status: number, html: string) {
  res.writeHead(status, { ...PAGE_HEADERS, 'content-length': Buffer.byteLength(html) });
  res.end(html);
}

async function nameFor(ctx: ProxyContext, slackId: string) {
  try {
    return await ctx.displayName?.(slackId);
  } catch {
    return undefined;
  }
}

/** Parses "2,000,000" style input into a positive safe integer, else null. */
export function parseLimit(raw: string): number | null {
  const cleaned = raw.replace(/[,\s_]/g, '');
  if (!/^\d+$/.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function checkAnthropicKey(ctx: ProxyContext, key: string): Promise<string | null> {
  if (!/^[\x21-\x7e]+$/.test(key)) return "That doesn't look like an API key. Paste it without spaces.";
  if (ctx.testMode) {
    if (key.startsWith('mock-')) return null;
    if (key.startsWith('sk-ant-')) return 'Real Anthropic keys (sk-ant-...) are refused in test mode. Use a made-up key like mock-jacky.';
    return 'In test mode, use a made-up key that starts with mock-, like mock-jacky.';
  }
  try {
    const res = await fetch(upstream(ctx, '/v1/models'), {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
    });
    await res.body?.cancel();
    if (res.status === 200) return null;
    return "That key didn't work with Anthropic. Check it at console.anthropic.com under API keys.";
  } catch {
    return "Couldn't reach Anthropic to check the key. Try again in a minute.";
  }
}

/** `GET /join/<code>`: page 1, or the expired page. */
export async function handleJoinGet(ctx: ProxyContext, code: string, action: string, res: ServerResponse) {
  const opts = { testMode: ctx.testMode };
  const join = await ctx.store.peekJoinCode(sha256Hex(code), ctx.now());
  if (!join) return sendPage(res, 410, expiredPage(opts));
  const person = await ctx.store.getPerson(join.slackId);
  const state: JoinFormState = {
    action,
    name: await nameFor(ctx, join.slackId),
    hasSavedKey: Boolean(person?.anthropicKeyEnc),
    alreadyJoined: Boolean(person),
    limitValue: formatTokens(person?.monthlyLimit ?? DEFAULT_MONTHLY_LIMIT),
  };
  sendPage(res, 200, joinPage(state, opts));
}

/** `POST /join/<code>`: validate, burn the code, save the person, show the key or "saved". */
export async function handleJoinPost(ctx: ProxyContext, code: string, action: string, req: IncomingMessage, res: ServerResponse) {
  const opts = { testMode: ctx.testMode };
  let raw: Buffer;
  try {
    raw = await readBody(req, MAX_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLarge) return sendPage(res, 413, tooLargePage(opts));
    throw err;
  }
  const codeHash = sha256Hex(code);
  const join = await ctx.store.peekJoinCode(codeHash, ctx.now());
  if (!join) return sendPage(res, 410, expiredPage(opts));

  const form = new URLSearchParams(raw.toString('utf8'));
  const keyInput = (form.get('anthropic_key') ?? '').trim();
  const limitInput = (form.get('monthly_limit') ?? '').trim();
  const removeKey = form.get('remove_key') === '1';
  const wantsNewTokaKey = form.get('new_toka_key') === '1';

  const existing = await ctx.store.getPerson(join.slackId);
  const rerender = async (error: string) =>
    sendPage(
      res,
      400,
      joinPage(
        {
          action,
          name: await nameFor(ctx, join.slackId),
          hasSavedKey: Boolean(existing?.anthropicKeyEnc),
          alreadyJoined: Boolean(existing),
          keyValue: keyInput,
          limitValue: limitInput,
          removeKey,
          newTokaKey: wantsNewTokaKey,
          error,
        },
        opts,
      ),
    );

  if (removeKey && keyInput) return rerender('Either enter a new key or tick "Remove my key", not both.');
  const willHaveKey = !removeKey && Boolean(keyInput || existing?.anthropicKeyEnc);
  const typedLimit = parseLimit(limitInput);
  if (typedLimit === null && willHaveKey) return rerender('The monthly token limit must be a whole number above 0, like 2,000,000.');
  const monthlyLimit = typedLimit ?? existing?.monthlyLimit ?? DEFAULT_MONTHLY_LIMIT;
  if (keyInput) {
    const keyError = await checkAnthropicKey(ctx, keyInput);
    if (keyError) return rerender(keyError);
  }

  const now = ctx.now();
  if (!(await ctx.store.useJoinCode(codeHash, now))) return sendPage(res, 410, expiredPage(opts));

  const firstTime = !existing;
  const tokaKey = existing && !wantsNewTokaKey ? undefined : newTokaKey();
  let anthropicKeyEnc: string | undefined;
  try {
    anthropicKeyEnc = removeKey ? undefined : keyInput ? encryptSecret(keyInput, ctx.tokaSecret) : existing?.anthropicKeyEnc;
    await ctx.store.upsertPerson({
      slackId: join.slackId,
      tokaKeyHash: tokaKey ? sha256Hex(tokaKey) : existing!.tokaKeyHash,
      anthropicKeyEnc,
      monthlyLimit,
      joinedAt: existing?.joinedAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
    });
  } catch {
    ctx.log(`join: failed to save ${join.slackId}`);
    return sendPage(res, 500, failedPage(opts));
  }
  ctx.log(`join: ${join.slackId} ${firstTime ? 'joined' : 'changed settings'}`);

  try {
    await ctx.onJoined?.(join.slackId, firstTime);
  } catch {
    ctx.log(`join: onJoined failed for ${join.slackId}`);
  }

  if (tokaKey) return sendPage(res, 200, keyPage(tokaKey, ctx.publicUrl, opts));
  sendPage(res, 200, savedPage({ hasKey: Boolean(anthropicKeyEnc), monthlyLimit }, opts));
}
