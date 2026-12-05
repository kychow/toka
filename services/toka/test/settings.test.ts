import { describe, expect, it } from 'vitest';
import { loadSettings } from '../src/settings.ts';

const SECRET = 'ab'.repeat(32);
const base = { SLACK_BOT_TOKEN: 'xoxb-test', SLACK_APP_TOKEN: 'xapp-test', TOKA_SECRET: SECRET };

describe('loadSettings', () => {
  it('applies the defaults and turns test mode on for the fake server', () => {
    const s = loadSettings(base);
    expect(s).toMatchObject({
      upstreamUrl: 'http://localhost:9000',
      port: 8787,
      publicUrl: 'http://localhost:8787',
      testMode: true,
      limits: { maxTokens: 50_000_000, maxDurationSec: 30 * 86400 },
    });
    expect(s.databaseUrl).toBeUndefined();
    expect(s.adminToken).toBeUndefined();
  });

  it('derives PUBLIC_URL from PORT and treats empty values as unset', () => {
    const s = loadSettings({ ...base, PORT: '9999', PUBLIC_URL: '', DATABASE_URL: '  ', TOKA_ADMIN_TOKEN: '' });
    expect(s.publicUrl).toBe('http://localhost:9999');
    expect(s.databaseUrl).toBeUndefined();
    expect(s.adminToken).toBeUndefined();
  });

  it('is in real mode only for https://api.anthropic.com', () => {
    expect(loadSettings({ ...base, UPSTREAM_URL: 'https://api.anthropic.com' }).testMode).toBe(false);
    expect(loadSettings({ ...base, UPSTREAM_URL: 'https://api.anthropic.com/' }).testMode).toBe(false);
    expect(loadSettings({ ...base, UPSTREAM_URL: 'http://127.0.0.1:9000' }).testMode).toBe(true);
  });

  it('treats every spelling of an anthropic.com host as real Anthropic', () => {
    for (const url of [
      'https://API.anthropic.com',
      'HTTPS://api.anthropic.com',
      'https://api.anthropic.com:443',
      'http://api.anthropic.com',
      'https://api.anthropic.com./',
      'https://anthropic.com',
      'https://other.ANTHROPIC.com:8443/v1',
    ]) {
      expect(loadSettings({ ...base, UPSTREAM_URL: url }).testMode, url).toBe(false);
    }
    expect(loadSettings({ ...base, UPSTREAM_URL: 'https://notanthropic.com' }).testMode).toBe(true);
    expect(loadSettings({ ...base, UPSTREAM_URL: 'https://anthropic.com.example.org' }).testMode).toBe(true);
  });

  it('accepts only http and https upstreams', () => {
    for (const url of ['ftp://api.anthropic.com', 'file:///etc/hosts', 'ws://localhost:9000', 'not a url']) {
      expect(() => loadSettings({ ...base, UPSTREAM_URL: url }), url).toThrow(/UPSTREAM_URL: must be an http/);
    }
  });

  it('names every bad variable without echoing secret values', () => {
    const badSecret = 'not-a-secret-value-' + 'z'.repeat(45);
    let message = '';
    try {
      loadSettings({ SLACK_BOT_TOKEN: 'wrong-bot-token', TOKA_SECRET: badSecret, PORT: 'abc', TOKA_ADMIN_TOKEN: 'short' });
    } catch (err) {
      message = (err as Error).message;
    }
    for (const name of ['SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN', 'TOKA_SECRET', 'PORT', 'TOKA_ADMIN_TOKEN']) expect(message).toContain(name);
    expect(message).not.toContain(badSecret);
    expect(message).not.toContain('wrong-bot-token');
  });

  it('requires TOKA_SECRET to be exactly 64 hex characters', () => {
    expect(() => loadSettings({ ...base, TOKA_SECRET: 'ab'.repeat(31) })).toThrow(/TOKA_SECRET/);
    expect(() => loadSettings({ ...base, TOKA_SECRET: `${'ab'.repeat(32)}00` })).toThrow(/TOKA_SECRET/);
  });
});
