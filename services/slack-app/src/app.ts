/** Bolt wiring: parse Slack payloads, call GrantService, render the result. */
import { App, type AppOptions, type BlockAction, type ButtonAction, type RespondFn } from '@slack/bolt';
import { JOIN_CODE_TTL_MS, newJoinCode, sha256Hex, type GrantRecord, type Store } from '@tokenshare/db';
import { createSlackDM, type SlackDM } from '@tokenshare/slack';
import * as ui from './blocks.ts';
import { GrantService, NOT_JOINED, type GrantsConfig } from './grants.ts';
import { checkLimits, EXAMPLE, HELP, parseBorrow, parseDuration, parseSubcommand, parseTokens } from './parse.ts';

export type SlackAppDeps = {
  bolt: AppOptions;
  store: Store;
  config: GrantsConfig;
  slack?: SlackDM;
  now?: () => Date;
  newId?: () => string;
  /** How long displayName waits for Slack before giving up. Defaults to 3 seconds. */
  nameLookupTimeoutMs?: number;
};

const NAME_LOOKUP_TIMEOUT_MS = 3000;

function within<T>(ms: number, work: Promise<T>, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

export type SlackApp = {
  app: App;
  /** The borrow, approve, deny and end workflow the buttons use, with the same checks and DMs. */
  grants: GrantService;
  /** A fresh one-time setup link for this person, valid for 15 minutes. */
  joinUrl(slackId: string): Promise<string>;
  /** Pass to the proxy: DMs the person once they finish the setup page. */
  onJoined(slackId: string, firstTime: boolean): Promise<void>;
  /** Pass to the proxy: the name to greet someone with on the setup page. */
  displayName(slackId: string): Promise<string | undefined>;
};

export function createSlackApp(deps: SlackAppDeps): SlackApp {
  const app = new App(deps.bolt);
  const slack = deps.slack ?? createSlackDM(app.client);
  const now = deps.now ?? (() => new Date());
  const grants = new GrantService({
    store: deps.store,
    slack,
    config: deps.config,
    logger: app.logger,
    now,
    ...(deps.newId ? { newId: deps.newId } : {}),
  });
  const ephemeral = (respond: RespondFn, text: string) => respond({ response_type: 'ephemeral', replace_original: false, text });

  async function joinUrl(slackId: string): Promise<string> {
    const code = newJoinCode();
    await deps.store.insertJoinCode({
      codeHash: sha256Hex(code),
      slackId,
      expiresAt: new Date(now().getTime() + JOIN_CODE_TTL_MS).toISOString(),
    });
    return `${deps.config.publicUrl.replace(/\/+$/, '')}/join/${code}`;
  }

  async function join(slackId: string): Promise<string> {
    return ui.joinLink(await joinUrl(slackId), deps.config.testMode);
  }

  async function borrow(slackId: string, args: string, client: App['client']): Promise<string> {
    if (!(await deps.store.getPerson(slackId))) return NOT_JOINED;
    const parsed = parseBorrow(args, deps.config.limits);
    if (!parsed.ok) return parsed.error;
    const { ownerSlackId } = parsed.value;
    if (ownerSlackId !== slackId) {
      const owner = (await client.users.info({ user: ownerSlackId }).catch(() => null))?.user;
      if (!owner) return `I couldn't find <@${ownerSlackId}> in this workspace.\n${EXAMPLE}`;
      if (owner.is_bot || owner.deleted) return `<@${ownerSlackId}> can't lend tokens. Pick a teammate.`;
    }
    const r = await grants.requestBorrow(slackId, parsed.value);
    return r.ok ? ui.asked(r.grant) : r.error;
  }

  app.command(/^\/toka(-[\w-]+)?$/, async ({ command, ack, respond, client }) => {
    await ack();
    const sub = parseSubcommand(command.text);
    switch (sub.name) {
      case 'help':
        return void (await ephemeral(respond, HELP));
      case 'unknown':
        return void (await ephemeral(respond, `I don't know \`/toka ${sub.word}\`.\n${HELP}`));
      case 'join':
        return void (await ephemeral(respond, await join(command.user_id)));
      case 'borrow':
        return void (await ephemeral(respond, await borrow(command.user_id, sub.args, client)));
      case 'status':
        return void (await respond({ response_type: 'ephemeral', ...ui.statusMessage(await grants.status(command.user_id)) }));
    }
  });

  app.event('app_home_opened', async ({ event, client }) => {
    if (event.tab !== 'home') return;
    await client.views.publish({ user_id: event.user, view: ui.homeView(await grants.status(event.user)) });
  });

  app.action<BlockAction<ButtonAction>>(ui.ACTION.approve, async ({ ack, body, action, respond }) => {
    await ack();
    const r = await grants.approve(action.value ?? '', body.user.id);
    if (!r.ok) await ephemeral(respond, r.error);
  });

  app.action<BlockAction<ButtonAction>>(ui.ACTION.deny, async ({ ack, body, action, respond }) => {
    await ack();
    const r = await grants.deny(action.value ?? '', body.user.id);
    if (!r.ok) await ephemeral(respond, r.error);
  });

  app.action<BlockAction<ButtonAction>>(ui.ACTION.edit, async ({ ack, body, action, respond, client }) => {
    await ack();
    const g = await grants.get(action.value ?? '');
    if (!g) return void (await ephemeral(respond, 'That request no longer exists.'));
    if (g.ownerSlackId !== body.user.id) return void (await ephemeral(respond, `Only <@${g.ownerSlackId}> can edit this request.`));
    if (g.status !== 'pending') return void (await ephemeral(respond, `This request was already ${g.status === 'active' ? 'approved' : g.status}.`));
    await client.views.open({ trigger_id: body.trigger_id, view: ui.editModal(g, deps.config.limits.maxDurationSec) });
  });

  app.view(ui.EDIT_MODAL, async ({ ack, view, body }) => {
    const values = view.state.values;
    const tokensRaw = values[ui.EDIT_FIELDS.tokens]?.value?.value ?? '';
    const durationRaw = values[ui.EDIT_FIELDS.duration]?.value?.value ?? '';
    const { grantId = '' } = JSON.parse(view.private_metadata || '{}') as { grantId?: string };

    const errors: Record<string, string> = {};
    const budgetTokens = parseTokens(tokensRaw);
    const durationSec = parseDuration(durationRaw);
    if (!budgetTokens) errors[ui.EDIT_FIELDS.tokens] = 'Use a number like 50k, 2m or 50000.';
    if (!durationSec) errors[ui.EDIT_FIELDS.duration] = 'Use hours, days or weeks, like 12h, 3d or 1w.';
    if (budgetTokens && durationSec) {
      const over = checkLimits(budgetTokens, durationSec, deps.config.limits);
      if (over) errors[budgetTokens > deps.config.limits.maxTokens ? ui.EDIT_FIELDS.tokens : ui.EDIT_FIELDS.duration] = over;
    }
    const g = budgetTokens && !Object.keys(errors).length ? await grants.get(grantId) : null;
    const short = g && budgetTokens ? await grants.capacityError(g, budgetTokens, false) : null;
    if (short) errors[ui.EDIT_FIELDS.tokens] = short;
    if (Object.keys(errors).length || !budgetTokens || !durationSec) return void (await ack({ response_action: 'errors', errors }));
    await ack();

    const r = await grants.approve(grantId, body.user.id, { budgetTokens, durationSec });
    if (!r.ok) await slack.postDM(body.user.id, [], `Couldn't approve: ${r.error}`);
  });

  const endedNotice = (g: GrantRecord, user: string) =>
    g.ownerSlackId === user ? `Loan ended. <@${g.requesterSlackId}> has been told.` : `Gave the loan back. <@${g.ownerSlackId}> has been told.`;
  const extendedNotice = (g: GrantRecord) =>
    g.status === 'active' ? `Extended. <@${g.requesterSlackId}> has the new end date in their DMs.` : ui.askedToExtend(g);
  const loanButtons = [
    { actionId: ui.ACTION.end, run: grants.revoke, notice: endedNotice },
    { actionId: ui.ACTION.giveBack, run: grants.revoke, notice: endedNotice },
    { actionId: ui.ACTION.extend, run: grants.extend, notice: extendedNotice },
    { actionId: ui.ACTION.askExtend, run: grants.extend, notice: extendedNotice },
  ];

  for (const { actionId, run, notice: describe } of loanButtons) {
    app.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, respond, client }) => {
      await ack();
      const user = body.user.id;
      const r = await run.call(grants, action.value ?? '', user);
      const notice = r.ok ? describe(r.grant, user) : r.error;
      const status = await grants.status(user);
      if (body.container?.type === 'view' || body.view?.type === 'home') {
        await client.views.publish({ user_id: user, view: ui.homeView(status, notice) });
      } else {
        await respond({ response_type: 'ephemeral', replace_original: true, ...ui.statusMessage(status, notice) });
      }
    });
  }

  async function onJoined(slackId: string, firstTime: boolean) {
    const text = firstTime ? ui.JOINED : ui.SETTINGS_UPDATED;
    await slack.postDM(slackId, [{ type: 'section', text: { type: 'mrkdwn', text } }], text);
  }

  async function displayName(slackId: string): Promise<string | undefined> {
    const lookup = app.client.users.info({ user: slackId }).catch(() => null);
    const user = (await within(deps.nameLookupTimeoutMs ?? NAME_LOOKUP_TIMEOUT_MS, lookup, null))?.user;
    const pick = (...names: (string | undefined)[]) => names.find((n) => n?.trim())?.trim();
    return pick(user?.profile?.first_name, user?.real_name, user?.profile?.real_name, user?.profile?.display_name);
  }

  return { app, grants, joinUrl, onJoined, displayName };
}
