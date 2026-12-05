/** Usage the fake server reports for one request, or the error status it should return. */
export type MockTag = {
  input: number;
  output: number;
  cacheWrite: number;
  cacheRead: number;
  error?: number;
};

export const DEFAULT_TAG: MockTag = { input: 100, output: 100, cacheWrite: 0, cacheRead: 0 };

const TAG_PATTERN = /\[mock((?:\s+[a-z_]+=\d+)*)\s*\]/;
const FIELD_PATTERN = /([a-z_]+)=(\d+)/g;

type ContentBlock = { type?: unknown; text?: unknown };
type Message = { role?: unknown; content?: unknown };

/** Text of the latest user message: a string, or the joined text blocks of an array. */
export function latestUserText(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  const latest = [...(messages as Message[])].reverse().find((m) => m?.role === 'user');
  if (!latest) return '';
  if (typeof latest.content === 'string') return latest.content;
  if (!Array.isArray(latest.content)) return '';
  return (latest.content as ContentBlock[])
    .filter((b) => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text as string)
    .join('\n');
}

/** Parses `[mock input=.. output=.. cache_write=.. cache_read=.. error=..]`; no tag gives the defaults. */
export function parseTag(text: string): MockTag {
  const match = TAG_PATTERN.exec(text);
  if (!match) return { ...DEFAULT_TAG };
  const tag: MockTag = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  for (const [, name, value] of (match[1] ?? '').matchAll(FIELD_PATTERN)) {
    const n = Number(value);
    if (name === 'input') tag.input = n;
    else if (name === 'output') tag.output = n;
    else if (name === 'cache_write') tag.cacheWrite = n;
    else if (name === 'cache_read') tag.cacheRead = n;
    else if (name === 'error') tag.error = n;
  }
  return tag;
}
