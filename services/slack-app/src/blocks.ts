import type { GrantRecord } from '@tokenshare/db';
import type { KnownBlock, View } from '@slack/types';
import { formatDuration, formatTokens } from './parse.ts';

export const ACTION = {
  approve: 'grant_approve',
  deny: 'grant_deny',
  edit: 'grant_edit',
  revoke: 'grant_revoke',
  extend: 'grant_extend',
} as const;
export const EDIT_MODAL = 'grant_edit_modal';
export const EDIT_FIELDS = { tokens: 'tokens', duration: 'duration', models: 'models' } as const;

const PROVIDER_NAME = { anthropic: 'Anthropic', openai: 'OpenAI' } as const;

export type Message = { blocks: KnownBlock[]; text: string };

const md = (text: string): KnownBlock => ({ type: 'section', text: { type: 'mrkdwn', text } });
const context = (text: string): KnownBlock => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });

/** Slack renders this in each reader's own timezone. */
export function slackDate(isoDate: string): string {
  const unix = Math.floor(new Date(isoDate).getTime() / 1000);
  return `<!date^${unix}^{date_short_pretty} at {time}|${isoDate}>`;
}

function limitFields(g: Pick<GrantRecord, 'budgetTokens' | 'durationSec' | 'models'>): KnownBlock {
  return {
    type: 'section',
    fields: [
      { type: 'mrkdwn', text: `*Budget*\n${formatTokens(g.budgetTokens)} tokens` },
      { type: 'mrkdwn', text: `*Duration*\n${formatDuration(g.durationSec)}` },
      { type: 'mrkdwn', text: `*Models*\n${g.models.map((m) => `\`${m}\``).join(', ')}` },
    ],
  };
}

const summary = (g: GrantRecord) => `${formatTokens(g.budgetTokens)} tokens of ${PROVIDER_NAME[g.provider]} for ${formatDuration(g.durationSec)}`;

export function approvalRequest(g: GrantRecord): Message {
  const verb = g.renewsGrantId ? 'wants to renew their access to' : 'wants to borrow';
  return {
    text: `<@${g.requesterSlackId}> ${verb} your ${PROVIDER_NAME[g.provider]} key: ${summary(g)}`,
    blocks: [
      md(`*<@${g.requesterSlackId}>* ${verb} your *${PROVIDER_NAME[g.provider]}* key.`),
      limitFields(g),
      context(
        `Usage, budget and expiry notifications go to <@${g.requesterSlackId}>, not you. ` +
          'Lend org API keys only: sharing a personal subscription likely breaks provider terms.',
      ),
      {
        type: 'actions',
        block_id: `approval:${g.id}`,
        elements: [
          { type: 'button', action_id: ACTION.approve, style: 'primary', text: { type: 'plain_text', text: 'Approve' }, value: g.id },
          { type: 'button', action_id: ACTION.edit, text: { type: 'plain_text', text: 'Edit limits' }, value: g.id },
          {
            type: 'button',
            action_id: ACTION.deny,
            style: 'danger',
            text: { type: 'plain_text', text: 'Deny' },
            value: g.id,
            confirm: {
              title: { type: 'plain_text', text: 'Deny this request?' },
              text: { type: 'mrkdwn', text: `<@${g.requesterSlackId}> will be told you declined.` },
              confirm: { type: 'plain_text', text: 'Deny' },
              deny: { type: 'plain_text', text: 'Cancel' },
              style: 'danger',
            },
          },
        ],
      },
    ],
  };
}

/** Replaces the owner's approval DM once it's decided, so the buttons can't be pressed again. */
export function approvalResolved(g: GrantRecord, outcome: 'approved' | 'auto_approved' | 'denied', edited = false): Message {
  const status =
    outcome === 'denied'
      ? 'Denied.'
      : `${outcome === 'auto_approved' ? 'Auto-approved (vacation mode)' : edited ? 'Approved with edited limits' : 'Approved'}. Key expires ${slackDate(g.expiresAt)}.`;
  return {
    text: `${outcome === 'denied' ? 'Denied' : 'Approved'}: <@${g.requesterSlackId}>, ${summary(g)}`,
    blocks: [md(`*<@${g.requesterSlackId}>* asked to borrow your *${PROVIDER_NAME[g.provider]}* key.`), limitFields(g), context(status)],
  };
}

export function loginCode(g: GrantRecord, code: string, cliCommand: string, opts: { edited: boolean; auto: boolean }): Message {
  const how = opts.auto ? 'was auto-approved (they are on vacation)' : opts.edited ? 'was approved with edited limits' : 'was approved';
  const what = g.renewsGrantId ? 'renewal' : 'request';
  return {
    text: `Your ${what} for <@${g.ownerSlackId}>'s ${PROVIDER_NAME[g.provider]} key ${how}. Run the login command within 15 minutes.`,
    blocks: [
      md(`Your ${what} for *<@${g.ownerSlackId}>*'s *${PROVIDER_NAME[g.provider]}* key ${how}.`),
      limitFields(g),
      md(`Run this within 15 minutes. The code works once:\n\`\`\`${cliCommand} login --code ${code}\`\`\``),
      context(`Expires ${slackDate(g.expiresAt)}. Job, budget and expiry notifications come to you here.${g.renewsGrantId ? ' Your previous key for this grant is now revoked.' : ''}`),
    ],
  };
}

export function backupApproverNotice(g: GrantRecord): Message {
  const text = `Auto-approved on <@${g.ownerSlackId}>'s behalf (vacation mode): <@${g.requesterSlackId}> borrowed ${summary(g)}. Expires ${slackDate(g.expiresAt)}.`;
  return { text, blocks: [md(text), limitFields(g)] };
}

function statusLine(g: GrantRecord, now: Date): string {
  if (g.status === 'active' && new Date(g.expiresAt) <= now) return 'Expired';
  switch (g.status) {
    case 'pending':
      return 'Waiting for approval';
    case 'active':
      return `Active, expires ${slackDate(g.expiresAt)}`;
    default:
      return g.status[0]!.toUpperCase() + g.status.slice(1);
  }
}

function grantRows(grants: GrantRecord[], viewerId: string, now: Date, role: 'owner' | 'requester'): KnownBlock[] {
  const blocks: KnownBlock[] = [];
  for (const g of grants) {
    const who = role === 'owner' ? `To <@${g.requesterSlackId}>` : `From <@${g.ownerSlackId}>`;
    blocks.push(md(`*${who}* · ${PROVIDER_NAME[g.provider]} · ${formatTokens(g.budgetTokens)} tokens\n${statusLine(g, now)}`));
    const live = g.status === 'active' && new Date(g.expiresAt) > now;
    if (live) {
      blocks.push({
        type: 'actions',
        block_id: `grant:${g.id}`,
        elements: [
          {
            type: 'button',
            action_id: ACTION.revoke,
            style: 'danger',
            text: { type: 'plain_text', text: role === 'owner' ? 'Revoke' : 'Give back' },
            value: g.id,
            confirm: {
              title: { type: 'plain_text', text: 'Revoke this key?' },
              text: { type: 'mrkdwn', text: 'It stops working on its next call.' },
              confirm: { type: 'plain_text', text: 'Revoke' },
              deny: { type: 'plain_text', text: 'Cancel' },
              style: 'danger',
            },
          },
          {
            type: 'button',
            action_id: ACTION.extend,
            text: { type: 'plain_text', text: role === 'owner' ? 'Extend' : 'Ask to extend' },
            value: g.id,
          },
        ],
      });
    }
  }
  void viewerId;
  return blocks;
}

const MAX_PER_SECTION = 10; // keeps a message under Slack's 50-block cap

export function grantList(grants: GrantRecord[], viewerId: string, now: Date, notice?: string): Message {
  const visible = (g: GrantRecord) => g.status === 'pending' || g.status === 'active';
  const lent = grants.filter((g) => g.ownerSlackId === viewerId && visible(g)).slice(0, MAX_PER_SECTION);
  const borrowed = grants.filter((g) => g.requesterSlackId === viewerId && visible(g)).slice(0, MAX_PER_SECTION);
  const blocks: KnownBlock[] = [];
  if (notice) blocks.push(md(notice), { type: 'divider' });
  blocks.push({ type: 'header', text: { type: 'plain_text', text: 'Keys you lent' } });
  blocks.push(...(lent.length ? grantRows(lent, viewerId, now, 'owner') : [context('None right now.')]));
  blocks.push({ type: 'header', text: { type: 'plain_text', text: 'Keys you borrowed' } });
  blocks.push(...(borrowed.length ? grantRows(borrowed, viewerId, now, 'requester') : [context('None right now. Borrow one with `/borrow @owner anthropic 500k 3d`.')]));
  return { blocks, text: `You lent ${lent.length} and borrowed ${borrowed.length} keys.` };
}

export function homeView(grants: GrantRecord[], viewerId: string, now: Date, notice?: string): View {
  return { type: 'home', blocks: grantList(grants, viewerId, now, notice).blocks };
}

export function editModal(g: GrantRecord, modelOptions: string[], meta: { grantId: string; channel?: string; ts?: string }): View {
  const options = [...new Set([...modelOptions, ...g.models])].map((m) => ({ text: { type: 'plain_text' as const, text: m }, value: m }));
  const initial = options.filter((o) => g.models.includes(o.value));
  return {
    type: 'modal',
    callback_id: EDIT_MODAL,
    private_metadata: JSON.stringify(meta),
    title: { type: 'plain_text', text: 'Edit limits' },
    submit: { type: 'plain_text', text: 'Approve' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      context(`Approving <@${g.requesterSlackId}>'s request with these limits.`),
      {
        type: 'input',
        block_id: EDIT_FIELDS.tokens,
        label: { type: 'plain_text', text: 'Token budget' },
        hint: { type: 'plain_text', text: 'Input + output tokens, e.g. 500k or 2m' },
        element: { type: 'plain_text_input', action_id: 'value', initial_value: formatTokens(g.budgetTokens).toLowerCase() },
      },
      {
        type: 'input',
        block_id: EDIT_FIELDS.duration,
        label: { type: 'plain_text', text: 'Duration' },
        hint: { type: 'plain_text', text: 'From approval, e.g. 12h, 3d or 1w' },
        element: { type: 'plain_text_input', action_id: 'value', initial_value: compactDuration(g.durationSec) },
      },
      {
        type: 'input',
        block_id: EDIT_FIELDS.models,
        label: { type: 'plain_text', text: 'Allowed models' },
        element: {
          type: 'checkboxes',
          action_id: 'value',
          options,
          ...(initial.length ? { initial_options: initial } : {}),
        },
      },
    ],
  };
}

function compactDuration(sec: number): string {
  if (sec % (7 * 86400) === 0) return `${sec / (7 * 86400)}w`;
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  return `${Math.ceil(sec / 3600)}h`;
}
