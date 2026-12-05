import { z } from 'zod';
import type { GrantsConfig } from './grants.ts';
import { parseDuration, parseTokens } from './parse.ts';

const Env = z
  .object({
    SLACK_BOT_TOKEN: z.string().startsWith('xoxb-'),
    SLACK_SIGNING_SECRET: z.string().optional(),
    SLACK_APP_TOKEN: z.string().startsWith('xapp-').optional(),
    SOCKET_MODE: z.enum(['true', 'false']).default('true'),
    PORT: z.coerce.number().int().default(3000),
    DATABASE_URL: z.string().optional(),
    MAX_TOKENS: z.string().default('50m'),
    MAX_DURATION: z.string().default('30d'),
    PUBLIC_URL: z.string().url().default('http://localhost:8787'),
    UPSTREAM_URL: z.string().url().default('http://localhost:9000'),
  })
  .superRefine((e, ctx) => {
    if (e.SOCKET_MODE === 'true' && !e.SLACK_APP_TOKEN) ctx.addIssue({ code: 'custom', path: ['SLACK_APP_TOKEN'], message: 'required in Socket Mode' });
    if (e.SOCKET_MODE === 'false' && !e.SLACK_SIGNING_SECRET) ctx.addIssue({ code: 'custom', path: ['SLACK_SIGNING_SECRET'], message: 'required in HTTP mode' });
    if (!parseTokens(e.MAX_TOKENS)) ctx.addIssue({ code: 'custom', path: ['MAX_TOKENS'], message: 'e.g. 50m' });
    if (!parseDuration(e.MAX_DURATION)) ctx.addIssue({ code: 'custom', path: ['MAX_DURATION'], message: 'e.g. 30d' });
  });

export type AppEnv = z.infer<typeof Env>;

export function loadEnv(env: NodeJS.ProcessEnv = process.env): AppEnv {
  const r = Env.safeParse(env);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid environment (see .env.example):\n${lines}`);
  }
  return r.data;
}

export function grantsConfig(env: AppEnv): GrantsConfig {
  return {
    limits: { maxTokens: parseTokens(env.MAX_TOKENS)!, maxDurationSec: parseDuration(env.MAX_DURATION)! },
    publicUrl: env.PUBLIC_URL,
    testMode: env.UPSTREAM_URL !== 'https://api.anthropic.com',
  };
}
