import { describe, expect, it } from 'vitest';
import { projectedServerEvent, projectV2Event } from './events';

describe('projectV2Event', () => {
  it('passes a plugin update through so providers and limits refresh', () => {
    const event = {
      id: 'evt_plugin',
      type: 'plugin.updated',
      created: 1,
      location: { directory: '/repo' },
      data: {},
    };

    const [projected] = projectV2Event(event);

    expect(projected).toBe(event);
    expect(projectedServerEvent(projected)?.type).toBe('plugin.updated');
  });
});
