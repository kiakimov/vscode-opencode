/** Two Escape presses within this time stop the running turn. */
export const STOP_ESCAPE_WINDOW_MS = 1_000;
/** Shown after the first press, for as long as the second press counts. */
export const STOP_ESCAPE_HINT = 'Press Escape again to stop';

/**
 * Stops the running turn on a double Escape, as the Stop button does. The first press only
 * explains the second one. A press counts only when nothing else handled it, and the second
 * press must follow the first directly, for the same turn, within the time window.
 */
export function createStopEscape(options: {
  /** Identifies the turn Escape can stop now, or null when nothing can be stopped. */
  stopKey: () => string | null;
  stop: () => void;
  hint: () => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  // Counts every key press, including ones a menu stops before they bubble here.
  let presses = 0;
  let armed: { key: string; press: number; at: number } | null = null;

  /** Window capture listener: sees each key press before any handler can consume it. */
  const capture = (event: KeyboardEvent) => {
    if (!event.repeat) presses += 1;
  };

  /** Window bubbling listener: runs after the composer and handlers already open. */
  const bubble = (event: KeyboardEvent) => {
    if (
      event.key !== 'Escape' ||
      event.repeat ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.isComposing ||
      event.defaultPrevented ||
      // SAFETY: Capture-phase OpenCode handlers mark the events they already consumed.
      (event as KeyboardEvent & { openCodeHandled?: boolean }).openCodeHandled
    )
      return;
    const key = options.stopKey();
    if (key === null) return;
    const press = presses;
    // While work runs, Escape belongs to Stop, not to session navigation.
    Object.assign(event, { openCodeHandled: true });
    // A preview or menu opened later listens after this one; let it claim the press first.
    queueMicrotask(() => {
      if (event.defaultPrevented || options.stopKey() !== key) {
        armed = null;
        return;
      }
      const time = now();
      if (
        armed !== null &&
        armed.key === key &&
        armed.press === press - 1 &&
        time - armed.at <= STOP_ESCAPE_WINDOW_MS
      ) {
        armed = null;
        options.stop();
        return;
      }
      armed = { key, press, at: time };
      options.hint();
    });
  };

  return { capture, bubble };
}
