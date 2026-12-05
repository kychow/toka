import { describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/rate-limits.ts';

const SEC = 1000;

describe('RateLimiter', () => {
  it('admits again once the window expires', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { requests: 1 }, keys: {} });
    expect(limiter.admit('mock-a', 0, 0, 0).ok).toBe(true);
    expect(limiter.admit('mock-a', 0, 0, 10 * SEC)).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterSec: 50, kind: 'requests' });
    expect(limiter.admit('mock-a', 0, 0, 59 * SEC).ok).toBe(false);
    expect(limiter.admit('mock-a', 0, 0, 60 * SEC).ok).toBe(true);
  });

  it('waits until enough tokens expire, not just the oldest entry', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { inputTokens: 1000 }, keys: {} });
    expect(limiter.admit('mock-a', 100, 0, 0).ok).toBe(true);
    expect(limiter.admit('mock-a', 800, 0, 30 * SEC).ok).toBe(true);
    expect(limiter.admit('mock-a', 500, 0, 40 * SEC)).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterSec: 50, kind: 'inputTokens' });
    expect(limiter.admit('mock-a', 500, 0, 89 * SEC).ok).toBe(false);
    expect(limiter.admit('mock-a', 500, 0, 90 * SEC).ok).toBe(true);
  });

  it('frees only what is needed when a small request is refused', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { inputTokens: 1000 }, keys: {} });
    limiter.admit('mock-a', 100, 0, 0);
    limiter.admit('mock-a', 800, 0, 30 * SEC);
    expect(limiter.admit('mock-a', 150, 0, 40 * SEC)).toMatchObject({ ok: false, retryAfterSec: 20 });
  });

  it('takes the latest retry time across refusing scopes', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { requests: 2 }, keys: { 'mock-a': { requests: 1 } } });
    limiter.admit('mock-b', 0, 0, 0);
    limiter.admit('mock-a', 0, 0, 20 * SEC);
    expect(limiter.admit('mock-a', 0, 0, 30 * SEC)).toMatchObject({ ok: false, retryAfterSec: 50 });
    expect(limiter.admit('mock-c', 0, 0, 30 * SEC)).toMatchObject({ ok: false, retryAfterSec: 30 });
  });

  it('refuses output once the limit is reached and retries when it drops below', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { outputTokens: 100 }, keys: {} });
    limiter.admit('mock-a', 0, 60, 0);
    limiter.admit('mock-a', 0, 60, 10 * SEC);
    expect(limiter.admit('mock-a', 0, 1, 20 * SEC)).toMatchObject({ ok: false, kind: 'outputTokens', retryAfterSec: 40 });
  });

  it('calls a request too large when it alone exceeds an input token limit', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: {}, keys: { 'mock-a': { inputTokens: 1000 } } });
    expect(limiter.admit('mock-a', 1001, 0, 0)).toMatchObject({ ok: false, reason: 'too_large', kind: 'inputTokens' });
    expect(limiter.admit('mock-b', 1001, 0, 0).ok).toBe(true);
  });

  it('clears usage when limits are set', () => {
    const limiter = new RateLimiter();
    limiter.setConfig({ global: { requests: 1 }, keys: {} });
    limiter.admit('mock-a', 0, 0, 0);
    limiter.setConfig({ global: { requests: 1 }, keys: {} });
    expect(limiter.admit('mock-a', 0, 0, 1).ok).toBe(true);
  });
});
