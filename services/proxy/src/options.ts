import type { Store } from '@tokenshare/db';

export type ProxyOptions = {
  store: Store;
  /** e.g. http://localhost:9000 or https://api.anthropic.com */
  upstreamUrl: string;
  /** Used in the setup page's Claude Code snippet. */
  publicUrl: string;
  /** 64 hex characters. */
  tokaSecret: string;
  /** True when upstreamUrl isn't https://api.anthropic.com. */
  testMode: boolean;
  /** Called after a successful setup page submit. */
  onJoined?: (slackId: string, firstTime: boolean) => Promise<void>;
  /** The name shown in "Join Toka, <name>". */
  displayName?: (slackId: string) => Promise<string | undefined>;
  now?: () => Date;
  /** Never receives keys, prompts or replies. */
  log?: (msg: string) => void;
};

export type ProxyContext = Required<Pick<ProxyOptions, 'now' | 'log'>> & ProxyOptions;

export const upstream = (ctx: ProxyContext, path: string) => `${ctx.upstreamUrl.replace(/\/+$/, '')}${path}`;
