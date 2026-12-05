import { describe, expect, it } from 'vitest';
import { formatDuration, formatTokens, parseBorrow, parseDuration, parseSubcommand, parseTokens, parseUserMention } from '../src/parse.ts';

const limits = { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 };

describe('parseSubcommand', () => {
  it.each([
    ['', { name: 'help' }],
    ['  help ', { name: 'help' }],
    ['join', { name: 'join' }],
    ['STATUS', { name: 'status' }],
    ['borrow <@U1> 50k 3d', { name: 'borrow', args: '<@U1> 50k 3d' }],
    ['tokens', { name: 'unknown', word: 'tokens' }],
  ])('%j', (text, expected) => {
    expect(parseSubcommand(text)).toEqual(expected);
  });
});

describe('parseBorrow', () => {
  it('defaults to 3 days', () => {
    expect(parseBorrow('<@U0SEAN|sean> 50k', limits)).toEqual({
      ok: true,
      value: { ownerSlackId: 'U0SEAN', budgetTokens: 50_000, durationSec: 3 * 86400 },
    });
  });

  it('accepts a duration, unlabeled mentions, extra spaces and mixed case', () => {
    expect(parseBorrow('  <@W123>   1.5M  12h ', limits)).toEqual({ ok: true, value: { ownerSlackId: 'W123', budgetTokens: 1_500_000, durationSec: 12 * 3600 } });
    expect(parseBorrow('<@W123> 50000 1w', limits)).toMatchObject({ ok: true, value: { budgetTokens: 50_000, durationSec: 7 * 86400 } });
    expect(parseBorrow('<@W123> 50m 30d', limits)).toMatchObject({ ok: true });
  });

  it.each([
    ['', 'Tell me who to borrow from'],
    ['<@U1>', 'how many tokens'],
    ['<@U1> 50k 3d please', 'got 4 words'],
    ['@sean 50k', "`@sean` isn't a Slack user"],
    ['<@U1> lots', "`lots` isn't an amount"],
    ['<@U1> 0', "`0` isn't an amount"],
    ['<@U1> 50k 30m', "`30m` isn't a duration"],
    ['<@U1> 50k forever', "`forever` isn't a duration"],
  ])('rejects %j with what was wrong and an example', (text, why) => {
    const r = parseBorrow(text, limits);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error).toContain(why);
      expect(r.error).toContain('For example: `/toka borrow @sean 50k`');
    }
  });

  it.each(['<@U1> 51m', '<@U1> 50k 31d', '<@U1> 50k 5w', '<@U1> 99999999999999999999', '<@U1> 9999999999999m'])('rejects %j as over the maximum', (text) => {
    expect(parseBorrow(text, limits)).toEqual({ ok: false, error: 'Loans can be at most 50M tokens and 30 days.' });
  });
});

describe('pieces', () => {
  it('parses tokens', () => {
    expect(parseTokens('250000')).toBe(250_000);
    expect(parseTokens('2,000')).toBe(2_000);
    expect(parseTokens('2K')).toBe(2_000);
    expect(parseTokens('2m')).toBe(2_000_000);
    expect(parseTokens('-5')).toBeNull();
  });
  it('parses durations', () => {
    expect(parseDuration('1w')).toBe(604_800);
    expect(parseDuration('12h')).toBe(43_200);
    expect(parseDuration('2 days')).toBe(172_800);
    expect(parseDuration('0h')).toBeNull();
  });
  it('parses mentions', () => {
    expect(parseUserMention('<@U12AB|x y>')).toBe('U12AB');
    expect(parseUserMention('<#C123|general>')).toBeNull();
  });
  it('formats', () => {
    expect(formatTokens(50_000)).toBe('50k');
    expect(formatTokens(1_200_000)).toBe('1.2M');
    expect(formatTokens(999)).toBe('999');
    expect(formatDuration(3 * 86400)).toBe('3 days');
    expect(formatDuration(3600)).toBe('1 hour');
    expect(formatDuration(14 * 86400)).toBe('2 weeks');
  });
});
