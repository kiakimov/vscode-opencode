import { flush as flushSolid, createSignal } from 'solid-js';
import { render } from '@solidjs/web';
import { expect, it } from 'vitest';
import { WindowedSessionItems } from './WindowedSessionItems';

it('bounds mounted rows and retains distant keyboard and action owners', () => {
  const container = document.createElement('div');
  container.className = 'session-list-scroll';
  document.body.append(container);
  const [focused, setFocused] = createSignal(-1);
  const ids = Array.from({ length: 2000 }, (_, index) => `session-${index}`);
  const dispose = render(
    () => (
      <WindowedSessionItems ids={ids} focusedIndex={focused()} retainedIds={['session-1999']}>
        {(id, index, observe) => (
          <div ref={observe} data-session-id={id}>
            {index()}
          </div>
        )}
      </WindowedSessionItems>
    ),
    container
  );
  flushSolid();
  try {
    expect(container.querySelectorAll('[data-session-id]').length).toBeLessThan(30);
    expect(container.querySelector('[data-session-id="session-1999"]')).not.toBeNull();
    setFocused(1000);
    flushSolid();
    expect(container.querySelector('[data-session-id="session-1000"]')?.textContent).toBe('1000');
    container.scrollTop = 64 * 1500;
    container.dispatchEvent(new Event('scroll'));
    flushSolid();
    expect(container.querySelector('[data-session-id="session-1500"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-session-id]').length).toBeLessThan(35);
  } finally {
    dispose();
    flushSolid();
    container.remove();
    flushSolid();
  }
});

it('keeps spacer and row nodes when a scroll does not change the mounted range', async () => {
  const container = document.createElement('div');
  container.className = 'session-list-scroll';
  document.body.append(container);
  const ids = Array.from({ length: 2000 }, (_, index) => `session-${index}`);
  const dispose = render(
    () => (
      <WindowedSessionItems ids={ids} focusedIndex={-1} retainedIds={[]}>
        {(id, _index, observe) => <div ref={observe} data-session-id={id} />}
      </WindowedSessionItems>
    ),
    container
  );
  flushSolid();
  try {
    container.scrollTop = 64 * 1000;
    container.dispatchEvent(new Event('scroll'));
    flushSolid();
    let replacedNodes = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) replacedNodes += record.removedNodes.length;
    });
    observer.observe(container, { childList: true });
    // Each step stays inside the same 64 px row, so the rendered range is unchanged.
    for (const offset of [1, 2, 3, 4, 5, 6, 7, 8]) {
      container.scrollTop = 64 * 1000 + offset;
      container.dispatchEvent(new Event('scroll'));
      flushSolid();
    }
    await Promise.resolve();
    observer.disconnect();
    // Baseline before W7: the two spacers were recreated on every scroll event.
    expect(replacedNodes).toBe(0);
  } finally {
    dispose();
    flushSolid();
    container.remove();
    flushSolid();
  }
});
