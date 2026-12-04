/**
 * The notifier's HTTP routes. So far only `POST /cli/redeem`, which trades a
 * one-time login code from the Slack DM for the borrowed key. The usage and
 * session-end routes (rest of workstream C) mount here later.
 *
 * The key is in the response body and nowhere else: never in logs, errors or
 * headers.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { redeemReveal, type Store } from '@tokenshare/db';
import { z } from 'zod';

export const RedeemRequest = z.object({ code: z.string().max(200) });

export const RedeemResponse = z.object({
  grantId: z.string(),
  provider: z.enum(['anthropic', 'openai']),
  models: z.array(z.string()),
  budgetTokens: z.number(),
  expiresAt: z.string(),
  baseUrl: z.string(),
  key: z.string(),
});
export type RedeemResponse = z.infer<typeof RedeemResponse>;

export type NotifierDeps = {
  store: Store;
  /** The LiteLLM proxy URL the borrowed key works against. */
  gatewayUrl: string;
  now?: () => Date;
  log?: (line: string) => void;
};

const MAX_BODY_BYTES = 4096;

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'body_too_large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_json');
  }
}

export async function handleRedeem(deps: NotifierDeps, body: unknown): Promise<RedeemResponse> {
  const parsed = RedeemRequest.safeParse(body);
  if (!parsed.success) throw new HttpError(400, 'missing_code');
  const now = deps.now?.() ?? new Date();
  const redeemed = await redeemReveal(deps.store, parsed.data.code.trim(), now);
  if (!redeemed) throw new HttpError(410, 'code_invalid_used_or_expired');
  const grant = await deps.store.getGrant(redeemed.grantId);
  if (!grant || grant.status !== 'active' || new Date(grant.expiresAt) <= now) throw new HttpError(410, 'grant_not_active');
  return {
    grantId: grant.id,
    provider: grant.provider,
    models: grant.models,
    budgetTokens: grant.budgetTokens,
    expiresAt: grant.expiresAt,
    baseUrl: deps.gatewayUrl,
    key: redeemed.plaintext,
  };
}

export function createNotifierServer(deps: NotifierDeps): Server {
  const log = deps.log ?? (() => {});
  return createServer(async (req, res) => {
    const path = (req.url ?? '').split('?')[0];
    try {
      if (path !== '/cli/redeem') throw new HttpError(404, 'not_found');
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed');
      const result = await handleRedeem(deps, await readJson(req));
      log(`redeem ok grant=${result.grantId}`);
      send(res, 200, result);
    } catch (e) {
      if (e instanceof HttpError) {
        if (path === '/cli/redeem') log(`redeem refused: ${e.code}`);
        return send(res, e.status, { error: e.code });
      }
      log(`redeem failed: ${e instanceof Error ? e.name : 'error'}`);
      send(res, 500, { error: 'internal' });
    }
  });
}

export async function startNotifier(deps: NotifierDeps & { port: number; host?: string }) {
  const server = createNotifierServer(deps);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(deps.port, deps.host ?? '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return { server, port, url: `http://${deps.host ?? '127.0.0.1'}:${port}` };
}
