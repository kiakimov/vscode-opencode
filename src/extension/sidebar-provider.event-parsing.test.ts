/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters -- The protocol module is wrapped, not replaced, so listeners keep real parsing of raw server events while the test counts it. */
import { describe, expect, it, vi } from 'vitest';
import type * as Protocol from '../shared/protocol';
import type { ServerEvent } from '../shared/protocol';

const { parseServerEventMock } = vi.hoisted(() => ({
  parseServerEventMock: vi.fn<(value: unknown) => ServerEvent | null>(),
}));

vi.mock('../shared/protocol', async (importOriginal) => {
  const actual = await importOriginal<typeof Protocol>();
  parseServerEventMock.mockImplementation(actual.parseServerEvent);
  return { ...actual, parseServerEvent: parseServerEventMock };
});

import { parseServerEvent } from '../shared/protocol';
import { createSidebarProviderInstance } from './sidebar-provider.test-support';

type ServerEventListener = (event: unknown, parsed?: ServerEvent | null) => void;

describe('SidebarProvider server event parsing', () => {
  it('reuses the server-parsed event in every provider event listener', async () => {
    const { server } = await createSidebarProviderInstance();
    const raw = {
      type: 'session.status',
      properties: { sessionID: 'ses_parse', status: { type: 'busy' } },
      directory: '/repo',
    };
    const parsed = parseServerEvent(raw);
    // SAFETY: The provider registers only server event listeners under the `event` name.
    const listeners = server.on.mock.calls
      .filter(([name]) => name === 'event')
      .map(([, listener]) => listener as ServerEventListener);
    parseServerEventMock.mockClear();

    for (const listener of listeners) listener(raw, parsed);

    // The bridge and the provider's own observers each used to parse the raw event again.
    expect(listeners).toHaveLength(2);
    expect(parseServerEventMock).not.toHaveBeenCalled();
  });
});
