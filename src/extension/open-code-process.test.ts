/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These tests replace OS inspection, PATH discovery, and CLI processes at the module boundary and write deliberately malformed service registrations. */
import { EventEmitter } from 'events';
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { LocalServerAccount } from './process-inspection';

const mocks = vi.hoisted(() => ({
  inspectLocalServerAccount: vi.fn<(port: number) => Promise<LocalServerAccount>>(),
  isLoopbackPortRefusing: vi.fn<(port: number) => Promise<boolean>>(),
  terminateCliProcessTree: vi.fn(() => Promise.resolve()),
  pathEntries: [] as string[],
  spawn: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  vscode: {
    window: { activeTextEditor: undefined as { document: { uri: unknown } } | undefined },
    workspace: {
      workspaceFolders: undefined as { uri: { fsPath: string } }[] | undefined,
      getWorkspaceFolder: vi.fn((): { uri: { fsPath: string } } | undefined => undefined),
    },
  },
}));

vi.mock('vscode', () => mocks.vscode);
vi.mock('./logger', () => ({ logger: mocks.logger }));
vi.mock('cross-spawn', () => ({ spawn: mocks.spawn }));
vi.mock('./process-inspection', () => ({
  inspectLocalServerAccount: mocks.inspectLocalServerAccount,
  isLoopbackPortRefusing: mocks.isLoopbackPortRefusing,
  terminateCliProcessTree: mocks.terminateCliProcessTree,
}));
vi.mock('./util/server-path', () => ({
  getServerPathEntries: () => mocks.pathEntries,
  buildServerEnv: () => ({}),
}));

import {
  appendBoundedCliOutput,
  getOpenCodeConfigDirectory,
  getOpenCodeConfigPaths,
  OpenCodeProcess,
  readServerPortSetting,
} from './open-code-process';
import { getOpenCodeStateDirectory } from './opencode-state-paths';

const originalPlatform = process.platform;
const SERVICE_PID = 1_074_000_000 + process.pid;

function sameUser(pid = SERVICE_PID): LocalServerAccount {
  return { kind: 'same-user', pid, birthIdentity: 'birth-1', identity: `${pid}:birth-1:501` };
}

function basic(password: string, username = 'opencode') {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** A fresh directory that the current test removes when it finishes. */
async function temporaryDirectory(prefix: string) {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** Writes the OpenCode service registration under a temporary XDG state directory. */
async function registerLocalService(registration: unknown) {
  const state = await temporaryDirectory('opencode-local-service-');
  vi.stubEnv('XDG_STATE_HOME', state);
  await mkdir(join(state, 'opencode'), { recursive: true });
  const file = join(state, 'opencode', 'service.json');
  await writeFile(
    file,
    typeof registration === 'string' ? registration : JSON.stringify(registration)
  );
  return file;
}

function validRegistration(overrides: Record<string, unknown> = {}) {
  return {
    url: 'http://127.0.0.1:43123',
    pid: SERVICE_PID,
    version: '2.5.1',
    password: 'registered-password',
    ...overrides,
  };
}

/** A CLI process that prints `stdout` and exits with `code`, or fails to start with `error`. */
function answerCli(answer: (command: string) => { stdout?: string; code?: number; error?: Error }) {
  mocks.spawn.mockImplementation((command: string) => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    queueMicrotask(() => {
      const result = answer(command);
      if (result.error) {
        child.emit('error', result.error);
        return;
      }
      if (result.stdout) child.stdout.emit('data', Buffer.from(result.stdout));
      child.emit('close', result.code ?? 0, null);
    });
    return child;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pathEntries = [];
  mocks.vscode.window.activeTextEditor = undefined;
  mocks.vscode.workspace.workspaceFolders = [{ uri: { fsPath: '/repo' } }];
  mocks.inspectLocalServerAccount.mockResolvedValue(sameUser());
  mocks.isLoopbackPortRefusing.mockResolvedValue(false);
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', undefined);
  vi.stubEnv('OPENCODE_SERVER_USERNAME', undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
});

describe('appendBoundedCliOutput', () => {
  it('retains normal output and bounds noisy diagnostics to the latest mebibyte', () => {
    expect(appendBoundedCliOutput('first', ' second')).toBe('first second');

    const bounded = appendBoundedCliOutput('old'.repeat(500_000), `LATEST-${'x'.repeat(100)}`);
    expect(bounded.length).toBe(1024 * 1024);
    expect(bounded.startsWith('[earlier output truncated]\n')).toBe(true);
    expect(bounded.endsWith(`LATEST-${'x'.repeat(100)}`)).toBe(true);

    const updated = appendBoundedCliOutput(bounded, ' FINAL');
    expect(updated.length).toBe(1024 * 1024);
    expect(updated.endsWith(' FINAL')).toBe(true);
  });
});

describe('OpenCode config paths', () => {
  it('uses XDG_CONFIG_HOME, then the home directory, with every supported filename', () => {
    expect(getOpenCodeConfigDirectory({ XDG_CONFIG_HOME: '/xdg' }, '/home/me', 'linux')).toBe(
      '/xdg/opencode'
    );
    expect(getOpenCodeConfigDirectory({ XDG_CONFIG_HOME: '  ' }, '/home/me', 'darwin')).toBe(
      '/home/me/.config/opencode'
    );
    expect(getOpenCodeConfigPaths({}, '/home/me', 'linux')).toEqual([
      '/home/me/.config/opencode/config.json',
      '/home/me/.config/opencode/opencode.json',
      '/home/me/.config/opencode/opencode.jsonc',
    ]);
  });

  it('uses the documented global config directory and all supported filenames on Windows', () => {
    expect(getOpenCodeConfigPaths({}, 'C:\\Users\\Andrew', 'win32')).toEqual([
      'C:\\Users\\Andrew\\.config\\opencode\\config.json',
      'C:\\Users\\Andrew\\.config\\opencode\\opencode.json',
      'C:\\Users\\Andrew\\.config\\opencode\\opencode.jsonc',
    ]);
    expect(
      getOpenCodeConfigDirectory({ XDG_CONFIG_HOME: 'D:\\cfg' }, 'C:\\Users\\A', 'win32')
    ).toBe('D:\\cfg\\opencode');
  });
});

describe('opencode.server.port setting', () => {
  it.each([null, undefined, 'auto'])('treats %s as the default port', (value) => {
    expect(readServerPortSetting(value)).toBe('auto');
    expect(new OpenCodeProcess(readServerPortSetting(value), 'remote').url).toBe(
      'http://127.0.0.1:4096'
    );
  });

  it.each([1, 4096, 65_535])('accepts the explicit port %s', (value) => {
    expect(readServerPortSetting(value)).toBe(value);
    expect(new OpenCodeProcess(value, 'remote').port).toBe(value);
  });

  it.each([0, 65_536, 1.5, -1, '4096', 'automatic', '', true, {}])(
    'rejects %s with guidance to set a valid port or clear the setting',
    (value) => {
      expect(() => readServerPortSetting(value)).toThrow(
        'Set opencode.server.port to an integer between 1 and 65535, or clear it to use port 4096.'
      );
    }
  );

  it.each([0, -1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the invalid runtime port %s',
    (port) => {
      expect(() => new OpenCodeProcess(port, 'remote')).toThrow('opencode.server.port');
    }
  );
});

describe('local OpenCode service registration', () => {
  it('attaches only to the verified same-user listener of the registered service', async () => {
    await registerLocalService(validRegistration());
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).resolves.toEqual({
      pid: SERVICE_PID,
      version: '2.5.1',
    });

    expect(mocks.inspectLocalServerAccount).toHaveBeenCalledExactlyOnceWith(43123);
    expect(manager.url).toBe('http://127.0.0.1:43123');
    expect(manager.localServicePassword).toBe('registered-password');
    expect(manager.serverAuthorization).toBe(basic('registered-password'));
    expect(manager.matchesLocalListener(sameUser())).toBe(true);
    expect(manager.matchesLocalListener({ ...sameUser(), identity: 'replacement' })).toBe(false);
    expect(manager.matchesLocalListener({ ...sameUser(), kind: 'different-user' })).toBe(false);
    expect(manager.matchesLocalListener({ kind: 'unknown' })).toBe(false);
    expect(manager.matchesLocalListener(undefined)).toBe(false);
  });

  it('explains a missing registration without inspecting any listener', async () => {
    const state = await temporaryDirectory('opencode-no-service-');
    vi.stubEnv('XDG_STATE_HOME', state);
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service. Run "opencode service start", then reconnect the extension.'
    );
    expect(mocks.inspectLocalServerAccount).not.toHaveBeenCalled();
  });

  it.each(['1.4.0', '3.0.0'])('rejects a registered OpenCode %s service', async (version) => {
    await registerLocalService(validRegistration({ version }));
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'The registered OpenCode service is unsupported. OpenCode V2 is required.'
    );
    expect(mocks.inspectLocalServerAccount).not.toHaveBeenCalled();
  });

  it.each([
    'http://localhost:43123',
    'http://192.168.1.20:43123',
    'http://[::1]:43123',
    'https://127.0.0.1:43123',
    'http://127.0.0.1',
    'http://127.0.0.1:43123/',
    'http://127.0.0.1:43123/api',
    'http://user:secret@127.0.0.1:43123',
    'not a url',
  ])('refuses the non-loopback or non-origin service URL %s', async (url) => {
    await registerLocalService(validRegistration({ url }));
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service'
    );
    expect(mocks.inspectLocalServerAccount).not.toHaveBeenCalled();
    expect(manager.localServicePassword).toBeUndefined();
  });

  it.each([
    ['a missing password', { password: undefined }],
    ['an empty password', { password: '' }],
    ['a non-string password', { password: 42 }],
    ['an oversized password', { password: 'x'.repeat(4097) }],
    ['a missing version', { version: undefined }],
  ])('refuses a registration with %s', async (_name, overrides) => {
    await registerLocalService(validRegistration(overrides));
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service'
    );
    expect(manager.localServicePassword).toBeUndefined();
  });

  it('reads a malformed registration as absent', async () => {
    await registerLocalService('{ not json');
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service'
    );
  });

  it.each<[string, LocalServerAccount]>([
    ['another PID', sameUser(SERVICE_PID + 1)],
    ['another OS user', { ...sameUser(), kind: 'different-user' }],
    ['an unverifiable account', { kind: 'unknown' }],
    ['a listener without birth identity', { kind: 'same-user', pid: SERVICE_PID, identity: 'x' }],
  ])('does not trust registered credentials for %s', async (_name, account) => {
    await registerLocalService(validRegistration());
    mocks.inspectLocalServerAccount.mockResolvedValue(account);
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service'
    );
    expect(manager.url).toBe('http://127.0.0.1:4096');
    expect(manager.localServicePassword).toBeUndefined();
    expect(manager.serverAuthorization).toBeUndefined();
    expect(manager.matchesLocalListener(account)).toBe(false);
  });

  it('forgets an earlier verification when a later registration cannot be verified', async () => {
    await registerLocalService(validRegistration());
    const manager = new OpenCodeProcess('auto', 'local');
    await manager.connectLocalService(new AbortController().signal);

    mocks.inspectLocalServerAccount.mockResolvedValue(sameUser(SERVICE_PID + 1));
    await expect(manager.connectLocalService(new AbortController().signal)).rejects.toThrow(
      'No verified local OpenCode V2 service'
    );

    expect(manager.matchesLocalListener(sameUser())).toBe(false);
    expect(manager.localServicePassword).toBeUndefined();
    expect(manager.serverAuthorization).toBeUndefined();
  });

  it('does not publish credentials after cancellation', async () => {
    await registerLocalService(validRegistration());
    const controller = new AbortController();
    mocks.inspectLocalServerAccount.mockImplementation(async () => {
      controller.abort(new Error('Server start was cancelled'));
      return sameUser();
    });
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.connectLocalService(controller.signal)).rejects.toThrow(
      'Server start was cancelled'
    );
    expect(manager.url).toBe('http://127.0.0.1:4096');
    expect(manager.localServicePassword).toBeUndefined();
    expect(manager.matchesLocalListener(sameUser())).toBe(false);
  });
});

describe('server authorization', () => {
  it('logs missing credentials and environment fallback once without exposing secrets', () => {
    const manager = new OpenCodeProcess(4096, 'remote');
    vi.stubEnv('OPENCODE_SERVER_USERNAME', 'private-user');

    expect(manager.serverAuthorization).toBeUndefined();
    expect(manager.serverAuthorization).toBeUndefined();
    expect(mocks.logger.info).toHaveBeenCalledExactlyOnceWith(
      'No credentials for OpenCode were provided; connecting without authentication.'
    );

    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'private-password');
    const authorization = basic('private-password', 'private-user');
    expect(manager.serverAuthorization).toBe(authorization);
    expect(manager.serverAuthorization).toBe(authorization);
    expect(mocks.logger.info).toHaveBeenCalledTimes(2);
    expect(mocks.logger.info).toHaveBeenLastCalledWith(
      'Using OpenCode credentials from environment variables: OPENCODE_SERVER_PASSWORD=*; OPENCODE_SERVER_USERNAME=*'
    );
    const output = JSON.stringify(mocks.logger.info.mock.calls);
    expect(output).not.toContain('private-password');
    expect(output).not.toContain('private-user');
    expect(output).not.toContain(authorization);
  });

  it('uses the default username with an environment password', () => {
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'env-password');
    const manager = new OpenCodeProcess(4096, 'remote');

    expect(manager.serverAuthorization).toBe(basic('env-password'));
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'Using OpenCode credentials from environment variables: OPENCODE_SERVER_PASSWORD=*; OPENCODE_SERVER_USERNAME=opencode (default)'
    );
  });

  it('treats an empty environment username as the default', () => {
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'env-password');
    vi.stubEnv('OPENCODE_SERVER_USERNAME', '');
    const manager = new OpenCodeProcess(4096, 'remote');

    expect(manager.serverAuthorization).toBe(basic('env-password'));
  });

  it('sends only the verified registration password in local mode', async () => {
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'env-password');
    await registerLocalService(validRegistration());
    const manager = new OpenCodeProcess('auto', 'local');
    expect(manager.serverAuthorization).toBeUndefined();

    await manager.connectLocalService(new AbortController().signal);

    expect(manager.serverAuthorization).toBe(basic('registered-password'));
  });
});

describe('replacement evidence', () => {
  it('identifies a local registration by PID and URL without granting rights', async () => {
    const file = await registerLocalService(validRegistration());
    const manager = new OpenCodeProcess('auto', 'local');

    await expect(manager.readReplacementEvidence()).resolves.toBe(
      `local:${SERVICE_PID}:http://127.0.0.1:43123`
    );
    expect(manager.localServicePassword).toBeUndefined();
    expect(mocks.inspectLocalServerAccount).not.toHaveBeenCalled();
    expect(mocks.isLoopbackPortRefusing).not.toHaveBeenCalled();

    await writeFile(file, JSON.stringify(validRegistration({ pid: String(SERVICE_PID) })));
    await expect(manager.readReplacementEvidence()).resolves.toBeNull();
    await rm(file);
    await expect(manager.readReplacementEvidence()).resolves.toBeNull();
  });

  it('identifies a remote endpoint only while its loopback port accepts connections', async () => {
    const manager = new OpenCodeProcess(5096, 'remote');

    await expect(manager.readReplacementEvidence()).resolves.toBe('remote:5096');
    mocks.isLoopbackPortRefusing.mockResolvedValue(true);
    await expect(manager.readReplacementEvidence()).resolves.toBeNull();
    expect(mocks.isLoopbackPortRefusing).toHaveBeenCalledWith(5096);
  });
});

describe('CLI resolution', () => {
  async function binaries(...names: string[]) {
    const directory = await temporaryDirectory('opencode-cli-');
    for (const name of names) {
      await mkdir(join(directory, name, '..'), { recursive: true });
      await writeFile(join(directory, name), '#!/bin/sh\n');
    }
    return directory;
  }

  it('uses a configured absolute path and reports a missing one', async () => {
    const directory = await binaries('opencode');
    const binary = join(directory, 'opencode');
    mocks.pathEntries = ['/usr/bin'];

    expect(new OpenCodeProcess(4096, 'remote', binary).getInstallInfo()).toMatchObject({
      resolvedCommand: binary,
      found: true,
      searchedPaths: [],
    });
    const missing = join(directory, 'missing-opencode');
    expect(new OpenCodeProcess(4096, 'remote', missing).getInstallInfo()).toMatchObject({
      resolvedCommand: missing,
      found: false,
      installMethod: 'custom',
      searchedPaths: [],
    });
  });

  it('resolves a configured relative path against the workspace folder', async () => {
    const directory = await binaries('tools/opencode');
    mocks.vscode.workspace.workspaceFolders = [{ uri: { fsPath: directory } }];

    expect(new OpenCodeProcess(4096, 'remote', './tools/opencode').resolveCommandInfo()).toEqual({
      command: join(directory, 'tools', 'opencode'),
      found: true,
    });
  });

  it('looks up a configured bare command through the server PATH', async () => {
    const directory = await binaries('opencode-custom');
    mocks.pathEntries = ['/missing-opencode-bin', directory];

    const manager = new OpenCodeProcess(4096, 'remote', 'opencode-custom');
    expect(manager.resolveCommandInfo()).toEqual({
      command: join(directory, 'opencode-custom'),
      found: true,
    });

    const absent = new OpenCodeProcess(4096, 'remote', 'opencode-missing-opencode-command');
    expect(absent.getInstallInfo()).toMatchObject({
      resolvedCommand: 'opencode-missing-opencode-command',
      found: false,
      searchedPaths: ['/missing-opencode-bin', directory],
    });
  });

  it('prefers opencode2 across search directories and follows command updates', async () => {
    const root = await binaries('alternate/opencode', 'v2/opencode2');
    const alternate = join(root, 'alternate', 'opencode');
    const v2 = join(root, 'v2', 'opencode2');
    mocks.pathEntries = [join(root, 'alternate'), join(root, 'v2')];
    const manager = new OpenCodeProcess(4096, 'local', '  ');

    expect(manager.resolveCommandInfo()).toEqual({ command: v2, found: true });
    manager.updateCommand('opencode');
    expect(manager.resolveCommandInfo()).toEqual({ command: alternate, found: true });
    manager.updateCommand('');
    expect(manager.resolveCommandInfo()).toEqual({ command: v2, found: true });

    await rm(v2);
    // The memoized lookup survives until a reconnect clears it.
    expect(manager.resolveCommandInfo()).toEqual({ command: v2, found: true });
    manager.clearResolvedCommandCache();
    expect(manager.resolveCommandInfo()).toEqual({ command: alternate, found: true });

    await rm(alternate);
    manager.clearResolvedCommandCache();
    expect(manager.resolveCommandInfo()).toEqual({ command: 'opencode', found: false });
  });

  it('coalesces and caches installed CLI version reads', async () => {
    const directory = await binaries('opencode2');
    mocks.pathEntries = [directory];
    answerCli(() => ({ stdout: 'opencode 2.18.26\n' }));
    const manager = new OpenCodeProcess(4096, 'local');

    await expect(
      Promise.all([manager.readInstalledCliVersion(), manager.readInstalledCliVersion()])
    ).resolves.toEqual(['2.18.26', '2.18.26']);
    await expect(manager.readInstalledCliVersion()).resolves.toBe('2.18.26');
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledWith(
      join(directory, 'opencode2'),
      ['--version'],
      expect.objectContaining({ cwd: '/repo', windowsHide: true })
    );

    manager.clearResolvedCommandCache();
    await expect(manager.readInstalledCliVersion()).resolves.toBe('2.18.26');
    expect(mocks.spawn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: 'an unsupported wrapper', wrapper: { stdout: '3.0.0' } },
    { name: 'a broken wrapper', wrapper: { stdout: 'wrapper failed', code: 1 } },
  ])('does not let $name named opencode2 hide a later v2 CLI', async ({ wrapper }) => {
    const root = await binaries('early/opencode2', 'later/opencode');
    const early = join(root, 'early', 'opencode2');
    const later = join(root, 'later', 'opencode');
    mocks.pathEntries = [join(root, 'early'), join(root, 'later')];
    answerCli((command) => (command === early ? wrapper : { stdout: '2.0.17' }));
    const manager = new OpenCodeProcess(4096, 'local');

    expect(manager.resolveCommand()).toBe(early);
    await expect(manager.readInstalledCliVersion()).resolves.toBe('2.0.17');
    expect(manager.resolveCommand()).toBe(later);
  });

  it.each([
    { name: 'spawn ENOENT', result: { error: Object.assign(new Error('spawn opencode ENOENT')) } },
    { name: 'a shell report', result: { stdout: 'zsh: command not found: opencode', code: 127 } },
  ])('reads a missing CLI as no version after $name', async ({ result }) => {
    answerCli(() => result);
    const manager = new OpenCodeProcess(4096, 'remote', 'opencode');

    await expect(manager.readInstalledCliVersion()).resolves.toBeNull();
  });

  it('reports other CLI failures instead of hiding them', async () => {
    answerCli(() => ({ stdout: 'permission denied', code: 1 }));
    const manager = new OpenCodeProcess(4096, 'remote', '/opt/opencode/opencode');

    await expect(manager.readInstalledCliVersion()).rejects.toThrow('permission denied');
  });

  it('terminates a CLI version probe that does not finish', async () => {
    vi.useFakeTimers();
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    mocks.spawn.mockReturnValue(child);
    const manager = new OpenCodeProcess(4096, 'remote', 'opencode');

    const version = manager.readInstalledCliVersion();
    const rejected = expect(version).rejects.toThrow('OpenCode CLI command timed out');
    await vi.advanceTimersByTimeAsync(10_000);

    await rejected;
    expect(mocks.terminateCliProcessTree).toHaveBeenCalledExactlyOnceWith(child);
  });
});

describe('workspace directory', () => {
  it('prefers the folder of the active editor, then the first folder, then scratch', () => {
    const manager = new OpenCodeProcess(4096, 'remote');
    mocks.vscode.workspace.workspaceFolders = [
      { uri: { fsPath: '/repo' } },
      { uri: { fsPath: '/other' } },
    ];
    mocks.vscode.window.activeTextEditor = { document: { uri: { fsPath: '/other/a.ts' } } };
    mocks.vscode.workspace.getWorkspaceFolder.mockReturnValueOnce({ uri: { fsPath: '/other' } });
    expect(manager.getWorkspaceCwd()).toBe('/other');

    mocks.vscode.window.activeTextEditor = undefined;
    expect(manager.getWorkspaceCwd()).toBe('/repo');

    mocks.vscode.workspace.workspaceFolders = undefined;
    expect(manager.getWorkspaceCwd()).toBe(getOpenCodeStateDirectory('scratch'));
  });
});
