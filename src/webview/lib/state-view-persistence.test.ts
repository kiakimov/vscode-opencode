import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InitialWebviewState } from '../../shared/protocol';
import type { UnknownRecord } from '../../shared/type-utils';

let savedState: UnknownRecord;

function installView(workspacePath: string, surface: 'sidebar' | 'editor' = 'sidebar') {
  const initialState: Partial<InitialWebviewState> = {
    editorContext: {
      workspacePath,
      activeFile: null,
      selection: null,
      diagnostics: [],
    },
    webviewContext: {
      viewId: surface === 'sidebar' ? 'sidebar' : 'editor-1',
      surface,
      initialRoute: { type: 'new-session' },
    },
  };
  // SAFETY: This fixture installs the same bootstrap and view-state APIs as the extension host.
  const hostWindow = window as {
    __initialWebviewState?: Partial<InitialWebviewState>;
    __vscodeWebviewState?: {
      getState(): UnknownRecord;
      setState(state: UnknownRecord): void;
    };
  };
  hostWindow.__initialWebviewState = initialState;
  hostWindow.__vscodeWebviewState = {
    getState: () => savedState,
    setState: (value) => {
      savedState = value;
    },
  };
}

beforeEach(() => {
  vi.resetModules();
  flushSolid();
  window.localStorage.clear();
  flushSolid();
  savedState = {};
  installView('/repo-a');
  flushSolid();
});

afterEach(() => {
  // SAFETY: These optional globals belong to this test's host fixture.
  const hostWindow = window as { __initialWebviewState?: unknown };
  delete hostWindow.__initialWebviewState;
  delete window.__vscodeWebviewState;
});

describe('main chat view persistence', () => {
  it('keeps the folder view in VS Code state, not in the webview origin storage', async () => {
    const persistence = await import('./state-view-persistence');
    flushSolid();
    persistence.persistLastOpenedView(
      { type: 'session', sessionId: 'session-a', directory: '/repo-a' },
      1
    );
    persistence.persistActiveSessionId('session-a');

    expect(savedState['opencode.lastOpenedView:/repo-a']).toEqual({
      type: 'session',
      sessionId: 'session-a',
      directory: '/repo-a',
      timestamp: 1,
    });
    expect(savedState['opencode.lastActiveSessionId:/repo-a']).toBe('session-a');
    expect(window.localStorage.getItem('opencode.lastOpenedView:/repo-a')).toBeNull();
  });

  it('keeps separate views and active sessions for each selected folder', async () => {
    const persistence = await import('./state-view-persistence');
    flushSolid();
    const { setState } = await import('./app-state');
    flushSolid();
    persistence.persistLastOpenedView(
      { type: 'session', sessionId: 'session-a', directory: '/repo-a' },
      1
    );
    persistence.persistActiveSessionId('session-a');

    setState(storePath('editorContext', 'workspacePath', '/repo-b'));
    flushSolid();
    persistence.persistLastOpenedView({ type: 'sessions-list' }, 2);
    persistence.persistActiveSessionId('session-b');

    expect(savedState['opencode.lastOpenedView:/repo-a']).toMatchObject({ sessionId: 'session-a' });
    expect(savedState['opencode.lastActiveSessionId:/repo-a']).toBe('session-a');
    expect(savedState['opencode.lastOpenedView:/repo-b']).toEqual({
      type: 'sessions-list',
      timestamp: 2,
    });
    expect(savedState['opencode.lastActiveSessionId:/repo-b']).toBe('session-b');
  });

  it('normalizes Windows folder identities', async () => {
    installView('C:\\Repo');
    flushSolid();
    const persistence = await import('./state-view-persistence');
    flushSolid();
    const { setState } = await import('./app-state');
    flushSolid();
    persistence.persistLastOpenedView({ type: 'new-session' }, 3);
    setState(storePath('editorContext', 'workspacePath', 'c:/repo/'));
    flushSolid();
    persistence.persistLastOpenedView({ type: 'sessions-list' }, 4);

    const views = Object.entries(savedState).filter(([key]) =>
      key.startsWith('opencode.lastOpenedView:')
    );
    expect(views).toHaveLength(1);
    expect(views[0]?.[1]).toEqual({ type: 'sessions-list', timestamp: 4 });
  });

  it('keeps editor routes in the unscoped state used by the panel serializer', async () => {
    installView('/repo-a', 'editor');
    flushSolid();
    const persistence = await import('./state-view-persistence');
    flushSolid();
    persistence.persistLastOpenedView(
      { type: 'session', sessionId: 'editor-session', directory: '/repo-a' },
      4
    );
    expect(savedState['opencode.lastOpenedView']).toMatchObject({ sessionId: 'editor-session' });
    expect(savedState['opencode.lastOpenedView:/repo-a']).toBeUndefined();
  });
});
