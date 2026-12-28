import type { SessionListFilter } from '../../lib/session-history';
import { ariaBoolean } from '../../lib/aria';
import {
  Show,
  For,
  createSignal,
  onCleanup,
  onSettled,
  createEffect,
  untrack,
  createMemo,
  createUniqueId,
  mapArray,
} from 'solid-js';
import { storePath } from '@solidjs/signals';
import { Portal } from '@solidjs/web';
import { observePopupViewport, placeMenuAtPoint } from '../../lib/popup-position';
import { createRecordSnapshots } from '../../lib/record-snapshots';
import { sameKeys, sameValues } from '../message-list/history-segments';
import {
  getModelDisplayName,
  getSelectedModelForSession,
  getSessionTreeIds,
  getSessionTreeRootId,
  getPinnedSessionsSyncRevision,
  getSessionTreeUpdated,
  hasActiveUsageLimit,
  isLoading,
  isSessionAwaitingInput,
  isSessionCompacting,
  isSessionCompletedResponseUnread,
  isSessionInterruptedResponseUnread,
  isSessionUnread,
  markSessionsSeen,
  setError,
  setState,
  sessionSearchFocusKey,
  state,
} from '../../lib/state';
import { WindowedSessionItems } from './WindowedSessionItems';
import { setHostDragImage } from '../../host/extensions';
import {
  deleteSession,
  restoreSession,
  deleteSessionPermanently,
  emptyRecycleBin,
  loadMoreSessions,
  reloadSessions,
} from '../../hooks/useOpenCode';
import { setSessionWorking } from '../../lib/working-sessions';
import { normalizeSessionTitle } from '../../../shared/session-title';
import {
  DEFAULT_SESSION_ARCHIVE_AFTER_DAYS,
  isPastSessionArchiveAge,
  type SessionGrouping,
} from '../../../shared/session-list-options';
import {
  getRelativePathWithinWorkspace,
  isSameWorkspacePath,
  normalizeWorkspaceIdentity,
} from '../../../shared/workspace-path';
import type {
  RecycleBinEntry,
  SessionDiffSummary,
  SessionHistoryScope,
  WorkspaceFolderContext,
} from '../../../shared/protocol';
import type { SelectedModel } from '../../lib/app-state-types';
import type { Session } from '../../types';
import { client, type SessionListPage } from '../../lib/client';
import { useMinuteClock, useSecondClock } from '../../lib/clock';
import {
  createPendingBackgroundSessionIds,
  findStuckBackgroundReason,
} from '../../lib/background-session-status';
import { postMessage } from '../../lib/bridge';
import { compileTicketPattern, groupSessionRows } from '../../lib/session-list-groups';
import { setManualWorkspaceSelection } from '../../lib/app-state';
import { requestWorkspaceSelection } from '../../lib/workspace-selection';
import { ralphStore } from '../../lib/stores/ralph-store';
import { shouldHideEmptySessionFromList } from '../../lib/empty-session';
import { formatEditCount, formatVariantLabel } from '../../lib/format';
import {
  formatDuration,
  formatRelativeAge,
  formatTurnCost,
  getModelContextWindow,
} from '../../lib/message-metrics';
import { getProviderIcon } from '../../lib/provider-icons';
import {
  sortSessionsByActivity,
  sortSessionsForDisplay as sortWithPins,
} from '../../lib/session-order';
import {
  archiveIcon,
  clipboardCheckIcon,
  calendarIcon,
  forwardMessageIcon,
  pasteClipboardIcon,
  squareIcon,
  navArrowRightIcon,
  cableTagIcon,
  compressIcon,
  folderIcon,
  folderPlusIcon,
  folderSettingsIcon,
  gitIcon,
  hourglassIcon,
  listIcon,
  navArrowDownIcon,
  pinIcon,
  trashIcon,
  terminalIcon,
  warningCircleIcon,
  xmarkIcon,
} from '../../lib/ui-icons';
import {
  SessionActionsMenu,
  createSessionActionsState,
  type SessionActionsState,
} from './SessionActionsMenu';
import { isNumber, isString, type UnknownRecord, isObject } from '../../lib/runtime-values';
import { UiIcon } from '../UiIcon';
import {
  FormattedModelName,
  getWorkspaceCompactLabel,
  WorkspacePicker,
} from '../chat-input/ToolbarPickers';
import { formatContextUsageTitle, getContextUsageTone } from '../chat-input/ContextUsageRing';
import { Tooltip } from '../Tooltip';
import { sessionDiffSummaries } from './session-diff-summaries';
import { sessionStore } from '../../lib/stores/session-store';
import { sessionGoalStore } from '../../lib/stores/session-goal-store';
import { isSessionTransferHidden } from '../../lib/session-transfer';
import {
  reportNestedSubagents,
  subagentListView,
  type SubagentListView,
} from '../../lib/subagent-list-view';

const {
  cache: sessionDiffSummaryCache,
  enqueue: enqueueDiffSummaryRequest,
  observe: observeSessionSummary,
  updateRelevantSessions: updateRelevantDiffSummarySessions,
} = sessionDiffSummaries;

export const getSessionDiffSummaryStateForTests = sessionDiffSummaries.getStateForTests;
export const resetSessionDiffSummaryStateForTests = sessionDiffSummaries.resetForTests;

type SessionGroups = {
  pinned: (typeof state.sessions)[number][];
  failed: (typeof state.sessions)[number][];
  newlyCompleted: (typeof state.sessions)[number][];
  running: (typeof state.sessions)[number][];
  attention: (typeof state.sessions)[number][];
  surfacedOther: (typeof state.sessions)[number][];
  overflowOther: (typeof state.sessions)[number][];
  subagents: (typeof state.sessions)[number][];
};

const SESSION_HISTORY_SCOPE_OPTIONS = [
  {
    scope: 'directory',
    label: 'Folder',
    description: 'Sessions in this folder only',
    icon: folderIcon,
  },
  {
    scope: 'descendants',
    label: 'Nested',
    description: 'Sessions in this folder and folders below it',
    icon: folderPlusIcon,
  },
  {
    scope: 'project',
    label: 'Project',
    description: 'All sessions in this Git project',
    icon: gitIcon,
  },
] as const;

const SESSION_GROUPING_OPTIONS = [
  { grouping: 'none', label: 'Plain', icon: listIcon },
  { grouping: 'day', label: 'By day', icon: calendarIcon },
  { grouping: 'ticket', label: 'By ticket', icon: cableTagIcon },
] as const satisfies readonly { grouping: SessionGrouping; label: string; icon: string }[];

const PINNED_SESSION_DRAG_TYPE = 'application/x-opencode-pinned-session';

function getDirectoryName(directory: string) {
  const normalized = directory.replace(/\\/g, '/').replace(/\/+$/, '');
  return normalized.slice(normalized.lastIndexOf('/') + 1) || normalized || directory;
}

/**
 * The direct child folders of a single open folder that hold listed sessions, such as the
 * repositories under a folder of repositories. Sessions deeper down belong to their child folder.
 */
export function getNestedSessionFolders(
  root: string,
  sessions: Iterable<Pick<Session, 'directory' | 'parentID'>>
): WorkspaceFolderContext[] {
  const separator = /^(?:[A-Za-z]:\\|\\\\)/.test(root) ? '\\' : '/';
  const base = root.replace(/[\\/]+$/, '');
  // Keyed by path identity, so Windows case variants of one folder make one entry.
  const folders = new Map<string, WorkspaceFolderContext>();
  for (const session of sessions) {
    // Sub-agent sessions have no rows of their own to filter.
    if (session.parentID) continue;
    const relative = getRelativePathWithinWorkspace(session.directory, root);
    if (!relative || relative === '.') continue;
    const name = relative.split('/')[0]!;
    const path = `${base}${separator}${name}`;
    const key = normalizeWorkspaceIdentity(path) ?? path;
    if (!folders.has(key)) folders.set(key, { name, path });
  }
  return [...folders.values()].toSorted((left, right) => left.name.localeCompare(right.name));
}

// The list owns the scope, so views without this picker, such as Active, still apply it.
function SessionHistoryScopePicker(props: {
  scope: SessionHistoryScope;
  isGit: boolean;
  hidden: boolean;
  onSelect: (scope: SessionHistoryScope) => void;
}) {
  const [open, setOpen] = createSignal(false);
  let root: HTMLDivElement | undefined;

  const options = createMemo(() =>
    props.isGit
      ? SESSION_HISTORY_SCOPE_OPTIONS
      : SESSION_HISTORY_SCOPE_OPTIONS.filter((option) => option.scope !== 'project')
  );
  const selected = createMemo(() =>
    SESSION_HISTORY_SCOPE_OPTIONS.find((option) => option.scope === props.scope)!
  );

  createEffect(
    () => props.hidden,
    (hidden) => {
      if (hidden) setOpen(false);
    }
  );

  const dismiss = (event: PointerEvent) => {
    if (!(event.target instanceof Node) || !root?.contains(event.target)) setOpen(false);
  };
  document.addEventListener('pointerdown', dismiss);
  onCleanup(() => {
    document.removeEventListener('pointerdown', dismiss);
  });

  const selectScope = (next: SessionHistoryScope) => {
    setOpen(false);
    if (next !== props.scope) props.onSelect(next);
  };

  return (
    <Show when={!props.hidden}>
      <div
        ref={(element) => {
          root = element;
        }}
        class="session-history-scope-picker"
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !open()) return;
          // Closing the menu consumes Escape, so the list keeps its search and filter.
          event.preventDefault();
          setOpen(false);
        }}
      >
        <Tooltip content={selected().description} placement="left" disabled={open()}>
          <button
            type="button"
            class="session-history-scope-trigger"
            aria-label={`Session history: ${selected().label}`}
            aria-haspopup="menu"
            aria-expanded={ariaBoolean(open())}
            onClick={() => setOpen((value) => !value)}
          >
            <UiIcon source={selected().icon} width={14} height={14} />
            <span>{selected().label}</span>
            <UiIcon source={navArrowDownIcon} width={10} height={10} />
          </button>
        </Tooltip>
        <Show when={open()}>
          <div class="session-history-scope-menu" role="menu">
            <div role="group" aria-label="History scope">
              <For each={options()}>
                {(option) => (
                  <Tooltip content={option.description} placement="left" delay={500}>
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={ariaBoolean(props.scope === option.scope)}
                      class="session-history-scope-option"
                      onClick={() => selectScope(option.scope)}
                    >
                      <UiIcon source={option.icon} width={14} height={14} />
                      <span>{option.label}</span>
                    </button>
                  </Tooltip>
                )}
              </For>
            </div>
            <div class="session-history-scope-divider" role="separator" />
            <div role="group" aria-label="Session grouping">
              <For each={SESSION_GROUPING_OPTIONS}>
                {(option) => (
                  <button
                    type="button"
                    role="menuitemradio"
                    aria-checked={ariaBoolean(state.sessionList.grouping === option.grouping)}
                    class="session-history-scope-option"
                    onClick={() => {
                      setOpen(false);
                      if (state.sessionList.grouping !== option.grouping) {
                        postMessage({
                          type: 'config/session-grouping',
                          payload: { grouping: option.grouping },
                        });
                      }
                    }}
                  >
                    <UiIcon source={option.icon} width={14} height={14} />
                    <span>{option.label}</span>
                  </button>
                )}
              </For>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}

export type SessionIndicatorSets = {
  subagentCounts: Map<string, number>;
  permissionIds: Set<string>;
  questionIds: Set<string>;
  runningIds: Set<string>;
  compactingIds: Set<string>;
  pendingIds: Set<string>;
  failedIds: Set<string>;
  attentionIds: Set<string>;
  newlyCompletedIds: Set<string>;
};

/** Raw indicators for a list rendered without the chat, such as standalone tests and previews. */
function createOwnRawSessionIndicators() {
  const pendingBackgroundIds = createPendingBackgroundSessionIds(() => state.sessionStatus);
  const indicatorSessions = createRecordSnapshots(() => state.sessions);
  const indicatorReads = mapArray(
    () => state.sessions,
    (session) => createMemo(() => [session.id, readSessionIndicatorState(session.id)] as const),
    { keyed: true }
  );
  const indicatorReadState = createMemo(() => new Map(indicatorReads().map((read) => read())));
  return createMemo(
    () =>
      deriveSessionIndicators(indicatorSessions(), pendingBackgroundIds(), indicatorReadState()),
    { equals: sameSessionIndicators }
  );
}

/**
 * Indicator derivations rebuild every set on each recompute. Equal contents must not notify,
 * or unrelated status and marker changes re-sort and regroup the whole session list.
 */
export function sameSessionIndicators(left: SessionIndicatorSets, right: SessionIndicatorSets) {
  return (
    left === right ||
    (sameValues(left.subagentCounts, right.subagentCounts) &&
      sameKeys(left.permissionIds, right.permissionIds) &&
      sameKeys(left.questionIds, right.questionIds) &&
      sameKeys(left.runningIds, right.runningIds) &&
      sameKeys(left.compactingIds, right.compactingIds) &&
      sameKeys(left.pendingIds, right.pendingIds) &&
      sameKeys(left.failedIds, right.failedIds) &&
      sameKeys(left.attentionIds, right.attentionIds) &&
      sameKeys(left.newlyCompletedIds, right.newlyCompletedIds))
  );
}

const SESSION_STATUS_INDICATOR_SETTLE_DELAY_MS = 1200;

export function createStableSessionIndicators(
  getIndicators: () => SessionIndicatorSets,
  settleDelayMs = SESSION_STATUS_INDICATOR_SETTLE_DELAY_MS
) {
  const [lingeringRunningIds, setLingeringRunningIds] = createSignal(new Set<string>());
  const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  createEffect(
    () => getIndicators().runningIds,
    (runningIds) => {
      const lingeringIds = untrack(lingeringRunningIds);
      const nextLingeringIds = new Set(lingeringIds);
      let changed = false;

      for (const sessionId of runningIds) {
        const timer = settleTimers.get(sessionId);
        if (timer !== undefined) {
          clearTimeout(timer);
          settleTimers.delete(sessionId);
        }
        if (!nextLingeringIds.has(sessionId)) {
          nextLingeringIds.add(sessionId);
          changed = true;
        }
      }

      for (const sessionId of nextLingeringIds) {
        if (runningIds.has(sessionId) || settleTimers.has(sessionId)) continue;
        const timer = setTimeout(() => {
          settleTimers.delete(sessionId);
          if (getIndicators().runningIds.has(sessionId)) return;
          setLingeringRunningIds((current) => {
            if (!current.has(sessionId)) return current;
            const next = new Set(current);
            next.delete(sessionId);
            return next;
          });
        }, settleDelayMs);
        settleTimers.set(sessionId, timer);
      }

      if (changed) setLingeringRunningIds(nextLingeringIds);
    }
  );

  onCleanup(() => {
    for (const timer of settleTimers.values()) clearTimeout(timer);
    settleTimers.clear();
  });

  return createMemo(
    () => {
      const indicators = getIndicators();
      const stableRunningIds = new Set([...indicators.runningIds, ...lingeringRunningIds()]);
      if (stableRunningIds.size === indicators.runningIds.size) return indicators;

      const failedIds = new Set(indicators.failedIds);
      const attentionIds = new Set(indicators.attentionIds);
      const newlyCompletedIds = new Set(indicators.newlyCompletedIds);
      for (const sessionId of stableRunningIds) {
        failedIds.delete(sessionId);
        attentionIds.delete(sessionId);
        newlyCompletedIds.delete(sessionId);
      }
      return {
        ...indicators,
        runningIds: stableRunningIds,
        failedIds,
        attentionIds,
        newlyCompletedIds,
      };
    },
    { equals: sameSessionIndicators }
  );
}

type SessionSummaryStats = {
  files: number;
  filesTruncated?: boolean;
  additions: number;
  deletions: number;
};

function getSessionDisplayModel(
  session: Session,
  diffSummary: SessionDiffSummary | null
): SelectedModel | null {
  const summaryModel = diffSummary?.model;
  if (summaryModel) {
    return {
      providerID: summaryModel.providerID,
      modelID: summaryModel.modelID,
      variant: summaryModel.variant,
    };
  }
  if (session.model) {
    return {
      providerID: session.model.providerID,
      modelID: session.model.id,
      variant: session.model.variant,
    };
  }
  const selectedModel = getSelectedModelForSession(session.id);
  return selectedModel
    ? {
        providerID: selectedModel.providerID,
        modelID: selectedModel.modelID,
        variant: selectedModel.variant,
      }
    : null;
}

function sessionEditorRoot(sessionId: string, parentId?: string | null) {
  const root = getSessionTreeRootId(sessionId);
  if (root && root !== sessionId) return root;
  return parentId ? getSessionTreeRootId(parentId) || parentId : sessionId;
}

function openSessionEditor(
  session: Session,
  diffSummary: SessionDiffSummary | null,
  editorRootId: string
) {
  postMessage({
    type: 'session/open-in-editor',
    payload: {
      sessionId: session.id,
      directory: session.directory,
      rootSessionId: editorRootId,
      title: session.title,
      model: getSessionDisplayModel(session, diffSummary) ?? undefined,
    },
  });
}

export type SessionStatusIndicatorKind =
  | 'failed'
  | 'attention'
  | 'running'
  | 'compacting'
  | 'pending'
  | 'completed';

const SESSION_ARCHIVE_PRELOAD_TARGET = 50;
/** Session pages the list loads by itself before it waits for a scroll or a click. */
const MAX_SESSION_LIST_PRELOADS = 4;
const SUBAGENT_SESSION_PAGE_SIZE = 100;
const MAX_SUBAGENT_SESSION_LIMIT = 1_000_000;
// Deeper sub-agent levels share the last indent so titles keep usable width.
const MAX_SESSION_TREE_INDENT = 6;
const SESSION_SEARCH_LIMIT = 30;
const SESSION_SEARCH_DEBOUNCE_MS = 200;
const PARTIAL_SESSION_LIST_ATTEMPTS = 2;

async function listCompleteSessionPage(
  options: NonNullable<Parameters<typeof client.session.list>[0]>
): Promise<SessionListPage> {
  for (let attempt = 0; attempt < PARTIAL_SESSION_LIST_ATTEMPTS; attempt += 1) {
    const page = await client.session.list(options);
    if (Array.isArray(page)) throw new Error('Expected a paginated session list');
    if (!page.incomplete) return page;
    if (attempt === PARTIAL_SESSION_LIST_ATTEMPTS - 1) {
      const directories = page.unavailableDirectories?.join(', ');
      throw new Error(
        directories
          ? `Could not load sessions from: ${directories}`
          : 'Some workspace folders could not be loaded'
      );
    }
  }
  throw new Error('Some workspace folders could not be loaded');
}

function getSessionTreeFailedUpdated(sessionId: string): number | undefined {
  let updated: number | undefined;
  for (const treeSessionId of getSessionTreeIds(sessionId)) {
    const failedAt = state.failedSessionUpdatedAt[treeSessionId];
    if (failedAt !== undefined) updated = Math.max(updated ?? 0, failedAt);
  }
  return updated;
}

export function isSessionFailureUnread(sessionId: string): boolean {
  return isSessionUnread(
    sessionId,
    getSessionTreeFailedUpdated(sessionId) ?? getSessionTreeUpdated(sessionId)
  );
}

type SessionListGroupedSection = 'recent' | 'archive' | 'recycle-bin';

export function getSessionListFilterLabel(filter: SessionListFilter | null) {
  switch (filter) {
    case 'active':
      return 'Active';
    case 'running':
      return 'Running';
    case 'pending':
      return 'Pending';
    case 'attention':
      return 'Needs attention';
    case 'failed':
      return 'Failed';
    case 'completed':
      return 'Completed';
    default:
      return null;
  }
}

export function getPrimarySessionsForFilter(
  sessions: typeof state.sessions,
  filter: Exclude<SessionListFilter, 'active'>,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean,
  isPending: (sessionId: string) => boolean = () => false
) {
  return sessions.filter((session) => {
    if (!isPrimarySession(session)) return false;

    switch (filter) {
      case 'running':
        return !isPending(session.id) && (isRunning(session.id) || isNeedingAttention(session.id));
      case 'pending':
        return isPending(session.id);
      case 'attention':
        return isNeedingAttention(session.id);
      case 'failed':
        return isFailed(session.id);
      case 'completed':
        return isCompleted(session);
    }
  });
}

export function getSubagentSessionsForParent(
  sessions: typeof state.sessions,
  parentSessionId: string | null
) {
  if (!parentSessionId) return [];
  const descendantIds = new Set(getSessionTreeIds(parentSessionId, sessions));
  descendantIds.delete(parentSessionId);
  return sessions.filter((session) => descendantIds.has(session.id));
}

/**
 * One connector column of a nested row: `through` continues an ancestor's branch past this
 * row, `branch` joins a sibling that has later siblings, and `last` closes its branch.
 */
export type SessionTreeGuide = 'none' | 'through' | 'branch' | 'last';
type ArrangedSubagentSessions = {
  sessions: typeof state.sessions;
  /** Connector columns of nested rows; top-level rows have no entry. */
  guides: Map<string, SessionTreeGuide[]>;
};

/**
 * Orders sub-agent sessions newest first. Flat sorts every session by its own update; tree
 * keeps each session above its descendants and sorts siblings by their branch's newest update,
 * so active branches rise. Sessions whose parent is not listed start their own branch.
 */
export function arrangeSubagentSessions(
  sessions: typeof state.sessions,
  view: SubagentListView,
  now: number
): ArrangedSubagentSessions {
  const guides = new Map<string, SessionTreeGuide[]>();
  if (view === 'flat') {
    return {
      sessions: sortSessionsByActivity(sessions, now),
      guides,
    };
  }

  const listedIds = new Set(sessions.map((session) => session.id));
  const childrenByParent = new Map<string, Session[]>();
  const roots: Session[] = [];
  for (const session of sessions) {
    const parentID = session.parentID;
    if (!parentID || parentID === session.id || !listedIds.has(parentID)) {
      roots.push(session);
      continue;
    }
    const siblings = childrenByParent.get(parentID);
    if (siblings) siblings.push(session);
    else childrenByParent.set(parentID, [session]);
  }

  const branchUpdated = new Map<string, number>();
  const getBranchUpdated = (session: Session, visiting: Set<string>): number => {
    const cached = branchUpdated.get(session.id);
    if (cached !== undefined) return cached;
    visiting.add(session.id);
    let updated = session.time.updated;
    for (const child of childrenByParent.get(session.id) ?? []) {
      if (!visiting.has(child.id)) updated = Math.max(updated, getBranchUpdated(child, visiting));
    }
    branchUpdated.set(session.id, updated);
    return updated;
  };
  const sortSiblings = (siblings: Session[]) =>
    sortSessionsByActivity(siblings, now, (session) => ({
      created: session.time.created,
      updated: getBranchUpdated(session, new Set()),
    }));

  const ordered: Session[] = [];
  const visited = new Set<string>();
  const visit = (session: Session, sessionGuides: SessionTreeGuide[]) => {
    if (visited.has(session.id)) return;
    visited.add(session.id);
    ordered.push(session);
    if (sessionGuides.length > 0) guides.set(session.id, sessionGuides);
    // A child inherits its parent's columns; the parent's own connector becomes a line
    // through the child when the parent has later siblings, or blank space when it closed.
    const inherited = sessionGuides.map((guide): SessionTreeGuide =>
      guide === 'branch' || guide === 'through' ? 'through' : 'none'
    );
    const children = sortSiblings(childrenByParent.get(session.id) ?? []);
    children.forEach((child, index) =>
      visit(child, [...inherited, index === children.length - 1 ? 'last' : 'branch'])
    );
  };
  for (const root of sortSiblings(roots)) visit(root, []);
  // Cyclic parent links never reach a root; keep them visible at the end.
  for (const session of sessions) if (!visited.has(session.id)) ordered.push(session);
  return { sessions: ordered, guides };
}

export function shouldShowSessionHeaderBadge(
  activeFilter: SessionListFilter | null,
  badgeFilter: SessionListFilter
) {
  return activeFilter !== badgeFilter;
}

export function getSessionStatusIndicatorKind(input: {
  isFailed: boolean;
  hasPendingInput: boolean;
  isRunning: boolean;
  isPending?: boolean;
  isCompacting?: boolean;
  isCompleted: boolean;
}): SessionStatusIndicatorKind | null {
  if (input.isFailed) return 'failed';
  if (input.hasPendingInput) return 'attention';
  if (input.isCompacting) return 'compacting';
  if (input.isPending) return 'pending';
  if (input.isRunning) return 'running';
  if (input.isCompleted) return 'completed';
  return null;
}

function getSessionStatusIndicatorClass(kind: SessionStatusIndicatorKind) {
  switch (kind) {
    case 'failed':
      return 'is-failed';
    case 'attention':
      return 'is-attention';
    case 'running':
      return 'is-running';
    case 'compacting':
      return 'is-compacting';
    case 'pending':
      return 'is-pending';
    case 'completed':
      return 'is-completed';
  }
}

function getSessionStatusIndicatorTitle(
  kind: SessionStatusIndicatorKind,
  options?: { retrying?: boolean }
) {
  switch (kind) {
    case 'failed':
      return 'Failed';
    case 'attention':
      return 'Attention needed';
    case 'running':
      return options?.retrying ? 'Retrying' : 'Running';
    case 'compacting':
      return 'Compacting';
    case 'pending':
      return 'Pending background task';
    case 'completed':
      return 'Completed';
  }
}

export function getSessionSummaryStats(
  session: Pick<Session, 'summary'>,
  fallback?: SessionSummaryStats | null
): SessionSummaryStats | null {
  const summary = session.summary;
  if (!summary) return fallback ?? null;

  const diffs = Array.isArray(summary.diffs) ? summary.diffs : [];
  if (diffs.length > 0) {
    return getDiffSummaryStats(diffs);
  }

  const aggregate = {
    files: summary.files,
    filesTruncated: summary.diffsTruncated ? true : undefined,
    additions: summary.additions,
    deletions: summary.deletions,
  } satisfies SessionSummaryStats;
  return fallback && !hasSessionSummaryEdits(aggregate) ? fallback : aggregate;
}

export function getDiffSummaryStats(diffs: readonly unknown[]): SessionSummaryStats | null {
  if (diffs.length === 0) return null;

  const files = new Set<string>();
  let additions = 0;
  let deletions = 0;

  for (const diff of diffs) {
    if (!diff || !isObject(diff)) continue;
    // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
    const file = (diff as UnknownRecord).file;
    if (isString(file) && file) files.add(file);
    additions += readDiffCount(diff, 'additions', 'added');
    deletions += readDiffCount(diff, 'deletions', 'removed');
  }

  return {
    files: files.size || diffs.length,
    additions,
    deletions,
  } satisfies SessionSummaryStats;
}

function hasSessionSummaryEdits(stats: SessionSummaryStats) {
  return (
    stats.filesTruncated === true || stats.files > 0 || stats.additions > 0 || stats.deletions > 0
  );
}

function readDiffCount<T>(
  diff: T,
  primaryKey: 'additions' | 'deletions',
  fallbackKey: 'added' | 'removed'
): number {
  if (!diff || !isObject(diff)) return 0;
  // SAFETY: The surrounding shape or discriminator check establishes the UnknownRecord contract used below.
  const record = diff as UnknownRecord;
  const primary = record[primaryKey];
  if (isNumber(primary)) return primary;
  const fallback = record[fallbackKey];
  return isNumber(fallback) ? fallback : 0;
}

export function groupSessions(
  sessions: typeof state.sessions,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isNewlyCompleted: (session: (typeof state.sessions)[number]) => boolean,
  now: number,
  isPinned: (sessionId: string) => boolean = () => false,
  pinnedSessionIds: readonly string[] = [],
  archiveAfterDays = DEFAULT_SESSION_ARCHIVE_AFTER_DAYS,
  isArchived: (sessionId: string) => boolean = () => false
): SessionGroups {
  const primaries: (typeof state.sessions)[number][] = [];
  const subagents: (typeof state.sessions)[number][] = [];

  for (const session of sessions) {
    if (session.parentID) subagents.push(session);
    else primaries.push(session);
  }

  const orderedPrimaries = sortSessionsByActivity(primaries, now);
  const failed: SessionGroups['failed'] = [];
  const pinned: SessionGroups['pinned'] = [];
  const attention: SessionGroups['attention'] = [];
  const running: SessionGroups['running'] = [];
  const newlyCompleted: SessionGroups['newlyCompleted'] = [];
  const surfacedOther: SessionGroups['surfacedOther'] = [];
  const overflowOther: SessionGroups['overflowOther'] = [];

  for (const session of orderedPrimaries) {
    if (isPinned(session.id)) {
      pinned.push(session);
      continue;
    }
    switch (
      getSessionPriorityRank(session, isRunning, isNeedingAttention, isFailed, isNewlyCompleted)
    ) {
      case 0:
        failed.push(session);
        break;
      case 1:
        attention.push(session);
        break;
      case 2:
        running.push(session);
        break;
      case 3:
        newlyCompleted.push(session);
        break;
      default:
        // A session moved to Archive by hand stays there regardless of its age.
        if (
          !isArchived(session.id) &&
          !isPastSessionArchiveAge(session.time.updated, now, archiveAfterDays)
        ) {
          surfacedOther.push(session);
        } else {
          overflowOther.push(session);
        }
        break;
    }
  }

  return {
    pinned: sortWithPins(pinned, now, pinnedSessionIds),
    failed,
    newlyCompleted,
    running,
    attention,
    surfacedOther,
    overflowOther,
    subagents,
  };
}

export function getRecentSessions(groups: SessionGroups): typeof state.sessions {
  return [
    ...groups.pinned,
    ...groups.failed,
    ...groups.attention,
    ...groups.running,
    ...groups.newlyCompleted,
    ...groups.surfacedOther,
  ];
}

export function getRecycleBinSessionIds(entries: readonly RecycleBinEntry[]) {
  const ids = new Set<string>();
  for (const entry of entries) {
    ids.add(entry.rootID);
    if (entry.root?.id) ids.add(entry.root.id);
    for (const session of entry.sessions ?? []) ids.add(session.id);
  }
  return ids;
}

function getSessionPriorityRank(
  session: (typeof state.sessions)[number],
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isNewlyCompleted: (session: (typeof state.sessions)[number]) => boolean
) {
  if (isFailed(session.id)) return 0;
  if (isNeedingAttention(session.id)) return 1;
  if (isRunning(session.id)) return 2;
  if (isNewlyCompleted(session)) return 3;
  return 4;
}

function sortSessionsForDisplay(sessions: typeof state.sessions, now: number) {
  return sortWithPins(sessions, now, state.pinnedSessionIds);
}

async function reorderPinnedSession(sourceSessionId: string, targetSessionId: string) {
  if (sourceSessionId === targetSessionId) return;
  const previous = [...state.pinnedSessionIds];
  const syncRevision = getPinnedSessionsSyncRevision();
  const sourceIndex = previous.indexOf(sourceSessionId);
  const targetIndex = previous.indexOf(targetSessionId);
  if (sourceIndex < 0 || targetIndex < 0) return;

  const next = [...previous];
  const [sourceId] = next.splice(sourceIndex, 1);
  next.splice(targetIndex, 0, sourceId!);
  setState(storePath('pinnedSessionIds', next));

  const sourceSession = state.sessions.find((session) => session.id === sourceSessionId);
  const targetSession = state.sessions.find((session) => session.id === targetSessionId);
  try {
    const pinnedSessionIds = await client.opencode.session.reorderPinned(
      sourceSessionId,
      targetSessionId,
      {
        directory: sourceSession?.directory,
        targetDirectory: targetSession?.directory,
      }
    );
    // A host snapshot received meanwhile is newer than this response.
    if (getPinnedSessionsSyncRevision() === syncRevision)
      setState(storePath('pinnedSessionIds', pinnedSessionIds));
  } catch (error) {
    if (getPinnedSessionsSyncRevision() === syncRevision)
      setState(storePath('pinnedSessionIds', previous));
    setError(error instanceof Error ? error.message : String(error));
  }
}

export function SessionListSectionHeader(props: {
  ref?: (el: HTMLDivElement) => void;
  title: string;
  count: number;
  incomplete?: boolean;
  expanded: boolean;
  onToggle: () => void;
  onArchive?: () => void;
  archiveLabel?: string;
}) {
  const [isConfirmingArchive, setIsConfirmingArchive] = createSignal(false);
  const archiveActionLabel = () => props.archiveLabel || 'Archive';
  const archiveTargetLabel = () =>
    archiveActionLabel().toLowerCase() === props.title.toLowerCase() ? 'sessions' : props.title;

  const confirmArchive = () => {
    setIsConfirmingArchive(false);
    props.onArchive?.();
  };

  return (
    <div ref={(el) => props.ref?.(el)} class="session-list-section-header">
      <button
        type="button"
        class="session-list-section-toggle"
        aria-expanded={ariaBoolean(props.expanded)}
        onClick={props.onToggle}
      >
        <span class="chat-header-title-text">
          <span class="session-list-section-title">{props.title}</span>
          <Show when={props.count > 0 || !props.incomplete}>
            {' '}
            <span class="chat-header-title-count">
              ({props.count}
              {props.incomplete ? '+' : ''})
            </span>
          </Show>
        </span>
      </button>
      <div class="session-list-section-actions">
        <Show when={props.onArchive !== undefined}>
          <Show
            when={isConfirmingArchive()}
            fallback={
              <button
                type="button"
                class="session-list-section-archive"
                onClick={() => setIsConfirmingArchive(true)}
                title={`${archiveActionLabel()} ${archiveTargetLabel()}`}
                aria-label={`${archiveActionLabel()} ${archiveTargetLabel()}`}
              >
                <UiIcon
                  source={archiveIcon}
                  class="session-list-section-archive-icon"
                  width={14}
                  height={14}
                />
              </button>
            }
          >
            <>
              <button
                type="button"
                class="session-list-section-confirm"
                onClick={confirmArchive}
                title={`Confirm ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
                aria-label={`Confirm ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
              >
                Confirm
              </button>
              <button
                type="button"
                class="session-list-section-cancel"
                onClick={() => setIsConfirmingArchive(false)}
                title={`Cancel ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
                aria-label={`Cancel ${archiveActionLabel().toLowerCase()} ${archiveTargetLabel()}`}
              >
                Cancel
              </button>
            </>
          </Show>
        </Show>
        <button
          type="button"
          class="session-list-section-chevron-button"
          onClick={props.onToggle}
          aria-label={`${props.expanded ? 'Collapse' : 'Expand'} ${props.title}`}
        >
          <UiIcon
            source={navArrowRightIcon}
            class={`session-list-section-chevron ${props.expanded ? 'expanded' : ''}`}
            width={12}
            height={12}
          />
        </button>
      </div>
    </div>
  );
}

function SessionListContinuation(props: {
  manual?: boolean;
  hasLocalGroups?: boolean;
  onMore?: () => void;
}) {
  let sentinelRef: HTMLDivElement | undefined;
  let observer: IntersectionObserver | undefined;
  let requestInFlight = false;

  const loadNextPage = async () => {
    if (requestInFlight || state.sessionsLoadingMore || !state.sessionsHasMore) return;
    requestInFlight = true;
    try {
      await loadMoreSessions();
    } finally {
      requestInFlight = false;
      if (sentinelRef && observer && state.sessionsHasMore && !state.sessionsPaginationError) {
        observer.unobserve(sentinelRef);
        observer.observe(sentinelRef);
      }
    }
  };

  const disconnectObserver = () => {
    observer?.disconnect();
    observer = undefined;
    sentinelRef = undefined;
  };

  const observeSentinel = (element: HTMLDivElement) => {
    disconnectObserver();
    sentinelRef = element;
    if (props.manual || globalThis.IntersectionObserver === undefined) return;
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void loadNextPage();
      },
      {
        root: sentinelRef.closest('.session-list-scroll'),
        rootMargin: '120px 0px',
      }
    );
    observer.observe(element);
  };

  createEffect(
    () => state.sessionsHasMore || state.sessionsPaginationError,
    (hasContinuation) => {
      if (!hasContinuation) disconnectObserver();
    }
  );
  onCleanup(disconnectObserver);

  return (
    <Show when={props.hasLocalGroups || state.sessionsHasMore || state.sessionsPaginationError}>
      <div
        ref={observeSentinel}
        class={`session-list-continuation ${props.manual || state.sessionsLoadingMore || state.sessionsPaginationError ? 'visible' : ''}`}
      >
        <Show when={props.manual && !state.sessionsLoadingMore && !state.sessionsPaginationError}>
          <Tooltip content="Show more sessions">
            <button
              type="button"
              class="session-list-more"
              aria-label="Show more sessions"
              onClick={() => (props.onMore ? props.onMore() : void loadNextPage())}
            >
              <span aria-hidden="true">⋯</span>
            </button>
          </Tooltip>
        </Show>
        <Show when={state.sessionsLoadingMore}>
          <span class="session-list-continuation-status" role="status">
            Loading…
          </span>
        </Show>
        <Show when={state.sessionsPaginationError}>
          {(message) => (
            <div class="session-list-continuation-error" role="alert">
              <span>{message()}</span>
              <button type="button" onClick={() => void loadNextPage()}>
                Retry
              </button>
            </div>
          )}
        </Show>
      </div>
    </Show>
  );
}

function SessionListWorkspaceSelector(props: {
  folders: WorkspaceFolderContext[];
  allLabel: string;
  allDescription?: string;
  selectedPath: string | null;
  onSelect: (path: string | null) => void;
}) {
  const [showPicker, setShowPicker] = createSignal(false);
  let buttonRef: HTMLButtonElement | undefined;
  let popoverRef: HTMLDivElement | undefined;

  createEffect(showPicker, (open) => {
    if (!open) return;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (buttonRef?.contains(target) || popoverRef?.contains(target)) return;
      setShowPicker(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      // Closing the menu consumes Escape, so the list keeps its search and filter.
      event.preventDefault();
      setShowPicker(false);
      buttonRef?.focus();
    };
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('keydown', closeOnEscape, true);
    return () => {
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('keydown', closeOnEscape, true);
    };
  });

  return (
    <div class="session-list-workspace-selector">
      <span class="session-list-workspace-label">Folder:</span>
      <div class="session-list-workspace-picker">
        <WorkspacePicker
          buttonRef={(element) => {
            buttonRef = element;
          }}
          popoverRef={(element) => {
            popoverRef = element;
          }}
          folders={props.folders}
          selectedPath={props.selectedPath}
          showIcon={false}
          allLabel={props.allLabel}
          allDescription={props.allDescription}
          popoverTitle="Session folder"
          showPicker={showPicker()}
          onToggle={() => setShowPicker((open) => !open)}
          onSelect={(path) => {
            setShowPicker(false);
            props.onSelect(path);
          }}
          onSelectAll={() => {
            setShowPicker(false);
            props.onSelect(null);
          }}
        />
      </div>
    </div>
  );
}

export function SessionListView(props: {
  rawSessionIndicators?: SessionIndicatorSets;
  sessionFilter?: SessionListFilter | null;
  subagentParentId?: string | null;
  onOpenSubagents?: (parentSessionId: string) => void;
  onPrimarySessionsCountChange?: (count: number) => void;
  onMarkAllReadChange?: (action: (() => void) | null) => void;
}) {
  const diffSummaryOwner = Symbol('session-list');
  const [visible, setVisible] = createSignal(!document.hidden);
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const update = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', update);
    cleanups.push(() => document.removeEventListener('visibilitychange', update));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });
  const ageNow = useMinuteClock(visible);

  const [focusedIndex, setFocusedIndex] = createSignal(-1);
  const activeOnly = () => props.sessionFilter === 'active' && !props.subagentParentId;
  const [requestedGroupLimit, setRequestedGroupLimit] = createSignal<number>();
  const [expandedSessionGroup, setExpandedSessionGroup] = createSignal<string | null>();
  const [activeGroupedSection, setActiveGroupedSection] =
    createSignal<SessionListGroupedSection | null>(null);
  const [searchQuery, setSearchQuery] = createSignal('');
  const [folderFilter, setFolderFilter] = createSignal<string | null>(null);
  const [sessionHistoryScope, setSessionHistoryScope] =
    createSignal<SessionHistoryScope>('directory');
  const [allSessionsForSubagent, setAllSessionsForSubagent] = createSignal<Session[] | null>(null);
  const [isResolvingSubagents, setIsResolvingSubagents] = createSignal(false);
  const [nativeSearchResults, setNativeSearchResults] = createSignal<Session[] | null>(null);
  // The search returns a bounded page; a nested folder filter may leave none of it.
  const [nativeSearchHasMore, setNativeSearchHasMore] = createSignal(false);
  const [isSearchingAllSessions, setIsSearchingAllSessions] = createSignal(false);
  const [showAllModelDetails, setShowAllModelDetails] = createSignal(false);
  const [frozenSessionOrder, setFrozenSessionOrder] = createSignal<string[] | null>(null);
  const [draggedPinnedSessionId, setDraggedPinnedSessionId] = createSignal<string | null>(null);
  const [dragOverPinnedSessionId, setDragOverPinnedSessionId] = createSignal<string | null>(null);
  let containerRef: HTMLDivElement | undefined;
  let searchInputRef: HTMLInputElement | undefined;
  let hasPointerInteraction = false;

  const handleAltDown = (event: KeyboardEvent) => {
    if (event.key === 'Alt') setShowAllModelDetails(true);
  };
  const hideAllModelDetails = () => setShowAllModelDetails(false);
  const handleAltUp = (event: KeyboardEvent) => {
    if (event.key === 'Alt') hideAllModelDetails();
  };
  window.addEventListener('keydown', handleAltDown);
  window.addEventListener('keyup', handleAltUp);
  window.addEventListener('blur', hideAllModelDetails);
  onCleanup(() => {
    window.removeEventListener('keydown', handleAltDown);
    window.removeEventListener('keyup', handleAltUp);
    window.removeEventListener('blur', hideAllModelDetails);
  });

  const sessionActions = createSessionActionsState({
    onOpen: () => {
      setFocusedIndex(-1);
      setFrozenSessionOrder(visibleSessions().map((session) => session.id));
    },
    onClose: () => {
      setFrozenSessionOrder(null);
    },
  });

  const trimmedSearchQuery = createMemo(() => searchQuery().trim());
  const shouldShowSearch = createMemo(() => !props.subagentParentId && !props.sessionFilter);
  const sessionHistoryDirectory = createMemo(() => {
    const selectedFolder = folderFilter();
    if (selectedFolder) return selectedFolder;
    if ((state.editorContext.workspaceFolders?.length ?? 0) > 1) return null;
    return (
      state.editorContext.workspacePath ?? state.editorContext.workspaceFolders?.[0]?.path ?? null
    );
  });
  // Whether the history folder is in Git, which enables the Project scope.
  const [sessionHistoryGit, setSessionHistoryGit] = createSignal(false);
  // Only the latest scope load or save may apply its response.
  let scopeKey = 0;
  // A failed load keeps the Folder scope until the full list opens again and retries it.
  let scopeLoadFailed = false;
  onCleanup(() => {
    scopeKey += 1;
  });
  const loadSessionHistoryScope = async (directory: string) => {
    const key = ++scopeKey;
    scopeLoadFailed = false;
    try {
      const result = await client.opencode.sessionHistoryScope.get(directory);
      if (key !== scopeKey || directory !== sessionHistoryDirectory()) return;
      setSessionHistoryScope(result.scope);
      setSessionHistoryGit(result.git);
      if (result.scope !== 'directory') await reloadSessions();
    } catch (error: unknown) {
      if (key === scopeKey && directory === sessionHistoryDirectory()) {
        scopeLoadFailed = true;
        setError(error instanceof Error ? error.message : String(error));
      }
    }
  };
  // Load the saved scope even when the search and its picker are hidden, as in the Active list.
  createEffect(sessionHistoryDirectory, (directory) => {
    scopeKey += 1;
    scopeLoadFailed = false;
    setSessionHistoryScope('directory');
    setSessionHistoryGit(false);
    if (directory) void loadSessionHistoryScope(directory);
  });
  createEffect(
    shouldShowSearch,
    (show) => {
      const directory = untrack(sessionHistoryDirectory);
      if (show && scopeLoadFailed && directory) void loadSessionHistoryScope(directory);
    },
    { defer: true }
  );
  const selectSessionHistoryScope = async (next: SessionHistoryScope) => {
    const directory = sessionHistoryDirectory();
    if (!directory) return;
    const previous = sessionHistoryScope();
    const key = ++scopeKey;
    scopeLoadFailed = false;
    setSessionHistoryScope(next);
    try {
      const result = await client.opencode.sessionHistoryScope.set(directory, next);
      if (key !== scopeKey || directory !== sessionHistoryDirectory()) return;
      setSessionHistoryScope(result.scope);
      setSessionHistoryGit(result.git);
      void reloadSessions();
    } catch (error: unknown) {
      if (key !== scopeKey || directory !== sessionHistoryDirectory()) return;
      setSessionHistoryScope(previous);
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const sessionDirectoryFolders = createMemo<WorkspaceFolderContext[]>(() => {
    const folders = new Map<string, WorkspaceFolderContext>();
    for (const session of state.sessions) {
      if (folders.has(session.directory)) continue;
      folders.set(session.directory, {
        name: getDirectoryName(session.directory),
        path: session.directory,
      });
    }
    return [...folders.values()];
  });
  // A single open folder that lists nested sessions can narrow the list to one child folder.
  // This filters rows only; new chats still start in the open folder.
  const [nestedFolderFilter, setNestedFolderFilter] = createSignal<string | null>(null);
  const nestedFolderRoot = createMemo(() =>
    (state.editorContext.workspaceFolders?.length ?? 0) > 1 || sessionHistoryScope() === 'directory'
      ? null
      : sessionHistoryDirectory()
  );
  const nestedFolders = createMemo(() => {
    const root = nestedFolderRoot();
    return root ? getNestedSessionFolders(root, state.sessions) : [];
  });
  const selectedNestedFolder = createMemo(() => {
    const selected = nestedFolderFilter();
    return selected && nestedFolders().some((folder) => isSameWorkspacePath(folder.path, selected))
      ? selected
      : null;
  });
  const matchesNestedFolderFilter = (directory: string | null | undefined) => {
    const selected = selectedNestedFolder();
    return !selected || getRelativePathWithinWorkspace(directory, selected) !== null;
  };
  const getSessionFolderLabel = (session: Session): string | null => {
    if (session.isGitWorktree)
      return (
        getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ??
        getDirectoryName(session.directory)
      );
    if (
      session.transfer &&
      !isSameWorkspacePath(session.directory, session.transfer.originDirectory)
    )
      return `Moved to ${getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ?? getDirectoryName(session.directory)}`;
    const currentDirectory = selectedNestedFolder() ?? sessionHistoryDirectory();
    const showWorkspaceFolder =
      !folderFilter() && (state.editorContext.workspaceFolders?.length ?? 0) > 1;
    const showScopedFolder =
      sessionHistoryScope() !== 'directory' &&
      Boolean(currentDirectory) &&
      !isSameWorkspacePath(session.directory, currentDirectory);
    if (!showWorkspaceFolder && !showScopedFolder) return null;
    if (session.workspaceScope === 'workspace') return 'Workspace';
    return (
      getWorkspaceCompactLabel(session.directory, state.editorContext.workspaceFolders ?? []) ??
      getWorkspaceCompactLabel(session.directory, sessionDirectoryFolders()) ??
      getDirectoryName(session.directory)
    );
  };

  let resolutionRequestKey = 0;
  let resolutionRequestActive = false;
  let resolutionAbortController: AbortController | undefined;
  createEffect(
    () => Boolean(props.subagentParentId),
    (resolutionActive) => {
      if (!resolutionActive) {
        resolutionRequestActive = false;
        resolutionAbortController?.abort();
        resolutionAbortController = undefined;
        resolutionRequestKey += 1;
        setAllSessionsForSubagent(null);
        setIsResolvingSubagents(false);
        return;
      }
      if (resolutionRequestActive) return;

      resolutionRequestActive = true;
      const requestKey = ++resolutionRequestKey;
      const controller = new AbortController();
      resolutionAbortController = controller;
      setIsResolvingSubagents(true);
      void (async () => {
        let limit = SUBAGENT_SESSION_PAGE_SIZE;
        // Pages smaller than the catalog already loaded would only report more and be refetched.
        const loaded = untrack(() => state.sessions.length);
        while (limit < loaded && limit < MAX_SUBAGENT_SESSION_LIMIT)
          limit = Math.min(limit * 2, MAX_SUBAGENT_SESSION_LIMIT);
        while (true) {
          if (requestKey !== resolutionRequestKey) return;
          const page = await listCompleteSessionPage({ limit, signal: controller.signal });
          if (requestKey !== resolutionRequestKey) return;
          setAllSessionsForSubagent(page.items);
          if (!page.hasMore) return;

          const nextLimit = Math.min(limit * 2, MAX_SUBAGENT_SESSION_LIMIT);
          if (nextLimit === limit) throw new Error('Session lookup exceeded the supported limit');
          limit = nextLimit;
        }
      })()
        .catch((error) => {
          if (requestKey !== resolutionRequestKey || controller.signal.aborted) return;
          setError(error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          if (requestKey === resolutionRequestKey) {
            resolutionAbortController = undefined;
            setIsResolvingSubagents(false);
          }
        });
    }
  );

  let searchRequestKey = 0;
  let searchAbortController: AbortController | undefined;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(
    () => ({
      query: trimmedSearchQuery(),
      showSearch: shouldShowSearch(),
      directory: folderFilter() ?? undefined,
    }),
    ({ query, showSearch, directory }) => {
      if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer);
      searchDebounceTimer = undefined;
      searchAbortController?.abort();
      searchAbortController = undefined;
      searchRequestKey += 1;
      setNativeSearchResults(null);
      setNativeSearchHasMore(false);
      if (!showSearch || !query) {
        setIsSearchingAllSessions(false);
        return;
      }

      const requestKey = searchRequestKey;
      const controller = new AbortController();
      searchAbortController = controller;
      setIsSearchingAllSessions(true);
      searchDebounceTimer = setTimeout(() => {
        searchDebounceTimer = undefined;
        void listCompleteSessionPage({
          limit: SESSION_SEARCH_LIMIT,
          search: query,
          roots: true,
          directory,
          signal: controller.signal,
        })
          .then((page) => {
            if (requestKey !== searchRequestKey || controller.signal.aborted) return;
            setNativeSearchResults(page.items);
            setNativeSearchHasMore(page.hasMore);
          })
          .catch((error) => {
            if (requestKey !== searchRequestKey || controller.signal.aborted) return;
            setError(error instanceof Error ? error.message : String(error));
          })
          .finally(() => {
            if (requestKey === searchRequestKey) setIsSearchingAllSessions(false);
          });
      }, SESSION_SEARCH_DEBOUNCE_MS);
    }
  );
  onCleanup(() => {
    resolutionRequestKey += 1;
    resolutionAbortController?.abort();
    searchRequestKey += 1;
    if (searchDebounceTimer !== undefined) clearTimeout(searchDebounceTimer);
    searchAbortController?.abort();
  });

  // The chat passes indicators it already derived; standalone lists derive their own.
  // Settling stays local so a remounted list does not inherit the chat's settle window.
  const sessionIndicators = createStableSessionIndicators(
    untrack(() => props.rawSessionIndicators) !== undefined
      ? () => props.rawSessionIndicators!
      : createOwnRawSessionIndicators()
  );
  const queuedMessageCounts = createMemo(() => {
    // The host counts every view's queue; without its counts, count the queue this view holds.
    const hostCounts = state.queuedSessionCounts;
    if (hostCounts) return new Map(Object.entries(hostCounts));
    const counts = new Map<string, number>();
    for (const item of state.queuedMessages) {
      counts.set(item.sessionId, (counts.get(item.sessionId) ?? 0) + 1);
    }
    return counts;
  });
  const matchesFolderFilter = (
    directory: string | null | undefined,
    workspaceScope?: Session['workspaceScope']
  ) => {
    const selected = folderFilter();
    return (
      !selected || (workspaceScope !== 'workspace' && isSameWorkspacePath(directory, selected))
    );
  };
  // A workspace folder owns a moved session by origin; a nested folder by its current folder.
  const matchesSessionFolders = (session: Session) =>
    matchesFolderFilter(
      session.transfer?.originDirectory ?? session.directory,
      session.transfer ? undefined : session.workspaceScope
    ) && matchesNestedFolderFilter(session.directory);
  const recycleBinEntries = createMemo(() =>
    (state.recycleBinEntries || []).filter(
      (entry) =>
        matchesFolderFilter(entry.root?.directory, entry.root?.workspaceScope) &&
        matchesNestedFolderFilter(entry.root?.directory)
    )
  );
  const recycleBinSessionIds = createMemo(() => getRecycleBinSessionIds(recycleBinEntries()));
  const isVisibleSession = (session: Session) => {
    if (isSessionTransferHidden(session, sessionHistoryDirectory())) return false;
    if (recycleBinSessionIds().has(session.id)) return false;
    return !shouldHideEmptySessionFromList(session, {
      isQueued: (sessionId) => queuedMessageCounts().has(sessionId),
      isAwaitingInput: isSessionAwaitingInput,
      isRunning: (sessionId) => sessionIndicators().runningIds.has(sessionId),
      needsAttention: (sessionId) => sessionIndicators().attentionIds.has(sessionId),
      isFailed: (sessionId) => sessionIndicators().failedIds.has(sessionId),
      // A just-submitted editor draft keeps its row while OpenCode records the first prompt.
      preserve:
        Boolean(session.transfer) ||
        state.openEditorSessionIds.includes(session.id) ||
        ralphStore.isRalphSession(session.id),
      statusType: state.sessionStatus[session.id]?.type,
    });
  };
  const visibleSessionsForList = createMemo(() =>
    state.sessions.filter((session) => isVisibleSession(session) && matchesSessionFolders(session))
  );
  createEffect(
    () =>
      props.onPrimarySessionsCountChange
        ? {
            notify: props.onPrimarySessionsCountChange,
            count: visibleSessionsForList().filter(isPrimarySession).length,
          }
        : null,
    (result) => {
      result?.notify(result.count);
    }
  );
  const groupedSessions = createMemo(() =>
    groupSessions(
      visibleSessionsForList(),
      (sessionId) => sessionIndicators().runningIds.has(sessionId),
      (sessionId) => sessionIndicators().attentionIds.has(sessionId),
      (sessionId) => sessionIndicators().failedIds.has(sessionId),
      (session) => sessionIndicators().newlyCompletedIds.has(session.id),
      ageNow(),
      (sessionId) => state.pinnedSessionIds.includes(sessionId),
      state.pinnedSessionIds,
      state.sessionList.archiveAfterDays,
      (sessionId) => state.archivedSessionIds.includes(sessionId)
    )
  );
  const overflowOtherSessions = () => groupedSessions().overflowOther;
  // Sessions moved to Archive by hand do not show that the loaded catalog reached the archive age.
  const agedArchiveSessionCount = createMemo(
    () =>
      overflowOtherSessions().filter((session) =>
        isPastSessionArchiveAge(session.time.updated, ageNow(), state.sessionList.archiveAfterDays)
      ).length
  );
  const recentSessions = createMemo(() => getRecentSessions(groupedSessions()));
  const resolvedSubagentSessions = createMemo(() => {
    const resolvedSessions = allSessionsForSubagent();
    if (!resolvedSessions) return visibleSessionsForList();

    const mergedSessions = new Map(resolvedSessions.map((session) => [session.id, session]));
    for (const session of state.sessions) mergedSessions.set(session.id, session);
    return [...mergedSessions.values()].filter(
      (session) => isVisibleSession(session) && matchesSessionFolders(session)
    );
  });
  const subagentSessions = createMemo(() =>
    getSubagentSessionsForParent(resolvedSubagentSessions(), props.subagentParentId ?? null)
  );
  const arrangedSubagentSessions = createMemo(() =>
    arrangeSubagentSessions(subagentSessions(), subagentListView(), ageNow())
  );
  // The header offers the tree/flat toggle only when some sub-agent has its own sub-agents.
  const hasNestedSubagentSessions = createMemo(() => {
    const parentId = props.subagentParentId;
    const sessions = subagentSessions();
    const ids = new Set(sessions.map((session) => session.id));
    return sessions.some(
      (session) => !!session.parentID && session.parentID !== parentId && ids.has(session.parentID)
    );
  });
  createEffect(
    () => (hasNestedSubagentSessions() ? (props.subagentParentId ?? null) : null),
    (parentId) => (parentId ? reportNestedSubagents(parentId) : undefined)
  );
  const NO_TREE_GUIDES: SessionTreeGuide[] = [];
  const getTreeGuides = (sessionId: string) =>
    props.subagentParentId
      ? (arrangedSubagentSessions().guides.get(sessionId) ?? NO_TREE_GUIDES)
      : NO_TREE_GUIDES;
  const searchResultSessions = createMemo(() => {
    const results = nativeSearchResults();
    if (!results) return [];
    const loadedSessions = new Map(state.sessions.map((session) => [session.id, session]));
    return results
      .map((session) => loadedSessions.get(session.id) ?? session)
      .filter((session) => isVisibleSession(session) && matchesSessionFolders(session));
  });
  // Only active sessions missing from the loaded pages can appear after loading more. Loaded
  // ones that a folder filter hides, child sessions, and sessions in the Recycle Bin never do.
  const hasUnloadedActiveSessions = createMemo(() => {
    if (!activeOnly()) return false;
    const known = new Set(
      [...state.sessions, ...state.workingSessionRecords].map((session) => session.id)
    );
    for (const sessionId of getRecycleBinSessionIds(state.recycleBinEntries || [])) {
      known.add(sessionId);
    }
    return state.workingSessionIds.some((sessionId) => !known.has(sessionId));
  });
  const filteredSessions = createMemo(() => {
    const filter = props.sessionFilter;
    if (filter === 'active') {
      const ids = new Set(state.workingSessionIds);
      const loaded = visibleSessionsForList().filter(
        (session) => ids.has(session.id) && isPrimarySession(session)
      );
      const loadedIds = new Set(state.sessions.map((session) => session.id));
      // Rows marked Active from search or another folder may be outside the loaded catalog.
      const remembered = state.workingSessionRecords.filter(
        (session) =>
          ids.has(session.id) &&
          !loadedIds.has(session.id) &&
          isPrimarySession(session) &&
          isVisibleSession(session) &&
          matchesFolderFilter(session.directory, session.workspaceScope) &&
          matchesNestedFolderFilter(session.directory)
      );
      if (remembered.length === 0) return loaded;
      return [...loaded, ...remembered].toSorted(
        (left, right) => right.time.updated - left.time.updated
      );
    }
    return filter
      ? getPrimarySessionsForFilter(
          recentSessions(),
          filter,
          (sessionId) => sessionIndicators().runningIds.has(sessionId),
          (sessionId) => sessionIndicators().attentionIds.has(sessionId),
          (sessionId) => sessionIndicators().failedIds.has(sessionId),
          (session) => sessionIndicators().newlyCompletedIds.has(session.id),
          (sessionId) => sessionIndicators().pendingIds.has(sessionId)
        )
      : [];
  });
  createEffect(
    () => {
      const filter = props.sessionFilter;
      if (filter === 'active') return [];
      const unreadSessions = props.subagentParentId
        ? []
        : filteredSessions().filter((session) => {
            switch (filter) {
              case 'completed':
                return isSessionCompletedResponseUnread(session.id);
              case 'failed':
                return isSessionFailureUnread(session.id);
              default:
                return false;
            }
          });
      return unreadSessions;
    },
    (unreadSessions) => {
      props.onMarkAllReadChange?.(
        unreadSessions.length >= 2
          ? () => {
              const now = Date.now();
              markSessionsSeen(unreadSessions, (session) =>
                Math.max(
                  now,
                  session.time.updated,
                  state.completedSessionResponses[session.id] ?? 0,
                  getSessionTreeFailedUpdated(session.id) ?? getSessionTreeUpdated(session.id)
                )
              );
            }
          : null
      );
    }
  );
  const defaultSurfacedSessions = createMemo(() =>
    sortSessionsForDisplay(recentSessions(), ageNow())
  );
  const surfacedSessions = createMemo(() => {
    const sessions = defaultSurfacedSessions();
    return sessions.length > 0 ? sessions : overflowOtherSessions();
  });
  const availableGroupedSections = createMemo(() => {
    const sections: SessionListGroupedSection[] = [];
    if (defaultSurfacedSessions().length > 0) sections.push('recent');
    if (overflowOtherSessions().length > 0 || state.sessionsHasMore) {
      sections.push('archive');
    }
    if (recycleBinEntries().length > 0) sections.push('recycle-bin');
    return sections;
  });
  const expandedGroupedSection = createMemo<SessionListGroupedSection | null>(() => {
    const sections = availableGroupedSections();
    const active = activeGroupedSection();
    if (active && sections.includes(active)) return active;
    return sections.includes('recent') ? 'recent' : (sections[0] ?? null);
  });
  const isDefaultGroupedView = createMemo(
    () => !props.sessionFilter && !props.subagentParentId && !trimmedSearchQuery()
  );
  const ticketPattern = createMemo(() => compileTicketPattern(state.sessionList.ticketPattern));
  const invalidTicketPattern = () => state.sessionList.grouping === 'ticket' && !ticketPattern();
  const groupingEnabled = () =>
    !props.sessionFilter &&
    !props.subagentParentId &&
    !trimmedSearchQuery() &&
    state.sessionList.grouping !== 'none' &&
    !invalidTicketPattern();
  const sessionGroups = createMemo(() => {
    const grouping = state.sessionList.grouping;
    if (!groupingEnabled() || grouping === 'none') return [];
    return groupSessionRows(
      visibleSessionsForList().filter(isPrimarySession),
      grouping,
      ticketPattern(),
      ageNow()
    );
  });
  const groupLimit = () => requestedGroupLimit() ?? state.sessionList.groupsPerPage;
  const shownGroups = createMemo(() => sessionGroups().slice(0, groupLimit()));
  const shownGroupsById = createMemo(
    () => new Map(shownGroups().map((group) => [group.id, group]))
  );
  const openGroup = createMemo(() => {
    const groups = shownGroups();
    const expanded = expandedSessionGroup();
    if (expanded === null) return undefined;
    return (expanded === undefined ? undefined : shownGroupsById().get(expanded)) ?? groups[0];
  });
  // The catalog pages by sessions, not dates. A busy day can occupy several pages.
  // Bound prefetch per batch so sparse history cannot scan the whole server on opening.
  let groupPrefetches = 0;
  createEffect(
    () =>
      [
        sessionHistoryDirectory(),
        sessionHistoryScope(),
        selectedNestedFolder(),
        state.sessionList.grouping,
        state.sessionList.groupsPerPage,
        props.sessionFilter,
      ] as const,
    () => {
      groupPrefetches = 0;
      setRequestedGroupLimit(undefined);
      setExpandedSessionGroup(undefined);
      setFocusedIndex(-1);
    }
  );
  createEffect(
    () =>
      groupingEnabled() &&
      state.sessionsHasMore &&
      !state.sessionsLoadingMore &&
      !state.sessionsPaginationError &&
      sessionGroups().length < groupLimit(),
    (needsGroups) => {
      if (!needsGroups || groupPrefetches >= MAX_SESSION_LIST_PRELOADS) return;
      groupPrefetches += 1;
      void loadMoreSessions();
    }
  );
  const showMoreGroups = () => {
    groupPrefetches = 0;
    const nextLimit = shownGroups().length + state.sessionList.groupsPerPage;
    setRequestedGroupLimit(nextLimit);
    if (state.sessionsHasMore && sessionGroups().length < nextLimit) void loadMoreSessions();
  };
  const shouldPreloadArchive = createMemo(
    () =>
      isDefaultGroupedView() &&
      !groupingEnabled() &&
      agedArchiveSessionCount() < SESSION_ARCHIVE_PRELOAD_TARGET &&
      state.sessionsHasMore &&
      !state.sessionsLoadingMore &&
      !state.sessionsPaginationError
  );
  // A long archive period can keep years of history recent. Bound the automatic loads, as for
  // groups, so the list never scans the whole catalog, or retries an incomplete page forever.
  let archivePreloads = 0;
  createEffect(
    () =>
      [
        sessionHistoryDirectory(),
        sessionHistoryScope(),
        state.sessionList.archiveAfterDays,
      ] as const,
    () => {
      archivePreloads = 0;
    }
  );
  createEffect(shouldPreloadArchive, (shouldPreload) => {
    if (!shouldPreload || archivePreloads >= MAX_SESSION_LIST_PRELOADS) return;
    archivePreloads += 1;
    void loadMoreSessions();
  });
  const directSessions = createMemo(() => {
    if (props.subagentParentId) return arrangedSubagentSessions().sessions;
    if (props.sessionFilter) return filteredSessions();
    return [];
  });
  const baseVisibleSessions = createMemo(() => {
    if (props.subagentParentId || props.sessionFilter) return directSessions();
    if (groupingEnabled()) return openGroup()?.sessions ?? [];

    switch (expandedGroupedSection()) {
      case 'recent':
        return surfacedSessions();
      case 'archive':
        return overflowOtherSessions();
      case 'recycle-bin':
        return [];
      default:
        return surfacedSessions();
    }
  });
  const visibleSessions = createMemo(() => {
    if (shouldShowSearch() && trimmedSearchQuery()) return searchResultSessions();
    return baseVisibleSessions();
  });
  const activeNow = useSecondClock(
    () =>
      visible() &&
      visibleSessions().some((session) => sessionIndicators().runningIds.has(session.id))
  );

  const startPinnedSessionDrag = (event: DragEvent, sessionId: string) => {
    if (!event.dataTransfer) return;
    event.stopPropagation();
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData(PINNED_SESSION_DRAG_TYPE, sessionId);
    const handle = event.currentTarget;
    if (!(handle instanceof HTMLElement)) return;
    const row = handle.closest<HTMLElement>('.session-item');
    if (row) setHostDragImage(event.dataTransfer, row, 12, row.offsetHeight / 2);
    setDraggedPinnedSessionId(sessionId);
  };

  const dragOverPinnedSession = (event: DragEvent, targetSessionId: string) => {
    const sourceSessionId =
      draggedPinnedSessionId() || event.dataTransfer?.getData(PINNED_SESSION_DRAG_TYPE);
    if (!sourceSessionId || sourceSessionId === targetSessionId) return;
    if (!state.pinnedSessionIds.includes(targetSessionId)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    setDragOverPinnedSessionId(targetSessionId);
  };

  const dropPinnedSession = (event: DragEvent, targetSessionId: string) => {
    const sourceSessionId =
      draggedPinnedSessionId() || event.dataTransfer?.getData(PINNED_SESSION_DRAG_TYPE);
    if (!sourceSessionId) return;
    event.preventDefault();
    event.stopPropagation();
    setDraggedPinnedSessionId(null);
    setDragOverPinnedSessionId(null);
    void reorderPinnedSession(sourceSessionId, targetSessionId);
  };

  createEffect(
    () => new Set(visibleSessions().map((session) => session.id)),
    (ids) => updateRelevantDiffSummarySessions(diffSummaryOwner, ids)
  );
  onCleanup(() => updateRelevantDiffSummarySessions(diffSummaryOwner, null));

  createEffect(
    () => [props.sessionFilter, props.subagentParentId],
    () => {
      setActiveGroupedSection(null);
      setSearchQuery('');
      setFocusedIndex(-1);
    }
  );

  createEffect(
    () => [folderFilter(), selectedNestedFolder()] as const,
    () => {
      setActiveGroupedSection(null);
      setFocusedIndex(-1);
    }
  );

  // Another open folder has other nested folders. A scope change only hides the picker: the
  // scope reports Folder while it reloads for a new history folder.
  createEffect(
    sessionHistoryDirectory,
    () => {
      setNestedFolderFilter(null);
    },
    { defer: true }
  );

  createEffect(
    () => {
      const selected = folderFilter();
      const folders = state.editorContext.workspaceFolders ?? [];
      // With one folder left, the workspace picker is gone, so its exact filter must not linger.
      return (
        selected &&
        (folders.length <= 1 ||
          !folders.some((folder) => isSameWorkspacePath(folder.path, selected)))
      );
    },
    (missing) => {
      if (missing) setFolderFilter(null);
    }
  );

  createEffect(
    () => {
      const activeSection = activeGroupedSection();
      return activeSection && !availableGroupedSections().includes(activeSection);
    },
    (missing) => {
      if (missing) setActiveGroupedSection(null);
    }
  );

  createEffect(
    () => {
      const sessionId = sessionActions.sessionId();
      return sessionId && !visibleSessions().some((session) => session.id === sessionId);
    },
    (missing) => {
      if (missing) sessionActions.close();
    }
  );

  createEffect(
    () => visibleSessions().length,
    (length) => {
      setFocusedIndex((current) => {
        if (length === 0) return -1;
        if (current < 0) return current;
        return Math.min(current, length - 1);
      });
    }
  );

  const toggleGroupedSection = (section: SessionListGroupedSection) => {
    if (section === 'recent') {
      setActiveGroupedSection(null);
      return;
    }

    setActiveGroupedSection((current) => (current === section ? null : section));
  };

  const renderSessionItems = (
    sessions: () => typeof state.sessions,
    indexOffset = 0,
    separatePinnedSessions = false,
    reorderPinnedSessions = false
  ) => {
    const orderedSessions = createMemo(() => {
      const items = sessions();
      const frozenOrder = frozenSessionOrder();
      if (!frozenOrder) return items;
      const positions = new Map(frozenOrder.map((sessionId, index) => [sessionId, index]));
      return items.toSorted((a, b) => {
        const aPosition = positions.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const bPosition = positions.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return aPosition - bPosition;
      });
    });
    const sessionsById = createMemo(
      () => new Map(orderedSessions().map((session) => [session.id, session]))
    );
    const visiblePinnedSessionIds = createMemo(() =>
      orderedSessions()
        .filter((item) => state.pinnedSessionIds.includes(item.id))
        .map((item) => item.id)
    );

    return (
      <WindowedSessionItems
        ids={orderedSessions().map((session) => session.id)}
        focusedIndex={focusedIndex() - indexOffset}
        retainedIds={[sessionActions.sessionId(), draggedPinnedSessionId()]}
      >
        {(sessionId, index, observe) => {
          const session = () => sessionsById().get(sessionId)!;
          const diffSummary = createMemo(() => sessionDiffSummaryCache()[sessionId]);
          const canReorderPinned = () =>
            reorderPinnedSessions &&
            state.pinnedSessionIds.includes(sessionId) &&
            visiblePinnedSessionIds().length > 1;
          const startsUnpinnedGroup = () => {
            if (!separatePinnedSessions || index() === 0) return false;
            const previousSession = orderedSessions()[index() - 1];
            return (
              !state.pinnedSessionIds.includes(sessionId) &&
              !!previousSession &&
              state.pinnedSessionIds.includes(previousSession.id)
            );
          };
          return (
            <SessionListItem
              observe={observe}
              session={session()}
              subagentParentId={props.subagentParentId}
              summaryUpdated={sessionDiffSummaries.getRevision(sessionId, session())}
              diffSummary={diffSummary()?.stats ?? null}
              isSummaryLoading={
                diffSummary()?.status === 'loading' && diffSummary()?.stats === null
              }
              tokens={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.tokens ?? null)
              }
              durationMs={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.durationMs ?? null)
              }
              activeStartedAt={
                diffSummary()?.stats?.historyStatsUnavailable
                  ? null
                  : (diffSummary()?.stats?.activeStartedAt ?? null)
              }
              itemIndex={() => indexOffset + index()}
              focusedIndex={focusedIndex}
              setFocusedIndex={setFocusedIndex}
              actions={sessionActions}
              ageNow={ageNow}
              activeNow={activeNow}
              queuedMessageCount={queuedMessageCounts().get(sessionId) ?? 0}
              subagentCount={sessionIndicators().subagentCounts.get(sessionId) || 0}
              treeGuides={getTreeGuides(sessionId)}
              showWorkingMark={!activeOnly()}
              hasPermissionRequest={sessionIndicators().permissionIds.has(sessionId)}
              hasQuestionRequest={sessionIndicators().questionIds.has(sessionId)}
              isRunning={sessionIndicators().runningIds.has(sessionId)}
              isCompacting={sessionIndicators().compactingIds.has(sessionId)}
              isPending={sessionIndicators().pendingIds.has(sessionId)}
              isFailed={sessionIndicators().failedIds.has(sessionId)}
              needsAttention={sessionIndicators().attentionIds.has(sessionId)}
              isNewlyCompleted={sessionIndicators().newlyCompletedIds.has(sessionId)}
              isPinned={state.pinnedSessionIds.includes(sessionId)}
              canReorderPinned={canReorderPinned()}
              isDraggingPinned={draggedPinnedSessionId() === sessionId}
              isDragOverPinned={dragOverPinnedSessionId() === sessionId}
              startsUnpinnedGroup={startsUnpinnedGroup()}
              folderLabel={getSessionFolderLabel(session())}
              onHide={
                session().transfer &&
                !isSameWorkspacePath(session().directory, sessionHistoryDirectory())
                  ? async () => {
                      const directory = sessionHistoryDirectory();
                      const roots = directory
                        ? [directory]
                        : (state.editorContext.workspaceFolders ?? []).map((folder) => folder.path);
                      if (!roots.length) roots.push(session().transfer!.originDirectory);
                      try {
                        const hidden = await client.opencode.session.hideTransfer(sessionId, {
                          directory: directory ?? undefined,
                        });
                        if (!hidden) throw new Error('Could not hide the moved session');
                        const hideLink = (item: Session): Session => {
                          if (item.id !== sessionId || !item.transfer) return item;
                          return {
                            ...item,
                            transfer: {
                              ...item.transfer,
                              hidden:
                                item.transfer.hidden ||
                                !roots.some((root) => isSameWorkspacePath(root, item.directory)),
                              hiddenOrigins: [
                                ...new Set([
                                  ...(item.transfer.hiddenOrigins ?? []),
                                  ...roots.filter(
                                    (root) => !isSameWorkspacePath(root, item.directory)
                                  ),
                                ]),
                              ],
                            },
                          };
                        };
                        (() => {
                          setState(storePath('sessions', (items) => items.map(hideLink)));
                          setNativeSearchResults((results) => results?.map(hideLink) ?? null);
                        })();
                        await reloadSessions();
                      } catch (error) {
                        setError(error instanceof Error ? error.message : String(error));
                      }
                    }
                  : undefined
              }
              onTogglePinned={async () => {
                try {
                  const pinnedSessionIds = await client.opencode.session.setPinned(
                    sessionId,
                    !state.pinnedSessionIds.includes(sessionId),
                    { directory: session().directory }
                  );
                  setState(storePath('pinnedSessionIds', pinnedSessionIds));
                } catch (error) {
                  setError(error instanceof Error ? error.message : String(error));
                }
              }}
              onPinnedDragStart={(event) => startPinnedSessionDrag(event, sessionId)}
              onPinnedDragEnd={() => {
                setDraggedPinnedSessionId(null);
                setDragOverPinnedSessionId(null);
              }}
              onPinnedDragOver={(event) => dragOverPinnedSession(event, sessionId)}
              onPinnedDragLeave={() => {
                if (dragOverPinnedSessionId() === sessionId) setDragOverPinnedSessionId(null);
              }}
              onPinnedDrop={(event) => dropPinnedSession(event, sessionId)}
              onReorderPinned={(direction) => {
                const pinnedIds = visiblePinnedSessionIds();
                const pinnedIndex = pinnedIds.indexOf(sessionId);
                const targetSessionId = pinnedIds[pinnedIndex + direction];
                if (targetSessionId) void reorderPinnedSession(sessionId, targetSessionId);
              }}
              onOpenSubagents={props.onOpenSubagents}
            />
          );
        }}
      </WindowedSessionItems>
    );
  };

  const renderScrollableContent = () => (
    <div class="session-list-scroll">
      {renderSessionItems(visibleSessions)}
      <Show
        when={
          !trimmedSearchQuery() &&
          !props.subagentParentId &&
          (!props.sessionFilter || (activeOnly() && hasUnloadedActiveSessions()))
        }
      >
        <SessionListContinuation manual={activeOnly() || Boolean(selectedNestedFolder())} />
      </Show>
    </div>
  );

  const renderGroupedSection = (section: SessionListGroupedSection) => {
    const expanded = () => expandedGroupedSection() === section;

    switch (section) {
      case 'recent':
        return (
          <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
            <Show when={!expanded()}>
              <SessionListSectionHeader
                title="Recent"
                count={surfacedSessions().length}
                expanded={false}
                onToggle={() => toggleGroupedSection('recent')}
              />
            </Show>
            <Show when={expanded()}>
              <div class="session-list-scroll session-list-section-scroll">
                {renderSessionItems(surfacedSessions, 0, true, true)}
                {/* Until a loaded session is old enough for Archive, more recent ones may follow. */}
                <Show when={agedArchiveSessionCount() === 0}>
                  <SessionListContinuation manual />
                </Show>
              </div>
            </Show>
          </div>
        );
      case 'archive':
        return (
          <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
            <SessionListSectionHeader
              title="Archive"
              count={overflowOtherSessions().length}
              incomplete={state.sessionsHasMore}
              expanded={expanded()}
              onToggle={() => toggleGroupedSection('archive')}
            />
            <Show when={expanded()}>
              <div class="session-list-scroll session-list-section-scroll">
                {renderSessionItems(overflowOtherSessions)}
                {/* A nested folder may match few rows per page; load more only on request. */}
                <SessionListContinuation manual={Boolean(selectedNestedFolder())} />
              </div>
            </Show>
          </div>
        );
      case 'recycle-bin':
        return (
          <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
            <SessionListSectionHeader
              title="Recycle Bin"
              count={recycleBinEntries().length}
              expanded={expanded()}
              onToggle={() => toggleGroupedSection('recycle-bin')}
              // Empty removes every folder's entries, so it is unavailable while a nested folder
              // shows only some of them.
              onArchive={selectedNestedFolder() ? undefined : () => void emptyRecycleBin()}
              archiveLabel="Empty"
            />
            <Show when={expanded()}>
              <div class="session-list-scroll session-list-section-scroll">
                <For each={recycleBinEntries()}>
                  {(entry) => (
                    <RecycleBinListItem
                      entry={entry}
                      now={ageNow}
                      showFolder={
                        !folderFilter() && (state.editorContext.workspaceFolders?.length ?? 0) > 1
                      }
                    />
                  )}
                </For>
              </div>
            </Show>
          </div>
        );
    }
  };

  const renderGroupedSections = () => (
    <div class="session-list-sections">
      <For each={availableGroupedSections()}>{(section) => renderGroupedSection(section)}</For>
    </div>
  );

  const renderCustomGroups = () => (
    <div class="session-list-sections session-list-custom-groups">
      <For each={shownGroups().map((group) => group.id)}>
        {(id) => {
          const group = () => shownGroupsById().get(id);
          const expanded = () => openGroup()?.id === id;
          return (
            <div class={`session-list-section ${expanded() ? 'expanded' : ''}`}>
              <SessionListSectionHeader
                title={group()?.title ?? ''}
                count={group()?.sessions.length ?? 0}
                expanded={expanded()}
                onToggle={() => {
                  setFocusedIndex(-1);
                  setExpandedSessionGroup(expanded() ? null : id);
                }}
              />
              <Show when={expanded()}>
                <div class="session-list-scroll session-list-section-scroll">
                  {renderSessionItems(() => group()?.sessions ?? [])}
                </div>
              </Show>
            </div>
          );
        }}
      </For>
      <SessionListContinuation
        manual
        hasLocalGroups={shownGroups().length < sessionGroups().length}
        onMore={showMoreGroups}
      />
      <Show when={recycleBinEntries().length > 0}>{renderGroupedSection('recycle-bin')}</Show>
    </div>
  );

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      // Escape narrows nothing and opens no chat: it clears the search, then the chat window
      // handler clears a list filter. An open menu consumes it first.
      if (e.defaultPrevented || !searchQuery()) return;
      e.preventDefault();
      setSearchQuery('');
      return;
    }
    const sessions = visibleSessions();
    if (sessions.length === 0) return;

    const scrollFocusedIntoView = () => {
      queueMicrotask(() => {
        containerRef
          ?.querySelector<HTMLElement>('.session-item.keyboard-focus')
          ?.scrollIntoView({ block: 'nearest' });
      });
    };

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      setFocusedIndex((i) => {
        const next = i + 1;
        return next >= sessions.length ? 0 : next;
      });
      scrollFocusedIntoView();
      return;
    }

    if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      setFocusedIndex((i) => {
        const next = i - 1;
        return next < 0 ? sessions.length - 1 : next;
      });
      scrollFocusedIntoView();
      return;
    }

    if (e.key === 'Enter') {
      if (e.target instanceof Element && e.target.closest('button:not(.session-item-main)')) return;
      e.preventDefault();
      const idx = focusedIndex();
      if (idx >= 0 && idx < sessions.length) {
        const session = sessions[idx]!;
        openSessionEditor(
          session,
          sessionDiffSummaryCache()[session.id]?.stats ?? null,
          sessionEditorRoot(session.id, props.subagentParentId)
        );
      }
      return;
    }
  }

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const focusFrame = requestAnimationFrame(() => {
      if (hasPointerInteraction) return;
      if (shouldShowSearch()) {
        searchInputRef?.focus();
        return;
      }
      containerRef?.focus();
    });
    cleanups.push(() => cancelAnimationFrame(focusFrame));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    sessionSearchFocusKey,
    (key) => {
      if (key === 0) return;
      queueMicrotask(() => {
        if (shouldShowSearch()) searchInputRef?.focus();
      });
    },
    { defer: true }
  );

  const emptyMessage = () => {
    if (props.subagentParentId && isResolvingSubagents()) return 'Loading sub-agent sessions…';
    if (props.subagentParentId) return 'No sub-agent sessions';
    if (trimmedSearchQuery() && isSearchingAllSessions()) return 'Searching sessions…';
    const nestedFolder = selectedNestedFolder();
    if (trimmedSearchQuery() && nestedFolder && nativeSearchHasMore())
      return `No matching sessions in ${getDirectoryName(nestedFolder)} among the first ${SESSION_SEARCH_LIMIT} results. Refine the search.`;
    if (trimmedSearchQuery()) return 'No matching sessions';
    if (activeOnly()) return 'No active sessions';
    const label = getSessionListFilterLabel(props.sessionFilter ?? null);
    return label ? `No ${label.toLowerCase()} sessions` : 'No sessions yet';
  };
  const loadErrorMessage = () =>
    props.subagentParentId || props.sessionFilter || trimmedSearchQuery()
      ? null
      : (state.sessionsLoadError ?? state.recycleBinLoadError);
  const [isRetryingLoad, setIsRetryingLoad] = createSignal(false);
  const retryLoadSessions = async () => {
    if (isRetryingLoad()) return;
    setIsRetryingLoad(true);
    try {
      await reloadSessions();
    } finally {
      setIsRetryingLoad(false);
    }
  };
  const hasVisibleContent = createMemo(() => {
    if (trimmedSearchQuery()) return visibleSessions().length > 0;
    if (props.subagentParentId) return subagentSessions().length > 0;
    if (activeOnly())
      return (
        filteredSessions().length > 0 || (state.sessionsHasMore && hasUnloadedActiveSessions())
      );
    if (props.sessionFilter) return filteredSessions().length > 0;
    if (state.sessionsHasMore) return true;
    return visibleSessionsForList().length > 0 || recycleBinEntries().length > 0;
  });
  // An unsent draft is an active chat, so the Active filter lists it too.
  const showEditorDrafts = () =>
    (isDefaultGroupedView() || (activeOnly() && !trimmedSearchQuery())) &&
    state.editorDraftViewIds.length > 0;

  return (
    <div
      ref={(el) => {
        containerRef = el;
      }}
      class={`session-list-view ${showAllModelDetails() ? 'show-all-model-details' : ''}`.trim()}
      tabindex="-1"
      onPointerDown={() => {
        hasPointerInteraction = true;
      }}
      onKeyDown={handleKeydown}
    >
      <Show
        when={(state.editorContext.workspaceFolders?.length ?? 0) > 1}
        fallback={
          <Show when={nestedFolders().length > 0 ? nestedFolderRoot() : null} keyed>
            {(root) => (
              <SessionListWorkspaceSelector
                folders={nestedFolders()}
                allLabel={getDirectoryName(root)}
                allDescription={`${nestedFolders().length} nested ${nestedFolders().length === 1 ? 'folder' : 'folders'} with sessions`}
                selectedPath={selectedNestedFolder()}
                onSelect={setNestedFolderFilter}
              />
            )}
          </Show>
        }
      >
        <SessionListWorkspaceSelector
          folders={state.editorContext.workspaceFolders ?? []}
          allLabel="Workspace"
          selectedPath={folderFilter()}
          onSelect={(path) => {
            setFolderFilter(path);
            setManualWorkspaceSelection(path !== null);
            requestWorkspaceSelection(
              path && !isSameWorkspacePath(path, state.editorContext.workspacePath) ? path : null
            );
          }}
        />
      </Show>
      <Show when={shouldShowSearch()}>
        <div class="session-list-search">
          <input
            ref={(el) => {
              searchInputRef = el;
            }}
            type="text"

            class={[
              'session-list-search-input',
              {
                'session-list-search-input-with-scope':
                  searchQuery().length === 0 && Boolean(sessionHistoryDirectory()),
              },
            ]}
            value={searchQuery()}
            onInput={(e) => setSearchQuery(e.currentTarget.value)}
            onFocus={() => setFocusedIndex(-1)}
            placeholder="Search sessions"
            aria-label="Search sessions"
            spellcheck={false}
          />
          <Show when={sessionHistoryDirectory()} keyed>
            <SessionHistoryScopePicker
              scope={sessionHistoryScope()}
              isGit={sessionHistoryGit()}
              hidden={searchQuery().length > 0}
              onSelect={(scope) => void selectSessionHistoryScope(scope)}
            />
          </Show>
          <Show when={searchQuery().length > 0}>
            <button
              type="button"
              class="session-list-search-clear"
              onClick={() => {
                setSearchQuery('');
                searchInputRef?.focus();
              }}
              aria-label="Clear search"
              title="Clear search"
            >
              <UiIcon
                source={xmarkIcon}
                class="session-list-search-clear-icon"
                width={10}
                height={10}
              />
            </button>
          </Show>
        </div>
      </Show>
      <Show when={!props.sessionFilter && !props.subagentParentId && invalidTicketPattern()}>
        <span class="session-list-grouping-hint" role="status">
          Invalid ticket pattern. Showing the default list.
        </span>
      </Show>
      <div class="session-list-content">
        <Show when={showEditorDrafts()}>
          <div
            class="session-list-drafts"
            role="group"
            aria-label="Open drafts"
            onKeyDown={(event) => {
              // Session-list arrows and Enter address saved sessions, not these buttons.
              if (event.key === 'Enter' || event.key === 'ArrowDown' || event.key === 'ArrowUp')
                event.stopPropagation();
            }}
          >
            <For each={state.editorDraftViewIds}>
              {(viewId, index) => (
                <EditorDraftRow
                  viewId={viewId}
                  index={index()}
                  count={state.editorDraftViewIds.length}
                  onFocus={() => setFocusedIndex(-1)}
                />
              )}
            </For>
          </div>
        </Show>
        <Show
          when={hasVisibleContent()}
          fallback={
            <Show
              when={loadErrorMessage()}
              fallback={
                <Show when={!showEditorDrafts()}>
                  <div class="session-empty">{emptyMessage()}</div>
                </Show>
              }
            >
              {(message) => (
                <div class="session-empty session-load-error" role="alert">
                  <span>{message()}</span>
                  <button
                    type="button"
                    class="session-load-error-retry"
                    disabled={isRetryingLoad()}
                    onClick={() => void retryLoadSessions()}
                  >
                    {isRetryingLoad() ? 'Retrying…' : 'Retry'}
                  </button>
                </div>
              )}
            </Show>
          }
        >
          <Show
            when={groupingEnabled()}
            fallback={
              <Show when={isDefaultGroupedView()} fallback={renderScrollableContent()}>
                {renderGroupedSections()}
              </Show>
            }
          >
            {renderCustomGroups()}
          </Show>
        </Show>
      </div>
    </div>
  );
}

function SessionFolderIcon(props: { session: Session }) {
  return (
    <UiIcon
      source={
        props.session.isGitWorktree
          ? gitIcon
          : props.session.workspaceScope === 'workspace'
            ? folderSettingsIcon
            : folderIcon
      }
      class="session-item-folder-meta-icon"
      width={12}
      height={12}
      aria-label={props.session.isGitWorktree ? 'Git worktree' : undefined}
    />
  );
}

function RecycleBinListItem(props: {
  entry: RecycleBinEntry;
  now: () => number;
  showFolder: boolean;
}) {
  const [isConfirmingDelete, setIsConfirmingDelete] = createSignal(false);
  const title = () => normalizeSessionTitle(props.entry.root?.title || props.entry.rootID);
  const deletedAge = () => {
    const age = formatRelativeAge(props.entry.deletedAt, props.now());
    return age === 'now' ? 'just now' : `${age} ago`;
  };
  const expiry = () => {
    // The shared minute clock can predate a newly deleted entry.
    const remaining = props.entry.expiresAt - Math.max(props.now(), props.entry.deletedAt);
    if (remaining <= 0) return 'expired';
    if (remaining < 60_000) return 'expires in <1m';
    return `expires in ${formatDuration(Math.floor(remaining / 60_000) * 60_000)}`;
  };
  const childCount = () => {
    const sessions = Array.isArray(props.entry.sessions) ? props.entry.sessions : [];
    return Math.max(0, sessions.length - 1);
  };

  const confirmDelete = async () => {
    setIsConfirmingDelete(false);
    await deleteSessionPermanently(props.entry.rootID);
  };

  return (
    <div class="session-item recycle-bin-item">
      <div class="session-item-main recycle-bin-item-main">
        <span class="session-item-indicator-spacer" />
        <div class="session-item-content">
          <span class="session-item-title">{title() || 'Untitled'}</span>
          <span class="session-item-meta">
            <Show when={props.showFolder}>
              <span class="session-item-folder" title={props.entry.root.directory}>
                <SessionFolderIcon session={props.entry.root} />
                <span>
                  {props.entry.root.workspaceScope === 'workspace'
                    ? 'Workspace'
                    : getWorkspaceCompactLabel(
                        props.entry.root.directory,
                        state.editorContext.workspaceFolders ?? []
                      )}
                </span>
              </span>
              {' · '}
            </Show>
            Deleted {deletedAge()}
            <Show when={childCount() > 0}>
              {' '}
              · {childCount()} sub-agent{childCount() === 1 ? '' : 's'}
            </Show>
            {' · '}
            {expiry()}
          </span>
        </div>
      </div>
      <div class="session-item-trailing">
        <Show
          when={isConfirmingDelete()}
          fallback={
            <>
              <button
                type="button"
                class="session-item-subagents recycle-bin-restore"
                onClick={() => void restoreSession(props.entry.rootID)}
                title="Restore"
                aria-label="Restore"
              >
                Restore
              </button>
              <button
                type="button"
                class="session-item-archive recycle-bin-delete"
                onClick={() => setIsConfirmingDelete(true)}
                title="Delete permanently"
                aria-label="Delete permanently"
              >
                <UiIcon
                  source={trashIcon}
                  class="session-item-archive-icon"
                  width={14}
                  height={14}
                />
              </button>
            </>
          }
        >
          <>
            <button
              type="button"
              class="session-list-section-confirm"
              onClick={() => void confirmDelete()}
              title="Confirm permanent delete"
              aria-label="Confirm permanent delete"
            >
              Confirm
            </button>
            <button
              type="button"
              class="session-list-section-cancel"
              onClick={() => setIsConfirmingDelete(false)}
              title="Cancel delete"
              aria-label="Cancel delete"
            >
              Cancel
            </button>
          </>
        </Show>
      </div>
    </div>
  );
}

function SessionListItem(props: {
  observe: (element: HTMLElement) => void;
  session: (typeof state.sessions)[number];
  subagentParentId?: string | null;
  summaryUpdated: number;
  diffSummary: SessionDiffSummary | null;
  isSummaryLoading: boolean;
  tokens: number | null;
  durationMs: number | null;
  activeStartedAt: number | null;
  itemIndex: () => number;
  focusedIndex: () => number;
  setFocusedIndex: (index: number) => void;
  actions: SessionActionsState;
  ageNow: () => number;
  activeNow: () => number;
  queuedMessageCount: number;
  /** Sub-agent sessions under this row; the actions menu lists them when there are any. */
  subagentCount: number;
  /** Tree connector columns, one per nesting level; empty outside the sub-agent tree. */
  treeGuides: readonly SessionTreeGuide[];
  /** Marks active sessions; off in the Active filter, where every row is active. */
  showWorkingMark: boolean;
  hasPermissionRequest: boolean;
  hasQuestionRequest: boolean;
  isRunning: boolean;
  isCompacting: boolean;
  isPending: boolean;
  isFailed: boolean;
  needsAttention: boolean;
  isNewlyCompleted: boolean;
  isPinned: boolean;
  canReorderPinned: boolean;
  isDraggingPinned: boolean;
  isDragOverPinned: boolean;
  startsUnpinnedGroup: boolean;
  folderLabel: string | null;
  onTogglePinned: () => Promise<void>;
  onHide?: () => Promise<void>;
  onPinnedDragStart: (event: DragEvent) => void;
  onPinnedDragEnd: () => void;
  onPinnedDragOver: (event: DragEvent) => void;
  onPinnedDragLeave: () => void;
  onPinnedDrop: (event: DragEvent) => void;
  onReorderPinned: (direction: -1 | 1) => void;
  onOpenSubagents?: (parentSessionId: string) => void;
}) {
  let rowRef: HTMLDivElement | undefined;
  let sessionButtonRef: HTMLButtonElement | undefined;
  let actionsMenuRef: HTMLDivElement | undefined;
  let openedPointerId: number | null = null;
  let pointerClickTimer: ReturnType<typeof setTimeout> | undefined;
  const [shouldLoadSummary, setShouldLoadSummary] = createSignal(false);
  const isFocused = () => props.focusedIndex() === props.itemIndex();
  // The editor chat that receives new context.
  const isHighlighted = () => state.activeEditorSessionId === props.session.id;
  const showActions = () => props.actions.sessionId() === props.session.id;
  const status = () => state.sessionStatus[props.session.id];
  const backgroundServices = createMemo(() => {
    return sessionStore.getBackgroundServiceCount(props.session.id);
  });
  const hasUnreadCompletion = () => props.isNewlyCompleted;
  const hasUnreadFailure = () => props.isFailed && isSessionFailureUnread(props.session.id);
  const hasPendingInput = () =>
    props.hasPermissionRequest || props.hasQuestionRequest || props.needsAttention;
  const queuedMessageLabel = () =>
    `${props.queuedMessageCount} queued message${props.queuedMessageCount === 1 ? '' : 's'}`;
  const queuedMessageDescriptionId = createUniqueId();
  const contextUsageDescriptionId = createUniqueId();
  const ralphSummary = () => {
    const run = ralphStore.getRun(props.session.id);
    if (!run) return null;
    const unique = new Set<string>();
    for (const it of run.iterations) {
      for (const f of it.filesChanged) unique.add(f);
    }
    return { files: unique.size, iterations: run.iterations.length };
  };
  const summaryStats = () => props.diffSummary ?? getSessionSummaryStats(props.session);
  const sessionCost = () => {
    const summary = props.diffSummary;
    if (summary?.historyStatsUnavailable) return '';
    const breakdown = summary?.tokenBreakdown;
    if (!breakdown) return '';
    return formatTurnCost((breakdown.session.cost ?? 0) + (breakdown.subagents.cost ?? 0));
  };
  const isWorking = () => state.workingSessionIds.includes(props.session.id);
  // The percent replaces the age to show how full an active or running session's context is.
  const contextPercent = createMemo(() => {
    if (!state.sessionList.showContextUsageForActiveSessions) return null;
    // Rows from extra subagent pages are not in the shared indicators, so read their own status
    // directly; a tree lookup per row would scan the whole list on every update.
    const sessionStatus = state.sessionStatus[props.session.id]?.type;
    const running = props.isRunning || sessionStatus === 'busy' || sessionStatus === 'retry';
    if (!running && !isWorking()) return null;
    const summary = props.diffSummary;
    const context = summary?.historyStatsUnavailable ? undefined : summary?.context;
    if (!context) return null;
    return getModelContextWindow(context, context.used, state.providers)?.percent ?? null;
  });
  const workedDurationMs = () => {
    if (props.durationMs === null) return null;
    const activeDuration =
      props.isRunning && props.activeStartedAt !== null
        ? Math.max(0, props.activeNow() - props.activeStartedAt)
        : 0;
    return props.durationMs + activeDuration;
  };
  const modelDetails = createMemo(() => {
    const selectedModel = getSessionDisplayModel(props.session, props.diffSummary);
    const credentialID = props.diffSummary?.model?.credentialID;
    const model = selectedModel
      ? {
          providerID: selectedModel.providerID,
          id: selectedModel.modelID,
          variant: selectedModel.variant,
        }
      : null;
    if (!model) return null;
    const provider = state.providers.find((item) => item.id === model.providerID);
    const modelName = getModelDisplayName(
      model.providerID,
      model.id,
      provider?.models[model.id]?.name || model.id
    );
    const reasoningLabel = model.variant ? formatVariantLabel(model.variant) : 'Default';
    // Name the account only when the provider has several sign-ins to choose from.
    const credentials = provider?.credentials ?? [];
    const account =
      credentials.length > 1
        ? credentials.find((credential) => credential.id === credentialID)?.label
        : undefined;
    return {
      providerID: model.providerID,
      providerName: provider?.name || model.providerID,
      modelName,
      reasoningLabel,
      account,
    };
  });
  const indicatorKind = () =>
    getSessionStatusIndicatorKind({
      isFailed: hasUnreadFailure(),
      hasPendingInput: hasPendingInput(),
      isRunning: props.isRunning,
      isCompacting: props.isCompacting,
      isPending: props.isPending,
      isCompleted: hasUnreadCompletion(),
    });
  const isTodo = () => state.todoSessionIds.includes(props.session.id);
  const workingActionTitle = (label: string) => {
    const percent = contextPercent();
    const updated = `${label}\nUpdated ${new Date(props.session.time.updated).toLocaleString()}`;
    return percent === null ? updated : `${updated}\n${formatContextUsageTitle(percent)}`;
  };
  // Hover lets you close an active chat, or mark another one active, without opening its menu.
  const workingAction = () =>
    props.session.parentID ? null : isWorking() ? 'Close session' : 'Mark active';
  // A press that starts on the action and ends elsewhere in the row clicks the row itself.
  let workingActionPressed = false;
  const handleWorkingActionPointerDown = () => {
    workingActionPressed = true;
    window.addEventListener(
      'pointerup',
      () =>
        setTimeout(() => {
          workingActionPressed = false;
        }, 0),
      { capture: true, once: true }
    );
  };
  const toggleWorking = async () => {
    try {
      await setSessionWorking(props.session, !isWorking());
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  // Any other status mark says more, and the Active filter already implies this one.
  const showsWorkingMark = () => props.showWorkingMark && !props.session.parentID && isWorking();
  const goalStatus = () => sessionGoalStore.status(props.session.id);
  const goalLabel = () => {
    const goal = goalStatus();
    if (goal === 'complete') return 'Goal complete';
    return goal === 'paused' ? 'Goal paused' : 'Goal active';
  };
  // Pending rolls up from subagents, so a stuck process anywhere in the tree marks the row.
  const backgroundStuck = createMemo(() =>
    findStuckBackgroundReason(
      [props.session.id, ...getSessionTreeIds(props.session.id)],
      state.sessionStatus
    )
  );
  const indicatorTitle = (kind: SessionStatusIndicatorKind) => {
    const stuck = backgroundStuck();
    if (kind === 'pending' && stuck) return `Background process may be stuck: ${stuck}`;
    if (kind === 'attention') {
      if (props.hasPermissionRequest && props.hasQuestionRequest) return 'Attention needed';
      if (props.hasPermissionRequest) return 'Permission request pending';
    }
    return getSessionStatusIndicatorTitle(kind, { retrying: status()?.type === 'retry' });
  };
  const openActions = (event: MouseEvent) => {
    props.actions.open(props.session.id, event);
    queueMicrotask(() =>
      actionsMenuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()
    );
  };
  const openSession = () =>
    openSessionEditor(
      props.session,
      props.diffSummary,
      sessionEditorRoot(props.session.id, props.subagentParentId)
    );
  const handleRowClick = (event: MouseEvent) => {
    if (workingActionPressed) return;
    if (openedPointerId !== null) {
      openedPointerId = null;
      if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
      pointerClickTimer = undefined;
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const interactive = target.closest('button, a, input, textarea, select');
    if (interactive && !interactive.classList.contains('session-item-main')) return;
    openSession();
  };
  const handleRowPointerDown = (event: PointerEvent) => {
    if (event.button !== 0 || props.actions.sessionId()) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    const interactive = target.closest('button, a, input, textarea, select');
    if (interactive && !interactive.classList.contains('session-item-main')) return;
    const row = event.currentTarget;
    if (row instanceof HTMLElement) {
      try {
        row.setPointerCapture?.(event.pointerId);
      } catch {
        // Capture is best-effort; the pointer may already be released or inactive.
      }
    }
    if (event.pointerType === 'mouse') {
      event.preventDefault();
      openedPointerId = event.pointerId;
      openSession();
    }
  };
  const handleRowPointerUp = (event: PointerEvent) => {
    if (event.pointerId !== openedPointerId) return;
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
    pointerClickTimer = setTimeout(() => {
      openedPointerId = null;
      pointerClickTimer = undefined;
    }, 0);
  };
  const handleRowPointerCancel = (event: PointerEvent) => {
    if (event.pointerId !== openedPointerId) return;
    openedPointerId = null;
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
    pointerClickTimer = undefined;
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    if (!rowRef || globalThis.IntersectionObserver === undefined) {
      setShouldLoadSummary(true);
      return () => {
        for (const cleanup of cleanups.toReversed()) cleanup();
      };
    }

    cleanups.push(observeSessionSummary(rowRef, () => setShouldLoadSummary(true)));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(
    () =>
      shouldLoadSummary()
        ? {
            sessionId: props.session.id,
            directory: props.session.directory,
            updated: props.summaryUpdated,
            session: props.session,
          }
        : null,
    (request) => {
      if (request) enqueueDiffSummaryRequest(request);
    }
  );

  createEffect(
    () =>
      shouldLoadSummary() && !props.session.parentID && state.serverStatus.state === 'running'
        ? { sessionId: props.session.id, directory: props.session.directory }
        : null,
    (request) => {
      if (request) sessionGoalStore.request(request.sessionId, request.directory);
    }
  );

  onCleanup(() => {
    if (pointerClickTimer !== undefined) clearTimeout(pointerClickTimer);
  });

  createEffect(showActions, (open) => {
    if (!open) return;
    let dismissOnSessionClick = false;
    const closeIfOutside = (event: Event) => {
      const target = event.target;
      if (target instanceof Node && actionsMenuRef?.contains(target)) return;
      if (
        event.type === 'pointerdown' &&
        event instanceof PointerEvent &&
        event.button === 0 &&
        target instanceof Element &&
        target.closest('.session-item')
      ) {
        dismissOnSessionClick = true;
        return;
      }
      if (
        event.type === 'focusin' &&
        dismissOnSessionClick &&
        target instanceof Element &&
        target.closest('.session-item')
      ) {
        return;
      }
      dismissOnSessionClick = false;
      props.actions.close();
    };
    const dismissSessionClick = (event: MouseEvent) => {
      if (!dismissOnSessionClick) return;
      dismissOnSessionClick = false;
      const target = event.target;
      if (!(target instanceof Element) || !target.closest('.session-item')) return;
      event.preventDefault();
      event.stopPropagation();
      props.actions.close();
    };
    window.addEventListener('contextmenu', closeIfOutside, true);
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('focusin', closeIfOutside);
    window.addEventListener('click', dismissSessionClick, true);
    return () => {
      window.removeEventListener('contextmenu', closeIfOutside, true);
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('focusin', closeIfOutside);
      window.removeEventListener('click', dismissSessionClick, true);
    };
  });

  return (
    <div
      ref={(element) => {
        rowRef = element;
        props.observe(element);
      }}
      class={`session-item ${isHighlighted() ? 'active is-active-editor' : ''} ${props.isPinned ? 'is-pinned' : ''} ${props.isDraggingPinned ? 'is-dragging-pinned' : ''} ${props.isDragOverPinned ? 'is-drag-over-pinned' : ''} ${props.startsUnpinnedGroup ? 'starts-unpinned-group' : ''} ${showActions() ? 'is-context-selected' : ''} ${props.actions.sessionId() && !showActions() ? 'is-context-obscured' : ''} ${isFocused() ? 'keyboard-focus' : ''} ${modelDetails() ? 'has-model-details' : ''}`}
      data-session-id={props.session.id}
      data-tree-depth={props.treeGuides.length > 0 ? props.treeGuides.length : undefined}
      inert={props.actions.sessionId() ? true : undefined}
      onMouseMove={() => {
        if (!props.actions.sessionId()) props.setFocusedIndex(props.itemIndex());
      }}
      onMouseLeave={() => {
        if (!props.actions.sessionId()) props.setFocusedIndex(-1);
      }}
      onPointerDown={handleRowPointerDown}
      onPointerUp={handleRowPointerUp}
      onPointerCancel={handleRowPointerCancel}
      onContextMenu={openActions}
      onClick={handleRowClick}
      onDragEnter={props.onPinnedDragOver}
      onDragOver={props.onPinnedDragOver}
      onDragLeave={(event) => {
        if (
          event.relatedTarget instanceof Node &&
          event.currentTarget.contains(event.relatedTarget)
        ) {
          return;
        }
        props.onPinnedDragLeave();
      }}
      onDrop={props.onPinnedDrop}
    >
      <span
        class={[
          `session-item-leading ${indicatorKind() || isTodo() || showsWorkingMark() ? 'has-status' : ''}`,
          { 'can-reorder': props.canReorderPinned },
        ]}
      >
        <Show
          when={indicatorKind()}
          fallback={
            <Show
              when={isTodo()}
              fallback={
                <Show when={showsWorkingMark()}>
                  <span
                    class="session-item-indicator session-status-indicator is-working"
                    role="img"
                    title="Active"
                    aria-label="Active"
                  />
                </Show>
              }
            >
              <span
                class="session-item-indicator session-status-indicator is-todo"
                title="ToDo: the next prompt clears this mark"
                aria-label="ToDo"
              >
                <UiIcon source={squareIcon} width={12} height={12} />
              </span>
            </Show>
          }
        >
          {(kind) => (
            <span
              class={[
                `session-item-indicator session-status-indicator ${getSessionStatusIndicatorClass(kind())}`,
                { 'is-stuck': kind() === 'pending' && !!backgroundStuck() },
              ]}
              title={indicatorTitle(kind())}
              aria-label={indicatorTitle(kind())}
            >
              <Show when={kind() === 'pending'}>
                <UiIcon
                  source={backgroundStuck() ? warningCircleIcon : hourglassIcon}
                  width={12}
                  height={12}
                />
              </Show>
              <Show when={kind() === 'compacting'}>
                <UiIcon source={compressIcon} width={12} height={12} />
              </Show>
            </span>
          )}
        </Show>
        <Show when={props.canReorderPinned}>
          <button
            type="button"
            class="session-item-drag-handle"
            draggable="true"
            title="Drag to reorder pinned session"
            aria-label={`Reorder pinned session: ${normalizeSessionTitle(props.session.title) || 'Untitled'}`}
            onDragStart={props.onPinnedDragStart}
            onDragEnd={props.onPinnedDragEnd}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
              event.preventDefault();
              event.stopPropagation();
              props.onReorderPinned(event.key === 'ArrowUp' ? -1 : 1);
            }}
          >
            <svg width="8" height="12" viewBox="0 0 8 12" fill="currentColor" aria-hidden="true">
              <circle cx="2" cy="2" r="1" />
              <circle cx="6" cy="2" r="1" />
              <circle cx="2" cy="6" r="1" />
              <circle cx="6" cy="6" r="1" />
              <circle cx="2" cy="10" r="1" />
              <circle cx="6" cy="10" r="1" />
            </svg>
          </button>
        </Show>
      </span>
      <button
        ref={(element) => {
          sessionButtonRef = element;
        }}
        type="button"
        class="session-item-main"
        aria-current={isHighlighted() ? 'page' : undefined}
        aria-describedby={
          [
            props.queuedMessageCount > 0 ? queuedMessageDescriptionId : '',
            contextPercent() === null ? '' : contextUsageDescriptionId,
          ]
            .filter(Boolean)
            .join(' ') || undefined
        }
        onFocus={() => {
          if (!props.actions.sessionId()) props.setFocusedIndex(props.itemIndex());
        }}
      >
        <Show when={props.treeGuides.length > 0}>
          <span class="session-item-tree-guides" aria-hidden="true">
            {/* Deep branches keep their innermost columns so titles keep usable width. */}
            {props.treeGuides.slice(-MAX_SESSION_TREE_INDENT).map((guide) => (
              <span class={`session-item-tree-guide is-${guide}`} />
            ))}
          </span>
        </Show>
        <div class="session-item-content">
          <span class="session-item-title">
            <span class="session-item-title-text">
              {normalizeSessionTitle(props.session.title) || 'Untitled'}
            </span>
            <Show when={props.isPinned}>
              <span
                class="session-item-pinned-marker"
                title="Pinned session"
                aria-label="Pinned session"
              >
                <UiIcon source={pinIcon} class="session-item-pinned-icon" width={12} height={12} />
              </span>
            </Show>
            <Show when={modelDetails()}>
              {(details) => (
                <Show
                  when={getProviderIcon(details().providerID, details().providerName)}
                  fallback={
                    <span class="session-item-provider-name">{details().providerName}</span>
                  }
                >
                  {(icon) => (
                    <span
                      class="provider-icon session-item-provider-icon"
                      style={{ '--provider-icon-mask': `url("${icon()}")` }}
                      aria-hidden="true"
                    />
                  )}
                </Show>
              )}
            </Show>
          </span>
          <span
            class="session-item-meta session-item-stats-meta"
            // The account comes last and can be clipped; the visible line still names it.
            title={modelDetails()?.account ? `Account: ${modelDetails()?.account}` : undefined}
          >
            <Show when={props.folderLabel}>
              <span class="session-item-folder" title={props.session.directory}>
                <SessionFolderIcon session={props.session} />
                <span>{props.folderLabel}</span>
              </span>
              {' · '}
            </Show>
            <Show
              when={ralphSummary()}
              fallback={
                <Show
                  when={!props.isSummaryLoading}
                  fallback={
                    <span
                      class="session-item-meta-skeleton"
                      role="status"
                      aria-label="Loading session statistics"
                    />
                  }
                >
                  <Show when={summaryStats()}>
                    {(summary) => (
                      <Show when={!summary().filesTruncated} fallback={<>Large change set</>}>
                        {summary().files} file
                        {summary().files !== 1 ? 's' : ''}
                        {' · '}
                        <span class="diff-lines-added">
                          +{formatEditCount(summary().additions)}
                        </span>{' '}
                        <span class="diff-lines-removed">
                          -{formatEditCount(summary().deletions)}
                        </span>
                      </Show>
                    )}
                  </Show>
                </Show>
              }
            >
              {(summary) => (
                <>
                  {summary().files} file{summary().files !== 1 ? 's' : ''} changed
                  {' · '}
                  {summary().iterations} iteration{summary().iterations !== 1 ? 's' : ''}
                </>
              )}
            </Show>
            <Show when={props.tokens !== null}>
              {' · '}
              <span>{formatSessionTokens(props.tokens!)} tokens</span>
            </Show>
            <Show when={workedDurationMs()}>
              {(durationMs) => (
                <>
                  {' · '}
                  <span title={`${formatDuration(durationMs())} total time worked`}>
                    {formatDuration(durationMs())}
                  </span>
                </>
              )}
            </Show>
            <Show when={sessionCost()}>
              {(cost) => (
                <>
                  {' · '}
                  <span class="session-item-cost" title="Total cost including subagents">
                    ${cost()}
                  </span>
                </>
              )}
            </Show>
            <Show when={modelDetails()}>
              {(details) => (
                <span class="session-item-model-meta">
                  {' · '}
                  <FormattedModelName name={details().modelName} showFastTooltip={false} />
                  {` · ${details().reasoningLabel}`}
                  <Show when={details().account}>
                    {(account) => (
                      <span class="session-item-account" title={`Account: ${account()}`}>
                        {` · ${account()}`}
                      </span>
                    )}
                  </Show>
                </span>
              )}
            </Show>
          </span>
        </div>
      </button>
      <div class="session-item-trailing">
        <Show when={ralphStore.isRalphSession(props.session.id)}>
          <span class="session-item-ralph-tag" title="Ralph loop" aria-label="Ralph loop">
            Ralph
          </span>
        </Show>
        <Show when={goalStatus()}>
          {(goal) => (
            <span
              class={`session-item-queued-counter session-item-goal is-${goal()}`}
              data-goal-status={goal()}
              title={goalLabel()}
              aria-label={goalLabel()}
            >
              <UiIcon
                source={goal() === 'complete' ? clipboardCheckIcon : pasteClipboardIcon}
                class="session-item-queued-icon"
                width={16}
                height={16}
              />
            </span>
          )}
        </Show>
        <Show when={props.queuedMessageCount > 0}>
          <span
            id={queuedMessageDescriptionId}
            class="session-item-queued-counter"
            data-session-id={props.session.id}
            data-queued-message-count={props.queuedMessageCount}
            title={queuedMessageLabel()}
            aria-label={queuedMessageLabel()}
          >
            <UiIcon
              source={forwardMessageIcon}
              class="session-item-queued-icon"
              width={16}
              height={16}
            />
            <span class="session-item-queued-count">{props.queuedMessageCount}</span>
          </span>
        </Show>
        <Show when={backgroundServices() > 0}>
          <span
            class="session-item-subagents session-item-subagents-counter session-item-background-services"
            title={`${backgroundServices()} running background ${backgroundServices() === 1 ? 'service' : 'services'}`}
            aria-label={`${backgroundServices()} running background ${backgroundServices() === 1 ? 'service' : 'services'}`}
          >
            <UiIcon
              source={terminalIcon}
              class="session-item-subagents-icon"
              width={16}
              height={16}
            />
            <span class="session-item-subagents-count">{backgroundServices()}</span>
          </span>
        </Show>
        <span class="session-item-age-slot">
          <Show
            when={contextPercent()}
            fallback={
              <span
                class="session-item-age"
                title={new Date(props.session.time.updated).toLocaleString()}
              >
                {formatRelativeAge(props.session.time.updated, props.ageNow())}
              </span>
            }
          >
            {(percent) => (
              // Context usage replaces the age; the exact time stays in the tooltip.
              <>
                <span
                  class={`session-item-age has-context-usage ${getContextUsageTone(percent())}`.trim()}
                  title={`${new Date(props.session.time.updated).toLocaleString()}\n${formatContextUsageTitle(percent())}`}
                >
                  {Math.round(percent())}%
                </span>
                {/* The row button reads this; the bare percent says nothing about context. */}
                <span id={contextUsageDescriptionId} hidden>
                  {`${formatContextUsageTitle(percent())}, updated ${new Date(props.session.time.updated).toLocaleString()}`}
                </span>
              </>
            )}
          </Show>
          <Show when={workingAction()}>
            {(label) => (
              // The context menu keeps this action for the keyboard, so it skips Tab. The
              // tooltip keeps the exact time and context usage it covers.
              <button
                type="button"
                class="session-item-working-action"
                tabindex={-1}
                title={workingActionTitle(label())}
                aria-label={`${label()}: ${normalizeSessionTitle(props.session.title) || 'Untitled'}`}
                onPointerDown={handleWorkingActionPointerDown}
                onClick={() => {
                  // A click focuses the button, and Enter after arrow keys would press it again.
                  sessionButtonRef?.focus({ preventScroll: true });
                  void toggleWorking();
                }}
              >
                <Show
                  when={isWorking()}
                  fallback={<span class="session-item-working-dot" aria-hidden="true" />}
                >
                  <UiIcon source={xmarkIcon} width={12} height={12} />
                </Show>
              </button>
            )}
          </Show>
        </span>
      </div>
      <Show when={showActions()}>
        <SessionActionsMenu
          session={props.session}
          state={props.actions}
          isPinned={props.isPinned}
          editorRootSessionId={sessionEditorRoot(props.session.id, props.subagentParentId)}
          onOpen={() => openSession()}
          onShowSubagents={
            props.onOpenSubagents && props.subagentCount > 0
              ? () => props.onOpenSubagents?.(props.session.id)
              : undefined
          }
          inputIdPrefix="session-rename"
          onMenuRef={(element) => {
            actionsMenuRef = element;
          }}
          onEscape={() => sessionButtonRef?.focus()}
          onTogglePinned={() => props.onTogglePinned()}
          onDelete={(sessionId) => deleteSession(sessionId)}
          onHide={props.onHide}
        />
      </Show>
    </div>
  );
}

function formatSessionTokens(tokens: number): string {
  if (tokens < 1_000) return String(tokens);
  if (tokens < 10_000) return `${(tokens / 1_000).toFixed(1)}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`;
  return `${(tokens / 1_000_000).toFixed(1)}M`;
}

function rootSessionId(sessionId: string) {
  return getSessionTreeRootId(sessionId) || sessionId;
}

function readSessionIndicatorState(sessionId: string) {
  return {
    completedUnread: isSessionCompletedResponseUnread(sessionId),
    interruptedUnread: isSessionInterruptedResponseUnread(sessionId),
  };
}

export function deriveSessionIndicators(
  sessions: typeof state.sessions,
  pendingBackgroundIds: ReadonlySet<string> = new Set(),
  readState?: ReadonlyMap<string, ReturnType<typeof readSessionIndicatorState>>
): SessionIndicatorSets {
  const subagentCounts = new Map<string, number>();
  const failedSessionIds = new Set(state.failedSessionIds);
  const compactingSessionIds = new Set(state.compactingSessionIds);
  for (const session of sessions) {
    if (session.time.compacting) compactingSessionIds.add(session.id);
  }
  const editorSessionIds = new Set(state.editorSessionIds);
  const ralphChildToManager = new Map<string, string>();
  const ralphManagerManualStopIds = new Set<string>();
  const childSessionIdsByParent = new Map<string, string[]>();
  const permissionIds = new Set<string>();
  // Requests in other open folders arrive only as host indicators, not as permission prompts.
  for (const sessionId of [
    ...state.pendingPermissionSessionIds,
    ...state.permissions.map((permission) => permission.sessionID),
  ]) {
    permissionIds.add(sessionId);
    permissionIds.add(rootSessionId(sessionId));
  }
  const questionIds = new Set<string>();
  for (const sessionId of [
    ...state.pendingQuestionSessionIds,
    ...state.questions.map((question) => question.sessionID),
  ]) {
    questionIds.add(sessionId);
    questionIds.add(rootSessionId(sessionId));
  }
  const questionResponsePendingIds = new Set<string>();
  for (const sessionId of state.questionResponsePendingSessionIds) {
    questionResponsePendingIds.add(sessionId);
    questionResponsePendingIds.add(rootSessionId(sessionId));
  }
  const runningIds = new Set<string>();
  const compactingIds = new Set<string>();
  const pendingIds = new Set<string>();
  const activelyRunningIds = new Set<string>();
  const failedIds = new Set<string>();
  const attentionIds = new Set<string>();
  const newlyCompletedIds = new Set<string>();
  const descendantSubagentCountBySession = new Map<string, number>();
  const isManuallyStoppedRalphManager = (sessionId: string) =>
    ralphManagerManualStopIds.has(sessionId);
  const isFailed = (sessionId: string) => {
    if (isManuallyStoppedRalphManager(sessionId)) return false;
    if (hasActiveUsageLimit(sessionId)) return true;
    return (
      state.sessionStatus[sessionId]?.type !== 'busy' &&
      !compactingSessionIds.has(sessionId) &&
      failedSessionIds.has(sessionId)
    );
  };
  const isRunning = (sessionId: string, rootId: string) => {
    if (hasActiveUsageLimit(sessionId)) return false;
    if (permissionIds.has(rootId) || questionIds.has(rootId)) return false;
    if (questionResponsePendingIds.has(rootId)) return true;
    const ralphRun = ralphStore.getRun(rootId);
    if (ralphRun && ralphRun.status !== 'running') return false;
    const type = state.sessionStatus[sessionId]?.type;
    return (
      type === 'busy' ||
      type === 'retry' ||
      compactingSessionIds.has(sessionId) ||
      (sessionId === state.activeSessionId && isLoading())
    );
  };

  for (const run of ralphStore.getAllRuns()) {
    if (run.stopReason === 'manual_stop') {
      ralphManagerManualStopIds.add(run.config.managerSessionId);
    }
    for (const iteration of run.iterations) {
      if (iteration.childSessionId) {
        ralphChildToManager.set(iteration.childSessionId, run.config.managerSessionId);
      }
      for (const repairSessionId of iteration.repairSessionIds || []) {
        ralphChildToManager.set(repairSessionId, run.config.managerSessionId);
      }
    }
  }

  for (const session of sessions) {
    if (session.parentID) {
      const existingChildren = childSessionIdsByParent.get(session.parentID);
      if (existingChildren) existingChildren.push(session.id);
      else childSessionIdsByParent.set(session.parentID, [session.id]);
    }

    const sessionId = session.id;
    const displaySessionId = rootSessionId(sessionId);
    const failed = isFailed(sessionId);
    const hasPrompt = permissionIds.has(displaySessionId) || questionIds.has(displaySessionId);
    const needsAttention = !failed && hasPrompt;
    const running = !needsAttention && isRunning(sessionId, displaySessionId);

    if (failed) {
      if (!isManuallyStoppedRalphManager(displaySessionId)) {
        failedIds.add(displaySessionId);
      }
      failedIds.add(sessionId);
      const managerSessionId = ralphChildToManager.get(sessionId);
      if (managerSessionId && !ralphManagerManualStopIds.has(managerSessionId)) {
        failedIds.add(managerSessionId);
      }
      continue;
    }
    const sessionReadState = readState?.get(sessionId);
    if (
      (sessionReadState?.interruptedUnread ?? isSessionInterruptedResponseUnread(sessionId)) &&
      !running &&
      !needsAttention
    )
      continue;
    if (needsAttention) {
      attentionIds.add(displaySessionId);
      attentionIds.add(sessionId);
      continue;
    }
    if (running) {
      runningIds.add(displaySessionId);
      runningIds.add(sessionId);
      const compacting = compactingSessionIds.has(sessionId);
      if (compacting) {
        compactingIds.add(displaySessionId);
        compactingIds.add(sessionId);
      }
      const targetIds =
        !compacting && pendingBackgroundIds.has(sessionId) ? pendingIds : activelyRunningIds;
      targetIds.add(displaySessionId);
      targetIds.add(sessionId);
      const managerSessionId = ralphChildToManager.get(sessionId);
      if (managerSessionId && !failedIds.has(managerSessionId)) {
        runningIds.add(managerSessionId);
        if (compacting) compactingIds.add(managerSessionId);
        targetIds.add(managerSessionId);
      }
      continue;
    }
    if (editorSessionIds.has(displaySessionId)) continue;
    // Plan replies are ordinary completed replies.
    if (!(sessionReadState?.completedUnread ?? isSessionCompletedResponseUnread(sessionId))) {
      continue;
    }
    newlyCompletedIds.add(sessionId);
  }

  for (const id of failedIds) newlyCompletedIds.delete(id);
  for (const id of compactingIds) newlyCompletedIds.delete(id);
  for (const id of pendingIds) {
    if (activelyRunningIds.has(id) || failedIds.has(id) || attentionIds.has(id))
      pendingIds.delete(id);
  }

  const countDescendants = (sessionId: string): number => {
    const cachedCount = descendantSubagentCountBySession.get(sessionId);
    if (cachedCount !== undefined) return cachedCount;

    const visiting = new Set<string>();
    const stack: Array<{ expanded: boolean; sessionId: string }> = [{ expanded: false, sessionId }];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (descendantSubagentCountBySession.has(current.sessionId)) continue;
      if (current.expanded) {
        visiting.delete(current.sessionId);
        let count = 0;
        for (const childId of childSessionIdsByParent.get(current.sessionId) || []) {
          const childCount = descendantSubagentCountBySession.get(childId);
          if (childCount !== undefined && childId !== current.sessionId) {
            count += 1 + childCount;
          }
        }
        descendantSubagentCountBySession.set(current.sessionId, count);
        continue;
      }

      visiting.add(current.sessionId);
      stack.push({ expanded: true, sessionId: current.sessionId });
      const children = childSessionIdsByParent.get(current.sessionId) || [];
      for (let index = children.length - 1; index >= 0; index -= 1) {
        const childId = children[index]!;
        if (
          childId === current.sessionId ||
          visiting.has(childId) ||
          descendantSubagentCountBySession.has(childId)
        ) {
          continue;
        }
        stack.push({ expanded: false, sessionId: childId });
      }
    }
    return descendantSubagentCountBySession.get(sessionId) ?? 0;
  };

  for (const session of sessions) {
    const count = countDescendants(session.id);
    if (count > 0) {
      subagentCounts.set(session.id, count);
    }
  }

  return {
    subagentCounts,
    permissionIds,
    questionIds,
    runningIds,
    compactingIds,
    pendingIds,
    failedIds,
    attentionIds,
    newlyCompletedIds,
  };
}

export function isFailedSession(sessionId: string) {
  const ralphRun = ralphStore.getRun(sessionId);
  if (ralphRun?.stopReason === 'manual_stop') return false;
  if (hasActiveUsageLimit(sessionId)) return true;
  return (
    state.sessionStatus[sessionId]?.type !== 'busy' &&
    !isSessionCompacting(sessionId) &&
    state.failedSessionIds.includes(sessionId)
  );
}

export function isRunningSession(sessionId: string, compacting = isSessionCompacting(sessionId)) {
  if (hasActiveUsageLimit(sessionId)) return false;
  if (isSessionAwaitingInput(sessionId)) return false;
  const ralphRun = ralphStore.getRun(getSessionTreeRootId(sessionId) || sessionId);
  if (ralphRun && ralphRun.status !== 'running') return false;
  const type = state.sessionStatus[sessionId]?.type;
  return type === 'busy' || type === 'retry' || compacting;
}

export function isPrimarySession(session: (typeof state.sessions)[number]) {
  return !session.parentID;
}

/** A New Chat Editor draft. Closing it discards the unsent chat, which has no history. */
function EditorDraftRow(props: {
  viewId: string;
  index: number;
  /** Open drafts; a number tells drafts apart only when there are several. */
  count: number;
  onFocus: () => void;
}) {
  const [menuAt, setMenuAt] = createSignal<{ x: number; y: number } | null>(null);
  const active = () => state.activeEditorDraftViewId === props.viewId;
  const title = () => (props.count > 1 ? `New session ${props.index + 1}` : 'New session');
  let menuRef: HTMLDivElement | undefined;
  let rowRef: HTMLButtonElement | undefined;
  // A press that starts on the close button and ends elsewhere in the row must not open the draft.
  let closePressed = false;

  createEffect(menuAt, (at) => {
    if (!at) return;
    // Keep Escape inside the menu instead of leaving the session list.
    menuRef?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const closeIfOutside = (event: Event) => {
      if (event.target instanceof Node && menuRef?.contains(event.target)) return;
      setMenuAt(null);
    };
    window.addEventListener('pointerdown', closeIfOutside, true);
    window.addEventListener('contextmenu', closeIfOutside, true);
    // Keep the menu inside the window, as session menus do near the edges.
    const menu = menuRef;
    const stopPositioning = menu
      ? observePopupViewport(menu, () => placeMenuAtPoint(menu, at))
      : undefined;
    return () => {
      stopPositioning?.();
      window.removeEventListener('pointerdown', closeIfOutside, true);
      window.removeEventListener('contextmenu', closeIfOutside, true);
    };
  });

  return (
    <>
      {/* Mirror a session row: status column, title button, and the hover close action. */}
      <div
        class={['session-item', { 'is-active-editor': active() }]}
        onClick={(event) => {
          if (
            closePressed ||
            (event.target instanceof Element &&
              event.target.closest('.session-item-working-action'))
          )
            return;
          postMessage({ type: 'chat/reveal-draft', payload: { viewId: props.viewId } });
        }}
        onContextMenu={(event) => {
          event.preventDefault();
          setMenuAt({ x: event.clientX, y: event.clientY });
        }}
      >
        <span class="session-item-leading" aria-hidden="true" />
        <button
          ref={(element) => {
            rowRef = element;
          }}
          type="button"
          class="session-item-main"
          aria-current={active() ? 'page' : undefined}
          onFocus={() => props.onFocus()}
        >
          <span class="session-item-content">
            <span class="session-item-title">
              <span class="session-item-title-text">{title()}</span>
            </span>
          </span>
        </button>
        <div class="session-item-trailing">
          <span class="session-item-age-slot">
            {/* The row menu keeps Close session for the keyboard, so this skips Tab. */}
            <button
              type="button"
              class="session-item-working-action"
              tabindex={-1}
              title="Close session"
              aria-label={`Close session: ${title()}`}
              onPointerDown={() => {
                closePressed = true;
                window.addEventListener(
                  'pointerup',
                  () =>
                    setTimeout(() => {
                      closePressed = false;
                    }, 0),
                  { capture: true, once: true }
                );
              }}
              onClick={() =>
                postMessage({ type: 'chat/close-draft', payload: { viewId: props.viewId } })
              }
            >
              <UiIcon source={xmarkIcon} width={12} height={12} />
            </button>
          </span>
        </div>
      </div>
      <Show when={menuAt()}>
        {(at) => (
          <Portal>
            <div
              ref={(element) => {
                menuRef = element;
              }}
              class="session-item-actions-menu"
              role="menu"
              aria-label="Draft actions"
              style={{ left: `${at().x}px`, top: `${at().y}px` }}
              onKeyDown={(event) => {
                if (event.key !== 'Escape') return;
                event.preventDefault();
                event.stopPropagation();
                setMenuAt(null);
                rowRef?.focus();
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuAt(null);
                  postMessage({ type: 'chat/close-draft', payload: { viewId: props.viewId } });
                }}
              >
                Close session
              </button>
            </div>
          </Portal>
        )}
      </Show>
    </>
  );
}
