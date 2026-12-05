/** Per-minute limits; a missing field means no limit of that kind. */
export type Limits = { requests?: number; inputTokens?: number; outputTokens?: number };

/** Body of `PUT /admin/rate-limits` and reply of `GET /admin/rate-limits`. */
export type RateLimitConfig = { global: Limits; keys: Record<string, Limits> };

type Kind = keyof Limits;
type Usage = { at: number; apiKey: string; requests: number; inputTokens: number; outputTokens: number };
type Scope = { limits: Limits; entries: Usage[] };

const WINDOW_MS = 60_000;
const KINDS: Kind[] = ['requests', 'inputTokens', 'outputTokens'];
const HEADER_NAMES: Record<Kind, string> = {
  requests: 'requests',
  inputTokens: 'input-tokens',
  outputTokens: 'output-tokens',
};

export type Admission =
  | { ok: true; headers: Record<string, string> }
  | { ok: false; headers: Record<string, string>; retryAfterSec: number; kind: Kind };

export function emptyConfig(): RateLimitConfig {
  return { global: {}, keys: {} };
}

/** Validates an admin body into a config, or returns an error message. */
export function parseConfig(body: unknown): RateLimitConfig | string {
  if (typeof body !== 'object' || body === null) return 'body must be a JSON object';
  const { global = {}, keys = {} } = body as { global?: unknown; keys?: unknown };
  const parsedGlobal = parseLimits(global, 'global');
  if (typeof parsedGlobal === 'string') return parsedGlobal;
  if (typeof keys !== 'object' || keys === null || Array.isArray(keys)) return 'keys must be an object';
  const parsedKeys: Record<string, Limits> = {};
  for (const [apiKey, limits] of Object.entries(keys)) {
    const parsed = parseLimits(limits, `keys.${apiKey}`);
    if (typeof parsed === 'string') return parsed;
    parsedKeys[apiKey] = parsed;
  }
  return { global: parsedGlobal, keys: parsedKeys };
}

function parseLimits(value: unknown, where: string): Limits | string {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${where} must be an object`;
  const limits: Limits = {};
  for (const kind of KINDS) {
    const n = (value as Record<string, unknown>)[kind];
    if (n === undefined || n === null) continue;
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 0) return `${where}.${kind} must be a non-negative integer`;
    limits[kind] = n;
  }
  return limits;
}

/** Sliding one-minute rate limiter, global and per api key. */
export class RateLimiter {
  private config = emptyConfig();
  private usage: Usage[] = [];

  getConfig(): RateLimitConfig {
    return structuredClone(this.config);
  }

  setConfig(config: RateLimitConfig): void {
    this.config = structuredClone(config);
  }

  reset(): void {
    this.config = emptyConfig();
    this.usage = [];
  }

  /** Admits and records a request, or refuses it without recording. */
  admit(apiKey: string, inputTokens: number, outputTokens: number, now: number): Admission {
    this.usage = this.usage.filter((u) => u.at > now - WINDOW_MS);
    const scopes = this.scopes(apiKey);
    for (const scope of scopes) {
      for (const kind of KINDS) {
        const limit = scope.limits[kind];
        if (limit === undefined) continue;
        const used = sum(scope.entries, kind);
        const exceeded = kind === 'outputTokens' ? used >= limit : used + (kind === 'requests' ? 1 : inputTokens) > limit;
        if (exceeded) {
          const headers = this.headers(scopes, now);
          return { ok: false, headers, retryAfterSec: retryAfterSec(scope.entries, now), kind };
        }
      }
    }
    this.usage.push({ at: now, apiKey, requests: 1, inputTokens, outputTokens });
    return { ok: true, headers: this.headers(this.scopes(apiKey), now) };
  }

  private scopes(apiKey: string): Scope[] {
    const scopes: Scope[] = [{ limits: this.config.global, entries: this.usage }];
    const keyLimits = this.config.keys[apiKey];
    if (keyLimits) scopes.push({ limits: keyLimits, entries: this.usage.filter((u) => u.apiKey === apiKey) });
    return scopes;
  }

  private headers(scopes: Scope[], now: number): Record<string, string> {
    const headers: Record<string, string> = {};
    for (const kind of KINDS) {
      let tightest: { limit: number; remaining: number; reset: number } | undefined;
      for (const scope of scopes) {
        const limit = scope.limits[kind];
        if (limit === undefined) continue;
        const remaining = Math.max(0, limit - sum(scope.entries, kind));
        if (!tightest || remaining < tightest.remaining) tightest = { limit, remaining, reset: resetAt(scope.entries, now) };
      }
      if (!tightest) continue;
      const name = HEADER_NAMES[kind];
      headers[`anthropic-ratelimit-${name}-limit`] = String(tightest.limit);
      headers[`anthropic-ratelimit-${name}-remaining`] = String(tightest.remaining);
      headers[`anthropic-ratelimit-${name}-reset`] = new Date(tightest.reset).toISOString();
    }
    return headers;
  }
}

function sum(entries: Usage[], kind: Kind): number {
  return entries.reduce((total, u) => total + u[kind], 0);
}

function resetAt(entries: Usage[], now: number): number {
  const oldest = entries[0];
  return oldest ? oldest.at + WINDOW_MS : now + WINDOW_MS;
}

function retryAfterSec(entries: Usage[], now: number): number {
  return Math.max(1, Math.ceil((resetAt(entries, now) - now) / 1000));
}
