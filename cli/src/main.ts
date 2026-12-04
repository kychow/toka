/**
 * tokenshare CLI.
 *
 *   tokenshare login --code tsr_...   redeem the one-time code from Slack
 *   tokenshare key [provider]         print the key (for $(...) in your shell)
 *   tokenshare status                 show borrowed keys, without the keys
 *   tokenshare logout [provider]      forget a borrowed key on this machine
 *
 * The key is only ever written to the keyring (or a 0600 file) and printed by
 * `key`. `login` prints export lines that call `key`, so the key itself never
 * lands in your terminal scrollback or shell history.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { defaultRunner, ensurePrivateDir, FileSecrets, systemKeyring, type Runner, type SecretStore } from './secrets.ts';

export const DEFAULT_SERVER = 'http://localhost:8787';
const CODE_RE = /^tsr_[0-9a-f]{64}$/;
const VERSION = '0.1.0';

const USAGE = `Usage:
  tokenshare login --code <tsr_...> [--server <url>]
  tokenshare key [anthropic|openai]
  tokenshare status
  tokenshare logout [anthropic|openai]

The login code comes from the tokenshare app's DM in Slack after your /borrow is approved.
Server: --server, else $TOKENSHARE_SERVER, else ${DEFAULT_SERVER}.`;

const Provider = z.enum(['anthropic', 'openai']);
type Provider = z.infer<typeof Provider>;

const RedeemResponse = z.object({
  grantId: z.string(),
  provider: Provider,
  models: z.array(z.string()),
  budgetTokens: z.number(),
  expiresAt: z.string(),
  baseUrl: z.string(),
  key: z.string().min(1),
});

const Borrowed = z.object({
  grantId: z.string(),
  models: z.array(z.string()),
  budgetTokens: z.number(),
  expiresAt: z.string(),
  baseUrl: z.string(),
  storage: z.enum(['keyring', 'file']),
});
type Borrowed = z.infer<typeof Borrowed>;
const State = z.partialRecord(Provider, Borrowed);
type State = Partial<Record<Provider, Borrowed>>;

const ENV_NAMES: Record<Provider, { base: string; key: string }> = {
  anthropic: { base: 'ANTHROPIC_BASE_URL', key: 'ANTHROPIC_API_KEY' },
  openai: { base: 'OPENAI_BASE_URL', key: 'OPENAI_API_KEY' },
};

export type Io = {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  fetch: typeof fetch;
  run: Runner;
  now: () => Date;
};

const defaultIo = (): Io => ({
  stdout: (s) => process.stdout.write(s + '\n'),
  stderr: (s) => process.stderr.write(s + '\n'),
  env: process.env,
  platform: process.platform,
  fetch: globalThis.fetch,
  run: defaultRunner,
  now: () => new Date(),
});

class CliError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
  ) {
    super(message);
  }
}

function configDir(env: Io['env']) {
  if (env.TOKENSHARE_HOME) return env.TOKENSHARE_HOME;
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), '.config'), 'tokenshare');
}

class Local {
  readonly dir: string;
  readonly keyring: SecretStore | null;
  readonly file: FileSecrets;
  constructor(private io: Io) {
    this.dir = configDir(io.env);
    this.keyring = systemKeyring(io.platform, io.run, io.env.TOKENSHARE_SECRET_STORE);
    this.file = new FileSecrets(this.dir);
  }
  private get statePath() {
    return join(this.dir, 'borrowed.json');
  }
  readState(): State {
    if (!existsSync(this.statePath)) return {};
    return State.parse(JSON.parse(readFileSync(this.statePath, 'utf8')));
  }
  writeState(s: State) {
    ensurePrivateDir(this.dir);
    writeFileSync(this.statePath, JSON.stringify(s, null, 2) + '\n', { mode: 0o600 });
  }
  saveKey(provider: Provider, key: string): { storage: Borrowed['storage']; where: string } {
    if (this.keyring?.set(provider, key)) {
      this.file.delete(provider);
      return { storage: 'keyring', where: this.keyring.name };
    }
    if (this.keyring) this.io.stderr(`Couldn't use the ${this.keyring.name}; saving to a private file instead.`);
    this.file.set(provider, key);
    return { storage: 'file', where: this.file.name };
  }
  readKey(provider: Provider, b: Borrowed) {
    return b.storage === 'keyring' ? (this.keyring?.get(provider) ?? null) : this.file.get(provider);
  }
  forget(provider: Provider) {
    this.keyring?.delete(provider);
    this.file.delete(provider);
    const s = this.readState();
    delete s[provider];
    this.writeState(s);
  }
}

function pickProvider(state: State, arg: string | undefined): Provider {
  if (arg) {
    const p = Provider.safeParse(arg);
    if (!p.success) throw new CliError(`Unknown provider "${arg}". Use anthropic or openai.`, 2);
    return p.data;
  }
  const have = Object.keys(state) as Provider[];
  if (have.length === 1) return have[0]!;
  if (have.length === 0) throw new CliError('No borrowed keys on this machine. Run `tokenshare login --code ...` first.');
  throw new CliError(`You have keys for ${have.join(' and ')}. Say which: tokenshare key <provider>`, 2);
}

const fmtTokens = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(2)}m` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : `${n}`);
const fmtDate = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function assertSafeServer(server: string) {
  let url: URL;
  try {
    url = new URL(server);
  } catch {
    throw new CliError(`"${server}" isn't a valid server URL.`, 2);
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return;
  throw new CliError(`Refusing to send a login code to ${server}: use https:// (plain http:// is only allowed for localhost).`, 2);
}

async function login(io: Io, local: Local, args: string[]) {
  const { values } = parseArgs({ args, options: { code: { type: 'string' }, server: { type: 'string' } } });
  const code = values.code?.trim();
  if (!code) throw new CliError(`Missing --code.\n\n${USAGE}`, 2);
  if (!CODE_RE.test(code)) throw new CliError('That doesn\'t look like a login code. Copy the whole "tsr_..." code from the Slack DM.', 2);
  const server = (values.server ?? io.env.TOKENSHARE_SERVER ?? DEFAULT_SERVER).replace(/\/+$/, '');
  assertSafeServer(server);

  ensurePrivateDir(local.dir);

  let res: Response;
  try {
    res = await io.fetch(`${server}/cli/redeem`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code }),
    });
  } catch {
    throw new CliError(`Couldn't reach the tokenshare server at ${server}. Is the tokenshare Slack app running? (Change it with --server or TOKENSHARE_SERVER.)`);
  }
  if (res.status === 410) {
    const { error } = (await res.json().catch(() => ({}))) as { error?: string };
    if (error === 'grant_not_active') throw new CliError('That grant is no longer active: it was revoked or has expired. Check /tokens in Slack.');
    throw new CliError('That code didn\'t work: it\'s wrong, already used, or more than 15 minutes old. Use "Ask to extend" in /tokens in Slack to get a new one.');
  }
  if (!res.ok) throw new CliError(`The tokenshare server returned an error (HTTP ${res.status}). Try again, or ask for a new code.`);
  const parsed = RedeemResponse.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new CliError('The tokenshare server sent a response this CLI doesn\'t understand. Update tokenshare and try again.');

  const r = parsed.data;
  const saved = local.saveKey(r.provider, r.key);
  const state = local.readState();
  state[r.provider] = { grantId: r.grantId, models: r.models, budgetTokens: r.budgetTokens, expiresAt: r.expiresAt, baseUrl: r.baseUrl, storage: saved.storage };
  local.writeState(state);

  const env = ENV_NAMES[r.provider];
  io.stderr(`Logged in. Your borrowed ${r.provider} key (${fmtTokens(r.budgetTokens)} tokens, until ${fmtDate(r.expiresAt)}) is saved in the ${saved.where}.`);
  io.stderr(`Models: ${r.models.join(', ')}`);
  io.stderr('Add these to your shell (or ~/.zshrc):\n');
  io.stdout(`export ${env.base}=${r.baseUrl}`);
  io.stdout(`export ${env.key}="$(tokenshare key ${r.provider})"`);
}

function key(io: Io, local: Local, args: string[]) {
  const state = local.readState();
  const provider = pickProvider(state, args[0]);
  const b = state[provider];
  if (!b) throw new CliError(`No borrowed ${provider} key on this machine. Run \`tokenshare login --code ...\` first.`);
  if (new Date(b.expiresAt) <= io.now()) throw new CliError(`Your borrowed ${provider} key expired ${fmtDate(b.expiresAt)}. Ask to extend in Slack (/tokens).`);
  const k = local.readKey(provider, b);
  if (!k) throw new CliError(`Your ${provider} key is missing from the ${b.storage}. Log in again with a new code.`);
  io.stdout(k);
}

function status(io: Io, local: Local) {
  const state = local.readState();
  const entries = Object.entries(state) as [Provider, Borrowed][];
  if (!entries.length) return io.stdout('No borrowed keys on this machine.');
  for (const [p, b] of entries) {
    const expired = new Date(b.expiresAt) <= io.now();
    io.stdout(`${p}: ${fmtTokens(b.budgetTokens)} tokens, ${expired ? 'expired' : 'expires'} ${fmtDate(b.expiresAt)}, grant ${b.grantId}`);
    io.stdout(`  models: ${b.models.join(', ')}`);
    io.stdout(`  gateway: ${b.baseUrl}`);
    io.stdout(`  stored in: ${b.storage === 'keyring' ? 'system keyring' : local.file.name}`);
  }
}

function logout(io: Io, local: Local, args: string[]) {
  const provider = pickProvider(local.readState(), args[0]);
  local.forget(provider);
  io.stderr(`Removed your borrowed ${provider} key from this machine. (The grant itself stays active until it expires or you give it back in Slack.)`);
}

export async function run(argv: string[], io: Io = defaultIo()): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
      io.stdout(USAGE);
      return cmd ? 0 : 2;
    }
    if (cmd === '--version' || cmd === '-v') {
      io.stdout(VERSION);
      return 0;
    }
    const local = new Local(io);
    if (cmd === 'login') await login(io, local, rest);
    else if (cmd === 'key') key(io, local, rest);
    else if (cmd === 'status') status(io, local);
    else if (cmd === 'logout') logout(io, local, rest);
    else throw new CliError(`Unknown command "${cmd}".\n\n${USAGE}`, 2);
    return 0;
  } catch (e) {
    if (e instanceof CliError) {
      io.stderr(e.message);
      return e.exitCode;
    }
    if (e instanceof Error && 'code' in e && (e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE')) {
      io.stderr(`${e.message}\n\n${USAGE}`);
      return 2;
    }
    io.stderr(`tokenshare failed: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}
