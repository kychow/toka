import type { TokenCounts } from '@tokenshare/db';

export type SeenUsage = TokenCounts & { model?: string };

const FIELDS = [
  ['input_tokens', 'input'],
  ['output_tokens', 'output'],
  ['cache_creation_input_tokens', 'cacheWrite'],
  ['cache_read_input_tokens', 'cacheRead'],
] as const;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Overwrites each count that `usage` carries as a non-negative number. */
export function applyUsage(target: TokenCounts, usage: unknown) {
  if (!isRecord(usage)) return;
  for (const [wire, field] of FIELDS) {
    const v = usage[wire];
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) target[field] = Math.floor(v);
  }
}

const emptyCounts = (): TokenCounts => ({ input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });

/** Usage from a non-streaming reply body, or null if it has none. */
export function usageFromJson(body: Buffer): SeenUsage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isRecord(parsed.usage)) return null;
  const seen: SeenUsage = emptyCounts();
  applyUsage(seen, parsed.usage);
  if (typeof parsed.model === 'string') seen.model = parsed.model;
  return seen;
}

/**
 * Follows an Anthropic SSE stream fed in arbitrary chunks. Usage starts from
 * `message_start`; each `message_delta` overwrites the fields it carries,
 * because they are running totals.
 */
export class SseUsageParser {
  private decoder = new TextDecoder();
  private partial = '';
  private skipLeadingLf = false;
  private data: string[] = [];
  private seen: SeenUsage | null = null;

  push(chunk: Uint8Array) {
    this.feed(this.decoder.decode(chunk, { stream: true }));
  }

  end() {
    this.feed(this.decoder.decode());
    if (this.partial) this.line(this.partial);
    this.partial = '';
    this.dispatch();
  }

  usage(): SeenUsage | null {
    return this.seen && { ...this.seen };
  }

  private feed(text: string) {
    if (this.skipLeadingLf && text.startsWith('\n')) text = text.slice(1);
    if (text) this.skipLeadingLf = text.endsWith('\r');
    const lines = (this.partial + text).split(/\r\n|\r|\n/);
    this.partial = lines.pop() ?? '';
    for (const l of lines) this.line(l);
  }

  private line(l: string) {
    if (l === '') return this.dispatch();
    if (!l.startsWith('data:')) return;
    this.data.push(l.slice(l.startsWith('data: ') ? 6 : 5));
  }

  private dispatch() {
    if (!this.data.length) return;
    const payload = this.data.join('\n');
    this.data = [];
    let event: unknown;
    try {
      event = JSON.parse(payload);
    } catch {
      return;
    }
    if (!isRecord(event)) return;
    if (event.type === 'message_start' && isRecord(event.message)) {
      this.seen = emptyCounts();
      applyUsage(this.seen, event.message.usage);
      if (typeof event.message.model === 'string') this.seen.model = event.message.model;
    } else if (event.type === 'message_delta') {
      this.seen ??= emptyCounts();
      applyUsage(this.seen, event.usage);
    }
  }
}
