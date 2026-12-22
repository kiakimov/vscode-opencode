/* oxlint-disable anti-slop/no-unknown-parameters -- The emitter fake forwards arbitrary error payloads to verify runtime normalization. */
import { describe, expect, it, vi } from 'vitest';
import { ServerLifecycleStateMachine } from './server-lifecycle';

describe('ServerLifecycleStateMachine', () => {
  it('tracks starts and cancels stale starts after dispose', () => {
    const lifecycle = new ServerLifecycleStateMachine();
    const disposeGeneration = lifecycle.beginStart();

    expect(lifecycle.phase).toBe('starting');
    expect(lifecycle.isCurrentGeneration(disposeGeneration)).toBe(true);

    lifecycle.beginDispose('cancelled');

    expect(lifecycle.phase).toBe('disposing');
    expect(lifecycle.isDisposing).toBe(true);
    expect(lifecycle.isCurrentGeneration(disposeGeneration)).toBe(false);
    expect(() => lifecycle.throwIfStartCancelled(disposeGeneration, 'cancelled')).toThrow(
      'cancelled'
    );
  });

  it('caches a start promise until it settles', async () => {
    const lifecycle = new ServerLifecycleStateMachine();
    lifecycle.beginStart();

    const factory = vi.fn(async () => 'http://127.0.0.1:4096');
    const first = lifecycle.setStartPromise(factory);
    const second = lifecycle.setStartPromise(factory);

    expect(first).toBe(second);
    expect(factory).toHaveBeenCalledTimes(1);

    await expect(first).resolves.toBe('http://127.0.0.1:4096');
    expect(lifecycle.phase).toBe('idle');
  });

  it('aborts a start but waits for its underlying work to settle', async () => {
    const lifecycle = new ServerLifecycleStateMachine();
    let finishWork!: () => void;
    const work = new Promise<void>((resolve) => {
      finishWork = resolve;
    });
    let operationSignal: AbortSignal | undefined;
    const start = lifecycle.setStartPromise(async (signal) => {
      operationSignal = signal;
      lifecycle.beginStart();
      await work;
      if (signal.aborted) throw signal.reason;
      return 'started';
    });
    const result = start.then(
      () => null,
      (err: unknown) => err
    );

    lifecycle.beginDispose('cancelled');
    let settled = false;
    void result.then(() => {
      settled = true;
    });
    await Promise.resolve();

    expect(operationSignal?.aborted).toBe(true);
    expect(settled).toBe(false);

    finishWork();

    expect(await result).toEqual(expect.objectContaining({ message: 'cancelled' }));
    await lifecycle.waitForOperationsSettlement();
    expect(settled).toBe(true);
  });

  it('cancels a replaced start without invalidating the generation', async () => {
    const lifecycle = new ServerLifecycleStateMachine();
    const generation = lifecycle.beginStart();
    const start = lifecycle.setStartPromise(
      (signal) =>
        new Promise<string>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason));
        })
    );

    lifecycle.cancelStart('replaced');

    await expect(start).rejects.toThrow('replaced');
    expect(lifecycle.isCurrentGeneration(generation)).toBe(true);
    expect(lifecycle.phase).toBe('idle');
  });
});
