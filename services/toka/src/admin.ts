/**
 * Test-mode admin API on the proxy port, so testers can drive the control
 * plane with curl. Every action goes through the Slack app's GrantService,
 * so the checks and DMs are the same as clicking in Slack. Responses never
 * contain keys, key hashes or encrypted keys.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GrantRecord, Store, UsageRow } from '@tokenshare/db';
import { DEFAULT_DURATION_SEC, parseDuration, parseTokens, type SlackApp } from '@tokenshare/slack-app';

export type AdminDeps = {
  store: Store;
  slackApp: Pick<SlackApp, 'grants' | 'joinUrl'>;
  token: string;
  /** Gets the action and Slack or loan IDs only. */
  log?: (msg: string) => void;
};

type Reply = { status: number; body: unknown };

const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_USAGE_ROWS = 50;
const MAX_USAGE_ROWS = 500;
const LOAN_ACTION = /^\/admin\/loans\/([^/]+)\/(approve|deny|end)$/;
const STATUS_PATH = /^\/admin\/status\/([^/]+)$/;
const SLACK_ID = /^[UW][A-Z0-9]{2,20}$/;
const BAD_SLACK_ID = (field: string) => `${field} must be a Slack member ID like U012ABCDEF.`;

const ok = (body: unknown, status = 200): Reply => ({ status, body });
const err = (status: number, error: string): Reply => ({ status, body: { error } });

const digest = (s: string) => createHash('sha256').update(s).digest();

function bearer(req: IncomingMessage): string | null {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '');
  return m?.[1] ?? null;
}

function authorized(req: IncomingMessage, token: string): boolean {
  const given = bearer(req);
  return given !== null && timingSafeEqual(digest(given), digest(token));
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const slackId = (v: unknown) => {
  const t = typeof v === 'string' ? v.trim() : '';
  return SLACK_ID.test(t) ? t : null;
};

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : null);

export const loanJson = (g: GrantRecord) => ({
  id: g.id,
  lender: g.ownerSlackId,
  borrower: g.requesterSlackId,
  tokens: g.budgetTokens,
  durationSec: g.durationSec,
  createdAt: g.createdAt,
  expiresAt: g.expiresAt,
  status: g.status,
});

const usageJson = (u: UsageRow) => ({
  at: u.at,
  requester: u.requesterSlackId,
  payer: u.payerSlackId,
  loanId: u.grantId ?? null,
  model: u.model,
  input: u.input,
  output: u.output,
  cacheWrite: u.cacheWrite,
  cacheRead: u.cacheRead,
  counted: u.counted,
});

export function createAdminRoutes(deps: AdminDeps) {
  const { store, slackApp, token } = deps;
  const log = deps.log ?? (() => {});
  const { grants } = slackApp;

  async function status(id: string): Promise<Reply> {
    log(`admin: status for ${id}`);
    const s = await grants.status(id);
    const row = (other: 'lender' | 'borrower') => (r: { grant: GrantRecord; left: number }) => ({
      id: r.grant.id,
      [other]: other === 'lender' ? r.grant.ownerSlackId : r.grant.requesterSlackId,
      tokens: r.grant.budgetTokens,
      tokensLeft: r.left,
      expiresAt: r.grant.expiresAt,
      status: r.grant.status,
    });
    return ok({
      slackId: id,
      joined: s.joined,
      limit: s.limit,
      used: s.used,
      lentOut: s.lentOut,
      left: s.left,
      resetsAt: s.resets.toISOString(),
      lent: s.lent.map(row('borrower')),
      borrowed: s.borrowed.map(row('lender')),
    });
  }

  async function usage(url: URL): Promise<Reply> {
    const raw = url.searchParams.get('slackId');
    if (!raw) return err(400, 'Add ?slackId=U... to the URL.');
    const id = slackId(raw);
    if (!id) return err(400, BAD_SLACK_ID('slackId'));
    const limitRaw = url.searchParams.get('limit');
    const limit = limitRaw === null ? DEFAULT_USAGE_ROWS : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_USAGE_ROWS) return err(400, `limit must be a whole number from 1 to ${MAX_USAGE_ROWS}.`);
    log(`admin: usage for ${id}`);
    return ok({ slackId: id, usage: (await store.listUsage(id, limit)).map(usageJson) });
  }

  async function joinCode(body: Record<string, unknown>): Promise<Reply> {
    if (body.slackId === undefined) return err(400, 'Send {"slackId":"U..."}.');
    const id = slackId(body.slackId);
    if (!id) return err(400, BAD_SLACK_ID('slackId'));
    if (body.rejoin !== true && (await store.getPerson(id))) {
      return err(409, `${id} has already joined. Send {"slackId":"${id}","rejoin":true} for a link that changes their settings.`);
    }
    log(`admin: join link for ${id}`);
    return ok({ url: await slackApp.joinUrl(id) }, 201);
  }

  async function borrow(body: Record<string, unknown>): Promise<Reply> {
    const tokensRaw = text(body.tokens);
    if (body.lender === undefined || body.borrower === undefined || !tokensRaw) return err(400, 'Send {"lender":"U...","borrower":"U...","tokens":"50k","duration":"3d"} (duration is optional).');
    const lender = slackId(body.lender);
    if (!lender) return err(400, BAD_SLACK_ID('lender'));
    const borrower = slackId(body.borrower);
    if (!borrower) return err(400, BAD_SLACK_ID('borrower'));
    const budgetTokens = parseTokens(tokensRaw);
    if (!budgetTokens) return err(400, `\`${tokensRaw}\` isn't an amount. Use a number like \`50k\`, \`2m\` or \`50000\`.`);
    const durationRaw = text(body.duration);
    const durationSec = durationRaw === null ? DEFAULT_DURATION_SEC : parseDuration(durationRaw);
    if (!durationSec) return err(400, `\`${durationRaw}\` isn't a duration. Use hours, days or weeks, like \`12h\`, \`3d\` or \`1w\`.`);
    log(`admin: borrow ${budgetTokens} tokens for ${borrower} from ${lender}`);
    const r = await grants.requestBorrow(borrower, { ownerSlackId: lender, budgetTokens, durationSec });
    return r.ok ? ok({ loan: loanJson(r.grant) }, 201) : err(400, r.error);
  }

  async function loanAction(id: string, action: 'approve' | 'deny' | 'end'): Promise<Reply> {
    const g = await store.getGrant(id);
    if (!g) return err(404, 'No loan with that id.');
    const lender = g.ownerSlackId;
    log(`admin: ${action} ${id} as ${lender}`);
    const r = action === 'approve' ? await grants.approve(id, lender) : action === 'deny' ? await grants.deny(id, lender) : await grants.revoke(id, lender);
    return r.ok ? ok({ loan: loanJson(r.grant) }) : err(409, r.error);
  }

  async function dispatch(req: IncomingMessage, path: string): Promise<Reply> {
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', 'http://toka.local');
    const decode = (s: string) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return null;
      }
    };

    if (method === 'GET' && path === '/admin/usage') return usage(url);
    const statusMatch = STATUS_PATH.exec(path);
    if (method === 'GET' && statusMatch) {
      const id = slackId(decode(statusMatch[1]!));
      return id ? status(id) : err(400, BAD_SLACK_ID('The Slack ID in the path'));
    }
    if (method !== 'POST') return err(404, `${method} ${path} is not an admin route.`);

    const body = await readJson(req);
    if (!body) return err(400, 'The body must be a JSON object.');
    if (path === '/admin/join-codes') return joinCode(body);
    if (path === '/admin/loans') return borrow(body);
    const actionMatch = LOAN_ACTION.exec(path);
    const id = actionMatch ? decode(actionMatch[1]!) : null;
    if (actionMatch && id) return loanAction(id, actionMatch[2] as 'approve' | 'deny' | 'end');
    return err(404, `${method} ${path} is not an admin route.`);
  }

  return async function adminRoutes(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    if (path !== '/admin' && !path.startsWith('/admin/')) return false;
    let reply: Reply;
    if (!authorized(req, token)) {
      req.resume();
      reply = err(401, 'Send Authorization: Bearer <TOKA_ADMIN_TOKEN>.');
    } else {
      reply = await dispatch(req, path);
      req.resume();
    }
    const json = JSON.stringify(reply.body);
    res.writeHead(reply.status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(json) });
    res.end(json);
    return true;
  };
}
