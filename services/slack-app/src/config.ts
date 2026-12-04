import { z } from 'zod';
import type { GrantsConfig } from './grants.ts';
import { parseDuration, parseTokens } from './parse.ts';

const list = (s: string) => s.split(',').map((m) => m.trim()).filter(Boolean);

const Env = z
  .object({
    SLACK_BOT_TOKEN: z.string().startsWith('xoxb-'),
    SLACK_SIGNING_SECRET: z.string().optional(),
    SLACK_APP_TOKEN: z.string().startsWith('xapp-').optional(),
    SOCKET_MODE: z.enum(['true', 'false']).default('true'),
    PORT: z.coerce.number().int().default(3000),
    DATABASE_URL: z.string().optional(),
    TOKENSHARE_FAKE_KEYS: z.enum(['0', '1']).default('0'),
    TOKENSHARE_CLI: z.string().default('tokenshare'),
    // Where `tokenshare login` redeems codes; served in-process when DATABASE_URL is unset.
    NOTIFIER_PORT: z.coerce.number().int().default(8787),
    GATEWAY_URL: z.string().default('http://localhost:4000'),
    // Must match model names in the LiteLLM proxy config.
    MODELS_ANTHROPIC: z.string().default('claude-opus-5-5,claude-sonnet-5-5,claude-haiku-5-5'),
    MODELS_OPENAI: z.string().default(''),
    MAX_TOKENS: z.string().default('50m'),
    MAX_DURATION: z.string().default('30d'),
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
    defaultModels: { anthropic: list(env.MODELS_ANTHROPIC), openai: list(env.MODELS_OPENAI) },
    limits: { maxTokens: parseTokens(env.MAX_TOKENS)!, maxDurationSec: parseDuration(env.MAX_DURATION)! },
    cliCommand: env.TOKENSHARE_CLI,
  };
}
