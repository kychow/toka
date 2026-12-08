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
  /** Starts the proxy on `settings.port`, then connects to Slack. */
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
    onJoined: async (slackId, firstTime) => {
      slackApp.onJoined(slackId, firstTime).catch(() => log(`join: couldn't DM ${slackId}`));
    },
    displayName: slackApp.displayName,
    ...(adminEnabled ? { extraRoutes: createAdminRoutes({ store, slackApp, token: settings.adminToken!, log }) } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    log,
  });

  return {
    proxy,
    slackApp,
    adminEnabled,
    async start() {
      const listening = await proxy.listen(settings.port);
      log(`Proxy listening on ${listening.url}, public URL ${settings.publicUrl}`);
      if (adminEnabled) log(`Admin API on ${listening.url}/admin (test mode only; see docs/curl.md)`);
      await slackApp.app.start();
      log('Slack bot connected (Socket Mode)');
      return listening;
    },
    async stop() {
      await proxy.close();
      await slackApp.app.stop();
    },
  };
}
