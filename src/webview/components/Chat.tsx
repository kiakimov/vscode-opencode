import {
  Show,
  createSignal,
  onSettled,
  onCleanup,
  createEffect,
  createMemo,
  untrack,
} from 'solid-js';
import {
  connectionInitialized,
  getVisibleProviders,
  state,
  setSessionListCovered,
  showModels,
  openAttentionSessionsKey,
  openCompletedSessionsKey,
  sessionSearchFocusKey,
  isLoading,
  isSessionAwaitingInput,
  isActiveSessionWorking,
  publishSessionReads,
  getSessionTreeRootId,
  persistLastOpenedView,
  setShowModels,
  showPermissionSettings,
  setShowPermissionSettings,
  showSkillSettings,
  setShowSkillSettings,
  showMcpSettings,
  setShowMcpSettings,
  showPluginSettings,
  setShowPluginSettings,
  requestComposerFocus,
} from '../lib/state';
import { selectSession, refreshRoutingState } from '../hooks/useOpenCode';
import { normalizeSessionTitle } from '../../shared/session-title';
import { ChatWorkspace } from './chat/ChatWorkspace';
import { ConnectionSetup, type ConnectionChoice } from './ConnectionSetup';
import { createProviderSetupPrompt } from './chat/provider-setup-prompt';
import { ralphStore } from '../lib/stores/ralph-store';
import { newChatDirectory, newChatOpened } from '../lib/new-chat-draft';
import { shouldHideEmptySessionFromList } from '../lib/empty-session';
import {
  createStableSessionIndicators,
  sameSessionIndicators,
  deriveSessionIndicators,
  getRecentSessions,
  getRecycleBinSessionIds,
  getPrimarySessionsForFilter,
  getSessionListFilterLabel,
  groupSessions,
  isPrimarySession,
  isRunningSession,
  isSessionFailureUnread,
  shouldShowSessionHeaderBadge,
} from './chat/SessionListView';
import {
  type SessionListFilter,
  EMPTY_SESSION_HISTORY,
  canNavigateSessionHistory,
  navigateSessionHistory,
  recordSessionHistory,
  removeFromSessionHistory,
  type SessionHistoryDirection,
  type SessionHistoryState,
  type SessionHistoryView,
} from '../lib/session-history';
import {
  onMessage,
  onSlowApiRequestsChange,
  postMessage,
  type SlowApiRequest,
} from '../lib/bridge';
import { sortSessionsForDisplay } from '../lib/session-order';
import {
  consumeProviderConnectionRequest,
  providerConnectionRequest,
  requestProviderConnection,
} from '../lib/provider-connection-state';
import { client, serverEvents } from '../lib/client';
import { createPendingBackgroundSessionIds } from '../lib/background-session-status';
import type { Provider, Session } from '../types';
import {
  clearDirectSessionReturn,
  clearDirectSessionReturnUnless,
  getDirectSessionReturnId,
} from '../lib/session-navigation';
import { asRecord, isString } from '../../shared/type-utils';
import { ProviderConnectionDialog } from './ProviderConnectionDialog';
import { BackgroundProcessDialog } from './BackgroundProcessDialog';
import { SideQuestionDialog } from './SideQuestionDialog';
import { sideQuestionView, closeSideQuestion } from './chat/side-question';
import { backgroundProcessView, closeBackgroundProcessView } from '../lib/background-process-view';
import {
  clearSubagentSessionsRequest,
  subagentSessionsRequest,
} from '../lib/subagent-sessions-view';
import { readWebviewInstanceContext } from '../lib/state-stored-values';
import { clearSetupChatRequest, setupChatRequest } from '../lib/setup-chat-request';
import { startSetupSession } from '../lib/session-setup';
import { isSessionTransferHidden } from '../lib/session-transfer';
import type { WebviewRoute } from '../../shared/protocol';

type HeaderSessionCounts = {
  running: number;
  attention: number;
  failed: number;
  completed: number;
};

type PublishedUnreadState = {
  kind: 'completed';
  unread: boolean;
  markerAt: number;
};

const RECONNECT_BANNER_SHOW_DELAY_MS = 10_000;
const RECONNECT_BANNER_MIN_VISIBLE_MS = 2000;
const SESSION_LIST_CLOCK_INTERVAL_MS = 60_000;

function isDirectlyRunningSession(session: Session, compactingSessionIds: ReadonlySet<string>) {
  return (
    isRunningSession(
      session.id,
      compactingSessionIds.has(session.id) || !!session.time.compacting
    ) ||
    (session.id === state.activeSessionId && isLoading())
  );
}

/**
 * Initial editor routes this document already restored. The chat shell remounts after a server
 * stop or error, and must not return the tab to the session it first opened.
 */
const reconciledInitialRoutes = new WeakSet<WebviewRoute>();
/** Initial session routes whose session loaded; a remounted chat must not report them unopened. */
const openedInitialRoutes = new WeakSet<WebviewRoute>();
/** New-chat generation when each initial route arrived; a later new chat replaces the route. */
const newChatBaselines = new WeakMap<WebviewRoute, number>();

export function Chat(props: { firstConnection?: boolean } = {}) {
  const webviewContext = readWebviewInstanceContext();
  const isEditorSurface = webviewContext?.surface === 'editor';
  const [providerConnectionData, setProviderConnectionData] = createSignal<{
    providers: Provider[];
    error: string;
    loading: boolean;
    providerID: string | null;
    methodID?: string;
  } | null>(null);

  createEffect(
    () => ({ request: providerConnectionRequest(), data: providerConnectionData() }),
    ({ request, data }) => {
      if (!request || data) return;
      untrack(() => consumeProviderConnectionRequest(request.id));
      const loadingState = {
        providers: [],
        error: '',
        loading: true,
        providerID: request.providerID,
        methodID: request.methodID,
      };
      setProviderConnectionData(loadingState);
      void client.config.providerCatalog().then(
        (catalog) => {
          if (providerConnectionData() !== loadingState) return;
          setProviderConnectionData({
            providers: catalog.all,
            error: '',
            loading: false,
            providerID: request.providerID,
            methodID: request.methodID,
          });
        },
        (error) => {
          if (providerConnectionData() !== loadingState) return;
          setProviderConnectionData({
            providers: [],
            error: error instanceof Error ? error.message : String(error),
            loading: false,
            providerID: request.providerID,
            methodID: request.methodID,
          });
        }
      );
    }
  );
  const [sessionFilter, setSessionFilter] = createSignal<SessionListFilter | null>(null);
  createEffect(
    () => {
      const view = backgroundProcessView();
      return !!view && view.sessionID !== state.activeSessionId;
    },
    (close) => {
      if (close) closeBackgroundProcessView();
    }
  );
  onCleanup(closeBackgroundProcessView);
  createEffect(
    () => {
      const view = sideQuestionView();
      if (!view) return false;
      const session = state.sessions.find((entry) => entry.id === view.sessionID);
      return (
        state.activeSessionId !== view.sessionID ||
        session?.directory !== view.directory ||
        state.serverStatus.state !== 'running' ||
        state.serverStatus.url !== view.serverURL
      );
    },
    (close) => {
      if (close) closeSideQuestion();
    }
  );
  onCleanup(closeSideQuestion);
  const [subagentParentId, setSubagentParentId] = createSignal<string | null>(null);
  const [showReconnectBanner, setShowReconnectBanner] = createSignal(false);
  const hasModel = (provider: Provider) =>
    Object.values(provider.models).some((model) => model.enabled !== false);
  const hasModels = createMemo(() => state.providers.some(hasModel));
  const [lookupFailed, setLookupFailed] = createSignal(false);
  const providerSetupNeeded = createProviderSetupPrompt({
    isReady: () =>
      connectionInitialized() &&
      state.serverStatus.state === 'running' &&
      !state.serverReconnecting &&
      state.providersLoaded,
    hasProviders: hasModels,
    refreshProviders: refreshRoutingState,
    onFailed: () => setLookupFailed(true),
  });
  const showProviderSetupBanner = () => providerSetupNeeded() && !showModels();
  const [setupRequested, setSetupRequested] = createSignal(false);
  const [setupDone, setSetupDone] = createSignal(false);
  const [choice, setChoice] = createSignal<ConnectionChoice>();
  const firstSetup = () =>
    props.firstConnection &&
    !setupDone() &&
    !isEditorSurface &&
    !state.lastSelectedModel &&
    !state.activeSessionId &&
    !state.sessions.length &&
    !state.serverReconnecting &&
    !showModels();
  const freeModel = createMemo(() => {
    if (!firstSetup() || !state.providersLoaded) return;
    const active = state.providers.filter(hasModel);
    if (active.length !== 1 || active[0]?.id !== 'opencode') return;
    const [provider] = getVisibleProviders(active);
    if (!provider?.freeModelIDs?.length) return;
    const id = provider.freeModelIDs.find(
      (candidate) => provider.models[candidate]?.enabled === true
    );
    return id ? provider.models[id] : undefined;
  });
  const showSetup = () => setupRequested() || !!freeModel() || (firstSetup() && !hasModels());
  const openProviderSetup = () => setSetupRequested(true);
  const closeSetup = () => {
    setSetupDone(true);
    setSetupRequested(false);
  };
  const connect = (value: ConnectionChoice) => {
    setChoice(value);
    if (value === 'chatgpt') requestProviderConnection('openai', 'chatgpt-browser');
    else requestProviderConnection();
  };
  // Child cleanups that abort a slow request update this list synchronously.
  const [slowApiRequests, setSlowApiRequests] = createSignal<readonly SlowApiRequest[]>([], {
    ownedWrite: true,
  });
  const [sessionListNow, setSessionListNow] = createSignal(Date.now());
  const pendingBackgroundIds = createPendingBackgroundSessionIds(() => state.sessionStatus);
  const rawSessionIndicators = createMemo(
    () => deriveSessionIndicators(state.sessions, pendingBackgroundIds()),
    { equals: sameSessionIndicators }
  );
  const sessionIndicators = createStableSessionIndicators(rawSessionIndicators);
  // Keep direct activity visible through the same settle window as completion,
  // without counting parents whose only activity comes from their subagents.
  const directSessionIndicators = createStableSessionIndicators(() => {
    const compactingSessionIds = new Set(state.compactingSessionIds);
    return {
      ...rawSessionIndicators(),
      runningIds: new Set(
        state.sessions
          .filter((session) => isDirectlyRunningSession(session, compactingSessionIds))
          .map((session) => session.id)
      ),
    };
  });
  const isStablyDirectlyRunningSession = (sessionId: string) =>
    directSessionIndicators().runningIds.has(sessionId);
  let publishedUnreadWorkspace: string | null = null;
  const publishedUnreadStates = new Map<string, PublishedUnreadState>();
  let publishedCommandState = '';
  createEffect(
    () => {
      const workspacePath = state.editorContext.workspacePath;
      // Publish from the settled indicators, and never while a session's turn is
      // still running (including the settle window between steps). Raw indicators
      // drop in and out of completed in the idle gaps of a stepping
      // turn, and mirroring those flaps to the host makes its attention state -
      // and the status bar item - flicker for the whole turn.
      const indicators = sessionIndicators();
      if (!workspacePath) return null;
      const updates: Array<{ sessionId: string; directory: string; next: PublishedUnreadState }> =
        [];
      for (const session of state.sessions) {
        if (!isPrimarySession(session)) continue;
        if (indicators.runningIds.has(session.id)) continue;
        const completedAt = state.completedSessionResponses[session.id];
        const seenAt = state.lastSeenSessions[session.id];
        // Plan replies are ordinary completed replies.
        let next: PublishedUnreadState;
        if (indicators.newlyCompletedIds.has(session.id) && completedAt !== undefined) {
          next = { kind: 'completed', unread: true, markerAt: completedAt };
        } else if (seenAt !== undefined && (completedAt === undefined || seenAt >= completedAt)) {
          next = { kind: 'completed', unread: false, markerAt: seenAt };
        } else {
          continue;
        }
        updates.push({ sessionId: session.id, directory: session.directory, next });
      }
      return { workspacePath, updates };
    },
    (publication) => {
      if (!publication) return;
      const { workspacePath, updates } = publication;
      if (publishedUnreadWorkspace !== workspacePath) {
        publishedUnreadWorkspace = workspacePath;
        publishedUnreadStates.clear();
      }
      const reads: { sessionId: string; seenAt: number }[] = [];
      for (const { sessionId, directory, next } of updates) {
        const previous = publishedUnreadStates.get(sessionId);
        if (
          previous?.kind === next.kind &&
          previous.unread === next.unread &&
          previous.markerAt === next.markerAt
        ) {
          continue;
        }
        publishedUnreadStates.set(sessionId, next);
        if (!next.unread) {
          // Explicit reads already reached the host through session-read-state/update.
          if (previous && next.markerAt >= previous.markerAt) continue;
          // Restored read markers go to the host in one batch instead of one write per session.
          reads.push({ sessionId, seenAt: next.markerAt });
          continue;
        }
        postMessage({
          type: 'session-unread-state/update',
          payload: {
            sessionId,
            directory,
            ...next,
          },
        });
      }
      publishSessionReads(reads);
    }
  );
  const recycleBinSessionIds = createMemo(() => getRecycleBinSessionIds(state.recycleBinEntries));
  const visibleSessions = createMemo(() => {
    const indicators = sessionIndicators();
    const directory =
      (state.editorContext.workspaceFolders?.length ?? 0) > 1
        ? null
        : (state.editorContext.workspacePath ?? state.editorContext.workspaceFolders?.[0]?.path);
    return state.sessions.filter(
      (session) =>
        !isSessionTransferHidden(session, directory) &&
        !recycleBinSessionIds().has(session.id) &&
        !shouldHideSessionFromList(session, indicators)
    );
  });
  const primarySessions = createMemo(() => visibleSessions().filter(isPrimarySession));
  const recentSessions = createMemo(() => {
    const indicators = sessionIndicators();
    return getRecentSessions(
      groupSessions(
        visibleSessions(),
        (sessionId) => indicators.runningIds.has(sessionId),
        (sessionId) => indicators.attentionIds.has(sessionId),
        (sessionId) => indicators.failedIds.has(sessionId),
        (session) => indicators.newlyCompletedIds.has(session.id),
        sessionListNow(),
        (sessionId) => state.pinnedSessionIds.includes(sessionId),
        state.pinnedSessionIds,
        state.sessionList.archiveAfterDays,
        (sessionId) => state.archivedSessionIds.includes(sessionId)
      )
    );
  });
  const sessionsById = createMemo(
    () => new Map(state.sessions.map((session) => [session.id, session]))
  );
  const activeSession = createMemo(() => {
    const sessionId = state.activeSessionId;
    return sessionId ? sessionsById().get(sessionId) || null : null;
  });
  const [sessionHistory, setSessionHistory] =
    createSignal<SessionHistoryState>(EMPTY_SESSION_HISTORY);
  const forgetSessionHistoryEntries = (sessionIds: Iterable<string>) => {
    setSessionHistory((history) => {
      let next = history;
      for (const sessionId of sessionIds) next = removeFromSessionHistory(next, sessionId);
      return next;
    });
  };
  createEffect(recycleBinSessionIds, (sessionIds) => forgetSessionHistoryEntries(sessionIds));
  onCleanup(
    serverEvents.on('session.deleted', (event) => {
      const sessionId = asRecord(asRecord(event.properties)?.info)?.id;
      if (isString(sessionId)) forgetSessionHistoryEntries([sessionId]);
    })
  );
  const isEventStreamDegraded = createMemo(
    () => state.serverStatus.state === 'running' && state.serverStatus.eventStream === 'degraded'
  );
  // The sidebar is the session list and never renders a chat; an editor tab is one chat.
  const shouldRenderWorkspace = () => isEditorSurface;
  // An editor tab has no session list, so its sends target the visible chat.
  createEffect(
    () => isEditorSurface,
    (covered) => setSessionListCovered(covered)
  );
  const sessionHistoryView = createMemo((): SessionHistoryView => {
    if (!isEditorSurface) {
      return { type: 'list', filter: sessionFilter(), subagentParentId: subagentParentId() };
    }
    // A cross-directory selection waits for activation before it becomes active.
    const sessionId = state.pendingSessionSelectionId ?? state.activeSessionId;
    if (!sessionId) return null;
    const directory = sessionsById().get(sessionId)?.directory;
    return directory ? { type: 'session', sessionId, directory } : { type: 'session', sessionId };
  });
  createEffect(sessionHistoryView, (view) => {
    if (view) setSessionHistory((history) => recordSessionHistory(history, view));
  });
  const getSessionHistoryOptions = () => ({ canShowList: !isEditorSurface });
  let reconnectBannerShowTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectBannerHideTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectBannerVisibleSince = 0;

  createEffect(
    () => {
      const activeSessionId = state.activeSessionId;
      const selectedModel = state.selectedModel;
      const modelPayload = selectedModel
        ? {
            providerID: selectedModel.providerID,
            modelID: selectedModel.modelID,
            variant: selectedModel.variant ? selectedModel.variant : undefined,
          }
        : null;
      const canSwitchSessions =
        shouldRenderWorkspace() &&
        !showModels() &&
        primarySessions().length >= 2 &&
        Boolean(
          activeSessionId && primarySessions().some((session) => session.id === activeSessionId)
        );
      return {
        canAbort: Boolean(activeSessionId) && isActiveSessionWorking(),
        canSwitchSessions,
        canNavigateBack: canNavigateSessionHistory(
          sessionHistory(),
          'back',
          sessionHistoryView(),
          getSessionHistoryOptions()
        ),
        canNavigateForward: canNavigateSessionHistory(
          sessionHistory(),
          'forward',
          sessionHistoryView(),
          getSessionHistoryOptions()
        ),
        model: modelPayload,
        modelVisible: shouldRenderWorkspace() && !showModels(),
        sessionId: activeSessionId,
      };
    },
    (payload) => {
      const key = JSON.stringify(payload);
      if (key === publishedCommandState) return;
      publishedCommandState = key;
      postMessage({ type: 'commands/state', payload });
    }
  );

  let preRestoreSessionId: string | null | undefined;
  const [restoreSettled, setRestoreSettled] = createSignal(false);
  // A tab opened for a session that never loads keeps that session's route, so the host does not
  // list it as an empty draft and opening the session again reuses this tab to retry. Only a
  // confirmed load counts: selection marks the session active before its history loads.
  const editorInitialRoute = webviewContext?.initialRoute;
  if (editorInitialRoute && !newChatBaselines.has(editorInitialRoute)) {
    newChatBaselines.set(editorInitialRoute, newChatOpened());
  }
  const [initialRouteOpened, setInitialRouteOpened] = createSignal(
    Boolean(editorInitialRoute && openedInitialRoutes.has(editorInitialRoute))
  );
  let unopenedRoute: Extract<WebviewRoute, { type: 'session' }> | null = null;
  const openInitialRoute = (route: Extract<WebviewRoute, { type: 'session' }>) =>
    (route.directory
      ? selectSession(route.sessionId, { directory: route.directory })
      : selectSession(route.sessionId)
    ).then((opened) => {
      if (!opened) return;
      openedInitialRoutes.add(route);
      setInitialRouteOpened(true);
    });
  createEffect(
    () => {
      if (!isEditorSurface || !connectionInitialized()) return null;
      const sessionId = state.activeSessionId;
      const initialRoute = webviewContext.initialRoute;
      const unopened =
        initialRoute.type === 'session' &&
        !initialRouteOpened() &&
        newChatOpened() === newChatBaselines.get(initialRoute) &&
        (!sessionId || sessionId === initialRoute.sessionId);
      const title = activeSession()?.title;
      const directory = sessionId ? activeSession()?.directory : newChatDirectory();
      const rootSessionId = sessionId ? getSessionTreeRootId(sessionId) || sessionId : undefined;
      const restorePending =
        initialRoute.type === 'session' &&
        initialRoute.sessionId !== sessionId &&
        !restoreSettled();
      return { sessionId, title, directory, rootSessionId, initialRoute, restorePending, unopened };
    },
    (route) => {
      if (!route) return;
      const { sessionId, title, directory, rootSessionId, initialRoute } = route;
      unopenedRoute = route.unopened && initialRoute.type === 'session' ? initialRoute : null;
      if (!reconciledInitialRoutes.has(initialRoute)) {
        reconciledInitialRoutes.add(initialRoute);
        if (initialRoute.type === 'session' && initialRoute.sessionId !== sessionId) {
          preRestoreSessionId = sessionId;
          void openInitialRoute(initialRoute).finally(() => setRestoreSettled(true));
          return;
        }
        // The chat already shows the session, as after a remount.
        if (initialRoute.type === 'session' && sessionId) {
          openedInitialRoutes.add(initialRoute);
          setInitialRouteOpened(true);
          return;
        }
      }
      // A selection can wait for directory activation. Don't serialize the old route in that gap.
      if (route.restorePending && preRestoreSessionId === sessionId) return;
      preRestoreSessionId = undefined;
      if (unopenedRoute) {
        const { type, sessionId: unopenedId, directory: unopenedDirectory } = unopenedRoute;
        const sessionRoute = unopenedDirectory
          ? { type, sessionId: unopenedId, directory: unopenedDirectory }
          : { type, sessionId: unopenedId };
        persistLastOpenedView(sessionRoute);
        postMessage({
          type: 'editor/route-changed',
          payload: {
            route: {
              ...sessionRoute,
              rootSessionId: unopenedRoute.rootSessionId,
              title: title ?? unopenedRoute.title,
            },
          },
        });
        return;
      }
      persistLastOpenedView(
        sessionId
          ? directory
            ? { type: 'session', sessionId, directory }
            : { type: 'session', sessionId }
          : { type: 'new-session', directory }
      );
      postMessage({
        type: 'editor/route-changed',
        payload: {
          route: sessionId
            ? { type: 'session', sessionId, directory, rootSessionId, title }
            : { type: 'new-session', directory },
        },
      });
    }
  );
  onCleanup(() => {
    postMessage({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null },
    });
  });

  const clearReconnectBannerShowTimer = () => {
    if (reconnectBannerShowTimer == null) return;
    clearTimeout(reconnectBannerShowTimer);
    reconnectBannerShowTimer = undefined;
  };

  const clearReconnectBannerHideTimer = () => {
    if (reconnectBannerHideTimer == null) return;
    clearTimeout(reconnectBannerHideTimer);
    reconnectBannerHideTimer = undefined;
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const unsubscribe = onSlowApiRequestsChange(setSlowApiRequests);
    cleanups.push(unsubscribe);

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const clock = setInterval(() => setSessionListNow(Date.now()), SESSION_LIST_CLOCK_INTERVAL_MS);
    cleanups.push(() => clearInterval(clock));

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  createEffect(isEventStreamDegraded, (isDegraded) => {
    if (isDegraded) {
      clearReconnectBannerHideTimer();
      if (untrack(showReconnectBanner) || reconnectBannerShowTimer != null) return;

      reconnectBannerShowTimer = setTimeout(() => {
        reconnectBannerShowTimer = undefined;
        reconnectBannerVisibleSince = Date.now();
        setShowReconnectBanner(true);
      }, RECONNECT_BANNER_SHOW_DELAY_MS);
      return;
    }

    clearReconnectBannerShowTimer();
    if (!untrack(showReconnectBanner)) return;

    const remainingVisibleMs =
      RECONNECT_BANNER_MIN_VISIBLE_MS - (Date.now() - reconnectBannerVisibleSince);
    if (remainingVisibleMs <= 0) {
      reconnectBannerVisibleSince = 0;
      setShowReconnectBanner(false);
      return;
    }

    if (reconnectBannerHideTimer != null) return;
    reconnectBannerHideTimer = setTimeout(() => {
      reconnectBannerHideTimer = undefined;
      reconnectBannerVisibleSince = 0;
      if (!isEventStreamDegraded()) setShowReconnectBanner(false);
    }, remainingVisibleMs);
  });

  createEffect(
    () => state.activeSessionId,
    (sessionId) => clearDirectSessionReturnUnless(sessionId)
  );

  createEffect(
    sessionSearchFocusKey,
    (key) => {
      if (key === 0) return;
      // Actions persist the current view state; the focus key alone decides when they run.
      untrack(() => {
        setSessionFilter(null);
        setSubagentParentId(null);
        setShowModels(false);
      });
    },
    { defer: true }
  );

  onCleanup(() => {
    clearReconnectBannerShowTimer();
    clearReconnectBannerHideTimer();
  });

  const headerSessionCounts = createMemo(() => {
    const indicators = sessionIndicators();
    return getHeaderSessionCounts(
      recentSessions(),
      // A session waiting for an answer counts under Needs attention only, also when its
      // question comes from another folder's host indicator.
      (sessionId) =>
        isStablyDirectlyRunningSession(sessionId) &&
        !indicators.pendingIds.has(sessionId) &&
        !indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.failedIds.has(sessionId) && isSessionFailureUnread(sessionId),
      (session) => indicators.newlyCompletedIds.has(session.id)
    );
  });
  const runningSessionsCount = () => headerSessionCounts().running;
  const pendingSessionCounts = createMemo(() => {
    const indicators = sessionIndicators();
    return getHeaderSessionCounts(
      recentSessions(),
      (sessionId) => indicators.pendingIds.has(sessionId),
      () => false,
      () => false,
      () => false
    );
  });
  const attentionSessionsCount = () => headerSessionCounts().attention;
  const failedSessionsCount = () => headerSessionCounts().failed;
  const completedSessionsCount = () => headerSessionCounts().completed;
  const primarySessionsCount = () => primarySessions().length;

  const openParentSession = async (parentSessionId: string) => {
    setSessionFilter(null);
    setSubagentParentId(null);
    await selectSession(parentSessionId);
  };

  // Header badges filter the session list; a row then opens the chat in an editor tab.
  const openSessionFilter = (filter: SessionListFilter) => {
    setSubagentParentId(null);
    if (filter === 'active') {
      setSessionFilter(sessionFilter() === 'active' ? null : 'active');
      return;
    }
    const indicators = sessionIndicators();
    const matchingSessions = getPrimarySessionsForFilter(
      recentSessions(),
      filter,
      filter === 'running'
        ? isStablyDirectlyRunningSession
        : (sessionId) => indicators.runningIds.has(sessionId),
      (sessionId) => indicators.attentionIds.has(sessionId),
      (sessionId) => indicators.failedIds.has(sessionId),
      (session) => indicators.newlyCompletedIds.has(session.id),
      (sessionId) => indicators.pendingIds.has(sessionId)
    );
    if (matchingSessions.length > 0) setSessionFilter(filter);
  };

  createEffect(
    openAttentionSessionsKey,
    () => {
      untrack(openAttentionSessionsFromCommand);
    },
    { defer: true }
  );

  createEffect(
    openCompletedSessionsKey,
    () => {
      untrack(openCompletedSessions);
    },
    { defer: true }
  );

  /**
   * Shows a session in this editor tab. A session whose tree another tab already shows opens
   * there instead: switching this tab to it would close one of the two tabs as a duplicate.
   */
  const showSessionInEditor = async (sessionId: string, directory?: string) => {
    const rootId = getSessionTreeRootId(sessionId) || sessionId;
    const currentId = state.activeSessionId;
    const currentRootId = currentId ? getSessionTreeRootId(currentId) || currentId : null;
    if (rootId !== currentRootId && state.openEditorSessionIds.includes(rootId)) {
      const session = sessionsById().get(sessionId);
      const target = directory ?? session?.directory;
      postMessage({
        type: 'session/open-in-editor',
        payload: target
          ? { sessionId, directory: target, rootSessionId: rootId, title: session?.title }
          : { sessionId, rootSessionId: rootId, title: session?.title },
      });
      return;
    }
    await (directory ? selectSession(sessionId, { directory }) : selectSession(sessionId));
  };

  /** Escape in an editor chat returns from a sub-agent, Ralph iteration, or jump to its origin. */
  const returnToParentSession = async () => {
    const sessionId = state.activeSessionId;
    const directReturnSessionId = getDirectSessionReturnId(sessionId);
    if (directReturnSessionId) {
      clearDirectSessionReturn();
      await showSessionInEditor(directReturnSessionId);
      return;
    }
    // Ralph owns its iteration and repair sessions, so return to the dashboard
    // before applying generic sub-agent navigation.
    const ralphParentId = ralphStore.findManagerSessionIdForChild(sessionId);
    if (ralphParentId && ralphParentId !== sessionId) {
      await showSessionInEditor(ralphParentId);
      return;
    }
    const parentSessionId = sessionId ? sessionsById().get(sessionId)?.parentID : null;
    if (parentSessionId) await selectSession(getSessionTreeRootId(sessionId) || parentSessionId);
  };

  const switchActiveSession = (direction: -1 | 1) => {
    if (!shouldRenderWorkspace() || showModels()) return;

    const activeSessionId = state.activeSessionId;
    if (!activeSessionId) return;

    const now = Date.now();
    const orderedSessions = sortSessionsForDisplay(primarySessions(), now, state.pinnedSessionIds);
    if (orderedSessions.length < 2) return;

    const activeIndex = orderedSessions.findIndex((session) => session.id === activeSessionId);
    if (activeIndex === -1) return;

    const nextIndex = (activeIndex + direction + orderedSessions.length) % orderedSessions.length;
    void showSessionInEditor(orderedSessions[nextIndex]!.id);
  };

  const navigateHistory = (direction: SessionHistoryDirection) => {
    const target = navigateSessionHistory(
      sessionHistory(),
      direction,
      sessionHistoryView(),
      getSessionHistoryOptions()
    );
    if (!target) return;
    // The view effect sees the entry at the new index and keeps forward entries.
    setSessionHistory(target.history);
    setShowModels(false);
    setShowPermissionSettings(false);
    setShowSkillSettings(false);
    setShowMcpSettings(false);
    setShowPluginSettings(false);
    const { entry } = target;
    if (entry.type === 'list') {
      setSessionFilter(entry.filter);
      setSubagentParentId(entry.subagentParentId);
      return;
    }
    // Returning from the list to the session it covered needs no reload.
    if (entry.sessionId === state.activeSessionId && !state.pendingSessionSelectionId) return;
    void showSessionInEditor(entry.sessionId, entry.directory);
  };

  onSettled(() => {
    const cleanups: Array<() => void> = [];

    const disposeBridge = onMessage((message) => {
      // Opening the session again targets this tab, so retry the load that failed before.
      if (message.type === 'command/highlight-session' && unopenedRoute) {
        void openInitialRoute(unopenedRoute);
        return;
      }
      if (message.type === 'command/navigate-history') {
        navigateHistory(message.payload.direction);
        return;
      }
      if (message.type === 'command/open-skill-settings') {
        setShowModels(false);
        setShowPermissionSettings(false);
        setShowMcpSettings(false);
        setShowPluginSettings(false);
        setShowSkillSettings(true);
        return;
      }
      if (message.type === 'command/open-mcp-settings') {
        setShowModels(false);
        setShowPermissionSettings(false);
        setShowSkillSettings(false);
        setShowPluginSettings(false);
        setShowMcpSettings(true);
        return;
      }
      if (message.type === 'command/open-plugin-settings') {
        setShowModels(false);
        setShowPermissionSettings(false);
        setShowSkillSettings(false);
        setShowMcpSettings(false);
        setShowPluginSettings(true);
        return;
      }
      if (message.type !== 'command/switch-session') return;
      switchActiveSession(message.payload.direction === 'previous' ? -1 : 1);
    });
    // Mouse side buttons report 3 (back) and 4 (forward). Suppress the frame's own
    // navigation on press so release only drives OpenCode history.
    const getMouseHistoryDirection = (event: MouseEvent): SessionHistoryDirection | null =>
      event.button === 3 ? 'back' : event.button === 4 ? 'forward' : null;
    const handleMouseDown = (event: MouseEvent) => {
      if (getMouseHistoryDirection(event)) event.preventDefault();
    };
    const handleMouseUp = (event: MouseEvent) => {
      const direction = getMouseHistoryDirection(event);
      if (!direction) return;
      event.preventDefault();
      navigateHistory(direction);
    };
    const handleKeydown = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey
      ) {
        return;
      }

      // Target handlers run before this window listener, while other window
      // handlers may run after it.
      const wasHandled = event.defaultPrevented;
      queueMicrotask(() => {
        if (
          wasHandled ||
          event.defaultPrevented ||
          // SAFETY: The surrounding shape or discriminator check establishes the KeyboardEvent contract used below.
          (event as KeyboardEvent & { openCodeHandled?: boolean }).openCodeHandled
        ) {
          return;
        }
        if (showMcpSettings()) {
          setShowMcpSettings(false);
          requestComposerFocus();
          return;
        }
        if (showSkillSettings()) {
          setShowSkillSettings(false);
          requestComposerFocus();
          return;
        }
        if (showPluginSettings()) {
          setShowPluginSettings(false);
          requestComposerFocus();
          return;
        }
        if (showPermissionSettings()) {
          setShowPermissionSettings(false);
          requestComposerFocus();
          return;
        }
        if (showModels()) {
          setShowModels(false);
          requestComposerFocus();
          return;
        }
        // The sidebar list only widens back to all sessions; an editor chat returns to its parent.
        if (!isEditorSurface) {
          if (sessionFilter() || subagentParentId()) clearSessionListView();
          return;
        }
        void returnToParentSession();
      });
    };

    window.addEventListener('keydown', handleKeydown);
    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mouseup', handleMouseUp);
    cleanups.push(() => {
      disposeBridge();
      window.removeEventListener('keydown', handleKeydown);
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('mouseup', handleMouseUp);
    });

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const openRunningSessions = () => {
    void openSessionFilter('running');
  };

  const openPendingSessions = () => {
    void openSessionFilter('pending');
  };

  const openAttentionSessions = () => {
    void openSessionFilter('attention');
  };

  const openAttentionSessionsFromCommand = () => {
    const attentionCount = getHeaderAttentionCount(recentSessions(), (sessionId) =>
      sessionIndicators().attentionIds.has(sessionId)
    );
    if (attentionCount > 0) {
      void openSessionFilter('attention');
      return;
    }
    if (failedSessionsCount() > 0) void openSessionFilter('failed');
  };

  const openFailedSessions = () => {
    void openSessionFilter('failed');
  };

  const openCompletedSessions = () => {
    void openSessionFilter('completed');
  };

  const openSubagentSessions = (parentSessionId: string) => {
    setSessionFilter(null);
    setSubagentParentId(parentSessionId);
  };

  createEffect(subagentSessionsRequest, (request) => {
    if (!request) return;
    clearSubagentSessionsRequest();
    untrack(() => {
      // Editor tabs have no session list, so open the named subagent instead.
      if (!isEditorSurface) openSubagentSessions(request.rootSessionID);
      else if (request.childSessionID) void selectSession(request.childSessionID);
    });
  });
  onCleanup(clearSubagentSessionsRequest);

  // The session list asked the host for this editor tab to start an installation chat.
  // The host sends it right after the tab loads, so wait for the connection before sending.
  createEffect(
    () => (connectionInitialized() ? setupChatRequest() : null),
    (request) => {
      if (!request || !isEditorSurface) return;
      clearSetupChatRequest();
      untrack(() => void startSetupSession(request.guide, request.request, request.model));
    }
  );
  onCleanup(clearSetupChatRequest);

  const managedSubagentParent = createMemo(() => {
    const parentId = activeSession()?.parentID;
    return parentId ? sessionsById().get(parentId) || null : null;
  });
  const managedSubagentParentTitle = createMemo(() => {
    const parent = managedSubagentParent();
    return parent ? normalizeSessionTitle(parent.title) || null : null;
  });
  const returnToManagedSubagentParent = () => {
    const parentId = activeSession()?.parentID;
    if (parentId) void openParentSession(parentId);
  };
  const clearSessionListView = () => {
    setSessionFilter(null);
    setSubagentParentId(null);
  };

  const activeSubagentParent = createMemo(() => {
    const parentId = subagentParentId();
    if (!parentId) return null;
    return sessionsById().get(parentId) || null;
  });
  const sessionListFilterLabel = createMemo(() => {
    const subagentParent = activeSubagentParent();
    if (subagentParent) {
      return `Sub-agents for ${normalizeSessionTitle(subagentParent.title) || 'Untitled'}`;
    }
    if (subagentParentId()) return 'Sub-agents';
    return getSessionListFilterLabel(sessionFilter());
  });
  const sessionListFilterPrefix = createMemo(() => (subagentParentId() ? 'Viewing:' : 'Filtered:'));
  const sessionListFilterTitle = createMemo(() => {
    const subagentParent = activeSubagentParent();
    if (subagentParent) {
      return `Sub-agents for ${normalizeSessionTitle(subagentParent.title) || 'Untitled'}`;
    }

    const label = sessionListFilterLabel();
    return label ? `Filtered by ${label}` : undefined;
  });
  const shouldShowHeaderBadge = (filter: SessionListFilter) =>
    shouldShowSessionHeaderBadge(sessionFilter(), filter);
  return (
    <>
      <Show
        when={!showSetup()}
        fallback={
          <ConnectionSetup
            freeModel={freeModel()}
            connect={connect}
            close={closeSetup}
            checking={!setupRequested() && !hasModels() && !providerSetupNeeded()}
            lookupFailed={lookupFailed() && !state.providersLoaded}
            retry={async () => {
              setLookupFailed(false);
              await refreshRoutingState();
              setLookupFailed(!state.providersLoaded);
            }}
          />
        }
      >
        <ChatWorkspace
          rawSessionIndicators={rawSessionIndicators()}
          shouldRenderWorkspace={shouldRenderWorkspace()}
          showModels={showModels()}
          showPermissionSettings={showPermissionSettings()}
          showSkillSettings={showSkillSettings()}
          showMcpSettings={showMcpSettings()}
          showPluginSettings={showPluginSettings()}
          showReconnectBanner={showReconnectBanner()}
          showProviderSetupBanner={showProviderSetupBanner()}
          onConnectProvider={openProviderSetup}
          slowApiRequests={slowApiRequests()}
          sessionFilter={sessionFilter()}
          subagentParentId={subagentParentId()}
          sessionListFilterLabel={sessionListFilterLabel()}
          sessionListFilterPrefix={sessionListFilterPrefix()}
          sessionListFilterTitle={sessionListFilterTitle()}
          primarySessionsCount={primarySessionsCount()}
          shouldShowFailedBadge={shouldShowHeaderBadge('failed')}
          shouldShowAttentionBadge={shouldShowHeaderBadge('attention')}
          shouldShowCompletedBadge={shouldShowHeaderBadge('completed')}
          shouldShowRunningBadge={shouldShowHeaderBadge('running')}
          shouldShowPendingBadge={shouldShowHeaderBadge('pending')}
          failedSessionsCount={failedSessionsCount()}
          attentionSessionsCount={attentionSessionsCount()}
          completedSessionsCount={completedSessionsCount()}
          runningSessionsCount={runningSessionsCount()}
          pendingSessionsCount={pendingSessionCounts().running}
          managedSubagentParentId={activeSession()?.parentID || null}
          managedSubagentParentTitle={managedSubagentParentTitle()}
          onClearSessionListView={clearSessionListView}
          onReturnToManagedSubagentParent={returnToManagedSubagentParent}
          onOpenSubagentSessions={openSubagentSessions}
          onOpenFailedSessions={openFailedSessions}
          onOpenAttentionSessions={openAttentionSessions}
          onOpenCompletedSessions={openCompletedSessions}
          onOpenRunningSessions={openRunningSessions}
          onOpenActiveSessions={() => openSessionFilter('active')}
          onOpenPendingSessions={openPendingSessions}
        />
      </Show>
      <Show when={backgroundProcessView()} keyed>
        {(view) => (
          <BackgroundProcessDialog
            sessionID={view.sessionID}
            directory={view.directory}
            processID={view.processID}
            onClose={closeBackgroundProcessView}
          />
        )}
      </Show>
      <Show when={sideQuestionView()} keyed>
        {(view) => (
          <SideQuestionDialog
            sessionID={view.sessionID}
            directory={view.directory}
            question={view.question}
            context={view.context}
            largestContext={view.largestContext}
            attachments={view.attachments}
            onClose={closeSideQuestion}
          />
        )}
      </Show>
      <Show when={providerConnectionData()}>
        {(data) => (
          <ProviderConnectionDialog
            catalogProviders={data().providers}
            providerLoadError={data().error}
            isLoadingProviders={data().loading}
            initialProviderID={data().providerID}
            initialMethodID={data().methodID}
            lockProvider={Boolean(data().providerID)}
            reauthentication={Boolean(data().providerID) && !choice()}
            setup={choice()}
            onConnected={choice() ? closeSetup : undefined}
            onRetry={() => {
              const { providerID, methodID } = data();
              setProviderConnectionData(null);
              requestProviderConnection(providerID ?? undefined, methodID);
            }}
            onClose={() => {
              setProviderConnectionData(null);
              setChoice(undefined);
            }}
          />
        )}
      </Show>
    </>
  );
}

export function getAttentionSessions(
  sessions: typeof state.sessions,
  isNeedingAttention: (sessionId: string) => boolean
) {
  return sessions.filter((session) => isNeedingAttention(session.id));
}

export function getHeaderAttentionCount(
  sessions: typeof state.sessions,
  isNeedingAttention: (sessionId: string) => boolean
) {
  return getAttentionSessions(sessions, isNeedingAttention).filter(isPrimarySession).length;
}

function shouldHideSessionFromList(
  session: (typeof state.sessions)[number],
  indicators: Pick<
    ReturnType<typeof deriveSessionIndicators>,
    'runningIds' | 'attentionIds' | 'failedIds'
  >
) {
  return shouldHideEmptySessionFromList(session, {
    isQueued: (sessionId) => state.queuedMessages.some((item) => item.sessionId === sessionId),
    isAwaitingInput: isSessionAwaitingInput,
    isRunning: (sessionId) => indicators.runningIds.has(sessionId),
    needsAttention: (sessionId) => indicators.attentionIds.has(sessionId),
    isFailed: (sessionId) => indicators.failedIds.has(sessionId),
    preserve:
      state.openEditorSessionIds.includes(session.id) || ralphStore.isRalphSession(session.id),
    statusType: state.sessionStatus[session.id]?.type,
  });
}

/** Counts the primary sessions behind each session list header badge. */
export function getHeaderSessionCounts(
  sessions: typeof state.sessions,
  isRunning: (sessionId: string) => boolean,
  isNeedingAttention: (sessionId: string) => boolean,
  isFailed: (sessionId: string) => boolean,
  isCompleted: (session: (typeof state.sessions)[number]) => boolean
): HeaderSessionCounts {
  const counts: HeaderSessionCounts = { running: 0, attention: 0, failed: 0, completed: 0 };

  for (const session of sessions) {
    if (!isPrimarySession(session)) continue;
    if (isFailed(session.id)) counts.failed += 1;
    if (isCompleted(session)) counts.completed += 1;
    if (isNeedingAttention(session.id)) counts.attention += 1;
    if (isRunning(session.id)) counts.running += 1;
  }

  return counts;
}
