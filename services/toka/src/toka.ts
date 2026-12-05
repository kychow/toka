import { LogLevel, type AppOptions } from '@slack/bolt';
import type { Store } from '@tokenshare/db';
import { createProxy, type Proxy } from '@tokenshare/proxy';
import { createSlackApp, type SlackApp } from '@tokenshare/slack-app';
import { createAdminRoutes } from './admin.ts';
import type { Settings } from './settings.ts';

export type TokaDeps = {
  settings: Settings;
  store: Store;
  /** Replaces the Socket Mode options, e.g. with a test receiver. */
  bolt?: Omit<AppOptions, 'token'>;
  now?: () => Date;
  newId?: () => string;
  log?: (msg: string) => void;
};

export type Toka = {
  proxy: Proxy;
  slackApp: SlackApp;
  adminEnabled: boolean;
  /** Connects to Slack, then starts the proxy on `settings.port`. */
  start(): Promise<{ url: string }>;
  stop(): Promise<void>;
};

/** The Slack bot and the proxy, sharing one store. */
export function createToka(deps: TokaDeps): Toka {
  const { settings, store } = deps;
  const log = deps.log ?? (() => {});
  const slackApp = createSlackApp({
    bolt: {
      token: settings.slackBotToken,
      ...(deps.bolt ?? { socketMode: true, appToken: settings.slackAppToken, logLevel: LogLevel.INFO }),
    },
    store,
    config: { limits: settings.limits, publicUrl: settings.publicUrl, testMode: settings.testMode },
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.newId ? { newId: deps.newId } : {}),
  });
  const adminEnabled = settings.testMode && Boolean(settings.adminToken);
  const proxy = createProxy({
    store,
    upstreamUrl: settings.upstreamUrl,
    publicUrl: settings.publicUrl,
    tokaSecret: settings.tokaSecret,
    testMode: settings.testMode,
    onJoined: slackApp.onJoined,
    displayName: slackApp.displayName,
    ...(adminEnabled ? { extraRoutes: createAdminRoutes({ store, slackApp, token: settings.adminToken! }) } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    log,
  });

  return {
    proxy,
    slackApp,
    adminEnabled,
    async start() {
      await slackApp.app.start();
      return proxy.listen(settings.port);
    },
    async stop() {
      await proxy.close();
      await slackApp.app.stop();
    },
  };
}
