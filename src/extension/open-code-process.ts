/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-known-value-widening -- Filesystem and JSON boundaries are validated before connection data is used. */
import type { ChildProcess, SpawnOptions } from 'child_process';
import { existsSync, realpathSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { isAbsolute, join, resolve as resolvePath, win32 } from 'path';
import * as vscode from 'vscode';
import { detectInstallMethod, type OpenCodeInstallMethod } from '../shared/opencode-install';
import { asRecord } from '../shared/type-utils';
import type { ServerMode } from './extension-config';
import { logger } from './logger';
import { basicAuthorization, openCodeApiVersion } from './opencode-connection';
import { spawnOpenCodeCli } from './opencode-cli-spawn';
import { extractVersion } from './server-utils';
import {
  inspectLocalServerAccount,
  isLoopbackPortRefusing,
  terminateCliProcessTree,
} from './process-inspection';
import { buildServerEnv, getServerPathEntries } from './util/server-path';
import { getOpenCodeStateDirectory } from './opencode-state-paths';

const CLI_OUTPUT_MAX_CHARS = 1024 * 1024;
const CLI_OUTPUT_TRUNCATED_MARKER = '[earlier output truncated]\n';
const MAX_SERVER_PORT = 65_535;
/** The OpenCode default port, used by remote endpoints without an explicit port. */
const DEFAULT_SERVER_PORT = 4096;

export function appendBoundedCliOutput(current: string, chunk: string): string {
  const alreadyTruncated = current.startsWith(CLI_OUTPUT_TRUNCATED_MARKER);
  const previous = alreadyTruncated ? current.slice(CLI_OUTPUT_TRUNCATED_MARKER.length) : current;
  const combined = previous + chunk;
  if (!alreadyTruncated && combined.length <= CLI_OUTPUT_MAX_CHARS) return combined;
  return (
    CLI_OUTPUT_TRUNCATED_MARKER +
    combined.slice(-(CLI_OUTPUT_MAX_CHARS - CLI_OUTPUT_TRUNCATED_MARKER.length))
  );
}

export function getOpenCodeConfigDirectory(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform = process.platform
) {
  const configured = env.XDG_CONFIG_HOME?.trim();
  if (platform === 'win32') {
    return win32.join(configured || win32.join(home, '.config'), 'opencode');
  }

  return join(configured || join(home, '.config'), 'opencode');
}

export function getOpenCodeConfigPaths(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform = process.platform
) {
  const directory = getOpenCodeConfigDirectory(env, home, platform);
  const pathJoin = platform === 'win32' ? win32.join : join;
  return ['config.json', 'opencode.json', 'opencode.jsonc'].map((name) =>
    pathJoin(directory, name)
  );
}

function validateServerPort(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_SERVER_PORT
  ) {
    throw new Error(
      `Invalid opencode.server.port value (${String(value)}). Set opencode.server.port to an integer between 1 and ${MAX_SERVER_PORT}, or clear it to use port ${DEFAULT_SERVER_PORT}.`
    );
  }
  return value;
}

export type OpenCodePortSetting = number | 'auto';

/**
 * An unset (`null` or missing) port selects the default. The previously documented `"auto"`
 * still does, so existing settings keep working. Anything else must be a valid TCP port.
 */
export function readServerPortSetting(value: unknown): OpenCodePortSetting {
  return value === undefined || value === null || value === 'auto'
    ? 'auto'
    : validateServerPort(value);
}

// Missing, unreadable, malformed, and invalid files all read as absent.
async function readJsonFile<T>(
  path: string,
  parseValue: (value: unknown) => T | null
): Promise<T | null> {
  try {
    return parseValue(JSON.parse(await readFile(path, 'utf-8')));
  } catch {
    return null;
  }
}

/**
 * The endpoint the extension connects to and the local OpenCode CLI. The extension never launches, stops, or
 * updates an OpenCode server: `local` attaches to the user's own OpenCode service and `remote`
 * attaches to a server on a loopback port.
 */
export class OpenCodeProcess {
  // Windows resolves through a .cmd shim and is frequently slowed by realtime
  // antivirus scanning, so a 5s budget produces spurious "timed out" errors.
  private static readonly CLI_COMMAND_TIMEOUT_MS = process.platform === 'win32' ? 10_000 : 5000;
  private static readonly VERSION_CHECK_INTERVAL_MS = 5 * 60_000;
  private static readonly MISSING_CLI_MESSAGE = 'OpenCode CLI not found.';

  private _port: number;
  private command: string;
  private resolvedCommandCache: { key: string; value: string; found: boolean } | null = null;
  private installedCliVersionCache: { value: string | null; checkedAt: number } | null = null;
  private installedCliVersionOperation: Promise<string | null> | null = null;
  /** Credentials from the local service registration, valid only for `credentialUrl`. */
  private serverPassword: string | undefined;
  private credentialUrl: string | undefined;
  private lastCredentialDiagnostic: string | undefined;
  /** OS identity of the verified local service listener. */
  private localIdentity?: string;

  constructor(
    port: OpenCodePortSetting,
    private readonly mode: ServerMode,
    command?: string
  ) {
    this._port = validateServerPort(port === 'auto' ? DEFAULT_SERVER_PORT : port);
    this.command = command?.trim() || '';
  }

  get port(): number {
    return this._port;
  }

  get url(): string {
    return `http://127.0.0.1:${this._port}`;
  }

  updateCommand(command: string) {
    const trimmed = command.trim();
    if (trimmed === this.command) return;
    this.command = trimmed;
    this.clearResolvedCommandCache();
  }

  private get localServiceFile() {
    return join(
      process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'),
      'opencode',
      'service.json'
    );
  }

  matchesLocalListener(account?: { kind: string; identity?: string }): boolean {
    return (
      account?.kind === 'same-user' &&
      !!this.localIdentity &&
      account.identity === this.localIdentity
    );
  }

  get localServicePassword(): string | undefined {
    return this.credentialUrl === this.url ? this.serverPassword : undefined;
  }

  async connectLocalService(signal: AbortSignal) {
    this.localIdentity = undefined;
    this.credentialUrl = undefined;
    const registration = await readJsonFile(this.localServiceFile, asRecord);
    const unavailable =
      'No verified local OpenCode V2 service. Run "opencode service start", then reconnect the extension.';
    signal.throwIfAborted();
    if (typeof registration?.version === 'string' && openCodeApiVersion(registration.version) !== 2)
      throw new Error('The registered OpenCode service is unsupported. OpenCode V2 is required.');
    if (
      !registration ||
      typeof registration.url !== 'string' ||
      typeof registration.version !== 'string' ||
      typeof registration.password !== 'string' ||
      !registration.password ||
      registration.password.length > 4096
    )
      throw new Error(unavailable);
    const url = URL.parse(registration.url);
    if (
      !url ||
      url.origin !== registration.url ||
      url.hostname !== '127.0.0.1' ||
      url.protocol !== 'http:' ||
      !url.port
    )
      throw new Error(unavailable);
    const account = await inspectLocalServerAccount(Number(url.port));
    if (
      account.kind !== 'same-user' ||
      !account.identity ||
      !account.birthIdentity ||
      !account.pid ||
      registration.pid !== account.pid
    )
      throw new Error(unavailable);
    signal.throwIfAborted();
    this._port = validateServerPort(Number(url.port));
    this.serverPassword = registration.password;
    this.credentialUrl = this.url;
    this.localIdentity = account.identity;
    return { pid: account.pid, version: registration.version };
  }

  get serverAuthorization(): string | undefined {
    if (this.serverPassword && this.credentialUrl === this.url) {
      this.lastCredentialDiagnostic = undefined;
      return basicAuthorization(this.serverPassword);
    }
    // Local mode sends only the verified registration's password, never environment credentials.
    if (this.mode === 'local') return undefined;
    const password = process.env.OPENCODE_SERVER_PASSWORD;
    // An empty username means the default, as the diagnostic reports.
    const username = process.env.OPENCODE_SERVER_USERNAME || undefined;
    const diagnostic = password
      ? 'Using OpenCode credentials from environment variables: OPENCODE_SERVER_PASSWORD=*; ' +
        `OPENCODE_SERVER_USERNAME=${username ? '*' : 'opencode (default)'}`
      : 'No credentials for OpenCode were provided; connecting without authentication.';
    if (this.lastCredentialDiagnostic !== diagnostic) {
      logger.info(diagnostic);
      this.lastCredentialDiagnostic = diagnostic;
    }
    return password ? basicAuthorization(password, username) : undefined;
  }

  /**
   * Identifies a published server that a stopped window could attach to. It grants no
   * rights: attaching still verifies the registration and its credentials.
   */
  async readReplacementEvidence(): Promise<string | null> {
    if (this.mode === 'local') {
      const registration = await readJsonFile(this.localServiceFile, asRecord);
      return typeof registration?.pid === 'number' && typeof registration.url === 'string'
        ? `local:${registration.pid}:${registration.url}`
        : null;
    }
    return (await isLoopbackPortRefusing(this._port)) ? null : `remote:${this._port}`;
  }

  /** Cached local CLI version. Reading it does not grant lifecycle rights to any server. */
  async readInstalledCliVersion(): Promise<string | null> {
    const now = Date.now();
    if (
      this.installedCliVersionCache &&
      now - this.installedCliVersionCache.checkedAt < OpenCodeProcess.VERSION_CHECK_INTERVAL_MS
    ) {
      return this.installedCliVersionCache.value;
    }
    if (this.installedCliVersionOperation) return this.installedCliVersionOperation;

    const operation = this.readInstalledCliVersionUncached();
    this.installedCliVersionOperation = operation;
    try {
      const value = await operation;
      this.installedCliVersionCache = { value, checkedAt: now };
      return value;
    } finally {
      if (this.installedCliVersionOperation === operation) {
        this.installedCliVersionOperation = null;
      }
    }
  }

  private async readInstalledCliVersionUncached(): Promise<string | null> {
    // Re-scan automatic discovery when the version cache expires so a newly
    // installed v2 CLI replaces the cached CLI path.
    if (!this.command) {
      this.resolvedCommandCache = null;
      const key = this.getResolvedCommandCacheKey();
      const candidates = this.getAutomaticCommandCandidates();
      let fallback: { command: string; version: string | null } | null = null;
      let firstError: Error | null = null;
      for (const command of candidates) {
        this.resolvedCommandCache = { key, value: command, found: true };
        try {
          const version = await this.readResolvedCliVersion();
          // A command named opencode2 can be a wrapper around an unsupported binary. Its name
          // must not hide a real v2 installation later in the search path.
          if (openCodeApiVersion(version ?? '') === 2) return version;
          fallback ??= { command, version };
        } catch (error) {
          firstError ??= error instanceof Error ? error : new Error(String(error));
        }
      }
      if (fallback) {
        this.resolvedCommandCache = { key, value: fallback.command, found: true };
        return fallback.version;
      }
      this.resolvedCommandCache = null;
      if (firstError) throw firstError;
    }

    return this.readResolvedCliVersion();
  }

  private async readResolvedCliVersion(): Promise<string | null> {
    try {
      return extractVersion(await this.runCliCommand(['--version']));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (
        message.includes('ENOENT') ||
        message.includes(OpenCodeProcess.MISSING_CLI_MESSAGE) ||
        /command not found: ?opencode/i.test(message)
      ) {
        return null;
      }
      // The Windows shim reports itself missing through cmd.exe rather than
      // ENOENT, and only counts when the CLI is the command that went missing.
      if (
        !this.resolveCommandInfo().found &&
        (/is not recognized as an internal or external command/i.test(message) ||
          /the system cannot find the (path|file) specified/i.test(message))
      ) {
        return null;
      }
      throw err;
    }
  }

  resolveCommand(): string {
    return this.resolveCommandInfo().command;
  }

  /** Drops the memoized lookup so a CLI installed while this window was open is picked up. */
  clearResolvedCommandCache() {
    this.resolvedCommandCache = null;
    this.installedCliVersionCache = null;
  }

  /**
   * Resolves the CLI path and reports whether it was actually found on disk.
   * `found` separates "OpenCode is not installed" from "the path you configured
   * does not exist".
   */
  resolveCommandInfo(): { command: string; found: boolean } {
    if (this.command) {
      const looksLikePath = /[\\/]/.test(this.command);
      if (looksLikePath) {
        const pathTools =
          process.platform === 'win32' ? win32 : { isAbsolute, resolve: resolvePath };
        const command = pathTools.isAbsolute(this.command)
          ? this.command
          : pathTools.resolve(this.getWorkspaceCwd() || process.cwd(), this.command);
        return { command, found: existsSync(command) };
      }

      const candidates =
        process.platform === 'win32' && !/\.(?:exe|cmd|bat)$/i.test(this.command)
          ? [this.command, `${this.command}.exe`, `${this.command}.cmd`, `${this.command}.bat`]
          : [this.command];
      for (const dir of getServerPathEntries()) {
        for (const candidate of candidates) {
          const command = join(dir, candidate);
          if (existsSync(command)) return { command, found: true };
        }
      }
      return { command: this.command, found: false };
    }

    const cacheKey = this.getResolvedCommandCacheKey();
    if (this.resolvedCommandCache?.key === cacheKey) {
      return {
        command: this.resolvedCommandCache.value,
        found: this.resolvedCommandCache.found,
      };
    }

    const command = this.getAutomaticCommandCandidates()[0];
    if (command) {
      this.resolvedCommandCache = { key: cacheKey, value: command, found: true };
      return { command, found: true };
    }

    const fallback = process.platform === 'win32' ? 'opencode.cmd' : 'opencode';
    this.resolvedCommandCache = { key: cacheKey, value: fallback, found: false };
    return { command: fallback, found: false };
  }

  private getAutomaticCommandCandidates(): string[] {
    const commands: string[] = [];
    const directories = getServerPathEntries();
    for (const name of ['opencode2', 'opencode']) {
      const candidates =
        process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
      for (const dir of directories) {
        for (const candidate of candidates) {
          const fullPath = join(dir, candidate);
          if (existsSync(fullPath)) commands.push(fullPath);
        }
      }
    }

    return [...new Set(commands)];
  }

  getInstallInfo(): {
    resolvedCommand: string;
    found: boolean;
    installMethod: OpenCodeInstallMethod;
    searchedPaths: string[];
  } {
    const { command, found } = this.resolveCommandInfo();
    return {
      resolvedCommand: command,
      found,
      installMethod: detectInstallMethod({
        // `/opt/homebrew/bin/opencode` is the same path whether Homebrew or an
        // npm global under Homebrew's Node put it there; only the link target
        // (Cellar vs node_modules) tells them apart.
        resolvedCommand: found ? this.resolveLinkTarget(command) : command,
        configuredCommand: this.command,
      }),
      searchedPaths: this.command && /[\\/]/.test(this.command) ? [] : getServerPathEntries(),
    };
  }

  private resolveLinkTarget(command: string): string {
    try {
      return realpathSync(command);
    } catch {
      return command;
    }
  }

  private runCliCommand(args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let proc: ChildProcess | null = null;

      const finish = (result: { output?: string; error?: Error }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        proc?.removeAllListeners();
        proc?.stdout?.removeAllListeners('data');
        proc?.stderr?.removeAllListeners('data');
        proc = null;
        if (result.error) reject(result.error);
        else resolve(result.output ?? '');
      };

      try {
        const spawnOptions: SpawnOptions = {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: this.getWorkspaceCwd(),
          env: buildServerEnv(),
          windowsHide: true,
        };
        proc = spawnOpenCodeCli(this.resolveCommand(), args, spawnOptions);
        proc.stdout?.on('data', (data: Buffer) => {
          stdout = appendBoundedCliOutput(stdout, data.toString());
        });
        proc.stderr?.on('data', (data: Buffer) => {
          stderr = appendBoundedCliOutput(stderr, data.toString());
        });
        proc.once('error', (err) => {
          if (timedOut) return;
          finish({
            error: err.message.includes('ENOENT')
              ? new Error(OpenCodeProcess.MISSING_CLI_MESSAGE)
              : err,
          });
        });
        proc.once('close', (code, signal) => {
          if (timedOut) return;
          if (code === 0) {
            finish({ output: stdout.trim() });
            return;
          }
          const message =
            stderr.trim() ||
            stdout.trim() ||
            `OpenCode CLI command failed${signal ? ` (${signal})` : code !== null ? ` (code ${code})` : ''}`;
          finish({ error: new Error(message) });
        });

        timer = setTimeout(() => {
          const runningProc = proc;
          timedOut = true;
          if (!runningProc) {
            finish({ error: new Error('OpenCode CLI command timed out') });
            return;
          }
          void terminateCliProcessTree(runningProc).then(() => {
            finish({ error: new Error('OpenCode CLI command timed out') });
          });
        }, OpenCodeProcess.CLI_COMMAND_TIMEOUT_MS);
      } catch (err) {
        finish({ error: err instanceof Error ? err : new Error(String(err)) });
      }
    });
  }

  getWorkspaceCwd(): string | undefined {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    const activeFolder = activeUri ? vscode.workspace.getWorkspaceFolder(activeUri) : undefined;
    if (activeFolder) {
      return activeFolder.uri.fsPath;
    }

    const folders = vscode.workspace.workspaceFolders;
    return folders && folders.length > 0
      ? folders[0]!.uri.fsPath
      : getOpenCodeStateDirectory('scratch');
  }

  private getResolvedCommandCacheKey() {
    return JSON.stringify({
      platform: process.platform,
      pathEntries: getServerPathEntries(),
      home: process.env.HOME || process.env.USERPROFILE || '',
      pnpmHome: process.env.PNPM_HOME || '',
      appData: process.env.APPDATA || '',
      localAppData: process.env.LOCALAPPDATA || '',
    });
  }
}
