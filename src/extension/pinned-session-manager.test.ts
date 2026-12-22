/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- SAFETY: The Memento fixture stores opaque persisted values and the tests inspect controlled private state. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { PinnedSessionManager } from './pinned-session-manager';

const stored = { value: undefined as unknown };
const persistence = {
  get<T>(_key: string): T | undefined {
    return stored.value as T | undefined;
  },
  set: vi.fn(async (_key: string, value: unknown) => {
    stored.value = value;
  }),
  remove: vi.fn((_key: string) => undefined),
} satisfies Persistence;

describe('PinnedSessionManager', () => {
  beforeEach(() => {
    stored.value = undefined;
    vi.clearAllMocks();
  });

  it('loads unique valid session ids', () => {
    stored.value = ['session-1', '', 42, 'session-1', 'session-2'];

    expect(new PinnedSessionManager(persistence).list()).toEqual(['session-1', 'session-2']);
  });

  it('removes several sessions in one write and skips the write when none is listed', async () => {
    stored.value = ['session-1', 'session-2', 'session-3'];
    const onChanged = vi.fn();
    const manager = new PinnedSessionManager(persistence, onChanged);

    await expect(manager.remove(['session-1', 'session-3', 'missing'])).resolves.toEqual([
      'session-2',
    ]);
    await expect(manager.remove(['missing'])).resolves.toEqual(['session-2']);

    expect(persistence.set).toHaveBeenCalledOnce();
    expect(stored.value).toEqual(['session-2']);
    expect(onChanged).toHaveBeenCalledExactlyOnceWith(['session-2']);
  });

  it('hides sessions from the list without changing storage', async () => {
    stored.value = ['session-1', 'session-2'];
    const onChanged = vi.fn();
    const manager = new PinnedSessionManager(persistence, onChanged);

    manager.setHidden(['session-1']);
    manager.setHidden(['session-1']);
    await manager.setPinned('session-3', true);

    expect(manager.list()).toEqual(['session-3', 'session-2']);
    expect(manager.listStored()).toEqual(['session-3', 'session-1', 'session-2']);
    expect(stored.value).toEqual(['session-3', 'session-1', 'session-2']);
    expect(onChanged.mock.calls).toEqual([[['session-2']], [['session-3', 'session-2']]]);
  });

  it('persists pin and unpin changes', async () => {
    const manager = new PinnedSessionManager(persistence);

    await expect(manager.setPinned('session-1', true)).resolves.toEqual(['session-1']);
    await expect(manager.setPinned('session-2', true)).resolves.toEqual(['session-2', 'session-1']);
    await expect(manager.setPinned('session-1', false)).resolves.toEqual(['session-2']);
    expect(stored.value).toEqual(['session-2']);
  });

  it('adds a missing session once without reordering and serializes with unpinning', async () => {
    const manager = new PinnedSessionManager(persistence);
    await manager.setPinned('session-1', true);
    await manager.setPinned('session-2', true);

    await expect(manager.pinIfAbsent('session-1')).resolves.toEqual(['session-2', 'session-1']);
    expect(persistence.set).toHaveBeenCalledTimes(2);

    // A prompt accepted while Close session is still saving still marks the session active.
    const closing = manager.setPinned('session-2', false);
    const prompted = manager.pinIfAbsent('session-2');
    await closing;
    await expect(prompted).resolves.toEqual(['session-2', 'session-1']);
    expect(stored.value).toEqual(['session-2', 'session-1']);
  });

  it('publishes committed pins even when the caller stopped waiting for its response', async () => {
    let finishWrite: (() => void) | undefined;
    persistence.set.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishWrite = resolve;
        })
    );
    const changed = vi.fn();
    const manager = new PinnedSessionManager(persistence, changed);
    const pending = manager.setPinned('session-1', true);
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();
    expect(manager.list()).toEqual([]);

    finishWrite?.();
    await pending;
    expect(changed).toHaveBeenCalledExactlyOnceWith(['session-1']);
    // The broadcast is a detached snapshot, not the manager's mutable state.
    changed.mock.calls[0]![0].push('foreign-session');
    expect(manager.list()).toEqual(['session-1']);
  });

  it('publishes serialized reorder and unpin snapshots, but not failed writes', async () => {
    stored.value = ['session-1', 'session-2'];
    const changed = vi.fn();
    const manager = new PinnedSessionManager(persistence, changed);
    await Promise.all([
      manager.reorder('session-1', 'session-2'),
      manager.setPinned('session-2', false),
    ]);
    expect(changed.mock.calls).toEqual([[['session-2', 'session-1']], [['session-1']]]);
    persistence.set.mockRejectedValueOnce(new Error('write failed'));
    await expect(manager.setPinned('session-3', true)).rejects.toThrow('write failed');
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('reorders pinned sessions', async () => {
    stored.value = ['session-1', 'session-2', 'session-3'];
    const manager = new PinnedSessionManager(persistence);

    await expect(manager.reorder('session-1', 'session-3')).resolves.toEqual([
      'session-2',
      'session-3',
      'session-1',
    ]);
    await expect(manager.reorder('session-1', 'session-2')).resolves.toEqual([
      'session-1',
      'session-2',
      'session-3',
    ]);
    expect(stored.value).toEqual(['session-1', 'session-2', 'session-3']);
  });

  it('rejects reorder requests for unpinned sessions', async () => {
    stored.value = ['session-1'];
    const manager = new PinnedSessionManager(persistence);

    await expect(manager.reorder('session-1', 'session-2')).rejects.toThrow(
      'Pinned session not found'
    );
    expect(persistence.set).not.toHaveBeenCalled();
  });

  it('keeps memory unchanged when persistence fails', async () => {
    stored.value = ['session-1'];
    const manager = new PinnedSessionManager(persistence);
    persistence.set.mockRejectedValueOnce(new Error('write failed'));

    await expect(manager.setPinned('session-2', true)).rejects.toThrow('write failed');
    expect(manager.list()).toEqual(['session-1']);
  });

  it('keeps reorder state unchanged when persistence fails', async () => {
    stored.value = ['session-1', 'session-2'];
    const manager = new PinnedSessionManager(persistence);
    persistence.set.mockRejectedValueOnce(new Error('write failed'));

    await expect(manager.reorder('session-1', 'session-2')).rejects.toThrow('write failed');
    expect(manager.list()).toEqual(['session-1', 'session-2']);
  });
});
