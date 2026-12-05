export const EXAMPLE = 'For example: `/toka borrow @sean 50k` or `/toka borrow @sean 50k 1w`';

export const HELP = [
  '*Toka commands*',
  '• `/toka join` sends you a private setup link. Run it again to change your settings.',
  '• `/toka borrow @sean 50k` asks Sean to lend you 50k tokens for 3 days.',
  '• `/toka borrow @sean 50k 1w` does the same for a week. Durations can be hours (`12h`), days (`3d`) or weeks (`1w`), up to 30 days.',
  "• `/toka status` shows your monthly limit, what's left, and your loans.",
  'Amounts can be written as `50k`, `2m` or `50000`.',
].join('\n');

export type Limits = { maxTokens: number; maxDurationSec: number };

export type BorrowRequest = {
  ownerSlackId: string;
  budgetTokens: number;
  durationSec: number;
};

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export type Subcommand = { name: 'help' | 'join' | 'status' } | { name: 'borrow'; args: string } | { name: 'unknown'; word: string };

const HOUR = 3600;
const DAY = 24 * HOUR;
export const DEFAULT_DURATION_SEC = 3 * DAY;

export function parseSubcommand(text: string): Subcommand {
  const trimmed = text.trim();
  const [word = '', ...rest] = trimmed.split(/\s+/);
  switch (word.toLowerCase()) {
    case '':
    case 'help':
      return { name: 'help' };
    case 'join':
      return { name: 'join' };
    case 'status':
      return { name: 'status' };
    case 'borrow':
      return { name: 'borrow', args: rest.join(' ') };
    default:
      return { name: 'unknown', word };
  }
}

/** `<@U123>` or `<@U123|name>`, as Slack sends mentions when `should_escape` is on. */
export function parseUserMention(s: string): string | null {
  const m = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(s);
  return m?.[1] ?? null;
}

/** `50k`, `1.5m`, `50000`, `2,000` → token count. */
export function parseTokens(s: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(s.replace(/,/g, '').trim());
  if (!m) return null;
  const mult = { '': 1, k: 1_000, m: 1_000_000 }[m[2]!.toLowerCase() as '' | 'k' | 'm'];
  const n = Math.round(Number(m[1]) * mult);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** `12h`, `3d`, `1w` → seconds. */
export function parseDuration(s: string): number | null {
  const m = /^(\d+)\s*(h|hr|hrs|hours?|d|days?|w|wk|weeks?)$/i.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2]!.toLowerCase()[0] as 'h' | 'd' | 'w';
  const sec = n * { h: HOUR, d: DAY, w: 7 * DAY }[unit];
  return sec > 0 ? sec : null;
}

export const overLimitsMessage = (limits: Limits) =>
  `Loans can be at most ${formatTokens(limits.maxTokens)} tokens and ${formatDuration(limits.maxDurationSec)}.`;

export function checkLimits(budgetTokens: number, durationSec: number, limits: Limits): string | null {
  return budgetTokens > limits.maxTokens || durationSec > limits.maxDurationSec ? overLimitsMessage(limits) : null;
}

/** The arguments after `/toka borrow`: `@user <amount> [duration]`. */
export function parseBorrow(args: string, limits: Limits): ParseResult<BorrowRequest> {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  const fail = (why: string): ParseResult<BorrowRequest> => ({ ok: false, error: `${why}\n${EXAMPLE}` });
  if (parts.length === 0) return fail('Tell me who to borrow from and how much.');
  if (parts.length === 1) return fail('Tell me how many tokens to borrow.');
  if (parts.length > 3) return fail(`Expected a person, an amount and an optional duration, but got ${parts.length} words.`);
  const [ownerRaw, tokensRaw, durationRaw] = parts as [string, string, string | undefined];

  const ownerSlackId = parseUserMention(ownerRaw);
  if (!ownerSlackId) return fail(`\`${ownerRaw}\` isn't a Slack user. Type @ and pick the person from the list.`);

  const budgetTokens = parseTokens(tokensRaw);
  if (!budgetTokens) return fail(`\`${tokensRaw}\` isn't an amount. Use a number like \`50k\`, \`2m\` or \`50000\`.`);

  const durationSec = durationRaw === undefined ? DEFAULT_DURATION_SEC : parseDuration(durationRaw);
  if (!durationSec) return fail(`\`${durationRaw}\` isn't a duration. Use hours, days or weeks, like \`12h\`, \`3d\` or \`1w\`.`);

  const over = checkLimits(budgetTokens, durationSec, limits);
  if (over) return { ok: false, error: over };

  return { ok: true, value: { ownerSlackId, budgetTokens, durationSec } };
}

export function formatTokens(n: number): string {
  const trim = (x: number) => String(Number(x.toFixed(2)));
  if (n >= 1_000_000) return `${trim(n / 1_000_000)}M`;
  if (n >= 1_000) return `${trim(n / 1_000)}k`;
  return String(n);
}

export const formatNumber = (n: number) => n.toLocaleString('en-US');

export function formatDuration(sec: number): string {
  if (sec % (7 * DAY) === 0) return plural(sec / (7 * DAY), 'week');
  if (sec % DAY === 0) return plural(sec / DAY, 'day');
  if (sec % HOUR === 0) return plural(sec / HOUR, 'hour');
  const d = Math.floor(sec / DAY);
  const h = Math.round((sec % DAY) / HOUR);
  return d > 0 ? `${plural(d, 'day')} ${plural(h, 'hour')}` : plural(Math.max(1, h), 'hour');
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
