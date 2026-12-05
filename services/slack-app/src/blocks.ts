import type { GrantRecord } from '@tokenshare/db';
import type { KnownBlock, View } from '@slack/types';
import { formatDuration, formatNumber, formatTokens } from './parse.ts';

export const ACTION = {
  approve: 'loan_approve',
  deny: 'loan_deny',
  edit: 'loan_edit',
  end: 'loan_end',
  giveBack: 'loan_give_back',
  extend: 'loan_extend',
  askExtend: 'loan_ask_extend',
} as const;
export const EDIT_MODAL = 'loan_edit_modal';
export const EDIT_FIELDS = { tokens: 'tokens', duration: 'duration' } as const;

export type Message = { blocks: KnownBlock[]; text: string };

const md = (text: string): KnownBlock => ({ type: 'section', text: { type: 'mrkdwn', text } });
const context = (text: string): KnownBlock => ({ type: 'context', elements: [{ type: 'mrkdwn', text }] });
const header = (text: string): KnownBlock => ({ type: 'header', text: { type: 'plain_text', text } });
const button = (action_id: string, text: string, value: string, style?: 'primary' | 'danger') => ({
  type: 'button' as const,
  action_id,
  text: { type: 'plain_text' as const, text },
  value,
  ...(style ? { style } : {}),
});
const textOnly = (text: string): Message => ({ text, blocks: [md(text)] });

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `Mon Dec 7`, in UTC. */
export function utcDay(d: Date): string {
  return `${WEEKDAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
}

/** `Mon Dec 7 at 3:00 PM UTC`. */
export function utcDayTime(d: Date): string {
  const h = d.getUTCHours();
  const m = String(d.getUTCMinutes()).padStart(2, '0');
  return `${utcDay(d)} at ${h % 12 || 12}:${m} ${h < 12 ? 'AM' : 'PM'} UTC`;
}

const unix = (iso: string) => Math.floor(new Date(iso).getTime() / 1000);

/** Slack renders this in each reader's own timezone; clients that can't fall back to UTC text. */
export const slackDateTime = (iso: string) => `<!date^${unix(iso)}^{date_short_pretty} at {time}|${utcDayTime(new Date(iso))}>`;
export const slackDay = (iso: string) => `<!date^${unix(iso)}^{date_short_pretty}|${utcDay(new Date(iso))}>`;

/** `Jan 1`. */
export const resetDay = (d: Date) => `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;

const loanSize = (g: Pick<GrantRecord, 'budgetTokens' | 'durationSec'>) => `${formatTokens(g.budgetTokens)} tokens for ${formatDuration(g.durationSec)}`;

function requestLine(g: GrantRecord): string {
  return g.renewsGrantId
    ? `<@${g.requesterSlackId}> wants to extend their loan: ${loanSize(g)}.`
    : `<@${g.requesterSlackId}> wants to borrow ${loanSize(g)}.`;
}

export function approvalRequest(g: GrantRecord, lenderLeft: number): Message {
  const left = `You have ${formatTokens(lenderLeft)} tokens left this month.`;
  return {
    text: `${requestLine(g)} ${left}`,
    blocks: [
      md(`*${requestLine(g)}*\n${left}`),
      {
        type: 'actions',
        block_id: `approval:${g.id}`,
        elements: [
          button(ACTION.approve, 'Approve', g.id, 'primary'),
          button(ACTION.edit, 'Edit', g.id),
          {
            ...button(ACTION.deny, 'Deny', g.id, 'danger'),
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

/** Replaces the lender's approval DM once it's decided, so the buttons can't be pressed again. */
export function approvalResolved(g: GrantRecord, outcome: 'approved' | 'denied'): Message {
  const status =
    outcome === 'denied'
      ? `You declined <@${g.requesterSlackId}>'s request for ${formatTokens(g.budgetTokens)} tokens.`
      : `You lent <@${g.requesterSlackId}> ${formatTokens(g.budgetTokens)} tokens until ${slackDateTime(g.expiresAt)}.`;
  return { text: status, blocks: [md(requestLine(g)), context(status)] };
}

export const asked = (g: GrantRecord) =>
  `Asked <@${g.ownerSlackId}> to lend you ${loanSize(g)}. I'll message you when they decide.`;

export const askedToExtend = (g: GrantRecord) => `Asked <@${g.ownerSlackId}> to extend your loan. I'll message you when they decide.`;

export const loanApproved = (g: GrantRecord) =>
  textOnly(
    `<@${g.ownerSlackId}> lent you ${formatTokens(g.budgetTokens)} tokens until ${slackDateTime(g.expiresAt)}. ` +
      'Toka uses them once your own limit runs out. Nothing to set up.' +
      (g.renewsGrantId ? ' This replaces your previous loan.' : ''),
  );

export const loanDenied = (g: GrantRecord) => textOnly(`<@${g.ownerSlackId}> declined your request for ${formatTokens(g.budgetTokens)} tokens.`);

export const loanEndedByLender = (g: GrantRecord) => textOnly(`<@${g.ownerSlackId}> ended your loan of ${formatTokens(g.budgetTokens)} tokens.`);

export const loanGivenBack = (g: GrantRecord) =>
  textOnly(`<@${g.requesterSlackId}> gave back your loan of ${formatTokens(g.budgetTokens)} tokens. Anything they didn't use is yours again.`);

export const notEnoughLeft = (left: number, canEdit: boolean) =>
  `You only have ${formatTokens(left)} left this month.${canEdit ? ' Use Edit to lend less.' : ''}`;

export const joinLink = (url: string, testMode: boolean) =>
  `Here's your private setup link. It works once, for the next 15 minutes: ${url}` +
  (testMode ? '\nTest mode: replies are fake and cost nothing. Use a made-up key like `mock-yourname`, not a real one.' : '');

export const JOINED = "You've joined Toka. You can borrow tokens with `/toka borrow`.";
export const SETTINGS_UPDATED = 'Your Toka settings were updated.';

export type LoanRow = { grant: GrantRecord; left: number };

export type Status = {
  joined: boolean;
  limit: number;
  used: number;
  lentOut: number;
  left: number;
  resets: Date;
  lent: LoanRow[];
  borrowed: LoanRow[];
};

function totals(s: Status): KnownBlock {
  const rows: [string, number][] = [
    ['Limit', s.limit],
    ['Used', s.used],
    ['Lent out', s.lentOut],
    ['Left', s.left],
  ];
  const width = Math.max(...rows.map(([, n]) => formatNumber(n).length));
  const lines = rows.map(([label, n]) => `${label.padEnd(10)}${formatNumber(n).padStart(width)}`);
  lines[3] += `    Resets ${resetDay(s.resets)}`;
  return md(`\`\`\`\n${lines.join('\n')}\n\`\`\``);
}

const MAX_PER_SECTION = 10;

function loanRows(rows: LoanRow[], role: 'lender' | 'borrower'): KnownBlock[] {
  const blocks: KnownBlock[] = [];
  for (const { grant: g, left } of rows.slice(0, MAX_PER_SECTION)) {
    const who = role === 'lender' ? g.requesterSlackId : g.ownerSlackId;
    blocks.push(md(`<@${who}>  ${formatTokens(g.budgetTokens)}, ${formatTokens(left)} left, until ${slackDay(g.expiresAt)}`));
    blocks.push({
      type: 'actions',
      block_id: `loan:${g.id}`,
      elements:
        role === 'lender'
          ? [button(ACTION.end, 'End loan', g.id, 'danger'), button(ACTION.extend, 'Extend', g.id)]
          : [button(ACTION.giveBack, 'Give back', g.id, 'danger'), button(ACTION.askExtend, 'Ask to extend', g.id)],
    });
  }
  return blocks;
}

export function statusMessage(s: Status, notice?: string): Message {
  const blocks: KnownBlock[] = [];
  if (notice) blocks.push(md(notice), { type: 'divider' });
  blocks.push(header('Your tokens this month'));
  blocks.push(s.joined ? totals(s) : md("You haven't joined Toka yet. Run `/toka join` to set up."));
  blocks.push(header('You lent'));
  blocks.push(...(s.lent.length ? loanRows(s.lent, 'lender') : [context('Nothing right now.')]));
  blocks.push(header('You borrowed'));
  blocks.push(...(s.borrowed.length ? loanRows(s.borrowed, 'borrower') : [context('Nothing right now. Ask a teammate with `/toka borrow @name 50k`.')]));
  const text = s.joined
    ? `${formatNumber(s.left)} tokens left this month. You lent ${s.lent.length} and borrowed ${s.borrowed.length} loans.`
    : "You haven't joined Toka yet.";
  return { blocks, text: notice ? `${notice} ${text}` : text };
}

export function homeView(s: Status, notice?: string): View {
  return { type: 'home', blocks: statusMessage(s, notice).blocks };
}

export function editModal(g: GrantRecord, maxDurationSec = 30 * 86400): View {
  return {
    type: 'modal',
    callback_id: EDIT_MODAL,
    private_metadata: JSON.stringify({ grantId: g.id }),
    title: { type: 'plain_text', text: 'Edit loan' },
    submit: { type: 'plain_text', text: 'Approve' },
    close: { type: 'plain_text', text: 'Cancel' },
    blocks: [
      context(`Approving <@${g.requesterSlackId}>'s request with these changes.`),
      {
        type: 'input',
        block_id: EDIT_FIELDS.tokens,
        label: { type: 'plain_text', text: 'Amount' },
        hint: { type: 'plain_text', text: 'Tokens, e.g. 50k, 2m or 50000' },
        element: { type: 'plain_text_input', action_id: 'value', initial_value: formatTokens(g.budgetTokens).toLowerCase() },
      },
      {
        type: 'input',
        block_id: EDIT_FIELDS.duration,
        label: { type: 'plain_text', text: 'Duration' },
        hint: { type: 'plain_text', text: `From approval, e.g. 12h, 3d or 1w. At most ${formatDuration(maxDurationSec)}.` },
        element: { type: 'plain_text_input', action_id: 'value', initial_value: compactDuration(g.durationSec) },
      },
    ],
  };
}

function compactDuration(sec: number): string {
  if (sec % (7 * 86400) === 0) return `${sec / (7 * 86400)}w`;
  if (sec % 86400 === 0) return `${sec / 86400}d`;
  return `${Math.ceil(sec / 3600)}h`;
}
