/**
 * Where the borrowed key lives on this machine: the macOS keychain, the
 * Linux Secret Service (secret-tool), or a 0600 file as the fallback.
 * Keys never go on a command line, where `ps` could see them.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const SERVICE = 'tokenshare';

export type RunResult = { status: number | null; stdout: string };
export type Runner = (cmd: string, args: string[], input?: string) => RunResult;

export const defaultRunner: Runner = (cmd, args, input) => {
  const r = spawnSync(cmd, args, { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '' };
};

export interface SecretStore {
  readonly name: string;
  set(account: string, secret: string): boolean;
  get(account: string): string | null;
  delete(account: string): void;
}

export class MacKeychain implements SecretStore {
  readonly name = 'macOS keychain';
  constructor(private run: Runner) {}
  set(account: string, secret: string) {
    if (!/^[\w.-]+$/.test(secret)) return false;
    const r = this.run('security', ['-i'], `add-generic-password -U -a "${account}" -s "${SERVICE}" -w "${secret}"\n`);
    return r.status === 0 && this.get(account) === secret;
  }
  get(account: string) {
    const r = this.run('security', ['find-generic-password', '-a', account, '-s', SERVICE, '-w']);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  delete(account: string) {
    this.run('security', ['delete-generic-password', '-a', account, '-s', SERVICE]);
  }
}

export class SecretTool implements SecretStore {
  readonly name = 'Secret Service keyring';
  constructor(private run: Runner) {}
  set(account: string, secret: string) {
    const r = this.run('secret-tool', ['store', '--label', `${SERVICE} ${account}`, 'service', SERVICE, 'account', account], secret);
    return r.status === 0 && this.get(account) === secret;
  }
  get(account: string) {
    const r = this.run('secret-tool', ['lookup', 'service', SERVICE, 'account', account]);
    return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  delete(account: string) {
    this.run('secret-tool', ['clear', 'service', SERVICE, 'account', account]);
  }
}

export class FileSecrets implements SecretStore {
  readonly name: string;
  private readonly path: string;
  constructor(private dir: string) {
    this.path = join(dir, 'secrets.json');
    this.name = `${this.path} (readable only by you)`;
  }
  private read(): Record<string, string> {
    if (!existsSync(this.path)) return {};
    try {
      return JSON.parse(readFileSync(this.path, 'utf8')) as Record<string, string>;
    } catch {
      throw new Error(`${this.path} is unreadable. Delete it and log in again with a new code.`);
    }
  }
  private write(data: Record<string, string>) {
    ensurePrivateDir(this.dir);
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
  set(account: string, secret: string) {
    this.write({ ...this.read(), [account]: secret });
    return true;
  }
  get(account: string) {
    return this.read()[account] ?? null;
  }
  delete(account: string) {
    const data = this.read();
    if (!(account in data)) return;
    delete data[account];
    this.write(data);
  }
}

export function ensurePrivateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export type SecretStoreChoice = 'keychain' | 'secret-tool' | 'file';

/** The OS keyring if this machine has one, else null. */
export function systemKeyring(platform: NodeJS.Platform, run: Runner, forced?: string): SecretStore | null {
  if (forced === 'file') return null;
  if ((forced === 'keychain' || !forced) && platform === 'darwin') return new MacKeychain(run);
  if ((forced === 'secret-tool' || !forced) && platform === 'linux' && run('secret-tool', ['--version']).status !== null) return new SecretTool(run);
  return null;
}
