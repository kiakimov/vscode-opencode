import {
  createEffect,
  createMemo,
  createRoot,
  createSignal,
  flush as flushSolid,
  reconcile,
} from 'solid-js';
import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider, Session } from '../../types';
import type { SessionDiffSummary } from '../../../shared/protocol';
import type { SessionListFilter } from '../../lib/session-history';
import { readSessionListOptions } from '../../../shared/session-list-options';
import { isRecord } from '../../../shared/type-utils';
import { client } from '../../lib/client';
import {
  applyPinnedSessionsSync,
  error,
  markSessionResponseCompleted,
  markSessionResponseInterrupted,
  markSessionSeen,
  setSessions,
  setError,
  setShowSessionPicker,
  setState,
  showSessionPicker,
  state as appState,
} from '../../lib/state';
import { selectSession } from '../../hooks/useOpenCode';
import * as stateModule from '../../lib/state';
import {
  getSessionDiffSummaryStateForTests,
  resetSessionDiffSummaryStateForTests,
  deriveSessionIndicators,
  createStableSessionIndicators,
  sameSessionIndicators,
  arrangeSubagentSessions,
  getNestedSessionFolders,
  getSessionStatusIndicatorKind,
  getSubagentSessionsForParent,
  isRunningSession,
  SessionListSectionHeader,
  SessionListView,
} from './SessionListView';
import { SessionActionFeedback } from './SessionActionFeedback';
import { fixture } from '../../test-fixtures';
import { hasNestedSubagents, setSubagentListView } from '../../lib/subagent-list-view';
import {
  clipboardCheckIcon,
  compressIcon,
  gitIcon,
  flashSolidIcon,
  forwardMessageIcon,
  hourglassIcon,
  pasteClipboardIcon,
  squareIcon,
  warningCircleIcon,
} from '../../lib/ui-icons';
import { toCssUrl } from '../UiIcon';
import * as locationActions from './session-location-actions';
import { resetSessionGoalStoreForTests } from '../../lib/stores/session-goal-store';

type TestRuntimeValue =
  | string
  | number
  | boolean
  | bigint
  | symbol
  | null
  | undefined
  | TestRuntimeObject
  | readonly TestRuntimeValue[];
interface TestRuntimeObject {
  readonly [key: string]: TestRuntimeValue;
  readonly type?: string;
  readonly id?: string | number;
  readonly message?: string;
}

const renameSessionMock = vi.hoisted(() => vi.fn());
const reloadSessionsMock = vi.hoisted(() => vi.fn());
const loadMoreSessionsMock = vi.hoisted(() => vi.fn());

/* oxlint-disable anti-slop/no-module-mocking -- These tests exercise SessionListView's useOpenCode module integration. */
vi.mock('../../hooks/useOpenCode', () => ({
  deleteSession: vi.fn(),
  deleteSessionPermanently: vi.fn(),
  emptyRecycleBin: vi.fn(),
  restoreSession: vi.fn(),
  renameSession: renameSessionMock,
  reloadSessions: reloadSessionsMock,
  loadMoreSessions: loadMoreSessionsMock,
  selectSession: vi.fn(),
}));

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;
const originalIntersectionObserver = globalThis.IntersectionObserver;

function session(id: string, updated: number, overrides: Partial<Session> = {}): Session {
  return {
    id,
    projectID: 'project-1',
    directory: '/repo',
    title: id,
    version: '1',
    time: { created: updated - 1_000, updated },
    summary: { files: 0, additions: 0, deletions: 0 },
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function openSessionActions(row: HTMLElement, x = 40, y = 50) {
  row.dispatchEvent(
    new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: x,
      clientY: y,
    })
  );
  flushSolid();
}

function applyState(setter: Parameters<typeof setState>[0]) {
  setState(setter);
  flushSolid();
}

function clearStateRecord(
  key: 'sessionSelectedModels' | 'completedSessionResponses' | 'interruptedSessionResponses'
) {
  applyState((draft) => {
    const current = draft[key];
    if (current === null || current === undefined) draft[key] = {};
    else reconcile({})(current);
  });
}

function resetResponseAndLoadState() {
  clearStateRecord('completedSessionResponses');
  clearStateRecord('interruptedSessionResponses');
  applyState(storePath('sessionsLoadError', null));
  applyState(storePath('sessionsHasMore', false));
  applyState(storePath('sessionsLoadingMore', false));
  applyState(storePath('sessionsPaginationError', null));
  applyState(storePath('recycleBinLoadError', null));
  setError(null);
  flushSolid();
}

function openRepoWorkspace() {
  applyState(
    storePath('editorContext', {
      workspacePath: '/repo',
      workspaceFolders: [{ name: 'Repo', path: '/repo' }],
      activeFile: null,
      selection: null,
      diagnostics: [],
    })
  );
}

function unmount() {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
}

function seedSessions(sessions: Session[]) {
  setSessions(sessions);
  flushSolid();
}

function renderSessionList() {
  cleanup = render(() => <SessionListView />, container);
  flushSolid();
}

function click(target: HTMLElement) {
  target.click();
  flushSolid();
}

function clickMenuItem(label: string) {
  click(
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(
      (button) => button.textContent?.trim() === label
    )!
  );
}

function mockEmptyDiffSummary(overrides: Partial<SessionDiffSummary> = {}) {
  return vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
    files: 0,
    additions: 0,
    deletions: 0,
    tokens: 0,
    durationMs: 0,
    activeStartedAt: null,
    ...overrides,
  });
}

/** Installs a bridge sender; the default rejects payloads postMessage could not clone. */
function installBridgeSender(
  send = vi.fn((message: TestRuntimeValue) => {
    structuredClone(message);
  })
) {
  // SAFETY: The fixture provides the bridge callback used by postMessage.
  (window as { __sendToExtension?: (message: TestRuntimeValue) => void }).__sendToExtension = send;
  return send;
}

function restoreRealTimers() {
  // Unmounting a focused input queues jsdom's focus fixup on its rendering interval.
  // Finish that frame before discarding fake timers, or later frames can stall.
  vi.advanceTimersToNextFrame();
  vi.useRealTimers();
}

function createDragDataTransfer() {
  const values = new Map<string, string>();
  const types: string[] = [];
  // SAFETY: The fixture provides the DataTransfer fields exercised by these drag tests.
  return fixture<DataTransfer>({
    types,
    effectAllowed: 'uninitialized',
    dropEffect: 'none',
    setData(type: string, value: string) {
      values.set(type, value);
      if (!types.includes(type)) types.push(type);
    },
    getData(type: string) {
      return values.get(type) ?? '';
    },
    setDragImage: vi.fn(),
  });
}

function dispatchDragEvent(target: Element, type: string, dataTransfer: DataTransfer) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
  target.dispatchEvent(event);
  return event;
}

describe('deriveSessionIndicators', () => {
  it.each(['local', 'metadata'] as const)(
    'counts %s child compaction as active work on both child and parent',
    (source) => {
      const sessions = [
        session('root', 1),
        session('child', 2, {
          parentID: 'root',
          time: { created: 1, updated: 2, compacting: source === 'metadata' ? 3 : undefined },
        }),
      ];
      seedSessions(sessions);
      if (source === 'local') setState(storePath('compactingSessionIds', ['child']));
      flushSolid();
      applyState(
        storePath('sessionStatus', {
          root: { type: 'idle' },
          child: { type: 'idle' },
        })
      );
      applyState(storePath('completedSessionResponses', { root: 10, child: 10 }));
      applyState(storePath('lastSeenSessions', { root: 0, child: 0 }));

      const indicators = deriveSessionIndicators(sessions, new Set(['child']));
      expect([...indicators.runningIds].toSorted()).toEqual(['child', 'root']);
      expect([...indicators.compactingIds].toSorted()).toEqual(['child', 'root']);
      expect(indicators.pendingIds.size).toBe(0);
      expect(indicators.newlyCompletedIds.size).toBe(0);
      expect(isRunningSession('child')).toBe(true);
    }
  );

  it('keeps failures and attention ahead of the compacting indicator', () => {
    const input = {
      isFailed: false,
      hasPendingInput: false,
      isRunning: true,
      isPending: true,
      isCompacting: true,
      isPlanReady: true,
      isCompleted: true,
    };
    expect(getSessionStatusIndicatorKind(input)).toBe('compacting');
    expect(getSessionStatusIndicatorKind({ ...input, hasPendingInput: true })).toBe('attention');
    expect(getSessionStatusIndicatorKind({ ...input, isFailed: true })).toBe('failed');
  });

  it('keeps pending waits unfinished and prefers active work in the same tree', () => {
    const sessions = [session('root', 1), session('child', 2, { parentID: 'root' })];
    seedSessions(sessions);
    applyState(
      storePath('sessionStatus', {
        root: { type: 'idle' },
        child: { type: 'busy', background: true, backgroundStartedAt: 1 },
      })
    );
    const waiting = deriveSessionIndicators(sessions, new Set(['child']));
    expect([...waiting.pendingIds].toSorted()).toEqual(['child', 'root']);
    expect(waiting.runningIds.has('root')).toBe(true);
    expect(waiting.newlyCompletedIds.has('root')).toBe(false);

    applyState(storePath('sessionStatus', 'root', { type: 'busy' }));
    const active = deriveSessionIndicators(sessions, new Set(['child']));
    expect([...active.pendingIds]).toEqual(['child']);
  });
  it('handles cyclic and deeply nested session parent data without recursive overflow', () => {
    const cyclic = [
      session('cycle-a', 1, { parentID: 'cycle-b' }),
      session('cycle-b', 2, { parentID: 'cycle-a' }),
    ];
    seedSessions(cyclic);
    expect(() => deriveSessionIndicators(cyclic)).not.toThrow();

    const depth = 15_000;
    const nested = Array.from({ length: depth }, (_, index) =>
      session(`nested-${index}`, index + 1, {
        parentID: index === 0 ? undefined : `nested-${index - 1}`,
      })
    );
    seedSessions(nested);

    const indicators = deriveSessionIndicators(nested);
    expect(indicators.subagentCounts.get('nested-0')).toBe(depth - 1);
    expect(indicators.subagentCounts.has(`nested-${depth - 1}`)).toBe(false);
  });
});

beforeEach(() => {
  applyState(storePath('sessionList', readSessionListOptions({})));
  applyState(storePath('workingSessionIds', []));
  flushSolid();
  resetSessionDiffSummaryStateForTests();
  flushSolid();
  applyState(storePath('failedSessionIds', []));
  applyState((draft) => {
    reconcile({})(draft.failedSessionUpdatedAt);
  });
  applyState(storePath('sessions', []));
  applyState(storePath('providers', []));
  clearStateRecord('sessionSelectedModels');
  applyState(storePath('pinnedSessionIds', []));
  applyState(storePath('todoSessionIds', []));
  applyState(storePath('archivedSessionIds', []));
  resetSessionGoalStoreForTests();
  applyState(storePath('activeSessionId', null));
  applyState(storePath('editorTabsOpen', false));
  applyState(storePath('editorSessionIds', []));
  applyState(storePath('openEditorSessionIds', []));
  applyState(storePath('sessionStatus', {}));
  applyState(storePath('compactingSessionIds', []));
  applyState(storePath('queuedMessages', []));
  applyState(
    storePath('editorContext', {
      workspacePath: null,
      workspaceFolders: [],
      activeFile: null,
      selection: null,
      diagnostics: [],
    })
  );
  applyState(storePath('editorTabsOpen', false));
  resetResponseAndLoadState();
  renameSessionMock.mockReset();
  renameSessionMock.mockResolvedValue(true);
  reloadSessionsMock.mockReset();
  reloadSessionsMock.mockResolvedValue(undefined);
  loadMoreSessionsMock.mockReset();
  loadMoreSessionsMock.mockResolvedValue(undefined);
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  unmount();
  container.remove();
  flushSolid();
  applyState(storePath('sessions', []));
  applyState(storePath('providers', []));
  clearStateRecord('sessionSelectedModels');
  applyState(storePath('pinnedSessionIds', []));
  applyState(storePath('todoSessionIds', []));
  applyState(storePath('archivedSessionIds', []));
  resetSessionGoalStoreForTests();
  applyState(storePath('sessionStatus', {}));
  applyState(storePath('compactingSessionIds', []));
  applyState(storePath('queuedMessages', []));
  resetResponseAndLoadState();
  // SAFETY: The fixture provides the unknown fields read by this statement.
  delete (window as { __sendToExtension?: (message: TestRuntimeValue) => void }).__sendToExtension;
  vi.restoreAllMocks();
  flushSolid();
  if (originalIntersectionObserver) {
    globalThis.IntersectionObserver = originalIntersectionObserver;
  } else {
    // SAFETY: The fixture provides the Partial<typeof globalThis> fields read by this statement.
    delete (globalThis as Partial<typeof globalThis>).IntersectionObserver;
  }
  resetSessionDiffSummaryStateForTests();
  flushSolid();
  flushSolid();
});

describe('session list preferences', () => {
  it.each([1, 10])(
    'loads ten more groups on the first click with %s already shown',
    (initialCount) => {
      const now = Date.now();
      const groups = Array.from({ length: 25 }, (_, index) =>
        session(`session-${index}`, now - index, { title: `OPS-${index} work` })
      );
      applyState(storePath('sessionList', readSessionListOptions({ grouping: 'ticket' })));
      applyState(storePath('sessions', groups.slice(0, initialCount)));
      applyState(storePath('sessionsHasMore', true));
      renderSessionList();
      loadMoreSessionsMock.mockClear();
      loadMoreSessionsMock.mockImplementation(async () => {
        applyState(storePath('sessions', groups));
        applyState(storePath('sessionsHasMore', false));
      });
      const groupHeaders = () =>
        container.querySelectorAll('.session-list-custom-groups .session-list-section-title');
      expect(groupHeaders()).toHaveLength(initialCount);
      expect(loadMoreSessionsMock).not.toHaveBeenCalled();

      click(container.querySelector<HTMLButtonElement>('button[aria-label="Show more sessions"]')!);
      expect(loadMoreSessionsMock).toHaveBeenCalledOnce();
      expect(groupHeaders()).toHaveLength(initialCount + 10);
    }
  );

  it('opens a session in the editor with one click by default', () => {
    const send = installBridgeSender();
    applyState(storePath('sessionList', readSessionListOptions()));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/open-in-editor',
        payload: expect.objectContaining({ sessionId: 'session-1', directory: '/repo' }),
      })
    );
  });

  it('groups different prefixes and falls back to the list if the pattern is invalid', () => {
    const options = readSessionListOptions({
      grouping: 'ticket',
      ticketPattern: '\\b(?:RLPR|OPS)-\\d+\\b',
    });
    applyState(storePath('sessionList', options));
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('first', now, { title: 'RLPR-7 first' }),
        session('second', now - 1000, { title: 'rlpr-7 second', directory: '/other' }),
        session('third', now - 2000, { title: 'OPS-11 third' }),
      ])
    );
    renderSessionList();

    expect(container.querySelectorAll('.session-item')).toHaveLength(2);
    click(container.querySelector<HTMLButtonElement>('button[aria-label="Expand OPS-11"]')!);
    expect(container.querySelectorAll('.session-item')).toHaveLength(1);
    expect(container.querySelector('.session-item')?.textContent).toContain('OPS-11 third');
    applyState(storePath('sessionList', { ...options, ticketPattern: '[' }));
    flushSolid();
    expect(container.textContent).toContain('Invalid ticket pattern');
    expect(container.querySelectorAll('.session-item')).toHaveLength(3);
  });

  it('filters to the working list independently of running status', () => {
    applyState(storePath('workingSessionIds', ['working', 'other-working']));
    const markAllRead = vi.fn();
    try {
      applyState(
        storePath('sessions', [
          session('historical', Date.now()),
          session('working', Date.now() - 10 * 86_400_000),
          session('other-working', Date.now() - 11 * 86_400_000),
        ])
      );
      cleanup = render(
        () => <SessionListView sessionFilter="active" onMarkAllReadChange={markAllRead} />,
        container
      );
      flushSolid();
      expect(container.querySelectorAll('.session-item')).toHaveLength(2);
      expect(markAllRead).toHaveBeenLastCalledWith(null);
      expect(container.querySelector('.session-item')?.getAttribute('data-session-id')).toBe(
        'working'
      );
      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      expect(document.querySelector('[role="menu"]')).not.toBeNull();
      applyState(storePath('workingSessionIds', ['other-working']));
      flushSolid();
      expect(document.querySelector('[role="menu"]')).toBeNull();
      expect(container.querySelectorAll('.session-item')).toHaveLength(1);
      expect(container.querySelector('.session-item')?.hasAttribute('inert')).toBe(false);
    } finally {
      applyState(storePath('workingSessionIds', []));
    }
  });

  it('closes an active session and marks another one active from the button over its age', async () => {
    applyState(storePath('workingSessionIds', ['working']));
    const setWorkingSession = vi
      .spyOn(client.opencode.session, 'setWorkingSession')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['historical']);
    try {
      applyState(
        storePath('sessions', [
          session('working', Date.now()),
          session('historical', Date.now() - 1_000),
        ])
      );
      renderSessionList();
      const row = (id: string) =>
        container.querySelector<HTMLElement>(`.session-item[data-session-id="${id}"]`)!;
      const action = (id: string) =>
        row(id).querySelector<HTMLButtonElement>(
          '.session-item-age-slot > .session-item-working-action'
        )!;
      const close = action('working');
      expect(close.getAttribute('aria-label')).toBe('Close session: working');
      expect(close.title).toBe(
        `Close session\nUpdated ${new Date(appState.sessions[0]!.time.updated).toLocaleString()}`
      );

      // Mark active shows the dot it adds instead of the close icon.
      expect(action('historical').getAttribute('aria-label')).toBe('Mark active: historical');
      expect(action('historical').querySelector('.session-item-working-dot')).not.toBeNull();

      click(close);
      await vi.waitFor(() => expect(appState.workingSessionIds).toEqual([]));
      expect(setWorkingSession).toHaveBeenCalledExactlyOnceWith('working', false, '/repo');
      expect(action('working').getAttribute('aria-label')).toBe('Mark active: working');
      expect(appState.workingSessionRecords).toEqual([]);

      click(action('historical'));
      await vi.waitFor(() => expect(appState.workingSessionIds).toEqual(['historical']));
      expect(setWorkingSession).toHaveBeenLastCalledWith('historical', true, '/repo');
      // A row from search keeps its session record, so the Active filter can show it.
      expect(appState.workingSessionRecords.map((record) => record.id)).toEqual(['historical']);
      expect(action('historical').getAttribute('aria-label')).toBe('Close session: historical');
    } finally {
      setWorkingSession.mockRestore();
      applyState(storePath('workingSessionIds', []));
      applyState(storePath('workingSessionRecords', []));
    }
  });

  it('shows Active sessions marked from rows outside the loaded catalog', () => {
    applyState(storePath('sessions', [session('loaded', Date.now() - 2_000)]));
    applyState(storePath('workingSessionIds', ['loaded', 'searched', 'unmarked']));
    applyState(
      storePath('workingSessionRecords', [
        session('searched', Date.now() - 1_000, { directory: '/other-folder' }),
        session('unmarked-record', Date.now()),
      ])
    );
    try {
      cleanup = render(() => <SessionListView sessionFilter="active" />, container);
      flushSolid();
      expect(
        Array.from(container.querySelectorAll('.session-item')).map((row) =>
          row.getAttribute('data-session-id')
        )
      ).toEqual(['searched', 'loaded']);
      // The default list still shows only the loaded catalog.
      cleanup();
      cleanup = render(() => <SessionListView />, container);
      flushSolid();
      expect(container.querySelector('[data-session-id="searched"]')).toBeNull();
    } finally {
      applyState(storePath('workingSessionIds', []));
      applyState(storePath('workingSessionRecords', []));
    }
  });

  it.each(['pendingQuestionSessionIds', 'pendingPermissionSessionIds'] as const)(
    'marks a running session from another folder as needing attention from %s',
    (key) => {
      applyState(storePath('sessions', [session('other-folder', Date.now())]));
      applyState(storePath('sessionStatus', { 'other-folder': { type: 'busy' } }));
      applyState(storePath(key, ['other-folder']));
      try {
        renderSessionList();
        const mark = container.querySelector(
          '.session-item[data-session-id="other-folder"] .session-status-indicator'
        );
        expect(mark?.className).toContain('is-attention');
        expect(mark?.className).not.toContain('is-running');
      } finally {
        applyState(storePath(key, []));
        applyState(storePath('sessionStatus', {}));
      }
    }
  );

  it('marks active sessions with a dot only when no other status or filter says more', () => {
    applyState(storePath('workingSessionIds', ['working', 'todo']));
    applyState(storePath('todoSessionIds', ['todo']));
    try {
      applyState(
        storePath('sessions', [
          session('working', Date.now()),
          session('todo', Date.now() - 1_000),
          session('historical', Date.now() - 2_000),
        ])
      );
      renderSessionList();
      const mark = (id: string) =>
        container.querySelector(
          `.session-item[data-session-id="${id}"] .session-item-leading .session-status-indicator`
        );
      expect(mark('working')?.className).toContain('is-working');
      expect(mark('working')?.getAttribute('role')).toBe('img');
      expect(mark('working')?.getAttribute('aria-label')).toBe('Active');
      expect(mark('todo')?.className).toContain('is-todo');
      expect(mark('historical')).toBeNull();

      // Every row in the Active filter is active, so the dot would add nothing.
      cleanup?.();
      cleanup = render(() => <SessionListView sessionFilter="active" />, container);
      flushSolid();
      expect(container.querySelector('.session-item[data-session-id="working"]')).not.toBeNull();
      expect(mark('working')).toBeNull();
    } finally {
      applyState(storePath('workingSessionIds', []));
      applyState(storePath('todoSessionIds', []));
    }
  });

  it('offers more in the Active filter only for active sessions missing from loaded pages', () => {
    applyState(
      storePath('sessions', [
        session('working', Date.now()),
        session('working-child', Date.now() - 1_000, { parentID: 'working' }),
      ])
    );
    applyState(storePath('workingSessionIds', ['working', 'working-child']));
    applyState(storePath('sessionsHasMore', true));
    try {
      cleanup = render(() => <SessionListView sessionFilter="active" />, container);
      flushSolid();
      const more = () => container.querySelector('button[aria-label="Show more sessions"]');
      expect(container.querySelector('.session-item[data-session-id="working"]')).not.toBeNull();
      // A loaded child session never shows in Active, and loading more cannot change that.
      expect(more()).toBeNull();

      applyState(storePath('workingSessionIds', ['working', 'working-child', 'older']));
      flushSolid();
      expect(more()).not.toBeNull();

      // A session in the Recycle Bin does not come back with more pages either.
      applyState(
        storePath('recycleBinEntries', [
          {
            rootID: 'older',
            root: session('older', Date.now() - 2_000),
            sessions: [session('older', Date.now() - 2_000)],
            deletedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
          },
        ])
      );
      flushSolid();
      expect(more()).toBeNull();

      applyState(storePath('recycleBinEntries', []));
      applyState(storePath('sessionsHasMore', false));
      flushSolid();
      expect(more()).toBeNull();
    } finally {
      applyState(storePath('recycleBinEntries', []));
      applyState(storePath('sessionsHasMore', false));
    }
  });

  it('groups by local date and opens the newest day by default', () => {
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);
    applyState(storePath('sessionList', readSessionListOptions({ grouping: 'day' })));
    applyState(
      storePath('sessions', [
        session('today', today.getTime()),
        session('yesterday', yesterday.getTime()),
      ])
    );
    renderSessionList();
    expect(container.querySelector('.session-item')?.getAttribute('data-session-id')).toBe('today');
    const date = [
      yesterday.getFullYear(),
      String(yesterday.getMonth() + 1).padStart(2, '0'),
      String(yesterday.getDate()).padStart(2, '0'),
    ].join('-');
    click(container.querySelector<HTMLButtonElement>(`button[aria-label="Expand ${date}"]`)!);
    expect(container.querySelector('.session-item')?.getAttribute('data-session-id')).toBe(
      'yesterday'
    );
  });
});

describe('SessionListSectionHeader icons', () => {
  it('uses sized adapter icons and preserves the expanded chevron state', () => {
    const onToggle = vi.fn();
    cleanup = render(
      () => (
        <SessionListSectionHeader
          title="Archive"
          count={2}
          expanded={true}
          onToggle={onToggle}
          onArchive={vi.fn()}
        />
      ),
      container
    );
    flushSolid();

    const archiveIcon = container.querySelector<HTMLElement>('.session-list-section-archive-icon');
    expect(archiveIcon?.classList).toContain('ui-icon');
    expect(archiveIcon?.style.getPropertyValue('--ui-icon-width')).toBe('14px');

    const chevron = container.querySelector<HTMLElement>('.session-list-section-chevron');
    expect(chevron?.classList).toContain('ui-icon');
    expect(chevron?.classList).toContain('expanded');
    expect(chevron?.style.getPropertyValue('--ui-icon-width')).toBe('12px');

    click(container.querySelector<HTMLButtonElement>('.session-list-section-chevron-button')!);
    expect(onToggle).toHaveBeenCalledOnce();
  });
});

describe('SessionListView keyboard recovery', () => {
  it.each(['local', 'metadata'] as const)(
    'shows the compress icon in the running filter during %s compaction',
    (source) => {
      vi.useFakeTimers();
      seedSessions([session('compacting', 10), session('idle', 9)]);
      applyState(
        storePath('sessionStatus', { compacting: { type: 'idle' }, idle: { type: 'idle' } })
      );
      try {
        cleanup = render(() => <SessionListView sessionFilter="running" />, container);
        flushSolid();
        expect(container.querySelector('.session-item')).toBeNull();

        if (source === 'local') setState(storePath('compactingSessionIds', ['compacting']));
        else setState(storePath('sessions', 0, 'time', 'compacting', 11));
        flushSolid();

        expect(container.querySelectorAll('.session-item')).toHaveLength(1);
        const indicator = container.querySelector<HTMLElement>(
          '.session-status-indicator.is-compacting'
        );
        expect(indicator?.getAttribute('title')).toBe('Compacting');
        expect(indicator?.getAttribute('aria-label')).toBe('Compacting');
        expect(
          indicator
            ?.querySelector<HTMLElement>('.ui-icon')
            ?.style.getPropertyValue('--ui-icon-mask')
        ).toBe(toCssUrl(compressIcon));
        expect(container.querySelector('.session-status-indicator.is-running')).toBeNull();

        applyState(storePath('sessionStatus', 'compacting', { type: 'busy' }));
        expect(container.querySelector('.session-status-indicator.is-compacting')).not.toBeNull();
        if (source === 'local') setState(storePath('compactingSessionIds', []));
        else setState(storePath('sessions', 0, 'time', 'compacting', storePath.DELETE));
        flushSolid();
        expect(container.querySelector('.session-status-indicator.is-compacting')).toBeNull();
        expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();

        applyState(storePath('sessionStatus', 'compacting', { type: 'idle' }));
        vi.advanceTimersByTime(1200);
        flushSolid();
        expect(container.querySelector('.session-item')).toBeNull();
      } finally {
        unmount();
        restoreRealTimers();
        flushSolid();
      }
    }
  );

  it('replaces the spinner with a counter-free hourglass after one minute of background waiting', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    seedSessions([session('waiting', Date.now())]);
    applyState(
      storePath('sessionStatus', {
        waiting: { type: 'busy', background: true, backgroundStartedAt: Date.now() },
      })
    );
    try {
      renderSessionList();
      vi.advanceTimersByTime(59_999);
      flushSolid();
      expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();
      vi.advanceTimersByTime(1);
      flushSolid();
      const pending = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(pending?.getAttribute('aria-label')).toBe('Pending background task');
      expect(pending?.textContent).toBe('');
      expect(
        pending?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(hourglassIcon));
      expect(container.querySelector('.session-status-indicator.is-running')).toBeNull();
      applyState(storePath('sessionStatus', 'waiting', { type: 'busy', background: false }));
      expect(container.querySelector('.session-status-indicator.is-pending')).toBeNull();
      expect(container.querySelector('.session-status-indicator.is-running')).not.toBeNull();
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });
  it('marks a pending session with a possibly stuck process with an orange warning icon', () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    seedSessions([session('waiting', Date.now())]);
    applyState(
      storePath('sessionStatus', {
        waiting: {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundStuck: 'gofmt waits on stdin.',
        },
      })
    );
    try {
      renderSessionList();
      flushSolid();
      const pending = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(pending?.classList.contains('is-stuck')).toBe(true);
      expect(pending?.getAttribute('aria-label')).toBe(
        'Background process may be stuck: gofmt waits on stdin.'
      );
      expect(
        pending?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(warningCircleIcon));
      applyState(
        storePath('sessionStatus', 'waiting', {
          type: 'busy',
          background: true,
          backgroundStartedAt: 1,
          backgroundStuck: undefined,
        })
      );
      flushSolid();
      const cleared = container.querySelector<HTMLElement>('.session-status-indicator.is-pending');
      expect(cleared?.classList.contains('is-stuck')).toBe(false);
      expect(
        cleared?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(hourglassIcon));
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });
  it.each(['idle', 'busy'] as const)('mounts a visible %s session with its clocks', (type) => {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    seedSessions([session('visible-session', Date.now())]);
    applyState(storePath('sessionStatus', { 'visible-session': { type } }));
    renderSessionList();

    expect(container.querySelector('.session-item')?.textContent).toContain('visible-session');
    expect(setIntervalSpy.mock.calls.some(([, delay]) => delay === 1_000)).toBe(type === 'busy');
  });

  it('keeps the session list open and leaves Escape without a search to the window handler', () => {
    seedSessions([]);
    setShowSessionPicker(true);
    flushSolid();
    cleanup = render(() => <SessionListView />, container);
    flushSolid();
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    container.querySelector('.session-list-view')!.dispatchEvent(event);
    flushSolid();
    expect(showSessionPicker()).toBe(true);
    // The chat window handler clears a filter of the full list.
    expect(event.defaultPrevented).toBe(false);
  });

  it('clears the search on Escape before anything else handles it', () => {
    seedSessions([session('alpha', Date.now()), session('beta', Date.now())]);
    setShowSessionPicker(true);
    flushSolid();
    cleanup = render(() => <SessionListView />, container);
    flushSolid();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'alpha';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    search.dispatchEvent(event);
    flushSolid();

    expect(search.value).toBe('');
    expect(event.defaultPrevented).toBe(true);
    expect(showSessionPicker()).toBe(true);
  });
});

describe('SessionListView model details', () => {
  it.each([false, true])(
    'offers location actions from a moved row icon, worktree=%s',
    (worktree) => {
      const copy = vi.spyOn(locationActions, 'copySessionFolderPath').mockResolvedValue();
      seedSessions([
        session('moved', Date.now(), {
          directory: '/outside',
          isGitWorktree: worktree,
          transfer: { originDirectory: '/repo', available: true },
        }),
      ]);
      renderSessionList();
      container
        .querySelector('.session-item-folder-meta-icon')!
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      flushSolid();
      const items = Array.from(
        document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      );
      expect(items.some((item) => item.textContent?.trim() === 'Merge changes')).toBe(worktree);
      items.find((item) => item.textContent?.trim() === 'Copy folder path')!.click();
      flushSolid();
      expect(copy).toHaveBeenCalledExactlyOnceWith('/outside');
    }
  );

  it.each([false, true])(
    'uses the Git icon and path for a verified worktree, moved=%s',
    (moved) => {
      applyState(storePath('editorContext', 'workspacePath', '/repo'));
      seedSessions([
        session('worktree', Date.now(), {
          directory: '/worktrees/feature',
          isGitWorktree: true,
          transfer: moved ? { originDirectory: '/repo', available: true } : undefined,
        }),
      ]);
      renderSessionList();
      const label = container.querySelector('.session-item-folder')!;
      expect(label.textContent).toBe('feature');
      expect(label.textContent).not.toContain('Worktree:');
      expect(label.textContent).not.toContain('Moved to');
      expect(label.getAttribute('title')).toBe('/worktrees/feature');
      const icon = label.querySelector<HTMLElement>('.session-item-folder-meta-icon')!;
      expect(icon.getAttribute('aria-label')).toBe('Git worktree');
      expect(icon.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(gitIcon));
    }
  );

  it('hides a moved link from its origin list without deleting or switching the active conversation', async () => {
    const moved = session('moved', Date.now(), {
      directory: '/outside',
      transfer: { originDirectory: '/repo', available: false },
    });
    applyState(storePath('editorContext', 'workspacePath', '/repo'));
    seedSessions([moved, session('local', Date.now() - 1)]);
    applyState(storePath('activeSessionId', 'moved'));
    applyState(storePath('sessionsHasMore', true));
    const hide = vi.spyOn(client.opencode.session, 'hideTransfer').mockResolvedValue(true);
    const reload = deferred<void>();
    reloadSessionsMock.mockReturnValueOnce(reload.promise);
    const count = vi.fn();
    cleanup = render(() => <SessionListView onPrimarySessionsCountChange={count} />, container);
    flushSolid();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    const action = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    ).find((button) => button.textContent === 'Hide from this list');
    expect(action).toBeDefined();
    click(action!);
    await vi.waitFor(() => expect(container.querySelectorAll('.session-item')).toHaveLength(1));
    flushSolid();
    expect(container.querySelector('.session-item')?.textContent).toContain('local');
    expect(hide).toHaveBeenCalledExactlyOnceWith('moved', { directory: '/repo' });
    expect(appState.activeSessionId).toBe('moved');
    expect(appState.sessions.find((item) => item.id === 'moved')).toBeDefined();
    expect(count).toHaveBeenLastCalledWith(1);
    expect(document.querySelector('.session-item-actions-menu')).toBeNull();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
    expect(appState.sessions.find((item) => item.id === 'moved')?.transfer?.hiddenOrigins).toEqual([
      '/repo',
    ]);
    reload.resolve();
    flushSolid();
  });

  it('keeps the moved link visible and reports a failed hide', async () => {
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: false },
      }),
    ]);
    vi.spyOn(client.opencode.session, 'hideTransfer').mockRejectedValue(
      new Error('Storage unavailable')
    );
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent === 'Hide from this list')!
      .click();
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('Storage unavailable'));
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(1);
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it('hides only the dismissed origin when switching a multi-root list', () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo',
        workspaceFolders: [
          { name: 'Repo', path: '/repo' },
          { name: 'Outside', path: '/outside' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: true, hiddenOrigins: ['/repo'] },
      }),
    ]);
    renderSessionList();
    expect(container.querySelectorAll('.session-item')).toHaveLength(1);
    const selector = container.querySelector('.session-list-workspace-selector')!;
    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo"]')!.click();
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(0);
  });

  it('does not restore hidden links through native search results', async () => {
    const moved = session('moved', Date.now(), {
      directory: '/outside',
      transfer: { originDirectory: '/repo', available: false, hidden: true },
    });
    seedSessions([moved]);
    vi.spyOn(client.session, 'list').mockResolvedValue({ items: [moved], hasMore: false });
    renderSessionList();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'moved';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    await vi.waitFor(() => expect(client.session.list).toHaveBeenCalled());
    flushSolid();
    expect(container.querySelectorAll('.session-item')).toHaveLength(0);
  });

  it.each([false, true])(
    'does not offer hiding for a destination-folder session, transfer=%s',
    (transfer) => {
      applyState(storePath('editorContext', 'workspacePath', '/repo'));
      seedSessions([
        session('local', Date.now(), {
          transfer: transfer ? { originDirectory: '/other', available: true } : undefined,
        }),
      ]);
      renderSessionList();
      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      expect(document.querySelector('.session-item-actions-menu')?.textContent).not.toContain(
        'Hide from this list'
      );
    }
  );

  it('keeps a transferred conversation in the origin folder with a workspace-style destination label', async () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo',
        workspaceFolders: [
          { name: 'Repo', path: '/repo' },
          { name: 'Other', path: '/other' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [
        session('Transferred conversation', Date.now(), {
          directory: '/outside',
          transfer: { originDirectory: '/repo', available: false },
        }),
        session('Other conversation', Date.now() - 1, { directory: '/other' }),
      ])
    );
    const send = installBridgeSender();
    renderSessionList();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo"]')?.click();
    flushSolid();
    await vi.waitFor(() => expect(container.querySelectorAll('.session-item')).toHaveLength(1));
    flushSolid();
    const row = container.querySelector('.session-item');
    expect(row?.textContent).toContain('Transferred conversation');
    expect(row?.querySelector('.session-item-folder')?.textContent).toBe('Moved to outside');
    expect(row?.querySelector('.session-item-folder')?.getAttribute('title')).toBe('/outside');
    row?.querySelector<HTMLButtonElement>('.session-item-main')?.click();
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: expect.objectContaining({
        sessionId: 'Transferred conversation',
        directory: '/outside',
      }),
    });
  });
  it('selects grouping from the history menu without changing its scope', () => {
    openRepoWorkspace();
    const send = installBridgeSender();
    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    const menu = container.querySelector('[role="menu"]')!;
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    const grouping = menu.querySelector('[aria-label="Session grouping"]')!;
    const options = [...grouping.querySelectorAll<HTMLButtonElement>('button')];
    expect(options.map((option) => option.textContent?.trim())).toEqual([
      'Plain',
      'By day',
      'By ticket',
    ]);
    expect(options[0]?.getAttribute('aria-checked')).toBe('true');
    click(options[1]!);
    expect(send).toHaveBeenCalledWith({
      type: 'config/session-grouping',
      payload: { grouping: 'day' },
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('persists project scope from the search-row picker and hides it while searching', async () => {
    const getScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'get')
      .mockResolvedValue({ scope: 'project', git: true });
    const setScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'set')
      .mockResolvedValue({ scope: 'descendants', git: true });
    openRepoWorkspace();

    cleanup = render(() => <SessionListView onPrimarySessionsCountChange={vi.fn()} />, container);
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const trigger = container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!;
    expect(getScope).toHaveBeenCalledWith('/repo');
    expect(trigger.textContent).toContain('Project');
    reloadSessionsMock.mockClear();
    click(trigger);
    const below = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
    ).find((option) => option.textContent?.includes('Nested'))!;
    click(below);
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(setScope).toHaveBeenCalledWith('/repo', 'descendants');
    expect(reloadSessionsMock).toHaveBeenCalledOnce();

    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'active';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();

    click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
    expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
      'Nested'
    );
    expect(getScope).toHaveBeenCalledOnce();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
  });

  it('updates the scope picker immediately while persistence remains pending', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    let resolveSet!: (result: { scope: 'descendants'; git: true }) => void;
    const setRequest = new Promise<{ scope: 'descendants'; git: true }>((resolve) => {
      resolveSet = resolve;
    });
    vi.spyOn(client.opencode.sessionHistoryScope, 'set').mockReturnValue(setRequest);
    openRepoWorkspace();

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    const trigger = container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!;
    click(trigger);
    const nested = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option')
    ).find((option) => option.textContent?.includes('Nested'))!;
    click(nested);

    expect(trigger.textContent).toContain('Nested');
    expect(container.querySelector('.session-history-scope-menu')).toBeNull();
    expect(reloadSessionsMock).not.toHaveBeenCalled();

    resolveSet({ scope: 'descendants', git: true });
    flushSolid();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
  });

  it('ignores a scope save that completes after the directory changes', async () => {
    const save = deferred<{ scope: 'directory'; git: true }>();
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockImplementation(async (directory) => ({
      scope: directory === '/repo-b' ? 'project' : 'directory',
      git: true,
    }));
    const setScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'set')
      .mockReturnValue(save.promise);
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [{ name: 'Repo A', path: '/repo-a' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [session('nested-session', 1, { directory: '/repo-b/nested' })])
    );

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    Array.from(container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option'))
      .find((option) => option.textContent?.includes('Nested'))!
      .click();
    flushSolid();
    expect(setScope).toHaveBeenCalledWith('/repo-a', 'descendants');

    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-b',
        workspaceFolders: [{ name: 'Repo B', path: '/repo-b' }],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Project'
      );
      expect(container.querySelector('.session-item-folder')?.getAttribute('title')).toBe(
        '/repo-b/nested'
      );
    });
    flushSolid();
    expect(reloadSessionsMock).toHaveBeenCalledOnce();

    save.resolve({ scope: 'directory', git: true });
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
      'Project'
    );
    expect(container.querySelector('.session-item-folder')?.getAttribute('title')).toBe(
      '/repo-b/nested'
    );
    expect(reloadSessionsMock).toHaveBeenCalledOnce();
  });

  it('ignores a scope save error after unmount', async () => {
    const save = deferred<{ scope: 'descendants'; git: true }>();
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'directory',
      git: true,
    });
    vi.spyOn(client.opencode.sessionHistoryScope, 'set').mockReturnValue(save.promise);
    openRepoWorkspace();

    renderSessionList();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
        'Folder'
      );
    });
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-history-scope-trigger')!);
    Array.from(container.querySelectorAll<HTMLButtonElement>('.session-history-scope-option'))
      .find((option) => option.textContent?.includes('Nested'))!
      .click();
    flushSolid();

    unmount();
    save.reject(new Error('stale save failure'));
    flushSolid();
    await Promise.resolve();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(error()).toBeNull();
    expect(reloadSessionsMock).not.toHaveBeenCalled();
  });

  it.each(['descendants', 'project'] as const)(
    'shows compact folder names for sessions outside the current folder in %s scope',
    async (scope) => {
      vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({ scope, git: true });
      openRepoWorkspace();
      applyState(
        storePath('sessions', [
          session('root-session', 2, { directory: '/repo' }),
          session('nested-session', 1, { directory: '/repo/src/qil-frontend-web' }),
        ])
      );

      renderSessionList();
      await vi.waitFor(() => {
        expect(container.querySelectorAll('.session-item-folder')).toHaveLength(1);
      });
      flushSolid();

      const folder = container.querySelector<HTMLElement>('.session-item-folder');
      expect(folder?.textContent).toBe('qfw');
      expect(folder?.title).toBe('/repo/src/qil-frontend-web');
      expect(
        container
          .querySelector('.session-item-folder')
          ?.closest('.session-item')
          ?.querySelector('.session-item-title-text')?.textContent
      ).toBe('nested-session');
      flushSolid();
    }
  );

  it('filters a single open folder by its nested folders in nested scope', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: false,
    });
    const send = installBridgeSender();
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('root-session', 5, { directory: '/repo' }),
        session('app-a-session', 4, { directory: '/repo/app-a' }),
        session('app-a-docs-session', 3, { directory: '/repo/app-a/docs' }),
        session('app-b-session', 2, { directory: '/repo/app-b' }),
        session('moved-session', 1, {
          directory: '/repo/app-b',
          transfer: { originDirectory: '/repo', available: true },
        }),
        // A folder with only sub-agent sessions has no rows of its own to filter.
        session('child-session', 0, { directory: '/repo/app-c', parentID: 'root-session' }),
      ])
    );
    const titles = () =>
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      );

    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
    );
    flushSolid();
    const selector = container.querySelector('.session-list-workspace-selector')!;
    expect(selector.textContent).toContain('Folder:');
    expect(selector.textContent).toContain('repo');
    expect(titles()).toHaveLength(5);

    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    expect(
      Array.from(selector.querySelectorAll<HTMLElement>('[data-workspace-path]')).map(
        (option) => option.dataset.workspacePath
      )
    ).toEqual(['/repo/app-a', '/repo/app-b']);
    expect(selector.querySelector('.workspace-popover-all')?.textContent).toContain(
      '2 nested folders with sessions'
    );

    click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-b"]')!);
    expect(titles()).toEqual(['app-b-session', 'moved-session']);
    expect(selector.querySelector('.workspace-picker-button')?.textContent).toContain('app-b');

    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-a"]')!);
    expect(titles()).toEqual(['app-a-session', 'app-a-docs-session']);

    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector.querySelector<HTMLButtonElement>('.workspace-popover-all')!);
    expect(titles()).toHaveLength(5);
    // The nested filter only narrows rows; it never changes the selected workspace folder.
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/select' }));
  });

  it('keeps whole-catalog actions manual while a nested folder is selected', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: false,
    });
    openRepoWorkspace();
    const deleted = (id: string, directory: string) => ({
      rootID: id,
      root: session(id, 1, { directory }),
      sessions: [session(id, 1, { directory })],
      deletedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    });
    applyState(
      storePath('sessions', [
        session('app-a-session', 2, { directory: '/repo/app-a' }),
        session('app-b-session', 1, { directory: '/repo/app-b' }),
      ])
    );
    applyState(
      storePath('recycleBinEntries', [
        deleted('app-a-deleted', '/repo/app-a'),
        deleted('app-b-deleted', '/repo/app-b'),
      ])
    );
    applyState(storePath('sessionsHasMore', true));
    try {
      renderSessionList();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
      );
      flushSolid();
      const emptyButton = () => container.querySelector('[aria-label^="Empty"]');
      const more = () => container.querySelector('button[aria-label="Show more sessions"]');
      expect(emptyButton()).not.toBeNull();
      expect(more()).toBeNull();

      const selector = container.querySelector('.session-list-workspace-selector')!;
      click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
      click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-a"]')!);

      // Emptying would also delete app-b's entry, which this view hides.
      expect(emptyButton()).toBeNull();
      // A sparse folder must not page through the whole catalog on its own.
      expect(more()).not.toBeNull();
    } finally {
      applyState(storePath('recycleBinEntries', []));
      applyState(storePath('sessionsHasMore', false));
    }
  });

  it('keeps the nested folder after visiting the Active list', async () => {
    const getScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'get')
      .mockResolvedValue({ scope: 'descendants', git: false });
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('app-a-session', 2, { directory: '/repo/app-a' }),
        session('app-b-session', 1, { directory: '/repo/app-b' }),
      ])
    );
    const [filter, setFilter] = createSignal<SessionListFilter | null>(null);
    cleanup = render(() => <SessionListView sessionFilter={filter()} />, container);
    flushSolid();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
    );
    flushSolid();
    let selector = container.querySelector('.session-list-workspace-selector')!;
    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-b"]')!);

    setFilter('active');
    flushSolid();
    setFilter(null);
    flushSolid();

    // The list keeps the loaded scope, so the filter change does not reload it.
    expect(getScope).toHaveBeenCalledOnce();
    selector = container.querySelector('.session-list-workspace-selector')!;
    expect(selector.querySelector('.workspace-picker-button')?.textContent).toContain('app-b');
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['app-b-session']);
  });

  it('offers nested folders when the list opens in the Active filter', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: false,
    });
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('app-a-session', 2, { directory: '/repo/app-a' }),
        session('app-b-session', 1, { directory: '/repo/app-b' }),
      ])
    );
    applyState(storePath('workingSessionIds', ['app-a-session', 'app-b-session']));
    try {
      cleanup = render(() => <SessionListView sessionFilter="active" />, container);
      flushSolid();
      await vi.waitFor(() =>
        expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
      );
      flushSolid();

      const selector = container.querySelector('.session-list-workspace-selector')!;
      click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
      click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-b"]')!);
      expect(
        Array.from(container.querySelectorAll('.session-item-title-text')).map(
          (element) => element.textContent
        )
      ).toEqual(['app-b-session']);
    } finally {
      applyState(storePath('workingSessionIds', []));
    }
  });

  it('retries a failed scope load when the full list opens after the Active filter', async () => {
    const getScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'get')
      .mockRejectedValueOnce(new Error('server unavailable'))
      .mockResolvedValue({ scope: 'descendants', git: false });
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('app-a-session', 2, { directory: '/repo/app-a' }),
        session('app-b-session', 1, { directory: '/repo/app-b' }),
      ])
    );
    const [filter, setFilter] = createSignal<SessionListFilter | null>('active');
    cleanup = render(() => <SessionListView sessionFilter={filter()} />, container);
    flushSolid();
    await vi.waitFor(() => expect(getScope).toHaveBeenCalledOnce());
    await Promise.resolve();
    flushSolid();
    expect(container.querySelector('.session-list-workspace-selector')).toBeNull();

    setFilter(null);
    flushSolid();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
    );
    expect(getScope).toHaveBeenCalledTimes(2);
  });

  it('says when a nested folder has no match in a truncated search page', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: false,
    });
    vi.spyOn(client.session, 'list').mockResolvedValueOnce({
      items: [session('app-b-match', 1, { directory: '/repo/app-b', title: 'Radar notes' })],
      hasMore: true,
    });
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('app-a-session', 2, { directory: '/repo/app-a' }),
        session('app-b-session', 1, { directory: '/repo/app-b' }),
      ])
    );
    renderSessionList();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-list-workspace-selector')).not.toBeNull()
    );
    flushSolid();
    const selector = container.querySelector('.session-list-workspace-selector')!;
    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo/app-a"]')!);

    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'radar';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    await vi.waitFor(() =>
      expect(container.querySelector('.session-empty')?.textContent).toBe(
        'No matching sessions in app-a among the first 30 results. Refine the search.'
      )
    );
  });

  it('drops the workspace folder filter when one folder remains open', async () => {
    vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'descendants',
      git: false,
    });
    installBridgeSender();
    const openFolders = (folders: string[]) =>
      applyState(
        storePath('editorContext', {
          workspacePath: '/repo-a',
          workspaceFolders: folders.map((path) => ({ name: path.slice(1), path })),
          activeFile: null,
          selection: null,
          diagnostics: [],
        })
      );
    openFolders(['/repo-a', '/repo-b']);
    applyState(
      storePath('sessions', [
        session('root-session', 2, { directory: '/repo-a' }),
        session('app-session', 1, { directory: '/repo-a/app' }),
      ])
    );
    renderSessionList();
    const selector = container.querySelector('.session-list-workspace-selector')!;
    click(selector.querySelector<HTMLButtonElement>('.workspace-picker-button')!);
    click(selector.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-a"]')!);

    openFolders(['/repo-a']);
    flushSolid();

    await vi.waitFor(() =>
      expect(
        Array.from(container.querySelectorAll('.session-item-title-text')).map(
          (element) => element.textContent
        )
      ).toEqual(['root-session', 'app-session'])
    );
  });

  it('lists each direct child folder that holds sessions once', () => {
    const at = (directory: string, parentID?: string) => ({ directory, parentID });
    expect(
      getNestedSessionFolders('/repo/', [
        at('/repo'),
        at('/repo/b/docs'),
        at('/repo/a'),
        at('/repo/b'),
        at('/other/c'),
        at('/repo/child-only', 'parent'),
      ])
    ).toEqual([
      { name: 'a', path: '/repo/a' },
      { name: 'b', path: '/repo/b' },
    ]);
    // Case variants of one Windows folder make a single entry.
    expect(
      getNestedSessionFolders('C:\\Repo', [
        at('c:\\repo\\App\\src'),
        at('C:\\Repo\\app'),
        at('C:\\Repo'),
      ])
    ).toEqual([{ name: 'App', path: 'C:\\Repo\\App' }]);
  });

  it('does not offer nested folders in folder scope', async () => {
    const getScope = vi
      .spyOn(client.opencode.sessionHistoryScope, 'get')
      .mockResolvedValue({ scope: 'directory', git: false });
    openRepoWorkspace();
    applyState(
      storePath('sessions', [
        session('root-session', 2, { directory: '/repo' }),
        session('app-a-session', 1, { directory: '/repo/app-a' }),
      ])
    );

    renderSessionList();
    await vi.waitFor(() => expect(getScope).toHaveBeenCalledWith('/repo'));
    flushSolid();

    expect(container.querySelector('.session-list-workspace-selector')).toBeNull();
  });

  it('shows folder scope only after selecting a folder in a multi-root workspace', async () => {
    const onPrimarySessionsCountChange = vi.fn();
    const getScope = vi.spyOn(client.opencode.sessionHistoryScope, 'get').mockResolvedValue({
      scope: 'project',
      git: true,
    });
    const send = installBridgeSender();
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'carpathia-lambda-label-management', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(
      storePath('sessions', [
        session('session-1', 2, { directory: '/repo-a', workspaceScope: 'workspace' }),
        session('session-2', 1, { directory: '/repo-b' }),
      ])
    );
    setShowSessionPicker(false);
    flushSolid();

    cleanup = render(
      () => <SessionListView onPrimarySessionsCountChange={onPrimarySessionsCountChange} />,
      container
    );
    flushSolid();

    const selector = container.querySelector('.session-list-workspace-selector');
    const search = container.querySelector('.session-list-search');
    expect(selector?.nextElementSibling).toBe(search);
    expect(selector?.textContent).toContain('Folder:');
    expect(selector?.textContent).toContain('Workspace');
    expect(selector?.querySelector('.workspace-picker-folder-icon')).toBeNull();
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();
    expect(getScope).not.toHaveBeenCalled();
    expect(container.querySelectorAll('.session-item-folder-meta-icon')).toHaveLength(2);
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(2);
    expect(
      Array.from(container.querySelectorAll('.session-item-folder')).map(
        (element) => element.textContent
      )
    ).toEqual(['Workspace', 'Repo B']);

    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();
    await vi.waitFor(() => expect(getScope).toHaveBeenCalledWith('/repo-b'));
    flushSolid();
    expect(send).toHaveBeenCalledWith({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: expect.any(Number) },
    });
    expect(selector?.textContent).toContain('Repo B');
    expect(showSessionPicker()).toBe(false);
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['session-2']);
    expect(container.querySelectorAll('.session-item-folder-meta-icon')).toHaveLength(0);
    expect(container.querySelector('.session-item-meta')?.textContent).not.toContain('Repo B');
    expect(container.querySelector('.session-history-scope-trigger')?.textContent).toContain(
      'Project'
    );
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(1);

    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('.workspace-popover-all')?.click();
    flushSolid();
    applyState(storePath('editorContext', 'workspacePath', '/repo-b'));
    expect(selector?.textContent).toContain('Workspace');
    expect(container.querySelector('.session-history-scope-picker')).toBeNull();
    expect(getScope).toHaveBeenCalledOnce();
    expect(container.querySelectorAll('.session-item-title-text')).toHaveLength(2);
    expect(onPrimarySessionsCountChange).toHaveBeenLastCalledWith(2);

    send.mockClear();
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('.workspace-popover-all')?.click();
    flushSolid();
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'workspace/select' }));
  });

  it('closes only the folder menu on Escape and keeps the search', () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(storePath('sessions', [session('alpha', Date.now(), { directory: '/repo-a' })]));
    setShowSessionPicker(true);
    flushSolid();
    cleanup = render(() => <SessionListView />, container);
    flushSolid();
    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = 'alpha';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    flushSolid();
    const picker = container.querySelector<HTMLButtonElement>('.workspace-picker-button')!;
    picker.click();
    flushSolid();
    expect(container.querySelector('.workspace-popover-all')).not.toBeNull();

    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    picker.dispatchEvent(event);
    flushSolid();

    expect(container.querySelector('.workspace-popover-all')).toBeNull();
    expect(event.defaultPrevented).toBe(true);
    expect(search.value).toBe('alpha');
    expect(showSessionPicker()).toBe(true);
  });

  it('shows the empty state when the selected folder has no sessions', () => {
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );
    applyState(storePath('sessions', [session('session-a', 1, { directory: '/repo-a' })]));

    renderSessionList();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();

    expect(container.querySelector('.session-item')).toBeNull();
    expect(container.textContent).toContain('No sessions yet');
  });

  it('opens an Alt-clicked session row in an editor tab', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    container
      .querySelector<HTMLButtonElement>('.session-item-main')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('reveals an editor when its session is selected from the sidebar', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['session-1']));
    applyState(storePath('openEditorSessionIds', ['session-1']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(
      storePath('sessionSelectedModels', {
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      })
    );
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('does not show an unread completion dot for a session visible in an editor tab', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('completedSessionResponses', { 'session-1': 500 }));
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['session-1']));

    renderSessionList();

    expect(container.querySelector('.session-item-indicator.is-completed')).toBeNull();
  });

  it('shows an unread completion dot when its open editor tab is not visible', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('completedSessionResponses', { 'session-1': 500 }));
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', []));
    applyState(storePath('openEditorSessionIds', ['session-1']));

    renderSessionList();

    expect(container.querySelector('.session-item-indicator.is-completed')).not.toBeNull();
  });

  it.each(['build', 'plan'])(
    'does not mark an unread interrupted %s session as failed',
    (agent) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
      applyState(storePath('sessionSelectedAgents', { 'session-1': agent }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();

      renderSessionList();

      expect(deriveSessionIndicators(appState.sessions).failedIds.size).toBe(0);
      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
      expect(container.querySelector('.session-item-indicator.is-completed')).toBeNull();
      expect(container.querySelector('.session-item-indicator.is-plan-completed')).toBeNull();

      markSessionSeen('session-1', 500);
      flushSolid();
      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    }
  );

  it.each([100, 450])(
    'keeps genuine failure status separate from an interruption when last seen at %s',
    (seenAt) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': seenAt }));
      applyState(storePath('failedSessionIds', ['session-1']));
      applyState(storePath('failedSessionUpdatedAt', { 'session-1': 400 }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();
      renderSessionList();

      expect(deriveSessionIndicators(appState.sessions).failedIds.has('session-1')).toBe(true);
      const marker = container.querySelector('.session-item-indicator.is-failed');
      if (seenAt < 400) expect(marker?.getAttribute('aria-label')).toBe('Failed');
      else expect(marker).toBeNull();
    }
  );

  it('shows a completion marker after a previously unread interruption', () => {
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
    applyState(storePath('sessionSelectedAgents', { 'session-1': 'build' }));
    markSessionResponseInterrupted('session-1', 500);
    flushSolid();
    renderSessionList();
    expect(container.querySelector('.session-item-indicator')).toBeNull();

    markSessionResponseCompleted('session-1', 600);
    flushSolid();

    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    expect(container.querySelector('.session-item-indicator.is-completed')).not.toBeNull();
  });

  it.each(['busy', 'retry', 'visible-editor'] as const)(
    'does not show an interrupted marker while the session is %s',
    (visibility) => {
      applyState(storePath('sessions', [session('session-1', 500)]));
      applyState(storePath('lastSeenSessions', { 'session-1': 100 }));
      markSessionResponseInterrupted('session-1', 500);
      flushSolid();
      if (visibility === 'visible-editor') setState(storePath('editorSessionIds', ['session-1']));
      else
        setState(
          storePath('sessionStatus', {
            'session-1':
              visibility === 'retry'
                ? { type: 'retry', attempt: 1, message: 'Retrying', next: Date.now() + 1_000 }
                : { type: 'busy' },
          })
        );
      flushSolid();

      renderSessionList();

      expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    }
  );

  it('does not classify an unread child interruption or its parent as failed', () => {
    seedSessions([session('root', 500), session('child', 500, { parentID: 'root' })]);
    applyState(storePath('sessionStatus', { root: { type: 'idle' }, child: { type: 'idle' } }));
    applyState(storePath('lastSeenSessions', { root: 100, child: 100 }));
    markSessionResponseInterrupted('child', 500);
    flushSolid();
    renderSessionList();

    expect(deriveSessionIndicators(appState.sessions).failedIds.size).toBe(0);
    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
    markSessionSeen('root', 500);
    flushSolid();
    expect(container.querySelector('.session-item-indicator.is-failed')).toBeNull();
  });

  it('reveals a hidden editor when its session is selected from the sidebar', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', []));
    applyState(storePath('openEditorSessionIds', ['session-1']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('opens unrelated sessions in their own editor while another chat editor is open', () => {
    const send = installBridgeSender();
    applyState(storePath('editorTabsOpen', true));
    applyState(storePath('editorSessionIds', ['other-session']));
    applyState(storePath('openEditorSessionIds', ['other-session']));
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    vi.mocked(selectSession).mockClear();

    renderSessionList();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('renders hover-only model details and the provider icon in the row', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'very_high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.6-sol': {
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const row = container.querySelector('.session-item');
      expect(row?.getAttribute('title')).toBeNull();
      expect(row?.classList.contains('has-model-details')).toBe(true);
      expect(row?.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · GPT-5.6 Sol · Very High'
      );
      const icon = row?.querySelector<HTMLElement>('.session-item-provider-icon');
      expect(icon).not.toBeNull();
      expect(icon?.style.getPropertyValue('--provider-icon-mask')).toContain('url(');
      expect(row?.querySelector('.session-item-provider-name')).toBeNull();
    });
    flushSolid();

    const send = installBridgeSender();
    vi.mocked(selectSession).mockClear();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);
    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'very_high' },
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  describe('context usage instead of the age', () => {
    const context = { used: 180_000, providerID: 'openai', modelID: 'gpt-ring' };
    const provideModel = (limit?: { context: number; output: number }) => {
      const model: Provider['models'][string] = {
        id: 'gpt-ring',
        name: 'GPT Ring',
        capabilities: {},
        cost: { input: 0, output: 0 },
      };
      if (limit) model.limit = limit;
      applyState(
        storePath('providers', [
          { id: 'openai', name: 'OpenAI', source: 'api', models: { 'gpt-ring': model } },
        ])
      );
    };

    const usageFor = async (setup: () => void) => {
      mockEmptyDiffSummary({ context, files: 1 });
      provideModel({ context: 200_000, output: 8_000 });
      applyState(storePath('sessions', [session('session-1', Date.now())]));
      // The shared reset merges statuses, so earlier tests can leave this session busy.
      applyState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      setup();

      renderSessionList();

      await vi.waitFor(() => {
        expect(container.querySelector('.session-item-meta')?.textContent).toContain('1 file');
      });
      flushSolid();
      return container.querySelector<HTMLElement>('.session-item-age.has-context-usage');
    };

    it('shows the rounded percent with the error tone for an active session', async () => {
      const diffSummarySpy = mockEmptyDiffSummary({ context });
      provideModel({ context: 200_000, output: 8_000 });
      applyState(storePath('sessions', [session('session-1', Date.now() - 4 * 60_000)]));
      applyState(storePath('workingSessionIds', ['session-1']));

      renderSessionList();

      await vi.waitFor(() => {
        expect(container.querySelector('.session-item-age.has-context-usage')).not.toBeNull();
      });
      flushSolid();
      const age = container.querySelector<HTMLElement>('.session-item-age')!;
      expect(age.classList.contains('error')).toBe(true);
      expect(age.textContent).toBe('90%');
      expect(age.title).toContain('Context usage (90%)');
      expect(diffSummarySpy).toHaveBeenCalledTimes(1);
    });

    it('keeps the context usage in the hover action that covers the percent', async () => {
      await usageFor(() => applyState(storePath('workingSessionIds', ['session-1'])));

      expect(
        container.querySelector('.session-item-working-action')?.getAttribute('title')
      ).toMatch(/^Close session\nUpdated .+\nContext usage \(90%\)$/);
    });

    it('shows the percent for a running session that is not active', async () => {
      const usage = await usageFor(() =>
        applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }))
      );

      expect(usage).not.toBeNull();
    });

    it('keeps the age for an idle session that is not active', async () => {
      expect(await usageFor(() => undefined)).toBeNull();
    });

    it('keeps the age for an active session when the setting is off', async () => {
      const usage = await usageFor(() => {
        applyState(storePath('workingSessionIds', ['session-1']));
        applyState(
          storePath(
            'sessionList',
            readSessionListOptions({
              showContextUsageForActiveSessions: false,
            })
          )
        );
      });

      expect(usage).toBeNull();
    });

    it.each([
      { name: 'the summary has no context', summary: {}, limit: true },
      {
        name: 'history is incomplete',
        summary: { context, historyStatsUnavailable: true },
        limit: true,
      },
      { name: 'the model limit is unknown', summary: { context }, limit: false },
    ])('shows the age without a percent when $name', async ({ summary, limit }) => {
      mockEmptyDiffSummary({ ...summary, files: 1 });
      provideModel(limit ? { context: 200_000, output: 8_000 } : undefined);
      applyState(storePath('sessions', [session('session-1', Date.now())]));
      applyState(storePath('workingSessionIds', ['session-1']));

      renderSessionList();

      await vi.waitFor(() => {
        expect(container.querySelector('.session-item-meta')?.textContent).toContain('1 file');
      });
      flushSolid();
      const age = container.querySelector<HTMLElement>('.session-item-age')!;
      expect(age.textContent).toBe('now');
      expect(age.classList.contains('has-context-usage')).toBe(false);
    });
  });

  it.each([
    { name: 'GPT-6.1 Sol Fast', count: 1, text: 'GPT-6.1 Sol ' },
    { name: 'GPT-6.1 Sol Ultrafast', count: 2, text: 'GPT-6.1 Sol ' },
    { name: 'GPT-6.1 Sol', count: 0, text: 'GPT-6.1 Sol' },
  ])('renders $name with $count speed icons instead of emoji', async ({ name, count, text }) => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-6.1-sol', variant: 'high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-6.1-sol': {
              id: 'gpt-6.1-sol',
              name,
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const details = container.querySelector('.session-item-model-meta');
      expect(details?.textContent).toBe(` · ${text} · High`);
      expect(details?.textContent).not.toContain('⚡');
      const icons = details?.querySelectorAll<HTMLElement>('.model-speed-icon');
      expect(icons).toHaveLength(count);
      icons?.forEach((icon) => {
        expect(icon.classList).toContain('ui-icon');
        expect(icon.style.getPropertyValue('--ui-icon-mask')).toBe(toCssUrl(flashSolidIcon));
      });
    });
    flushSolid();
  });

  it.each([
    [['cred_work', 'cred_personal'], ' · Claude Sonnet · Default · Personal'],
    [['cred_personal'], ' · Claude Sonnet · Default'],
  ])(
    'names the account of the latest response only with several sign-ins (%j)',
    async (credentialIDs, meta) => {
      mockEmptyDiffSummary({
        model: {
          providerID: 'local-gateway',
          modelID: 'claude-sonnet',
          credentialID: 'cred_personal',
        },
      });
      const labels = new Map([
        ['cred_work', 'Work'],
        ['cred_personal', 'Personal'],
      ]);
      applyState(
        storePath('providers', [
          {
            id: 'local-gateway',
            name: 'Local Gateway',
            source: 'api',
            credentials: credentialIDs.map((id) => ({ id, label: labels.get(id) ?? id })),
            models: {
              'claude-sonnet': {
                id: 'claude-sonnet',
                name: 'Claude Sonnet',
                capabilities: {},
                cost: { input: 0, output: 0 },
              },
            },
          },
        ])
      );
      applyState(storePath('sessions', [session('session-1', Date.now())]));

      renderSessionList();

      await vi.waitFor(() =>
        expect(container.querySelector('.session-item-model-meta')?.textContent).toBe(meta)
      );
      // A clipped account name stays available from the visible stats line.
      expect(container.querySelector('.session-item-stats-meta')?.getAttribute('title')).toBe(
        meta.endsWith('Personal') ? 'Account: Personal' : null
      );
      flushSolid();
    }
  );

  it('shows the provider name when no provider icon is available', async () => {
    mockEmptyDiffSummary();
    applyState(
      storePath('providers', [
        {
          id: 'local-gateway',
          name: 'Local Gateway',
          source: 'custom',
          models: {
            'claude-sonnet': {
              id: 'claude-sonnet',
              name: 'Claude Sonnet',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(
      storePath('sessions', [
        session('session-1', Date.now(), {
          model: { providerID: 'local-gateway', id: 'claude-sonnet' },
        }),
      ])
    );

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · Claude Sonnet · Default'
      );
      expect(container.querySelector('.session-item-provider-icon')).toBeNull();
      expect(container.querySelector('.session-item-provider-name')?.textContent).toBe(
        'Local Gateway'
      );
    });
    flushSolid();
  });

  it('shows and opens with the message summary instead of a persisted selection', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
    });
    applyState(
      storePath('providers', [
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'api',
          models: {
            'gpt-5.6-sol': {
              id: 'gpt-5.6-sol',
              name: 'GPT-5.6 Sol',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
            'gpt-5.6-luna': {
              id: 'gpt-5.6-luna',
              name: 'GPT-5.6 Luna',
              capabilities: {},
              cost: { input: 0, output: 0 },
            },
          },
        },
      ])
    );
    applyState(
      storePath('sessionSelectedModels', {
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6-luna', variant: 'max' },
      })
    );
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-model-meta')?.textContent).toBe(
        ' · GPT-5.6 Sol · High'
      );
    });
    flushSolid();

    const send = installBridgeSender();
    vi.mocked(selectSession).mockClear();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);
    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('reveals model details for every row while Alt is held', async () => {
    mockEmptyDiffSummary({
      model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'high' },
    });
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelectorAll('.session-item.has-model-details')).toHaveLength(2);
    });
    flushSolid();
    const list = container.querySelector('.session-list-view')!;

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(true);

    window.dispatchEvent(new KeyboardEvent('keyup', { key: 'Alt' }));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Alt' }));
    flushSolid();
    window.dispatchEvent(new Event('blur'));
    flushSolid();
    expect(list.classList.contains('show-all-model-details')).toBe(false);
  });
});

describe('SessionListView queued messages', () => {
  it('counts the queues that editor chats hold from the host counts', () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));
    applyState(storePath('queuedMessages', []));
    applyState(storePath('queuedSessionCounts', { 'session-2': 2 }));
    try {
      renderSessionList();
      const row = (id: string) =>
        container.querySelector<HTMLElement>(`.session-item[data-session-id="${id}"]`)!;

      expect(row('session-2').querySelector('[aria-label="2 queued messages"]')).not.toBeNull();
      expect(row('session-1').querySelector('.session-item-queued-counter')).toBeNull();
    } finally {
      applyState(storePath('queuedSessionCounts', null));
    }
  });

  it('shows reactive per-session queue counts with the outcome icon', async () => {
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('session-1', now, { summary: { files: 1, additions: 0, deletions: 0 } }),
        session('session-2', now - 1, { summary: { files: 1, additions: 0, deletions: 0 } }),
        session('session-3', now - 2, { summary: { files: 1, additions: 0, deletions: 0 } }),
      ])
    );
    applyState(
      storePath('queuedMessages', [
        { id: 'queue-1', sessionId: 'session-1', text: 'First follow-up' },
        { id: 'queue-2', sessionId: 'session-1', text: 'Second follow-up' },
        { id: 'queue-3', sessionId: 'session-2', text: 'Other session follow-up' },
      ])
    );

    renderSessionList();

    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    const row = (title: string) =>
      rows().find((item) => item.querySelector('.session-item-title-text')?.textContent === title)!;

    const firstCount = row('session-1').querySelector<HTMLElement>(
      '[aria-label="2 queued messages"]'
    );
    const firstButton = row('session-1').querySelector<HTMLButtonElement>('.session-item-main');
    expect(firstCount?.textContent).toBe('2');
    expect(row('session-1').dataset.sessionId).toBe('session-1');
    expect(firstCount?.dataset.sessionId).toBe('session-1');
    expect(firstCount?.dataset.queuedMessageCount).toBe('2');
    expect(firstCount?.id).toBeTruthy();
    expect(firstButton?.getAttribute('aria-describedby')).toBe(firstCount?.id);
    expect(firstCount?.closest('.session-item-trailing')).not.toBeNull();
    flushSolid();
    expect(
      firstCount
        ?.querySelector<HTMLElement>('.session-item-queued-icon')
        ?.style.getPropertyValue('--ui-icon-mask')
    ).toBe(toCssUrl(forwardMessageIcon));
    const secondCount = row('session-2').querySelector<HTMLElement>(
      '[aria-label="1 queued message"]'
    );
    expect(secondCount?.textContent).toBe('1');
    expect(
      row('session-2').querySelector('.session-item-main')?.getAttribute('aria-describedby')
    ).toBe(secondCount?.id);
    expect(row('session-3').querySelector('.session-item-queued-counter')).toBeNull();
    expect(
      row('session-3').querySelector('.session-item-main')?.getAttribute('aria-describedby')
    ).toBeNull();

    applyState(
      storePath(
        'queuedMessages',
        appState.queuedMessages.filter((item) => item.sessionId !== 'session-1')
      )
    );

    await vi.waitFor(() => {
      expect(row('session-1').querySelector('.session-item-queued-counter')).toBeNull();
      expect(row('session-2').querySelector('[aria-label="1 queued message"]')).not.toBeNull();
    });
    flushSolid();
  });
});

describe('SessionListView diff summaries', () => {
  it('does not let an old request settle a new request for the same revision after a reset', async () => {
    const old = deferred<SessionDiffSummary>();
    const current = deferred<SessionDiffSummary>();
    const load = vi
      .spyOn(client.opencode.session, 'diffSummary')
      .mockReturnValueOnce(old.promise)
      .mockReturnValueOnce(current.promise);
    seedSessions([session('pending', Date.now())]);
    renderSessionList();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    unmount();
    resetSessionDiffSummaryStateForTests();
    renderSessionList();
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    const summary = {
      files: 1,
      additions: 4,
      deletions: 0,
      tokens: 100,
      durationMs: 0,
      activeStartedAt: null,
    };
    old.resolve(summary);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    flushSolid();
    expect(getSessionDiffSummaryStateForTests().active).toBe(1);
    expect(container.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    current.resolve(summary);
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
  });

  it('derives each row summary revision without scanning the whole session list', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions(
      Array.from({ length: 80 }, (_, index) => session(`session-${index}`, now - index))
    );
    renderSessionList();
    flushSolid();
    const originalFind = Array.prototype.find;
    let scannedSessions = 0;
    const find = vi.spyOn(Array.prototype, 'find').mockImplementation(function (
      this: unknown[],
      predicate,
      thisArg
    ) {
      if (this.length !== 80) return originalFind.call(this, predicate, thisArg);
      return originalFind.call(
        this,
        (...args: Parameters<typeof predicate>) => {
          scannedSessions += 1;
          return predicate.apply(thisArg, args);
        },
        thisArg
      );
    });
    try {
      applyState(storePath('sessions', 0, 'time', 'updated', now + 1));
      flushSolid();
    } finally {
      find.mockRestore();
    }
    // Baseline before W5: rows found themselves by scanning the list (3,240 predicate calls).
    expect(scannedSessions).toBe(0);
  });

  it('does not reread settled row statistics when another summary resolves', async () => {
    const pending = deferred<SessionDiffSummary>();
    let settledTokenReads = 0;
    const settled: SessionDiffSummary = {
      files: 2,
      additions: 6,
      deletions: 4,
      get tokens() {
        settledTokenReads += 1;
        return 900;
      },
      durationMs: 65_000,
      activeStartedAt: null,
    };
    vi.spyOn(client.opencode.session, 'diffSummary').mockImplementation((id) =>
      id === 'settled' ? Promise.resolve(settled) : pending.promise
    );
    const now = Date.now();
    seedSessions([session('settled', now), session('pending', now - 1)]);
    renderSessionList();
    const settledRow = container.querySelector('[data-session-id="settled"]');
    const pendingRow = container.querySelector('[data-session-id="pending"]');
    await vi.waitFor(() => expect(settledRow?.textContent).toContain('900 tokens'));
    flushSolid();
    expect(pendingRow?.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    const previousText = settledRow?.textContent;
    settledTokenReads = 0;

    pending.resolve({
      files: 3,
      additions: 10,
      deletions: 2,
      tokens: 1200,
      durationMs: 10_000,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();

    expect(settledTokenReads).toBe(0);
    expect(container.querySelector('[data-session-id="settled"]')).toBe(settledRow);
    expect(container.querySelector('[data-session-id="pending"]')).toBe(pendingRow);
    expect(settledRow?.textContent).toBe(previousText);
    expect(pendingRow?.textContent).toContain('3 files');
    expect(pendingRow?.querySelector('.session-item-meta-skeleton')).toBeNull();
  });

  it('shows a skeleton instead of zero counters while the aggregate summary loads', async () => {
    const pending = deferred<{
      files: number;
      additions: number;
      deletions: number;
      tokens: number;
      durationMs: number;
      activeStartedAt: number | null;
    }>();
    vi.spyOn(client.opencode.session, 'diffSummary').mockReturnValue(pending.promise);
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta-skeleton')).not.toBeNull();
    });
    flushSolid();
    expect(container.querySelector('.session-item-meta')?.textContent).not.toContain('0 files');

    pending.resolve({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      durationMs: 65_000,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta-skeleton')).toBeNull();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('2 files');
    });
    flushSolid();
    expect(container.querySelector('.session-item-cost')).toBeNull();
  });

  it('uses the aggregate session diff response instead of loading full diffs or messages', async () => {
    const diffSummarySpy = vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 12_345,
      tokenBreakdown: {
        session: {
          total: 100,
          input: 100,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.0074,
        },
        subagents: {
          total: 200,
          input: 200,
          output: 0,
          reasoning: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0.0626,
        },
        subagentCount: 2,
      },
      durationMs: 65_000,
      activeStartedAt: null,
    });
    const diffSpy = vi.spyOn(client.session, 'diff').mockResolvedValue([]);
    const messagesSpy = vi.spyOn(client.session, 'messages').mockResolvedValue([]);
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() =>
      expect(diffSummarySpy).toHaveBeenCalledWith('session-1', expect.any(Number), {
        directory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('2 files');
    });
    flushSolid();
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('+6');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('-4');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('12k tokens');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('1m 5s');
    const tokenLabel = Array.from(container.querySelectorAll('.session-item-meta span')).find(
      (element) => element.textContent === '12k tokens'
    );
    expect(tokenLabel).toBeDefined();
    expect(tokenLabel?.hasAttribute('title')).toBe(false);
    expect(container.querySelector('[title="1m 5s total time worked"]')).not.toBeNull();
    expect(container.querySelector('.session-item-cost')?.textContent).toBe('$0.07');
    expect(container.querySelector('.session-item-meta')?.textContent).toContain('1m 5s · $0.07');
    expect(diffSpy).not.toHaveBeenCalled();
    expect(messagesSpy).not.toHaveBeenCalled();
  });

  it('compacts large edit counts', async () => {
    vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 62,
      additions: 8_190,
      deletions: 32_568,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('62 files');
      expect(meta).toContain('+8190');
      expect(meta).toContain('-33K');
    });
    flushSolid();
  });

  it('labels trimmed file summaries without zero line counts', async () => {
    vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 0,
      filesTruncated: true,
      historyStatsUnavailable: true,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(storePath('sessions', [session('session-1', Date.now())]));

    renderSessionList();

    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('Large change set');
      expect(meta).not.toContain('+0');
      expect(meta).not.toContain('-0');
      expect(meta).not.toContain('tokens');
    });
    flushSolid();
  });

  it('uses loaded diff counts when stale edit counts already exist on the session', async () => {
    const diffSummarySpy = vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 2,
      additions: 6,
      deletions: 4,
      tokens: 900,
      durationMs: 0,
      activeStartedAt: null,
    });
    applyState(
      storePath('sessions', [
        session('session-1', Date.now(), {
          summary: { files: 1, additions: 3, deletions: 2 },
        }),
      ])
    );

    renderSessionList();

    await vi.waitFor(() =>
      expect(diffSummarySpy).toHaveBeenCalledWith('session-1', expect.any(Number), {
        directory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => {
      const meta = container.querySelector('.session-item-meta')?.textContent;
      expect(meta).toContain('2 files');
      expect(meta).toContain('+6');
      expect(meta).toContain('-4');
      expect(meta).toContain('900 tokens');
    });
    flushSolid();
  });

  it('updates the duration of a running session every second', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    flushSolid();
    vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 100,
      durationMs: 5_000,
      activeStartedAt: 90_000,
    });
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));
    applyState(storePath('sessions', [session('session-1', 100_000)]));

    try {
      renderSessionList();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('15s');

      await vi.advanceTimersByTimeAsync(2_000);
      flushSolid();
      expect(container.querySelector('.session-item-meta')?.textContent).toContain('17s');
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('caps and drops queued work when sessions are no longer visible', async () => {
    const pending = deferred<{
      files: number;
      additions: number;
      deletions: number;
      tokens: number;
      durationMs: number;
      activeStartedAt: number | null;
    }>();
    vi.spyOn(client.opencode.session, 'diffSummary').mockReturnValue(pending.promise);
    applyState(
      storePath(
        'sessions',
        Array.from({ length: 160 }, (_, index) => session(`session-${index}`, Date.now() - index))
      )
    );

    renderSessionList();

    expect(getSessionDiffSummaryStateForTests().active).toBe(4);
    expect(getSessionDiffSummaryStateForTests().queued).toBeGreaterThan(0);
    expect(getSessionDiffSummaryStateForTests().queued).toBeLessThan(30);

    applyState(storePath('sessions', []));
    expect(getSessionDiffSummaryStateForTests().queued).toBe(0);

    pending.resolve({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 0,
      durationMs: 0,
      activeStartedAt: null,
    });
    flushSolid();
    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();
  });

  it('loads summaries only when rows approach the scroll viewport', async () => {
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    let observerCount = 0;
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {
        observerCount += 1;
      }

      observe(target: Element) {
        callbacks.set(target, this.callback);
      }

      unobserve(target: Element) {
        callbacks.delete(target);
      }

      disconnect() {}
    }
    // SAFETY: The fixture provides the unknown fields read by this statement.
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);
    const diffSummarySpy = mockEmptyDiffSummary();
    const now = Date.now();
    applyState(
      storePath(
        'sessions',
        Array.from({ length: 20 }, (_, index) => session(`viewport-session-${index}`, now - index))
      )
    );

    cleanup = render(() => <SessionListView />, container);
    flushSolid();
    expect(diffSummarySpy).not.toHaveBeenCalled();

    const rows = Array.from(container.querySelectorAll('.session-item')).slice(0, 3);
    expect(rows).toHaveLength(3);
    expect(rows.every((row) => callbacks.has(row))).toBe(true);
    expect(observerCount).toBe(1);
    for (const row of rows) {
      // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
      callbacks.get(row)?.(
        [{ target: row, isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver
      );
    }

    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(3));
    flushSolid();
    await vi.waitFor(() =>
      expect(getSessionDiffSummaryStateForTests()).toMatchObject({ active: 0, queued: 0 })
    );
    flushSolid();
  });

  it('bounds cached summaries across changing visible session sets', async () => {
    mockEmptyDiffSummary();
    renderSessionList();

    for (let batch = 0; batch < 3; batch += 1) {
      applyState(
        storePath(
          'sessions',
          Array.from({ length: 90 }, (_, index) =>
            session(`batch-${batch}-session-${index}`, Date.now() - index)
          )
        )
      );
      await vi.waitFor(
        () => {
          const state = getSessionDiffSummaryStateForTests();
          expect(state.active).toBe(0);
          expect(state.queued).toBe(0);
        },
        { timeout: 5_000 }
      );
      flushSolid();
    }

    const state = getSessionDiffSummaryStateForTests();
    expect(state.cached).toBe(state.cacheLimit);
  });

  it('settles failures for a revision instead of immediately retrying', async () => {
    const diffSummarySpy = vi
      .spyOn(client.opencode.session, 'diffSummary')
      .mockRejectedValue(new Error('server unavailable'));
    const updated = Date.now();
    applyState(storePath('sessions', [session('session-1', updated)]));

    renderSessionList();

    await vi.waitFor(() => expect(getSessionDiffSummaryStateForTests().active).toBe(0));
    flushSolid();
    expect(diffSummarySpy).toHaveBeenCalledTimes(1);

    applyState(storePath('sessions', [session('session-1', updated)]));
    await Promise.resolve();
    flushSolid();
    expect(diffSummarySpy).toHaveBeenCalledTimes(1);

    applyState(storePath('sessions', [session('session-1', updated + 1)]));
    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(2));
    flushSolid();
  });

  it('refreshes a root summary when a descendant session updates', async () => {
    const diffSummarySpy = vi.spyOn(client.opencode.session, 'diffSummary').mockResolvedValue({
      files: 0,
      additions: 0,
      deletions: 0,
      tokens: 100,
      durationMs: 0,
      activeStartedAt: null,
    });
    seedSessions([
      session('session-1', 100_000),
      session('child-1', 100_000, { parentID: 'session-1' }),
    ]);

    renderSessionList();
    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(1));
    flushSolid();

    seedSessions([
      session('session-1', 100_000),
      session('child-1', 100_001, {
        parentID: 'session-1',
        tokens: {
          input: 200,
          output: 20,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      }),
    ]);

    await vi.waitFor(() => expect(diffSummarySpy).toHaveBeenCalledTimes(2));
    flushSolid();
    expect(diffSummarySpy).toHaveBeenNthCalledWith(2, 'session-1', 100_001, {
      directory: '/repo',
    });
  });
});

describe('SessionListView pins', () => {
  it('does not show a reorder handle for the only pinned session', () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('pinned', now), session('unpinned', now - 1_000)]));
    applyState(storePath('pinnedSessionIds', ['pinned']));
    applyState(
      storePath('sessionStatus', {
        pinned: { type: 'busy', background: true },
        unpinned: { type: 'busy', background: true },
      })
    );

    renderSessionList();

    const pinnedRow = container.querySelector<HTMLElement>('[data-session-id="pinned"]');
    expect(pinnedRow?.querySelector('.session-item-drag-handle')).toBeNull();
    expect(pinnedRow?.querySelector('.session-item-leading.has-status')).not.toBeNull();
    expect(container.querySelector('.session-item-leading.can-reorder')).toBeNull();
  });

  it('keeps a non-blocking service counter visible in the sessions list while the session is idle', () => {
    applyState(storePath('sessions', [session('server', Date.now())]));
    applyState(storePath('sessionStatus', { server: { type: 'idle', backgroundServices: 1 } }));
    renderSessionList();
    const badge = container.querySelector('.session-item-background-services');
    expect(badge?.getAttribute('aria-label')).toBe('1 running background service');
    expect(badge?.querySelector('.session-item-subagents-count')?.textContent).toBe('1');
    applyState(storePath('sessionStatus', { server: { type: 'idle' } }));
    expect(container.querySelector('.session-item-background-services')).toBeNull();
  });

  it('pins and unpins a session from its row menu and marks it', async () => {
    const setPinned = vi
      .spyOn(client.opencode.session, 'setPinned')
      .mockResolvedValueOnce(['session-1'])
      .mockResolvedValueOnce([]);
    mockEmptyDiffSummary();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();

    const row = () => container.querySelector<HTMLElement>('.session-item')!;
    expect(row().querySelector('.session-item-pin')).toBeNull();
    expect(row().querySelector('.session-item-archive')).toBeNull();

    expect(row().querySelector('[aria-label="Session actions"]')).toBeNull();
    openSessionActions(row());
    clickMenuItem('Pin session');

    await vi.waitFor(() =>
      expect(setPinned).toHaveBeenCalledWith('session-1', true, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(row().classList.contains('is-pinned')).toBe(true);
      const pinnedIcon = row().querySelector<HTMLElement>('.session-item-pinned-icon');
      expect(pinnedIcon?.classList).toContain('ui-icon');
      expect(pinnedIcon?.style.getPropertyValue('--ui-icon-width')).toBe('12px');
    });
    flushSolid();
    openSessionActions(row());
    clickMenuItem('Unpin session');

    await vi.waitFor(() =>
      expect(setPinned).toHaveBeenLastCalledWith('session-1', false, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(row().classList.contains('is-pinned')).toBe(false);
      expect(row().querySelector('[aria-label="Pinned session"]')).toBeNull();
    });
    flushSolid();
  });

  it('marks a session as todo from its row menu without changing its order', async () => {
    const setTodo = vi
      .spyOn(client.opencode.session, 'setTodo')
      .mockResolvedValueOnce(['older'])
      .mockResolvedValueOnce([]);
    mockEmptyDiffSummary();
    const now = Date.now();
    applyState(storePath('sessions', [session('newer', now), session('older', now - 1_000)]));
    renderSessionList();

    const row = () => container.querySelector<HTMLElement>('[data-session-id="older"]')!;
    const order = () =>
      [...container.querySelectorAll<HTMLElement>('.session-item')].map(
        (item) => item.dataset.sessionId
      );
    expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull();
    openSessionActions(row());
    clickMenuItem('Mark as ToDo');

    await vi.waitFor(() =>
      expect(setTodo).toHaveBeenCalledWith('older', true, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      const marker = row().querySelector<HTMLElement>('.session-item-indicator.is-todo');
      expect(marker?.getAttribute('aria-label')).toBe('ToDo');
      expect(
        marker?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(squareIcon));
    });
    expect(order()).toEqual(['newer', 'older']);

    // The host clears the mark when the next prompt reaches the session.
    applyState(storePath('todoSessionIds', []));
    expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull();

    applyState(storePath('todoSessionIds', ['older']));
    openSessionActions(row());
    clickMenuItem('Remove ToDo mark');
    await vi.waitFor(() =>
      expect(setTodo).toHaveBeenLastCalledWith('older', false, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() =>
      expect(row().querySelector('.session-item-indicator.is-todo')).toBeNull()
    );
  });

  it('moves a recent session to Archive from its row menu and back', async () => {
    const setArchived = vi
      .spyOn(client.opencode.session, 'setArchived')
      .mockResolvedValueOnce(['older'])
      .mockResolvedValueOnce([]);
    mockEmptyDiffSummary();
    const now = Date.now();
    applyState(storePath('sessions', [session('newer', now), session('older', now - 1_000)]));
    renderSessionList();

    const row = () => container.querySelector<HTMLElement>('[data-session-id="older"]');
    const archiveToggle = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
      ).find((button) => button.textContent?.includes('Archive'));
    openSessionActions(row()!);
    clickMenuItem('Move to Archive');

    await vi.waitFor(() =>
      expect(setArchived).toHaveBeenCalledWith('older', true, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => {
      expect(row()).toBeNull();
      expect(archiveToggle()?.textContent).toContain('1');
    });

    click(archiveToggle()!);
    flushSolid();
    await vi.waitFor(() => expect(row()).not.toBeNull());
    openSessionActions(row()!);
    clickMenuItem('Move out of Archive');
    await vi.waitFor(() =>
      expect(setArchived).toHaveBeenLastCalledWith('older', false, { directory: '/repo' })
    );
    flushSolid();
    await vi.waitFor(() => expect(archiveToggle()).toBeUndefined());
  });

  it.each([
    ['an older session already in Archive by age', ['older'], [], ['older']],
    ['an older session moved to Archive by hand', ['older'], ['older'], ['older']],
    ['a pinned session', ['pinned'], [], []],
  ])('offers no Archive action for %s', (_label, ids, archived, old) => {
    mockEmptyDiffSummary();
    const now = Date.now();
    applyState(storePath('pinnedSessionIds', ids.includes('pinned') ? ['pinned'] : []));
    applyState(storePath('archivedSessionIds', archived));
    applyState(
      storePath(
        'sessions',
        ids.map((id) => session(id, old.includes(id) ? now - 3 * 86_400_000 : now))
      )
    );
    renderSessionList();
    if (old.length > 0) {
      click(
        Array.from(
          container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
        ).find((button) => button.textContent?.includes('Archive'))!
      );
      flushSolid();
    }

    openSessionActions(container.querySelector<HTMLElement>(`[data-session-id="${ids[0]}"]`)!);

    const labels = Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) =>
      item.textContent?.trim()
    );
    expect(labels).toContain('Move to Recycle Bin');
    expect(labels).not.toContain('Move to Archive');
    expect(labels).not.toContain('Move out of Archive');
  });

  it('prefers a live status indicator over the todo mark', () => {
    applyState(storePath('sessions', [session('busy', Date.now())]));
    applyState(storePath('todoSessionIds', ['busy']));
    applyState(storePath('sessionStatus', { busy: { type: 'busy' } }));
    renderSessionList();

    const row = container.querySelector<HTMLElement>('[data-session-id="busy"]');
    expect(row?.querySelector('.session-item-indicator.is-running')).not.toBeNull();
    expect(row?.querySelector('.session-item-indicator.is-todo')).toBeNull();
  });

  it('shows active and resolved goals beside the session counters', async () => {
    const goal = (status: 'active' | 'paused' | 'complete') => ({
      id: 'goal-1',
      objective: 'Ship it',
      status,
      rounds: 0,
      maxRounds: 50,
      updatedAt: 1,
    });
    const readGoal = vi
      .spyOn(client.session, 'goal')
      .mockImplementation(async (sessionID) => (sessionID === 'with-goal' ? goal('active') : null));
    mockEmptyDiffSummary();
    const previousStatus = appState.serverStatus;
    applyState(storePath('serverStatus', { state: 'running' }));
    const now = Date.now();
    applyState(storePath('sessions', [session('with-goal', now), session('no-goal', now - 1)]));
    try {
      renderSessionList();
      const badge = () =>
        container.querySelector<HTMLElement>('[data-session-id="with-goal"] .session-item-goal');
      await vi.waitFor(() => expect(badge()?.getAttribute('aria-label')).toBe('Goal active'));
      const iconMask = () =>
        badge()?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask');
      expect(iconMask()).toBe(toCssUrl(pasteClipboardIcon));
      expect(readGoal).toHaveBeenCalledWith('with-goal', { directory: '/repo' });
      expect(container.querySelector('[data-session-id="no-goal"] .session-item-goal')).toBeNull();

      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'server/event',
            payload: {
              type: 'session.goal.updated',
              properties: { sessionID: 'with-goal', goal: goal('complete') },
            },
          },
        })
      );
      flushSolid();
      expect(badge()?.getAttribute('aria-label')).toBe('Goal complete');
      expect(iconMask()).toBe(toCssUrl(clipboardCheckIcon));

      window.dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'server/event',
            payload: {
              type: 'session.goal.updated',
              properties: { sessionID: 'with-goal', goal: null },
            },
          },
        })
      );
      flushSolid();
      expect(badge()).toBeNull();
    } finally {
      applyState(storePath('serverStatus', previousStatus));
    }
  });

  it('separates the pinned group from the first unpinned session', () => {
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('unpinned', now),
        session('pinned-newer', now - 1_000),
        session('pinned-older', now - 2_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['pinned-newer', 'pinned-older']));

    renderSessionList();

    const rows = Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    expect(rows.map((row) => row.querySelector('.session-item-title-text')?.textContent)).toEqual([
      'pinned-newer',
      'pinned-older',
      'unpinned',
    ]);
    expect(rows.filter((row) => row.classList.contains('starts-unpinned-group'))).toEqual([
      rows[2],
    ]);
  });

  it('renders persisted pin order and reorders pinned sessions by drag and drop', async () => {
    const reorderPinned = vi
      .spyOn(client.opencode.session, 'reorderPinned')
      .mockResolvedValue(['pinned-newer', 'pinned-older']);
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('pinned-newer', now),
        session('pinned-older', now - 1_000),
        session('unpinned', now + 1_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['pinned-older', 'pinned-newer']));
    applyState(storePath('sessionStatus', { 'pinned-newer': { type: 'busy' } }));
    renderSessionList();

    const rows = () => Array.from(container.querySelectorAll<HTMLElement>('.session-item'));
    expect(rows().map((row) => row.dataset.sessionId)).toEqual([
      'pinned-older',
      'pinned-newer',
      'unpinned',
    ]);
    const handles = container.querySelectorAll<HTMLElement>('.session-item-drag-handle');
    expect(handles).toHaveLength(2);
    expect(container.querySelectorAll('.session-item-leading.can-reorder')).toHaveLength(2);
    expect(
      container.querySelector('[data-session-id="unpinned"] .session-item-leading.can-reorder')
    ).toBeNull();
    expect(rows()[0]?.querySelector('.session-item-leading.has-status')).toBeNull();
    expect(
      rows()[0]?.querySelector('.session-item-leading > .session-item-drag-handle')
    ).not.toBeNull();
    expect(
      rows()[1]?.querySelector('.session-item-leading.has-status > .session-status-indicator')
    ).not.toBeNull();
    expect(
      rows()[1]?.querySelector('.session-item-leading.has-status > .session-item-drag-handle')
    ).not.toBeNull();

    const dataTransfer = createDragDataTransfer();
    dispatchDragEvent(handles[0]!, 'dragstart', dataTransfer);
    flushSolid();
    dispatchDragEvent(rows()[1]!, 'dragover', dataTransfer);
    flushSolid();
    expect(rows()[0]?.classList.contains('is-dragging-pinned')).toBe(true);
    expect(rows()[1]?.classList.contains('is-drag-over-pinned')).toBe(true);
    dispatchDragEvent(rows()[1]!, 'drop', dataTransfer);
    flushSolid();

    await vi.waitFor(() =>
      expect(reorderPinned).toHaveBeenCalledWith('pinned-older', 'pinned-newer', {
        directory: '/repo',
        targetDirectory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() =>
      expect(rows().map((row) => row.dataset.sessionId)).toEqual([
        'pinned-newer',
        'pinned-older',
        'unpinned',
      ])
    );
    flushSolid();
  });

  it('supports keyboard pin reordering and restores order after a failed write', async () => {
    const reorderPinned = vi
      .spyOn(client.opencode.session, 'reorderPinned')
      .mockRejectedValue(new Error('write failed'));
    const now = Date.now();
    applyState(storePath('sessions', [session('first', now), session('second', now - 1_000)]));
    applyState(storePath('pinnedSessionIds', ['first', 'second']));
    renderSessionList();

    container
      .querySelector<HTMLButtonElement>('[aria-label="Reorder pinned session: first"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    flushSolid();

    await vi.waitFor(() =>
      expect(reorderPinned).toHaveBeenCalledWith('first', 'second', {
        directory: '/repo',
        targetDirectory: '/repo',
      })
    );
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('write failed'));
    flushSolid();
    expect(appState.pinnedSessionIds).toEqual(['first', 'second']);
    expect(
      Array.from(container.querySelectorAll<HTMLElement>('.session-item')).map(
        (row) => row.dataset.sessionId
      )
    ).toEqual(['first', 'second']);
  });
  it('keeps a pin snapshot that arrives while a failed reorder is in flight', async () => {
    vi.spyOn(client.opencode.session, 'reorderPinned').mockImplementation(async () => {
      applyPinnedSessionsSync(['second', 'third', 'first']);
      throw new Error('write failed');
    });
    const now = Date.now();
    applyState(
      storePath('sessions', [
        session('first', now),
        session('second', now - 1_000),
        session('third', now - 2_000),
      ])
    );
    applyState(storePath('pinnedSessionIds', ['first', 'second']));
    renderSessionList();

    container
      .querySelector<HTMLButtonElement>('[aria-label="Reorder pinned session: first"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'ArrowDown' }));
    flushSolid();
    await vi.waitFor(() => expect(error()).toBe('write failed'));
    flushSolid();

    expect(appState.pinnedSessionIds).toEqual(['second', 'third', 'first']);
  });
});

describe('SessionListView selection', () => {
  it('does not steal focus after pointer interaction during mount', () => {
    let focusCallback: FrameRequestCallback | undefined;
    const requestFrame = vi
      .spyOn(globalThis, 'requestAnimationFrame')
      .mockImplementation((callback) => {
        focusCallback = callback;
        return 42;
      });
    const cancelFrame = vi.spyOn(globalThis, 'cancelAnimationFrame').mockImplementation(() => {});
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();

    const sessionButton = container.querySelector<HTMLButtonElement>('.session-item-main')!;
    sessionButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    flushSolid();
    sessionButton.focus();
    flushSolid();
    focusCallback?.(performance.now());
    flushSolid();

    expect(document.activeElement).toBe(sessionButton);
    expect(requestFrame).toHaveBeenCalledOnce();
    unmount();
    expect(cancelFrame).toHaveBeenCalledWith(42);
  });

  it('does not highlight the active session in the session picker', () => {
    mockEmptyDiffSummary();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    applyState(storePath('activeSessionId', 'session-1'));

    renderSessionList();

    expect(container.querySelector('.session-item')?.classList.contains('active')).toBe(false);
    expect(container.querySelector('.session-item-main')?.getAttribute('aria-current')).toBeNull();
  });

  it('highlights the editor chat that receives context', () => {
    mockEmptyDiffSummary();
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );
    applyState(storePath('activeSessionId', 'session-2'));
    applyState(storePath('activeEditorSessionId', 'session-1'));

    try {
      renderSessionList();

      const items = container.querySelectorAll('.session-item');
      expect(items[0]?.classList.contains('active')).toBe(true);
      expect(items[0]?.classList.contains('is-active-editor')).toBe(true);
      expect(items[0]?.querySelector('.session-item-main')?.getAttribute('aria-current')).toBe(
        'page'
      );
      expect(items[1]?.classList.contains('active')).toBe(false);
      expect(
        items[1]?.querySelector('.session-item-main')?.getAttribute('aria-current')
      ).toBeNull();
    } finally {
      applyState(storePath('activeEditorSessionId', null));
    }
  });

  it('navigates, wraps, scrolls, and opens sessions with the keyboard', async () => {
    const scrollIntoView = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );

    try {
      const send = installBridgeSender();
      cleanup = render(() => <SessionListView />, container);
      flushSolid();
      const list = container.querySelector<HTMLElement>('.session-list-view')!;
      const items = Array.from(container.querySelectorAll<HTMLElement>('.session-item'));

      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);
      expect(scrollIntoView).toHaveBeenLastCalledWith({ block: 'nearest' });

      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      await Promise.resolve();
      flushSolid();
      expect(items[0]?.classList.contains('keyboard-focus')).toBe(true);

      vi.mocked(selectSession).mockClear();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      flushSolid();
      expect(send).toHaveBeenCalledWith({
        type: 'session/open-in-editor',
        payload: {
          sessionId: 'session-1',
          directory: '/repo',
          rootSessionId: 'session-1',
          title: 'session-1',
          model: undefined,
        },
      });
      expect(selectSession).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('synchronizes keyboard selection when a session receives focus', () => {
    applyState(
      storePath('sessions', [
        session('session-1', Date.now()),
        session('session-2', Date.now() - 1),
      ])
    );
    cleanup = render(() => <SessionListView />, container);
    flushSolid();

    const buttons = container.querySelectorAll<HTMLButtonElement>('.session-item-main');
    buttons[1]!.focus();
    flushSolid();

    expect(
      container.querySelectorAll('.session-item')[1]?.classList.contains('keyboard-focus')
    ).toBe(true);
  });

  it('does not let stationary hover override keyboard selection after a refresh', async () => {
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = vi.fn();
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));

    try {
      cleanup = render(() => <SessionListView />, container);
      flushSolid();

      const list = container.querySelector<HTMLElement>('.session-list-view')!;
      let items = container.querySelectorAll<HTMLElement>('.session-item');
      items[0]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      flushSolid();
      list.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      flushSolid();
      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);

      applyState(
        storePath('sessions', [session('session-1', now + 1), session('session-2', now - 1)])
      );
      await Promise.resolve();
      flushSolid();
      items = container.querySelectorAll<HTMLElement>('.session-item');
      items[0]!.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
      flushSolid();

      expect(items[1]?.classList.contains('keyboard-focus')).toBe(true);
      items[0]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
      flushSolid();
      expect(items[0]?.classList.contains('keyboard-focus')).toBe(true);
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }
  });

  it('rewrites only the classes of rows whose hover state changed', async () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    applyState(
      storePath(
        'sessions',
        Array.from({ length: 20 }, (_, index) => session(`session-${index}`, now - index))
      )
    );
    cleanup = render(() => <SessionListView />, container);
    flushSolid();
    const items = container.querySelectorAll<HTMLElement>('.session-item');
    expect(items).toHaveLength(20);
    let classWrites = 0;
    const observer = new MutationObserver((records) => {
      classWrites += records.length;
    });
    for (const item of items) observer.observe(item, { attributeFilter: ['class'] });

    items[2]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    items[3]!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    await Promise.resolve();
    observer.disconnect();

    // Row 2 gains focus, then row 2 loses it and row 3 gains it; other rows stay untouched.
    expect(classWrites).toBe(3);
  });

  it('clears pointer focus when the pointer leaves a session', () => {
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    cleanup = render(() => <SessionListView />, container);
    flushSolid();

    const item = container.querySelector<HTMLElement>('.session-item')!;
    item.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    expect(item.classList.contains('keyboard-focus')).toBe(true);

    item.dispatchEvent(new MouseEvent('mouseleave'));
    flushSolid();
    expect(item.classList.contains('keyboard-focus')).toBe(false);
  });

  it('opens a session from the trailing row area', () => {
    const send = installBridgeSender();
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();

    click(container.querySelector<HTMLElement>('.session-item-age')!);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
  });

  it('opens sessions on pointer down without opening them again on click', () => {
    const send = installBridgeSender();
    const opened = () =>
      send.mock.calls.filter(
        ([message]) => isRecord(message) && message.type === 'session/open-in-editor'
      );
    applyState(storePath('sessions', [session('session-1', Date.now())]));
    renderSessionList();
    const row = container.querySelector<HTMLElement>('.session-item')!;
    const capturePointer = vi.fn();
    row.setPointerCapture = capturePointer;

    row.querySelector<HTMLElement>('.session-item-main')!.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        pointerId: 7,
        pointerType: 'mouse',
      })
    );
    flushSolid();
    expect(capturePointer).toHaveBeenCalledWith(7);
    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });

    click(row.querySelector<HTMLElement>('.session-item-main')!);
    expect(opened()).toHaveLength(1);

    const trailingControl = document.createElement('button');
    row.append(trailingControl);
    trailingControl.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 8 })
    );
    flushSolid();
    expect(capturePointer).toHaveBeenCalledTimes(1);
    expect(opened()).toHaveLength(1);
  });

  it('opens picker sessions on pointer down without starting text selection', () => {
    const send = installBridgeSender();
    const opened = () =>
      send.mock.calls.filter(
        ([message]) => isRecord(message) && message.type === 'session/open-in-editor'
      );
    const now = Date.now();
    applyState(storePath('sessions', [session('session-1', now), session('session-2', now - 1)]));
    renderSessionList();
    const row = container.querySelector<HTMLElement>('.session-item')!;

    const pointerDown = new PointerEvent('pointerdown', {
      bubbles: true,
      cancelable: true,
      button: 0,
      pointerId: 7,
      pointerType: 'mouse',
    });
    row.querySelector<HTMLElement>('.session-item-main')!.dispatchEvent(pointerDown);
    flushSolid();

    expect(pointerDown.defaultPrevented).toBe(true);
    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    applyState(storePath('sessions', [session('session-2', now + 1), session('session-1', now)]));
    click(row.querySelector<HTMLElement>('.session-item-main')!);
    expect(opened()).toHaveLength(1);
  });
});

describe('SessionListView ordering', () => {
  it('keeps the spinner when a completion dot briefly returns to running', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    flushSolid();
    applyState(storePath('sessions', [session('session-1', 500)]));
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));
    applyState(storePath('completedSessionResponses', { 'session-1': 10_000 }));

    try {
      renderSessionList();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      await vi.advanceTimersByTimeAsync(600);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'busy' }));
      await vi.advanceTimersByTimeAsync(1200);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      applyState(storePath('sessionStatus', 'session-1', { type: 'idle' }));
      await vi.advanceTimersByTimeAsync(1199);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-running')
      ).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(
        container.querySelector('.session-item-indicator')?.classList.contains('is-completed')
      ).toBe(true);
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('preserves a running indicator across same-session updates', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now)]);
    applyState(storePath('sessionStatus', { 'session-1': { type: 'busy' } }));

    renderSessionList();

    const indicator = container.querySelector('.session-item-indicator.is-running');
    expect(indicator).not.toBeNull();

    seedSessions([session('session-1', now + 1, { title: 'Updated title' })]);

    expect(container.querySelector('.session-item-indicator.is-running')).toBe(indicator);
  });

  it('keeps similarly updated sessions in newest-created-first order', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([
      session('older-created', now - 1_000, {
        time: { created: now - 50_000, updated: now - 1_000 },
      }),
      session('newer-created', now - 20_000, {
        time: { created: now - 30_000, updated: now - 20_000 },
      }),
    ]);

    renderSessionList();

    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['newer-created', 'older-created']);
  });
});

describe('SessionListView sub-agent tree', () => {
  const MINUTE = 60_000;
  afterEach(() => setSubagentListView('tree'));
  const rowsSummary = () =>
    Array.from(container.querySelectorAll<HTMLElement>('.session-item')).map((row) => [
      row.dataset.sessionId,
      Array.from(row.querySelectorAll('.session-item-tree-guide')).map((guide) =>
        guide.className.replace('session-item-tree-guide is-', '')
      ),
    ]);
  const seedTree = () => {
    const now = Date.now();
    seedSessions([
      session('parent', now),
      session('child-a', now - 30 * MINUTE, { parentID: 'parent' }),
      session('child-b', now - 10 * MINUTE, { parentID: 'parent' }),
      session('grand-a', now - MINUTE, { parentID: 'child-a' }),
      session('grand-a2', now - 20 * MINUTE, { parentID: 'child-a' }),
      session('great-a', now - 2 * MINUTE, { parentID: 'grand-a' }),
    ]);
  };

  it('nests sub-agents under their parents with the newest branch first', () => {
    mockEmptyDiffSummary();
    seedTree();

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    // child-a is older than child-b, but its branch has the newest update.
    expect(rowsSummary()).toEqual([
      ['child-a', []],
      ['grand-a', ['branch']],
      ['great-a', ['through', 'last']],
      ['grand-a2', ['last']],
      ['child-b', []],
    ]);
    // Status indicators stay in the fixed leading column; only the title side nests.
    const nested = container.querySelector<HTMLElement>('[data-session-id="great-a"]')!;
    expect(nested.firstElementChild?.classList).toContain('session-item-leading');
    expect(nested.dataset.treeDepth).toBe('2');
  });

  it('lists sub-agents newest first in flat view and reports nesting to the header', () => {
    mockEmptyDiffSummary();
    seedTree();

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();
    expect(hasNestedSubagents('parent')).toBe(true);

    setSubagentListView('flat');
    flushSolid();

    expect(rowsSummary()).toEqual([
      ['grand-a', []],
      ['great-a', []],
      ['child-b', []],
      ['grand-a2', []],
      ['child-a', []],
    ]);

    cleanup?.();
    cleanup = undefined;
    flushSolid();
    expect(hasNestedSubagents('parent')).toBe(false);
  });

  it('does not report single-level sub-agent lists as nested', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([
      session('parent', now),
      session('child-a', now - MINUTE, { parentID: 'parent' }),
      session('child-b', now - 2 * MINUTE, { parentID: 'parent' }),
    ]);

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    expect(hasNestedSubagents('parent')).toBe(false);
    expect(container.querySelector('.session-item-tree-guide')).toBeNull();
  });

  it('starts a branch for sessions whose parent is not listed', () => {
    const now = Date.now();
    const sessions = [
      session('orphan', now, { parentID: 'missing' }),
      session('child', now - MINUTE, { parentID: 'parent' }),
      session('loop-a', now - 2 * MINUTE, { parentID: 'loop-b' }),
      session('loop-b', now - 3 * MINUTE, { parentID: 'loop-a' }),
    ];

    const arranged = arrangeSubagentSessions(sessions, 'tree', now);

    // Cyclic links never reach a root but stay visible.
    expect(arranged.sessions.map((item) => item.id)).toEqual([
      'orphan',
      'child',
      'loop-a',
      'loop-b',
    ]);
    expect(arranged.guides.size).toBe(0);
    expect(getSubagentSessionsForParent([session('parent', now), ...sessions], 'parent')).toEqual([
      sessions[1],
    ]);
  });
});

describe('SessionListView actions', () => {
  it('hides rename and recycle-bin actions for sub-agent sessions', () => {
    mockEmptyDiffSummary();
    seedSessions([session('parent', 2), session('child', 1, { parentID: 'parent' })]);

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    const menu = document.querySelector<HTMLElement>('[aria-label="Session actions"]');
    expect(menu?.textContent).not.toContain('Rename');
    expect(menu?.textContent).not.toContain('Move to Recycle Bin');
    expect(menu?.textContent).toContain('Copy session ID');
    expect(menu?.textContent).toContain('Open');
    expect(menu?.textContent).not.toContain('Open in Editor');
    expect(menu?.textContent).toContain('Open in Terminal');
    expect(menu?.textContent).not.toContain('Share session');
  });

  it('opens a session in a terminal from its row menu', () => {
    const send = installBridgeSender(vi.fn());
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Open in Terminal');

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-opencode',
      payload: { sessionId: 'session-1', directory: '/repo' },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens a session from its row menu in an editor tab like a row click', () => {
    const send = installBridgeSender(vi.fn());
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();
    vi.mocked(selectSession).mockClear();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Open');

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: undefined,
      },
    });
    expect(selectSession).not.toHaveBeenCalled();
  });

  it.each([
    ['Macintosh; Intel Mac OS X 10_15_7', 'Reveal in Finder'],
    ['Windows NT 10.0; Win64; x64', 'Reveal in File Explorer'],
    ['X11; Linux x86_64', 'Open Containing Folder'],
  ])('reveals the session folder on %s with "%s"', (userAgent, label) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    const send = installBridgeSender(vi.fn());
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem(label);

    expect(send).toHaveBeenCalledWith({
      type: 'session/reveal-folder',
      payload: { sessionId: 'session-1', directory: '/repo' },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it.each([
    ['Open in IntelliJ IDEA', 'idea'],
    ['Open in Sublime Merge', 'smerge'],
  ])('opens the session folder using %s', (label, app) => {
    const send = installBridgeSender(vi.fn());
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem(label);

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-app',
      payload: { sessionId: 'session-1', directory: '/repo', app },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens a session in a new window from its row menu', () => {
    const send = installBridgeSender();
    mockEmptyDiffSummary();
    seedSessions([session('session-1', Date.now())]);
    applyState(
      storePath('sessionSelectedModels', {
        'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
      })
    );
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Open in Window');

    expect(send).toHaveBeenCalledWith({
      type: 'session/open-in-editor',
      payload: {
        sessionId: 'session-1',
        directory: '/repo',
        rootSessionId: 'session-1',
        title: 'session-1',
        model: { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        inWindow: true,
      },
    });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('copies the session ID from its row menu', async () => {
    mockEmptyDiffSummary();
    const clipboardDescriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });
    applyState(storePath('sessions', [session('session-1', Date.now() - 60_000)]));

    try {
      cleanup = render(
        () => (
          <>
            <SessionListView />
            <SessionActionFeedback />
          </>
        ),
        container
      );
      flushSolid();
      const row = container.querySelector<HTMLElement>('.session-item')!;
      openSessionActions(row);
      const actions = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
      expect(actions.some((button) => button.textContent?.trim() === 'Unshare session')).toBe(
        false
      );
      actions.find((button) => button.textContent?.trim() === 'Copy session ID')!.click();
      flushSolid();
      await vi.waitFor(() => expect(writeText).toHaveBeenLastCalledWith('session-1'));
      flushSolid();
      await vi.waitFor(() => {
        const feedback = document.querySelector<HTMLElement>('.session-action-feedback');
        expect(feedback?.textContent?.trim()).toBe('Session ID copied');
        expect(feedback?.getAttribute('aria-live')).toBe('polite');
      });
      flushSolid();
    } finally {
      if (clipboardDescriptor) {
        Object.defineProperty(navigator, 'clipboard', clipboardDescriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
        flushSolid();
      }
      flushSolid();
    }
  });

  it('closes the context menu without selecting another session with one click', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    applyState(
      storePath('sessions', [session('session-1', updated), session('session-2', updated - 1)])
    );
    renderSessionList();

    const rows = container.querySelectorAll<HTMLElement>('.session-item');
    const owningRow = rows[0]!;
    const otherRow = rows[1]!;
    vi.mocked(selectSession).mockClear();
    openSessionActions(owningRow);

    expect(owningRow.classList.contains('is-context-selected')).toBe(true);
    expect(otherRow.classList.contains('is-context-obscured')).toBe(true);
    expect(owningRow.hasAttribute('inert')).toBe(true);
    expect(otherRow.hasAttribute('inert')).toBe(true);

    otherRow.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    flushSolid();
    expect(otherRow.classList.contains('keyboard-focus')).toBe(false);

    otherRow.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true }));
    flushSolid();
    click(otherRow.querySelector<HTMLButtonElement>('.session-item-main')!);

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(otherRow.classList.contains('is-context-obscured')).toBe(false);
    expect(otherRow.hasAttribute('inert')).toBe(false);
    expect(selectSession).not.toHaveBeenCalled();
  });

  it('freezes session row order until the context menu closes', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    seedSessions([session('session-1', updated), session('session-2', updated - 1)]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    seedSessions([session('session-1', updated), session('session-2', updated + 1)]);

    const rowTitles = () =>
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      );
    expect(rowTitles()).toEqual(['session-1', 'session-2']);

    document.body.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true })
    );
    flushSolid();

    expect(rowTitles()).toEqual(['session-2', 'session-1']);
  });

  it('keeps the context menu and owning row selected across session list updates', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
    expect(document.querySelector('[role="menu"]')).not.toBeNull();

    seedSessions([
      session('session-1', now + 1, { title: 'Updated session' }),
      session('archived-session', now - 3 * 24 * 60 * 60 * 1_000),
    ]);

    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
  });

  it('keeps an in-progress rename across session list updates', async () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(
        container.querySelector<HTMLInputElement>('.session-list-search-input')
      )
    );
    flushSolid();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Rename');
    await Promise.resolve();
    flushSolid();
    const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
    input.value = 'Draft rename';
    input.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();
    input.focus();
    flushSolid();
    input.setSelectionRange(5, 5);
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();

    const unrelatedMutation = document.createElement('div');
    document.body.append(unrelatedMutation);
    await Promise.resolve();
    flushSolid();
    expect(input.selectionStart).toBe(5);
    expect(input.selectionEnd).toBe(5);
    unrelatedMutation.remove();
    flushSolid();

    seedSessions([
      session('session-1', now + 1, { title: 'Updated session' }),
      session('archived-session', now - 3 * 24 * 60 * 60 * 1_000),
    ]);

    await vi.waitFor(() => {
      const updatedInput = document.querySelector<HTMLInputElement>('[id^="session-rename-"]');
      expect(updatedInput?.value).toBe('Draft rename');
      expect(document.activeElement).toBe(updatedInput);
      expect(updatedInput?.selectionStart).toBe(5);
      expect(updatedInput?.selectionEnd).toBe(5);
    });
    flushSolid();
    expect(
      container.querySelector('.session-item')?.classList.contains('is-context-selected')
    ).toBe(true);
  });

  it('does not override repeated caret placement while renaming', async () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    seedSessions([session('session-1', now, { title: 'First session' })]);
    renderSessionList();

    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
    clickMenuItem('Rename');
    await Promise.resolve();
    flushSolid();

    const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
    const setSelectionRange = vi.spyOn(input, 'setSelectionRange');

    input.setSelectionRange(3, 3);
    flushSolid();
    setSelectionRange.mockClear();
    input.dispatchEvent(new Event('select', { bubbles: true }));
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();

    input.setSelectionRange(8, 8);
    flushSolid();
    setSelectionRange.mockClear();
    input.dispatchEvent(new Event('select', { bubbles: true }));
    flushSolid();
    input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    flushSolid();
    await Promise.resolve();
    flushSolid();

    expect(setSelectionRange).not.toHaveBeenCalled();
    expect(input.selectionStart).toBe(8);
    expect(input.selectionEnd).toBe(8);
  });

  it('closes the context menu when rename is cancelled', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    seedSessions([session('session-1', updated), session('session-2', updated - 1)]);
    renderSessionList();

    const rows = container.querySelectorAll<HTMLElement>('.session-item');
    openSessionActions(rows[0]!);
    clickMenuItem('Rename');
    Array.from(document.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent === 'Cancel')!
      .click();
    flushSolid();

    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.querySelector('.session-item-actions-backdrop')).toBeNull();
    expect(rows[0]!.classList.contains('is-context-selected')).toBe(false);
    expect(rows[1]!.classList.contains('is-context-obscured')).toBe(false);
  });

  it('disables Rename for a read-only moved link without opening the form', () => {
    seedSessions([
      session('moved', Date.now(), {
        directory: '/outside',
        transfer: { originDirectory: '/repo', available: false },
      }),
    ]);
    renderSessionList();
    openSessionActions(container.querySelector<HTMLElement>('.session-item')!);

    const rename = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
    ).find((button) => button.textContent?.trim() === 'Rename')!;
    expect(rename.disabled).toBe(true);
    expect(rename.title).toBe('Open the destination folder to rename this moved conversation');
    click(rename);

    expect(document.querySelector('.session-item-rename-form')).toBeNull();
    expect(renameSessionMock).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    'renames a writable session from its row menu, moved=%s',
    async (moved) => {
      mockEmptyDiffSummary();
      seedSessions([
        session('session-1', Date.now(), {
          transfer: moved ? { originDirectory: '/other', available: true } : undefined,
        }),
      ]);
      renderSessionList();

      openSessionActions(container.querySelector<HTMLElement>('.session-item')!);
      const rename = Array.from(
        document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
      ).find((button) => button.textContent?.trim() === 'Rename')!;
      expect(rename.disabled).toBe(false);
      expect(rename.hasAttribute('title')).toBe(false);
      click(rename);

      const input = document.querySelector<HTMLInputElement>('[id^="session-rename-"]')!;
      input.value = '  Better title  ';
      input.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      input.closest('form')!.dispatchEvent(new SubmitEvent('submit', { bubbles: true }));
      flushSolid();

      await vi.waitFor(() => {
        expect(renameSessionMock).toHaveBeenCalledWith('session-1', 'Better title');
      });
      flushSolid();
      await vi.waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
      flushSolid();
    }
  );

  it('lists sub-agent sessions from the row menu only for a parent that has them', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    applyState(storePath('sessionList', readSessionListOptions()));
    applyState(
      storePath('sessions', [
        session('parent', updated),
        session('child', updated - 1, { parentID: 'parent' }),
        session('solo', updated - 2),
      ])
    );
    const onOpenSubagents = vi.fn();
    cleanup = render(() => <SessionListView onOpenSubagents={onOpenSubagents} />, container);
    flushSolid();
    const row = (id: string) =>
      container.querySelector<HTMLElement>(`.session-item[data-session-id="${id}"]`)!;
    const menuItems = () =>
      Array.from(document.querySelectorAll('[role="menuitem"]')).map((item) =>
        item.textContent?.trim()
      );

    // The list has no sub-agent column, even for a parent with sub-agents.
    expect(row('parent').querySelector('.session-item-subagents')).toBeNull();
    expect(row('parent').querySelector('[aria-label*="sub-agent"]')).toBeNull();

    openSessionActions(row('solo'));
    expect(menuItems()).not.toContain('Show sub-agent sessions');
    document
      .querySelector('[role="menu"]')
      ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    flushSolid();
    expect(document.querySelector('[role="menu"]')).toBeNull();

    openSessionActions(row('parent'));
    clickMenuItem('Show sub-agent sessions');

    expect(onOpenSubagents).toHaveBeenCalledExactlyOnceWith('parent');
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('opens the row menu at the right-click position without an actions button', () => {
    mockEmptyDiffSummary();
    const updated = Date.now();
    applyState(
      storePath('sessions', [
        session('parent', updated),
        session('child', updated - 1, { parentID: 'parent' }),
      ])
    );
    cleanup = render(() => <SessionListView onOpenSubagents={vi.fn()} />, container);
    flushSolid();

    const row = container.querySelector<HTMLElement>('.session-item')!;
    expect(row.querySelector('.session-item-actions-trigger')).toBeNull();

    openSessionActions(row, 72, 84);

    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu.style.left).toBe('72px');
    expect(menu.style.top).toBe('84px');
  });
});

describe('SessionListView load errors', () => {
  it('loads an archive session instead of showing an unknown zero count', async () => {
    const now = Date.now();
    const recent = Array.from({ length: 50 }, (_, index) =>
      session(`recent-${index}`, now - index)
    );
    const archived = session('archived', now - 3 * 86_400_000);
    loadMoreSessionsMock.mockImplementationOnce(async () => {
      setState(storePath('sessions', [...recent, archived]));
      setState(storePath('sessionsHasMore', false));
    });
    applyState(storePath('sessions', recent));
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    expect(container.textContent).not.toContain('0+');
    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
    await vi.waitFor(() => {
      const archive = Array.from(
        container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
      ).find((button) => button.textContent?.includes('Archive'));
      expect(archive?.textContent).toContain('1');
    });
    flushSolid();
  });

  it('preloads at most four pages for Archive, then offers more recent sessions on request', async () => {
    const now = Date.now();
    // The server keeps reporting more sessions, but every loaded page stays recent.
    loadMoreSessionsMock.mockImplementation(async () => {
      setState(storePath('sessionsLoadingMore', true));
      await Promise.resolve();
      setState(storePath('sessionsLoadingMore', false));
    });
    applyState(
      storePath('sessions', [session('recent', now), session('archived-by-hand', now - 1_000)])
    );
    // A session moved to Archive by hand does not show that the archive age was reached.
    applyState(storePath('archivedSessionIds', ['archived-by-hand']));
    applyState(storePath('sessionsHasMore', true));
    applyState(storePath('sessionList', readSessionListOptions({ archiveAfterDays: 365 })));
    renderSessionList();

    for (let index = 0; index < 20; index += 1) {
      await Promise.resolve();
      flushSolid();
    }
    expect(loadMoreSessionsMock).toHaveBeenCalledTimes(4);

    const more = container.querySelector<HTMLButtonElement>(
      '.session-list-section.expanded [aria-label="Show more sessions"]'
    );
    expect(more).toBeInstanceOf(HTMLButtonElement);
    more!.click();
    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledTimes(5));
    flushSolid();
  });

  it('offers continuation when the loaded page has no visible sessions', () => {
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    expect(container.textContent).not.toContain('No sessions yet');
    expect(container.querySelector('.session-list-continuation')).not.toBeNull();
    expect(container.textContent).not.toContain('Load more');
  });

  it('observes a continuation sentinel that appears after mount and disconnects on disposal', async () => {
    const observed = new Map<Element, IntersectionObserverCallback>();
    const disconnect = vi.fn();
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        observed.set(target, this.callback);
      }
      unobserve(target: Element) {
        observed.delete(target);
      }
      disconnect() {
        disconnect();
        observed.clear();
      }
    }
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);

    renderSessionList();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    await Promise.resolve();
    flushSolid();

    applyState(storePath('sessionsHasMore', true));
    await Promise.resolve();
    flushSolid();

    const continuation = container.querySelector('.session-list-continuation')!;
    expect(observed.has(continuation)).toBe(true);
    loadMoreSessionsMock.mockClear();
    // SAFETY: The callback fixture supplies the browser entry and observer shapes used by this test.
    observed.get(continuation)?.(
      [{ target: continuation, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    );
    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();

    applyState(storePath('sessionsHasMore', false));
    await Promise.resolve();
    flushSolid();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(observed.size).toBe(0);

    applyState(storePath('sessionsHasMore', true));
    await Promise.resolve();
    flushSolid();
    expect(observed.has(container.querySelector('.session-list-continuation')!)).toBe(true);

    unmount();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });

  it('does not paginate beyond recent sessions for a status filter', () => {
    applyState(storePath('sessions', [session('running', Date.now())]));
    applyState(storePath('sessionStatus', { running: { type: 'busy' } }));
    applyState(storePath('sessionsHasMore', true));

    cleanup = render(() => <SessionListView sessionFilter="running" />, container);
    flushSolid();

    expect(container.querySelector('.session-item-title-text')?.textContent).toBe('running');
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
  });

  it('shows a lower-bound archive count and loads another session window', async () => {
    const callbacks = new Map<Element, IntersectionObserverCallback>();
    class TestIntersectionObserver {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        callbacks.set(target, this.callback);
      }
      unobserve(target: Element) {
        callbacks.delete(target);
      }
      disconnect() {}
    }
    // SAFETY: The fixture provides the unknown fields read by this statement.
    globalThis.IntersectionObserver =
      fixture<typeof IntersectionObserver>(TestIntersectionObserver);
    const now = Date.now();
    const archivedSessions = Array.from({ length: 50 }, (_, index) =>
      session(`archived-${index}`, now - (index + 3) * 86_400_000)
    );
    applyState(
      storePath('sessions', [
        ...Array.from({ length: 50 }, (_, index) => session(`recent-${index}`, now - index)),
        ...archivedSessions,
      ])
    );
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    const archive = Array.from(
      container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
    ).find((button) => button.textContent?.includes('Archive'));
    expect(archive?.textContent).toContain('50+');
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();

    click(archive!);
    const continuation = container.querySelector('.session-list-continuation')!;
    // SAFETY: The rendered DOM fixture provides the browser shape used by this statement.
    callbacks.get(continuation)?.(
      [{ target: continuation, isIntersecting: true } as IntersectionObserverEntry],
      {} as IntersectionObserver
    );

    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
  });

  it('loads another session window by default while Archive has fewer than 50 sessions', async () => {
    const now = Date.now();
    applyState(
      storePath('sessions', [session('recent', now), session('archived', now - 3 * 86_400_000)])
    );
    applyState(storePath('sessionsHasMore', true));

    renderSessionList();

    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();
  });

  it('searches all sessions without adding search-only sessions to the archive', async () => {
    const now = Date.now();
    const loadedSessions = [
      ...Array.from({ length: 50 }, (_, index) => session(`recent-${index}`, now - index)),
      session('archived', now - 3 * 86_400_000),
    ];
    const searchOnlySession = session('deep-archive', now - 30 * 86_400_000, {
      title: 'Flick through old notes',
    });
    vi.spyOn(client.session, 'list').mockResolvedValueOnce({
      items: [searchOnlySession],
      hasMore: false,
    });
    applyState(storePath('sessions', loadedSessions));
    applyState(storePath('sessionsHasMore', true));
    renderSessionList();

    await vi.waitFor(() => expect(loadMoreSessionsMock).toHaveBeenCalledOnce());
    flushSolid();

    const getArchive = () =>
      Array.from(
        container.querySelectorAll<HTMLButtonElement>('.session-list-section-toggle')
      ).find((button) => button.textContent?.includes('Archive'))!;
    expect(getArchive().textContent).toContain('1+');
    click(getArchive());

    const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
    search.value = '  flick  ';
    search.dispatchEvent(new InputEvent('input', { bubbles: true }));
    flushSolid();

    await vi.waitFor(() => {
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Flick through old notes'
      );
    });
    flushSolid();
    expect(client.session.list).toHaveBeenCalledOnce();
    expect(client.session.list).toHaveBeenCalledWith({
      limit: 30,
      search: 'flick',
      roots: true,
      signal: expect.any(AbortSignal),
    });
    expect(loadMoreSessionsMock).toHaveBeenCalledOnce();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(appState.sessions).toEqual(loadedSessions);
    container
      .querySelector('.session-item')
      ?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    expect(document.querySelector('[role="menu"]')?.textContent).toContain('Mark active');

    const clearIcon = container.querySelector<HTMLElement>('.session-list-search-clear-icon');
    expect(clearIcon?.classList).toContain('ui-icon');
    expect(clearIcon?.style.getPropertyValue('--ui-icon-width')).toBe('10px');
    click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);

    expect(container.textContent).not.toContain('Flick through old notes');
    expect(getArchive().textContent).toContain('1+');
    expect(appState.sessions).toEqual(loadedSessions);
  });

  it('debounces search, aborts immediately, and ignores stale responses', async () => {
    vi.useFakeTimers();
    const first = deferred<{ items: Session[]; hasMore: false }>();
    const second = deferred<{ items: Session[]; hasMore: false }>();
    const list = vi
      .spyOn(client.session, 'list')
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    try {
      renderSessionList();
      const search = container.querySelector<HTMLInputElement>('.session-list-search-input')!;
      search.value = 'first';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();

      await vi.advanceTimersByTimeAsync(199);
      flushSolid();
      expect(list).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(list).toHaveBeenCalledOnce();
      const firstSignal = list.mock.calls[0]![0]!.signal!;

      search.value = 'second';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      expect(firstSignal.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(199);
      flushSolid();
      expect(list).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      flushSolid();
      expect(list).toHaveBeenCalledTimes(2);

      second.resolve({
        items: [session('current-result', 2, { title: 'Current result' })],
        hasMore: false,
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Current result'
      );

      first.resolve({
        items: [session('stale-result', 1, { title: 'Stale result' })],
        hasMore: false,
      });
      flushSolid();
      await vi.advanceTimersByTimeAsync(0);
      flushSolid();
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe(
        'Current result'
      );

      search.value = 'cancelled';
      search.dispatchEvent(new InputEvent('input', { bubbles: true }));
      flushSolid();
      click(container.querySelector<HTMLButtonElement>('.session-list-search-clear')!);
      await vi.advanceTimersByTimeAsync(200);
      flushSolid();
      expect(list).toHaveBeenCalledTimes(2);
    } finally {
      unmount();
      restoreRealTimers();
      flushSolid();
    }
  });

  it('starts sub-agent resolution with a page that covers the loaded catalog', async () => {
    const now = Date.now();
    const catalog = Array.from({ length: 1500 }, (_, index) =>
      index === 1499
        ? session('late-child', now - index, { parentID: 'parent' })
        : session(index === 0 ? 'parent' : `s-${index}`, now - index)
    );
    let transferred = 0;
    const list = vi.spyOn(client.session, 'list').mockImplementation(async (options) => {
      const limit = options?.limit ?? catalog.length;
      const items = catalog.slice(0, limit);
      transferred += items.length;
      return { items, hasMore: limit < catalog.length };
    });
    applyState(storePath('sessions', catalog.slice(0, 900)));
    applyState(storePath('sessionsHasMore', true));

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();
    await vi.waitFor(() =>
      expect(container.querySelector('.session-item-title-text')?.textContent).toBe('late-child')
    );

    // Baseline before W9: pages of 100, 200, 400, 800 and 1,600 (5 requests, 3,000 records).
    expect(list).toHaveBeenCalledTimes(1);
    expect(transferred).toBe(1500);
  });

  it('resolves paginated sub-agents without adding archive sessions to loaded state', async () => {
    const now = Date.now();
    const loadedSessions = [
      session('parent', now, { directory: '/repo-a' }),
      session('loaded-child', now - 1, { parentID: 'parent', directory: '/repo-a' }),
    ];
    const unrelatedArchiveSession = session('unrelated-archive', now - 30 * 86_400_000);
    const paginatedChild = session('paginated-child', now - 2, {
      parentID: 'parent',
      directory: '/repo-b',
    });
    vi.spyOn(client.session, 'list')
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession],
        hasMore: true,
      })
      .mockResolvedValueOnce({
        items: [...loadedSessions, unrelatedArchiveSession, paginatedChild],
        hasMore: false,
      });
    applyState(storePath('sessions', loadedSessions));
    applyState(storePath('sessionsHasMore', true));
    applyState(
      storePath('editorContext', {
        workspacePath: '/repo-a',
        workspaceFolders: [
          { name: 'Repo A', path: '/repo-a' },
          { name: 'Repo B', path: '/repo-b' },
        ],
        activeFile: null,
        selection: null,
        diagnostics: [],
      })
    );

    cleanup = render(() => <SessionListView subagentParentId="parent" />, container);
    flushSolid();

    await vi.waitFor(() => {
      expect(
        Array.from(container.querySelectorAll('.session-item-title-text')).map(
          (element) => element.textContent
        )
      ).toEqual(['loaded-child', 'paginated-child']);
    });
    flushSolid();
    const selector = container.querySelector('.session-list-workspace-selector');
    selector?.querySelector<HTMLButtonElement>('.workspace-picker-button')?.click();
    flushSolid();
    selector?.querySelector<HTMLButtonElement>('[data-workspace-path="/repo-b"]')?.click();
    flushSolid();
    expect(
      Array.from(container.querySelectorAll('.session-item-title-text')).map(
        (element) => element.textContent
      )
    ).toEqual(['paginated-child']);
    const send = installBridgeSender();
    applyState(storePath('sessionList', readSessionListOptions()));
    flushSolid();
    click(container.querySelector<HTMLButtonElement>('.session-item-main')!);
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'session/open-in-editor',
        payload: expect.objectContaining({ sessionId: 'paginated-child', rootSessionId: 'parent' }),
      })
    );
    expect(client.session.list).toHaveBeenNthCalledWith(1, {
      limit: 100,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(2, {
      limit: 200,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(3, {
      limit: 400,
      signal: expect.any(AbortSignal),
    });
    expect(client.session.list).toHaveBeenNthCalledWith(4, {
      limit: 800,
      signal: expect.any(AbortSignal),
    });
    expect(loadMoreSessionsMock).not.toHaveBeenCalled();
    expect(container.querySelector('.session-list-continuation')).toBeNull();
    expect(container.textContent).not.toContain('unrelated-archive');
    expect(appState.sessions).toEqual(loadedSessions);
  });

  it('shows a retryable error instead of the empty state when sessions fail to load', async () => {
    applyState(storePath('sessionsLoadError', 'Failed to load sessions'));
    renderSessionList();

    const errorRow = container.querySelector('.session-load-error');
    expect(errorRow?.textContent).toContain('Failed to load sessions');
    expect(container.textContent).not.toContain('No sessions yet');

    const retry = errorRow?.querySelector<HTMLButtonElement>('.session-load-error-retry');
    expect(retry).not.toBeNull();
    retry!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushSolid();
    await vi.waitFor(() => expect(reloadSessionsMock).toHaveBeenCalledTimes(1));
    flushSolid();
  });

  it('keeps the empty state when sessions load fine', () => {
    renderSessionList();

    expect(container.querySelector('.session-load-error')).toBeNull();
    expect(container.textContent).toContain('No sessions yet');
  });
});

describe('session indicator equality', () => {
  it('does not notify indicator readers when a recompute produces equal sets', () => {
    const now = Date.now();
    applyState(storePath('sessions', [session('a', now), session('b', now - 1)]));
    applyState(storePath('failedSessionIds', ['b']));
    const [tick, setTick] = createSignal(0);
    let runs = 0;
    const dispose = createRoot((disposeRoot) => {
      const raw = createMemo(
        () => {
          tick();
          return deriveSessionIndicators(appState.sessions);
        },
        { equals: sameSessionIndicators }
      );
      const stable = createStableSessionIndicators(raw);
      createEffect(stable, () => {
        runs += 1;
      });
      return disposeRoot;
    });
    try {
      flushSolid();
      setTick(1);
      flushSolid();
      setTick(2);
      flushSolid();
      // Baseline without equality: one run per recompute (3).
      expect(runs).toBe(1);
      applyState(storePath('failedSessionIds', []));
      setTick(3);
      flushSolid();
      expect(runs).toBe(2);
    } finally {
      dispose();
    }
  });
});

describe('provided session indicators', () => {
  it('does not derive a second indicator set when the chat supplies one', () => {
    mockEmptyDiffSummary();
    const now = Date.now();
    const sessions = Array.from({ length: 50 }, (_, index) => session(`s-${index}`, now - index));
    applyState(storePath('sessions', sessions));
    const indicators = deriveSessionIndicators(appState.sessions);
    const unreadReads = vi.spyOn(stateModule, 'isSessionCompletedResponseUnread');
    try {
      cleanup = render(() => <SessionListView rawSessionIndicators={indicators} />, container);
      flushSolid();
      // Baseline before W2: the unused fallback read every session's unread state (50 reads).
      expect(unreadReads).not.toHaveBeenCalled();
      expect(container.querySelectorAll('.session-item')).toHaveLength(50);
    } finally {
      unreadReads.mockRestore();
    }
  });
});
