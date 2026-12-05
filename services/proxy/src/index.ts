import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sendApiError } from './http.ts';
import { handleJoinGet, handleJoinPost } from './join.ts';
import { handleMessages } from './messages.ts';
import type { ProxyContext, ProxyOptions } from './options.ts';
import { notFoundPage } from './pages.ts';

export type { ProxyOptions } from './options.ts';
export { DEFAULT_MONTHLY_LIMIT, parseLimit } from './join.ts';
export { outOfTokensMessage } from './messages.ts';
export { SseUsageParser, usageFromJson, type SeenUsage } from './usage.ts';

export type Proxy = {
  server: Server;
  listen(port: number): Promise<{ url: string }>;
  close(): Promise<void>;
};

const JOIN_PATH = /^\/join\/([^/]+)$/;

function decodeSegment(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

async function route(ctx: ProxyContext, req: IncomingMessage, res: ServerResponse) {
  const path = (req.url ?? '/').split('?')[0] ?? '/';
  const method = req.method ?? 'GET';

  if (path === '/v1/messages' && method === 'POST') return handleMessages(ctx, req, res);

  const joinMatch = JOIN_PATH.exec(path);
  const code = joinMatch?.[1] ? decodeSegment(joinMatch[1]) : null;
  if (code !== null && (method === 'GET' || method === 'POST')) {
    const action = `/join/${encodeURIComponent(code)}`;
    return method === 'GET' ? handleJoinGet(ctx, code, action, res) : handleJoinPost(ctx, code, action, req, res);
  }

  if (ctx.extraRoutes && (await ctx.extraRoutes(req, res, path))) return;

  req.resume();
  if (path === '/join' || path.startsWith('/join/')) {
    const html = notFoundPage({ testMode: ctx.testMode });
    res.writeHead(404, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(html) });
    return res.end(html);
  }
  sendApiError(res, 404, 'not_found_error', `Toka: ${method} ${path} is not supported.`);
}

/** The Toka proxy: the setup page at `/join/<code>` and `POST /v1/messages`. */
export function createProxy(opts: ProxyOptions): Proxy {
  const ctx: ProxyContext = { ...opts, now: opts.now ?? (() => new Date()), log: opts.log ?? (() => {}) };

  const server = createServer((req, res) => {
    route(ctx, req, res).catch(() => {
      ctx.log('proxy: internal error');
      if (!res.headersSent) sendApiError(res, 500, 'api_error', 'Toka: internal error.');
      else res.destroy();
    });
  });

  return {
    server,
    listen: (port) =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, () => {
          server.off('error', reject);
          resolve({ url: `http://localhost:${(server.address() as AddressInfo).port}` });
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        if (!server.listening) return resolve();
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
