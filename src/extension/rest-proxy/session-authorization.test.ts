/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- These proxy tests deliberately exercise malformed HTTP payloads and partial VS Code and service boundaries. */
import {
  deferred,
  settle,
  withSignal,
  workspaceContext,
  createCallbacks,
  serverWith,
  callbackPart,
  createSessionStateManager,
  openSiblingRoots,
  openUnsavedSiblingWorkspace,
  siblingRootsContextProvider,
  createProxy,
  expectApiResponse,
  expectLastApiResponse,
  makePayload,
  transferredToOutside,
} from '../rest-proxy.test-support';
import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve as resolvePath } from 'node:path';

import type { RestProxyCallbacks } from './types';
import { OpenCodeV2Adapter } from '../opencode/v2/adapter';
import { OpenCodeV2SessionState } from '../opencode/v2/session-state';
import type { Session } from '../../shared/opencode-types';
import { asRecord } from '../../shared/type-utils';
describe('cross-project session references', () => {
  it('reads only metadata on API V2 without granting workspace access', async () => {
    const source = {
      id: 'ses_other',
      title: 'Other project',
      directory: '/other',
      permission: ['secret'],
      metadata: { secret: true },
    };
    const server = {
      ...createCallbacks().server,
      request: vi.fn(async () => source),
    };
    const { proxy, callbacks } = createProxy({ server });
    await proxy.handleRequest(makePayload(1, 'GET', '/opencode/session/ses_other/reference'));
    expectApiResponse(callbacks, {
      id: 1,
      data: { id: source.id, title: source.title, directory: source.directory, external: true },
    });
    expect(server.request).toHaveBeenCalledExactlyOnceWith('GET', '/session/ses_other', undefined, {
      directory: '/repo',
      signal: expect.any(AbortSignal),
    });
    expect(proxy.isSessionCatalogInventoryAuthorized(source.id, source.directory)).toBe(false);
    expect(callbacks.sessionState.handleServerEvent).not.toHaveBeenCalled();
  });

  it('keeps references to an open workspace folder local', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_here',
      title: 'Here',
      directory: '/repo',
    });
    await proxy.handleRequest(makePayload(1, 'GET', '/opencode/session/ses_here/reference'));
    expectApiResponse(callbacks, {
      id: 1,
      data: { id: 'ses_here', title: 'Here', directory: '/repo', external: false },
    });
  });

  it('rechecks the current server directory on explicit open instead of trusting a client path', async () => {
    const openReferencedSession = vi.fn(async () => {});
    const { proxy, callbacks } = createProxy({ openReferencedSession });
    vi.mocked(callbacks.server.request).mockResolvedValue({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
    });
    await proxy.handleRequest(
      makePayload(1, 'POST', '/opencode/session/ses_other/reference', { directory: '/stale' })
    );
    expect(openReferencedSession).toHaveBeenCalledExactlyOnceWith({
      id: 'ses_other',
      title: 'Moved',
      directory: '/new-location',
      external: true,
    });
  });

  it.each([
    { id: 'ses_wrong', title: 'Wrong', directory: '/other' },
    { id: 'ses_other', title: null, directory: '/other' },
    { id: 'ses_other', title: 'Other', directory: '' },
  ])('does not link malformed metadata %j', async (value) => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.server.request).mockResolvedValue(value);
    await proxy.handleRequest(makePayload(1, 'GET', '/opencode/session/ses_other/reference'));
    expectApiResponse(callbacks, { id: 1, error: '404 Session not found' });
  });

  it('keeps hidden sessions unavailable', async () => {
    const { proxy, callbacks } = createProxy();
    vi.mocked(callbacks.sessionTrash.isHidden).mockReturnValue(true);
    await proxy.handleRequest(makePayload(1, 'GET', '/opencode/session/ses_hidden/reference'));
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 1, error: '404 Session not found' });
  });
});
describe('transferred session authorization', () => {
  type WorktreeAuthorizationState = {
    canonical: Session;
    projectID: string;
    projects: unknown;
    worktrees: unknown;
    roots: string[];
    known: boolean;
  };

  function createWorktreeProxy() {
    const moved: Session = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/worktrees/feature',
      title: 'Moved conversation',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    const state: WorktreeAuthorizationState = {
      canonical: { ...moved },
      projectID: 'project-1',
      projects: [{ id: 'project-1', vcs: 'git' }],
      worktrees: [{ directory: moved.directory, strategy: 'git' }],
      roots: ['/repo'],
      known: true,
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (method, path, body) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/project/current') return { id: state.projectID, worktree: '/repo' };
        if (url.pathname === '/project') return state.projects;
        if (url.pathname === '/experimental/worktree') return state.worktrees;
        if (url.pathname === '/session/moved') return { ...state.canonical, ...asRecord(body) };
        if (url.pathname === '/session/moved/prompt_async' && method === 'POST') return true;
        if (url.pathname === '/session') return [];
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { request: serverRequest }),
      getSessionHistoryScope: () => 'directory',
      getTransferredSessions: (): Session[] =>
        state.known
          ? [
              {
                ...moved,
                transfer: {
                  originDirectory: '/repo',
                  available: proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory),
                },
              },
            ]
          : [],
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      state.roots.includes(path) ? path : null
    );
    return { proxy, callbacks, serverRequest, state, moved };
  }

  it('sends to a moved non-Git folder on v2 without opening or listing that folder', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    moved.directory = '/outside';
    state.canonical = { ...moved };
    state.worktrees = [];
    await proxy.handleRequest(
      makePayload(9044, 'POST', '/session/moved/prompt_async?directory=%2Foutside', {
        parts: [],
      })
    );
    expectApiResponse(callbacks, { id: 9044, data: true });
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session/moved/prompt_async'),
      expect.objectContaining({ parts: [] }),
      expect.objectContaining({ directory: '/outside' })
    );
    expect(serverRequest.mock.calls.some(([, path]) => path.startsWith('/session?'))).toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
  });

  it('follows only the known session into a saved Git worktree on v2 without widening history', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/worktrees/other')).toBe(false);
    expect(
      serverRequest.mock.calls.every(
        ([method, , , options]) => method === 'GET' && options?.directory === '/repo'
      )
    ).toBe(true);

    // An ordinary directory-only catalog refresh must not drop this session's verified grant.
    await proxy.handleRequest(makePayload(9030, 'GET', '/session?limit=20&directory=%2Frepo'));
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
    await proxy.handleRequest(
      makePayload(9031, 'POST', '/opencode/session/moved/activate', {
        directory: moved.directory,
      })
    );
    expect(callbacks.activateSession).toHaveBeenCalledWith(
      moved.id,
      moved.directory,
      '/repo',
      expect.any(AbortSignal)
    );
    await proxy.handleRequest(
      makePayload(9032, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
        parts: [],
      })
    );
    expectApiResponse(callbacks, { id: 9032, data: true });
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session/moved/prompt_async'),
      expect.anything(),
      expect.objectContaining({ directory: moved.directory })
    );
    expect(callbacks.updatePermissionMode).not.toHaveBeenCalled();
  });

  it('authorizes a retained link through the actual v2 adapter response shapes and admits a prompt', async () => {
    const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
    const parent = resolvePath('artifacts/ai-test-data');
    await mkdir(parent, { recursive: true });
    const directory = await mkdtemp(join(parent, 'worktree-wire-'));
    const nativeSession = {
      id: moved.id,
      projectID: moved.projectID,
      title: moved.title,
      time: moved.time,
      location: { directory: moved.directory },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    };
    const wire = vi.fn<ConstructorParameters<typeof OpenCodeV2Adapter>[0]>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/location') {
        expect(url.searchParams.get('location[directory]')).toBe('/repo');
        return {
          directory: '/repo',
          project: { id: moved.projectID, directory: '/repo', canonical: '/repo' },
        };
      }
      if (url.pathname === '/api/project') return state.projects;
      if (url.pathname === '/api/worktree') {
        expect(url.searchParams.get('projectID')).toBe(moved.projectID);
        expect(url.searchParams.has('location[directory]')).toBe(false);
        return state.worktrees;
      }
      if (url.pathname === '/api/session/moved') return { data: nativeSession };
      if (method === 'PUT' && url.pathname.endsWith('/instructions/entries/opencode.system'))
        return;
      if (method === 'POST' && url.pathname === '/api/session/moved/prompt')
        return { id: 'msg_fixture' };
      throw new Error(`Unexpected native request: ${method} ${path}`);
    });
    const adapter = new OpenCodeV2Adapter(wire, new OpenCodeV2SessionState(directory));
    serverRequest.mockImplementation((method, path, body, options) =>
      adapter.request(method, path, body, options)
    );
    try {
      await proxy.handleRequest(
        makePayload(9037, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
      );
      expectApiResponse(callbacks, {
        id: 9037,
        data: expect.objectContaining({
          directory: moved.directory,
          transfer: expect.objectContaining({ available: true }),
        }),
      });
      await proxy.handleRequest(
        makePayload(9038, 'POST', '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature', {
          parts: [{ type: 'text', text: 'Continue from here' }],
        })
      );
      expectApiResponse(callbacks, { id: 9038, data: { id: 'msg_fixture' } });
      expect(wire).toHaveBeenCalledWith(
        'POST',
        '/api/session/moved/prompt',
        expect.objectContaining({ text: 'Continue from here' }),
        expect.anything()
      );
    } finally {
      proxy.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('lets a subagent inherit only its verified conversation grant in the same directory', async () => {
    const { proxy, callbacks, state, moved } = createWorktreeProxy();
    // `unplaced` has a known parent but no recorded location of its own.
    const directories = new Map<string, string | undefined>([
      ['child', moved.directory],
      ['grandchild', moved.directory],
      ['stray', '/worktrees/other'],
      ['unplaced', undefined],
    ]);
    vi.mocked(callbacks.sessionState.sessionLineageFor).mockImplementation((sessionID) =>
      sessionID === 'grandchild'
        ? ['grandchild', 'child', moved.id]
        : directories.has(sessionID)
          ? [sessionID, moved.id]
          : [sessionID]
    );
    vi.mocked(callbacks.sessionState.getSessionWorkspaceMatch).mockImplementation(
      (sessionID, workspacePath) => {
        if (!directories.has(sessionID)) return true;
        const directory = directories.get(sessionID);
        return directory === undefined ? undefined : directory === workspacePath;
      }
    );
    expect(proxy.isSessionCatalogEventAuthorized('child', moved.directory)).toBe(false);

    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogInventoryAuthorized('grandchild', moved.directory)).toBe(true);
    expect(proxy.getAuthorizedSessionOwningRoot('child')).toBe('/repo');
    expect(proxy.isSessionCatalogInventoryAuthorized('stray', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('child', '/worktrees/other')).toBe(false);
    expect(proxy.isSessionCatalogInventoryAuthorized('unplaced')).toBe(false);

    // Closing the conversation's origin folder revokes its subagents' inherited grant.
    callbacks.contextProvider.context.workspaceFolders = [
      { name: 'repo', path: '/repo' },
      { name: 'other', path: '/other' },
    ];
    state.roots = ['/other'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
    state.roots = ['/repo'];
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(true);

    // Revoking the conversation revokes its subagents with it.
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogInventoryAuthorized('child', moved.directory)).toBe(false);
  });

  it.each([
    'unrelated project',
    'not Git',
    'missing inventory',
    'path prefix',
    'custom strategy',
    'malformed inventory',
    'global project',
  ])('allows a known moved session despite %s', async (condition) => {
    const { proxy, state, moved } = createWorktreeProxy();
    if (condition === 'unrelated project') state.projectID = 'project-2';
    if (condition === 'not Git') state.projects = [{ id: 'project-1' }];
    if (condition === 'missing inventory') state.worktrees = [];
    if (condition === 'path prefix') state.worktrees = [{ directory: `${moved.directory}-other` }];
    if (condition === 'custom strategy')
      state.worktrees = [{ directory: moved.directory, strategy: 'copy' }];
    if (condition === 'malformed inventory') state.worktrees = [{ directory: 42 }];
    if (condition === 'global project') {
      moved.projectID = 'global';
      state.canonical.projectID = 'global';
    }
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', moved.directory)).toBe(false);
  });

  it.each(['wrong session', 'stale destination', 'canonical project mismatch', 'unknown transfer'])(
    'keeps %s unapproved',
    async (failure) => {
      const { proxy, callbacks, serverRequest, state, moved } = createWorktreeProxy();
      if (failure === 'wrong session') state.canonical.id = 'foreign';
      if (failure === 'stale destination') state.canonical.directory = '/outside';
      if (failure === 'canonical project mismatch') state.canonical.projectID = 'project-2';
      if (failure === 'unknown transfer') state.known = false;
      await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
      if (state.known) {
        await proxy.handleRequest(
          makePayload(
            9033,
            'POST',
            '/session/moved/prompt_async?directory=%2Fworktrees%2Ffeature',
            {
              parts: [],
            }
          )
        );
        expectApiResponse(callbacks, {
          id: 9033,
          error:
            'Could not verify the current location of this conversation. Refresh and try again.',
        });
      }
      expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('rechecks a saved link after invalidation and admits a rename in its verified worktree', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    proxy.invalidateSessionCatalog();
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    await proxy.handleRequest(
      makePayload(9034, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
    expectApiResponse(callbacks, {
      id: 9034,
      data: expect.objectContaining({
        title: 'Renamed',
        transfer: expect.objectContaining({ available: true }),
      }),
    });
  });

  it.each([false, true])(
    'reports session worktree metadata with a registered Git strategy=%s',
    async (registered) => {
      const { proxy, callbacks, state, moved } = createWorktreeProxy();
      state.worktrees = [{ directory: moved.directory, strategy: registered ? 'git' : 'copy' }];
      await proxy.handleRequest(
        makePayload(
          9040,
          'GET',
          '/opencode/session/moved/location?directory=%2Fworktrees%2Ffeature'
        )
      );
      expectApiResponse(callbacks, {
        id: 9040,
        data: registered
          ? { directory: moved.directory, isGitWorktree: true, projectDirectory: '/repo' }
          : { directory: moved.directory, isGitWorktree: false },
      });
    }
  );

  it('does not read metadata for an unrelated transfer directory', async () => {
    const { proxy, callbacks, serverRequest } = createWorktreeProxy();
    await proxy.handleRequest(
      makePayload(9041, 'GET', '/opencode/session/moved/location?directory=%2Funrelated')
    );
    expectApiResponse(callbacks, { id: 9041, error: '404 Session not found' });
    expect(serverRequest).not.toHaveBeenCalled();
  });

  it('annotates an entire session list with one cached worktree inventory read per project', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const sessions = Array.from({ length: 222 }, (_, index) => ({
      ...moved,
      id: `session-${index}`,
      directory: '/repo',
      transfer: undefined,
    }));
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) =>
      new URL(path, 'http://localhost').pathname === '/session'
        ? Promise.resolve(sessions)
        : original(method, path, body, options)
    );
    for (const id of [9042, 9043]) {
      await proxy.handleRequest(makePayload(id, 'GET', '/session?limit=300'));
      expectApiResponse(callbacks, {
        id,
        data: expect.objectContaining({
          items: expect.arrayContaining([
            expect.objectContaining({ id: moved.id, isGitWorktree: true }),
            expect.objectContaining({ id: 'session-1', isGitWorktree: false }),
          ]),
        }),
      });
    }
    expect(
      serverRequest.mock.calls.filter(([, path]) => path.startsWith('/experimental/worktree'))
    ).toHaveLength(1);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it.each(['invalidation', 'closed root', 'unavailable session'])(
    'fails closed during %s',
    async (failure) => {
      const { proxy, serverRequest, state, moved } = createWorktreeProxy();
      const canonical = deferred<unknown>();
      const original = serverRequest.getMockImplementation()!;
      serverRequest.mockImplementation((method, path, body, options) =>
        new URL(path, 'http://localhost').pathname === '/session/moved'
          ? canonical.promise
          : original(method, path, body, options)
      );
      const pending = proxy.authorizeSessionDirectory(moved.id, moved.directory);
      await settle(() =>
        expect(serverRequest).toHaveBeenCalledWith(
          'GET',
          '/session/moved',
          undefined,
          expect.anything()
        )
      );
      if (failure === 'invalidation') proxy.invalidateSessionCatalog();
      if (failure === 'closed root') {
        state.roots = [];
        state.known = false;
      }
      canonical.resolve(failure === 'unavailable session' ? undefined : state.canonical);
      await expect(pending).resolves.toBe(false);
      expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    }
  );

  it('revokes a worktree grant when the canonical session has moved again', async () => {
    const { proxy, state, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    state.canonical.directory = '/outside';
    await expect(proxy.authorizeSessionDirectory(moved.id, moved.directory)).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
  });

  it('revokes worktree access before routing events from an unrelated destination', async () => {
    const { proxy, moved } = createWorktreeProxy();
    await proxy.authorizeSessionDirectory(moved.id, moved.directory);
    await expect(
      proxy.refreshSessionCatalogEventAuthorization([moved.id], '/outside')
    ).resolves.toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, moved.directory)).toBe(false);
    expect(proxy.isSessionCatalogEventAuthorized(moved.id, '/outside')).toBe(false);
  });

  it('keeps a verified moved session writable when optional worktree metadata is unavailable', async () => {
    const { proxy, callbacks, serverRequest, moved } = createWorktreeProxy();
    const original = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation((method, path, body, options) => {
      if (path.startsWith('/experimental/worktree')) throw new Error('Inventory unavailable');
      return original(method, path, body, options);
    });
    await proxy.handleRequest(
      makePayload(9035, 'GET', '/session/moved?directory=%2Fworktrees%2Ffeature')
    );
    expectApiResponse(callbacks, {
      id: 9035,
      data: expect.objectContaining({
        id: moved.id,
        transfer: expect.objectContaining({ available: true }),
      }),
    });
    await proxy.handleRequest(
      makePayload(9036, 'PATCH', '/session/moved?directory=%2Fworktrees%2Ffeature', {
        title: 'Renamed',
      })
    );
    expectApiResponse(callbacks, {
      id: 9036,
      data: expect.objectContaining({ id: moved.id, title: 'Renamed' }),
    });
    expect(serverRequest).toHaveBeenCalledWith(
      'PATCH',
      expect.stringContaining('/session/moved'),
      { title: 'Renamed' },
      expect.objectContaining({ directory: moved.directory })
    );
  });
});
describe('RestProxy session-authorization', () => {
  it.each([
    {
      name: 'OpenCode reports the session missing',
      error: '404 Session not found: moved',
      forgets: true,
    },
    { name: 'a route is missing', error: '404 Not Found', forgets: false },
    { name: 'the server is unavailable', error: '503 Service Unavailable', forgets: false },
  ])('closes a moved session row only when $name', async ({ error, forgets }) => {
    const moved = transferredToOutside();
    const forgetMissingSession = vi.fn();
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      forgetMissingSession,
      server: callbackPart('server', {
        request: vi.fn(async () => {
          throw new Error(error);
        }),
      }),
    });

    await proxy.handleRequest(
      makePayload(9030, 'POST', '/opencode/session/moved/working?directory=%2Frepo', {
        active: false,
      })
    );

    if (forgets) {
      expect(forgetMissingSession).toHaveBeenCalledExactlyOnceWith('moved');
      expect(callbacks.workingSessions.setPinned).toHaveBeenCalledWith('moved', false);
      expectApiResponse(callbacks, { id: 9030, data: [] });
    } else {
      expect(forgetMissingSession).not.toHaveBeenCalled();
      expect(callbacks.workingSessions.setPinned).not.toHaveBeenCalled();
    }
  });

  it('drops a moved session forgotten while the catalog snapshot was being built', async () => {
    const moved = transferredToOutside();
    let transfers = [moved];
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => transfers,
      server: callbackPart('server', {
        request: vi.fn(async (method: string, path: string) => {
          // The worktree lookup runs after the transfer rows join the snapshot.
          if (path.includes('worktree')) transfers = [];
          return method === 'GET' && path.startsWith('/session') ? [] : [];
        }),
      }),
    });

    await proxy.handleRequest(makePayload(9031, 'GET', '/session?limit=20&directory=%2Frepo'));

    expect(transfers).toEqual([]);
    expectApiResponse(callbacks, { id: 9031, data: { items: [], hasMore: false } });
  });

  it('keeps a transferred session link in the originating folder catalog without authorizing execution', async () => {
    const moved = transferredToOutside();
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: callbackPart('server', { request: vi.fn(async () => []) }),
    });
    await proxy.handleRequest(makePayload(9010, 'GET', '/session?limit=20&directory=%2Frepo'));
    expectApiResponse(callbacks, {
      id: 9010,
      data: { items: [{ ...moved, isGitWorktree: false }], hasMore: false },
    });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(false);
  });

  it('admits session-scoped reads and sends for a verified retained transfer but rejects unrelated directories', async () => {
    const moved = transferredToOutside();
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => moved);
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => [moved],
      server: callbackPart('server', { request: serverRequest }),
    });
    await proxy.handleRequest(makePayload(9011, 'GET', '/session/moved?directory=%2Foutside'));
    expectApiResponse(callbacks, { id: 9011, data: moved });
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      expect.stringContaining('/session/moved'),
      undefined,
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(
      makePayload(9012, 'POST', '/session/moved/prompt_async?directory=%2Foutside', { parts: [] })
    );
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      expect.stringContaining('/session/moved/prompt_async'),
      expect.objectContaining({ parts: [] }),
      expect.objectContaining({ directory: '/outside' })
    );
    serverRequest.mockClear();
    await proxy.handleRequest(makePayload(9013, 'GET', '/session/moved?directory=%2Funrelated'));
    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 9012, data: moved });
    expectApiResponse(callbacks, { id: 9013, error: '404 Session not found' });
  });
  it.each([
    { type: 'busy' },
    { type: 'busy', background: true, backgroundStartedAt: 10, backgroundCommand: 'npm test' },
    { type: 'retry', attempt: 1, next: 20, message: 'Retrying provider' },
  ])('retains moved-session status in folder snapshots: %j', async (status) => {
    const moved = transferredToOutside();
    let retained = false;
    let completed = false;
    let destinationUnavailable = false;
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (_method, path, _body, options) => {
        if (path === '/session/status') {
          if (options?.directory !== moved.directory) return {};
          if (destinationUnavailable) throw new Error('Destination status unavailable');
          if (completed) return {};
          return { moved: status, unrelated: { type: 'busy' } };
        }
        return [];
      }
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions: () => (retained ? [moved] : []),
      server: callbackPart('server', { request: serverRequest }),
    });

    await proxy.handleRequest(makePayload(9029, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, { id: 9029, data: {} });
    retained = true;
    await proxy.handleRequest(makePayload(9030, 'GET', '/session/status'));

    expectLastApiResponse(callbacks, { id: 9030, data: { moved: status } });
    expect(serverRequest).toHaveBeenCalledWith('GET', '/session/status', undefined, {
      directory: moved.directory,
    });
    expect(proxy.isSessionCatalogEventAuthorized('moved', moved.directory)).toBe(false);

    destinationUnavailable = true;
    await proxy.handleRequest(makePayload(9031, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, {
      id: 9031,
      error: 'Could not load session statuses from: /repo',
    });

    destinationUnavailable = false;
    completed = true;
    await proxy.handleRequest(makePayload(9032, 'GET', '/session/status'));
    expectLastApiResponse(callbacks, { id: 9032, data: {} });
    proxy.dispose();
  });

  it.each([undefined, '/repo'])(
    'hides a transferred link locally with scope %s, without mutating the server',
    async (directory) => {
      const hideTransferredSession = vi.fn(async () => true);
      const { proxy, callbacks } = createProxy({ hideTransferredSession });
      const path = '/opencode/session-transfer/hide' + (directory ? '?directory=%2Frepo' : '');
      await proxy.handleRequest(makePayload(9020, 'POST', path, { sessionID: 'moved' }));
      expect(hideTransferredSession).toHaveBeenCalledExactlyOnceWith('moved', ['/repo']);
      expectApiResponse(callbacks, { id: 9020, data: true });
      expect(callbacks.server.request).not.toHaveBeenCalled();
      expect(callbacks.sessionTrash.moveToTrash).not.toHaveBeenCalled();
      expect(callbacks.hiddenSessions.hide).not.toHaveBeenCalled();
    }
  );

  it('rejects malformed IDs, closed folders, and missing transfer links', async () => {
    const hideTransferredSession = vi.fn(async () => false);
    const { proxy, callbacks } = createProxy({ hideTransferredSession });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    await proxy.handleRequest(
      makePayload(9021, 'POST', '/opencode/session-transfer/hide', { sessionID: '' })
    );
    await proxy.handleRequest(
      makePayload(9022, 'POST', '/opencode/session-transfer/hide?directory=%2Foutside', {
        sessionID: 'moved',
      })
    );
    expect(hideTransferredSession).not.toHaveBeenCalled();
    await proxy.handleRequest(
      makePayload(9023, 'POST', '/opencode/session-transfer/hide', { sessionID: 'unknown' })
    );
    expectApiResponse(callbacks, { id: 9021, error: 'Invalid session ID' });
    expectApiResponse(callbacks, { id: 9022, error: expect.any(String) });
    expectApiResponse(callbacks, { id: 9023, error: '404 Transferred session not found' });
    expect(callbacks.server.request).not.toHaveBeenCalled();
  });

  it('retains hidden transfer metadata in paginated snapshots and history reads', async () => {
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Moved chat',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false, hidden: true },
    };
    const getTransferredSessions = vi.fn(
      (_roots: readonly string[], options?: { includeHidden?: boolean }) =>
        options?.includeHidden ? [moved] : []
    );
    const { proxy, callbacks } = createProxy({
      getTransferredSessions,
      server: callbackPart('server', {
        request: vi.fn(async (_method: string, path: string) =>
          path.startsWith('/session/moved') ? moved : []
        ),
      }),
    });
    await proxy.handleRequest(makePayload(9024, 'GET', '/session?limit=20&directory=%2Frepo'));
    expectApiResponse(callbacks, {
      id: 9024,
      data: { items: [{ ...moved, isGitWorktree: false }], hasMore: false },
    });
    await proxy.handleRequest(makePayload(9025, 'GET', '/session/moved?directory=%2Foutside'));
    expectApiResponse(callbacks, { id: 9025, data: moved });
    expect(proxy.isSessionCatalogEventAuthorized('moved', '/outside')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('foreign', '/outside')).toBe(false);
  });
  it('detects a missed transfer when a session read returns a different directory', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => ({
      id: 'session-1',
      directory: '/outside',
    }));
    const { proxy, callbacks } = createProxy({
      sessionTransferred,
      server: callbackPart('server', { request: serverRequest }),
    });
    await proxy.handleRequest(makePayload(9001, 'GET', '/session/session-1'));
    expect(sessionTransferred).toHaveBeenCalledExactlyOnceWith('session-1', '/outside', '/repo');
    expectApiResponse(callbacks, { id: 9001, error: 'Conversation moved to /outside. Try again.' });
    expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
  });

  function createNestedMoveProxy(roots: string[], hidden = false) {
    const sessionTransferred = vi.fn(async () => {});
    const sessionRelocated = vi.fn();
    const moved = { id: 'moved', projectID: 'project-2', directory: '/repo/nested' };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/experimental/session') return [moved];
      if (url.pathname === '/experimental/worktree') return [];
      if (url.pathname === '/session/moved' && method === 'GET') return moved;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      sessionTransferred,
      sessionRelocated,
      server: callbackPart('server', { request: serverRequest }),
      sessionState: createSessionStateManager(),
      sessionTrash: callbackPart('sessionTrash', {
        isHidden: vi.fn((sessionID: string) => hidden && sessionID === 'moved'),
      }),
      getSessionHistoryScope: () => 'descendants',
    });
    callbacks.contextProvider.context.workspaceFolders = roots.map((path) => ({
      name: path,
      path,
    }));
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      roots.includes(path) ? path : null
    );
    return { proxy, callbacks, serverRequest, sessionTransferred, sessionRelocated };
  }

  it.each([
    ['the old folder', ['/repo'], '?directory=%2Frepo'],
    ['no folder', ['/repo'], ''],
    ['another open folder', ['/repo', '/repo-b'], '?directory=%2Frepo-b'],
  ])(
    'refreshes only this view for a nested move when a prompt uses %s',
    async (_label, roots, query) => {
      const { proxy, callbacks, serverRequest, sessionTransferred, sessionRelocated } =
        createNestedMoveProxy(roots);
      await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=50'));

      await proxy.handleRequest(
        makePayload(2, 'POST', `/session/moved/prompt_async${query}`, { parts: [] })
      );

      expect(sessionRelocated).toHaveBeenCalledExactlyOnceWith('moved', '/repo/nested');
      // The request does not prove the origin, so no move link is recorded.
      expect(sessionTransferred).not.toHaveBeenCalled();
      expectLastApiResponse(callbacks, {
        id: 2,
        error: 'Conversation moved to /repo/nested. Try again.',
      });
      expect(serverRequest.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    }
  );

  it('does not reveal the current folder of a hidden nested session', async () => {
    const { proxy, callbacks, sessionTransferred, sessionRelocated } = createNestedMoveProxy(
      ['/repo'],
      true
    );
    await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=50'));

    await proxy.handleRequest(
      makePayload(2, 'POST', '/session/moved/prompt_async?directory=%2Frepo', { parts: [] })
    );

    expect(sessionRelocated).not.toHaveBeenCalled();
    expect(sessionTransferred).not.toHaveBeenCalled();
    expectLastApiResponse(callbacks, { id: 2, error: '404 Session not found' });
  });

  function createRegisteredFolderProxy(catalogFolders: string[]) {
    const question = { id: 'nested-question', sessionID: 'moved' };
    const harness = createNestedMoveProxy(['/repo']);
    const { callbacks, serverRequest } = harness;
    const nestedRoots = ['/repo', '/repo/nested'];
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      nestedRoots.includes(path) ? path : null
    );
    // Only a registered session folder that lists sessions counts as an open root. Like the real
    // context provider, these listings read the provider's own state through `this`.
    Object.assign(callbacks.contextProvider, {
      storedFolders: ['/repo/nested'],
      getSessionFolders(this: { storedFolders: string[] }) {
        return this.storedFolders;
      },
      getSessionCatalogFolders(this: { storedFolders: string[] }) {
        return this.storedFolders.filter((folder) => catalogFolders.includes(folder));
      },
    });
    const listSessions = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation(async (method, path, body, options) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/debug/location')
        return [{ directory: '/repo' }, { directory: '/repo/nested' }];
      if (url.pathname === '/question')
        return options?.directory === '/repo/nested' ? [question] : [];
      if (url.pathname === '/session/status') return {};
      return listSessions(method, path, body, options);
    });
    return { ...harness, question };
  }

  it('keeps a session in a registered folder without sessions with the open root that lists it', async () => {
    const { proxy, callbacks, question } = createRegisteredFolderProxy([]);
    await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=50'));

    expect(proxy.getAuthorizedSessionOwningRoot('moved')).toBe('/repo');
    // The view of the open folder shows the question, so its snapshot must keep it.
    await proxy.handleRequest(makePayload(2, 'GET', '/question'));
    expectLastApiResponse(callbacks, { id: 2, data: [question] });
    // A prompt from a session that view has not loaded reads its metadata without a folder.
    await proxy.handleRequest(makePayload(3, 'GET', '/session/moved'));
    expectLastApiResponse(callbacks, {
      id: 3,
      data: expect.objectContaining({ id: 'moved', directory: '/repo/nested' }),
    });
  });

  it('resolves the owner of many sessions in one registered folder once per snapshot', async () => {
    const { proxy, callbacks, serverRequest } = createRegisteredFolderProxy([]);
    const sessions = Array.from({ length: 50 }, (_, index) => ({
      id: `nested-${index}`,
      projectID: 'project-2',
      directory: '/repo/nested',
    }));
    const listSessions = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation(async (method, path, body, options) =>
      new URL(path, 'http://localhost').pathname === '/experimental/session'
        ? sessions
        : listSessions(method, path, body, options)
    );
    await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=50'));
    const listings = vi.spyOn(callbacks.contextProvider, 'getSessionFolders');

    await proxy.handleRequest(makePayload(2, 'GET', '/question'));

    // The folder listing reads the disk, so it must not repeat for every session.
    expect(listings.mock.calls.length).toBeLessThanOrEqual(3);
  });

  it('lets a registered session folder that lists sessions own them', async () => {
    const { proxy } = createRegisteredFolderProxy(['/repo/nested']);
    await proxy.handleRequest(makePayload(1, 'GET', '/session?limit=50'));

    expect(proxy.getAuthorizedSessionOwningRoot('moved')).toBe('/repo/nested');
  });

  it('rejects a snapshot when the session folder that the view works in is gone', async () => {
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async () => []);
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { request: serverRequest }),
      sessionState: createSessionStateManager(),
      getSessionHistoryScope: () => 'directory',
    });
    callbacks.contextProvider.context.workspacePath = '/repo/nested';
    // The registered folder was deleted, so it no longer resolves as an open folder.
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    callbacks.contextProvider.isStoredSessionFolder = (path) => path === '/repo/nested';

    await proxy.handleRequest(makePayload(1, 'GET', '/question'));

    // Listing only `/repo` would read the folder's questions as answered.
    expectLastApiResponse(callbacks, {
      id: 1,
      error: 'Cannot reconcile pending requests: the session folder is unavailable',
    });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'GET',
      '/question',
      undefined,
      expect.objectContaining({ directory: '/repo/nested' })
    );
  });

  it('keeps a snapshot for a view working in an unregistered nested folder of an open root', async () => {
    const question = { id: 'nested-question', sessionID: 'moved' };
    const { proxy, callbacks, serverRequest } = createNestedMoveProxy(['/repo']);
    callbacks.contextProvider.isStoredSessionFolder = () => false;
    const listSessions = serverRequest.getMockImplementation()!;
    serverRequest.mockImplementation(async (method, path, body, options) => {
      const url = new URL(path, 'http://localhost');
      if (url.pathname === '/api/debug/location')
        return [{ directory: '/repo' }, { directory: '/repo/nested' }];
      if (url.pathname === '/question')
        return options?.directory === '/repo/nested' ? [question] : [];
      return listSessions(method, path, body, options);
    });

    // An editor tab passes its own folder with each request.
    await proxy.handleRequest(makePayload(1, 'GET', '/question'), '/repo/nested');

    expectLastApiResponse(callbacks, { id: 1, data: [question] });
  });

  it('queries the unregistered nested folder of a view when the open root lists only itself', async () => {
    const question = { id: 'nested-question', sessionID: 'nested-session' };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (_method, path, _body, options) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/question')
          return options?.directory === '/repo/nested' ? [question] : [];
        if (url.pathname === '/session/nested-session')
          return { id: 'nested-session', directory: '/repo/nested' };
        return [];
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { request: serverRequest }),
      sessionState: createSessionStateManager(),
      getSessionHistoryScope: () => 'directory',
    });
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    callbacks.contextProvider.isStoredSessionFolder = () => false;

    await proxy.handleRequest(makePayload(1, 'GET', '/question'), '/repo/nested');

    // No catalog covers the folder, yet the host reads an omitted request there as answered.
    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/question',
      undefined,
      expect.objectContaining({ directory: '/repo/nested' })
    );
    expectLastApiResponse(callbacks, { id: 1, data: [question] });
  });

  it.each([
    ['keeps a question asked', null],
    ['rejects a snapshot that cannot read', new Error('404 Location not found')],
  ])('%s in the session folder that the view works in', async (_label, failure) => {
    const question = { id: 'folder-question', sessionID: 'folder-session' };
    const roots = ['/repo', '/repo/nested'];
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(
      async (method, path, _body, options) => {
        const url = new URL(path, 'http://localhost');
        if (url.pathname === '/question') {
          if (options?.directory !== '/repo/nested') return [];
          if (failure) throw failure;
          return [question];
        }
        if (url.pathname === '/session/folder-session' && method === 'GET')
          return { id: 'folder-session', directory: '/repo/nested' };
        if (url.pathname === '/session') return [];
        throw new Error(`Unexpected request: ${method} ${path}`);
      }
    );
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', { request: serverRequest }),
      sessionState: createSessionStateManager(),
      getSessionHistoryScope: () => 'directory',
    });
    callbacks.contextProvider.context.workspacePath = '/repo/nested';
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      roots.includes(path) ? path : null
    );
    // The session folder lists no sessions yet, so it is not one of the open roots.
    callbacks.contextProvider.getSessionFolders = vi.fn(() => ['/repo/nested']);
    callbacks.contextProvider.getSessionCatalogFolders = vi.fn(() => []);

    await proxy.handleRequest(makePayload(1, 'GET', '/question'));

    // An unreadable view folder must not read as the question being answered.
    expectLastApiResponse(
      callbacks,
      failure ? { id: 1, error: failure.message } : { id: 1, data: [question] }
    );
  });

  it('refreshes only this view for a recorded move into another open folder', async () => {
    const roots = ['/repo', '/other'];
    const sessionTransferred = vi.fn(async () => {});
    const sessionRelocated = vi.fn();
    const moved: Session = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/other',
      title: 'Moved conversation',
      version: '2',
      time: { created: 1, updated: 2 },
    };
    const serverRequest = vi.fn<RestProxyCallbacks['server']['request']>(async (method, path) => {
      if (method === 'GET' && new URL(path, 'http://localhost').pathname === '/session/moved')
        return moved;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { callbacks, proxy } = createProxy({
      sessionTransferred,
      sessionRelocated,
      server: callbackPart('server', { request: serverRequest }),
      sessionState: createSessionStateManager(),
      getTransferredSessions: (): Session[] => [
        { ...moved, transfer: { originDirectory: '/repo', available: true } },
      ],
    });
    callbacks.contextProvider.context.workspaceFolders = roots.map((path) => ({
      name: path,
      path,
    }));
    vi.mocked(callbacks.contextProvider.getOpenWorkspaceRoot).mockImplementation((path) =>
      roots.includes(path) ? path : null
    );

    await proxy.handleRequest(
      makePayload(1, 'POST', '/session/moved/prompt_async?directory=%2Frepo', { parts: [] })
    );

    expect(sessionRelocated).toHaveBeenCalledExactlyOnceWith('moved', '/other');
    expect(sessionTransferred).not.toHaveBeenCalled();
    expectLastApiResponse(callbacks, { id: 1, error: 'Conversation moved to /other. Try again.' });
  });

  it('does not reveal a foreign session destination as a transfer', async () => {
    const sessionTransferred = vi.fn(async () => {});
    const callbacks = createCallbacks();
    callbacks.sessionState.isSessionInWorkspace = vi.fn(() => false);
    callbacks.server.request = vi.fn(async () => ({ id: 'foreign', directory: '/outside' }));
    const { proxy } = createProxy({ ...callbacks, sessionTransferred });
    await proxy.handleRequest(makePayload(9002, 'GET', '/session/foreign'));
    expect(sessionTransferred).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 9002, error: '404 Session not found' });
  });

  it('rejects direct session requests owned by another workspace', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/foreign?directory=%2Frepo') {
        return { id: 'foreign', directory: '/other' };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(makePayload(91, 'GET', '/session/foreign/message'));

    expect(serverRequest).toHaveBeenCalledTimes(1);
    expectApiResponse(callbacks, { id: 91, error: '404 Session not found' });
  });

  it('rejects foreign sessions before local OpenCode actions run', async () => {
    const setPinned = vi.fn(() => Promise.resolve(['foreign']));
    const { proxy, callbacks } = createProxy({
      server: callbackPart('server', {
        request: vi.fn(() => Promise.resolve([{ id: 'foreign', directory: '/other' }])),
      }),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      pinnedSessions: callbackPart('pinnedSessions', { setPinned }),
    });

    await proxy.handleRequest(
      makePayload(92, 'POST', '/opencode/session/foreign/pin', { pinned: true })
    );

    expect(setPinned).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 92, error: '404 Session not found' });
  });

  it('allows normalized Windows workspace matches from an authoritative lookup', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (
        method === 'GET' &&
        path === '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5COpenCode'
      ) {
        return { id: 'session one', directory: 'c:/users/andrew/projects/OPENCODE/' };
      }
      if (method === 'GET' && path === '/session/session%20one/message') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: 'C:\\Users\\Andrew\\Projects\\OpenCode' }),
      }),
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(makePayload(93, 'GET', '/session/session%20one/message'));

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session%20one?directory=C%3A%5CUsers%5CAndrew%5CProjects%5COpenCode'],
      ['GET', '/session/session%20one/message', undefined, withSignal()],
    ]);
    expectApiResponse(callbacks, { id: 93, data: [] });
  });

  it('uses the endpoint workspace when validating an explicitly scoped session request', async () => {
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: callbackPart('contextProvider', {
        context: workspaceContext({ workspacePath: '/repo-a' }),
      }),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(931, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );

    expectApiResponse(callbacks, { id: 931, data: [] });
    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-b/prompt_async?directory=%2Frepo-b',
      {
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-b' })
    );
  });

  it('serves decision provider status and updates', async () => {
    const status = { jev: { connected: true, autoApprove: true } };
    const decisionProviders = {
      status: vi.fn(async () => status),
      handle: vi.fn(async () => status),
    };
    const { proxy, callbacks } = createProxy({ decisionProviders: decisionProviders as never });

    await proxy.handleRequest(makePayload(935, 'GET', '/opencode/decision-providers'));
    await proxy.handleRequest(
      makePayload(936, 'POST', '/opencode/decision-providers', {
        action: 'update',
        autoApprove: true,
        ignored: 'x',
      })
    );

    expect(decisionProviders.handle).toHaveBeenCalledWith({
      action: 'update',
      autoApprove: true,
    });
    expectApiResponse(callbacks, { id: 935, data: status });
    expectApiResponse(callbacks, { id: 936, data: status });
    await proxy.handleRequest(
      makePayload(937, 'POST', '/opencode/decision-providers', {
        action: 'native',
        model: 'typesafe-ai/jev',
        ignored: true,
      })
    );
    expect(decisionProviders.handle).toHaveBeenLastCalledWith({
      action: 'native',
      model: 'typesafe-ai/jev',
    });
    decisionProviders.handle.mockClear();
    for (const model of [null, 42, 'x'.repeat(501)]) {
      await proxy.handleRequest(
        makePayload(938, 'POST', '/opencode/decision-providers', {
          action: 'native',
          model,
        })
      );
    }
    expect(decisionProviders.handle).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 938,
      error: expect.stringContaining('Invalid decision model'),
    });
  });

  it('allows a leased queued prompt to target another open workspace', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ ok: true }));
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-b',
      contextProvider: siblingRootsContextProvider('/repo-b'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      {
        ...makePayload(932, 'POST', '/session/session-a/prompt_async?directory=%2Frepo-a', {
          messageID: 'message-932',
          parts: [],
        }),
        queuedMessageDispatch: { itemId: 'queue-1', lease: 4 },
      },
      '/repo-b'
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session/session-a/prompt_async?directory=%2Frepo-a',
      {
        messageID: 'message-932',
        parts: [],
        system: expect.stringContaining('folder selected for this session'),
      },
      withSignal({ directory: '/repo-a' })
    );
    expectApiResponse(callbacks, { id: 932, data: { ok: true } });
  });

  it('cancels a sibling-root request when that workspace folder closes', async () => {
    const promptStarted = deferred<void>();
    const serverRequest = vi.fn(
      (_method: string, path: string, _body: unknown, options?: { signal?: AbortSignal }) => {
        if (path !== '/session/session-b/prompt_async?directory=%2Frepo-b') {
          throw new Error(`Unexpected path: ${path}`);
        }
        promptStarted.resolve();
        return new Promise((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }
    );
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    const request = proxy.handleRequest(
      makePayload(933, 'POST', '/session/session-b/prompt_async?directory=%2Frepo-b', {
        parts: [],
      })
    );
    await promptStarted.promise;
    proxy.cancelRequestsOutsideDirectories(['/repo-a']);
    await request;

    expectApiResponse(callbacks, { id: 933, error: 'Workspace folder was removed' });
  });

  it('rejects sibling-root overrides for non-session snapshots before forwarding', async () => {
    const serverRequest = vi.fn();
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider: siblingRootsContextProvider('/repo-a'),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(934, 'GET', '/opencode/workspace-file?path=README.md&directory=%2Frepo-b')
    );

    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, { id: 934, error: 'Unsupported API request' });
  });

  it('serves full-workspace draft catalogs from the shared workspace root', async () => {
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const contextProvider: RestProxyCallbacks['contextProvider'] =
      siblingRootsContextProvider('/repo-a');
    contextProvider.context.workspaceDirectory = '/workspace';
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(9341, 'GET', '/agent?directory=%2Fworkspace'));

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/agent?directory=%2Fworkspace',
      undefined,
      withSignal({ directory: '/workspace' })
    );
    expectApiResponse(callbacks, { id: 9341, data: [] });
  });

  it('rejects sibling-root catalog reads until that root is activated', async () => {
    const serverRequest = vi.fn();
    const contextProvider: RestProxyCallbacks['contextProvider'] =
      siblingRootsContextProvider('/repo-a');
    contextProvider.context.workspaceDirectory = '/workspace';
    const { proxy, callbacks } = createProxy({
      getWorkspacePath: () => '/repo-a',
      contextProvider,
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(makePayload(9342, 'GET', '/agent?directory=%2Frepo-b'));

    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 9342,
      error: 'Activate the session workspace before accessing directory-scoped data',
    });
  });

  it('serves unsaved full-workspace draft agents from the first root', async () => {
    const serverRequest = vi.fn(() => Promise.resolve([]));
    const callbacks = createCallbacks({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
    });
    openUnsavedSiblingWorkspace(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(9343, 'GET', '/agent?directory=%2Frepo-a'));

    expect(serverRequest).toHaveBeenCalledWith(
      'GET',
      '/agent?directory=%2Frepo-a',
      undefined,
      withSignal({ directory: '/repo-a' })
    );
    expectApiResponse(callbacks, { id: 9343, data: [] });
  });

  it('rejects saved-permission changes for the unsaved workspace root until it is activated', async () => {
    const serverRequest = vi.fn();
    const callbacks = createCallbacks({
      getWorkspacePath: () => '/repo-b',
      server: serverWith(serverRequest),
    });
    openUnsavedSiblingWorkspace(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(9344, 'DELETE', '/opencode/permission/server-memory?directory=%2Frepo-a', {
        id: 'saved-1',
      })
    );

    expect(serverRequest).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 9344,
      error: 'Activate the session workspace before accessing directory-scoped data',
    });
  });

  it('rejects an explicit directory outside open roots before server startup', async () => {
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', { getOpenWorkspaceRoot: vi.fn(() => null) }),
      getStatus: vi.fn(() => ({ state: 'stopped' as const })),
    });

    await proxy.handleRequest(makePayload(94, 'POST', '/session?directory=%2Foutside', {}));

    expect(callbacks.ensureServerStarted).not.toHaveBeenCalled();
    expect(callbacks.server.request).not.toHaveBeenCalled();
    expectApiResponse(callbacks, {
      id: 94,
      error: 'Workspace directory is not an open workspace folder',
    });
  });

  it('forwards the canonical matched root instead of explicit renderer spelling', async () => {
    const serverRequest = vi.fn(() => Promise.resolve({ id: 'created' }));
    const { proxy, callbacks } = createProxy({
      contextProvider: callbackPart('contextProvider', {
        getOpenWorkspaceRoot: vi.fn(() => 'C:\\Projects\\OpenCode'),
      }),
      server: serverWith(serverRequest),
    });

    await proxy.handleRequest(
      makePayload(941, 'POST', '/session?directory=c%3A%2Fprojects%2FOPENCODE%2F', {})
    );

    expect(serverRequest).toHaveBeenCalledWith(
      'POST',
      '/session?directory=C%3A%5CProjects%5COpenCode',
      {},
      withSignal({ directory: 'C:\\Projects\\OpenCode' })
    );
    expectApiResponse(callbacks, { id: 941, data: { id: 'created' } });
    // The creation event carries no workspace scope, so other views learn it here.
    expect(callbacks.sessionState.rememberSessionPage).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'created' }),
    ]);
  });

  it('marks a fork active and has the session lists reload to show it', async () => {
    const fork = {
      id: 'fork-a',
      directory: '/repo',
      metadata: { opencode: { schemaVersion: 1, workspaceScope: 'folder' } },
    };
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-a?directory=%2Frepo') {
        return { id: 'session-a', directory: '/repo' };
      }
      if (method === 'POST' && path === '/session/session-a/fork?directory=%2Frepo') return fork;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(
      makePayload(951, 'POST', '/session/session-a/fork?directory=%2Frepo', {})
    );

    expectApiResponse(callbacks, { id: 951, data: expect.objectContaining({ id: 'fork-a' }) });
    expect(callbacks.workingSessions.setPinned).toHaveBeenCalledWith('fork-a', true);
    // session.forked carries no session row, so the lists reload instead of waiting for it.
    expect(callbacks.sessionForked).toHaveBeenCalledOnce();
  });

  it('accepts a direct session when its explicit directory matches the selected root', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-a?directory=%2Frepo') {
        return { id: 'session-a', directory: '/repo' };
      }
      if (method === 'POST' && path === '/session/session-a/prompt_async?directory=%2Frepo') {
        return { ok: true };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { proxy, callbacks } = createProxy({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });

    await proxy.handleRequest(
      makePayload(95, 'POST', '/session/session-a/prompt_async?directory=%2Frepo', { parts: [] })
    );

    expect(serverRequest.mock.calls).toEqual([
      ['GET', '/session/session-a?directory=%2Frepo', undefined, { directory: '/repo' }],
      [
        'POST',
        '/session/session-a/prompt_async?directory=%2Frepo',
        {
          parts: [],
          system: expect.stringContaining('folder selected for this session'),
        },
        withSignal({ directory: '/repo' }),
      ],
    ]);
    expectApiResponse(callbacks, { id: 95, data: { ok: true } });
  });

  it('rejects an explicit root that does not match the cataloged session directory', async () => {
    const serverRequest = vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session?limit=1000000&directory=%2Frepo-b') {
        return [{ id: 'session-b', directory: '/repo-b' }];
      }
      if (method === 'GET' && path === '/session/session-b?directory=%2Frepo-a') {
        return { id: 'session-b', directory: '/repo-b' };
      }
      if (method === 'GET' && path === '/session/session-b/message?directory=%2Frepo-a') return [];
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const callbacks = createCallbacks({
      server: serverWith(serverRequest),
      sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
    });
    openSiblingRoots(callbacks);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(makePayload(951, 'GET', '/session?directory=%2Frepo-b'));
    vi.mocked(callbacks.postApiResponse).mockClear();
    await proxy.handleRequest(
      makePayload(952, 'GET', '/session/session-b/message?directory=%2Frepo-a')
    );

    expectApiResponse(callbacks, { id: 952, error: '404 Session not found' });
    expect(serverRequest).not.toHaveBeenCalledWith(
      'GET',
      '/session/session-b/message?directory=%2Frepo-a',
      undefined,
      expect.anything()
    );
  });

  it.each(['prompt_async'])(
    'rejects a direct %s request when the session does not belong to its explicit open root',
    async (route) => {
      const serverRequest = vi.fn(() => Promise.resolve({ id: 'session-a', directory: '/repo-a' }));
      const { proxy, callbacks } = createProxy({
        server: serverWith(serverRequest),
        sessionState: callbackPart('sessionState', { isSessionInWorkspace: vi.fn(() => false) }),
      });

      await proxy.handleRequest(
        makePayload(96, 'POST', `/session/session-a/${route}?directory=%2Frepo-b`)
      );

      expect(serverRequest).toHaveBeenCalledWith(
        'GET',
        '/session/session-a?directory=%2Frepo-b',
        undefined,
        { directory: '/repo-b' }
      );
      expectApiResponse(callbacks, { id: 96, error: '404 Session not found' });
    }
  );

  it('activates a session in another open root before changing endpoint scope', async () => {
    const activateSession = vi.fn(() => Promise.resolve({ id: 'session-b', directory: '/repo-b' }));
    const { proxy, callbacks } = createProxy({ activateSession });

    await proxy.handleRequest(
      makePayload(97, 'POST', '/opencode/session/session-b/activate', {
        directory: '/repo-b',
      })
    );

    expect(activateSession).toHaveBeenCalledWith(
      'session-b',
      '/repo-b',
      '/repo-b',
      expect.any(AbortSignal)
    );
    expectApiResponse(callbacks, { id: 97, data: { id: 'session-b', directory: '/repo-b' } });
  });

  it('remembers workspace scope from an activated session', async () => {
    const metadata = { opencode: { workspaceScope: 'workspace', schemaVersion: 1 } };
    const activateSession = vi.fn(() =>
      Promise.resolve({ id: 'session-workspace', directory: '/workspace', metadata })
    );
    const callbacks = createCallbacks({ activateSession });
    callbacks.contextProvider.context.workspaceDirectory = '/workspace';
    callbacks.contextProvider.getOpenWorkspaceRoot = vi.fn(() => null);
    const { proxy } = createProxy(callbacks);

    await proxy.handleRequest(
      makePayload(98, 'POST', '/opencode/session/session-workspace/activate', {
        directory: '/workspace',
      })
    );

    expectApiResponse(callbacks, {
      id: 98,
      data: {
        id: 'session-workspace',
        directory: '/workspace',
        metadata,
        workspaceScope: 'workspace',
      },
    });
  });
});
describe('RestProxy session owning root', () => {
  it('assigns a nested open root to itself even when a parent catalog contains it', () => {
    const roots = ['/repo', '/repo/sub'];
    const base = createCallbacks().contextProvider;
    const { proxy } = createProxy({
      getSessionHistoryScope: () => 'descendants',
      contextProvider: {
        ...base,
        context: {
          ...base.context,
          workspaceFolders: roots.map((path) => ({ name: path, path })),
        },
        getOpenWorkspaceRoot: vi.fn((path: string) => (roots.includes(path) ? path : null)),
      },
    });

    // `/repo`'s descendants catalog admits both sessions.
    expect(proxy.isSessionCatalogEventAuthorized('nested-root', '/repo/sub')).toBe(true);
    expect(proxy.isSessionCatalogEventAuthorized('nested-folder', '/repo/other')).toBe(true);

    expect(proxy.getAuthorizedSessionOwningRoot('nested-root')).toBe('/repo/sub');
    expect(proxy.getAuthorizedSessionOwningRoot('nested-folder')).toBe('/repo');
    proxy.dispose();
  });
});
