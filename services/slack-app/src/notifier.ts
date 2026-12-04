/**
 * Stand-in Notifier until workstream C's service lands: DMs the requester for
 * the decisions the Slack app makes (denied, revoked). Every other event kind
 * belongs to the notifier service and is ignored here.
 */
import type { Notifier, NotifyEvent } from '@tokenshare/contracts';
import type { Store } from '@tokenshare/db';
import type { SlackDM } from '@tokenshare/slack';

export function createInterimNotifier(store: Store, slack: SlackDM): Notifier {
  return {
    async send(e: NotifyEvent) {
      if (e.kind !== 'denied' && e.kind !== 'revoked') return;
      const g = await store.getGrant(e.grantId);
      if (!g) return;
      const text =
        e.kind === 'denied'
          ? `<@${g.ownerSlackId}> declined your request to borrow their ${g.provider} key.`
          : `Your borrowed ${g.provider} key from <@${g.ownerSlackId}> was revoked and no longer works.`;
      await slack.postDM(g.requesterSlackId, [{ type: 'section', text: { type: 'mrkdwn', text } }], text);
    },
  };
}
