import type { Provider } from '@tokenshare/contracts';

export const USAGE = 'Usage: `/borrow @owner <anthropic|openai> <tokens> <duration>`  e.g. `/borrow @sean anthropic 500k 3d`';

export type Limits = { maxTokens: number; maxDurationSec: number };

export type BorrowRequest = {
  ownerSlackId: string;
  provider: Provider;
  budgetTokens: number;
  durationSec: number;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const HOUR = 3600;
const DAY = 24 * HOUR;

/** `<@U123>` or `<@U123|name>`, as Slack sends mentions when `should_escape` is on. */
export function parseUserMention(s: string): string | null {
  const m = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(s);
  return m?.[1] ?? null;
}

/** `500k`, `1.5m`, `250000`, `2,000` → token count. */
export function parseTokens(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(s.replace(/,/g, '').trim());
  if (!m) return null;
  const mult = { '': 1, k: 1_000, m: 1_000_000 }[m[2]!.toLowerCase() as '' | 'k' | 'm'];
  const n = Math.round(Number(m[1]) * mult);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** `12h`, `3d`, `1w` → seconds. Minutes are not accepted (keys shorter than an hour aren't useful). */
export function parseDuration(s: string): number | null {
  const m = /^(\d+)\s*(h|hr|hrs|hours?|d|days?|w|wk|weeks?)$/i.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase()[0] as 'h' | 'd' | 'w';
  const sec = n * { h: HOUR, d: DAY, w: 7 * DAY }[unit];
  return sec > 0 ? sec : null;
}

export function checkLimits(budgetTokens: number, durationSec: number, limits: Limits): string | null {
  if (budgetTokens > limits.maxTokens) return `Token budget can be at most ${formatTokens(limits.maxTokens)}.`;
  if (durationSec > limits.maxDurationSec) return `Duration can be at most ${formatDuration(limits.maxDurationSec)}.`;
  return null;
}

export function parseBorrow(text: string, limits: Limits): ParseResult<BorrowRequest> {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  const fail = (why: string): ParseResult<BorrowRequest> => ({ ok: false, error: `${why}\n${USAGE}` });
  if (parts.length === 0) return fail('Tell me whose key to borrow and how much.');
  if (parts.length !== 4) return fail(`Expected 4 arguments, got ${parts.length}.`);
  const [ownerRaw, providerRaw, tokensRaw, durationRaw] = parts as [string, string, string, string];

  const ownerSlackId = parseUserMention(ownerRaw);
  if (!ownerSlackId) return fail(`\`${ownerRaw}\` isn't a Slack user mention. Type @ and pick the owner from the list.`);

  const provider = providerRaw.toLowerCase();
  if (provider !== 'anthropic' && provider !== 'openai') return fail(`Provider must be \`anthropic\` or \`openai\`, not \`${providerRaw}\`.`);

  const budgetTokens = parseTokens(tokensRaw);
  if (!budgetTokens) return fail(`\`${tokensRaw}\` isn't a token amount. Use a number like \`500k\` or \`2m\`.`);

  const durationSec = parseDuration(durationRaw);
  if (!durationSec) return fail(`\`${durationRaw}\` isn't a duration. Use hours, days or weeks, like \`12h\`, \`3d\` or \`1w\`.`);

  const over = checkLimits(budgetTokens, durationSec, limits);
  if (over) return fail(over);

  return { ok: true, value: { ownerSlackId, provider, budgetTokens, durationSec } };
}

export function formatTokens(n: number): string {
  const trim = (x: number) => String(Number(x.toFixed(2)));
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}k`;
  return String(n);
}

export function formatDuration(sec: number): string {
  if (sec % (7 * DAY) === 0) return plural(sec / (7 * DAY), 'week');
  if (sec % DAY === 0) return plural(sec / DAY, 'day');
  if (sec % HOUR === 0) return plural(sec / HOUR, 'hour');
  const d = Math.floor(sec / DAY);
  const h = Math.round((sec % DAY) / HOUR);
  return d > 0 ? `${plural(d, 'day')} ${plural(h, 'hour')}` : plural(Math.max(1, h), 'hour');
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
