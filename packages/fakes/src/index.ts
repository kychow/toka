import type { Notifier, NotifyEvent } from '@tokenshare/contracts';

export class FakeNotifier implements Notifier {
  readonly sent: NotifyEvent[] = [];
  async send(e: NotifyEvent) {
    this.sent.push(e);
  }
}
