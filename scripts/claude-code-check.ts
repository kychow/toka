/**
 * Runs the real Claude Code CLI against the Toka proxy and the fake Anthropic
 * server: `pnpm check:claude-code`. Uses a temporary config dir and settings
 * file, so ~/.claude is never read or written, and only `mock-` keys.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, encryptSecret, newTokaKey, sha256Hex } from '../packages/db/src/index.ts';
import { startMockLlm } from '../services/mock-llm/src/index.ts';
import { createProxy } from '../services/proxy/src/index.ts';

const CLAUDE_BIN = process.env.CLAUDE_BIN ?? 'claude';
const MODEL = 'claude-haiku-5-5';
const MONTHLY_LIMIT = 5_000;
const RUN_TIMEOUT_MS = 180_000;
const TOKA_SECRET = randomBytes(32).toString('hex');
const SLACK_ID = 'UCHECK';
const ANTHROPIC_KEY = 'mock-check';
const OUT_OF_TOKENS = "Toka: you're out of tokens";

type Line = { at: number; text: string };
type Run = { code: number | null; lines: Line[]; stderr: string; timedOut: boolean };

const results: { name: string; ok: boolean; detail: string }[] = [];
const check = (name: string, ok: boolean, detail: string) => results.push({ name, ok, detail });

const store = new MemoryStore();
const tokaKey = newTokaKey();
const mock = await startMockLlm();
const proxyLog: string[] = [];
const seenPaths: string[] = [];
const proxy = createProxy({
  store,
  upstreamUrl: mock.url,
  publicUrl: 'http://localhost',
  tokaSecret: TOKA_SECRET,
  testMode: true,
  log: (m) => proxyLog.push(m),
});
proxy.server.on('request', (req) => {
  const presented = [req.headers.authorization?.replace(/^Bearer\s+/i, ''), req.headers['x-api-key']];
  seenPaths.push(`${req.method} ${req.url}${presented.includes(tokaKey) ? '' : ' (without the Toka key)'}`);
});
const { url: proxyUrl } = await proxy.listen(0);

const joinedAt = new Date().toISOString();
await store.upsertPerson({
  slackId: SLACK_ID,
  tokaKeyHash: sha256Hex(tokaKey),
  anthropicKeyEnc: encryptSecret(ANTHROPIC_KEY, TOKA_SECRET),
  monthlyLimit: MONTHLY_LIMIT,
  joinedAt,
  updatedAt: joinedAt,
});

type WorkDirs = { root: string; configDir: string; cwd: string; settingsFile: string };

let work: WorkDirs | undefined;
let running: ChildProcess | undefined;

function removeWork() {
  if (work) rmSync(work.root, { recursive: true, force: true });
  work = undefined;
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    running?.kill('SIGKILL');
    removeWork();
    process.exit(130);
  });
}

function makeWorkDirs(): WorkDirs {
  const root = mkdtempSync(join(tmpdir(), 'toka-claude-check-'));
  const dirs = { root, configDir: join(root, 'config'), cwd: join(root, 'cwd'), settingsFile: join(root, 'settings.json') };
  work = dirs;
  for (const dir of [dirs.configDir, dirs.cwd]) mkdirSync(dir);
  writeFileSync(dirs.settingsFile, JSON.stringify({ env: { ANTHROPIC_BASE_URL: proxyUrl, ANTHROPIC_AUTH_TOKEN: tokaKey } }));
  return dirs;
}

function childEnv(configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE|CCR_)/.test(name)) delete env[name];
  const noProxy = ['localhost', '127.0.0.1', env.NO_PROXY, env.no_proxy].filter(Boolean).join(',');
  return {
    ...env,
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: proxyUrl,
    ANTHROPIC_AUTH_TOKEN: tokaKey,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

function runClaude(dirs: WorkDirs, prompt: string): Promise<Run> {
  const args = [
    '-p',
    prompt,
    '--settings',
    dirs.settingsFile,
    '--model',
    MODEL,
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--no-session-persistence',
    '--max-turns',
    '1',
    '--tools',
    '',
  ];
  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, args, { cwd: dirs.cwd, env: childEnv(dirs.configDir), stdio: ['ignore', 'pipe', 'pipe'] });
    running = child;
    const lines: Line[] = [];
    let partial = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, RUN_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      const parts = (partial + chunk.toString('utf8')).split('\n');
      partial = parts.pop() ?? '';
      for (const text of parts) if (text.trim()) lines.push({ at: Date.now(), text });
    });
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (err) => {
      stderr += String(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      running = undefined;
      if (partial.trim()) lines.push({ at: Date.now(), text: partial });
      resolve({ code, lines, stderr, timedOut });
    });
  });
}

function events(run: Run): { at: number; event: Record<string, any> }[] {
  return run.lines.flatMap((l) => {
    try {
      return [{ at: l.at, event: JSON.parse(l.text) as Record<string, any> }];
    } catch {
      return [];
    }
  });
}

function textDeltas(run: Run) {
  return events(run).filter(({ event }) => event.type === 'stream_event' && event.event?.type === 'content_block_delta' && event.event?.delta?.type === 'text_delta');
}

function summarize(run: Run) {
  const result = events(run).find(({ event }) => event.type === 'result')?.event;
  return `exit ${run.code}${run.timedOut ? ' (timed out)' : ''}; result: ${JSON.stringify(result?.result ?? result?.subtype ?? null)}; stderr: ${JSON.stringify(run.stderr.slice(0, 300))}`;
}

const allOutput = (run: Run) => run.lines.map((l) => l.text).join('\n') + run.stderr;

try {
  const dirs = makeWorkDirs();
  const hi = await runClaude(dirs, 'say hi [mock input=10 output=5]');
  const hiOut = allOutput(hi);
  check('reply is paid through Toka', hiOut.includes('Paid by mock-'), summarize(hi));
  const deltas = textDeltas(hi);
  const spread = deltas.length > 1 ? deltas.at(-1)!.at - deltas[0]!.at : 0;
  check('reply streamed in pieces', deltas.length >= 2 && spread > 0, `${deltas.length} text deltas over ${spread} ms`);

  const big = await runClaude(dirs, `use it all [mock input=${MONTHLY_LIMIT} output=1]`);
  check('a large request still goes through while tokens are left', allOutput(big).includes('Paid by mock-'), summarize(big));

  const out = await runClaude(dirs, 'one more [mock input=10 output=5]');
  check('out of tokens message reaches Claude Code', allOutput(out).includes(OUT_OF_TOKENS), summarize(out));

  const leaked = [...proxyLog, ...seenPaths].some((l) => l.includes(tokaKey) || l.includes(ANTHROPIC_KEY));
  check('proxy log has no keys', !leaked, `${proxyLog.length} log lines`);
} finally {
  removeWork();
  await proxy.close();
  await mock.close();
}

const others = [...new Set(seenPaths.filter((p) => !p.startsWith('POST /v1/messages')))];
console.log('\nRequests that reached the proxy:', [...new Set(seenPaths)].join(', ') || 'none');
if (others.length) console.log('Side requests the proxy does not serve (404):', others.join(', '));
console.log('Proxy log:', proxyLog.join(' | ') || 'empty');
console.log('');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.detail})`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${failed ? 'FAIL' : 'PASS'}: ${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
