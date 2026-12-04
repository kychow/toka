/** Bolt wiring: parse Slack payloads, call GrantService, render the result. */
import { App, type AppOptions, type BlockAction, type ButtonAction, type RespondFn } from '@slack/bolt';
import type { KeyService, Notifier } from '@tokenshare/contracts';
import type { Store } from '@tokenshare/db';
import { createSlackDM, type SlackDM } from '@tokenshare/slack';
import * as ui from './blocks.ts';
import { GrantService, type GrantsConfig } from './grants.ts';
import { createInterimNotifier } from './notifier.ts';
import { checkLimits, parseBorrow, parseDuration, parseTokens, USAGE } from './parse.ts';

export type SlackAppDeps = {
  bolt: AppOptions;
  store: Store;
  keys: KeyService;
  config: GrantsConfig;
  notifier?: Notifier;
  slack?: SlackDM;
  now?: () => Date;
  newId?: () => string;
};

export function createSlackApp(deps: SlackAppDeps) {
  const app = new App(deps.bolt);
  const slack = deps.slack ?? createSlackDM(app.client);
  const grants = new GrantService({
    store: deps.store,
    keys: deps.keys,
    slack,
    notifier: deps.notifier ?? createInterimNotifier(deps.store, slack),
    config: deps.config,
    logger: app.logger,
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.newId ? { newId: deps.newId } : {}),
  });
  const now = deps.now ?? (() => new Date());
  const ephemeral = (respond: RespondFn, text: string) => respond({ response_type: 'ephemeral', replace_original: false, text });

  app.command('/borrow', async ({ command, ack, respond, client }) => {
    await ack();
    const parsed = parseBorrow(command.text, deps.config.limits);
    if (!parsed.ok) return void (await ephemeral(respond, parsed.error));
    const { ownerSlackId } = parsed.value;

    const info = await client.users.info({ user: ownerSlackId }).catch(() => null);
    const owner = info?.user;
    if (!owner) return void (await ephemeral(respond, `I couldn't find <@${ownerSlackId}> in this workspace.\n${USAGE}`));
    if (owner.is_bot || owner.deleted) return void (await ephemeral(respond, `<@${ownerSlackId}> can't lend keys. Pick a person who owns one.`));

    const r = await grants.requestBorrow(command.user_id, parsed.value);
    if (!r.ok) return void (await ephemeral(respond, r.error));
    await ephemeral(
      respond,
      r.autoApproved
        ? `Approved automatically: <@${ownerSlackId}> is on vacation and your request is under their limit. Check your DMs from me for the login command.`
        : `Asked <@${ownerSlackId}> to approve. I'll DM you when they decide.`,
    );
  });

  app.command('/tokens', async ({ command, ack, respond }) => {
    await ack();
    const list = ui.grantList(await grants.listFor(command.user_id), command.user_id, now());
    await respond({ response_type: 'ephemeral', ...list });
  });

  app.event('app_home_opened', async ({ event, client }) => {
    if (event.tab !== 'home') return;
    await client.views.publish({ user_id: event.user, view: ui.homeView(await grants.listFor(event.user), event.user, now()) });
  });

  // --- owner decisions on the approval DM ---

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
    if (g.ownerSlackId !== body.user.id) return void (await ephemeral(respond, 'Only the key owner can edit this request.'));
    if (g.status !== 'pending') return void (await ephemeral(respond, `This request was already ${g.status === 'active' ? 'approved' : g.status}.`));
    await client.views.open({
      trigger_id: body.trigger_id,
      view: ui.editModal(g, grants.modelsFor(g.provider), { grantId: g.id }),
    });
  });

  app.view(ui.EDIT_MODAL, async ({ ack, view, body }) => {
    const values = view.state.values;
    const tokensRaw = values[ui.EDIT_FIELDS.tokens]?.value?.value ?? '';
    const durationRaw = values[ui.EDIT_FIELDS.duration]?.value?.value ?? '';
    const models = (values[ui.EDIT_FIELDS.models]?.value?.selected_options ?? []).map((o) => o.value);

    const errors: Record<string, string> = {};
    const budgetTokens = parseTokens(tokensRaw);
    const durationSec = parseDuration(durationRaw);
    if (!budgetTokens) errors[ui.EDIT_FIELDS.tokens] = 'Use a number like 500k or 2m.';
    if (!durationSec) errors[ui.EDIT_FIELDS.duration] = 'Use hours, days or weeks, like 12h, 3d or 1w.';
    if (!models.length) errors[ui.EDIT_FIELDS.models] = 'Pick at least one model.';
    if (budgetTokens && durationSec) {
      const over = checkLimits(budgetTokens, durationSec, deps.config.limits);
      if (over) errors[over.startsWith('Token') ? ui.EDIT_FIELDS.tokens : ui.EDIT_FIELDS.duration] = over;
    }
    if (Object.keys(errors).length || !budgetTokens || !durationSec) return void (await ack({ response_action: 'errors', errors }));
    await ack();

    const { grantId } = JSON.parse(view.private_metadata || '{}') as { grantId?: string };
    const r = await grants.approve(grantId ?? '', body.user.id, { budgetTokens, durationSec, models });
    if (!r.ok) await slack.postDM(body.user.id, [], `Couldn't approve: ${r.error}`);
  });

  // --- /tokens and App Home buttons ---

  for (const actionId of [ui.ACTION.revoke, ui.ACTION.extend] as const) {
    app.action<BlockAction<ButtonAction>>(actionId, async ({ ack, body, action, respond, client }) => {
      await ack();
      const user = body.user.id;
      const r = actionId === ui.ACTION.revoke ? await grants.revoke(action.value ?? '', user) : await grants.extend(action.value ?? '', user);
      const notice = !r.ok
        ? r.error
        : actionId === ui.ACTION.revoke
          ? 'Revoked. The key stops working on its next call.'
          : r.grant.status === 'active'
            ? `Extended. <@${r.grant.requesterSlackId}> has a new login code in their DMs.`
            : `Asked <@${r.grant.ownerSlackId}> to extend. I'll DM you when they decide.`;
      const list = await grants.listFor(user);
      if (body.container?.type === 'view' || body.view?.type === 'home') {
        await client.views.publish({ user_id: user, view: ui.homeView(list, user, now(), notice) });
      } else {
        await respond({ response_type: 'ephemeral', replace_original: true, ...ui.grantList(list, user, now(), notice) });
      }
    });
  }

  return { app, grants };
}
