import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStopEscape, STOP_ESCAPE_WINDOW_MS } from './stop-escape';

let cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

function setup(initialKey: string | null = 'ses_one:1') {
  let time = 1_000;
  let key = initialKey;
  const stop = vi.fn();
  const hint = vi.fn();
  const handlers = createStopEscape({ stopKey: () => key, stop, hint, now: () => time });
  window.addEventListener('keydown', handlers.capture, true);
  window.addEventListener('keydown', handlers.bubble);
  cleanups.push(() => {
    window.removeEventListener('keydown', handlers.capture, true);
    window.removeEventListener('keydown', handlers.bubble);
  });
  const press = async (init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      ...init,
    });
    document.body.dispatchEvent(event);
    await Promise.resolve();
    return event;
  };
  return {
    stop,
    hint,
    press,
    advance: (ms: number) => (time += ms),
    setKey: (next: string | null) => (key = next),
  };
}

describe('double Escape to stop', () => {
  it('explains the first press and stops on a second press in time', async () => {
    const { stop, hint, press, advance } = setup();
    const first = await press();
    expect(Object.hasOwn(first, 'openCodeHandled')).toBe(true);
    expect(hint).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
    advance(STOP_ESCAPE_WINDOW_MS);
    await press();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('starts over when the second press comes too late', async () => {
    const { stop, hint, press, advance } = setup();
    await press();
    advance(STOP_ESCAPE_WINDOW_MS + 1);
    await press();
    expect(stop).not.toHaveBeenCalled();
    expect(hint).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a modifier', { shiftKey: true }],
    ['another key', { key: 'Enter' }],
  ])('starts over after %s between the presses', async (_case, init) => {
    const { stop, press } = setup();
    await press();
    await press(init);
    await press();
    expect(stop).not.toHaveBeenCalled();
  });

  it('starts over after a press that a menu stopped before it bubbled', async () => {
    const { stop, press } = setup();
    await press();
    const swallow = (event: Event) => event.stopPropagation();
    document.body.addEventListener('keydown', swallow, { once: true });
    await press();
    await press();
    expect(stop).not.toHaveBeenCalled();
  });

  it('lets a preview registered later claim the Escape', async () => {
    const { stop, hint, press } = setup();
    await press();
    const closePreview = (event: KeyboardEvent) => event.preventDefault();
    window.addEventListener('keydown', closePreview, { once: true });
    await press();
    expect(stop).not.toHaveBeenCalled();
    expect(hint).toHaveBeenCalledTimes(1);
    // The first free press after the preview closes starts a new confirmation.
    await press();
    expect(stop).not.toHaveBeenCalled();
    await press();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('does not carry the first press to another turn', async () => {
    const { stop, press, setKey } = setup();
    await press();
    setKey('ses_one:2');
    await press();
    expect(stop).not.toHaveBeenCalled();
  });

  it('leaves Escape alone while nothing can be stopped', async () => {
    const { stop, hint, press } = setup(null);
    const event = await press();
    expect(Object.hasOwn(event, 'openCodeHandled')).toBe(false);
    await press();
    expect(stop).not.toHaveBeenCalled();
    expect(hint).not.toHaveBeenCalled();
  });

  it('ignores an Escape the composer already consumed', async () => {
    const { stop, hint, press } = setup();
    const consume = (event: Event) => event.preventDefault();
    document.body.addEventListener('keydown', consume);
    cleanups.push(() => document.body.removeEventListener('keydown', consume));
    await press();
    await press();
    expect(hint).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
  });
});
