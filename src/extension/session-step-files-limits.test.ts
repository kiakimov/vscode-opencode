import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessageInfo, SessionMessagesResponse } from '@opencode/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionStepFiles } from '../shared/protocol';
import { fixture } from '../webview/test-fixtures';
import { OpenCodeTransport } from './open-code-transport';
import { OpenCodeV2SessionState } from './opencode/v2/session-state';
import { RestProxy } from './rest-proxy';
import { type RestProxyCallbacks } from './rest-proxy/types';
import {
  combineSessionStepFiles,
  createStepFilesBudget,
  readV2SessionStepRecord,
  splitStepFilesBudget,
} from './session-step-files';

// oxlint-disable-next-line anti-slop/no-module-mocking -- Request diagnostics must not create a real VS Code output channel in unit tests.
vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const MIB = 1024 * 1024;
const CHUNK = 64 * 1024;
const temporaryDirectories: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function step(at: number, files: string[], text = ''): SessionMessageInfo {
  return {
    id: `msg_${String(at).padStart(6, '0')}`,
    type: 'assistant',
    agent: 'build',
    model: { providerID: 'openai', id: 'model' },
    time: { created: at, completed: at + 0.5 },
    content: [
      { type: 'text', text },
      {
        type: 'tool',
        id: 'call',
        name: 'shell',
        state: { status: 'streaming', input: '' },
        time: { created: at },
      },
    ],
    snapshot: { start: `start-${at}`, end: `end-${at}`, files },
  };
}

describe('recorded file entries', () => {
  const session = { id: 'root', projectID: 'project', directory: '/repo' };
  const paths = Array.from({ length: 490 }, (_, index) => `src/${index}.ts`);
  const count = (record: { steps?: Array<{ files?: string[] }> }) =>
    (record.steps ?? []).reduce((total, { files }) => total + (files?.length ?? 0), 0);

  function readPages(...sizes: number[]) {
    let at = 1_000;
    const pages = sizes.map((size) => Array.from({ length: size }, () => step(at--, paths)));
    return vi.fn(async (cursor: string | undefined): Promise<SessionMessagesResponse> => {
      const index = Number(cursor ?? 0);
      return {
        data: pages[index]!,
        cursor: index + 1 < pages.length ? { next: String(index + 1) } : {},
      };
    });
  }

  it.each([
    ['last', [100, 4], 2],
    ['middle', [100, 4, 5], 2],
  ])('stops at the limit on the %s page', async (_name, sizes, reads) => {
    const readPage = readPages(...sizes);
    const budget = createStepFilesBudget();

    const record = await readV2SessionStepRecord(session, readPage, budget);

    expect(count(record)).toBe(49_980);
    expect(budget.files).toBe(20);
    expect(readPage).toHaveBeenCalledTimes(reads);
    expect(record.truncated).toBe(true);
    const result = await combineSessionStepFiles('root', [record], null);
    expect(result.files).toHaveLength(490);
    expect(result.truncated).toBe(true);
  });

  it('keeps concurrent readers within the limit together', async () => {
    const budget = { ...createStepFilesBudget(), files: 2_000 };

    const records = await Promise.all(
      splitStepFilesBudget(budget, 4).map((share) =>
        readV2SessionStepRecord(session, readPages(3), share)
      )
    );

    expect(records.map(count)).toEqual([490, 490, 490, 490]);
    expect(records.every((record) => record.truncated)).toBe(true);
  });

  it('does not report a step without its file list as covered', async () => {
    const tree = 'a'.repeat(40);
    const unchanged = (at: number, files: string[]) =>
      fixture<SessionMessageInfo>({
        ...step(at, files),
        snapshot: { start: tree, end: files.length ? 'b'.repeat(40) : tree, files },
      });
    const record = await readV2SessionStepRecord(
      session,
      async () => ({
        data: [unchanged(30, []), unchanged(20, paths), unchanged(10, [])],
        cursor: {},
      }),
      { ...createStepFilesBudget(), files: 489 }
    );

    const result = await combineSessionStepFiles('root', [record], '/no-store');

    expect(record.steps?.map(({ files }) => files?.length)).toEqual([0, undefined, 0]);
    expect(result.covered?.ranges).toEqual([
      { from: 10, through: 10.5, directory: '/repo' },
      { from: 30, through: 30.5, directory: '/repo' },
    ]);
    expect(result.truncated).toBe(true);
  });
});

type WireCounts = {
  bytes: number;
  childRows: number;
  childPages: string[];
  messagePages: string[];
};

/** An OpenCode server at the fetch boundary. It counts what leaves it. */
function serveOpenCode(options: {
  children: Record<string, string[]>;
  info?: (id: string) => object;
  /** Returns the body of a message page. */
  messages?: (id: string, url: URL) => string | Promise<string>;
  beforeChildren?: (id: string, signal?: AbortSignal | null) => Promise<void>;
}) {
  const wire: WireCounts = { bytes: 0, childRows: 0, childPages: [], messagePages: [] };
  const info = (id: string) => ({
    id,
    projectID: 'project',
    title: id,
    time: {
      created: 1,
      updated: 1,
    },
    location: { directory: '/repo' },
    ...options.info?.(id),
  });
  const send = (text: string) => {
    const bytes = Buffer.from(text);
    let offset = 0;
    return new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const chunk = bytes.subarray(offset, offset + CHUNK);
            offset += chunk.byteLength;
            wire.bytes += chunk.byteLength;
            if (chunk.byteLength > 0) controller.enqueue(chunk);
            else controller.close();
          },
        },
        { highWaterMark: 0 }
      ),
      { headers: { 'content-type': 'application/json' } }
    );
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/info') return Response.json({ pid: 1234, version: '2.3.2' });
      const [, id = '', action] = /\/session\/([^/]+)(?:\/(\w+))?$/.exec(url.pathname) ?? [];
      if (action === 'message') {
        wire.messagePages.push(`${id}${url.search}`);
        return send(
          (await options.messages?.(id, url)) ??
            // An edit-only step that was running when the subagents were created.
            JSON.stringify({
              data: [{ ...step(0, []), time: { created: 0, completed: 2 }, content: [] }],
              cursor: {},
            })
        );
      }
      const parentID = url.searchParams.get('parentID') ?? (action === 'children' ? id : undefined);
      if (parentID) {
        await options.beforeChildren?.(parentID, init?.signal);
        const all = options.children[parentID] ?? [];
        const start = Number(url.searchParams.get('cursor') ?? 0);
        const limit = Number(url.searchParams.get('limit') ?? Infinity);
        const rows = all.slice(start, start + limit);
        wire.childRows += rows.length;
        wire.childPages.push(`${parentID} ${start} ${limit}`);
        const data = rows.map(info);
        // OpenCode returns a next cursor with every non-empty page.
        const cursor = rows.length > 0 ? { next: String(start + rows.length) } : {};
        return send(JSON.stringify({ data, cursor }));
      }
      if (id) return send(JSON.stringify({ data: info(id) }));
      throw new Error(`Unexpected request: ${url}`);
    })
  );
  return wire;
}

async function createClient() {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-step-limits-'));
  temporaryDirectories.push(directory);
  const transport = new OpenCodeTransport({
    sessionStateDirectory: directory,
    getUrl: () => 'http://localhost:4096',
    getWorkspaceCwd: () => undefined,
    getStatus: () => ({ state: 'running', url: 'http://localhost:4096', eventStream: 'healthy' }),
    isDisposing: () => false,
    updateEventStreamState: vi.fn(),
    emitEvent: vi.fn(),
  });
  expect(await transport.checkHealth()).toBe(true);
  return transport;
}

async function readStepFiles(isHidden: (id: string) => boolean = () => false) {
  const transport = await createClient();
  const annotations = vi.spyOn(OpenCodeV2SessionState.prototype, 'read');
  const postApiResponse = vi.fn<RestProxyCallbacks['postApiResponse']>();
  const proxy = new RestProxy(
    fixture<RestProxyCallbacks>({
      server: fixture<RestProxyCallbacks['server']>({
        isAttachOnly: true,
        getWorkspaceCwd: () => '/repo',
        request: (...args) => transport.request(...args),
      }),
      contextProvider: fixture<RestProxyCallbacks['contextProvider']>({
        context: fixture<RestProxyCallbacks['contextProvider']['context']>({
          workspacePath: '/repo',
          workspaceFolders: [{ name: 'repo', path: '/repo' }],
        }),
        getOpenWorkspaceRoot: (path: string) => path,
      }),
      sessionState: fixture<RestProxyCallbacks['sessionState']>({
        isSessionInWorkspace: () => true,
        sessionLineageFor: (id) => [id],
      }),
      sessionTrash: fixture<RestProxyCallbacks['sessionTrash']>({ isHidden: () => false }),
      hiddenSessions: fixture<RestProxyCallbacks['hiddenSessions']>({
        isHidden: (id) => !!id && isHidden(id),
        observeSessionList: () => [],
      }),
      getRequestGeneration: () => 1,
      cleanupExpiredRecycleBin: async () => {},
      getStatus: () => ({ state: 'running', url: 'http://localhost:4096' }),
      ensureServerStarted: async () => 'http://localhost:4096',
      postApiResponse,
    })
  );
  await proxy.handleRequest({ id: 1, method: 'GET', path: '/opencode/session/root/step-files' });
  // SAFETY: The step-files route posts exactly this response.
  const response = postApiResponse.mock.calls[0]?.[1] as {
    data?: SessionStepFiles;
    error?: string;
  };
  expect(response.error).toBeUndefined();
  return { result: response.data!, annotationReads: annotations.mock.calls.length };
}

const ids = (prefix: string, length: number) =>
  Array.from({ length }, (_, index) => `${prefix}-${index}`);
const readSessions = (wire: { messagePages: string[] }) =>
  new Set(wire.messagePages.map((page) => page.split('?')[0]));

describe('subagent discovery', () => {
  it('stops listing the children of one parent at the session limit', async () => {
    const wire = serveOpenCode({ children: { root: ids('child', 2_001) } });

    const { result, annotationReads } = await readStepFiles();

    expect(wire.childPages).toEqual(['root 0 500']);
    expect(wire.childRows).toBe(500);
    expect(annotationReads).toBe(500);
    expect(readSessions(wire).size).toBe(501);
    expect(result).toEqual({ applies: true, files: [], truncated: true });
  });

  it('lists only as many grandchildren as the limit still allows', async () => {
    const children = ids('child', 400);
    const wire = serveOpenCode({
      children: {
        root: children,
        ...Object.fromEntries(children.map((id) => [id, ids(`${id}-nested`, 300)])),
      },
    });

    const { result, annotationReads } = await readStepFiles();

    expect(wire.childPages.slice(0, 5)).toEqual([
      'root 0 500',
      'child-0 0 25',
      'child-1 0 25',
      'child-2 0 25',
      'child-3 0 25',
    ]);
    expect(wire.childRows).toBe(500);
    expect(annotationReads).toBe(500);
    expect(result.truncated).toBe(true);
  });

  it('does not let helper sessions displace subagents, and limits them as well', async () => {
    const helpers = ids('helper', 700);
    const wire = serveOpenCode({ children: { root: [...helpers, ...ids('child', 5)] } });

    const { result } = await readStepFiles((id) => id.startsWith('helper'));

    expect(readSessions(wire)).toEqual(new Set(['root', ...ids('child', 5)]));
    expect(result.truncated).toBeUndefined();

    const flooded = serveOpenCode({ children: { root: ids('helper', 3_000) } });
    // Unread children could include a subagent.
    expect((await readStepFiles((id) => id.startsWith('helper'))).result).toEqual({
      applies: true,
      files: [],
      truncated: true,
    });
    expect(flooded.childRows).toBe(1_000);
  });

  it('reads smaller child pages when a full page is too large', async () => {
    const wire = serveOpenCode({
      children: { root: ids('child', 30) },
      info: (id) => (id === 'root' ? {} : { metadata: { note: 'x'.repeat(100 * 1024) } }),
    });

    const { result } = await readStepFiles();

    expect(wire.childPages.slice(0, 3)).toEqual(['root 0 500', 'root 0 10', 'root 10 10']);
    expect(readSessions(wire).size).toBeGreaterThan(10);
    expect(wire.bytes).toBeLessThanOrEqual(16 * MIB + 4 * CHUNK);
    expect(result.applies).toBe(true);
    expect(result.truncated).toBe(true);
  });

  it('leaves time to read known subagents when one list hangs', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(Math.ceil(ms / 50)));
    const wire = serveOpenCode({
      children: { root: ['stuck', 'other'] },
      beforeChildren: async (id, signal) => {
        if (id !== 'stuck') return;
        await new Promise((_, reject) =>
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        );
      },
    });

    const { result } = await readStepFiles();

    expect(readSessions(wire)).toEqual(new Set(['root', 'stuck', 'other']));
    expect(result.truncated).toBe(true);
  });

  it('keeps complete child lists for other callers', async () => {
    const wire = serveOpenCode({ children: { root: ids('child', 2_001) } });
    const transport = await createClient();

    await expect(transport.request('GET', '/session/root/children')).resolves.toHaveLength(2_001);
    expect(wire.childPages).toEqual(['root 0 1000', 'root 1000 1000', 'root 2000 1000']);
  });
});

describe('received bytes', () => {
  /** JSON that is much larger on the wire than after parsing. */

  it('keeps a large v2 tree within one limit', async () => {
    const children = ids('child', 12);
    const wire = serveOpenCode({
      children: { root: children },
      messages: (id, url) => {
        const page = Number(url.searchParams.get('cursor') ?? 0);
        return JSON.stringify({
          data: [step(1_000 - page, [`${id}-${page}.ts`], 'x'.repeat(MIB))],
          cursor: { next: String(page + 1) },
        });
      },
    });

    const { result } = await readStepFiles();

    expect(wire.bytes).toBeGreaterThan(8 * MIB);
    expect(wire.bytes).toBeLessThanOrEqual(16 * MIB + 5 * CHUNK);
    expect(result.files.length).toBeGreaterThan(5);
    expect(result.truncated).toBe(true);
  });
});
