import { parseDuration, parseTokens, type Limits } from '@tokenshare/slack-app';
import { z } from 'zod';

export const REAL_UPSTREAM = 'https://api.anthropic.com';

function httpUrl(v: string): URL | null {
  try {
    const url = new URL(v);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** Any anthropic.com host counts as real Anthropic, whatever the scheme, port or letter case. */
export function isRealAnthropic(upstreamUrl: string): boolean {
  const host = httpUrl(upstreamUrl)?.hostname.replace(/\.$/, '') ?? '';
  return host === 'anthropic.com' || host.endsWith('.anthropic.com');
}

const Env = z
  .object({
    SLACK_BOT_TOKEN: z.string({ error: 'required (xoxb-...)' }).startsWith('xoxb-', 'must start with xoxb-'),
    SLACK_APP_TOKEN: z.string({ error: 'required for Socket Mode (xapp-...)' }).startsWith('xapp-', 'must start with xapp-'),
    TOKA_SECRET: z
      .string({ error: 'required: 64 hex characters, e.g. from `openssl rand -hex 32`' })
      .regex(/^[0-9a-fA-F]{64}$/, 'must be exactly 64 hex characters, e.g. from `openssl rand -hex 32`'),
    UPSTREAM_URL: z
      .string()
      .refine((v) => httpUrl(v) !== null, 'must be an http:// or https:// URL')
      .default('http://localhost:9000'),
    PORT: z.coerce.number({ error: 'must be a port number' }).int('must be a port number').min(1).max(65535).default(8787),
    PUBLIC_URL: z.url({ error: 'must be a URL' }).optional(),
    DATABASE_URL: z.string().optional(),
    TOKA_ADMIN_TOKEN: z.string().min(16, 'must be at least 16 characters').optional(),
    MAX_TOKENS: z.string().default('50m'),
    MAX_DURATION: z.string().default('30d'),
  })
  .superRefine((e, ctx) => {
    if (!parseTokens(e.MAX_TOKENS)) ctx.addIssue({ code: 'custom', path: ['MAX_TOKENS'], message: 'use an amount like 50m' });
    if (!parseDuration(e.MAX_DURATION)) ctx.addIssue({ code: 'custom', path: ['MAX_DURATION'], message: 'use a duration like 30d' });
  });

export type Settings = {
  slackBotToken: string;
  slackAppToken: string;
  tokaSecret: string;
  upstreamUrl: string;
  publicUrl: string;
  port: number;
  databaseUrl?: string;
  adminToken?: string;
  testMode: boolean;
  limits: Limits;
};

const withoutEmpty = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined && v.trim() !== ''));

/** Reads and checks the settings. The error lists every bad variable by name and never echoes a value. */
export function loadSettings(env: NodeJS.ProcessEnv = process.env): Settings {
  const r = Env.safeParse(withoutEmpty(env));
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid settings in .env (see .env.example):\n${lines}`);
  }
  const e = r.data;
  const upstreamUrl = e.UPSTREAM_URL.replace(/\/+$/, '');
  return {
    slackBotToken: e.SLACK_BOT_TOKEN,
    slackAppToken: e.SLACK_APP_TOKEN,
    tokaSecret: e.TOKA_SECRET.toLowerCase(),
    upstreamUrl,
    publicUrl: (e.PUBLIC_URL ?? `http://localhost:${e.PORT}`).replace(/\/+$/, ''),
    port: e.PORT,
    ...(e.DATABASE_URL ? { databaseUrl: e.DATABASE_URL } : {}),
    ...(e.TOKA_ADMIN_TOKEN ? { adminToken: e.TOKA_ADMIN_TOKEN } : {}),
    testMode: !isRealAnthropic(upstreamUrl),
    limits: { maxTokens: parseTokens(e.MAX_TOKENS)!, maxDurationSec: parseDuration(e.MAX_DURATION)! },
  };
}
