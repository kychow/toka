/**
 * Thin wrapper over the Slack Web API for direct messages, plus an in-memory
 * fake that records every call. Services depend on the `SlackDM` interface.
 */
import type { WebClient } from '@slack/web-api';

// Block Kit blocks are passed through untouched; callers build them.
export type Blocks = unknown[];

export interface MessageRef {
  channel: string;
  ts: string;
}

export interface SlackDM {
  /** DM a user. `text` is the notification/fallback text. */
  postDM(slackUserId: string, blocks: Blocks, text: string): Promise<MessageRef>;
  /** Replace a message the bot posted earlier. */
  update(ref: MessageRef, blocks: Blocks, text: string): Promise<void>;
}

export function createSlackDM(client: WebClient): SlackDM {
  return {
    async postDM(slackUserId, blocks, text) {
      // Posting to a user ID opens (or reuses) the bot's DM with that user.
      const res = await client.chat.postMessage({ channel: slackUserId, blocks: blocks as never, text });
      if (!res.ok || !res.channel || !res.ts) throw new Error(`chat.postMessage failed: ${res.error ?? 'unknown'}`);
      return { channel: res.channel, ts: res.ts };
    },
    async update(ref, blocks, text) {
      const res = await client.chat.update({ channel: ref.channel, ts: ref.ts, blocks: blocks as never, text });
      if (!res.ok) throw new Error(`chat.update failed: ${res.error ?? 'unknown'}`);
    },
  };
}

export type FakeSlackCall =
  | { method: 'postDM'; user: string; blocks: Blocks; text: string; ref: MessageRef }
  | { method: 'update'; ref: MessageRef; blocks: Blocks; text: string };

export class FakeSlack implements SlackDM {
  readonly calls: FakeSlackCall[] = [];
  private seq = 0;

  async postDM(user: string, blocks: Blocks, text: string) {
    const ref = { channel: `D_${user}`, ts: `1700000000.${String(++this.seq).padStart(6, '0')}` };
    this.calls.push({ method: 'postDM', user, blocks, text, ref });
    return ref;
  }

  async update(ref: MessageRef, blocks: Blocks, text: string) {
    this.calls.push({ method: 'update', ref, blocks, text });
  }

  dmsTo(user: string) {
    return this.calls.filter((c): c is Extract<FakeSlackCall, { method: 'postDM' }> => c.method === 'postDM' && c.user === user);
  }
}
