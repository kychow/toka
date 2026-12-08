/**
 * The borrow → approve workflow, independent of Bolt. Handlers in app.ts
 * parse Slack payloads and call these methods. Approving a loan only changes
 * its status: no key is created or sent.
 */
import { randomUUID } from 'node:crypto';
import { isActiveLoan, loanLeft, monthStart, nextMonthStart, ownLeft, type GrantRecord, type Store } from '@tokenshare/db';
import type { SlackDM } from '@tokenshare/slack';
import * as ui from './blocks.ts';
import { checkLimits, type BorrowRequest, type Limits } from './parse.ts';

export type GrantsConfig = {
  limits: Limits;
  /** Base URL of the proxy, used in setup links. */
  publicUrl: string;
  /** True while Toka talks to the fake Anthropic server. */
  testMode: boolean;
};

export type GrantsDeps = {
  store: Store;
  slack: SlackDM;
  config: GrantsConfig;
  now?: () => Date;
  newId?: () => string;
  logger?: { error(...args: unknown[]): void; warn(...args: unknown[]): void };
};

export type Edits = { budgetTokens: number; durationSec: number };

export type Result = { ok: true; grant: GrantRecord } | { ok: false; error: string };

const fail = (error: string) => ({ ok: false as const, error });

export const NOT_JOINED = 'Run `/toka join` first.';
export const cantLend = (slackId: string) => `<@${slackId}> can't lend yet: they haven't added an Anthropic key to Toka.`;
export const SELF_BORROW = "You can't borrow from yourself.";

const decided = (status: string | undefined) => `This request was already ${status === 'active' ? 'approved' : (status ?? 'removed')}.`;

export class GrantService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  private readonly lenderQueues = new Map<string, Promise<void>>();

  constructor(private readonly d: GrantsDeps) {
    this.now = d.now ?? (() => new Date());
    this.newId = d.newId ?? (() => `g_${randomUUID()}`);
  }

  /** `/toka borrow`: create a pending loan and ask the lender. */
  async requestBorrow(requesterSlackId: string, req: BorrowRequest): Promise<Result> {
    if (!(await this.d.store.getPerson(requesterSlackId))) return fail(NOT_JOINED);
    if (req.ownerSlackId === requesterSlackId) return fail(SELF_BORROW);
    if (!(await this.d.store.getPerson(req.ownerSlackId))?.anthropicKeyEnc) return fail(cantLend(req.ownerSlackId));
    const over = checkLimits(req.budgetTokens, req.durationSec, this.d.config.limits);
    if (over) return fail(over);
    const grant = await this.createPending({ ...req, requesterSlackId, provider: 'anthropic' });
    await this.d.store.audit({ actorSlackId: requesterSlackId, action: 'requested', grantId: grant.id, detail: { ...req } });
    return this.askLender(grant);
  }

  /**
   * Lender: replace the loan now with a fresh one of the same size and duration.
   * Borrower: send the lender an approval request for that renewal.
   */
  async extend(grantId: string, actorSlackId: string): Promise<Result> {
    const found = await this.d.store.getGrant(grantId);
    if (!found) return fail('That loan no longer exists.');
    return this.forLender(found.ownerSlackId, () => this.extendNow(grantId, actorSlackId));
  }

  /** Lender clicks Approve, or submits the Edit modal. */
  async approve(grantId: string, actorSlackId: string, edits?: Edits): Promise<Result> {
    const found = await this.d.store.getGrant(grantId);
    if (!found) return fail('That request no longer exists.');
    return this.forLender(found.ownerSlackId, () => this.approveNow(grantId, actorSlackId, true, edits));
  }

  /**
   * Runs one lender's approvals and extensions one at a time, so two clicks
   * can't both pass the capacity check. Single-process only.
   */
  private forLender<T>(lenderSlackId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.lenderQueues.get(lenderSlackId) ?? Promise.resolve();
    const run = previous.then(fn);
    const settled = run.then(
      () => undefined,
      () => undefined,
    );
    this.lenderQueues.set(lenderSlackId, settled);
    void settled.then(() => {
      if (this.lenderQueues.get(lenderSlackId) === settled) this.lenderQueues.delete(lenderSlackId);
    });
    return run;
  }

  private async extendNow(grantId: string, actorSlackId: string): Promise<Result> {
    const old = await this.d.store.getGrant(grantId);
    if (!old) return fail('That loan no longer exists.');
    const isLender = old.ownerSlackId === actorSlackId;
    if (!isLender && old.requesterSlackId !== actorSlackId) return fail('Only the lender or the borrower can extend this loan.');
    if (old.status !== 'active' || new Date(old.expiresAt) <= this.now()) return fail('Only an active loan can be extended. Use `/toka borrow` for a new one.');
    const open = (await this.d.store.listGrantsFor(old.requesterSlackId)).find((g) => g.renewsGrantId === old.id && g.status === 'pending');
    if (open) {
      if (!isLender) return fail(`An extension is already waiting for <@${old.ownerSlackId}>.`);
      return this.approveNow(open.id, actorSlackId, false);
    }
    if (isLender) {
      const short = await this.capacityError(old, old.budgetTokens, false);
      if (short) return fail(short);
    }
    const renewal = await this.createPending({
      ownerSlackId: old.ownerSlackId,
      requesterSlackId: old.requesterSlackId,
      provider: old.provider,
      budgetTokens: old.budgetTokens,
      durationSec: old.durationSec,
      renewsGrantId: old.id,
    });
    await this.d.store.audit({ actorSlackId, action: 'renewal_requested', grantId: renewal.id, detail: { renews: old.id } });
    return isLender ? this.approveNow(renewal.id, actorSlackId, false) : this.askLender(renewal);
  }

  private async approveNow(grantId: string, actorSlackId: string, canEdit: boolean, edits?: Edits): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That request no longer exists.');
    if (g.ownerSlackId !== actorSlackId) return fail(`Only <@${g.ownerSlackId}> can approve this request.`);
    if (g.status !== 'pending') return fail(decided(g.status));
    if (edits) {
      const over = checkLimits(edits.budgetTokens, edits.durationSec, this.d.config.limits);
      if (over) return fail(over);
    }
    const short = await this.capacityError(g, edits?.budgetTokens ?? g.budgetTokens, canEdit);
    if (short) return fail(short);
    return this.activate(g, actorSlackId, edits);
  }

  /**
   * Why the lender can't lend `tokens` on this loan right now, or null if they can.
   * Extending frees what the loan being replaced still has reserved.
   */
  async capacityError(g: GrantRecord, tokens: number, canEdit: boolean): Promise<string | null> {
    const lender = await this.d.store.getPerson(g.ownerSlackId);
    if (!lender?.anthropicKeyEnc) return 'Add an Anthropic key with `/toka join` before you lend.';
    const replacing = g.renewsGrantId ?? (g.status === 'active' ? g.id : undefined);
    const available = replacing
      ? await this.leftWithout(g.ownerSlackId, lender.monthlyLimit, replacing)
      : await ownLeft(this.d.store, g.ownerSlackId, this.now());
    return available < tokens ? ui.notEnoughLeft(available, canEdit) : null;
  }

  /** `ownLeft`, as if the loan `freedGrantId` had already ended. */
  private async leftWithout(lenderSlackId: string, monthlyLimit: number, freedGrantId: string): Promise<number> {
    const now = this.now();
    const spent = await this.d.store.sumCountedByPayer(lenderSlackId, monthStart(now), nextMonthStart(now));
    let reserved = 0;
    for (const loan of await this.d.store.listActiveGrants(lenderSlackId)) {
      if (loan.ownerSlackId !== lenderSlackId || loan.id === freedGrantId) continue;
      if (await isActiveLoan(this.d.store, loan, now)) reserved += await loanLeft(this.d.store, loan);
    }
    return Math.max(0, monthlyLimit - spent - reserved);
  }

  async deny(grantId: string, actorSlackId: string): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That request no longer exists.');
    if (g.ownerSlackId !== actorSlackId) return fail(`Only <@${g.ownerSlackId}> can deny this request.`);
    const denied = await this.d.store.transitionGrant(g.id, 'pending', { status: 'denied' });
    if (!denied) return fail(decided((await this.d.store.getGrant(g.id))?.status));
    await this.d.store.audit({ actorSlackId, action: 'denied', grantId: g.id });
    await this.dm(denied.requesterSlackId, ui.loanDenied(denied));
    await this.updateLenderMessage(denied, ui.approvalResolved(denied, 'denied'));
    return { ok: true, grant: denied };
  }

  /** Lender ends the loan, or the borrower gives it back. The other person gets a DM. */
  async revoke(grantId: string, actorSlackId: string): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That loan no longer exists.');
    const byLender = g.ownerSlackId === actorSlackId;
    if (!byLender && g.requesterSlackId !== actorSlackId) return fail('Only the lender or the borrower can end this loan.');
    if (g.status !== 'active') return fail(`This loan has already ${g.status === 'revoked' ? 'ended' : g.status}.`);
    const revoked = await this.d.store.transitionGrant(g.id, 'active', { status: 'revoked' });
    if (!revoked) return fail('This loan changed while ending it. Check `/toka status`.');
    await this.d.store.audit({ actorSlackId, action: 'revoked', grantId: g.id, detail: { by: byLender ? 'lender' : 'borrower' } });
    if (byLender) await this.dm(revoked.requesterSlackId, ui.loanEndedByLender(revoked));
    else await this.dm(revoked.ownerSlackId, ui.loanGivenBack(revoked));
    return { ok: true, grant: revoked };
  }

  async get(grantId: string) {
    return this.d.store.getGrant(grantId);
  }

  /**
   * The numbers and loans `/toka status` and the Home tab show. Lent out is the
   * full size of each loan still reserving tokens and Used is the person's own
   * use, so Limit - Used - Lent out equals `ownLeft` unless they are overdrawn.
   */
  async status(slackId: string): Promise<ui.Status> {
    const now = this.now();
    const person = await this.d.store.getPerson(slackId);
    const live = (await this.d.store.listActiveGrants(slackId)).filter((g) => new Date(g.expiresAt) > now);
    const rows = async (gs: GrantRecord[]) => Promise.all(gs.map(async (grant) => ({ grant, left: await loanLeft(this.d.store, grant) })));
    const lent = await rows(live.filter((g) => g.ownerSlackId === slackId));
    const borrowed = await rows(live.filter((g) => g.requesterSlackId === slackId));
    const reserving = lent.filter((r) => r.left > 0);
    const spentAsPayer = await this.d.store.sumCountedByPayer(slackId, monthStart(now), nextMonthStart(now));
    let spentOnReservingLoans = 0;
    for (const r of reserving) spentOnReservingLoans += await this.d.store.sumCountedByGrant(r.grant.id);
    return {
      joined: Boolean(person),
      limit: person?.monthlyLimit ?? 0,
      used: spentAsPayer - spentOnReservingLoans,
      lentOut: reserving.reduce((sum, r) => sum + r.grant.budgetTokens, 0),
      left: await ownLeft(this.d.store, slackId, now),
      resets: nextMonthStart(now),
      lent,
      borrowed,
    };
  }

  private async createPending(p: Omit<GrantRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>): Promise<GrantRecord> {
    const now = this.now();
    const grant: GrantRecord = {
      ...p,
      id: this.newId(),
      status: 'pending',
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + p.durationSec * 1000).toISOString(),
    };
    await this.d.store.createGrant(grant);
    return grant;
  }

  private async askLender(grant: GrantRecord): Promise<Result> {
    const msg = ui.approvalRequest(grant, await ownLeft(this.d.store, grant.ownerSlackId, this.now()));
    const ref = await this.d.slack.postDM(grant.ownerSlackId, msg.blocks, msg.text);
    await this.d.store.setOwnerMessage(grant.id, ref);
    return { ok: true, grant: { ...grant, ownerMessage: ref } };
  }

  private async activate(g: GrantRecord, actorSlackId: string, edits?: Edits): Promise<Result> {
    const expiresAt = new Date(this.now().getTime() + (edits?.durationSec ?? g.durationSec) * 1000).toISOString();
    const active = await this.d.store.transitionGrant(g.id, 'pending', { ...edits, status: 'active', expiresAt });
    if (!active) return fail(decided((await this.d.store.getGrant(g.id))?.status));

    await this.d.store.audit({
      actorSlackId,
      action: 'approved',
      grantId: g.id,
      detail: { budgetTokens: active.budgetTokens, durationSec: active.durationSec, edited: Boolean(edits) },
    });

    if (active.renewsGrantId) await this.retire(active.renewsGrantId, actorSlackId, active.id);

    await this.dm(active.requesterSlackId, ui.loanApproved(active));
    await this.updateLenderMessage(active, ui.approvalResolved(active, 'approved'));
    return { ok: true, grant: active };
  }

  /** The loan a renewal replaces ends without its own DM; the approval DM says so. */
  private async retire(oldId: string, actorSlackId: string, newId: string) {
    const retired = await this.d.store.transitionGrant(oldId, 'active', { status: 'revoked' });
    if (retired) await this.d.store.audit({ actorSlackId, action: 'renewed', grantId: oldId, detail: { replacedBy: newId } });
  }

  private async dm(slackId: string, msg: ui.Message) {
    await this.safely(() => this.d.slack.postDM(slackId, msg.blocks, msg.text));
  }

  private async updateLenderMessage(g: GrantRecord, msg: ui.Message) {
    const ref = g.ownerMessage ?? (await this.d.store.getGrant(g.id))?.ownerMessage;
    if (ref) await this.safely(() => this.d.slack.update(ref, msg.blocks, msg.text));
  }

  /** Secondary effects (notices, message updates) must not undo a decision that is already stored. */
  private async safely(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      this.d.logger?.warn('non-fatal Slack call failed', (err as Error).message);
    }
  }
}
