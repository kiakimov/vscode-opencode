import { describe, expect, it } from 'vitest';
import { HiddenSessionManager } from '../../hidden-session-manager';
import { parseServerEvent } from '../../../shared/protocol';
import { asRecord } from '../../../shared/type-utils';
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

describe('V2 session.created projection', () => {
  const created = (title: string, data: { metadata?: object; permissions?: object[] }) => ({
    id: 'evt_created',
    type: 'session.created',
    created: 5,
    location: { directory: '/repo' },
    data: { sessionID: 'ses_new', title, location: { directory: '/repo' }, ...data },
  });
  // Another client can write any metadata to the server session.
  const foreignMetadata = {
    openCodeInternal: 'commit-message',
    opencode: { permissionMode: 'full' },
  };

  it('drops server metadata and projects rules for helper detection in another window', () => {
    const [projected] = projectV2Event(
      created('OpenCode commit message: 1', {
        metadata: foreignMetadata,
        permissions: [
          { action: 'shell', resource: '*', effect: 'deny' },
          { action: '*', resource: '*', effect: 'deny' },
          { action: 'StructuredOutput', resource: '*', effect: 'allow' },
        ],
      })
    );
    const event = parseServerEvent(projected);
    const info = asRecord(asRecord(event?.properties)?.info);

    expect(info).not.toHaveProperty('metadata');
    expect(info?.permission).toEqual([
      { permission: 'bash', pattern: '*', action: 'deny' },
      { permission: '*', pattern: '*', action: 'deny' },
      { permission: 'StructuredOutput', pattern: '*', action: 'allow' },
    ]);
    // A window that did not create the helper still hides it.
    const hidden = new HiddenSessionManager();
    if (event) hidden.observeEvent(event);
    expect(hidden.isHidden('ses_new')).toBe(true);
  });

  it('does not hide an ordinary session whose server metadata claims a helper marker', () => {
    const event = parseServerEvent(
      projectV2Event(created('Fix the parser', { metadata: foreignMetadata }))[0]
    );
    const hidden = new HiddenSessionManager();
    if (event) hidden.observeEvent(event);
    expect(hidden.isHidden('ses_new')).toBe(false);
  });
});
