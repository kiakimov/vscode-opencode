/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- These connection tests model HTTP, OS inspection, and private transport state at module boundaries. */
import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type * as vscode from 'vscode';
import type * as Protocol from '../shared/protocol';
import type { ServerEvent, ServerStatus } from '../shared/protocol';
import type { LocalServerAccount } from './process-inspection';
import type * as ProcessInspection from './process-inspection';
import { ServerNotListeningError } from './process-inspection-error';

type ShowMessageMock = (message: string, ...items: unknown[]) => Promise<string | undefined>;

const mocks = vi.hoisted(() => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), show: vi.fn() },
  inspectLocalServerAccount: vi.fn<(port: number) => Promise<LocalServerAccount>>(),
  isLoopbackPortRefusing: vi.fn<(port: number) => Promise<boolean>>(),
  vscode: {
    window: {
      activeTextEditor: undefined,
      showWarningMessage: vi.fn<ShowMessageMock>(),
      showInputBox: vi.fn<(options: vscode.InputBoxOptions) => Promise<string | undefined>>(),
    },
    workspace: {
      getWorkspaceFolder: vi.fn(),
      workspaceFolders: [{ uri: { fsPath: '/repo' } }],
    },
    env: { openExternal: vi.fn() },
    Uri: { parse: vi.fn((value: string) => value) },
  },
}));

vi.mock('vscode', () => mocks.vscode);
vi.mock('./logger', () => ({ logger: mocks.logger }));
vi.mock('./server-connection-info', () => ({
  readLocalServerConnectionInfo: vi.fn(async () => ({
    startedAt: null,
    vscodeClients: null,
    otherClients: null,
  })),
}));
vi.mock('./process-inspection', async (importOriginal) => ({
  ...(await importOriginal<typeof ProcessInspection>()),
  inspectLocalServerAccount: mocks.inspectLocalServerAccount,
  isLoopbackPortRefusing: mocks.isLoopbackPortRefusing,
  isProcessAlive: vi.fn(() => true),
}));

// Wraps the real parser so stream tests can count parses without changing results.
const { parseServerEventMock } = vi.hoisted(() => ({
  parseServerEventMock: vi.fn<(value: unknown) => ServerEvent | null>(),
}));
vi.mock('../shared/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof Protocol>();
  parseServerEventMock.mockImplementation(actual.parseServerEvent);
  return { ...actual, parseServerEvent: parseServerEventMock };
});

import { OpenCodeServer } from './server';

const SERVICE_PID = 1_075_000_000 + process.pid;
const SERVICE_PORT = 43_123;
const HEAL_INTERVAL_MS = 3000;

function sameUser(pid = SERVICE_PID): LocalServerAccount {
  return { kind: 'same-user', pid, birthIdentity: 'birth-1', identity: `${pid}:birth-1:501` };
}

function basic(password: string, username = 'opencode') {
  return `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
}

/** What the fake OpenCode endpoint answers. Tests change it to model replacements and outages. */
type Endpoint = {
  version: string;
  pid: number;
  authorization?: string;
  unreachable?: boolean;
};

let endpoint: Endpoint;
/** Answers event stream requests. Tests replace it to deliver chunks. */
let openEventStream: (signal: AbortSignal | null | undefined) => Response;
const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (endpoint.unreachable) throw new TypeError('fetch failed');
  const headers = new Headers(init?.headers);
  if (endpoint.authorization && headers.get('Authorization') !== endpoint.authorization)
    return new Response(null, { status: 401 });
  if (url.pathname === '/api/info')
    return Response.json({ version: endpoint.version, pid: endpoint.pid });
  if (headers.get('Accept') === 'text/event-stream') return openEventStream(init?.signal);
  return new Response(null, { status: 404 });
});

/** An open SSE response that delivers nothing until the stream is aborted. */
function pendingEventStream(signal: AbortSignal | null | undefined) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader: () => ({ read: () => waitForAbort(signal) }),
    },
  } as unknown as Response;
}

function waitForAbort(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(signal?.reason ?? new Error('aborted'));
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  });
}

/** An SSE response that delivers `chunks` and then stays open until it is aborted. */
function chunkedEventStream(signal: AbortSignal | null | undefined, chunks: Uint8Array[]) {
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader: () => ({
        read: () => {
          const chunk = chunks[index++];
          return chunk ? Promise.resolve({ value: chunk, done: false }) : waitForAbort(signal);
        },
      }),
    },
  } as unknown as Response;
}

/** An SSE response that delivers one payload and then closes. */
function closingEventStream(payload: string) {
  const bytes = new TextEncoder().encode(payload);
  let delivered = false;
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader: () => ({
        read: () => {
          if (delivered) return Promise.resolve({ value: undefined, done: true });
          delivered = true;
          return Promise.resolve({ value: bytes, done: false });
        },
      }),
    },
  } as unknown as Response;
}

function secretStorage(stored?: string) {
  return {
    get: vi.fn(async (_key: string) => stored),
    store: vi.fn(async (_key: string, _value: string) => {}),
    delete: vi.fn(async () => {}),
    keys: vi.fn(async () => []),
    onDidChange: vi.fn(() => ({ dispose() {} })),
  };
}

const servers: OpenCodeServer[] = [];
function createServer(
  mode: 'local' | 'remote',
  options: { port?: number | 'auto'; secrets?: ReturnType<typeof secretStorage> } = {}
) {
  const server = new OpenCodeServer(
    options.port ?? 4096,
    mode,
    undefined,
    options.secrets as unknown as vscode.SecretStorage | undefined
  );
  servers.push(server);
  return server;
}

/** Fields of the OpenCode service registration that tests change. */
type Registration = { url?: string; pid?: number; version?: string; password?: string };

/** Writes the OpenCode service registration that the local mode reads. */
async function registerLocalService(overrides: Registration = {}) {
  const state = await mkdtemp(join(tmpdir(), 'opencode-server-service-'));
  onTestFinished(() => rm(state, { recursive: true, force: true }));
  vi.stubEnv('XDG_STATE_HOME', state);
  await mkdir(join(state, 'opencode'));
  const file = join(state, 'opencode', 'service.json');
  const write = (values: Registration) =>
    writeFile(
      file,
      JSON.stringify({
        url: `http://127.0.0.1:${SERVICE_PORT}`,
        pid: SERVICE_PID,
        version: '2.5.1',
        password: 'service-password',
        ...values,
      })
    );
  await write(overrides);
  return { write };
}

/** Runs a start whose supervision retries an unreachable server with timer delays. */
async function settleStart<T>(assertion: Promise<T>) {
  await vi.advanceTimersByTimeAsync(10_000);
  return assertion;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function statuses(server: OpenCodeServer) {
  const values: ServerStatus[] = [];
  server.on('status', (status: ServerStatus) => values.push(status));
  return values;
}

/** The transport's request function, replaced to answer snapshot reads. */
function replaceRequests(
  server: OpenCodeServer,
  request: (
    method: string,
    path: string,
    body?: unknown,
    options?: { directory?: string }
  ) => unknown
) {
  const transport = (server as unknown as { transport: { request: unknown } }).transport;
  const mock = vi.fn(async (...args: Parameters<typeof request>) => request(...args));
  transport.request = mock;
  return mock;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.clearAllMocks();
  endpoint = { version: '2.5.1', pid: SERVICE_PID };
  openEventStream = pendingEventStream;
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('OPENCODE_SERVER_PASSWORD', undefined);
  vi.stubEnv('OPENCODE_SERVER_USERNAME', undefined);
  mocks.inspectLocalServerAccount.mockResolvedValue(sameUser());
  mocks.isLoopbackPortRefusing.mockResolvedValue(false);
  mocks.vscode.window.showWarningMessage.mockReset().mockResolvedValue(undefined);
  mocks.vscode.window.showInputBox.mockReset().mockResolvedValue(undefined);
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.dispose()));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('OpenCodeServer event parsing', () => {
  it('parses each raw stream event once before notifying listeners', () => {
    const server = createServer('remote');
    const { transport } = server as unknown as {
      transport: { processSseChunk(chunk: string): void };
    };
    const raw = { id: 'evt_parse', type: 'server.connected', data: { text: 'ready' } };
    const received: unknown[][] = [];
    server.on('event', (...args: unknown[]) => received.push(args));
    parseServerEventMock.mockClear();

    transport.processSseChunk(`data: ${JSON.stringify(raw)}`);

    expect(parseServerEventMock).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    expect(received[0]![1]).toMatchObject({
      id: 'evt_parse',
      type: 'server.connected',
      properties: { text: 'ready' },
    });
  });

  it('parses a passthrough V2 event once while projecting it', () => {
    const server = createServer('remote');
    const { transport } = server as unknown as {
      transport: { processSseChunk(chunk: string): void };
    };
    const raw = { id: 'evt_todo', type: 'todo.updated', data: { sessionID: 's', todos: [] } };
    const received: unknown[][] = [];
    server.on('event', (...args: unknown[]) => received.push(args));
    parseServerEventMock.mockClear();

    transport.processSseChunk(`data: ${JSON.stringify(raw)}`);

    expect(parseServerEventMock).toHaveBeenCalledTimes(1);
    expect(received[0]![1]).toMatchObject({ type: 'todo.updated', properties: { sessionID: 's' } });
  });
});

describe('OpenCodeServer port validation', () => {
  it.each([0, -1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects the invalid runtime port %s',
    (port) => {
      expect(() => new OpenCodeServer(port, 'remote')).toThrow('opencode.server.port');
    }
  );

  it('uses port 4096 for the default remote endpoint', () => {
    expect(createServer('remote', { port: 'auto' }).url).toBe('http://127.0.0.1:4096');
  });
});

describe('remote OpenCode server', () => {
  it('connects to a healthy same-user server without prompting', async () => {
    const server = createServer('remote');
    const published = statuses(server);

    await expect(server.start()).resolves.toBe('http://127.0.0.1:4096');

    expect(server.status).toMatchObject({ state: 'running', url: 'http://127.0.0.1:4096' });
    expect(published[0]).toEqual({ state: 'starting' });
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(mocks.inspectLocalServerAccount).toHaveBeenCalledWith(4096);
    // A remote endpoint never shares this machine's files, even on loopback.
    expect(server.hasSharedLocalAccess).toBe(false);
    expect(server.isAttachOnly).toBe(true);
    await expect(server.localTerminalConnection()).rejects.toThrow(
      'Connect to a verified local OpenCode service first.'
    );
  });

  it.each([
    ['1.4.0', 'Unsupported OpenCode server version: 1.4.0. OpenCode V2 is required.'],
    ['2.0.5', 'OpenCode update required: the running server is 2.0.5.'],
  ])('refuses an unsupported %s server', async (version, message) => {
    endpoint.version = version;
    const server = createServer('remote');

    await expect(server.start()).rejects.toThrow(message);
    expect(server.status).toEqual({ state: 'error', message: expect.stringContaining(message) });
  });

  it('explains an unreachable endpoint without prompting', async () => {
    endpoint.unreachable = true;
    const secrets = secretStorage();
    const server = createServer('remote', { secrets });

    await settleStart(
      expect(server.start()).rejects.toThrow(
        'No OpenCode V2 server at http://127.0.0.1:4096. Start the server or check the forwarded port, then reconnect the extension.'
      )
    );
    // No answer can pass on its own, so supervision tried again before it showed the error.
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('OpenCode connection attempt failed and will be repeated')
    );
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(secrets.get).not.toHaveBeenCalled();
  });

  it('uses environment credentials without a prompt', async () => {
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'env-password');
    vi.stubEnv('OPENCODE_SERVER_USERNAME', 'env-user');
    endpoint.authorization = basic('env-password', 'env-user');
    const secrets = secretStorage();
    const server = createServer('remote', { secrets });

    await expect(server.start()).resolves.toBe(server.url);
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(secrets.get).not.toHaveBeenCalled();
  });
});

describe('remote OpenCode server credential prompts', () => {
  const authorization = basic(' password with spaces ', 'fixture-user');

  beforeEach(() => {
    endpoint.authorization = authorization;
  });

  it('shares one prompt across concurrent starts, verifies and saves credentials', async () => {
    const secrets = secretStorage();
    const server = createServer('remote', { port: 4097, secrets });
    mocks.vscode.window.showInputBox
      .mockResolvedValueOnce('fixture-user')
      .mockResolvedValueOnce(' password with spaces ');

    await expect(Promise.all([server.start(), server.start()])).resolves.toEqual([
      server.url,
      server.url,
    ]);

    expect(mocks.vscode.window.showInputBox).toHaveBeenCalledTimes(2);
    expect(mocks.vscode.window.showInputBox).toHaveBeenLastCalledWith(
      expect.objectContaining({ password: true, ignoreFocusOut: true })
    );
    expect(secrets.store).toHaveBeenCalledExactlyOnceWith(
      'opencode.opencode.serverCredentials:http://127.0.0.1:4097',
      JSON.stringify({ username: 'fixture-user', password: ' password with spaces ' })
    );
    const logs = JSON.stringify(mocks.logger.info.mock.calls);
    expect(logs).not.toContain(' password with spaces ');
    expect(logs).not.toContain(authorization);
  });

  it('reuses credentials from secret storage without prompting', async () => {
    const secrets = secretStorage(
      JSON.stringify({ username: 'fixture-user', password: ' password with spaces ' })
    );
    const server = createServer('remote', { port: 4097, secrets });

    await expect(server.start()).resolves.toBe(server.url);

    expect(secrets.get).toHaveBeenCalledWith(
      'opencode.opencode.serverCredentials:http://127.0.0.1:4097'
    );
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(secrets.store).not.toHaveBeenCalled();
    expect(mocks.logger.info).toHaveBeenCalledWith(
      'Using OpenCode server credentials from VS Code secret storage; password=*'
    );
  });

  it('replaces rejected saved credentials after verifying the new password', async () => {
    const secrets = secretStorage(
      JSON.stringify({ username: 'fixture-user', password: 'old-password' })
    );
    const server = createServer('remote', { port: 4097, secrets });
    mocks.vscode.window.showInputBox
      .mockResolvedValueOnce('fixture-user')
      .mockResolvedValueOnce(' password with spaces ');

    await expect(server.start()).resolves.toBe(server.url);

    expect(mocks.vscode.window.showInputBox).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ value: 'fixture-user' })
    );
    expect(secrets.store).toHaveBeenCalledOnce();
  });

  it.each(['username', 'password', 'rejected'])(
    'does not save credentials when the %s step fails',
    async (outcome) => {
      const secrets = secretStorage();
      const server = createServer('remote', { port: 4097, secrets });
      if (outcome !== 'username') {
        mocks.vscode.window.showInputBox
          .mockResolvedValueOnce('fixture-user')
          .mockResolvedValueOnce(outcome === 'rejected' ? 'wrong-password' : undefined);
      }

      await expect(server.start()).rejects.toThrow('authentication failed');

      expect(secrets.store).not.toHaveBeenCalled();
      expect(server.status.state).toBe('error');
    }
  );

  it('asks for credentials only when the server requires authentication', async () => {
    endpoint.authorization = undefined;
    endpoint.unreachable = true;
    const secrets = secretStorage();
    const server = createServer('remote', { port: 4097, secrets });

    await settleStart(expect(server.start()).rejects.toThrow('No OpenCode V2 server'));

    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(secrets.store).not.toHaveBeenCalled();
  });

  it('heals quietly with saved credentials once the server answers', async () => {
    endpoint.unreachable = true;
    const secrets = secretStorage(JSON.stringify({ username: 'saved', password: 'saved-pass' }));
    const server = createServer('remote', { secrets });
    await settleStart(expect(server.start()).rejects.toThrow('No OpenCode V2 server'));

    endpoint.unreachable = false;
    endpoint.authorization = basic('saved-pass', 'saved');
    // Unchanged evidence is retried after a wall-clock interval.
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 60_000);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    await vi.waitFor(() => expect(server.status.state).toBe('running'));
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
  });
});

describe('remote connection admission', () => {
  it('asks once before connecting to a listener of another OS user', async () => {
    const description = 'The listening process belongs to another OS user.';
    mocks.inspectLocalServerAccount.mockResolvedValue({
      kind: 'different-user',
      identity: 'foreign',
    });
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');

    await expect(server.start()).resolves.toBe(server.url);

    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(description),
      { modal: true },
      'Connect anyway'
    );
    expect(mocks.vscode.window.showWarningMessage.mock.calls[0]![0]).toContain(
      'Connect to OpenCode at http://127.0.0.1:4096?'
    );
    expect(server.isAttachOnly).toBe(true);
    expect(server.hasSharedLocalAccess).toBe(false);
  });

  it('asks once before connecting to a listener of an unverifiable account', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'unknown' });
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');

    await expect(server.start()).resolves.toBe(server.url);

    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        'The extension could not verify which OS user owns the listening process.'
      ),
      { modal: true },
      'Connect anyway'
    );
  });

  it('keeps requests blocked while consent is pending and after it is dismissed', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'different-user', identity: 'x' });
    const answer = deferred<string | undefined>();
    mocks.vscode.window.showWarningMessage.mockImplementation(() => answer.promise);
    const server = createServer('remote');

    const start = expect(server.start()).rejects.toThrow(
      'OpenCode connection cancelled; the existing server was left untouched'
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    fetchMock.mockClear();
    const deletion = expect(server.request('DELETE', '/session/foreign')).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).not.toHaveBeenCalled();

    answer.resolve(undefined);
    await Promise.all([start, deletion]);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(server.status).toEqual({
      state: 'error',
      message: 'OpenCode connection cancelled; the existing server was left untouched',
    });
  });

  /** Ends the event stream and publishes the outage, as a failed stream does. */
  function loseConnection(server: OpenCodeServer) {
    const internals = server as unknown as {
      transport: { stopEventStream(): void };
      setStatus(status: ServerStatus): void;
      recovery: { healLostConnection(): void };
    };
    internals.transport.stopEventStream();
    internals.setStatus({ state: 'error', message: 'OpenCode event stream ended' });
    internals.recovery.healLostConnection();
  }

  it('keeps an earlier remote consent for quiet healing after a lost connection', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({
      kind: 'different-user',
      identity: 'foreign',
    });
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');
    await server.start();
    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();

    loseConnection(server);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    expect(mocks.isLoopbackPortRefusing).toHaveBeenCalledWith(4096);
    expect(server.status.state).toBe('running');
    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();
  });

  it('does not quietly reuse consent for an unverifiable listener', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'unknown' });
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');
    await server.start();
    mocks.vscode.window.showWarningMessage.mockClear();

    loseConnection(server);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    // That consent covered one connection; Reconnect asks again.
    expect(server.status.state).toBe('error');
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('keeps a remote consent when the listener disappears and returns', async () => {
    const foreign: LocalServerAccount = { kind: 'different-user', identity: 'foreign' };
    mocks.inspectLocalServerAccount.mockResolvedValue(foreign);
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');
    await server.start();
    mocks.vscode.window.showWarningMessage.mockClear();

    // The stream reconnect inspects the port and finds no listener there.
    mocks.inspectLocalServerAccount.mockRejectedValue(new ServerNotListeningError('closed'));
    const internals = server as unknown as {
      transport: { options: { authorizeConnection(reconnect: boolean): Promise<unknown> } };
    };
    await expect(internals.transport.options.authorizeConnection(true)).rejects.toThrow('closed');
    expect(server.status.state).toBe('error');

    mocks.inspectLocalServerAccount.mockResolvedValue(foreign);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    await vi.waitFor(() => expect(server.status.state).toBe('running'));
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('asks again once on an explicit reconnect to a foreign listener', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'different-user', identity: 'x' });
    mocks.vscode.window.showWarningMessage.mockResolvedValue('Connect anyway');
    const server = createServer('remote');
    await server.start();
    mocks.vscode.window.showWarningMessage.mockClear();

    await expect(server.restart()).resolves.toBe(server.url);
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();
  });

  it('does not prompt during quiet healing without an earlier consent', async () => {
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'different-user', identity: 'x' });
    const server = createServer('remote');
    await expect(server.start()).rejects.toThrow('OpenCode connection cancelled');
    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 2);

    expect(mocks.isLoopbackPortRefusing).toHaveBeenCalled();
    expect(mocks.vscode.window.showWarningMessage).toHaveBeenCalledOnce();
    expect(server.status.state).toBe('error');
  });
});

describe('local OpenCode service', () => {
  it('attaches to the verified registration with its credentials', async () => {
    await registerLocalService();
    endpoint.authorization = basic('service-password');
    const server = createServer('local');

    await expect(server.start()).resolves.toBe(`http://127.0.0.1:${SERVICE_PORT}`);

    expect(server.status.state).toBe('running');
    expect(server.connectedProcessId).toBe(SERVICE_PID);
    expect(server.hasSharedLocalAccess).toBe(true);
    expect(server.isAttachOnly).toBe(false);
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    await expect(server.localTerminalConnection()).resolves.toEqual({
      url: `http://127.0.0.1:${SERVICE_PORT}`,
      password: 'service-password',
    });
    const info = await server.readServerInfo({ includeActiveAgentCount: false });
    expect(info).toMatchObject({ mode: 'local', port: SERVICE_PORT, processId: SERVICE_PID });
  });

  it.each([
    ['a different PID', { pid: SERVICE_PID + 1 }],
    ['a different version', { version: '2.6.0' }],
  ])('refuses a health response from %s than the registration', async (_name, answer) => {
    await registerLocalService();
    Object.assign(endpoint, answer);
    const server = createServer('local');

    await expect(server.start()).rejects.toThrow(
      'Verify the local OpenCode V2 service and reconnect the extension.'
    );
    expect(server.hasSharedLocalAccess).toBe(false);
  });

  it('verifies the listener again for the first event stream', async () => {
    await registerLocalService();
    const server = createServer('local');
    await server.start();

    await vi.waitFor(() =>
      expect(mocks.inspectLocalServerAccount.mock.calls.length).toBeGreaterThanOrEqual(3)
    );
    expect(server.status.state).toBe('running');
  });

  it('does not probe the port for About without a verified registration', async () => {
    vi.stubEnv('XDG_STATE_HOME', await mkdtemp(join(tmpdir(), 'opencode-server-empty-')));
    vi.stubEnv('OPENCODE_SERVER_PASSWORD', 'env-password');
    const server = createServer('local');

    const info = await server.readServerInfo({ includeActiveAgentCount: false });

    expect(info.health.healthy).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not probe or prompt when the registration cannot be verified', async () => {
    await registerLocalService();
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'unknown' });
    const secrets = secretStorage();
    const server = createServer('local', { secrets });

    await expect(server.start()).rejects.toThrow('No verified local OpenCode V2 service');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(mocks.vscode.window.showInputBox).not.toHaveBeenCalled();
    expect(server.hasSharedLocalAccess).toBe(false);
    expect(server.isAttachOnly).toBe(true);
  });

  it('does not ask for consent when the registered listener changes during connection', async () => {
    await registerLocalService();
    mocks.inspectLocalServerAccount
      .mockResolvedValueOnce(sameUser())
      .mockResolvedValue({ kind: 'same-user', pid: SERVICE_PID, identity: 'replacement' });
    const server = createServer('local');

    await expect(server.start()).rejects.toThrow('registered local OpenCode listener could not');

    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('loses shared access and the terminal connection when the listener changes', async () => {
    await registerLocalService();
    const server = createServer('local');
    await server.start();
    expect(server.hasSharedLocalAccess).toBe(true);

    mocks.inspectLocalServerAccount.mockResolvedValue(sameUser(SERVICE_PID + 7));

    await expect(server.localTerminalConnection()).rejects.toThrow();
    expect(server.hasSharedLocalAccess).toBe(false);
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('reattaches after the service restarts with a new registration', async () => {
    const service = await registerLocalService();
    const server = createServer('local');
    await server.start();
    const inspections = mocks.inspectLocalServerAccount.mock.calls.length;

    endpoint.unreachable = true;
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'unknown' });
    const internals = server as unknown as {
      setStatus(status: ServerStatus): void;
      recovery: { healLostConnection(): void };
    };
    internals.setStatus({ state: 'error', message: 'OpenCode event stream ended' });
    internals.recovery.healLostConnection();
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    // The registration is read from disk; its listener cannot be verified yet.
    await vi.waitFor(() =>
      expect(mocks.inspectLocalServerAccount).toHaveBeenCalledTimes(inspections + 1)
    );
    expect(server.status).toEqual({ state: 'error', message: 'OpenCode event stream ended' });

    const replacementPid = SERVICE_PID + 1;
    await service.write({ pid: replacementPid, url: 'http://127.0.0.1:43124' });
    endpoint = { version: '2.5.1', pid: replacementPid };
    mocks.inspectLocalServerAccount.mockResolvedValue(sameUser(replacementPid));
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    await vi.waitFor(() => expect(server.status.state).toBe('running'));
    expect(server.url).toBe('http://127.0.0.1:43124');
    expect(server.hasSharedLocalAccess).toBe(true);
    expect(mocks.vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });
});

describe('OpenCodeServer reconnect and dispose', () => {
  it('replaces a running connection on an explicit reconnect', async () => {
    const server = createServer('remote');
    await server.start();
    const published = statuses(server);
    fetchMock.mockClear();

    await expect(server.restart()).resolves.toBe(server.url);

    expect(published[0]).toEqual({ state: 'starting' });
    expect(published.slice(1).every((status) => status.state === 'running')).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:4096/api/info', expect.anything());
    expect(server.connectionGeneration).toBe(2);
  });

  it('cancels a start in progress and leaves the server stopped', async () => {
    const answer = deferred<string | undefined>();
    mocks.inspectLocalServerAccount.mockResolvedValue({ kind: 'unknown' });
    mocks.vscode.window.showWarningMessage.mockImplementation(() => answer.promise);
    const server = createServer('remote');
    const start = server.start();
    const rejected = expect(start).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    const dispose = server.dispose();
    answer.resolve('Connect anyway');
    await Promise.all([rejected, dispose]);

    expect(server.status).toEqual({ state: 'stopped' });
    await expect(server.request('GET', '/session')).rejects.toThrow(
      'OpenCode server is not accepting requests while stopping'
    );
  });

  it('stops healing after dispose', async () => {
    endpoint.unreachable = true;
    const server = createServer('remote');
    await settleStart(expect(server.start()).rejects.toThrow('No OpenCode V2 server'));
    mocks.isLoopbackPortRefusing.mockClear();

    await server.dispose();
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 3);

    expect(mocks.isLoopbackPortRefusing).not.toHaveBeenCalled();
  });
});

describe('OpenCodeServer blocking sessions', () => {
  it('counts unique busy, retrying, questioned, permission, and observed sessions', async () => {
    const server = createServer('remote');
    const request = replaceRequests(server, (_method, path) => {
      if (path === '/api/debug/location') return [];
      if (path === '/session/status')
        return {
          'session-1': { type: 'busy' },
          'session-5': { type: 'retry' },
          idle: { type: 'idle' },
        };
      if (path === '/question') return [{ sessionID: 'session-2' }];
      if (path === '/permission') return [{ info: { sessionId: 'session-3' } }];
      throw new Error(`Unexpected request: ${path}`);
    });
    const { transport } = server as unknown as {
      transport: { getPendingAttentionSessionIDs: () => string[] };
    };
    transport.getPendingAttentionSessionIDs = () => ['session-1', 'session-4'];

    await expect(server.countBlockingSessions()).resolves.toBe(5);
    expect(request).toHaveBeenCalledWith('GET', '/session/status', undefined, { unscoped: true });
    expect(request).toHaveBeenCalledWith('GET', '/question', undefined, { unscoped: true });
    expect(request).toHaveBeenCalledWith('GET', '/permission', undefined, { unscoped: true });
  });

  it('includes sessions in loaded nested locations', async () => {
    const server = createServer('remote');
    const nested = '/repo/packages/app';
    replaceRequests(server, (_method, path, _body, options) => {
      if (path === '/api/debug/location') return [{ directory: nested }, { directory: nested }];
      if (path === '/session/status')
        return options?.directory === nested ? { nested: { type: 'busy' } } : {};
      if (path === '/question' || path === '/permission') return [];
      throw new Error(`Unexpected request: ${path}`);
    });

    await expect(server.countBlockingSessions()).resolves.toBe(1);
  });

  it.each([
    ['/session/status', { 'session-1': { state: 'busy' } }, 'session status'],
    ['/question', [{}], 'pending question'],
    ['/permission', [{}], 'pending permission'],
    ['/api/debug/location', [{ directory: 42 }], 'loaded location list'],
  ])('fails closed for a malformed %s response', async (malformedPath, malformed, message) => {
    const server = createServer('remote');
    replaceRequests(server, (_method, path) => {
      if (path === malformedPath) return malformed;
      if (path === '/session/status') return {};
      return [];
    });

    await expect(server.countBlockingSessions()).rejects.toThrow(`invalid ${message}`);
  });

  it('does not read the session history', async () => {
    const server = createServer('remote');
    const request = replaceRequests(server, (_method, path) =>
      path === '/session/status' ? {} : []
    );

    await expect(server.countBlockingSessions()).resolves.toBe(0);
    expect(request.mock.calls.some(([, path]) => path.includes('/experimental/session'))).toBe(
      false
    );
  });

  it('stops reading after cancellation', async () => {
    const server = createServer('remote');
    const controller = new AbortController();
    const request = replaceRequests(server, (_method, path) => {
      controller.abort(new Error('refresh superseded'));
      return path === '/session/status' ? {} : [];
    });

    await expect(server.countBlockingSessions(controller.signal)).rejects.toThrow(
      'refresh superseded'
    );
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe('OpenCodeServer event stream', () => {
  /** A connected server and the transport whose stream the tests restart. */
  async function connected() {
    const server = createServer('remote');
    await server.start();
    const { transport } = server as unknown as {
      transport: { startEventStream(): Promise<void>; stopEventStream(): void };
    };
    return { server, transport };
  }

  function streamRequests() {
    return fetchMock.mock.calls.filter(
      ([, init]) => new Headers(init?.headers).get('Accept') === 'text/event-stream'
    );
  }

  it('does not abort a healthy stream after the connect timeout passes', async () => {
    const { transport } = await connected();
    let requestSignal: AbortSignal | null | undefined;
    openEventStream = (signal) => {
      requestSignal = signal;
      return pendingEventStream(signal);
    };

    const stream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(0);
    expect(requestSignal).toBeDefined();

    await vi.advanceTimersByTimeAsync(10_001);
    expect(requestSignal?.aborted).toBe(false);

    transport.stopEventStream();
    await stream;
  });

  it('reconnects when the event stream goes idle', async () => {
    const { server, transport } = await connected();
    const published = statuses(server);
    const stream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(0);
    fetchMock.mockClear();

    await vi.advanceTimersByTimeAsync(45_000);
    await stream;

    expect(published).toContainEqual({
      state: 'running',
      url: server.url,
      eventStream: 'degraded',
    });
    expect(streamRequests()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(streamRequests()).toHaveLength(1);
  });

  it('does not reconnect an event stream after dispose starts', async () => {
    const { server, transport } = await connected();
    const stream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(45_000);
    await stream;
    fetchMock.mockClear();

    const dispose = server.dispose();
    await vi.advanceTimersByTimeAsync(1_500);
    await dispose;

    expect(streamRequests()).toHaveLength(0);
  });

  it('reconnects when the event stream buffer exceeds the safety limit', async () => {
    const { server, transport } = await connected();
    const published = statuses(server);
    const oversized = new TextEncoder().encode('x'.repeat(8_000_001));
    openEventStream = (signal) => chunkedEventStream(signal, [oversized]);

    await transport.startEventStream();
    fetchMock.mockClear();
    openEventStream = pendingEventStream;

    expect(published).toContainEqual({
      state: 'running',
      url: server.url,
      eventStream: 'degraded',
    });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(streamRequests()).toHaveLength(1);
  });

  it('accepts large OpenCode sync events without reconnecting', async () => {
    const { server, transport } = await connected();
    const events: unknown[] = [];
    server.on('event', (event: unknown) => events.push(event));
    const published = statuses(server);
    const payload = JSON.stringify({
      type: 'server.connected',
      data: { content: 'x'.repeat(2_500_000) },
    });
    const encoded = new TextEncoder().encode(`data: ${payload}\n\n`);
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < encoded.length; offset += 64_000)
      chunks.push(encoded.subarray(offset, offset + 64_000));
    openEventStream = (signal) => chunkedEventStream(signal, chunks);

    const stream = transport.startEventStream();
    await vi.waitFor(() => expect(events).toHaveLength(1));

    expect(events[0]).toMatchObject({ type: 'server.connected' });
    expect(
      published.some((status) => status.state === 'running' && status.eventStream === 'degraded')
    ).toBe(false);
    transport.stopEventStream();
    await stream;
  });

  it('drops oversized SSE payloads before parsing them', async () => {
    const { server, transport } = await connected();
    const events: unknown[] = [];
    server.on('event', (event: unknown) => events.push(event));
    parseServerEventMock.mockClear();
    openEventStream = () => closingEventStream(`data: {"type":"${'x'.repeat(8_000_001)}"}\n\n`);

    await transport.startEventStream();

    expect(events).toEqual([]);
    expect(parseServerEventMock).not.toHaveBeenCalled();
    expect(mocks.logger.warn).toHaveBeenCalledWith(
      'Ignoring oversized event stream payload (8000012 chars > 8000000)'
    );
  });

  it('ignores stale stream events after a newer stream replaces them', async () => {
    const { server, transport } = await connected();
    const events: unknown[] = [];
    server.on('event', (event: unknown) => events.push(event));
    const release = deferred<void>();
    let first = true;
    openEventStream = (signal) => {
      if (!first) return pendingEventStream(signal);
      first = false;
      let delivered = false;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: {
          getReader: () => ({
            read: async () => {
              if (delivered) return waitForAbort(signal);
              delivered = true;
              await release.promise;
              return {
                value: new TextEncoder().encode('data: {"type":"session.created"}\n\n'),
                done: false,
              };
            },
          }),
        },
      } as unknown as Response;
    };

    const firstStream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(0);
    const secondStream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(0);
    release.resolve();
    await firstStream;

    expect(events).toEqual([]);
    transport.stopEventStream();
    await secondStream;
  });
});
