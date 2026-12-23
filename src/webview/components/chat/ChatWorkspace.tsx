import { Show, Loading, createSignal, lazy, onSettled, untrack } from 'solid-js';
import { Portal } from '@solidjs/web';
import { MessageList } from '../MessageList';
import { ChatInput, type QuotaResetSection } from '../ChatInput';
import { SessionPickerHeader } from './ChatHeader';
import { WindowChatThemeToggle } from './WindowChatThemeToggle';
import { SessionListView } from './SessionListView';
import type { SessionIndicatorSets } from './SessionListView';
import type { SessionListFilter } from '../../lib/session-history';
import type { SlowApiRequest } from '../../lib/bridge';
import { onMessage } from '../../lib/bridge';
import { editingMessage, inlineEditMount } from '../../lib/message-edit-state';
import { MessageSnapshotsContext } from '../../lib/message-snapshots';
import { createRecordSnapshots } from '../../lib/record-snapshots';
import { ralphStore } from '../../lib/stores/ralph-store';
import {
  setShowMcpSettings,
  setShowModels,
  setShowPermissionSettings,
  setShowPluginSettings,
  setShowSkillSettings,
  state,
} from '../../lib/state';
import { ManagedSubagentFooter } from './ManagedSubagentFooter';
import { SettingsPanelBoundary } from './SettingsPanelBoundary';
import { BackgroundQueueDispatch } from '../chat-input/queue-dispatch';

const LazyRalphDashboard = lazy(() =>
  import('../ralph/RalphDashboard').then((module) => ({ default: module.RalphDashboard }))
);
const LazyModelsPanel = lazy(() =>
  import('../ModelsPanel').then((module) => ({ default: module.ModelsPanel }))
);
const LazyPermissionSettingsPanel = lazy(() =>
  import('../PermissionSettingsPanel').then((module) => ({
    default: module.PermissionSettingsPanel,
  }))
);
const LazySkillSettingsPanel = lazy(() =>
  import('../SkillSettingsPanel').then((module) => ({ default: module.SkillSettingsPanel }))
);
const LazyMcpSettingsPanel = lazy(() =>
  import('../McpSettingsPanel').then((module) => ({ default: module.McpSettingsPanel }))
);
const LazyPluginSettingsPanel = lazy(() =>
  import('../PluginSettingsPanel').then((module) => ({ default: module.PluginSettingsPanel }))
);

function activeRalphSessionId() {
  const id = state.activeSessionId;
  return id && ralphStore.isRalphSession(id) ? id : null;
}

// Hosts the single live ChatInput. While a message is being edited the
// composer DOM relocates into the edited message row (the Portal moves the
// existing nodes - component state is preserved); otherwise it sits in the
// bottom slot.
function ComposerHost(props: { onQuotaResetSection(section: QuotaResetSection | null): void }) {
  const [bottomMount, setBottomMount] = createSignal<HTMLElement | null>(null);
  const [parkingMount, setParkingMount] = createSignal<HTMLElement | null>(null);
  const mountTarget = () => {
    const inlineMount = inlineEditMount();
    if (inlineMount) return inlineMount;
    const editing = editingMessage();
    // Park only while an existing row is acquiring its inline slot. A failed
    // replacement can remove that row; keep its draft and Cancel control visible.
    const hasEditRow =
      editing &&
      state.messages.some(
        (entry) => entry.info.id === editing.messageId && entry.info.sessionID === editing.sessionId
      );
    return hasEditRow ? parkingMount() : bottomMount();
  };

  return (
    <>
      <div class="composer-bottom-slot" ref={setBottomMount} />
      <div hidden ref={setParkingMount} />
      <Show when={!!mountTarget()}>
        <Portal mount={mountTarget()!}>
          <ChatInput onQuotaResetSection={props.onQuotaResetSection} />
        </Portal>
      </Show>
    </>
  );
}

function Conversation(props: {
  managedParentId: string | null;
  parentTitle: string | null;
  onReturnToParent(): void;
}) {
  const [quotaResetSection, setQuotaResetSection] = createSignal<QuotaResetSection | null>(null);
  const snapshots = createRecordSnapshots(() => state.messages);
  return (
    <MessageSnapshotsContext value={snapshots}>
      <MessageList quotaResetSection={quotaResetSection()} />
      <Show
        when={props.managedParentId}
        fallback={<ComposerHost onQuotaResetSection={setQuotaResetSection} />}
      >
        <ManagedSubagentFooter
          parentTitle={props.parentTitle}
          onReturnToParent={props.onReturnToParent}
        />
      </Show>
    </MessageSnapshotsContext>
  );
}

/**
 * The sidebar shows the session list with its settings panels; an editor tab shows one chat.
 * The sidebar never renders a chat.
 */
export function ChatWorkspace(props: {
  rawSessionIndicators: SessionIndicatorSets;
  shouldRenderWorkspace: boolean;
  showModels: boolean;
  showPermissionSettings: boolean;
  showSkillSettings: boolean;
  showMcpSettings: boolean;
  showPluginSettings: boolean;
  showReconnectBanner: boolean;
  showProviderSetupBanner: boolean;
  onConnectProvider: () => void;
  slowApiRequests: readonly SlowApiRequest[];
  sessionFilter: SessionListFilter | null;
  subagentParentId: string | null;
  sessionListFilterLabel: string | null;
  sessionListFilterPrefix: string;
  sessionListFilterTitle?: string;
  primarySessionsCount: number;
  shouldShowFailedBadge: boolean;
  shouldShowAttentionBadge: boolean;
  shouldShowCompletedBadge: boolean;
  shouldShowRunningBadge: boolean;
  shouldShowPendingBadge: boolean;
  failedSessionsCount: number;
  attentionSessionsCount: number;
  completedSessionsCount: number;
  runningSessionsCount: number;
  pendingSessionsCount: number;
  managedSubagentParentId: string | null;
  managedSubagentParentTitle: string | null;
  onClearSessionListView: () => void;
  onReturnToManagedSubagentParent: () => void;
  onOpenSubagentSessions: (parentSessionId: string) => void;
  onOpenFailedSessions: () => void;
  onOpenAttentionSessions: () => void;
  onOpenCompletedSessions: () => void;
  onOpenRunningSessions: () => void;
  onOpenActiveSessions: () => void;
  onOpenPendingSessions: () => void;
}) {
  let chatContentRef: HTMLDivElement | undefined;
  const [visiblePrimarySessionsCount, setVisiblePrimarySessionsCount] = createSignal(
    untrack(() => props.primarySessionsCount)
  );
  const [markAllRead, setMarkAllRead] = createSignal<(() => void) | null>(null);
  const updateMarkAllRead = (action: (() => void) | null) => setMarkAllRead(() => action);
  const showActiveSessionCue = () => {
    if (!chatContentRef) return;
    chatContentRef.classList.remove('active-session-reselected');
    void chatContentRef.offsetWidth;
    chatContentRef.classList.add('active-session-reselected');
  };
  onSettled(() => {
    const cleanups: Array<() => void> = [];

    cleanups.push(
      onMessage((message) => {
        if (message.type === 'command/highlight-session') showActiveSessionCue();
      })
    );

    return () => {
      for (const cleanup of cleanups.toReversed()) cleanup();
    };
  });

  const mainShell = () => (
    <div
      ref={(element) => {
        chatContentRef = element;
      }}
      class="chat-main-shell"
      onAnimationEnd={(event) => {
        if (
          event.target === event.currentTarget &&
          event.animationName === 'active-session-reselected'
        ) {
          event.currentTarget.classList.remove('active-session-reselected');
        }
      }}
    >
      <div class="chat-main-column-shell">
        <Show
          when={activeRalphSessionId()}
          fallback={
            <Conversation
              managedParentId={props.managedSubagentParentId}
              parentTitle={props.managedSubagentParentTitle}
              onReturnToParent={props.onReturnToManagedSubagentParent}
            />
          }
        >
          {(sessionId) => (
            <Loading>
              <LazyRalphDashboard sessionId={sessionId()} />
            </Loading>
          )}
        </Show>
      </div>
    </div>
  );

  return (
    <div
      class={`interactive-session${props.showModels ? ' interactive-session-showing-models' : ''}${props.showMcpSettings || props.showSkillSettings || props.showPluginSettings ? ' interactive-session-showing-mcp-settings' : ''}`}
    >
      <WindowChatThemeToggle />
      <Show when={!props.shouldRenderWorkspace}>
        <div class="chat-header chat-header-session-picker">
          <div class="chat-header-inner">
            <SessionPickerHeader
              filterLabel={props.sessionListFilterLabel}
              filterPrefix={props.sessionListFilterPrefix}
              filterTitle={props.sessionListFilterTitle}
              primarySessionsCount={visiblePrimarySessionsCount()}
              showBackButton={!!props.subagentParentId}
              subagentParentId={props.subagentParentId}
              showFailedBadge={props.shouldShowFailedBadge}
              showAttentionBadge={props.shouldShowAttentionBadge}
              showCompletedBadge={props.shouldShowCompletedBadge}
              showRunningBadge={props.shouldShowRunningBadge}
              showPendingBadge={props.shouldShowPendingBadge}
              failedCount={props.failedSessionsCount}
              attentionCount={props.attentionSessionsCount}
              completedCount={props.completedSessionsCount}
              runningCount={props.runningSessionsCount}
              pendingCount={props.pendingSessionsCount}
              onMarkAllRead={markAllRead()}
              onClearFilter={props.onClearSessionListView}
              onOpenFailedSessions={props.onOpenFailedSessions}
              onOpenAttentionSessions={props.onOpenAttentionSessions}
              onOpenCompletedSessions={props.onOpenCompletedSessions}
              onOpenRunningSessions={props.onOpenRunningSessions}
              onOpenPendingSessions={props.onOpenPendingSessions}
              onOpenActiveSessions={
                props.sessionFilter === 'active' ? undefined : props.onOpenActiveSessions
              }
            />
          </div>
        </div>
      </Show>

      <Show when={props.showReconnectBanner}>
        <div
          class={`chat-transport-banner ${props.shouldRenderWorkspace ? 'chat-main-column' : ''}`}
          role="status"
          aria-live="polite"
        >
          <div class="chat-transport-copy">
            <span class="chat-transport-title">Live updates are reconnecting</span>
            <span class="chat-transport-message">
              Chat actions still work, but session status may lag until the event stream recovers.
            </span>
          </div>
        </div>
      </Show>

      <Show when={props.showProviderSetupBanner}>
        <div
          class={`chat-transport-banner chat-provider-setup-banner ${props.shouldRenderWorkspace ? 'chat-main-column' : ''}`}
          role="status"
          aria-live="polite"
        >
          <div class="chat-transport-copy">
            <span class="chat-transport-title">No providers connected</span>
            <span class="chat-transport-message">
              Connect a provider to choose a model and chat.
            </span>
          </div>
          <button
            type="button"
            class="chat-provider-setup-action"
            onClick={props.onConnectProvider}
          >
            Connect provider
          </button>
        </div>
      </Show>

      <Show when={props.slowApiRequests.length > 0}>
        <div
          class={`chat-transport-banner chat-api-warning-banner ${props.shouldRenderWorkspace ? 'chat-main-column' : ''}`}
          role="status"
          aria-live="polite"
        >
          <div class="chat-transport-copy">
            <span class="chat-transport-title">Some requests are taking longer than expected</span>
            <span class="chat-transport-message">
              {props.slowApiRequests
                .slice(0, 3)
                .map((request) => `${request.method} ${request.path}`)
                .join(' · ')}
              {props.slowApiRequests.length > 3
                ? ` · ${props.slowApiRequests.length - 3} more`
                : ''}
            </span>
          </div>
        </div>
      </Show>

      <Show when={props.showModels}>
        <SettingsPanelBoundary
          name="Models"
          panelClass="models-panel"
          onClose={() => setShowModels(false)}
        >
          <Loading
            fallback={
              <div class="models-panel">
                <div class="chat-messages-loading" role="status" aria-label="Loading models">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </div>
            }
          >
            <LazyModelsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showPermissionSettings}>
        <SettingsPanelBoundary
          name="Permission settings"
          panelClass="permission-settings-panel"
          onClose={() => setShowPermissionSettings(false)}
        >
          <Loading>
            <LazyPermissionSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showSkillSettings}>
        <SettingsPanelBoundary
          name="Skill settings"
          panelClass="mcp-settings-panel"
          onClose={() => setShowSkillSettings(false)}
        >
          <Loading
            fallback={
              <section class="mcp-settings-panel" aria-label="Skill settings">
                <div class="chat-messages-loading" role="status" aria-label="Loading skills">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </section>
            }
          >
            <LazySkillSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showMcpSettings}>
        <SettingsPanelBoundary
          name="MCP settings"
          panelClass="mcp-settings-panel"
          onClose={() => setShowMcpSettings(false)}
        >
          <Loading
            fallback={
              <section class="mcp-settings-panel" aria-label="MCP settings">
                <div class="chat-messages-loading" role="status" aria-label="Loading MCP settings">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </section>
            }
          >
            <LazyMcpSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>
      <Show when={props.showPluginSettings}>
        <SettingsPanelBoundary
          name="Plugin settings"
          panelClass="mcp-settings-panel"
          onClose={() => setShowPluginSettings(false)}
        >
          <Loading
            fallback={
              <section class="mcp-settings-panel" aria-label="Plugin settings">
                <div class="chat-messages-loading" role="status" aria-label="Loading plugins">
                  <span class="chat-messages-loading-dot" />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
                  <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
                </div>
              </section>
            }
          >
            <LazyPluginSettingsPanel />
          </Loading>
        </SettingsPanelBoundary>
      </Show>

      <Show
        when={props.shouldRenderWorkspace}
        fallback={
          <>
            <SessionListView
              rawSessionIndicators={props.rawSessionIndicators}
              sessionFilter={props.sessionFilter}
              subagentParentId={props.subagentParentId}
              onOpenSubagents={props.onOpenSubagentSessions}
              onPrimarySessionsCountChange={setVisiblePrimarySessionsCount}
              onMarkAllReadChange={updateMarkAllRead}
            />
            <BackgroundQueueDispatch />
          </>
        }
      >
        <div class="chat-workspace">{mainShell()}</div>
      </Show>
    </div>
  );
}
