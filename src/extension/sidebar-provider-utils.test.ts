import { describe, expect, it } from 'vitest';
import type { ServerEvent } from '../shared/protocol';
import {
  asRecord,
  getSessionIdsForEvent,
  getWorkspaceSessionIdsForEvent,
  parseModelRoute,
} from './sidebar-provider-utils';

describe('sidebar-provider utils', () => {
  it('coerces record-like values', () => {
    expect(asRecord({ ok: true })).toEqual({ ok: true });
    expect(asRecord(null)).toBeUndefined();
    expect(asRecord('nope')).toBeUndefined();
  });

  it('parses model routes and extracts session ids from events', () => {
    expect(parseModelRoute('openai/gpt-5')).toEqual({ providerID: 'openai', modelID: 'gpt-5' });
    expect(parseModelRoute('invalid')).toBeNull();

    const event: ServerEvent = {
      type: 'message.part.updated',
      properties: {
        sessionID: 'session-root',
        info: { id: 'message-1', sessionID: 'session-info' },
        part: { sessionID: 'session-part' },
      },
    };

    expect(getSessionIdsForEvent(event)).toEqual([
      'session-root',
      'message-1',
      'session-info',
      'session-part',
    ]);
    expect(getWorkspaceSessionIdsForEvent(event)).toEqual([
      'session-root',
      'session-info',
      'session-part',
    ]);
  });
});
