/* oxlint-disable anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- REST payloads are untrusted and validated against endpoint contracts before use. */
import type {
  OpenCodeServerMemoryPermission,
  PermissionRule,
  Session,
} from '../../shared/opencode-types';
import type {
  OpenCodeModelRouting,
  PermissionMode,
  ServerStatus,
  SessionLookup,
  SessionHistoryScope,
  WebviewMessage,
} from '../../shared/protocol';
import type { AutoApproveJudge } from '../auto-approve-judge';
import type { EditorMcp } from '../editor-mcp';
import type { DecisionProviders } from '../decision-providers';
import type { HiddenSessionManager } from '../hidden-session-manager';
import type { ContextProvider } from '../context-provider';
import type { ProviderLimitService } from '../provider-limits/service';
import type { PinnedSessionManager } from '../pinned-session-manager';
import type { ReviewComments } from '../review-comments';
import type { SessionMarkManager } from '../session-mark-manager';
import type { OpenCodeServer } from '../server';
import type { SessionStateManager } from '../session-state-manager';
import type { SessionTitleFallback } from '../session-title-fallback';
import type { SessionTrashManager } from '../session-trash-manager';
import type { WorkspaceSessionStatusCoordinator } from '../workspace-session-status-coordinator';
import type { Persistence } from '../../shared/persistence';
import type { InternalHelperCleanupCoordinator } from './helper-cleanup';

export type ApiRequestPayload = Extract<WebviewMessage, { type: 'api/request' }>['payload'];

export type ApiCancelPayload = Extract<WebviewMessage, { type: 'api/cancel' }>['payload'];

type ApiResponsePayload = { id: number; data?: unknown; error?: string };

export type RecycleBinRequest =
  | { kind: 'list' }
  | { kind: 'empty' }
  | { kind: 'restore'; rootID: string }
  | { kind: 'delete'; rootID: string };

export type PermanentDeleteRequest = { sessionID: string };

export type OpenCodePermissionConfigRequest =
  | { kind: 'get'; scope: 'project' | 'global' }
  | { kind: 'update'; rules: PermissionRule[]; scope: 'project' | 'global' };

export type SessionPermissionRulesRequest =
  | { kind: 'get'; sessionID: string }
  | { kind: 'update'; sessionID: string; rules: PermissionRule[] };

export type ServerMemoryPermissionRequest =
  | { kind: 'list'; sessionID?: string }
  | { kind: 'remove'; sessionID?: string; id: string }
  | { kind: 'update'; sessionID?: string; id: string; permission: string; pattern: string };

export type SessionHistoryScopeRequest = {
  directory: string;
  scope?: SessionHistoryScope;
};

export interface RestProxyCallbacks {
  editorMcp?: Pick<EditorMcp, 'inventory' | 'prepare'>;
  openContextInspector?(sessionID: string, directory: string): void;
  legacyFollowupPersistence?: Persistence;
  restoreStreamingText?(
    info: Record<string, unknown>,
    parts: Record<string, unknown>[]
  ): Record<string, unknown>[];
  server: Pick<OpenCodeServer, 'getWorkspaceCwd' | 'request'> &
    Partial<Pick<OpenCodeServer, 'isAttachOnly' | 'url'>>;
  contextProvider: Pick<
    ContextProvider,
    | 'context'
    | 'getOpenWorkspaceRoot'
    | 'readFile'
    | 'resolvePath'
    | 'validateCitationPaths'
    | 'resolveCitationSymbols'
  > &
    Partial<
      Pick<
        ContextProvider,
        | 'findTerminalText'
        | 'getSessionCatalogFolders'
        | 'getSessionFolders'
        | 'isStoredSessionFolder'
        | 'markSessionFolderUsed'
        | 'validateSessionFolder'
      >
    >;
  providerLimitService: Pick<ProviderLimitService, 'get'>;
  sessionState: Pick<
    SessionStateManager,
    | 'handleServerEvent'
    | 'rememberSessionPage'
    | 'getSessionWorkspaceMatch'
    | 'isSessionInWorkspace'
    | 'workspaceScopeFor'
    | 'sessionLineageFor'
    | 'rootSessionIdFor'
    | 'pending'
    | 'confirmQuestionResponse'
    | 'markSessionBusy'
    | 'beginPendingAttentionReconciliation'
    | 'finishPendingAttentionReconciliation'
    | 'deferPromptFailure'
    | 'reconcilePromptFailure'
    | 'reconcilePendingAttention'
    | 'removeSessions'
  >;
  sessionTrash: Pick<
    SessionTrashManager,
    | 'cleanupExpired'
    | 'deletePermanently'
    | 'empty'
    | 'filterVisibleSessionRequests'
    | 'filterVisibleSessions'
    | 'filterVisibleSessionStatuses'
    | 'isHidden'
    | 'list'
    | 'moveToTrash'
    | 'restore'
  >;
  pinnedSessions: Pick<PinnedSessionManager, 'reorder' | 'setPinned'>;
  todoSessions: Pick<SessionMarkManager, 'setMarked'>;
  /** Sessions moved to Archive by hand until their next prompt. */
  archivedSessions: Pick<SessionMarkManager, 'list' | 'setMarked'>;
  workingSessions: Pick<PinnedSessionManager, 'pinIfAbsent' | 'setPinned'>;
  /** Learns which Flat Review comments a prompt that OpenCode accepted carried. */
  reviewComments: Pick<ReviewComments, 'markSent'>;
  hiddenSessions: Pick<
    HiddenSessionManager,
    | 'filterVisibleSessionRequests'
    | 'filterVisibleSessionStatuses'
    | 'filterVisibleSessions'
    | 'isHidden'
    | 'observeSessionList'
    | 'retainUntilDeleted'
    | 'registerPendingTitle'
    | 'forgetPendingTitle'
    | 'hide'
  >;
  autoApproveJudge: Pick<AutoApproveJudge, 'judge' | 'resolveModel'>;
  decisionProviders?: Pick<DecisionProviders, 'status' | 'handle'>;
  sessionTitleFallback: Pick<
    SessionTitleFallback,
    'renameIfUntitled' | 'trackUntitledCreation' | 'onExplicitRename'
  >;
  simulateNoProviders: boolean;
  getRequestGeneration(): number;
  getStatus(): ServerStatus;
  getSessionHistoryScope?(root: string): SessionHistoryScope;
  getSessionHistoryScopeByKey?(key: string): SessionHistoryScope;
  associateSessionHistoryScope?(root: string, key: string): Promise<void>;
  updateSessionHistoryScope?(key: string, scope: SessionHistoryScope): Promise<void>;
  getWorkspacePath?(): string | null | undefined;
  resolvePendingAttentionRequest?(
    requestID: string
  ): { sessionID: string; directory?: string } | undefined;
  shouldAbortSessionBeforeRecycle?(sessionID: string): boolean;
  ensureServerStarted(): Promise<string | undefined>;
  workspaceSessionStatusCoordinator?: WorkspaceSessionStatusCoordinator;
  internalHelperCleanupCoordinator?: InternalHelperCleanupCoordinator;
  confirmPromptAdmission(workspacePath: string): Promise<boolean>;
  onPromptRequested?(sessionId: string): void;
  refreshOpenCodeConfig?(
    previousRouting: OpenCodeModelRouting | undefined,
    currentRouting: OpenCodeModelRouting | undefined,
    workspacePath: string
  ): Promise<void>;
  refreshOpenCodeGlobalConfig?(): Promise<void>;
  cleanupExpiredRecycleBin(): Promise<void>;
  removeSessionImages(sessionIds: Iterable<string>): Promise<void>;
  closeSessionEditors?(sessionIds: readonly string[]): void;
  /** Removes a session that the connected server confirmed it does not have, as its deletion would. */
  forgetMissingSession?(sessionId: string): void;
  /** Lets every view refresh after a session leaves the catalog for the Recycle Bin. */
  sessionsMovedToRecycleBin?(): void;
  /** A fork was created; views reload their session lists to show it. */
  sessionForked?(): void;
  rememberServerMemoryPermissions(
    rules: readonly OpenCodeServerMemoryPermission[]
  ): void | Promise<void>;
  forgetServerMemoryPermission(rule: OpenCodeServerMemoryPermission): void | Promise<void>;
  getServerMemoryPermissions(projectID: string): readonly OpenCodeServerMemoryPermission[];
  postApiResponse(requestGeneration: number, payload: ApiResponsePayload): void;
  isPermissionAutomationLeaseCurrent(
    lease: number,
    request: { sessionID?: string; permissionID?: string; workspaceDirectory?: string }
  ): boolean;
  beginQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number,
    messageId: string
  ): Promise<boolean>;
  isQueuedMessageDispatchClaimCurrent(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): boolean;
  completeQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): Promise<boolean>;
  releaseQueuedMessageDispatchClaim(
    sessionId: string,
    itemId: string,
    lease: number,
    requestId: number
  ): void;
  updatePermissionMode(
    sessionID: string,
    mode: PermissionMode,
    directory?: string,
    preconfigured?: boolean,
    defaultPermission?: PermissionRule[]
  ): Promise<unknown>;
  allowPermissionForSession(
    sessionID: string,
    permission: string,
    patterns: string[],
    directory?: string
  ): Promise<void>;
  updatePermissionRulesForSession?(
    sessionID: string,
    rules: PermissionRule[],
    directory?: string
  ): Promise<PermissionRule[]>;
  activateSession(
    sessionID: string,
    directory: string,
    catalogRoot: string,
    signal?: AbortSignal
  ): Promise<unknown>;
  openReferencedSession?(session: SessionLookup): Promise<void>;
  sessionTransferred?(
    sessionID: string,
    directory: string,
    originDirectory?: string
  ): Promise<void>;
  /** Tells only this view the current folder of a conversation it may access there. */
  sessionRelocated?(sessionID: string, directory: string): void;
  getTransferredSessions?(
    roots: readonly string[],
    options?: { includeHidden?: boolean }
  ): Session[];
  hideTransferredSession?(sessionID: string, roots: readonly string[]): Promise<boolean>;
}
