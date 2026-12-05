/** A local stand-in for slack.com/api and response_url, recording every request. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type Recorded = { path: string; method: string; raw: string; body: Record<string, any> };

function parseBody(raw: string, contentType = ''): Record<string, any> {
  if (contentType.includes('json')) return raw ? JSON.parse(raw) : {};
  const out: Record<string, any> = {};
  for (const [k, v] of new URLSearchParams(raw)) {
    try {
      out[k] = /^[[{]/.test(v) ? JSON.parse(v) : v;
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export class FakeSlackApi {
  readonly requests: Recorded[] = [];
  private server!: Server;
  private ts = 100;
  base = '';
  /** User IDs users.info reports as bots. */
  bots = new Set<string>(['UBOTAPP']);
  /** Extra users.info fields per user ID, e.g. `real_name` and `profile`. */
  profiles: Record<string, Record<string, unknown>> = {};

  async start() {
    this.server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        const path = req.url ?? '';
        const body = parseBody(raw, req.headers['content-type']);
        this.requests.push({ path, method: path.replace(/^\/api\//, ''), raw, body });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(this.reply(path, body)));
      });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.base = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop() {
    return new Promise<void>((r) => this.server.close(() => r()));
  }

  private reply(path: string, body: Record<string, any>) {
    if (path.startsWith('/respond')) return { ok: true };
    const method = path.replace(/^\/api\//, '');
    switch (method) {
      case 'chat.postMessage':
        return { ok: true, channel: `D_${body.channel}`, ts: `1700000000.${String(++this.ts).padStart(6, '0')}`, message: {} };
      case 'users.info':
        return body.user === 'UGHOST'
          ? { ok: false, error: 'user_not_found' }
          : { ok: true, user: { id: body.user, name: body.user.toLowerCase(), is_bot: this.bots.has(body.user), deleted: false, ...this.profiles[body.user] } };
      default:
        return { ok: true };
    }
  }

  calls(method: string) {
    return this.requests.filter((r) => r.method === method);
  }

  responses() {
    return this.requests.filter((r) => r.path.startsWith('/respond'));
  }

  clear() {
    this.requests.length = 0;
  }
}
