/* oxlint-disable anti-slop/no-unsafe-dictionary-type -- Action dispatch carries protocol payload records that each handler validates. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Action payloads are parsed by the webview decoder before dispatch. */
import { isAbsolute, resolve } from 'node:path';
import * as vscode from 'vscode';
import type {
  ChatModelSelection,
  ExtensionMessage,
  TerminalSelection,
  WebviewRoute,
} from '../shared/protocol';
import type { ContextProvider } from './context-provider';
import type { SessionGrouping } from '../shared/session-list-options';
import { openInExternalApp } from './external-apps';
import { logger } from './logger';
import type { DictationIntegration } from './dictation-integration';
import type { CommandHistoryState, MessageRouterCallbacks } from './message-router';
import type { RestProxy } from './rest-proxy';
import type { SessionExportService } from './session-export-service';
import type { SidebarProviderContextFiles } from './sidebar-provider-context-files';
import type { SessionDiffDocumentProvider } from './session-diff-document-provider';
import type { ToolOutputDocumentProvider } from './tool-output-document-provider';
import type { OpenCodeServer } from './server';
import { assertSessionInCurrentWorkspace } from './session-workspace';
import type { UsageReportService } from './usage-report-service';
import { isAllowedExternalUrl } from './webview-host/external-url-policy';

type ConfigPayload = Extract<
  Parameters<MessageRouterCallbacks['updateConfig']>[0],
  Record<string, unknown>
>;

type OpenPathPayload = Parameters<MessageRouterCallbacks['openPath']>[0];

export interface SidebarProviderActionDeps {
  dictationIntegration: DictationIntegration;
  contextProvider: ContextProvider;
  extensionId: string;
  webviewSession: {
    updateCommandState(
      canAbort: boolean,
      canSwitchSessions: boolean,
      history?: CommandHistoryState
    ): void;
    reload(): Promise<void>;
  };
  setProviderWatchActive(active: boolean): void;
  setActiveChatModel(model: ChatModelSelection | null, modelVisible: boolean): void;
  setActiveRoute(sessionId: string | null | undefined, listOwnsComposer?: boolean): void;
  acknowledgeSessionSeen(sessionId: string): void;
  updateSessionReadState: MessageRouterCallbacks['updateSessionReadState'];
  setWebviewFocus(focused: boolean): void;
  revealPermission(permissionId: string): void;
  contextFilesState: SidebarProviderContextFiles;
  sessionExportService: SessionExportService;
  usageReportService: UsageReportService;
  restProxy: RestProxy;
  getWorkspaceDirectory(): string | undefined;
  sessionDiffProvider: Pick<SessionDiffDocumentProvider, 'open'>;
  toolOutputProvider: ToolOutputDocumentProvider;
  server: OpenCodeServer;
  sessionServer?: Pick<OpenCodeServer, 'getWorkspaceCwd' | 'request'>;
  post(message: ExtensionMessage): void;
  refreshProviders(): Promise<void>;
  providerAuthChanged(): Promise<void>;
  postContext(): void;
  selectWorkspace(path: string): Promise<void>;
  postTerminalSelection(selection: TerminalSelection | null): void;
  postConfigState(): void;
  saveSessionGrouping(grouping: SessionGrouping): Thenable<void>;
  handleReadyMessage(documentId?: number): Promise<void>;
  handleDroppedPaths(paths: string[]): Promise<void>;
  handleDroppedContent: MessageRouterCallbacks['handleDroppedContent'];
  storePdf: MessageRouterCallbacks['storePdf'];
  storeImage: MessageRouterCallbacks['storeImage'];
  releaseImages: MessageRouterCallbacks['releaseImages'];
  removeContextFile(path: string, sentSessionId?: string): void;
  clearContextFiles(sentSessionId?: string): void;
  reportReviewComments: MessageRouterCallbacks['reportReviewComments'];
  markReviewCommentsSent: MessageRouterCallbacks['markReviewCommentsSent'];
  pickFiles(): Promise<void>;
  searchFiles(requestId: number, query: string, limit?: number): void;
  runInTerminal(command: string, title?: string): void | Promise<void>;
  openSessionInTerminal(sessionId: string, directory?: string): void | Promise<void>;
  openSessionInEditor(
    sessionId: string,
    title?: string,
    model?: ChatModelSelection,
    rootSessionId?: string,
    directory?: string,
    inWindow?: boolean,
    draftText?: string
  ): void | Promise<void>;
  openTransferredSession?(sessionId: string): Promise<void>;
  /** Forgets a moved session's row when the server confirms the session is gone. */
  forgetIfMissingTransfer?(sessionId: string): Promise<boolean>;
  openNewEditor: MessageRouterCallbacks['openNewEditor'];
  openNewWindow(): void | Promise<void>;
  revealEditorDraft: MessageRouterCallbacks['revealEditorDraft'];
  closeEditorDraft: MessageRouterCallbacks['closeEditorDraft'];
  editorRouteChanged(route: WebviewRoute): void;
  handleRalphMessage: MessageRouterCallbacks['handleRalphMessage'];
  handlePromptCacheMessage: MessageRouterCallbacks['handlePromptCacheMessage'];
  updateQueuedMessages: MessageRouterCallbacks['updateQueuedMessages'];
  updateQuotaContinuation: MessageRouterCallbacks['updateQuotaContinuation'];
  claimQueuedMessage: MessageRouterCallbacks['claimQueuedMessage'];
  releaseQueuedMessage: MessageRouterCallbacks['releaseQueuedMessage'];
  acknowledgeInterruptedSessions: MessageRouterCallbacks['acknowledgeInterruptedSessions'];
  updatePermissionMode: MessageRouterCallbacks['updatePermissionMode'];
  migratePermissionModes: MessageRouterCallbacks['migratePermissionModes'];
  updateSessionModel: MessageRouterCallbacks['updateSessionModel'];
  migrateSessionModels: MessageRouterCallbacks['migrateSessionModels'];
  updateSessionPlanState: MessageRouterCallbacks['updateSessionPlanState'];
  updateSessionUnreadState: MessageRouterCallbacks['updateSessionUnreadState'];
  updateModelPreferences: MessageRouterCallbacks['updateModelPreferences'];
  migrateModelPreferences: MessageRouterCallbacks['migrateModelPreferences'];
  updateDraftImages: MessageRouterCallbacks['updateDraftImages'];
  openMermaidDiagram: MessageRouterCallbacks['openMermaidDiagram'];
}

export function createSidebarProviderActions(
  deps: SidebarProviderActionDeps
): MessageRouterCallbacks {
  const getAuthorizedSessionDirectory = async (sessionId: string, directory?: string) => {
    if (!directory) return undefined;
    if (!(await deps.restProxy.authorizeSessionDirectory(sessionId, directory))) {
      throw new Error('Session workspace folder is not open');
    }
    return directory;
  };
  // Folder actions run outside OpenCode, so they need the exact folder the session belongs to.
  const getSessionFolder = async (sessionId: string, requestedDirectory: string) => {
    const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
    const folder = await assertSessionInCurrentWorkspace(
      deps.sessionServer ?? deps.server,
      sessionId,
      directory
    );
    if (!folder || !isAbsolute(folder)) throw new Error('Session folder is unavailable');
    return folder;
  };

  return {
    requestDictation: async ({ requestId, action, provider }) => {
      const payload = await deps.dictationIntegration.request(
        action,
        (status) => {
          deps.post({ type: 'dictation/result', payload: { requestId, ...status } });
        },
        provider
      );
      deps.post({ type: 'dictation/result', payload: { requestId, ...payload } });
    },
    ready: (documentId) => deps.handleReadyMessage(documentId),
    updateCommandState: (
      canAbort,
      canSwitchSessions,
      model,
      sessionId,
      modelVisible,
      history,
      listOwnsComposer
    ) => {
      deps.webviewSession.updateCommandState(canAbort, canSwitchSessions, history);
      deps.setActiveChatModel(model, modelVisible !== false);
      deps.setActiveRoute(sessionId, listOwnsComposer === true);
    },
    acknowledgeSessionSeen: (sessionId) => deps.acknowledgeSessionSeen(sessionId),
    updateSessionReadState: (markers) => deps.updateSessionReadState(markers),
    setWebviewFocus: (focused) => deps.setWebviewFocus(focused),
    revealPermission: (permissionId) => deps.revealPermission(permissionId),
    openMermaidDiagram: (svg, background) => deps.openMermaidDiagram(svg, background),
    setProviderWatchActive: (active) => {
      deps.setProviderWatchActive(active);
    },
    requestContext: () => {
      deps.postContext();
      deps.postTerminalSelection(deps.contextFilesState.getTerminalSelection());
    },
    selectWorkspace: async ({ path, requestId }) => {
      try {
        await deps.selectWorkspace(path);
      } catch (error) {
        deps.post({
          type: 'workspace/select-failed',
          payload: {
            requestId,
            path,
            error: error instanceof Error ? error.message : String(error),
          },
        });
        throw error;
      }
    },
    refreshProviders: () => deps.refreshProviders(),
    providerAuthChanged: () => deps.providerAuthChanged(),
    clearTerminalSelection: () => {
      deps.contextFilesState.setTerminalSelection(null);
      deps.postTerminalSelection(null);
    },
    runInTerminal: (command, title) => deps.runInTerminal(command, title),
    openSessionInOpenCode: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await (directory
        ? deps.openSessionInTerminal(sessionId, directory)
        : deps.openSessionInTerminal(sessionId));
    },
    openSessionInEditor: async (
      sessionId,
      title,
      model,
      rootSessionId,
      requestedDirectory,
      inWindow,
      draftText
    ) => {
      // A moved session that the server lost fails authorization, so check before it.
      if (await deps.forgetIfMissingTransfer?.(sessionId)) return;
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await deps.openSessionInEditor(
        sessionId,
        title,
        model,
        rootSessionId,
        validatedDirectory,
        inWindow,
        ...(draftText ? [draftText] : [])
      );
    },
    revealSessionFolder: async (sessionId, requestedDirectory) => {
      try {
        const folder = await getSessionFolder(sessionId, requestedDirectory);
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(folder));
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not reveal the session folder: ${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    },
    openSessionInApp: async (sessionId, requestedDirectory, app) => {
      try {
        openInExternalApp(app, await getSessionFolder(sessionId, requestedDirectory));
      } catch (error) {
        void vscode.window.showErrorMessage(
          `Could not open the session folder: ${error instanceof Error ? error.message : String(error)}`
        );
        throw error;
      }
    },
    openTransferredSession: (sessionId) =>
      deps.openTransferredSession?.(sessionId) ?? Promise.resolve(),
    openNewEditor: deps.openNewEditor,
    openNewWindow: () => deps.openNewWindow(),
    revealEditorDraft: deps.revealEditorDraft,
    closeEditorDraft: deps.closeEditorDraft,
    editorRouteChanged: (route) => deps.editorRouteChanged(route),
    handleRalphMessage: (msg) => deps.handleRalphMessage(msg),
    handlePromptCacheMessage: (msg) => deps.handlePromptCacheMessage(msg),
    updateQueuedMessages: (payload) => deps.updateQueuedMessages(payload),
    updateQuotaContinuation: (payload) => deps.updateQuotaContinuation(payload),
    claimQueuedMessage: (payload) => deps.claimQueuedMessage(payload),
    releaseQueuedMessage: (payload) => deps.releaseQueuedMessage(payload),
    acknowledgeInterruptedSessions: (payload) => deps.acknowledgeInterruptedSessions(payload),
    updatePermissionMode: (payload) => deps.updatePermissionMode(payload),
    migratePermissionModes: (payload) => deps.migratePermissionModes(payload),
    updateSessionModel: (payload) => deps.updateSessionModel(payload),
    migrateSessionModels: (payload) => deps.migrateSessionModels(payload),
    updateSessionPlanState: (payload) => deps.updateSessionPlanState(payload),
    updateSessionUnreadState: (payload) => deps.updateSessionUnreadState(payload),
    updateModelPreferences: (payload) => deps.updateModelPreferences(payload),
    migrateModelPreferences: (payload) => deps.migrateModelPreferences(payload),
    updateDraftImages: (payload) => deps.updateDraftImages(payload),
    exportSession: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await (requestedDirectory
        ? deps.sessionExportService.exportSession(sessionId, validatedDirectory)
        : deps.sessionExportService.exportSession(sessionId));
    },
    generateUsageReport: (includeAllTime) => deps.usageReportService.openReport(includeAllTime),
    generateSessionUsageReport: async (sessionId, requestedDirectory) => {
      const directory = await getAuthorizedSessionDirectory(sessionId, requestedDirectory);
      const validatedDirectory = await assertSessionInCurrentWorkspace(
        deps.sessionServer ?? deps.server,
        sessionId,
        directory ?? undefined
      );
      await deps.usageReportService.openSessionReport(sessionId, validatedDirectory);
    },
    reloadWebview: () => deps.webviewSession.reload(),
    openFolder: async (payload) => {
      if (payload) {
        const { sessionId, directory } = payload;
        if (!isAbsolute(directory)) throw new Error('Session folder must be an absolute path');
        if (!(await deps.restProxy.authorizeSessionDirectory(sessionId, directory))) {
          if (!deps.openTransferredSession) throw new Error('Session workspace folder is not open');
          await deps.openTransferredSession(sessionId);
          return;
        }
        const current = await assertSessionInCurrentWorkspace(
          deps.sessionServer ?? deps.server,
          sessionId,
          directory
        );
        if (!current) throw new Error('Session folder is unavailable');
        await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(current), true);
        return;
      }
      await vscode.commands.executeCommand('workbench.action.files.openFolder');
    },
    openSettings: async (query) => {
      await vscode.commands.executeCommand(
        'workbench.action.openSettings',
        query ?? `@ext:${deps.extensionId}`
      );
    },
    showOutput: () => logger.show(),
    openSchedules: async () => {
      // The chat's folder becomes the tab's Current project.
      await vscode.commands.executeCommand('varro.schedules.open', {
        directory: deps.getWorkspaceDirectory(),
      });
    },
    restartServer: async () => {
      await vscode.commands.executeCommand('varro.server.restart');
    },
    handleDroppedPaths: (paths) => deps.handleDroppedPaths(paths),
    handleDroppedContent: (files, directory) =>
      directory ? deps.handleDroppedContent(files, directory) : deps.handleDroppedContent(files),
    storePdf: (payload) => deps.storePdf(payload),
    storeImage: (payload) => deps.storeImage(payload),
    releaseImages: (payload) => deps.releaseImages(payload),
    removeContextFile: (path, sentSessionId) => deps.removeContextFile(path, sentSessionId),
    clearContextFiles: (sentSessionId) => deps.clearContextFiles(sentSessionId),
    reportReviewComments: (comments) => deps.reportReviewComments(comments),
    markReviewCommentsSent: (comments) => deps.markReviewCommentsSent(comments),
    notifyContextFilesChanged: () => deps.contextFilesState.notifyContextFilesChanged(),
    pickFiles: () => deps.pickFiles(),
    searchFiles: (requestId, query, limit) => deps.searchFiles(requestId, query, limit),
    readContextFile: async (path) => {
      await deps.contextProvider.readFile(path);
      deps.postContext();
    },
    openPath: async (payload: OpenPathPayload) => {
      try {
        const workspaceDirectory = deps.getWorkspaceDirectory();
        let fallbackPath = payload.path;
        if (payload.view === 'diff' && payload.sessionID) {
          const result = await deps.sessionDiffProvider.open(
            payload.sessionID,
            payload.path,
            payload.directory
          );
          if (result !== 'unavailable') {
            if (payload.requestId !== undefined) {
              deps.post({
                type: 'vscode/open-result',
                payload: {
                  requestId: payload.requestId,
                  status: result === 'opened' ? 'opened' : 'unavailable',
                },
              });
            }
            return;
          }
        }
        const sessionDirectory =
          payload.sessionID && payload.directory
            ? await getAuthorizedSessionDirectory(payload.sessionID, payload.directory)
            : undefined;
        const workspaceView = payload.view === 'workspace-diff' ? 'diff' : payload.view;
        if (workspaceView === 'diff' && sessionDirectory && !isAbsolute(fallbackPath)) {
          fallbackPath = resolve(sessionDirectory, fallbackPath);
        }
        const status = await deps.contextProvider.openPath(fallbackPath, {
          line: payload.line,
          endLine: payload.endLine,
          fragment: payload.fragment,
          kind: payload.kind,
          view: workspaceView,
          workspaceDirectory,
          sessionDirectory,
          exact: payload.exact,
        });
        if (payload.requestId !== undefined) {
          deps.post({
            type: 'vscode/open-result',
            payload: { requestId: payload.requestId, status },
          });
        }
      } catch (error) {
        if (payload.requestId !== undefined) {
          deps.post({
            type: 'vscode/open-result',
            payload: { requestId: payload.requestId, status: 'unavailable' },
          });
        }
        throw error;
      }
    },
    openText: async (payload) => {
      if (payload.view !== 'markdown-preview') {
        await deps.toolOutputProvider.open(payload);
        return;
      }

      const uri = await deps.toolOutputProvider.open({
        content: payload.content,
        title: payload.title,
        language: 'markdown',
        show: false,
      });
      if (uri) {
        await vscode.commands.executeCommand(
          'vscode.openWith',
          uri,
          'vscode.markdown.preview.editor'
        );
      }
    },
    openExternal: async (url, fromChat) => {
      if (!isAllowedExternalUrl(url)) {
        throw new Error('Unsupported external URL');
      }
      // VS Code supports this option at runtime, but its stable typings omit it.
      // Chat links respect externalUriOpeners. Keep authorization in the system browser.
      const openExternal: (
        target: vscode.Uri,
        options: { allowContributedOpeners: true | 'default' }
      ) => Thenable<boolean> = vscode.env.openExternal;
      await openExternal(vscode.Uri.parse(url), {
        allowContributedOpeners: fromChat ? true : 'default',
      });
    },
    updateConfig: async (payload: ConfigPayload) => {
      if ('grouping' in payload) {
        try {
          await deps.saveSessionGrouping(payload.grouping);
          deps.postConfigState();
        } catch (error) {
          void vscode.window.showErrorMessage(
            `Varro could not change session grouping: ${error instanceof Error ? error.message : String(error)}`
          );
        }
        return;
      }
      if ('showFileDiffs' in payload) {
        // The commands keep a workspace override in place; the setting change posts the new state.
        await vscode.commands.executeCommand(
          payload.showFileDiffs ? 'varro.chat.showFileDiffs' : 'varro.chat.hideFileDiffs'
        );
        return;
      }
      await vscode.workspace
        .getConfiguration('varro')
        .update(
          'chat.sessionsPaneSide',
          payload.desktopSessionPaneSide as 'left' | 'right',
          vscode.ConfigurationTarget.Global
        );
      await vscode.workspace
        .getConfiguration('varro')
        .update(
          'permissions.defaultMode',
          payload.defaultPermissionMode,
          vscode.ConfigurationTarget.Global
        );
      deps.postConfigState();
    },
    handleApiRequest: (payload) =>
      deps.restProxy.handleRequest(payload, deps.getWorkspaceDirectory()),
    cancelApiRequest: (payload) => deps.restProxy.cancelRequest(payload),
    log: (payload) => {
      const level = payload.level || 'info';
      const line = `[webview] ${payload.msg} ${payload.data || ''} ${payload.error || ''}`.trim();
      if (level === 'error') logger.error(line);
      else if (level === 'warn') logger.warn(line);
      else logger.info(line);
    },
  };
}
