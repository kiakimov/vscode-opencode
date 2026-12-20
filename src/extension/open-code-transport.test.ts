/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/require-safety-comment-for-type-assertion -- These transport tests deliberately model malformed HTTP values, stream readers, and module-boundary logging. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';

const { warnMock, updateEventStreamStateMock, emitEventMock } = vi.hoisted(() => ({
  warnMock: vi.fn(),
  updateEventStreamStateMock: vi.fn(),
  emitEventMock: vi.fn(),
}));

vi.mock('./logger', () => ({
  logger: {
    info: vi.fn(),
    warn: warnMock,
    error: vi.fn(),
  },
}));

vi.mock('./util/opencode-request', () => ({
  getOpenCodeDirectoryHeaders: vi.fn(() => ({})),
  scopeOpenCodeRequest: vi.fn((baseUrl: string, path: string, directory?: string) => {
    const url = new URL(path, baseUrl);
    if (directory && !url.pathname.startsWith('/global/')) {
      url.searchParams.set('directory', directory);
      if (url.pathname.startsWith('/api/')) {
        url.searchParams.set('location[directory]', directory);
      }
    }
    return { url: url.toString(), directory };
  }),
}));

import { OpenCodeTransport } from './open-code-transport';
import { ProcessInspectionTimeoutError } from './process-inspection-error';
import * as serverUtils from './server-utils';
import { diagnosticTimeline } from './diagnostics';
import { getOpenCodeDirectoryHeaders, scopeOpenCodeRequest } from './util/opencode-request';

describe('server process identity from health', () => {
  it('requests client MCP tickets with verified HTTP headers scoped to the directory', async () => {
    const transport = createTransport({ getAuthorization: () => 'Bearer fixture' });
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/info') return Response.json({ version: '2.5.1', pid: 1234 });
      if (url.pathname !== '/api/experimental/client-mcp/token')
        return new Response('', { status: 404 });
      expect(url.searchParams.get('location[directory]')).toBe('/repo');
      expect(url.searchParams.get('name')).toBe('vscode');
      const headers = new Headers(init?.headers);
      expect(headers.get('x-opencode-ticket')).toBe('1');
      expect(headers.get('authorization')).toBe('Bearer fixture');
      return Response.json({ data: { ticket: 'single-use' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    await transport.readHealthInfo();
    expect(transport.supportsEditorMcp).toBe(true);
    await expect(
      transport.request('POST', '/api/experimental/client-mcp/token?name=vscode', undefined, {
        directory: '/repo',
      })
    ).resolves.toEqual({ data: { ticket: 'single-use' } });
  });
  it('retains a validated API PID only for the healthy endpoint', async () => {
    let url = 'http://localhost:4096';
    const transport = createTransport({ getUrl: () => url });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      return path === '/api/info'
        ? Response.json({ version: '2.0.21', pid: 1234 })
        : new Response('', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: true, version: '2.0.21' });
    expect(transport.serverPid).toBe(1234);
    url = 'http://localhost:5096';
    expect(transport.serverPid).toBeNull();
    fetchMock.mockImplementation(async () => new Response('', { status: 503 }));
    await transport.readHealthInfo();
    expect(transport.serverPid).toBeNull();
  });

  it.each([0, -1, 1.5, '1234', null])('does not expose an invalid API PID %s', async (pid) => {
    const transport = createTransport();
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) =>
        new URL(String(input)).pathname === '/api/info'
          ? Response.json({ version: '2.0.21', pid, ready: true })
          : new Response('', { status: 404 })
      )
    );
    await transport.readHealthInfo();
    expect(transport.serverPid).toBeNull();
  });
});

function createTransport(
  options: Partial<ConstructorParameters<typeof OpenCodeTransport>[0]> = {}
) {
  return new OpenCodeTransport({
    getUrl: () => 'http://localhost:4096',
    getWorkspaceCwd: () => undefined,
    getStatus: () => ({ state: 'running', url: 'http://localhost:4096', eventStream: 'healthy' }),
    isDisposing: () => false,
    updateEventStreamState: updateEventStreamStateMock,
    emitEvent: emitEventMock,
    ...options,
  });
}

function createPendingEventResponse(signal: AbortSignal) {
  return {
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          read: () =>
            new Promise<never>((_, reject) => {
              signal.addEventListener(
                'abort',
                () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
                { once: true }
              );
            }),
        };
      },
    },
  } as unknown as Response;
}

function createEventResponse(signal: AbortSignal, payload: unknown) {
  let delivered = false;
  return {
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          read: () => {
            if (!delivered) {
              delivered = true;
              return Promise.resolve({
                value: new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`),
                done: false,
              });
            }
            return new Promise<never>((_, reject) => {
              signal.addEventListener(
                'abort',
                () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
                { once: true }
              );
            });
          },
        };
      },
    },
  } as unknown as Response;
}

function createDelayedEventResponse(signal: AbortSignal, payload: unknown, delayMs: number) {
  let delivered = false;
  return {
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          read: () => {
            if (!delivered) {
              delivered = true;
              return new Promise<{ value: Uint8Array; done: false }>((resolve) => {
                setTimeout(
                  () =>
                    resolve({
                      value: new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`),
                      done: false,
                    }),
                  delayMs
                );
              });
            }
            return new Promise<never>((_, reject) => {
              signal.addEventListener(
                'abort',
                () => reject(signal.reason instanceof Error ? signal.reason : new Error('aborted')),
                { once: true }
              );
            });
          },
        };
      },
    },
  } as unknown as Response;
}

function createClosedEventResponse() {
  return {
    ok: true,
    headers: new Headers({ 'content-type': 'text/event-stream' }),
    body: {
      getReader() {
        return {
          read: () => Promise.resolve({ value: undefined, done: true }),
        };
      },
    },
  } as unknown as Response;
}

describe('transport connection admission', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
  it('reuses only the existing admission window across a v2 request', async () => {
    const authorizeConnection = vi.fn(async () => ({ expiresAt: Date.now() + 1000 }));
    const transport = createTransport({ authorizeConnection });
    vi.mocked(fetch).mockResolvedValue(Response.json({ data: [] }));
    await transport.request('GET', '/api/example');
    expect(authorizeConnection).toHaveBeenCalledOnce();
    await transport.request('GET', '/api/example');
    expect(authorizeConnection).toHaveBeenCalledTimes(2);
  });

  it('shares admission across adapter wire requests without extending its expiry', async () => {
    vi.useFakeTimers();
    const authorizeConnection = vi.fn(async () => ({ expiresAt: Date.now() + 1000 }));
    const transport = createTransport({ authorizeConnection });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ data: [] }));
    await transport.request('GET', '/provider/auth');
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(authorizeConnection).toHaveBeenCalledOnce();

    vi.mocked(fetch).mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 1001);
      return Response.json({ data: [] });
    });
    await transport.request('GET', '/provider/auth');
    expect(authorizeConnection).toHaveBeenCalledTimes(3);
  });

  it('blocks subsequent adapter traffic when expired verification detects a replacement', async () => {
    vi.useFakeTimers();
    const authorizeConnection = vi
      .fn()
      .mockResolvedValueOnce({ expiresAt: Date.now() + 1000 })
      .mockRejectedValue(new Error('listener changed'));
    const transport = createTransport({ authorizeConnection });
    vi.mocked(fetch).mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 1001);
      return Response.json({ data: [] });
    });
    await expect(transport.request('GET', '/provider/auth')).rejects.toThrow('listener changed');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('does not restart an admission window after a slow verification', async () => {
    const authorizeConnection = vi.fn(async () => ({ expiresAt: Date.now() - 1 }));
    const transport = createTransport({ authorizeConnection });
    vi.mocked(fetch).mockImplementation(async () => Response.json({ data: [] }));
    await transport.request('GET', '/api/example');
    expect(authorizeConnection).toHaveBeenCalledTimes(2);
  });

  it('tracks and drains a cancelled v2 request waiting for admission', async () => {
    let approve!: () => void;
    const admission = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const transport = createTransport({ authorizeConnection: () => admission });
    const request = transport.request('DELETE', '/session/blocked');
    const rejected = expect(request).rejects.toThrow();
    transport.abortRequests();
    let drained = false;
    const drain = transport.waitForRequestsToSettle().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    approve();
    await Promise.all([rejected, drain]);
    expect(drained).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps retrying fresh SSE admission after timeouts without sending unverified traffic', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const authorizeConnection = vi
      .fn()
      .mockRejectedValueOnce(new ProcessInspectionTimeoutError('lsof timed out'))
      .mockRejectedValueOnce(new ProcessInspectionTimeoutError('lsof timed out'))
      .mockResolvedValue(undefined);
    const transport = createTransport({ authorizeConnection });
    vi.mocked(fetch).mockImplementation(async (_input, init) =>
      createPendingEventResponse(init!.signal!)
    );
    await transport.startEventStream();
    expect(fetch).not.toHaveBeenCalled();
    expect(updateEventStreamStateMock).toHaveBeenCalledWith('degraded');
    await vi.advanceTimersByTimeAsync(1000);
    expect(authorizeConnection).toHaveBeenCalledTimes(2);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(authorizeConnection).toHaveBeenCalledTimes(3);
    expect(fetch).toHaveBeenCalledOnce();
    expect(updateEventStreamStateMock).toHaveBeenLastCalledWith('healthy');
    transport.stopEventStream();
  });

  it.each(['stop', 'endpoint', 'dispose'] as const)(
    'does not retry timed-out SSE admission after %s',
    async (change) => {
      vi.useFakeTimers();
      let url = 'http://localhost:4096';
      let disposing = false;
      const authorizeConnection = vi
        .fn()
        .mockRejectedValue(new ProcessInspectionTimeoutError('lsof timed out'));
      const transport = createTransport({
        authorizeConnection,
        getUrl: () => url,
        isDisposing: () => disposing,
      });
      await transport.startEventStream();
      if (change === 'stop') transport.stopEventStream();
      if (change === 'endpoint') url = 'http://localhost:5096';
      if (change === 'dispose') disposing = true;
      await vi.advanceTimersByTimeAsync(2000);
      expect(authorizeConnection).toHaveBeenCalledOnce();
      expect(fetch).not.toHaveBeenCalled();
      transport.stopEventStream();
    }
  );

  it('does not open or retry SSE after stopping during pending admission', async () => {
    vi.useFakeTimers();
    let reject!: (error: Error) => void;
    const authorizeConnection = vi.fn(
      () =>
        new Promise<void>((_resolve, rejectPromise) => {
          reject = rejectPromise;
        })
    );
    const transport = createTransport({ authorizeConnection });
    const stream = transport.startEventStream();
    transport.stopEventStream();
    reject(new ProcessInspectionTimeoutError('lsof timed out'));
    await stream;
    await vi.advanceTimersByTimeAsync(2000);
    expect(authorizeConnection).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    expect(updateEventStreamStateMock).not.toHaveBeenCalled();
  });

  it.each(['stop', 'endpoint', 'dispose'] as const)(
    'does not open SSE when pending admission succeeds after %s',
    async (change) => {
      let approve!: () => void;
      let url = 'http://localhost:4096';
      let disposing = false;
      const transport = createTransport({
        authorizeConnection: () =>
          new Promise<void>((resolve) => {
            approve = resolve;
          }),
        getUrl: () => url,
        isDisposing: () => disposing,
      });
      const stream = transport.startEventStream();
      if (change === 'stop') transport.stopEventStream();
      if (change === 'endpoint') url = 'http://localhost:5096';
      if (change === 'dispose') disposing = true;
      approve();
      await stream;
      expect(fetch).not.toHaveBeenCalled();
      expect(updateEventStreamStateMock).not.toHaveBeenCalled();
    }
  );

  it('does not retry SSE admission refused for a changed listener', async () => {
    vi.useFakeTimers();
    const authorizeConnection = vi.fn().mockRejectedValue(new Error('listener changed'));
    const transport = createTransport({ authorizeConnection });
    await expect(transport.startEventStream()).rejects.toThrow('listener changed');
    await vi.advanceTimersByTimeAsync(2000);
    expect(authorizeConnection).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never transfers a pending request to a changed endpoint', async () => {
    let approve!: () => void;
    let url = 'http://localhost:4096';
    const admission = new Promise<void>((resolve) => {
      approve = resolve;
    });
    const transport = createTransport({ getUrl: () => url, authorizeConnection: () => admission });
    const rejected = expect(transport.request('POST', '/session')).rejects.toThrow(
      'endpoint changed'
    );
    url = 'http://localhost:50000';
    approve();
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  diagnosticTimeline.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('credential recovery', () => {
  it('shares refresh across REST, health, and event-stream authentication failures', async () => {
    let authorization = 'Basic old-fixture';
    let finishRefresh!: () => void;
    const refreshAuthorization = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = () => {
            authorization = 'Basic new-fixture';
            resolve();
          };
        })
    );
    const transport = createTransport({
      getAuthorization: () => authorization,
      refreshAuthorization,
    });
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (new Headers(init?.headers).get('Authorization') !== 'Basic new-fixture')
        return new Response(null, { status: 401 });
      const path = new URL(String(input)).pathname;
      if (path === '/api/event') return createPendingEventResponse(init!.signal!);
      if (path === '/api/info') return Response.json({ pid: 1234, version: '2.0.31' });
      return Response.json({
        data: {
          id: 'created-session',
          location: { directory: '/repo' },
          time: { created: 1, updated: 1 },
        },
      });
    });
    const request = transport.request('POST', '/session', { title: 'Fixture' });
    const health = transport.readHealthInfo();
    const stream = transport.startEventStream();
    try {
      await vi.waitFor(() => expect(refreshAuthorization).toHaveBeenCalledOnce());
      expect(fetchMock).toHaveBeenCalledTimes(3);
      finishRefresh();
      await expect(request).resolves.toMatchObject({ id: 'created-session' });
      await expect(health).resolves.toEqual({ healthy: true, version: '2.0.31' });
      await vi.waitFor(() => expect(updateEventStreamStateMock).toHaveBeenCalledWith('healthy'));
      expect(fetchMock).toHaveBeenCalledTimes(6);
      const sends = fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST');
      expect(sends).toHaveLength(2);
      expect(sends[1]?.[1]?.body).toBe(JSON.stringify({ title: 'Fixture' }));
      expect(sends[1]?.[1]?.signal).toBe(sends[0]?.[1]?.signal);
      expect(new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe(
        'Basic new-fixture'
      );
    } finally {
      transport.stopEventStream();
      await stream;
    }
  });

  it.each([false, true])(
    'bounds retries when refreshed credentials remain rejected: %s',
    async (changed) => {
      let authorization = 'Basic old-fixture';
      const refreshAuthorization = vi.fn(async () => {
        if (changed) authorization = 'Basic rejected-fixture';
      });
      const transport = createTransport({
        getAuthorization: () => authorization,
        refreshAuthorization,
      });
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValue(new Response(null, { status: 401 }));

      await expect(transport.request('GET', '/session')).rejects.toThrow('401');

      expect(refreshAuthorization).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledTimes(changed ? 2 : 1);
    }
  );

  it('settles cancellation while credential discovery is still pending', async () => {
    let finishRefresh!: () => void;
    const refreshAuthorization = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        })
    );
    const transport = createTransport({ refreshAuthorization });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));
    const request = transport.request('POST', '/session', {});
    const rejected = expect(request).rejects.toThrow();
    await vi.waitFor(() => expect(refreshAuthorization).toHaveBeenCalledOnce());

    transport.abortRequests();
    await rejected;
    await transport.waitForRequestsToSettle();
    finishRefresh();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('does not send refreshed credentials to a previous server endpoint', async () => {
    let url = 'http://localhost:4096';
    let authorization = 'Basic old-fixture';
    const transport = createTransport({
      getUrl: () => url,
      getAuthorization: () => authorization,
      refreshAuthorization: async () => {
        url = 'http://localhost:4097';
        authorization = 'Basic other-fixture';
      },
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(null, { status: 401 }));

    await expect(transport.request('GET', '/session')).rejects.toThrow('401');
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});

describe('OpenCode version admission', () => {
  it('rejects an unsupported major version with a V2 requirement', async () => {
    const transport = createTransport();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
      String(url).endsWith('/api/info')
        ? Response.json({ ready: true, version: '3.0.0' })
        : new Response(null, { status: 404 })
    );
    expect(await transport.readHealthInfo()).toEqual({ healthy: false });
    expect(transport.healthError).toContain('OpenCode V2 is required');
  });
});

describe('AI test server isolation', () => {
  beforeEach(() =>
    vi.stubEnv('VARRO_TEST_STATE_ROOT', resolvePath('artifacts/ai-test-data/transport-state'))
  );
  it('blocks metadata mutations, health checks, and event connections to an unverified server', async () => {
    vi.stubEnv('VARRO_TEST_SERVER_URL', 'http://127.0.0.1:49999');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const transport = createTransport();
    await expect(
      transport.request('PATCH', '/session/production', { permission: [] })
    ).rejects.toThrow('AI test transport refused unverified server');
    expect(await transport.readHealthInfo()).toEqual({ healthy: false });
    await expect(transport.startEventStream()).rejects.toThrow(
      'AI test transport refused unverified server'
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects absolute request URLs even when the configured server is verified', async () => {
    vi.stubEnv('VARRO_TEST_SERVER_URL', 'http://localhost:4096');
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    await expect(
      createTransport().request('PATCH', 'http://127.0.0.1:4097/session/production', {})
    ).rejects.toThrow('outside its verified server');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

const HOST_PLATFORM = process.platform;

function stubPlatform(platform: NodeJS.Platform) {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  });
}

describe('OpenCodeTransport request timeouts', () => {
  it.each(['\n\n', '\r\n\r\n', '\r\r', '\r\n\n', '\n\r\n'])(
    'preserves fragmented events and split %j delimiters',
    async (delimiter) => {
      const transport = createTransport();
      const events = [
        { type: 'server.connected', properties: { text: 'x'.repeat(32_768) } },
        { type: 'server.connected', properties: { text: 'second' } },
      ];
      const wire = events
        .map(
          (event) =>
            `data: ${JSON.stringify({ type: event.type, data: event.properties })}${delimiter}`
        )
        .join('');
      const scan = vi.spyOn(serverUtils, 'findSseChunkBoundary');
      // The first 28 KiB arrive at once. The rest, with every delimiter, arrive one character at a
      // time, so each read lands on a buffer that is already large.
      let offset = 28 * 1024;
      let first = true;
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: {
            getReader: () => ({
              read: async () => {
                if (first) {
                  first = false;
                  return { done: false, value: new TextEncoder().encode(wire.slice(0, offset)) };
                }
                return offset < wire.length
                  ? { done: false, value: new TextEncoder().encode(wire.slice(offset, ++offset)) }
                  : { done: true, value: undefined };
              },
            }),
          },
        }))
      );
      try {
        await transport.startEventStream();
        expect(emitEventMock.mock.calls.map(([event]) => event)).toEqual(events);
        const scannedCharacters = scan.mock.calls.reduce(
          (total, [buffer, start]) => total + buffer.length - start,
          0
        );
        expect(scannedCharacters).toBeLessThanOrEqual(wire.length * 4);
      } finally {
        transport.stopEventStream();
        vi.unstubAllGlobals();
      }
    }
  );

  it.each([false, true])(
    'yields between buffered SSE chunks and honors cancellation (stop=%s)',
    async (stopOnHeartbeat) => {
      const transport = createTransport();
      const totalEvents = 100;
      let clock = 1_000;
      let nextEvent = 0;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      emitEventMock.mockImplementation(() => {
        // Every event is individually cheap, but the entire buffered burst is not.
        clock += 2;
      });
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: {
            getReader: () => ({
              read: async () =>
                nextEvent < totalEvents
                  ? {
                      done: false,
                      value: new TextEncoder().encode(
                        `data: ${JSON.stringify({ type: 'server.connected', data: { index: nextEvent++ } })}\n\n`
                      ),
                    }
                  : { done: true, value: undefined },
            }),
          },
        }))
      );
      const heartbeat = new Promise<number>((resolve) => {
        setTimeout(() => {
          const processed = emitEventMock.mock.calls.length;
          if (stopOnHeartbeat) transport.stopEventStream();
          resolve(processed);
        }, 0);
      });

      try {
        await transport.startEventStream();
        const processedAtHeartbeat = await heartbeat;
        expect(processedAtHeartbeat).toBeGreaterThan(0);
        expect(processedAtHeartbeat).toBeLessThan(totalEvents);
        const expectedEvents = stopOnHeartbeat ? processedAtHeartbeat : totalEvents;
        expect(emitEventMock.mock.calls.map(([event]) => event.properties.index)).toEqual(
          Array.from({ length: expectedEvents }, (_, index) => index)
        );
      } finally {
        transport.stopEventStream();
        emitEventMock.mockReset();
        vi.unstubAllGlobals();
      }
    }
  );

  it('exports healthy REST, degraded stream, reconnect, activity, and request failure without bodies', async () => {
    vi.useFakeTimers();
    const transport = createTransport();
    let eventAttempts = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes('/api/info'))
          return new Response(JSON.stringify({ pid: 1234, version: '2.0.14' }));
        if (url.includes('/api/event')) {
          eventAttempts += 1;
          if (eventAttempts === 1) return new Response('', { status: 503 });
          return createEventResponse(init!.signal!, { type: 'server.connected', data: {} });
        }
        return new Response(JSON.stringify({ message: 'private response api_key=secret' }), {
          status: 500,
        });
      })
    );
    try {
      await transport.readHealthInfo();
      await transport.rescopeEventStream('/repo/private');
      await transport.startEventStream();
      await vi.advanceTimersByTimeAsync(2000);
      await expect(
        transport.request('POST', '/session/private-id/prompt_async?token=secret', {
          parts: [{ text: 'private prompt' }],
        })
      ).rejects.toThrow();
      const report = diagnosticTimeline.export('# Healthy snapshot');
      expect(report).toContain('"state":"healthy"');
      expect(report).toContain('stream-retry');
      expect(report).toContain('"attempt":1');
      expect(report).toContain('stream-healthy');
      expect(report).not.toContain('Last stream activity: not observed');
      expect(report).toContain('rest-failure');
      expect(report).toContain('"route":"/api/session/:id"');
      expect(report.indexOf('stream-retry')).toBeLessThan(report.indexOf('stream-healthy'));
      expect(report).not.toMatch(
        /private prompt|private response|private-id|secret|\/repo\/private/
      );
    } finally {
      transport.stopEventStream();
      vi.unstubAllGlobals();
    }
  });
  it.each([
    { method: 'POST', path: '/mcp/demo/auth/authenticate', expected: 310_000 },
    { method: 'post', path: '/provider/openai/oauth/callback?directory=/repo', expected: 310_000 },
    { method: 'POST', path: '/session/demo/prompt_async?directory=/repo', expected: 35_000 },
    { method: 'POST', path: '/session/demo/summarize', expected: 35_000 },
    { method: 'POST', path: '/api/session/ses_demo/generate?directory=/repo', expected: 180_000 },
    { method: 'GET', path: '/api/session/ses_demo/generate', expected: 30_000 },
    { method: 'GET', path: '/mcp/demo/auth/authenticate', expected: 30_000 },
    { method: 'GET', path: '/provider/openai/oauth/callback', expected: 30_000 },
    { method: 'GET', path: '/session/demo/prompt_async', expected: 30_000 },
    { method: 'PATCH', path: '/session/demo/summarize', expected: 30_000 },
    { method: 'POST', path: '/session/demo/abort', expected: 30_000 },
  ])('uses $expected ms for $method $path', ({ method, path, expected }) => {
    const transport = createTransport() as unknown as {
      getRequestTimeoutMs(method: string, path: string): number;
    };

    expect(transport.getRequestTimeoutMs(method, path)).toBe(expected);
  });
});

describe('OpenCodeTransport reconnect delay', () => {
  it('keeps lower-bound jitter after reaching the max reconnect delay', () => {
    const transport = createTransport() as unknown as {
      eventReconnectDelay: number;
      getEventReconnectDelay(): number;
    };
    transport.eventReconnectDelay = 30_000;
    vi.spyOn(Math, 'random').mockReturnValue(0);

    expect(transport.getEventReconnectDelay()).toBe(24_000);
  });

  it('still caps the upper-bound reconnect jitter at the max delay', () => {
    const transport = createTransport() as unknown as {
      eventReconnectDelay: number;
      getEventReconnectDelay(): number;
    };
    transport.eventReconnectDelay = 30_000;
    vi.spyOn(Math, 'random').mockReturnValue(1);

    expect(transport.getEventReconnectDelay()).toBe(30_000);
  });

  it('clears the connect timeout when opening the stream fails', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network failed')));

    const transport = createTransport({ getStatus: () => ({ state: 'stopped' }) });

    await transport.startEventStream();
    await vi.advanceTimersByTimeAsync(10_001);

    expect(warnMock).toHaveBeenCalledTimes(1);
    expect(warnMock).toHaveBeenCalledWith('Event stream error: network failed');
  });

  it('keeps backing off when successful event stream responses close immediately', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchMock = vi.fn().mockResolvedValue(createClosedEventResponse());
    vi.stubGlobal('fetch', fetchMock);
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      eventReconnectDelay: number;
    };

    await transport.startEventStream();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(transport.eventReconnectDelay).toBe(2_000);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport.eventReconnectDelay).toBe(4_000);
    transport.stopEventStream();
  });

  it('does not reset reconnect backoff based on connection age alone', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        signal = init?.signal as AbortSignal;
        return createPendingEventResponse(signal);
      })
    );
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      eventReconnectDelay: number;
      eventReconnectCount: number;
    };
    transport.eventReconnectDelay = 8_000;
    transport.eventReconnectCount = 3;

    const stream = transport.startEventStream();
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(14_999);
    expect(transport.eventReconnectDelay).toBe(8_000);
    expect(transport.eventReconnectCount).toBe(3);

    await vi.advanceTimersByTimeAsync(1);
    expect(transport.eventReconnectDelay).toBe(8_000);
    expect(transport.eventReconnectCount).toBe(3);

    transport.stopEventStream();
    await stream;
  });

  it('does not treat an initial event followed by silence as a stable stream', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        signal = init?.signal as AbortSignal;
        return createEventResponse(signal, { type: 'server.connected', data: {} });
      })
    );
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      eventReconnectDelay: number;
      eventReconnectCount: number;
    };
    transport.eventReconnectDelay = 8_000;
    transport.eventReconnectCount = 3;

    const stream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(45_000);
    await stream;

    expect(transport.eventReconnectDelay).toBe(16_000);
    expect(transport.eventReconnectCount).toBe(4);
    transport.stopEventStream();
  });

  it('resets reconnect backoff after receiving later stream activity', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        signal = init?.signal as AbortSignal;
        return createDelayedEventResponse(signal, { type: 'server.connected', data: {} }, 15_000);
      })
    );
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      eventReconnectDelay: number;
      eventReconnectCount: number;
    };
    transport.eventReconnectDelay = 8_000;
    transport.eventReconnectCount = 3;

    const stream = transport.startEventStream();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(transport.eventReconnectDelay).toBe(8_000);
    expect(transport.eventReconnectCount).toBe(3);

    await vi.advanceTimersByTimeAsync(1);
    expect(transport.eventReconnectDelay).toBe(1_000);
    expect(transport.eventReconnectCount).toBe(0);

    transport.stopEventStream();
    // The delayed event can now pause in the cooperative yield before observing cancellation.
    await vi.advanceTimersByTimeAsync(1);
    await stream;
  });
});

describe('OpenCodeTransport event stream path', () => {
  it('does not report the stream healthy before the SSE handshake completes', async () => {
    let resolveHandshake!: (response: Response) => void;
    let signal: AbortSignal | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn((_input, init) => {
        signal = init?.signal as AbortSignal;
        return new Promise<Response>((resolve) => {
          resolveHandshake = resolve;
        });
      })
    );
    const transport = createTransport();

    const stream = transport.startEventStream();
    await Promise.resolve();

    expect(updateEventStreamStateMock).not.toHaveBeenCalledWith('healthy');

    resolveHandshake(createPendingEventResponse(signal!));
    await vi.waitFor(() => expect(updateEventStreamStateMock).toHaveBeenCalledWith('healthy'));
    transport.stopEventStream();
    await stream;
  });

  it('sends the latest SSE event ID when an ordinary reconnect opens', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const requestHeaders: Array<Record<string, string>> = [];
    let requestCount = 0;
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      requestHeaders.push(init?.headers as Record<string, string>);
      requestCount += 1;
      if (requestCount === 1) {
        let delivered = false;
        return Promise.resolve({
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: {
            getReader: () => ({
              read: () => {
                if (delivered) return Promise.resolve({ value: undefined, done: true });
                delivered = true;
                return Promise.resolve({
                  value: new TextEncoder().encode(
                    'id: event-42\ndata: {"type":"server.connected","properties":{}}\n\n'
                  ),
                  done: false,
                });
              },
            }),
          },
        } as unknown as Response);
      }
      return Promise.resolve(createPendingEventResponse(init?.signal as AbortSignal));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport();

    await transport.startEventStream();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requestHeaders[0]).not.toHaveProperty('Last-Event-ID');
    expect(requestHeaders[1]).toMatchObject({ 'Last-Event-ID': 'event-42' });
    transport.stopEventStream();
  });

  it('does not acknowledge an unterminated SSE tail before reconnecting', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const requestHeaders: Array<Record<string, string>> = [];
    let requestCount = 0;
    const fetchMock = vi.fn((_input: string | URL | Request, init?: RequestInit) => {
      requestHeaders.push(init?.headers as Record<string, string>);
      requestCount += 1;
      if (requestCount === 1) {
        let delivered = false;
        return Promise.resolve({
          ok: true,
          headers: new Headers({ 'content-type': 'text/event-stream' }),
          body: {
            getReader: () => ({
              read: () => {
                if (delivered) return Promise.resolve({ value: undefined, done: true });
                delivered = true;
                return Promise.resolve({
                  value: new TextEncoder().encode(
                    'id: event-41\ndata: {"type":"server.connected","properties":{}}\n\n' +
                      'id: event-42\ndata: {"type":"message.part.upd'
                  ),
                  done: false,
                });
              },
            }),
          },
        } as unknown as Response);
      }
      return Promise.resolve(createPendingEventResponse(init?.signal as AbortSignal));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport();

    await transport.startEventStream();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(requestHeaders[1]).toMatchObject({ 'Last-Event-ID': 'event-41' });
    transport.stopEventStream();
  });

  it('advances the SSE event ID for a malformed payload', () => {
    const transport = createTransport() as unknown as {
      processSseChunk(chunk: string): void;
      lastEventId: string;
    };

    transport.processSseChunk('id: poison-42\ndata: {malformed');

    expect(transport.lastEventId).toBe('poison-42');
    expect(emitEventMock).not.toHaveBeenCalled();
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('Ignoring malformed'));
  });

  it('does not retain an oversized SSE event ID for reconnects', () => {
    const transport = createTransport() as unknown as {
      processSseChunk(chunk: string): void;
      lastEventId?: string;
    };
    transport.lastEventId = 'previous-event';

    transport.processSseChunk(
      `id: ${'x'.repeat(513)}\ndata: {"type":"server.connected","properties":{}}`
    );

    expect(transport.lastEventId).toBe('');
  });

  it.each([undefined, '/repo'])(
    'subscribes to the unscoped global stream with workspace %s',
    async (workspace) => {
      const fetchMock = vi.fn().mockRejectedValue(new Error('stop'));
      vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);

      const transport = createTransport({
        getWorkspaceCwd: () => workspace,
        getStatus: () => ({ state: 'stopped' }),
      });

      await transport.startEventStream();

      expect(fetchMock.mock.calls[0]?.[0]).toBe('http://localhost:4096/api/event');
      expect(scopeOpenCodeRequest).toHaveBeenCalledWith(
        'http://localhost:4096',
        '/api/event',
        undefined
      );
      expect(getOpenCodeDirectoryHeaders).toHaveBeenCalledWith(undefined);
    }
  );

  it('continues forwarding sibling workspace envelopes after the REST scope changes', async () => {
    const transport = createTransport() as unknown as {
      rescopeEventStream(directory: string): Promise<unknown>;
      processSseChunk(chunk: string): void;
    };
    await transport.rescopeEventStream('/repo-b');
    for (const directory of ['/repo-a', '/repo-b']) {
      transport.processSseChunk(
        `data: ${JSON.stringify({ type: 'session.status.updated', location: { directory }, data: { sessionID: 'session-1', status: { type: 'busy' } } })}`
      );
    }
    expect(emitEventMock.mock.calls.map(([event]) => event.workspaceDirectory)).toEqual([
      '/repo-a',
      '/repo-b',
    ]);
  });

  it('bounds observed session directories and keeps the most recently observed sessions', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      getObservedSessionDirectories(): ReadonlyMap<string, string>;
    };
    const observe = (sessionID: string) =>
      transport.observeServerEvent({
        type: 'session.status',
        directory: `/repo-${sessionID}`,
        properties: { sessionID, status: { type: 'idle' } },
      });

    observe('session-0');
    for (let index = 1; index < 4096 + 100; index += 1) {
      observe(`session-${index}`);
      if (index === 4000) observe('session-0');
    }

    const directories = transport.getObservedSessionDirectories();
    expect(directories.size).toBe(4096);
    expect(directories.get('session-0')).toBe('/repo-session-0');
    expect(directories.has('session-100')).toBe(false);
    expect(directories.get('session-101')).toBe('/repo-session-101');
    expect(directories.get('session-4195')).toBe('/repo-session-4195');
  });

  it('tracks direct v2 permission events from properties payloads', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      hasPendingAttentionRequests(): boolean;
    };

    transport.observeServerEvent({
      id: 'evt_1',
      type: 'permission.asked',
      properties: {
        id: 'permission-1',
        sessionID: 'session-1',
        permission: 'bash',
        patterns: ['*'],
        metadata: {},
        always: [],
      },
    });

    expect(transport.hasPendingAttentionRequests()).toBe(true);

    transport.observeServerEvent({
      id: 'evt_2',
      type: 'permission.replied',
      properties: { sessionID: 'session-1', requestID: 'permission-1', reply: 'once' },
    });

    expect(transport.hasPendingAttentionRequests()).toBe(false);
  });

  it('tracks legacy permission.updated events as pending attention', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      getPendingAttentionSessionIDs(): string[];
    };

    transport.observeServerEvent({
      type: 'permission.updated',
      properties: {
        id: 'permission-legacy',
        sessionID: 'session-legacy',
        permission: 'bash',
        patterns: ['*'],
      },
    });

    expect(transport.getPendingAttentionSessionIDs()).toEqual(['session-legacy']);
  });

  it('tracks direct v2 permission events from data payloads', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      hasPendingAttentionRequests(): boolean;
    };

    transport.observeServerEvent({
      id: 'evt_1',
      type: 'permission.asked',
      data: { id: 'permission-1', sessionID: 'session-1' },
    });
    expect(transport.hasPendingAttentionRequests()).toBe(true);

    transport.observeServerEvent({
      id: 'evt_2',
      type: 'permission.replied',
      data: { requestID: 'permission-1', sessionID: 'session-1' },
    });
    expect(transport.hasPendingAttentionRequests()).toBe(false);
  });

  it('tracks attention across synchronized event envelope lifecycles', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      getPendingAttentionSessionIDs(): string[];
    };
    const lifecycles = [
      {
        sessionID: 'session-legacy',
        ask: {
          directory: '/repo',
          payload: {
            type: 'sync',
            name: 'permission.asked.1',
            data: { id: 'permission-legacy', sessionID: 'session-legacy' },
          },
        },
        reply: {
          directory: '/repo',
          payload: {
            type: 'sync',
            name: 'permission.replied.1',
            data: { requestID: 'permission-legacy', sessionID: 'session-legacy' },
          },
        },
      },
      {
        sessionID: 'session-nested',
        ask: {
          directory: '/repo',
          payload: {
            type: 'sync',
            syncEvent: {
              type: 'question.asked.1',
              data: { id: 'question-nested', sessionID: 'session-nested' },
            },
          },
        },
        reply: {
          directory: '/repo',
          payload: {
            type: 'sync',
            syncEvent: {
              type: 'question.rejected.1',
              data: { requestID: 'question-nested', sessionID: 'session-nested' },
            },
          },
        },
      },
    ];

    for (const lifecycle of lifecycles) {
      transport.observeServerEvent(lifecycle.ask);
      expect(transport.getPendingAttentionSessionIDs()).toEqual([lifecycle.sessionID]);

      transport.observeServerEvent(lifecycle.reply);
      expect(transport.getPendingAttentionSessionIDs()).toEqual([]);
    }
  });

  it('clears direct v2 attention requests when a session is deleted', () => {
    const transport = createTransport() as unknown as {
      observeServerEvent(event: unknown): void;
      hasPendingAttentionRequests(): boolean;
    };

    transport.observeServerEvent({
      id: 'evt_1',
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'session-1', questions: [] },
    });
    expect(transport.hasPendingAttentionRequests()).toBe(true);

    transport.observeServerEvent({
      id: 'evt_2',
      type: 'session.deleted',
      properties: { sessionID: 'session-1', info: { id: 'session-1' } },
    });

    expect(transport.hasPendingAttentionRequests()).toBe(false);
  });

  it('clears attention observations only after an established stream loses continuity', async () => {
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      observeServerEvent(event: unknown): void;
      hasPendingAttentionRequests(): boolean;
    };
    transport.observeServerEvent({
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'session-1' },
    });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('not connected')));

    await transport.startEventStream();
    expect(transport.hasPendingAttentionRequests()).toBe(true);

    vi.mocked(fetch).mockResolvedValueOnce(createClosedEventResponse());
    await transport.startEventStream();

    expect(transport.hasPendingAttentionRequests()).toBe(false);
    transport.stopEventStream();
  });

  it('keeps attention observed after reconnect tracked', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const reconnectedQuestion = {
      type: 'form.created',
      data: {
        form: {
          id: 'question-new',
          sessionID: 'session-new',
          title: 'Question',
          fields: [{ key: 'answer', type: 'string', title: 'Answer' }],
        },
      },
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(createClosedEventResponse())
      .mockImplementationOnce(async (_input, init) =>
        createEventResponse(init!.signal as AbortSignal, reconnectedQuestion)
      );
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport() as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      observeServerEvent(event: unknown): void;
      hasPendingAttentionRequests(): boolean;
      getPendingAttentionSessionIDs(): string[];
    };
    transport.observeServerEvent({
      type: 'question.asked',
      properties: { id: 'question-old', sessionID: 'session-old' },
    });

    await transport.startEventStream();
    expect(transport.hasPendingAttentionRequests()).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport.getPendingAttentionSessionIDs()).toEqual(['session-new']);
    transport.stopEventStream();
    await vi.advanceTimersByTimeAsync(0);
  });

  it('updates REST scope without replacing the global event stream', async () => {
    let eventSignal: AbortSignal | undefined;
    let eventRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== '/api/event') {
        return Promise.resolve(Response.json({}));
      }
      eventRequests += 1;
      eventSignal = init!.signal as AbortSignal;
      return Promise.resolve(createPendingEventResponse(eventSignal));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport({ getWorkspaceCwd: () => '/repo-a' });

    void transport.startEventStream();
    await vi.waitFor(() => expect(eventRequests).toBe(1));
    await expect(transport.rescopeEventStream('/repo-b')).resolves.toEqual({
      state: 'connected',
      directory: '/repo-b',
    });
    expect(scopeOpenCodeRequest).toHaveBeenCalledWith(
      'http://localhost:4096',
      '/api/event',
      undefined
    );

    await transport.request('GET', '/api/location');
    expect(scopeOpenCodeRequest).toHaveBeenLastCalledWith(
      'http://localhost:4096',
      '/api/location?location%5Bdirectory%5D=%2Frepo-b',
      undefined
    );
    expect(eventRequests).toBe(1);
    expect(eventSignal?.aborted).toBe(false);
    transport.stopEventStream();
  });

  it('does not restore an obsolete REST scope when the global stream connects', async () => {
    let resolveEventStream!: (response: Response) => void;
    let eventSignal: AbortSignal | undefined;
    // The fetch and stream-state callbacks announce each step instead of being polled for.
    let requested!: () => void;
    const eventRequested = new Promise<void>((done) => (requested = done));
    let connected!: () => void;
    const healthy = new Promise<void>((done) => (connected = done));
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== '/api/event') {
        return Promise.resolve(Response.json({}));
      }
      eventSignal = init!.signal as AbortSignal;
      return new Promise<Response>((resolve) => {
        resolveEventStream = resolve;
        requested();
      });
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport({
      getWorkspaceCwd: () => '/repo-a',
      updateEventStreamState: (state) => {
        updateEventStreamStateMock(state);
        if (state === 'healthy') connected();
      },
    });

    void transport.startEventStream();
    await eventRequested;
    await transport.rescopeEventStream('/repo-b');
    resolveEventStream(createPendingEventResponse(eventSignal!));
    await healthy;
    // Let work the handshake queued in the same turn land before the next request.
    await new Promise<void>((done) => setImmediate(done));
    expect(updateEventStreamStateMock).toHaveBeenCalledWith('healthy');
    await transport.request('GET', '/api/location');
    expect(scopeOpenCodeRequest).toHaveBeenLastCalledWith(
      'http://localhost:4096',
      '/api/location?location%5Bdirectory%5D=%2Frepo-b',
      undefined
    );
    transport.stopEventStream();
  });

  it('commits the latest REST scope during rapid workspace changes', async () => {
    let eventRequests = 0;
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname !== '/api/event') {
        return Promise.resolve(Response.json({}));
      }
      eventRequests += 1;
      return Promise.resolve(createPendingEventResponse(init!.signal as AbortSignal));
    });
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport({ getWorkspaceCwd: () => '/repo-a' });

    void transport.startEventStream();
    await vi.waitFor(() => expect(eventRequests).toBe(1));
    const scopeB = transport.rescopeEventStream('/repo-b');
    const scopeC = transport.rescopeEventStream('/repo-c');

    await expect(scopeB).resolves.toEqual({ state: 'connected', directory: '/repo-b' });
    await expect(scopeC).resolves.toEqual({ state: 'connected', directory: '/repo-c' });
    await transport.request('GET', '/api/location');
    expect(scopeOpenCodeRequest).toHaveBeenLastCalledWith(
      'http://localhost:4096',
      '/api/location?location%5Bdirectory%5D=%2Frepo-c',
      undefined
    );
    expect(eventRequests).toBe(1);
    transport.stopEventStream();
  });

  it('uses a stored rescope as the first stream directory', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => createPendingEventResponse(init!.signal as AbortSignal))
    );
    const transport = createTransport({ getWorkspaceCwd: () => '/repo-a' }) as unknown as {
      startEventStream(): Promise<void>;
      stopEventStream(): void;
      rescopeEventStream(directory: string): Promise<unknown>;
      eventStreamDirectory: string;
    };

    await transport.rescopeEventStream('/repo-b');
    const stream = transport.startEventStream();
    await Promise.resolve();

    expect(transport.eventStreamDirectory).toBe('/repo-b');
    transport.stopEventStream();
    await stream;
  });
});

describe('OpenCodeTransport health', () => {
  it.each(['cancelled', 'endpoint changed'] as const)(
    'does not remember health decoded after startup was %s',
    async (reason) => {
      let url = 'http://localhost:4096';
      let finish!: (value: { version: string; pid: number }) => void;
      const body = new Promise<{ version: string; pid: number }>((resolve) => {
        finish = resolve;
      });
      const controller = new AbortController();
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        if (new URL(String(input)).pathname !== '/api/info')
          return new Response('', { status: 404 });
        const response = Response.json({});
        vi.spyOn(response, 'json').mockImplementation(() => body);
        return response;
      });
      vi.stubGlobal('fetch', fetchMock);
      const transport = createTransport({ getUrl: () => url });
      const read = transport.readHealthInfo(controller.signal);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const result =
        reason === 'cancelled'
          ? expect(read).rejects.toThrow('cancelled')
          : expect(read).resolves.toEqual({ healthy: false });
      if (reason === 'cancelled') controller.abort(new Error('cancelled'));
      else url = 'http://localhost:5096';
      finish({ version: '2.0.21', pid: 1234 });
      await result;
      expect(transport.serverPid).toBeNull();
    }
  );

  it('remembers the verified v2 info endpoint rather than repeating obsolete probes', async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const info = new URL(String(input)).pathname === '/api/info';
      return new Response(info ? JSON.stringify({ version: '2.0.20', pid: 1234 }) : '', {
        status: info ? 200 : 404,
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    const transport = createTransport();
    await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: true, version: '2.0.20' });
    fetchMock.mockClear();
    await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: true, version: '2.0.20' });
    expect(fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname)).toEqual([
      '/api/info',
    ]);
  });

  it('continues health fallback after a probe timeout', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('Probe timed out', 'TimeoutError'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ version: '2.0.20', pid: 1234 })));
    vi.stubGlobal('fetch', fetchMock);
    const transport = createTransport();
    await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: true, version: '2.0.20' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(transport.healthError).toBeUndefined();
  });

  it.each([401, 403])(
    'does not bypass authentication failure %s through fallback',
    async (status) => {
      const fetchMock = vi.fn(async () => new Response('', { status }));
      vi.stubGlobal('fetch', fetchMock);
      const transport = createTransport();
      await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: false });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(transport.healthError).toContain('authentication failed');
    }
  );

  it('does not continue fallback after caller cancellation', async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn(async () => {
      controller.abort(new Error('workspace changed'));
      throw new Error('workspace changed');
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(createTransport().readHealthInfo(controller.signal)).rejects.toThrow(
      'workspace changed'
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not probe a public fallback when authentication refresh throws', async () => {
    const fetchMock = vi.fn(async () => new Response('', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const transport = new OpenCodeTransport({
      getUrl: () => 'http://localhost:4096',
      getWorkspaceCwd: () => undefined,
      getStatus: () => ({ state: 'running', url: 'http://localhost:4096' }),
      isDisposing: () => false,
      getAuthorization: () => undefined,
      refreshAuthorization: async () => {
        throw new Error('vault timed out');
      },
      updateEventStreamState: updateEventStreamStateMock,
      emitEvent: emitEventMock,
    });
    await expect(transport.readHealthInfo()).resolves.toEqual({ healthy: false });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(transport.healthError).toContain('authentication failed');
  });

  it('forgets the preferred endpoint when the server URL changes', async () => {
    let url = 'http://localhost:4096';
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const request = new URL(String(input));
      if (request.port === '4096')
        return request.pathname === '/api/info'
          ? new Response(JSON.stringify({ version: '2.0.20', pid: 1234 }))
          : new Response('', { status: 404 });
      return new Response(JSON.stringify({ pid: 1234, version: '2.0.33' }));
    });
    vi.stubGlobal('fetch', fetchMock);
    const transport = createTransport({
      getUrl: () => url,
      getStatus: () => ({ state: 'running', url }),
    });
    await transport.readHealthInfo();
    url = 'http://localhost:4097';
    fetchMock.mockClear();
    await expect(transport.readHealthInfo()).resolves.toEqual({
      healthy: true,
      version: '2.0.33',
    });
    expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
      'http://localhost:4097/api/info',
    ]);
  });

  it.each([
    [
      { ready: true, version: '2.2.3' },
      { healthy: true, version: '2.2.3' },
    ],
    [{ healthy: false }, { healthy: false }],
  ])('preserves valid health response %#', async (value, expected) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => value })) as unknown as typeof fetch
    );

    await expect(createTransport().readHealthInfo()).resolves.toEqual(expected);
  });

  it.each([null, {}, { healthy: 'true', version: '2.2.3' }, { healthy: true, version: 123 }])(
    'treats malformed successful response %# as unhealthy',
    async (value) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true, json: async () => value })) as unknown as typeof fetch
      );

      await expect(createTransport().readHealthInfo()).resolves.toEqual({ healthy: false });
    }
  );
});

describe('OpenCodeTransport requests', () => {
  it('waits for aborted requests to finish settling', async () => {
    let requestSignal: AbortSignal | undefined;
    let finishCleanup!: () => void;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_input, init) => {
        requestSignal = init?.signal as AbortSignal;
        await new Promise<void>((resolve) => {
          requestSignal?.addEventListener('abort', () => resolve(), { once: true });
        });
        await cleanup;
        throw new Error('aborted');
      }) as unknown as typeof fetch
    );
    const transport = createTransport();
    const request = transport.request('GET', '/session').catch(() => undefined);
    await Promise.resolve();

    transport.abortRequests();
    const settlement = transport.waitForRequestsToSettle();
    let settled = false;
    void settlement.then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(requestSignal?.aborted).toBe(true);
    expect(settled).toBe(false);

    finishCleanup();
    await request;
    await settlement;
    expect(settled).toBe(true);
  });

  it('only sends JSON content type when forwarding a request body', async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      Response.json({})
    );
    vi.stubGlobal('fetch', fetchMock as unknown as typeof fetch);
    const transport = createTransport();

    await transport.request('GET', '/api/session');
    await transport.request('POST', '/api/session', {});

    expect(fetchMock.mock.calls[0]?.[1]?.headers).toEqual({});
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(fetchMock.mock.calls[1]?.[1]?.body).toBe('{}');
  });

  it('preserves structured server error details', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        text: async () => JSON.stringify({ detail: 'Unsupported content type' }),
      })) as unknown as typeof fetch
    );

    await expect(
      createTransport().request('PATCH', '/session/session-1', { title: 'x' })
    ).rejects.toThrow('400 Unsupported content type');
  });

  it('rejects oversized responses before reading their bodies', async () => {
    const text = vi.fn(async () => 'should not be read');
    const cancel = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        text,
        body: new ReadableStream({ cancel }),
        headers: new Headers({ 'content-length': '1025' }),
      })) as unknown as typeof fetch
    );

    await expect(
      createTransport().request('GET', '/session/session-1/message?limit=200', undefined, {
        maxResponseBytes: 1024,
      })
    ).rejects.toThrow('OpenCode response exceeded the 1024-byte safety limit');
    expect(text).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('bounds projected UTF-8 bytes even when a code point spans network chunks', async () => {
    const payload = { data: '🙂' };
    const bytes = new TextEncoder().encode(JSON.stringify(payload));
    const split = bytes.indexOf(0xf0) + 2;
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(bytes.slice(0, split));
              controller.enqueue(bytes.slice(split));
              controller.close();
            },
          })
        )
    );
    const request = (maxProjectedResponseBytes: number) =>
      createTransport().request('GET', '/api/session', undefined, {
        maxResponseBytes: bytes.length,
        maxProjectedResponseBytes,
      });
    await expect(request(bytes.length)).resolves.toEqual(payload);
    await expect(request(bytes.length - 1)).rejects.toThrow(
      `${bytes.length - 1}-byte safety limit`
    );
  });
});

describe('OpenCodeTransport request scoping', () => {
  it.each(['darwin', 'win32'] as const)(
    'scopes native session lists and writes on %s',
    async (platform) => {
      stubPlatform(platform);
      const requests: URL[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        requests.push(new URL(url));
        return Response.json({ data: [] });
      });
      const transport = createTransport({ getWorkspaceCwd: () => '/repo-a' });
      await transport.request('GET', '/session');
      await transport.request('GET', '/api/location', undefined, { directory: '/repo-b' });
      await transport.request('GET', '/api/session/active', undefined, { unscoped: true });
      expect(requests[0]?.pathname).toBe('/api/session');
      expect(requests[0]?.searchParams.get('directory')).toBe(
        platform === 'win32' ? null : '/repo-a'
      );
      expect(requests[1]?.searchParams.get('location[directory]')).toBe('/repo-b');
      expect(requests[2]?.search).toBe('');
    }
  );
});

describe.skipIf(HOST_PLATFORM === 'win32')('OpenCodeTransport symlinked workspaces', () => {
  let root: string;
  let physical: string;
  let logical: string;

  beforeEach(async () => {
    stubPlatform(HOST_PLATFORM);
    root = await realpath(await mkdtemp(join(tmpdir(), 'varro-transport-alias-')));
    physical = join(root, 'data', 'Project');
    logical = join(root, 'home', 'Project');
    await mkdir(physical, { recursive: true });
    await mkdir(join(root, 'home'));
    await symlink(physical, logical, 'dir');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([true, false])('resolves workspace aliases only for local access: %s', async (local) => {
    const directory = local ? physical : logical;
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ directory })
    );
    vi.stubGlobal('fetch', fetchMock);
    const transport = createTransport({
      getWorkspaceCwd: () => logical,
      canAliasWorkspacePaths: () => local,
    });
    await expect(
      transport.request('POST', '/api/session', { path: join(logical, 'README.md') })
    ).resolves.toEqual({ directory: logical });
    expect(new URL(fetchMock.mock.calls[0]![0]).searchParams.get('location[directory]')).toBe(
      directory
    );
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      path: join(directory, 'README.md'),
    });
    (transport as unknown as { processSseChunk(chunk: string): void }).processSseChunk(
      `data: ${JSON.stringify({ location: { directory }, type: 'session.status.updated', data: { sessionID: 'session-1', status: { type: 'idle' } } })}`
    );
    expect(emitEventMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ workspaceDirectory: logical, type: 'session.status' }),
      expect.objectContaining({ workspaceDirectory: logical, type: 'session.status' })
    );
  });
});
