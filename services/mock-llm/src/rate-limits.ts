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
  | { ok: false; reason: 'rate_limited'; headers: Record<string, string>; retryAfterSec: number; kind: Kind }
  | { ok: false; reason: 'too_large'; headers: Record<string, string>; kind: Kind };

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
    this.usage = [];
  }

  reset(): void {
    this.config = emptyConfig();
    this.usage = [];
  }

  /** Admits and records a request, or refuses it without recording. */
  admit(apiKey: string, inputTokens: number, outputTokens: number, now: number): Admission {
    this.usage = this.usage.filter((u) => u.at > now - WINDOW_MS);
    const scopes = this.scopes(apiKey);
    const refusals: { kind: Kind; retryAt: number }[] = [];
    for (const scope of scopes) {
      for (const kind of KINDS) {
        const limit = scope.limits[kind];
        if (limit === undefined) continue;
        const needed = kind === 'requests' ? 1 : kind === 'inputTokens' ? inputTokens : 0;
        if (kind === 'inputTokens' && needed > limit) return { ok: false, reason: 'too_large', headers: this.headers(scopes, now), kind };
        const retryAt = earliestFit(scope.entries, kind, limit, needed, now);
        if (retryAt !== undefined) refusals.push({ kind, retryAt });
      }
    }
    if (refusals.length > 0) {
      const latest = refusals.reduce((a, b) => (b.retryAt > a.retryAt ? b : a));
      const retryAfterSec = Math.max(1, Math.ceil((latest.retryAt - now) / 1000));
      return { ok: false, reason: 'rate_limited', headers: this.headers(scopes, now), retryAfterSec, kind: latest.kind };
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

function fits(used: number, kind: Kind, limit: number, needed: number): boolean {
  return kind === 'outputTokens' ? used < limit : used + needed <= limit;
}

/** Undefined if the request fits now; else the time when enough window entries expire for it to fit. */
function earliestFit(entries: Usage[], kind: Kind, limit: number, needed: number, now: number): number | undefined {
  let used = sum(entries, kind);
  if (fits(used, kind, limit, needed)) return undefined;
  for (const entry of entries) {
    used -= entry[kind];
    if (fits(used, kind, limit, needed)) return entry.at + WINDOW_MS;
  }
  return now + WINDOW_MS;
}
