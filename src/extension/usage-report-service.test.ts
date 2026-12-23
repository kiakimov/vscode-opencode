/* oxlint-disable anti-slop/no-known-value-widening, anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These report tests deliberately model malformed external usage responses and imported adapter boundaries. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as vscode from 'vscode';

const mocks = vi.hoisted(() => {
  const documentUri = { scheme: 'untitled', path: '/OpenCode Usage Report.md' };
  const openTextDocument = vi.fn(async (options: unknown) => ({ options, uri: documentUri }));
  const showTextDocument = vi.fn(async () => undefined);
  const showErrorMessage = vi.fn(async () => undefined);
  const withProgress = vi.fn(async (_options: unknown, task: () => Promise<unknown>) => task());
  const executeCommand = vi.fn(async () => undefined);
  const settings = { showCacheWrite: false };
  const getConfiguration = vi.fn((section: string) => ({
    get: (key: string, fallback?: unknown) =>
      section === 'opencode' && key === 'usageReports.showCacheWrite'
        ? settings.showCacheWrite
        : fallback,
  }));
  return {
    documentUri,
    executeCommand,
    getConfiguration,
    settings,
    openTextDocument,
    showTextDocument,
    showErrorMessage,
    withProgress,
  };
});

vi.mock('vscode', () => ({
  ProgressLocation: { Notification: 15 },
  commands: { executeCommand: mocks.executeCommand },
  workspace: {
    getConfiguration: mocks.getConfiguration,
    openTextDocument: mocks.openTextDocument,
  },
  window: {
    showTextDocument: mocks.showTextDocument,
    showErrorMessage: mocks.showErrorMessage,
    withProgress: mocks.withProgress,
  },
}));

import type { OpenCodeServer } from './server';
import { UsageReportService } from './usage-report-service';

type Request = OpenCodeServer['request'];

const NOW = new Date(2026, 7, 3, 12, 0, 0, 0);

function session(id: string, directory: string, updated: number): unknown {
  return { id, directory, time: { updated } };
}

function assistant(id: string, created: number, overrides: Record<string, unknown> = {}): unknown {
  return {
    info: {
      id,
      role: 'assistant',
      parentID: `prompt-${id}`,
      providerID: 'provider-a',
      modelID: 'model-a',
      time: { created, completed: created + 2_500 },
      tokens: {
        input: 100,
        output: 50,
        reasoning: 25,
        cache: { read: 10, write: 5 },
        total: 190,
      },
      ...overrides,
    },
  };
}

function createService(
  request: Request,
  ensureServerStarted = vi.fn(async () => undefined)
): { service: UsageReportService; ensureServerStarted: typeof ensureServerStarted } {
  return {
    service: new UsageReportService({ request }, ensureServerStarted),
    ensureServerStarted,
  };
}

function reportContent(): string {
  const options = mocks.openTextDocument.mock.calls.at(-1)?.[0] as { content?: string } | undefined;
  return options?.content || '';
}

function reportSection(content: string, title: string): string {
  return content.split(`## ${title}\n`)[1]?.split('\n## ')[0] || '';
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  mocks.settings.showCacheWrite = false;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('UsageReportService', () => {
  it('keeps API counter remainders undated and refreshes them without a session timestamp change', async () => {
    let input = 20;
    const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } };
    const request = vi.fn<Request>(async (_method, path) => {
      if (path.startsWith('/experimental/session'))
        return [
          {
            id: 'one',
            directory: '/remote',
            time: { updated: NOW.getTime() },
            model: { providerID: 'configured', modelID: 'not-recorded' },
            tokens: { input, output: 10, reasoning: 4, cache: { read: 6, write: 2 } },
          },
        ];
      if (path.startsWith('/session/one/message')) return [];
      return [
        {
          id: 'evt_one',
          type: 'session.usage.recorded',
          created: NOW.getTime(),
          durable: { aggregateID: 'one', seq: 1 },
          data: { sessionID: 'one', source: 'generate', cost: 0, tokens },
        },
        { type: 'log.synced', aggregateID: 'one', seq: 1 },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join('');
    });
    const service = new UsageReportService({ request }, vi.fn());
    await service.openReport(true);
    expect(reportSection(reportContent(), 'Today')).toContain('| **Total** |  | 0 | 21 | - |');
    expect(reportSection(reportContent(), 'All time')).toContain('| **Total** |  | 0 | 42 | - |');
    expect(reportSection(reportContent(), 'Undated session usage')).toContain(
      '| **Total** |  | 0 | 21 | - |'
    );
    expect(reportContent()).not.toContain('not-recorded');
    input = 30;
    await service.openReport(true);
    expect(reportSection(reportContent(), 'All time')).toContain('| **Total** |  | 0 | 52 | - |');
    expect(reportSection(reportContent(), 'Undated session usage')).toContain(
      '| **Total** |  | 0 | 31 | - |'
    );
  });

  it('reads native auxiliary usage on every report even when session activity time is unchanged', async () => {
    const now = NOW.getTime();
    const event = (id: string) => ({
      id,
      type: 'session.usage.recorded',
      created: now,
      durable: { aggregateID: 'idle', seq: 1 },
      data: {
        sessionID: 'idle',
        source: 'generate',
        cost: 0.001,
        tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } },
      },
    });
    let events = [event('side-question'), event('side-question')];
    const request = vi.fn<Request>(async (_method, path) => {
      if (path.startsWith('/experimental/session'))
        return [session('idle', '/remote', now - 60 * 86400000)];
      if (path.startsWith('/session/idle/message')) return [];
      if (path.includes('/log?'))
        return [...events, { type: 'log.synced', aggregateID: 'idle' }]
          .map((value) => `data: ${JSON.stringify(value)}\n\n`)
          .join('');
      throw new Error(`Unexpected path ${path}`);
    });
    const service = new UsageReportService({ request }, vi.fn());
    await service.openReport();
    expect(reportSection(reportContent(), 'Today')).toContain('| **Total** |  | 0 | 21 | - |');
    events = [event('side-question'), event('warming')];
    await service.openReport();
    expect(reportSection(reportContent(), 'Today')).toContain(
      '| Unattributed | Session generation | 0 | 42 | - |'
    );
    expect(request.mock.calls.filter(([, path]) => path.includes('/log?'))).toHaveLength(2);
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    expect(new URL(request.mock.calls[0]![1], 'http://fixture').searchParams.has('start')).toBe(
      false
    );
  });

  it.each(['truncated', 'foreign', 'malformed', 'unavailable'])(
    'warns instead of presenting partial auxiliary totals for a %s log',
    async (kind) => {
      const request = vi.fn<Request>(async (_method, path) => {
        if (path.startsWith('/experimental/session'))
          return [session('one', '/remote', NOW.getTime())];
        if (path.startsWith('/session/one/message')) return [assistant('reply', NOW.getTime())];
        if (kind === 'unavailable') throw new Error('404 Unsupported endpoint');
        const usage = {
          id: 'evt_one',
          type: 'session.usage.recorded',
          created: NOW.getTime(),
          durable: { aggregateID: kind === 'foreign' ? 'other' : 'one', seq: 1 },
          data: {
            sessionID: 'one',
            source: 'generate',
            cost: 0,
            tokens: {
              input: kind === 'malformed' ? -1 : 10,
              output: 5,
              reasoning: 0,
              cache: { read: 0, write: 0 },
            },
          },
        };
        return (
          `data: ${JSON.stringify(usage)}\n\n` +
          (kind === 'truncated' ? '' : 'data: {"type":"log.synced","aggregateID":"one"}\n\n')
        );
      });
      await new UsageReportService({ request }, vi.fn()).openReport();
      expect(reportContent()).toContain('Could not read auxiliary usage');
      expect(reportContent()).not.toContain('| Unattributed |');
      expect(reportSection(reportContent(), 'Today')).toContain('| **Total** |  | 1 | 190 |');
    }
  );

  it('excludes paused time from API usage and invalidates timing when a pause annotation arrives', async () => {
    const now = NOW.getTime();
    let pauses: Array<{ messageId: string; pausedAt: number }> = [];
    const history = [
      assistant('paused', now - 3_610_000, { time: { created: now - 3_610_000, completed: now } }),
      assistant('resumed', now - 5_000, { time: { created: now - 5_000, completed: now } }),
    ];
    const request = vi.fn<Request>(async (_method, path) =>
      path.startsWith('/experimental/session')
        ? [
            {
              id: 'session-1',
              directory: '/repo',
              time: { updated: now },
              metadata: { opencode: { pauses } },
            },
          ]
        : history
    );
    const { service } = createService(request);
    await service.openReport();
    pauses = [{ messageId: 'paused', pausedAt: now - 3_600_000 }];
    await service.openReport();
    expect(reportSection(reportContent(), 'Today')).toContain(
      '| provider-a | model-a | 2 | 380 | 15s |'
    );
    expect(request.mock.calls.filter(([, path]) => path.includes('/message'))).toHaveLength(2);
  });

  it('starts the server and reads the global session list through the API', async () => {
    const request = vi.fn<Request>().mockResolvedValue([]);
    const ensureServerStarted = vi.fn(async () => undefined);
    const service = new UsageReportService({ request }, ensureServerStarted);
    await service.openReport();
    expect(ensureServerStarted).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      'GET',
      expect.stringContaining('/experimental/session'),
      undefined,
      expect.objectContaining({ unscoped: true })
    );
    expect(mocks.openTextDocument).toHaveBeenCalledOnce();
  });

  it('explains the API report session limit', async () => {
    const request = vi
      .fn<Request>()
      .mockResolvedValue(
        Array.from({ length: 251 }, (_, index) =>
          session(`remote-${index}`, '/repo', NOW.getTime())
        )
      );
    const service = new UsageReportService({ request }, async () => undefined);
    await expect(service.openReport()).rejects.toThrow(
      'Usage reports support up to 250 sessions through the OpenCode API. This server has more.'
    );
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      expect.stringContaining('support up to 250 sessions through the OpenCode API')
    );
  });

  it('opens the report as a named Markdown preview without an explanatory preamble', async () => {
    const uri = {
      scheme: 'opencode-tool-output',
      path: '/id/OpenCode Usage Report.md',
    } as vscode.Uri;
    const openDocument = vi.fn(async () => uri);
    const service = new UsageReportService(
      { request: vi.fn<Request>().mockResolvedValue([]) },
      vi.fn(async () => undefined),
      openDocument
    );

    await service.openReport();

    expect(openDocument).toHaveBeenCalledWith(
      expect.stringContaining(
        `# OpenCode Usage Report\n\nGenerated ${NOW.toLocaleString()} from 0 sessions scanned.\n\n## Today\n`
      ),
      'OpenCode Usage Report'
    );
    expect(mocks.executeCommand).toHaveBeenCalledWith('markdown.showPreview', uri);
  });

  it('shares overlapping equivalent report commands instead of spawning duplicate work', async () => {
    let resolveSessions!: (value: unknown) => void;
    const request = vi.fn<Request>(
      () =>
        new Promise((resolveResult) => {
          resolveSessions = resolveResult;
        })
    );
    const ensureServerStarted = vi.fn(async () => undefined);
    const service = new UsageReportService({ request }, ensureServerStarted);

    const first = service.openReport();
    const second = service.openReport();

    expect(second).toBe(first);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    resolveSessions([]);
    await Promise.all([first, second]);
    expect(request).toHaveBeenCalledOnce();
    expect(ensureServerStarted).toHaveBeenCalledOnce();
  });

  it('queues a different report mode behind the active report', async () => {
    let resolveSessions!: (value: unknown) => void;
    const request = vi
      .fn<Request>()
      .mockImplementationOnce(
        () =>
          new Promise((resolveResult) => {
            resolveSessions = resolveResult;
          })
      )
      .mockResolvedValueOnce([]);
    const service = new UsageReportService(
      { request },
      vi.fn(async () => undefined)
    );

    const recent = service.openReport();
    const allTime = service.openReport(true);
    expect(allTime).not.toBe(recent);
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());

    resolveSessions([]);
    await Promise.all([recent, allTime]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(reportContent()).toContain('## All time');
  });

  it.each([
    [0, '0'],
    [999, '999'],
    [1_000, '1K'],
    [1_250, '1.3K'],
    [12_345, '12.3K'],
    [999_949, '999.9K'],
    [999_950, '1M'],
    [1_000_000, '1M'],
    [1_234_567, '1.2M'],
    [1_000_000_000, '1B'],
  ])('formats %s tokens as %s in every token column', async (count, formatted) => {
    const request = vi.fn<Request>(async (_method, path) =>
      path.startsWith('/experimental/session')
        ? [session('session-1', '/repo', 10)]
        : [
            assistant('reply', NOW.getTime(), {
              tokens: {
                total: Math.max(count, 1),
                input: count,
                output: count,
                reasoning: count,
                cache: { read: count, write: count },
              },
            }),
          ]
    );
    const { service } = createService(request);
    mocks.settings.showCacheWrite = true;

    await service.openReport();

    expect(reportSection(reportContent(), 'Today')).toContain(
      `| provider-a | model-a | 1 | ${count === 0 ? '1' : formatted} | 3s | ${formatted} | ${formatted} | ${formatted} | ${formatted} | ${formatted} | ${count === 0 ? '-' : '33.3%'} |`
    );
  });

  it.each([false, true])(
    'uses summed token counts for cache rates within models and totals, allTime=%s',
    async (allTime) => {
      const request = vi.fn<Request>(async (_method, path) =>
        path.startsWith('/experimental/session')
          ? [session('session-1', '/repo', 10)]
          : [
              assistant('cached', NOW.getTime(), {
                tokens: { input: 0, output: 1, cache: { read: 100, write: 0 } },
              }),
              assistant('uncached', NOW.getTime(), {
                tokens: { input: 900, output: 1, cache: { read: 0, write: 0 } },
              }),
              assistant('other-model', NOW.getTime(), {
                modelID: 'model-b',
                tokens: { input: 0, output: 1, cache: { read: 800, write: 200 } },
              }),
            ]
      );
      const { service } = createService(request);

      await service.openReport(allTime);

      const titles = ['Today', 'Last 7 rolling days', 'Last 30 rolling days'];
      if (allTime) titles.push('All time');
      for (const title of titles) {
        const section = reportSection(reportContent(), title);
        expect(section).toContain(
          '| provider-a | model-a | 2 | 1K | 5s | 900 | 2 | 0 | 100 | 10.0% |'
        );
        expect(section).toContain(
          '| provider-a | model-b | 1 | 1K | 3s | 200 | 1 | 0 | 800 | 80.0% |'
        );
        expect(section).toContain('| **Total** |  | 3 | 2K | 8s | 1.1K | 3 | 0 | 900 | 45.0% |');
      }
      expect(reportContent()).not.toContain('Cache write');
      expect(reportContent()).not.toMatch(/tok\/s|TTFT/i);
      expect(request).toHaveBeenCalledTimes(3);
      expect(request.mock.calls[1]?.[3]).toMatchObject({ stripMessageParts: true });
      expect(request.mock.calls[2]?.[1]).toContain('/log?follow=false&after=0');
    }
  );

  it('shows cache write in a separate column when the setting is enabled', async () => {
    const request = vi.fn<Request>(async (_method, path) =>
      path.startsWith('/experimental/session')
        ? [session('session-1', '/repo', 10)]
        : [
            assistant('other-model', NOW.getTime(), {
              tokens: { input: 0, output: 1, cache: { read: 800, write: 200 } },
            }),
          ]
    );
    const { service } = createService(request);
    mocks.settings.showCacheWrite = true;

    await service.openReport();

    const section = reportSection(reportContent(), 'Today');
    expect(section).toContain(
      '| Provider | Model | Prompts | Total | Duration | Input | Output | Reasoning | Cache read | Cache write | Cache rate |\n| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
    );
    expect(section).toContain(
      '| provider-a | model-a | 1 | 1K | 3s | 0 | 1 | 0 | 800 | 200 | 80.0% |'
    );
    expect(mocks.getConfiguration).toHaveBeenCalledWith('opencode');
  });

  it.each([
    { input: 0, read: 0, write: 0, expected: '-' },
    { input: 100, read: 0, write: 0, expected: '0.0%' },
    { input: 0, read: 100, write: 0, expected: '100.0%' },
    { input: 0, read: 0, write: 100, expected: '0.0%' },
    { input: 100, read: 100, write: 200, expected: '25.0%' },
  ])(
    'renders cache rate $expected for $input/$read/$write',
    async ({ input, read, write, expected }) => {
      const request = vi.fn<Request>(async (_method, path) =>
        path.startsWith('/experimental/session')
          ? [session('session-1', '/repo', 10)]
          : [
              assistant('reply', NOW.getTime(), {
                tokens: { input, output: 1, cache: { read, write } },
              }),
            ]
      );
      const { service } = createService(request);

      await service.openReport();

      const row = reportSection(reportContent(), 'Today')
        .split('\n')
        .find((line) => line.startsWith('| provider-a | model-a |'));
      expect(row?.endsWith(`| ${expected} |`)).toBe(true);
    }
  );

  it('keeps large prompt counts exact instead of compacting them', async () => {
    const request = vi.fn<Request>(async (_method, path) =>
      path.startsWith('/experimental/session')
        ? [session('session-1', '/repo', 10)]
        : Array.from({ length: 1_001 }, (_, index) =>
            assistant(`reply-${index}`, NOW.getTime(), { tokens: tokenDetails(1) })
          )
    );
    const { service } = createService(request);

    await service.openReport();

    expect(reportSection(reportContent(), 'Today')).toContain(
      '| provider-a | model-a | 1,001 | 1K |'
    );
  });

  it('refuses to fetch full histories when too many sessions exist', async () => {
    const sessions = Array.from({ length: 251 }, (_, index) =>
      session(`session-${index}`, '/repo', index)
    );
    const request = vi.fn<Request>(async (_method, path) => {
      if (path.startsWith('/experimental/session')) return { data: sessions };
      throw new Error(`Unexpected request ${path}`);
    });
    const service = new UsageReportService(
      { request },
      vi.fn(async () => undefined)
    );

    await expect(service.openReport()).rejects.toThrow(
      'Usage reports support up to 250 sessions through the OpenCode API.'
    );
    expect(request).toHaveBeenCalledOnce();
  });

  it('stops paginating the session list as soon as its limit is exceeded', async () => {
    const request = vi
      .fn<Request>()
      .mockResolvedValueOnce({
        data: Array.from({ length: 250 }, (_, index) =>
          session(`session-${index}`, '/repo', index)
        ),
        nextCursor: 'page-2',
      })
      .mockResolvedValueOnce({
        data: [session('session-250', '/repo', 250)],
        nextCursor: 'page-3',
      });
    const service = new UsageReportService(
      { request },
      vi.fn(async () => undefined)
    );

    await expect(service.openReport()).rejects.toThrow(
      'Usage reports support up to 250 sessions through the OpenCode API.'
    );
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('scans global sessions with one history request each and renders token windows', async () => {
    const today = NOW.getTime() - 60_000;
    const eightDaysAgo = NOW.getTime() - 8 * 24 * 60 * 60 * 1000;
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path === `/experimental/session?archived=true&limit=1000`) {
        return {
          data: [session('session-1', '/repo one', 10)],
          nextCursor: 'page-2',
        };
      }
      if (
        method === 'GET' &&
        path === `/experimental/session?archived=true&limit=1000&cursor=page-2`
      ) {
        return { data: [session('session-2', '/repo-two', 20)] };
      }
      if (method === 'GET' && path === '/session/session-1/message?directory=%2Frepo%20one') {
        return [assistant('today', today), assistant('older', eightDaysAgo)];
      }
      if (method === 'GET' && path === '/session/session-2/message?directory=%2Frepo-two') {
        throw new Error('history unavailable');
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service, ensureServerStarted } = createService(request);

    await service.openReport();

    expect(ensureServerStarted).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      'GET',
      `/experimental/session?archived=true&limit=1000`,
      undefined,
      { unscoped: true, captureNextCursor: true }
    );
    expect(request).toHaveBeenCalledWith(
      'GET',
      '/session/session-1/message?directory=%2Frepo%20one',
      undefined,
      {
        maxResponseBytes: 256 * 1024 * 1024,
        maxProjectedResponseBytes: 16 * 1024 * 1024,
        stripMessageParts: true,
      }
    );
    expect(reportSection(reportContent(), 'Today')).toContain(
      '| provider-a | model-a | 1 | 190 | 3s | 105 | 50 | 25 | 10 | 8.7% |'
    );
    expect(reportSection(reportContent(), 'Last 7 rolling days')).toContain(
      '| provider-a | model-a | 1 | 190 |'
    );
    expect(reportSection(reportContent(), 'Last 30 rolling days')).toContain(
      '| provider-a | model-a | 2 | 380 |'
    );
    expect(reportContent()).toContain('| Provider | Model | Prompts |');
    expect(reportContent()).toContain('| Total | Duration | Input |');
    expect(reportContent()).not.toContain('## All time');
    expect(reportContent()).toContain(
      '- Could not read messages for session session-2: history unavailable.'
    );
    expect(reportContent()).not.toContain('cost');
    expect(mocks.showTextDocument).toHaveBeenCalledWith(expect.anything(), { preview: false });
    expect(mocks.executeCommand).toHaveBeenCalledWith('markdown.showPreview', mocks.documentUri);
  });

  it('refreshes native usage even when the session timestamp is unchanged', async () => {
    let updated = 10;
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        return { data: [session('session-1', '/repo', updated)] };
      }
      if (method === 'GET' && path === '/session/session-1/message?directory=%2Frepo') {
        return [assistant(`assistant-${updated}`, NOW.getTime())];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();
    await service.openReport();
    updated = 11;
    await service.openReport();

    expect(
      request.mock.calls.filter(([, path]) => path.startsWith('/session/session-1/message'))
    ).toHaveLength(3);
  });

  it('prunes cached usage when a session is deleted or ages out of a recent listing', async () => {
    let listingCount = 0;
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        listingCount += 1;
        return {
          data: listingCount === 2 ? [] : [session('session-1', '/repo', 10)],
        };
      }
      if (method === 'GET' && path === '/session/session-1/message?directory=%2Frepo') {
        return [assistant('assistant-1', NOW.getTime())];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();
    await service.openReport();
    await service.openReport();

    expect(
      request.mock.calls.filter(([, path]) => path.startsWith('/session/session-1/message'))
    ).toHaveLength(2);
  });

  it('sorts by prompts then total tokens descending and omits zero-token models', async () => {
    const usage = [
      assistant('large', NOW.getTime(), {
        modelID: 'large',
        tokens: tokenDetails(3_000),
      }),
      assistant('frequent-1', NOW.getTime(), {
        modelID: 'frequent',
        tokens: tokenDetails(10),
      }),
      assistant('frequent-2', NOW.getTime(), {
        modelID: 'frequent',
        tokens: tokenDetails(10),
      }),
      assistant('small', NOW.getTime(), {
        modelID: 'small',
        tokens: tokenDetails(20),
      }),
      assistant('zero', NOW.getTime(), {
        modelID: 'zero',
        tokens: tokenDetails(0),
      }),
    ];
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        return { data: [session('session-1', '/repo', 10)] };
      }
      if (method === 'GET' && path.startsWith('/session/session-1/message')) return usage;
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();

    const section = reportSection(reportContent(), 'Today');
    const frequentIndex = section.indexOf('| provider-a | frequent |');
    const largeIndex = section.indexOf('| provider-a | large |');
    const smallIndex = section.indexOf('| provider-a | small |');
    expect(frequentIndex).toBeGreaterThan(-1);
    expect(largeIndex).toBeGreaterThan(frequentIndex);
    expect(smallIndex).toBeGreaterThan(largeIndex);
    expect(section).not.toContain('| provider-a | zero |');
  });

  it('counts multiple assistant responses to the same parent as one prompt', async () => {
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        return { data: [session('session-1', '/repo', 10)] };
      }
      if (method === 'GET' && path.startsWith('/session/session-1/message')) {
        return [
          assistant('response-1', NOW.getTime(), { parentID: 'prompt-1' }),
          assistant('response-2', NOW.getTime(), { parentID: 'prompt-1' }),
        ];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();

    expect(reportSection(reportContent(), 'Today')).toContain('| provider-a | model-a | 1 | 380 |');
  });

  it('silently ignores malformed token details', async () => {
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        return { data: [session('session-1', '/repo', 10)] };
      }
      if (method === 'GET' && path.startsWith('/session/session-1/message')) {
        return [
          assistant('malformed', NOW.getTime(), {
            tokens: { input: 'unknown', cache: null },
          }),
        ];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();

    expect(reportContent()).not.toContain('malformed token details');
    expect(reportSection(reportContent(), 'Today')).toContain('_No token usage._');
  });

  it('ignores missing or reversed assistant timing', async () => {
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path.startsWith('/experimental/session')) {
        return { data: [session('session-1', '/repo', 10)] };
      }
      if (method === 'GET' && path.startsWith('/session/session-1/message')) {
        return [
          assistant('valid', NOW.getTime(), {
            modelID: 'valid',
            time: { created: NOW.getTime(), completed: NOW.getTime() + 500 },
          }),
          assistant('missing', NOW.getTime(), {
            modelID: 'invalid',
            time: { created: NOW.getTime() },
          }),
          assistant('reversed', NOW.getTime(), {
            modelID: 'invalid',
            time: { created: NOW.getTime(), completed: NOW.getTime() - 1_000 },
          }),
        ];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();

    expect(reportSection(reportContent(), 'Today')).toContain(
      '| provider-a | valid | 1 | 190 | <1s | 105 | 50 | 25 | 10 |'
    );
    expect(reportSection(reportContent(), 'Today')).toContain(
      '| provider-a | invalid | 2 | 380 | - | 210 | 100 | 50 | 20 |'
    );
  });

  it('detects repeated global cursors', async () => {
    const request = vi.fn<Request>(async (_method, path) => {
      if (path.startsWith('/experimental/session')) {
        return { data: [], nextCursor: 'same-cursor' };
      }
      throw new Error(`Unexpected request ${path}`);
    });
    const { service } = createService(request);

    await service.openReport();

    expect(
      request.mock.calls.filter(([, path]) => path.startsWith('/experimental/session'))
    ).toHaveLength(2);
    expect(reportContent()).toContain(
      '- Stopped session pagination because OpenCode repeated cursor same-cursor.'
    );
  });

  it('includes retained all-time usage only when requested', async () => {
    const oldUsage = NOW.getTime() - 365 * 24 * 60 * 60 * 1000;
    const request = vi.fn<Request>(async (method, path) => {
      if (method === 'GET' && path === '/experimental/session?archived=true&limit=1000') {
        return { data: [session('session-old', '/repo', 10)] };
      }
      if (method === 'GET' && path === '/session/session-old/message?directory=%2Frepo') {
        return [assistant('old', oldUsage)];
      }
      throw new Error(`Unexpected request ${method} ${path}`);
    });
    const { service } = createService(request);

    await service.openReport(true);

    expect(reportSection(reportContent(), 'All time')).toContain(
      '| provider-a | model-a | 1 | 190 |'
    );
  });

  it('surfaces and rethrows a global session-list failure', async () => {
    const request = vi.fn<Request>(async () => {
      throw new Error('server is offline');
    });
    const { service } = createService(request);

    await expect(service.openReport()).rejects.toThrow(
      'Failed to list retained OpenCode sessions: server is offline'
    );
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'Could not build OpenCode usage report: Failed to list retained OpenCode sessions: server is offline'
    );
  });
});

describe('UsageReportService session report', () => {
  const now = NOW.getTime();
  const records: Record<string, Record<string, unknown>> = {
    root: {
      id: 'root',
      directory: '/repo',
      title: 'Main task',
      time: { created: 1, updated: now },
    },
    explore: {
      id: 'explore',
      parentID: 'root',
      directory: '/repo',
      title: 'Explore | files',
      time: { created: 2, updated: now },
    },
    review: {
      id: 'review',
      parentID: 'root',
      directory: '/repo',
      title: 'Review',
      time: { created: 3, updated: now },
    },
    nested: {
      id: 'nested',
      parentID: 'explore',
      directory: '/repo',
      title: 'Deep search',
      time: { created: 4, updated: now },
    },
  };
  const messages: Record<string, unknown[]> = {
    root: [assistant('root-1', now), assistant('root-2', now)],
    explore: [
      assistant('explore-1', now, { providerID: 'provider-b', modelID: 'model-b' }),
      assistant('explore-empty', now, {
        providerID: 'provider-c',
        modelID: 'model-c',
        tokens: tokenDetails(0),
      }),
    ],
    review: [assistant('review-1', now, { providerID: 'claude-agent', modelID: 'opus' })],
    nested: [assistant('nested-1', now, { providerID: 'provider-c', modelID: 'model-c' })],
  };

  function sessionRequest(): ReturnType<typeof vi.fn<Request>> {
    return vi.fn<Request>(async (_method, path) => {
      const url = new URL(path, 'http://fixture');
      const match = /^\/session\/([^/]+)(\/children|\/message)?$/.exec(url.pathname);
      const id = match?.[1] ? decodeURIComponent(match[1]) : undefined;
      if (!id || !records[id]) throw new Error(`Unexpected path ${path}`);
      if (match?.[2] === '/children')
        return Object.values(records)
          .filter((record) => record.parentID === id)
          .toReversed();
      if (match?.[2] === '/message') return messages[id] ?? [];
      return records[id];
    });
  }

  it('reports the root session and every nested session by model and by session', async () => {
    const request = sessionRequest();
    const ensureServerStarted = vi.fn(async () => undefined);
    const service = new UsageReportService({ request }, ensureServerStarted);

    await service.openSessionReport('nested', '/repo');

    expect(ensureServerStarted).toHaveBeenCalledOnce();
    expect(request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    const content = reportContent();
    expect(content).toContain('# OpenCode Session Usage Report');
    expect(content).toContain('Session: **Main task** (`root`)');
    expect(content).toContain('from 4 sessions (main session and 3 nested sessions)');
    const byModel = reportSection(content, 'By model');
    expect(byModel).toContain('| provider-a | model-a | 2 | 380 |');
    expect(byModel).toContain('| provider-b | model-b | 1 | 190 |');
    expect(byModel).toContain('| provider-c | model-c | 1 | 190 |');
    expect(byModel).toContain('| claude | opus | 1 | 190 |');
    expect(content).not.toContain('claude-agent');
    expect(byModel).toContain('| **Total** |  | 5 | 950 |');
    const bySession = reportSection(content, 'By session').split('\n');
    const rows = bySession.filter((line) => line.startsWith('| ') && !line.startsWith('| ---'));
    expect(rows.slice(1)).toEqual([
      expect.stringMatching(/^\| Main task \| provider-a\/model-a \| 2 \| 380 \|/),
      expect.stringMatching(/^\| ↳ Explore \\\| files \| provider-b\/model-b \| 1 \| 190 \|/),
      expect.stringMatching(/^\| &nbsp;&nbsp;↳ Deep search \| provider-c\/model-c \| 1 \| 190 \|/),
      expect.stringMatching(/^\| ↳ Review \| claude\/opus \| 1 \| 190 \|/),
      expect.stringMatching(/^\| \*\*Total\*\* \|  \| 5 \| 950 \|/),
    ]);
    expect(mocks.executeCommand).toHaveBeenCalledWith('markdown.showPreview', mocks.documentUri);
  });

  it.each([
    [false, '| 210 | 100 | 50 | 20 | 8.7% |'],
    [true, '| 200 | 100 | 50 | 20 | 10 | 8.7% |'],
  ])(
    'renders session report cache write columns when showCacheWrite=%s',
    async (showCacheWrite, rootTokens) => {
      mocks.settings.showCacheWrite = showCacheWrite;
      const service = new UsageReportService({ request: sessionRequest() }, vi.fn());

      await service.openSessionReport('root');

      const content = reportContent();
      for (const title of ['By model', 'By session'])
        expect(reportSection(content, title).includes('| Cache write |')).toBe(showCacheWrite);
      const rootRow = reportSection(content, 'By session')
        .split('\n')
        .find((line) => line.startsWith('| Main task |'));
      expect(rootRow?.endsWith(rootTokens)).toBe(true);
    }
  );

  it('includes auxiliary session LLM calls such as titles and compaction', async () => {
    const base = sessionRequest();
    const request = vi.fn<Request>(async (method, path, ...rest) => {
      if (!path.includes('/log?')) return base(method, path, ...rest);
      const id = /\/session\/([^/]+)\/log/.exec(path)?.[1] ?? '';
      const events =
        id === 'root'
          ? [
              {
                id: 'evt_title',
                type: 'session.usage.recorded',
                created: now,
                durable: { aggregateID: 'root', seq: 1 },
                data: {
                  sessionID: 'root',
                  source: 'title',
                  cost: 0,
                  tokens: { input: 7, output: 3, reasoning: 0, cache: { read: 0, write: 0 } },
                },
              },
            ]
          : [];
      return [...events, { type: 'log.synced', aggregateID: id }]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join('');
    });
    const service = new UsageReportService({ request }, vi.fn());

    await service.openSessionReport('root');

    const byModel = reportSection(reportContent(), 'By model');
    expect(byModel).toContain('| Unattributed | Session titles | 0 | 10 |');
    expect(byModel).toContain('| **Total** |  | 5 | 960 |');
  });

  it('shows an error when the session cannot be read', async () => {
    const request = vi.fn<Request>(async () => {
      throw new Error('404 session not found');
    });
    const service = new UsageReportService({ request }, vi.fn());

    await expect(service.openSessionReport('missing')).rejects.toThrow('404 session not found');
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'Could not build OpenCode session usage report: 404 session not found'
    );
  });
});

function tokenDetails(total: number): Record<string, unknown> {
  return {
    input: total,
    output: 0,
    reasoning: 0,
    cache: { read: 0, write: 0 },
    total,
  };
}
