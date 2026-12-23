import { createRoot, createSignal, flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, describe, expect, it } from 'vitest';
import { setState } from '../../lib/state';
import { createItemEntrances } from './item-entrances';

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  setState(storePath('activeSessionId', null));
  flushSolid();
});

function mountEntrances(initialIds: string[]) {
  const [messageIds, setMessageIds] = createSignal(initialIds);
  const entrances = createRoot((disposeRoot) => {
    dispose = disposeRoot;
    return createItemEntrances({
      followRequested: true,
      nativeScrollbarActive: false,
      mountedMessageRows: new Map(),
      messageIds,
      onMeasuredAppend: () => {},
    });
  });
  flushSolid();
  return { entrances, setMessageIds };
}

/** Switches the shown session the way a tab does: the list empties, then the transcript loads. */
async function switchSession(
  setMessageIds: (ids: string[]) => void,
  sessionId: string,
  ids: string[]
) {
  setState(storePath('activeSessionId', sessionId));
  setMessageIds([]);
  flushSolid();
  setMessageIds(ids);
  flushSolid();
  await Promise.resolve();
}

describe('createItemEntrances', () => {
  it('animates parts that stream into the shown session once', async () => {
    setState(storePath('activeSessionId', 'session-a'));
    const { entrances } = mountEntrances(['a-1']);
    await Promise.resolve();

    expect(entrances.claimAssistantItemReveal('a-1', 'part:new')).toBe(true);
    expect(entrances.claimAssistantItemReveal('a-1', 'part:new')).toBe(false);
  });

  it('does not replay entrances of parts shown before a direct switch away and back', async () => {
    setState(storePath('activeSessionId', 'session-a'));
    const { entrances, setMessageIds } = mountEntrances(['a-1']);
    await Promise.resolve();
    expect(entrances.claimAssistantItemReveal('a-1', 'part:shown')).toBe(true);

    await switchSession(setMessageIds, 'session-b', ['b-1']);
    await switchSession(setMessageIds, 'session-a', ['a-1']);

    // A part the user already saw remounts after the transcript refresh without an entrance.
    expect(entrances.claimAssistantItemReveal('a-1', 'part:shown')).toBe(false);
    expect(entrances.claimAssistantItemReveal('a-1', 'part:streamed-later')).toBe(true);
  });
});
