/* oxlint-disable anti-slop/no-module-mocking -- Recovery logs through the editor output channel, which these tests replace. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerStatus } from '../shared/protocol';

vi.mock('./logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { ProcessInspectionTimeoutError, ServerNotListeningError } from './process-inspection-error';
import { RetryableStartupError } from './server-crash';
import { ServerLifecycleStateMachine } from './server-lifecycle';
import { ServerRecovery } from './server-recovery';

const URL = 'http://127.0.0.1:4096';
const HEAL_INTERVAL_MS = 3000;
const UNCHANGED_EVIDENCE_RETRY_MS = 10_000;

/** The registration or port evidence that healing reads; `null` means no server is available. */
type ReplacementEvidence = { value: string | null };

/** One connection attempt: success, a failure, or a step that the test finishes later. */
type Outcome = 'connected' | Error | (() => Promise<'connected' | Error>);

/**
 * Models the part of OpenCodeServer that recovery drives: lifecycle starts, status publication
 * through `deferStatus`, and error reporting only when no attempt already reported one.
 */
function createHarness() {
  const lifecycle = new ServerLifecycleStateMachine();
  let status: ServerStatus = { state: 'stopped' };
  const published: ServerStatus[] = [];
  const outcomes: Outcome[] = [];
  const quietAttempts: Array<boolean | undefined> = [];
  const evidence: ReplacementEvidence = { value: null };
  const processManager = {
    url: URL,
    readReplacementEvidence: vi.fn(async () => evidence.value),
    clearResolvedCommandCache: vi.fn(),
  };
  const setStatus = (next: ServerStatus) => {
    if (recovery.deferStatus(next)) return;
    status = next;
    if (next.state === 'running') recovery.connected();
    published.push(next);
  };
  const operation = () =>
    lifecycle.setStartPromise(async (signal) => {
      lifecycle.beginStart();
      quietAttempts.push(recovery.quiet);
      setStatus({ state: 'starting' });
      const next = outcomes.shift() ?? 'connected';
      const outcome = next === 'connected' || next instanceof Error ? next : await next();
      if (outcome instanceof Error) {
        if (!signal.aborted && !recovery.hasReportedError)
          setStatus({ state: 'error', message: outcome.message });
        throw outcome;
      }
      signal.throwIfAborted();
      setStatus({ state: 'running', url: URL });
      return URL;
    });
  const host = {
    getStatus: () => status,
    setStatus: vi.fn(setStatus),
    startOperation: vi.fn(() => operation()),
    performReconnect: vi.fn(() => operation()),
  };
  const recovery = new ServerRecovery(lifecycle, processManager, host);
  return {
    recovery,
    lifecycle,
    host,
    processManager,
    outcomes,
    published,
    quietAttempts,
    evidence,
    status: () => status,
    /** Marks a running connection as lost, as the server does after a stream or admission failure. */
    loseConnection(message: string) {
      setStatus({ state: 'error', message });
      recovery.healLostConnection();
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('ServerRecovery supervised start', () => {
  it('retries a transient failure without showing it and connects on a later attempt', async () => {
    const h = createHarness();
    h.outcomes.push(new RetryableStartupError('Health check failed'));

    const start = h.recovery.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.status()).toEqual({ state: 'starting' });

    await vi.advanceTimersByTimeAsync(1000);
    await expect(start).resolves.toBe(URL);
    expect(h.host.startOperation).toHaveBeenCalledTimes(2);
    expect(h.published.some((status) => status.state === 'error')).toBe(false);
    expect(h.status()).toEqual({ state: 'running', url: URL });
  });

  it.each([
    new RetryableStartupError('retryable'),
    new ProcessInspectionTimeoutError('lsof timed out'),
    new ServerNotListeningError('replaced between steps'),
  ])('backs off transient failures, then shows the last one: %s', async (error) => {
    const h = createHarness();
    h.outcomes.push(error, error, error, error, 'connected');

    const start = h.recovery.start();
    const rejected = expect(start).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.host.startOperation).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(h.host.startOperation).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.host.startOperation).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(h.host.startOperation).toHaveBeenCalledTimes(3);
    expect(h.status().state).toBe('starting');
    await vi.advanceTimersByTimeAsync(4000);

    await rejected;
    expect(h.host.startOperation).toHaveBeenCalledTimes(4);
    expect(h.status()).toEqual({ state: 'error', message: error.message });
    expect(h.published.filter((status) => status.state === 'error')).toHaveLength(1);
  });

  it('shows a non-transient failure at once and starts healing behind it', async () => {
    const h = createHarness();
    const failure = new Error('Unsupported OpenCode server version 1.4.0');
    h.outcomes.push(failure);

    await expect(h.recovery.start()).rejects.toBe(failure);
    expect(h.status()).toEqual({ state: 'error', message: failure.message });
    expect(h.host.startOperation).toHaveBeenCalledOnce();

    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS - 1);
    expect(h.processManager.readReplacementEvidence).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledOnce();
    // Without evidence of an available server, healing only keeps checking.
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 3);
    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledTimes(4);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
  });

  it('shares one supervised start between concurrent callers', async () => {
    const h = createHarness();
    const step = deferred<'connected' | Error>();
    h.outcomes.push(() => step.promise);

    const first = h.recovery.start();
    const second = h.recovery.start();
    expect(second).toBe(first);
    step.resolve('connected');

    await expect(Promise.all([first, second])).resolves.toEqual([URL, URL]);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
  });
});

describe('ServerRecovery healing', () => {
  async function failedStart(h: ReturnType<typeof createHarness>, message = 'Connection refused') {
    h.outcomes.push(new Error(message));
    await expect(h.recovery.start()).rejects.toThrow(message);
    h.host.startOperation.mockClear();
    h.processManager.readReplacementEvidence.mockClear();
  }

  it('reattaches quietly when new evidence appears', async () => {
    const h = createHarness();
    await failedStart(h);
    const publishedBefore = h.published.length;
    h.evidence.value = 'local:101:http://127.0.0.1:4096';

    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    expect(h.host.startOperation).toHaveBeenCalledOnce();
    expect(h.quietAttempts.at(-1)).toBe(true);
    // A quiet attempt does not flicker the visible failure through a starting state.
    expect(h.published.slice(publishedBefore)).toEqual([{ state: 'running', url: URL }]);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 3);
    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledOnce();
  });

  it('retries unchanged evidence only after the interval and new evidence at once', async () => {
    const h = createHarness();
    await failedStart(h, 'Visible failure');
    h.evidence.value = 'remote:4096';
    h.outcomes.push(new Error('Quiet failure'), new Error('Quiet failure'));

    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
    // A failed quiet attempt keeps the explanation the user already sees.
    expect(h.status()).toEqual({ state: 'error', message: 'Visible failure' });

    // Checks 3, 6, and 9 seconds after the attempt see the same registration.
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 3);
    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledTimes(4);
    expect(h.host.startOperation).toHaveBeenCalledOnce();

    // The first check at least ten seconds after the attempt tries the same registration again.
    expect(HEAL_INTERVAL_MS * 4).toBeGreaterThanOrEqual(UNCHANGED_EVIDENCE_RETRY_MS);
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.host.startOperation).toHaveBeenCalledTimes(2);

    h.evidence.value = 'remote:4096:replacement';
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.host.startOperation).toHaveBeenCalledTimes(3);
    expect(h.status()).toEqual({ state: 'running', url: URL });
  });

  it('waits for evidence before reattaching a lost connection', async () => {
    const h = createHarness();
    await expect(h.recovery.start()).resolves.toBe(URL);
    h.host.startOperation.mockClear();

    h.loseConnection('OpenCode event stream ended');
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledOnce();
    expect(h.host.startOperation).not.toHaveBeenCalled();

    h.evidence.value = 'local:202:http://127.0.0.1:4096';
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
    expect(h.status()).toEqual({ state: 'running', url: URL });
  });

  it('keeps checking after a failed evidence read', async () => {
    const h = createHarness();
    await failedStart(h);
    h.processManager.readReplacementEvidence.mockRejectedValueOnce(new Error('EACCES'));

    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    h.evidence.value = 'remote:4096';
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);

    expect(h.processManager.readReplacementEvidence).toHaveBeenCalledTimes(2);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
  });

  it('stops healing when the window disconnects', async () => {
    const h = createHarness();
    await failedStart(h);

    h.recovery.cancel();
    h.evidence.value = 'remote:4096';
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS * 10);

    expect(h.processManager.readReplacementEvidence).not.toHaveBeenCalled();
    expect(h.host.startOperation).not.toHaveBeenCalled();
  });
});

describe('ServerRecovery explicit reconnect', () => {
  it('supersedes a supervised retry and answers its waiting callers', async () => {
    const h = createHarness();
    h.outcomes.push(new RetryableStartupError('Health check failed'));
    const start = h.recovery.start();
    await vi.advanceTimersByTimeAsync(0);

    const reconnect = h.recovery.reconnect();
    await expect(reconnect).resolves.toBe(URL);
    await expect(start).resolves.toBe(URL);

    expect(h.processManager.clearResolvedCommandCache).toHaveBeenCalledOnce();
    expect(h.host.performReconnect).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10_000);
    // The superseded retry timer never runs another start.
    expect(h.host.startOperation).toHaveBeenCalledOnce();
  });

  it('replaces a running connection and shares concurrent requests', async () => {
    const h = createHarness();
    await expect(h.recovery.start()).resolves.toBe(URL);

    const first = h.recovery.reconnect();
    const second = h.recovery.reconnect();

    expect(second).toBe(first);
    await expect(first).resolves.toBe(URL);
    expect(h.host.performReconnect).toHaveBeenCalledOnce();
    expect(h.published.at(-2)).toEqual({ state: 'starting' });
  });

  it('cancels a start in flight before it reconnects', async () => {
    const h = createHarness();
    const step = deferred<'connected' | Error>();
    h.outcomes.push(() => step.promise);
    const start = h.recovery.start();
    await vi.advanceTimersByTimeAsync(0);

    const reconnect = h.recovery.reconnect();
    step.resolve('connected');

    await expect(reconnect).resolves.toBe(URL);
    await expect(start).resolves.toBe(URL);
    expect(h.host.performReconnect).toHaveBeenCalledOnce();
  });

  it('shows a failed reconnect and heals behind it', async () => {
    const h = createHarness();
    h.outcomes.push(new Error('OpenCode authentication failed'));

    await expect(h.recovery.reconnect()).rejects.toThrow('OpenCode authentication failed');

    expect(h.status()).toEqual({ state: 'error', message: 'OpenCode authentication failed' });
    h.evidence.value = 'remote:4096';
    await vi.advanceTimersByTimeAsync(HEAL_INTERVAL_MS);
    expect(h.host.startOperation).toHaveBeenCalledOnce();
    expect(h.status()).toEqual({ state: 'running', url: URL });
  });

  it('repeats a transient reconnect failure under supervision', async () => {
    const h = createHarness();
    h.outcomes.push(new RetryableStartupError('Health check failed'));

    const reconnect = h.recovery.reconnect();
    await vi.advanceTimersByTimeAsync(1000);

    await expect(reconnect).resolves.toBe(URL);
    expect(h.host.performReconnect).toHaveBeenCalledOnce();
    expect(h.host.startOperation).toHaveBeenCalledOnce();
    expect(h.published.some((status) => status.state === 'error')).toBe(false);
  });
});
