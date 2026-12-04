/**
 * The borrow → approve → deliver workflow, independent of Bolt. Handlers in
 * app.ts parse Slack payloads and call these methods.
 *
 * Invariant: the plaintext key from KeyService.mint lives only inside
 * `activate` long enough to be encrypted into a one-time reveal. It is never
 * stored, logged, or sent to Slack.
 */
import { randomUUID } from 'node:crypto';
import { Grant, type KeyService, type Notifier, type Provider } from '@tokenshare/contracts';
import { createReveal, type GrantRecord, type Store } from '@tokenshare/db';
import type { SlackDM } from '@tokenshare/slack';
import * as ui from './blocks.ts';
import { checkLimits, type BorrowRequest, type Limits } from './parse.ts';

export type GrantsConfig = {
  defaultModels: Record<Provider, string[]>;
  limits: Limits;
  /** CLI binary name shown in the login DM. */
  cliCommand: string;
};

export type GrantsDeps = {
  store: Store;
  keys: KeyService;
  slack: SlackDM;
  notifier: Notifier;
  config: GrantsConfig;
  now?: () => Date;
  newId?: () => string;
  logger?: { error(...args: unknown[]): void; warn(...args: unknown[]): void };
};

export type Edits = { budgetTokens: number; durationSec: number; models: string[] };

export type Result<T = GrantRecord> = { ok: true; grant: T } | { ok: false; error: string };
export type BorrowResult = { ok: true; grant: GrantRecord; autoApproved: boolean } | { ok: false; error: string };

const fail = (error: string) => ({ ok: false as const, error });

export class GrantService {
  private readonly now: () => Date;
  private readonly newId: () => string;
  /** Grants with a mint in flight in this process; the store's compare-and-set covers other processes. */
  private readonly inFlight = new Set<string>();

  constructor(private readonly d: GrantsDeps) {
    this.now = d.now ?? (() => new Date());
    this.newId = d.newId ?? (() => `g_${randomUUID()}`);
  }

  /** `/borrow`: create a pending grant, then auto-approve or ask the owner. */
  async requestBorrow(requesterSlackId: string, req: BorrowRequest): Promise<BorrowResult> {
    if (req.ownerSlackId === requesterSlackId) return fail("You can't borrow your own key.");
    const models = this.d.config.defaultModels[req.provider];
    if (!models.length) return fail(`No ${req.provider} models are configured for lending.`);
    const grant = await this.createPending({
      ownerSlackId: req.ownerSlackId,
      requesterSlackId,
      provider: req.provider,
      models,
      budgetTokens: req.budgetTokens,
      durationSec: req.durationSec,
    });
    await this.d.store.audit({ actorSlackId: requesterSlackId, action: 'requested', grantId: grant.id, detail: { ...req } });
    return this.route(grant);
  }

  /** Extend = a renewal grant with the same limits. The owner approves it directly; a requester asks for it. */
  async extend(grantId: string, actorSlackId: string): Promise<BorrowResult> {
    const old = await this.d.store.getGrant(grantId);
    if (!old) return fail('That grant no longer exists.');
    const isOwner = old.ownerSlackId === actorSlackId;
    if (!isOwner && old.requesterSlackId !== actorSlackId) return fail('Only the owner or the borrower can extend this key.');
    if (old.status !== 'active' || new Date(old.expiresAt) <= this.now()) return fail('Only an active key can be extended. Run `/borrow` for a new one.');
    const open = (await this.d.store.listGrantsFor(old.requesterSlackId)).find((g) => g.renewsGrantId === old.id && g.status === 'pending');
    if (open) {
      if (!isOwner) return fail(`An extension is already waiting for <@${old.ownerSlackId}>.`);
      const r = await this.approve(open.id, actorSlackId);
      return r.ok ? { ok: true, grant: r.grant, autoApproved: false } : r;
    }
    const renewal = await this.createPending({
      ownerSlackId: old.ownerSlackId,
      requesterSlackId: old.requesterSlackId,
      provider: old.provider,
      models: old.models,
      budgetTokens: old.budgetTokens,
      durationSec: old.durationSec,
      renewsGrantId: old.id,
    });
    await this.d.store.audit({ actorSlackId, action: 'renewal_requested', grantId: renewal.id, detail: { renews: old.id } });
    if (isOwner) {
      const r = await this.approve(renewal.id, actorSlackId);
      return r.ok ? { ok: true, grant: r.grant, autoApproved: false } : r;
    }
    return this.route(renewal);
  }

  /** Owner clicks Approve, or submits the Edit limits modal. */
  async approve(grantId: string, actorSlackId: string, edits?: Edits): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That request no longer exists.');
    if (g.ownerSlackId !== actorSlackId) return fail('Only the key owner can approve this request.');
    if (g.status !== 'pending') return fail(`This request was already ${g.status === 'active' ? 'approved' : g.status}.`);
    if (edits) {
      const over = checkLimits(edits.budgetTokens, edits.durationSec, this.d.config.limits);
      if (over) return fail(over);
      if (!edits.models.length) return fail('Pick at least one model.');
    }
    return this.activate(g, actorSlackId, 'approved', edits);
  }

  async deny(grantId: string, actorSlackId: string): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That request no longer exists.');
    if (g.ownerSlackId !== actorSlackId) return fail('Only the key owner can deny this request.');
    if (this.inFlight.has(g.id)) return fail('This request is being approved right now.');
    const denied = await this.d.store.transitionGrant(g.id, 'pending', { status: 'denied' });
    if (!denied) return fail(`This request was already ${g.status === 'active' ? 'approved' : g.status}.`);
    await this.d.store.audit({ actorSlackId, action: 'denied', grantId: g.id });
    await this.safely(() => this.d.notifier.send({ kind: 'denied', grantId: g.id }));
    await this.updateOwnerMessage(denied, ui.approvalResolved(denied, 'denied'));
    return { ok: true, grant: denied };
  }

  /** Owner revokes, or the borrower gives the key back. */
  async revoke(grantId: string, actorSlackId: string): Promise<Result> {
    const g = await this.d.store.getGrant(grantId);
    if (!g) return fail('That grant no longer exists.');
    if (g.ownerSlackId !== actorSlackId && g.requesterSlackId !== actorSlackId) return fail('Only the owner or the borrower can revoke this key.');
    if (g.status !== 'active') return fail(`This key is already ${g.status}.`);
    // Kill the key first: a grant marked revoked while its key still works is the worst outcome.
    if (g.litellmKeyId) await this.d.keys.revoke(g.litellmKeyId);
    const revoked = await this.d.store.transitionGrant(g.id, 'active', { status: 'revoked' });
    if (!revoked) return fail('This key changed state while revoking; check `/tokens`.');
    await this.d.store.audit({ actorSlackId, action: 'revoked', grantId: g.id, detail: { by: actorSlackId === g.ownerSlackId ? 'owner' : 'requester' } });
    await this.safely(() => this.d.notifier.send({ kind: 'revoked', grantId: g.id }));
    return { ok: true, grant: revoked };
  }

  async get(grantId: string) {
    return this.d.store.getGrant(grantId);
  }

  async listFor(slackId: string) {
    return this.d.store.listGrantsFor(slackId);
  }

  modelsFor(provider: Provider) {
    return this.d.config.defaultModels[provider];
  }

  // --- internals ---

  private async createPending(p: Omit<GrantRecord, 'id' | 'status' | 'createdAt' | 'expiresAt'>): Promise<GrantRecord> {
    const now = this.now();
    const grant: GrantRecord = {
      ...p,
      id: this.newId(),
      status: 'pending',
      createdAt: now.toISOString(),
      // Provisional; recomputed from durationSec when approved.
      expiresAt: new Date(now.getTime() + p.durationSec * 1000).toISOString(),
    };
    await this.d.store.createGrant(grant);
    return grant;
  }

  /** Auto-approve under the owner's vacation limit, otherwise DM the owner for a decision. */
  private async route(grant: GrantRecord): Promise<BorrowResult> {
    const settings = await this.d.store.getOwnerSettings(grant.ownerSlackId);
    const auto = settings.vacationMode && settings.autoApproveLimitTokens > 0 && grant.budgetTokens <= settings.autoApproveLimitTokens;
    if (auto) {
      const r = await this.activate(grant, grant.ownerSlackId, 'auto_approved');
      if (!r.ok) return r;
      if (settings.backupApproverSlackId) {
        const notice = ui.backupApproverNotice(r.grant);
        await this.safely(() => this.d.slack.postDM(settings.backupApproverSlackId!, notice.blocks, notice.text));
      }
      return { ok: true, grant: r.grant, autoApproved: true };
    }
    const msg = ui.approvalRequest(grant);
    const ref = await this.d.slack.postDM(grant.ownerSlackId, msg.blocks, msg.text);
    await this.d.store.setOwnerMessage(grant.id, ref);
    return { ok: true, grant: { ...grant, ownerMessage: ref }, autoApproved: false };
  }

  private async activate(g: GrantRecord, actorSlackId: string, how: 'approved' | 'auto_approved', edits?: Edits): Promise<Result> {
    if (this.inFlight.has(g.id)) return fail('This request is already being approved.');
    this.inFlight.add(g.id);
    try {
      const expiresAt = new Date(this.now().getTime() + (edits?.durationSec ?? g.durationSec) * 1000).toISOString();
      const limits = edits ? { budgetTokens: edits.budgetTokens, durationSec: edits.durationSec, models: edits.models } : {};
      const toMint = Grant.parse({
        id: g.id,
        ownerSlackId: g.ownerSlackId,
        requesterSlackId: g.requesterSlackId,
        provider: g.provider,
        models: limits.models ?? g.models,
        budgetTokens: limits.budgetTokens ?? g.budgetTokens,
        expiresAt,
        status: 'active',
        createdAt: g.createdAt,
      });

      let minted: { keyId: string; plaintext: string };
      try {
        minted = await this.d.keys.mint(toMint);
      } catch (err) {
        this.d.logger?.error('KeyService.mint failed', { grantId: g.id, error: (err as Error).message });
        await this.d.store.audit({ actorSlackId, action: 'mint_failed', grantId: g.id });
        return fail("Couldn't create the key. Nothing was approved; try again in a minute.");
      }

      const active = await this.d.store.transitionGrant(g.id, 'pending', { ...limits, status: 'active', expiresAt, litellmKeyId: minted.keyId });
      if (!active) {
        // Lost a race (denied or approved elsewhere): don't leave an orphan key alive.
        await this.d.keys.revoke(minted.keyId);
        const cur = await this.d.store.getGrant(g.id);
        return fail(`This request was already ${cur?.status === 'active' ? 'approved' : cur?.status ?? 'removed'}.`);
      }

      const { token, record } = createReveal(g.id, minted.plaintext, this.now());
      await this.d.store.insertReveal(record);

      await this.d.store.audit({
        actorSlackId,
        action: how,
        grantId: g.id,
        detail: { budgetTokens: active.budgetTokens, durationSec: active.durationSec, models: active.models, edited: Boolean(edits) },
      });

      if (active.renewsGrantId) await this.retire(active.renewsGrantId, actorSlackId, active.id);

      const dm = ui.loginCode(active, token, this.d.config.cliCommand, { edited: Boolean(edits), auto: how === 'auto_approved' });
      await this.d.slack.postDM(active.requesterSlackId, dm.blocks, dm.text);
      await this.updateOwnerMessage(active, ui.approvalResolved(active, how, Boolean(edits)));
      return { ok: true, grant: active };
    } finally {
      this.inFlight.delete(g.id);
    }
  }

  /** The grant a renewal replaces: revoke its key without a separate "revoked" DM (the login DM says so). */
  private async retire(oldId: string, actorSlackId: string, newId: string) {
    const old = await this.d.store.getGrant(oldId);
    if (!old || old.status !== 'active') return;
    if (old.litellmKeyId) await this.d.keys.revoke(old.litellmKeyId);
    await this.d.store.transitionGrant(old.id, 'active', { status: 'revoked' });
    await this.d.store.audit({ actorSlackId, action: 'renewed', grantId: old.id, detail: { replacedBy: newId } });
  }

  private async updateOwnerMessage(g: GrantRecord, msg: ui.Message) {
    const ref = g.ownerMessage ?? (await this.d.store.getGrant(g.id))?.ownerMessage;
    if (ref) await this.safely(() => this.d.slack.update(ref, msg.blocks, msg.text));
  }

  /** Secondary effects (notices, message updates) must not undo a decision that is already stored. */
  private async safely(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (err) {
      this.d.logger?.warn('non-fatal Slack/notifier call failed', (err as Error).message);
    }
  }
}
