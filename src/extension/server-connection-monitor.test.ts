import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalServerAccount } from './process-inspection';
import { ProcessInspectionTimeoutError } from './process-inspection-error';
import { ServerConnectionMonitor } from './server-connection-monitor';

function knownAccount(pid = 123, birthIdentity = 'birth-1'): LocalServerAccount {
  return { kind: 'same-user', pid, birthIdentity, identity: `${pid}:${birthIdentity}:1000` };
}

function setup() {
  vi.useFakeTimers();
  let url = 'http://127.0.0.1:4096';
  let account: LocalServerAccount | undefined = knownAccount();
  const inspect = vi.fn(async () => knownAccount());
  const alive = vi.fn(() => true);
  const diagnostic = vi.fn();
  const monitor = new ServerConnectionMonitor({
    getUrl: () => url,
    getAccount: () => account,
    isProcessAlive: alive,
    inspectAccount: inspect,
    reportDiagnostic: diagnostic,
  });
  monitor.confirm(account, monitor.generation);
  return {
    monitor,
    inspect,
    alive,
    diagnostic,
    setUrl: (value: string) => {
      url = value;
    },
    setAccount: (value: LocalServerAccount | undefined) => {
      account = value;
    },
  };
}

afterEach(() => vi.useRealTimers());

describe('confirmed server connection monitoring', () => {
  it('keeps routine requests inspection-free and checks in the background every thirty seconds', async () => {
    const { monitor, inspect } = setup();
    for (let index = 0; index < 100; index++) expect(monitor.canReuse()).toBe(true);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(inspect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(inspect).toHaveBeenCalledOnce();
    expect(monitor.canReuse()).toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(inspect).toHaveBeenCalledTimes(2);
    monitor.reset();
  });

  it('does not block requests or launch overlapping checks while inspection is slow', async () => {
    const { monitor, inspect } = setup();
    let resolve!: (value: LocalServerAccount) => void;
    inspect.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    await vi.advanceTimersByTimeAsync(30_000);
    for (let index = 0; index < 100; index++) expect(monitor.canReuse()).toBe(true);
    await vi.advanceTimersByTimeAsync(90_000);
    expect(inspect).toHaveBeenCalledOnce();
    resolve(knownAccount());
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.canReuse()).toBe(true);
    monitor.reset();
  });

  it.each(['timeout', 'unknown'] as const)(
    'retains confirmed attachment after inconclusive %s evidence without repeated diagnostics',
    async (failure) => {
      const { monitor, inspect, diagnostic } = setup();
      if (failure === 'timeout')
        inspect.mockRejectedValue(new ProcessInspectionTimeoutError('lsof timed out'));
      if (failure === 'unknown') inspect.mockResolvedValue({ kind: 'unknown' });
      await vi.advanceTimersByTimeAsync(90_000);
      expect(inspect).toHaveBeenCalledTimes(3);
      expect(monitor.canReuse()).toBe(true);
      expect(monitor.requiresVerification).toBe(false);
      expect(diagnostic).toHaveBeenCalledOnce();
      expect(diagnostic).toHaveBeenCalledWith(expect.stringContaining('inconclusive'));
      monitor.reset();
    }
  );

  it.each(['new-pid', 'pid-reuse', 'foreign-account'] as const)(
    'requires fresh admission after conclusive %s evidence',
    async (change) => {
      const { monitor, inspect } = setup();
      if (change === 'new-pid') inspect.mockResolvedValue(knownAccount(456));
      if (change === 'pid-reuse') inspect.mockResolvedValue(knownAccount(123, 'birth-2'));
      if (change === 'foreign-account')
        inspect.mockResolvedValue({ ...knownAccount(), kind: 'different-user' });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(monitor.canReuse()).toBe(false);
      expect(monitor.requiresVerification).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(inspect).toHaveBeenCalledOnce();
    }
  );

  it.each(['exit', 'endpoint', 'admission-reset', 'account-change'] as const)(
    'invalidates attachment immediately after %s without an OS inspection',
    (change) => {
      const { monitor, inspect, alive, setUrl, setAccount } = setup();
      if (change === 'exit') alive.mockReturnValue(false);
      if (change === 'endpoint') setUrl('http://127.0.0.1:5096');
      if (change === 'admission-reset') setAccount(undefined);
      if (change === 'account-change') setAccount(knownAccount(456, 'birth-2'));
      expect(monitor.canReuse()).toBe(false);
      expect(monitor.requiresVerification).toBe(true);
      expect(inspect).not.toHaveBeenCalled();
    }
  );

  it.each([
    { kind: 'unknown' },
    { ...knownAccount(), kind: 'different-user' },
    { kind: 'same-user', identity: 'incomplete' },
    { ...knownAccount(), identity: 'mismatched-pid' },
  ] satisfies LocalServerAccount[])(
    'never grants background reuse to unverified or foreign account %j',
    async (account) => {
      const { monitor, setAccount, inspect } = setup();
      monitor.reset();
      setAccount(account);
      monitor.confirm(account, monitor.generation);
      expect(monitor.canReuse()).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(inspect).not.toHaveBeenCalled();
    }
  );

  it('discards late observations after reset without reviving the monitor', async () => {
    const { monitor, inspect, diagnostic } = setup();
    let resolve!: (value: LocalServerAccount) => void;
    inspect.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const generation = monitor.generation;
    await vi.advanceTimersByTimeAsync(30_000);
    monitor.reset();
    resolve(knownAccount(456));
    await vi.advanceTimersByTimeAsync(0);
    monitor.confirm(knownAccount(), generation);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(monitor.canReuse()).toBe(false);
    expect(monitor.requiresVerification).toBe(false);
    expect(inspect).toHaveBeenCalledOnce();
    expect(diagnostic).not.toHaveBeenCalled();
  });

  it('does not let an old pending observation invalidate a freshly confirmed connection', async () => {
    const { monitor, inspect, setAccount, diagnostic } = setup();
    let resolve!: (value: LocalServerAccount) => void;
    inspect.mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    await vi.advanceTimersByTimeAsync(30_000);
    monitor.invalidate();
    const replacement = knownAccount(456, 'birth-2');
    setAccount(replacement);
    monitor.confirm(replacement, monitor.generation);
    resolve({ ...knownAccount(), kind: 'different-user' });
    await vi.advanceTimersByTimeAsync(0);
    expect(monitor.canReuse()).toBe(true);
    expect(diagnostic).not.toHaveBeenCalled();
    monitor.reset();
  });
});
