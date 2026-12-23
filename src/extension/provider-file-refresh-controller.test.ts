/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These tests verify watcher integration with partial VS Code events and controlled private controller state. */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OpenCodeModelRouting } from '../shared/opencode-types';
import type { ServerStatus } from '../shared/protocol';

type WatcherMock = {
  onDidCreate: ReturnType<typeof vi.fn>;
  onDidChange: ReturnType<typeof vi.fn>;
  onDidDelete: ReturnType<typeof vi.fn>;
  dispose: ReturnType<typeof vi.fn>;
};

const { loggerMock, vscodeMock, configPathsMock } = vi.hoisted(() => ({
  loggerMock: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
  vscodeMock: {
    workspace: {
      createFileSystemWatcher: vi.fn(),
    },
    RelativePattern: class RelativePattern {
      constructor(
        public readonly base: unknown,
        public readonly pattern: string
      ) {}
    },
    Uri: {
      file: vi.fn((fsPath: string) => ({ fsPath })),
    },
  },
  configPathsMock: vi.fn((): string[] => []),
}));

vi.mock('vscode', () => vscodeMock);
vi.mock('./logger', () => ({ logger: loggerMock }));
vi.mock('./open-code-process', () => ({ getOpenCodeConfigPaths: configPathsMock }));

import { ProviderFileRefreshController } from './provider-file-refresh-controller';

const CONFIG_PATHS = [
  '/home/tester/.config/opencode/config.json',
  '/home/tester/.config/opencode/opencode.json',
  '/home/tester/.config/opencode/opencode.jsonc',
] as const;
const PENDING_STATE_KEY = 'opencode.providerRefresh.pending';
const DEBOUNCE_MS = 250;
const RETRY_MS = 1_000;

type TestFileStats = {
  size: number;
  mtimeMs: number;
  ino: number;
  isFile(): boolean;
};

function enoent(): Error {
  return Object.assign(new Error('missing file'), { code: 'ENOENT' });
}

function createFileSystemMock(initialFiles: Record<string, string> = {}) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const stat = vi.fn((path: string): Promise<TestFileStats> => {
    const content = files.get(path);
    if (content === undefined) return Promise.reject(enoent());
    return Promise.resolve({ size: content.length, mtimeMs: 1, ino: 1, isFile: () => true });
  });
  const readFile = vi.fn((path: string): Promise<Uint8Array> => {
    const content = files.get(path);
    if (content === undefined) return Promise.reject(enoent());
    return Promise.resolve(new Uint8Array(Buffer.from(content)));
  });
  return { files, stat, readFile };
}

function createHarness(
  options: {
    files?: Record<string, string>;
    persisted?: unknown;
    workspaceDirectories?: string[];
  } = {}
) {
  const fileSystem = createFileSystemMock(options.files);
  let idle = true;
  const server = {
    // A verified local service, so provider files on this machine belong to the server.
    isAttachOnly: false,
    status: { state: 'running', url: 'http://127.0.0.1:4096' } as ServerStatus,
    on: vi.fn(),
    off: vi.fn(),
    countBlockingSessions: vi.fn(async (): Promise<number> => (idle ? 0 : 1)),
    request: vi.fn(async (_method: string, path: string) => {
      if (path === '/session/status') return idle ? {} : { active: { type: 'busy' } };
      if (path === '/question' || path === '/permission') return [];
      return undefined;
    }),
  };
  const values = new Map<string, unknown>();
  if (options.persisted !== undefined) values.set(PENDING_STATE_KEY, options.persisted);
  const persistence = {
    get: vi.fn((key: string) => values.get(key)),
    set: vi.fn((key: string, value: unknown) => {
      values.set(key, value);
      return Promise.resolve();
    }),
    remove: vi.fn((key: string) => {
      values.delete(key);
      return Promise.resolve();
    }),
  };
  const clearProviderLimitCache = vi.fn();
  const postRefresh = vi.fn((_options?: { revalidateAuth: true }) => {});
  const postPendingStatus = vi.fn((_pending: boolean) => {});
  const controller = new ProviderFileRefreshController(
    {
      server: server as never,
      persistence: persistence as never,
      clearProviderLimitCache,
      postRefresh,
      postPendingStatus,
      getWorkspaceDirectories: () => options.workspaceDirectories ?? [],
    },
    fileSystem
  );
  return {
    controller,
    fileSystem,
    server,
    persistence,
    values,
    clearProviderLimitCache,
    postRefresh,
    postPendingStatus,
    setIdle: (value: boolean) => {
      idle = value;
    },
  };
}

type Harness = ReturnType<typeof createHarness>;

function fireWatcherEvent(
  index: number,
  kind: 'onDidCreate' | 'onDidChange' | 'onDidDelete' = 'onDidChange'
) {
  const watcher = vscodeMock.workspace.createFileSystemWatcher.mock.results[index]?.value as
    | WatcherMock
    | undefined;
  watcher?.[kind].mock.calls[0]?.[0]();
}

function emitStatusEvent(server: { on: ReturnType<typeof vi.fn> }, status: ServerStatus) {
  for (const call of server.on.mock.calls) {
    if (call[0] === 'status') (call[1] as (value: ServerStatus) => void)(status);
  }
}

function routing(modelID: string): OpenCodeModelRouting {
  return {
    smallModel: { providerID: 'openai', modelID },
    agentModels: {},
    commitMessageModel: null,
    autoApproveModel: null,
  };
}

async function activateWatching(h: Harness) {
  await h.controller.initializeSignature();
  h.controller.setActive(true);
  await vi.advanceTimersByTimeAsync(0);
}

function resetCalls(h: Harness) {
  h.server.countBlockingSessions.mockClear();
  h.server.request.mockClear();
  h.persistence.set.mockClear();
  h.persistence.remove.mockClear();
  h.clearProviderLimitCache.mockClear();
  h.postRefresh.mockClear();
  h.postPendingStatus.mockClear();
}

function watcherMocks(): WatcherMock[] {
  return vscodeMock.workspace.createFileSystemWatcher.mock.results.map(
    (result) => result.value as WatcherMock
  );
}

function globalDisposeCallCount(h: Harness) {
  return h.server.request.mock.calls.filter(([, path]) => path === '/global/dispose').length;
}

describe('ProviderFileRefreshController', () => {
  it('does not watch host credentials or invalidate an attach-only server', async () => {
    const h = createHarness({ persisted: { version: 1, revalidateAuth: true } });
    h.server.isAttachOnly = true;
    await activateWatching(h);
    emitStatusEvent(h.server, h.server.status);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vscodeMock.workspace.createFileSystemWatcher).not.toHaveBeenCalled();
    expect(h.fileSystem.stat).not.toHaveBeenCalled();
    expect(h.fileSystem.readFile).not.toHaveBeenCalled();
    expect(h.server.request).not.toHaveBeenCalled();
    h.controller.dispose();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vscodeMock.workspace.createFileSystemWatcher.mockImplementation(() => ({
      onDidCreate: vi.fn(() => ({ dispose: vi.fn() })),
      onDidChange: vi.fn(() => ({ dispose: vi.fn() })),
      onDidDelete: vi.fn(() => ({ dispose: vi.fn() })),
      dispose: vi.fn(),
    }));
    configPathsMock.mockReturnValue([...CONFIG_PATHS]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('construction and persisted state', () => {
    it('subscribes to server status without touching provider files', () => {
      const h = createHarness();

      expect(h.server.on).toHaveBeenCalledWith('status', expect.any(Function));
      expect(h.persistence.get).toHaveBeenCalledWith(PENDING_STATE_KEY);
      expect(h.fileSystem.stat).not.toHaveBeenCalled();
    });

    it('does not restore pending file-based sign-in restarts', async () => {
      const h = createHarness({
        persisted: { version: 3, scope: 'global', revalidateAuth: true, source: 'auth' },
      });
      h.controller.postStatus();
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);
      expect(h.server.request).not.toHaveBeenCalledWith('POST', '/global/dispose');
    });

    it('restores the workspace directory for a pending scoped refresh', async () => {
      const h = createHarness({
        persisted: {
          version: 4,
          scope: 'workspace',
          revalidateAuth: false,
          source: 'config',
          workspaceDirectories: ['/repo-b'],
        },
      });

      emitStatusEvent(h.server, { state: 'running', url: 'http://127.0.0.1:4096' });
      await vi.advanceTimersByTimeAsync(0);

      expect(h.server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
        directory: '/repo-b',
      });
    });

    it('ignores malformed persisted pending state', async () => {
      const h = createHarness({
        persisted: { version: 2, scope: 'galactic', revalidateAuth: true },
      });

      h.controller.postStatus();
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);

      emitStatusEvent(h.server, { state: 'running', url: 'http://127.0.0.1:4096' });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.persistence.set).not.toHaveBeenCalled();
    });
  });

  describe('activation and watching', () => {
    it('creates one watcher per config candidate, idempotently', () => {
      const h = createHarness();
      h.controller.setActive(true);

      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);
      expect(vscodeMock.workspace.createFileSystemWatcher.mock.calls).toEqual([
        [
          expect.objectContaining({
            base: { fsPath: '/home/tester/.config/opencode' },
            pattern: 'config.json',
          }),
        ],
        [
          expect.objectContaining({
            base: { fsPath: '/home/tester/.config/opencode' },
            pattern: 'opencode.json',
          }),
        ],
        [
          expect.objectContaining({
            base: { fsPath: '/home/tester/.config/opencode' },
            pattern: 'opencode.jsonc',
          }),
        ],
      ]);

      h.controller.setActive(true);
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);
    });

    it('activates without invalidation when the signature is unchanged', async () => {
      const h = createHarness();

      await activateWatching(h);

      expect(h.postRefresh).toHaveBeenCalledTimes(1);
      expect(h.server.request).not.toHaveBeenCalled();
      expect(h.server.countBlockingSessions).not.toHaveBeenCalled();
      expect(h.persistence.set).not.toHaveBeenCalled();
    });

    it('refreshes the UI without reloading the shared service when files changed while watching was inactive', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[2]]: 'v1' } });
      await h.controller.initializeSignature();
      h.fileSystem.files.set(CONFIG_PATHS[2], 'v2');

      h.controller.setActive(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.clearProviderLimitCache).toHaveBeenCalledOnce();
      expect(h.postRefresh).toHaveBeenCalledOnce();
      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.persistence.set).not.toHaveBeenCalled();
    });

    it('logs a warning when activation cannot read provider files', async () => {
      const h = createHarness();
      configPathsMock
        .mockImplementationOnce(() => [...CONFIG_PATHS])
        .mockImplementation(() => {
          throw new Error('config paths unavailable');
        });

      h.controller.setActive(true);
      await vi.advanceTimersByTimeAsync(0);

      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Failed to activate provider file observation: config paths unavailable'
      );
    });

    it('refreshes the UI after a watched edit without reloading the shared service', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      loggerMock.info.mockClear();
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      fireWatcherEvent(0);
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.server.request).not.toHaveBeenCalled();
      expect(h.persistence.set).not.toHaveBeenCalled();
      expect(h.clearProviderLimitCache).toHaveBeenCalledOnce();
      expect(h.postRefresh).toHaveBeenCalledOnce();
      expect(h.postPendingStatus).not.toHaveBeenCalled();
      expect(loggerMock.info).toHaveBeenCalledWith(
        'OpenCode provider files changed (config.json); refreshing provider state'
      );
    });

    it('observes provider files only while the server is a verified local connection', async () => {
      const h = createHarness();
      h.server.isAttachOnly = true;
      h.server.status = { state: 'starting' };
      h.controller.setActive(true);
      expect(vscodeMock.workspace.createFileSystemWatcher).not.toHaveBeenCalled();

      h.server.isAttachOnly = false;
      h.server.status = { state: 'running', url: 'http://127.0.0.1:4096' };
      emitStatusEvent(h.server, h.server.status);
      await vi.advanceTimersByTimeAsync(0);
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);
      expect(h.postRefresh).toHaveBeenCalledOnce();

      const watchers = watcherMocks();
      h.server.isAttachOnly = true;
      h.server.status = { state: 'error', message: 'Local OpenCode service changed.' };
      emitStatusEvent(h.server, h.server.status);
      for (const watcher of watchers) expect(watcher.dispose).toHaveBeenCalledOnce();

      // A repeated status without a change in access keeps the current observation.
      emitStatusEvent(h.server, h.server.status);
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);

      h.server.isAttachOnly = false;
      h.server.status = { state: 'running', url: 'http://127.0.0.1:4096' };
      emitStatusEvent(h.server, h.server.status);
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(6);

      h.controller.setActive(false);
      emitStatusEvent(h.server, h.server.status);
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(6);
      h.controller.dispose();
    });

    it('keeps a pending reload notice while the connection is lost', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      await h.controller.refreshState();
      expect(h.postPendingStatus).toHaveBeenCalledWith(true);

      // Without a connection the server reports attach-only until it verifies local access.
      h.server.isAttachOnly = true;
      h.server.status = { state: 'error', message: 'lost' };
      emitStatusEvent(h.server, h.server.status);
      h.setIdle(true);
      await h.controller.retryPendingRefresh();
      await vi.advanceTimersByTimeAsync(10 * RETRY_MS);

      expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);
      expect(globalDisposeCallCount(h)).toBe(0);

      h.server.isAttachOnly = false;
      h.server.status = { state: 'running', url: 'http://127.0.0.1:4096' };
      emitStatusEvent(h.server, h.server.status);
      await vi.advanceTimersByTimeAsync(10 * RETRY_MS);
      expect(globalDisposeCallCount(h)).toBe(1);
      h.controller.dispose();
    });

    it('deactivating disposes watchers and stops deferred reload retries', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      await h.controller.refreshState();

      expect(h.postPendingStatus).toHaveBeenCalledWith(true);

      const watchers = watcherMocks();
      h.controller.setActive(false);
      for (const watcher of watchers) expect(watcher.dispose).toHaveBeenCalledOnce();
      expect(vscodeMock.workspace.createFileSystemWatcher).toHaveBeenCalledTimes(3);

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(10 * RETRY_MS);
      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
    });
  });

  describe('watcher event handling', () => {
    it('debounces watcher events before refreshing', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      fireWatcherEvent(0);

      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS - 1);
      expect(h.postRefresh).not.toHaveBeenCalled();
      expect(h.clearProviderLimitCache).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      expect(h.clearProviderLimitCache).toHaveBeenCalledOnce();
      expect(h.postRefresh).toHaveBeenCalledOnce();
      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.persistence.set).not.toHaveBeenCalled();
    });

    it('coalesces rapid changes into a single refresh', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'c1' } });
      await activateWatching(h);
      resetCalls(h);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'c2');
      fireWatcherEvent(0);
      fireWatcherEvent(1);
      fireWatcherEvent(2);

      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      expect(h.postRefresh).toHaveBeenCalledOnce();
      expect(h.clearProviderLimitCache).toHaveBeenCalledOnce();
      expect(globalDisposeCallCount(h)).toBe(0);
    });

    it('ignores events when the signature is unchanged', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      fireWatcherEvent(0);

      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + 50);

      expect(h.postRefresh).not.toHaveBeenCalled();
      expect(h.persistence.set).not.toHaveBeenCalled();
      expect(h.clearProviderLimitCache).not.toHaveBeenCalled();
    });

    it('handles create and delete events like changes', async () => {
      const h = createHarness({
        files: { [CONFIG_PATHS[1]]: 'v1' },
      });
      await activateWatching(h);
      resetCalls(h);

      h.fileSystem.files.set(CONFIG_PATHS[1], 'v2');
      fireWatcherEvent(1, 'onDidCreate');
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(h.postRefresh).toHaveBeenCalledTimes(1);

      h.fileSystem.files.delete(CONFIG_PATHS[1]);
      fireWatcherEvent(1, 'onDidDelete');
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(h.postRefresh).toHaveBeenCalledTimes(2);
      expect(globalDisposeCallCount(h)).toBe(0);
    });

    it('lets a watched edit continue a reload that the extension already requested', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      await h.controller.refreshState();
      expect(globalDisposeCallCount(h)).toBe(0);

      h.setIdle(true);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v3');
      fireWatcherEvent(0);
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);

      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
    });

    it('does not reload the shared service when a watcher event wins the initial signature race', async () => {
      const h = createHarness();

      await h.controller.refreshState(undefined, true);

      expect(h.persistence.set).not.toHaveBeenCalled();
      expect(h.server.request).not.toHaveBeenCalled();
      expect(h.postRefresh).toHaveBeenCalledOnce();
    });

    it('preserves a concurrent config change while global dispose is in flight', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'c1' } });
      await activateWatching(h);
      resetCalls(h);
      let resolveFirstDispose!: () => void;
      h.server.request.mockImplementation(async (_method: string, path: string) => {
        if (path === '/session/status') return {};
        if (path === '/question' || path === '/permission') return [];
        if (path === '/global/dispose' && globalDisposeCallCount(h) === 1) {
          return new Promise<undefined>((resolve) => {
            resolveFirstDispose = () => resolve(undefined);
          });
        }
        return undefined;
      });

      h.fileSystem.files.set(CONFIG_PATHS[0], 'c2');
      const first = h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);
      expect(globalDisposeCallCount(h)).toBe(1);

      h.fileSystem.files.set(CONFIG_PATHS[0], 'c3');
      await h.controller.refreshState();
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.persistence.set).toHaveBeenCalledTimes(2);
      expect(h.persistence.remove).not.toHaveBeenCalled();

      resolveFirstDispose();
      await first;
      await vi.advanceTimersByTimeAsync(0);

      expect(globalDisposeCallCount(h)).toBe(2);
      expect(h.persistence.remove).toHaveBeenCalledOnce();
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
    });

    it('orders pending-state writes before a newer refresh clears them', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'c1' } });
      await activateWatching(h);
      resetCalls(h);
      let releaseFirstWrite!: () => void;
      h.persistence.set.mockImplementationOnce(async (key: string, value: unknown) => {
        await new Promise<void>((resolve) => {
          releaseFirstWrite = resolve;
        });
        h.values.set(key, value);
      });

      h.fileSystem.files.set(CONFIG_PATHS[0], 'c2');
      const first = h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.persistence.set).toHaveBeenCalledOnce();

      h.fileSystem.files.set(CONFIG_PATHS[0], 'c3');
      const second = h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.persistence.set).toHaveBeenCalledOnce();
      expect(h.persistence.remove).not.toHaveBeenCalled();

      releaseFirstWrite();
      await Promise.all([first, second]);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.persistence.set).toHaveBeenCalledTimes(2);
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.persistence.remove).toHaveBeenCalledOnce();
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
    });
  });

  describe('invalidation scheduling', () => {
    it('recovers a restored pending refresh after the quick idle-check retries are exhausted', async () => {
      const h = createHarness({
        persisted: { version: 3, scope: 'global', revalidateAuth: false, source: 'config' },
      });
      h.server.countBlockingSessions.mockRejectedValue(new Error('status temporarily unavailable'));
      h.controller.postStatus();
      await activateWatching(h);
      await vi.advanceTimersByTimeAsync(5 * RETRY_MS);

      expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(6);
      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
      expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Provider refresh global idle check failed: status temporarily unavailable'
      );

      h.server.countBlockingSessions.mockResolvedValue(0);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(6);
      await vi.advanceTimersByTimeAsync(1);

      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
      expect(h.postPendingStatus).toHaveBeenLastCalledWith(false);
      h.controller.dispose();
    });

    it.each(['deactivate', 'dispose'] as const)(
      'cancels slow recovery checks on %s',
      async (action) => {
        const h = createHarness();
        await activateWatching(h);
        h.server.countBlockingSessions.mockRejectedValue(new Error('unavailable'));
        await h.controller.refreshState();
        await vi.advanceTimersByTimeAsync(5 * RETRY_MS);
        resetCalls(h);

        if (action === 'deactivate') h.controller.setActive(false);
        else h.controller.dispose();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(h.server.countBlockingSessions).not.toHaveBeenCalled();
        expect(h.server.request).not.toHaveBeenCalled();
        expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
        h.controller.dispose();
      }
    );

    it('preserves pending state when a manual retry finds active work', async () => {
      const h = createHarness();
      await activateWatching(h);
      h.setIdle(false);
      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(7_000);
      resetCalls(h);

      await h.controller.retryPendingRefresh();

      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
      expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
      h.controller.dispose();
    });

    it('coalesces status events while idle probes and disposal are in flight', async () => {
      const h = createHarness({ persisted: { version: 1, revalidateAuth: false } });
      let resolveProbe!: () => void;
      let resolveDispose!: () => void;
      h.server.request.mockImplementation(async (_method: string, path: string) => {
        if (path === '/permission') {
          await new Promise<void>((resolve) => {
            resolveProbe = resolve;
          });
          return [];
        }
        if (path === '/question') return [];
        if (path === '/session/status') return {};
        if (path === '/global/dispose') {
          await new Promise<void>((resolve) => {
            resolveDispose = resolve;
          });
        }
        return undefined;
      });

      emitStatusEvent(h.server, h.server.status);
      emitStatusEvent(h.server, h.server.status);
      expect(h.server.request.mock.calls.filter(([, path]) => path === '/permission')).toHaveLength(
        1
      );
      resolveProbe();
      await vi.advanceTimersByTimeAsync(0);
      emitStatusEvent(h.server, h.server.status);
      expect(globalDisposeCallCount(h)).toBe(1);
      resolveDispose();
      await vi.advanceTimersByTimeAsync(0);
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
    });

    it('retries a newer refresh generation after an older idle probe completes', async () => {
      const h = createHarness({ persisted: { version: 1, revalidateAuth: false } });
      let resolveProbe!: () => void;
      h.server.countBlockingSessions.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => {
          resolveProbe = resolve;
        });
        return 0;
      });
      emitStatusEvent(h.server, h.server.status);
      await h.controller.refreshState();
      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      expect(globalDisposeCallCount(h)).toBe(0);

      resolveProbe();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(2);
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
    });

    it('caps busy backoff and eventually refreshes without another event', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      await h.controller.refreshState();

      let checks = 1;
      for (const delay of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
        await vi.advanceTimersByTimeAsync(delay - 1);
        expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(checks);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(++checks);
        expect(globalDisposeCallCount(h)).toBe(0);
        expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
        expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);
      }

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
      expect(h.postPendingStatus).toHaveBeenLastCalledWith(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(checks + 1);
    });

    it.each(['config', 'workspace'] as const)(
      'resets busy backoff for a new %s request',
      async (source) => {
        const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
        await activateWatching(h);
        h.setIdle(false);
        await h.controller.refreshState();
        await vi.advanceTimersByTimeAsync(7_000);
        resetCalls(h);

        if (source === 'config') {
          // the extension's own configuration change is a new request; a watcher event is not.
          h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
          await h.controller.refreshState();
        } else {
          await h.controller.refreshWorkspaceState(routing('old'), routing('new'), '/repo');
        }

        expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(RETRY_MS - 1);
        expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1);
        expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(2);
        expect(globalDisposeCallCount(h)).toBe(0);
      }
    );

    it('does not show a restored pending reload on a running remote connection', () => {
      const h = createHarness({
        persisted: { version: 3, scope: 'global', revalidateAuth: false, source: 'config' },
      });
      h.controller.postStatus();
      expect(h.postPendingStatus).toHaveBeenLastCalledWith(true);

      h.server.isAttachOnly = true;
      h.controller.postStatus();

      expect(h.postPendingStatus).toHaveBeenLastCalledWith(false);
      h.controller.dispose();
    });

    it('keeps a pending workspace reload scoped when a watcher sees an external edit', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      h.setIdle(false);
      await h.controller.refreshWorkspaceState(routing('old'), routing('new'), '/repo');
      resetCalls(h);

      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      fireWatcherEvent(0);
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(60_000);

      expect(globalDisposeCallCount(h)).toBe(0);
      expect(h.server.request.mock.calls.some(([, path]) => path === '/instance/dispose')).toBe(
        true
      );
      h.controller.dispose();
    });

    it('reloads after its own write even when the watcher reports it first', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);

      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      const refresh = h.controller.refreshState();
      // The watcher event of the same write arrives while the signature is read.
      fireWatcherEvent(0);
      await refresh;
      await vi.advanceTimersByTimeAsync(60_000);

      expect(globalDisposeCallCount(h)).toBe(1);
      h.controller.dispose();
    });

    it('does not reset busy backoff for an unchanged watcher event', async () => {
      const h = createHarness();
      await activateWatching(h);
      h.setIdle(false);
      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(7_000);
      resetCalls(h);

      fireWatcherEvent(0);
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS);
      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      expect(h.persistence.set).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(16_000 - 1);
      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(2);
    });

    it.each(['deactivate', 'dispose'] as const)(
      'cancels a backed-off retry on %s',
      async (action) => {
        const h = createHarness();
        await activateWatching(h);
        h.setIdle(false);
        await h.controller.refreshState();
        await vi.advanceTimersByTimeAsync(31_000);
        resetCalls(h);

        if (action === 'deactivate') h.controller.setActive(false);
        else h.controller.dispose();
        h.setIdle(true);
        await vi.advanceTimersByTimeAsync(60_000);

        expect(h.server.countBlockingSessions).not.toHaveBeenCalled();
        expect(h.server.request).not.toHaveBeenCalled();
        expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
      }
    );

    it.each(['/permission', '/question'])(
      'keeps config refresh pending while %s blocks an otherwise idle server',
      async (blockingPath) => {
        const h = createHarness();
        await activateWatching(h);
        resetCalls(h);
        let pending = true;
        h.server.request.mockImplementation(async (_method: string, path: string) => {
          if (path === '/session/status') return {};
          if (path === '/permission' || path === '/question') {
            return path === blockingPath && pending ? [{ id: 'pending' }] : [];
          }
          return undefined;
        });
        await h.controller.refreshState();
        await vi.advanceTimersByTimeAsync(61_000);
        expect(h.server.countBlockingSessions).toHaveBeenCalledTimes(7);
        expect(globalDisposeCallCount(h)).toBe(0);
        expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
        expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);

        pending = false;
        await vi.advanceTimersByTimeAsync(30_000);
        expect(globalDisposeCallCount(h)).toBe(1);
        expect(h.values.has(PENDING_STATE_KEY)).toBe(false);
      }
    );

    it('does not globally invalidate while a nested OpenCode instance is busy', async () => {
      const h = createHarness({
        files: { [CONFIG_PATHS[0]]: 'v1' },
        workspaceDirectories: ['/repo'],
      });
      await h.controller.initializeSignature();
      // A session in a nested location, which the workspace idle probe does not see.
      h.server.countBlockingSessions.mockResolvedValue(1);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');

      await h.controller.refreshState();

      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      expect(h.server.request).not.toHaveBeenCalledWith('POST', '/global/dispose');
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
    });

    it('refreshes the UI immediately and defers an explicit reload until the server is idle', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      await h.controller.refreshState();

      expect(h.postRefresh).toHaveBeenCalled();
      expect(h.postPendingStatus).toHaveBeenCalledWith(true);
      expect(globalDisposeCallCount(h)).toBe(0);

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).toHaveBeenCalledWith('POST', '/global/dispose');
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);
      expect(h.persistence.remove).toHaveBeenCalledWith(PENDING_STATE_KEY);
    });

    it('waits while the server is starting and invalidates once it is running', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.server.status = { state: 'starting' };
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');

      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(2 * RETRY_MS);

      expect(h.server.countBlockingSessions).not.toHaveBeenCalled();
      expect(h.server.request).not.toHaveBeenCalled();

      h.server.status = { state: 'running', url: 'http://127.0.0.1:4096' };
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).toHaveBeenCalledWith('POST', '/global/dispose');
    });

    it('does not schedule retries while the server is stopped', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await h.controller.initializeSignature();
      h.server.status = { state: 'stopped' };
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');

      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(5 * RETRY_MS);

      expect(h.server.countBlockingSessions).not.toHaveBeenCalled();
      expect(h.server.request).not.toHaveBeenCalled();
      expect(h.postRefresh).toHaveBeenCalled();
    });

    it('keeps a reload pending without a restart fallback when global dispose fails', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      h.server.request.mockImplementation(async (_method: string, path: string) => {
        if (path === '/session/status') return {};
        if (path === '/question' || path === '/permission') return [];
        if (path === '/global/dispose') throw new Error('dispose unavailable');
        return undefined;
      });

      await h.controller.refreshState();
      expect(globalDisposeCallCount(h)).toBe(1);
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Provider refresh invalidation failed: dispose unavailable'
      );
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
      await vi.advanceTimersByTimeAsync(10 * RETRY_MS);

      expect(globalDisposeCallCount(h)).toBe(6);
      expect(h.values.has(PENDING_STATE_KEY)).toBe(true);
      expect(h.postPendingStatus).not.toHaveBeenCalledWith(false);
      expect(loggerMock.info).toHaveBeenCalledWith(
        'Provider refresh remains pending; continuing recovery checks every 30 seconds'
      );
      await vi.advanceTimersByTimeAsync(25_000);
      expect(globalDisposeCallCount(h)).toBe(7);
      h.controller.dispose();
    });

    it('reloads through global dispose after an explicit refresh', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await h.controller.initializeSignature();
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');

      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);

      expect(h.server.countBlockingSessions).toHaveBeenCalledOnce();
      expect(h.server.request.mock.calls.slice(0, 4).map(([, path]) => path)).toEqual([
        '/session/status',
        '/question',
        '/permission',
        '/global/dispose',
      ]);
      expect(h.server.request).toHaveBeenCalledWith('POST', '/global/dispose');
      expect(h.persistence.remove).toHaveBeenCalledWith(PENDING_STATE_KEY);
      expect(h.postRefresh).toHaveBeenCalled();
    });

    it('continues the refresh flow when persisting the pending state fails', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await h.controller.initializeSignature();
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      h.persistence.set.mockRejectedValueOnce(new Error('disk full'));

      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);

      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Failed to persist provider refresh state: disk full'
      );
      expect(h.server.request).toHaveBeenCalledWith('POST', '/global/dispose');
      expect(h.postRefresh).toHaveBeenCalled();
    });

    it('continues the refresh flow when clearing the persisted state fails', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await h.controller.initializeSignature();
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      h.persistence.remove.mockRejectedValueOnce(new Error('locked'));

      await h.controller.refreshState();
      await vi.advanceTimersByTimeAsync(0);

      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Failed to clear provider refresh state: locked'
      );
      expect(h.server.request).toHaveBeenCalledWith('POST', '/global/dispose');
      expect(h.postRefresh).toHaveBeenCalled();
    });
  });

  describe('workspace refresh', () => {
    it('disposes the workspace instance whose config changed', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);

      await h.controller.refreshWorkspaceState(
        routing('gpt-5-mini'),
        routing('gpt-5-nano'),
        '/repo-b'
      );

      expect(h.server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
        directory: '/repo-b',
      });
    });

    it('queues a workspace reload until the server is idle', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);

      await h.controller.refreshWorkspaceState(routing('gpt-5-mini'), routing('gpt-5-nano'));

      expect(h.persistence.set).toHaveBeenCalledWith(PENDING_STATE_KEY, {
        version: 3,
        scope: 'workspace',
        revalidateAuth: false,
        source: 'config',
      });
      expect(h.postRefresh).toHaveBeenCalled();
      expect(h.postPendingStatus).toHaveBeenCalledWith(true);
      expect(h.server.request).not.toHaveBeenCalledWith('POST', '/instance/dispose');

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).toHaveBeenCalledWith('POST', '/instance/dispose');
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);
      expect(h.persistence.remove).toHaveBeenCalledWith(PENDING_STATE_KEY);
    });

    it('cancels a queued workspace reload when routing is reverted', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      const original = routing('gpt-5-mini');
      const changed = routing('gpt-5-nano');

      await h.controller.refreshWorkspaceState(original, changed);
      await h.controller.refreshWorkspaceState(changed, original);

      expect(h.persistence.remove).toHaveBeenCalledWith(PENDING_STATE_KEY);
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).not.toHaveBeenCalledWith('POST', '/instance/dispose');
    });

    it('cancels a scoped workspace reload when that folder routing is reverted', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);
      const original = routing('gpt-5-mini');
      const changed = routing('gpt-5-nano');

      await h.controller.refreshWorkspaceState(original, changed, '/repo-a');
      await h.controller.refreshWorkspaceState(changed, original, '/repo-a');

      expect(h.persistence.remove).toHaveBeenCalledWith(PENDING_STATE_KEY);
      expect(h.postPendingStatus).toHaveBeenCalledWith(false);

      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).not.toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
        directory: '/repo-a',
      });
    });

    it('does not supersede a pending workspace refresh with an unchanged sibling update', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      h.setIdle(false);

      await h.controller.refreshWorkspaceState(
        routing('gpt-5-mini'),
        routing('gpt-5-nano'),
        '/repo-a'
      );
      await h.controller.refreshWorkspaceState(
        routing('gpt-5-mini'),
        routing('gpt-5-mini'),
        '/repo-b'
      );
      h.setIdle(true);
      await vi.advanceTimersByTimeAsync(RETRY_MS);

      expect(h.server.request).toHaveBeenCalledWith('POST', '/instance/dispose', undefined, {
        directory: '/repo-a',
      });
    });

    it('skips pending work when routing is unchanged', async () => {
      const h = createHarness();
      await activateWatching(h);
      resetCalls(h);
      const same = routing('gpt-5-mini');

      await h.controller.refreshWorkspaceState(same, same);

      expect(h.persistence.set).not.toHaveBeenCalled();
      expect(h.postRefresh).toHaveBeenCalledOnce();
      expect(h.postPendingStatus).not.toHaveBeenCalled();
      expect(h.server.request).not.toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('stops watching, clears timers, and unsubscribes from status events', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      fireWatcherEvent(0);

      const registered = h.server.on.mock.calls.find(([event]) => event === 'status');
      h.controller.dispose();

      for (const watcher of watcherMocks()) expect(watcher.dispose).toHaveBeenCalledOnce();
      expect(h.server.off).toHaveBeenCalledWith('status', registered?.[1]);

      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + RETRY_MS);
      expect(h.postRefresh).not.toHaveBeenCalled();
      expect(h.clearProviderLimitCache).not.toHaveBeenCalled();
    });

    it('beginDispose cancels a scheduled refresh', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      await activateWatching(h);
      resetCalls(h);
      h.fileSystem.files.set(CONFIG_PATHS[0], 'v2');
      fireWatcherEvent(0);

      h.controller.beginDispose();
      await vi.advanceTimersByTimeAsync(DEBOUNCE_MS + RETRY_MS);
      expect(h.postRefresh).not.toHaveBeenCalled();
      expect(h.clearProviderLimitCache).not.toHaveBeenCalled();
    });
  });

  describe('file signatures', () => {
    it('hashes file contents into a joined signature', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'config' } });

      const signature = await h.controller.readFilesSignature();

      const expected = [
        `${CONFIG_PATHS[0]}:${createHash('sha256').update('config').digest('hex')}`,
        `${CONFIG_PATHS[1]}:missing`,
        `${CONFIG_PATHS[2]}:missing`,
      ].join('|');
      expect(signature).toBe(expected);
    });

    it('distinguishes unavailable files from missing and non-regular files', async () => {
      const h = createHarness();
      h.fileSystem.stat.mockImplementation(async (path: string) => {
        if (path === CONFIG_PATHS[0]) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return { size: 0, mtimeMs: 0, ino: 0, isFile: () => false };
      });

      const signature = await h.controller.readFilesSignature();

      expect(signature).toBe(
        [
          `${CONFIG_PATHS[0]}:unavailable`,
          `${CONFIG_PATHS[1]}:ignored`,
          `${CONFIG_PATHS[2]}:ignored`,
        ].join('|')
      );
    });

    it('skips content reads for non-regular files', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[0]]: 'v1' } });
      h.fileSystem.stat.mockImplementation(async () => ({
        size: 4,
        mtimeMs: 5,
        ino: 6,
        isFile: () => false,
      }));

      const signature = await h.controller.readFilesSignature();

      expect(signature).toBe(
        [
          `${CONFIG_PATHS[0]}:ignored`,
          `${CONFIG_PATHS[1]}:ignored`,
          `${CONFIG_PATHS[2]}:ignored`,
        ].join('|')
      );
      expect(h.fileSystem.readFile).not.toHaveBeenCalled();
    });

    it('signatures oversized files from metadata without reading content', async () => {
      const h = createHarness();
      h.fileSystem.stat.mockImplementation(async (path: string) => {
        if (path === CONFIG_PATHS[0]) {
          return { size: 1024 * 1024 + 1, mtimeMs: 10, ino: 42, isFile: () => true };
        }
        throw enoent();
      });

      const signature = await h.controller.readFilesSignature();

      expect(signature).toBe(
        [
          `${CONFIG_PATHS[0]}:oversized:size=1048577:mtime=10:ino=42`,
          `${CONFIG_PATHS[1]}:missing`,
          `${CONFIG_PATHS[2]}:missing`,
        ].join('|')
      );
      expect(h.fileSystem.readFile).not.toHaveBeenCalled();
    });

    it('flags content that exceeds the size cap after stat', async () => {
      const h = createHarness();
      h.fileSystem.stat.mockImplementation(async (path: string) => {
        if (path === CONFIG_PATHS[2]) {
          return { size: 5, mtimeMs: 1, ino: 1, isFile: () => true };
        }
        throw enoent();
      });
      h.fileSystem.readFile.mockImplementation(async (path: string) => {
        if (path === CONFIG_PATHS[2]) return Buffer.alloc(1024 * 1024 + 1);
        throw enoent();
      });

      const signature = await h.controller.readFilesSignature();

      expect(signature).toBe(
        [
          `${CONFIG_PATHS[0]}:missing`,
          `${CONFIG_PATHS[1]}:missing`,
          `${CONFIG_PATHS[2]}:oversized:size=1048577:mtime=1:ino=1`,
        ].join('|')
      );
    });

    it('times out slow signature reads', async () => {
      const h = createHarness();
      h.fileSystem.stat.mockImplementation((path: string) => {
        if (path === CONFIG_PATHS[2]) return new Promise<TestFileStats>(() => {});
        return Promise.reject(enoent());
      });

      const pending = h.controller.readFilesSignature();
      await vi.advanceTimersByTimeAsync(1_000);

      await expect(pending).resolves.toBe(
        [
          `${CONFIG_PATHS[0]}:missing`,
          `${CONFIG_PATHS[1]}:missing`,
          `${CONFIG_PATHS[2]}:unavailable`,
        ].join('|')
      );
    });

    it('captures the initial signature only once', async () => {
      const h = createHarness({ files: { [CONFIG_PATHS[2]]: 'v1' } });
      await h.controller.initializeSignature();
      h.fileSystem.files.set(CONFIG_PATHS[2], 'v2');
      await h.controller.initializeSignature();

      h.controller.setActive(true);
      await vi.advanceTimersByTimeAsync(0);

      // The second capture was ignored, so activation sees the edit and refreshes the UI.
      expect(h.clearProviderLimitCache).toHaveBeenCalledOnce();
      expect(h.postRefresh).toHaveBeenCalledOnce();
    });

    it('ignores signature reads that complete after disposal', async () => {
      const h = createHarness();
      let resolveStat!: (stats: TestFileStats) => void;
      h.fileSystem.stat.mockImplementation((path: string) => {
        if (path === CONFIG_PATHS[2]) {
          return new Promise<TestFileStats>((resolve) => {
            resolveStat = resolve;
          });
        }
        return Promise.reject(enoent());
      });

      const initialized = h.controller.initializeSignature();
      h.controller.beginDispose();
      resolveStat({ size: 1, mtimeMs: 1, ino: 1, isFile: () => true });
      await initialized;

      expect(
        (h.controller as unknown as { observedFilesSignature: string | null })
          .observedFilesSignature
      ).toBe(null);
    });
  });
});
