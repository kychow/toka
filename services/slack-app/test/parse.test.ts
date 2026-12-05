import { describe, expect, it } from 'vitest';
import { formatDuration, formatTokens, parseBorrow, parseDuration, parseTokens, parseUserMention } from '../src/parse.ts';

const limits = { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 };

describe('parseBorrow', () => {
  it('parses the documented example', () => {
    expect(parseBorrow('<@U0SEAN|sean> anthropic 500k 3d', limits)).toEqual({
      ok: true,
      value: { ownerSlackId: 'U0SEAN', provider: 'anthropic', budgetTokens: 500_000, durationSec: 3 * 86400 },
    });
  });

  it('accepts unlabeled mentions, extra spaces and mixed case', () => {
    const r = parseBorrow('  <@W123>   Anthropic  1.5M  12h ', limits);
    expect(r).toEqual({ ok: true, value: { ownerSlackId: 'W123', provider: 'anthropic', budgetTokens: 1_500_000, durationSec: 12 * 3600 } });
  });

  it.each([
    ['', 'Tell me whose key'],
    ['<@U1> anthropic 500k', 'Expected 4 arguments'],
    ['@sean anthropic 500k 3d', "isn't a Slack user mention"],
    ['<@U1> gemini 500k 3d', 'Provider must be'],
    ['<@U1> anthropic lots 3d', "isn't a token amount"],
    ['<@U1> anthropic 0 3d', "isn't a token amount"],
    ['<@U1> anthropic 500k 30m', "isn't a duration"],
    ['<@U1> anthropic 500k forever', "isn't a duration"],
    ['<@U1> anthropic 51m 3d', 'at most 50M'],
    ['<@U1> anthropic 500k 5w', 'at most 30 days'],
  ])('rejects %j with a hint', (text, why) => {
    const r = parseBorrow(text, limits);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain(why);
      expect(r.error).toContain('/borrow @owner');
    }
  });
});

describe('pieces', () => {
  it('parses tokens', () => {
    expect(parseTokens('250000')).toBe(250_000);
    expect(parseTokens('2,000')).toBe(2_000);
    expect(parseTokens('2K')).toBe(2_000);
    expect(parseTokens('-5')).toBeNull();
  });
  it('parses durations', () => {
    expect(parseDuration('1w')).toBe(604_800);
    expect(parseDuration('2 days')).toBe(172_800);
    expect(parseDuration('0h')).toBeNull();
  });
  it('parses mentions', () => {
    expect(parseUserMention('<@U12AB|x y>')).toBe('U12AB');
    expect(parseUserMention('<#C123|general>')).toBeNull();
  });
  it('formats', () => {
    expect(formatTokens(500_000)).toBe('500k');
    expect(formatTokens(1_500_000)).toBe('1.5M');
    expect(formatTokens(999)).toBe('999');
    expect(formatDuration(3 * 86400)).toBe('3 days');
    expect(formatDuration(3600)).toBe('1 hour');
    expect(formatDuration(14 * 86400)).toBe('2 weeks');
  });
});
