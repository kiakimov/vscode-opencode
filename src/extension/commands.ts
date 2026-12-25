/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns -- Command handlers decode VS Code extension API values before use. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Assertions bind VS Code command contexts to contracts checked by each handler. */
/* oxlint-disable unicorn/require-post-message-target-origin -- VS Code Webview.postMessage accepts no targetOrigin. */
import * as vscode from 'vscode';
import { getSelectionRangesFromEditorContext } from '../shared/context-files';
import { isSafePersistedSessionId } from '../shared/protocol';
import type { ExternalApp } from '../shared/protocol';
import { asRecord } from '../shared/type-utils';
import {
  parseReviewCommentIds,
  parseReviewCommentInputs,
  type AddReviewCommentsResult,
} from '../shared/review-comments';
import { isAbsoluteWorkspacePath } from '../shared/workspace-path';
import { describeInstallMethod, getUpgradeCommand } from '../shared/opencode-install';
import { readMaximumTestedOpenCodeVersion } from './extension-manifest';
import type { SidebarProvider } from './sidebar-provider';
import type { ContextProvider } from './context-provider';
import type { OpenCodeServer, OpenCodeServerInfo } from './server';
import { getOpenCodeConfigDirectory } from './open-code-process';
import { openGlobalOpenCodeConfig } from './opencode-config-service';
import { getRelativePath } from './util/path';
import { errorHub } from './error-hub';
import { openInExternalApp } from './external-apps';
import { logger } from './logger';
import { compareVersions, extractVersion, getString } from './server-utils';
import { openCodeApiVersion } from './opencode-connection';
import { renderAboutHtml } from './about-view';
import type { AboutViewData } from './about-view';
import { diagnosticTimeline } from './diagnostics';
import { parseExtensionMessage } from '../shared/extension-message';
import { toEditorDiagnostic } from './workspace-problems';
import { isAllowedExternalUrl } from './webview-host/external-url-policy';
import { panelIconPath } from './panel-icon';

type ExtensionPackageJson = {
  name?: unknown;
  displayName?: unknown;
  description?: unknown;
  version?: unknown;
};

async function setShowFileDiffs(enabled: boolean): Promise<void> {
  const config = vscode.workspace.getConfiguration('opencode');
  const inspected = config.inspect<boolean>('chat.showFileDiffs');
  const target =
    inspected?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
  await config.update('chat.showFileDiffs', enabled, target);
}

/** How a command shows the sidebar chat. */
export interface SidebarRevealOptions {
  /** Shows the chat and leaves the keyboard focus where it was. */
  preserveFocus?: boolean;
}

export function registerCommands(
  context: vscode.ExtensionContext,
  sidebar: SidebarProvider,
  contextProvider: ContextProvider,
  server: OpenCodeServer,
  revealSidebar: (options?: SidebarRevealOptions) => PromiseLike<unknown>
) {
  let aboutPanel: vscode.WebviewPanel | undefined;
  let aboutDiagnostics = '';
  let aboutDiagnosticsWithPaths = '';
  let aboutRefreshing = false;

  context.subscriptions.push(
    vscode.languages.registerCodeActionsProvider(
      { scheme: 'file' },
      {
        provideCodeActions(document, _range, actionContext, token) {
          if (
            token.isCancellationRequested ||
            actionContext.diagnostics.length === 0 ||
            !vscode.workspace
              .getConfiguration('opencode')
              .get<boolean>('chat.autoAttachProblems', false)
          )
            return [];
          // The Problems view includes contributed quick fixes in its context menu.
          const action = new vscode.CodeAction(
            'OpenCode: Add to Context',
            vscode.CodeActionKind.QuickFix
          );
          action.diagnostics = [...actionContext.diagnostics];
          action.command = {
            title: 'OpenCode: Add to Context',
            command: 'opencode.chat.addProblemsToContext',
            arguments: [
              {
                diagnostics: actionContext.diagnostics.map((diagnostic) =>
                  toEditorDiagnostic(document.uri.fsPath, diagnostic)
                ),
              },
            ],
          };
          return [action];
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }
    ),

    vscode.commands.registerCommand(
      'opencode.chat.addProblemsToContext',
      async (payload: unknown) => {
        const targetViewId = sidebar.captureContextTarget();
        try {
          if (
            !vscode.workspace
              .getConfiguration('opencode')
              .get<boolean>('chat.autoAttachProblems', false)
          ) {
            throw new Error('Problems context is disabled in settings');
          }
          const message = parseExtensionMessage({ type: 'command/attach-problems', payload });
          if (!message || message.type !== 'command/attach-problems') {
            throw new Error('No valid problem details were provided');
          }
          const target = await sidebar.prepareContextTarget(targetViewId);
          await revealPreparedContextTarget(sidebar, target, revealSidebar);
          sidebar.postProblems(message.payload.diagnostics, target.viewId);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(`opencode.chat.addProblemsToContext: ${message}`);
          void vscode.window.showWarningMessage(message);
        }
      }
    ),

    // Leave opencode.chat.focus to VS Code so revealing a moved view never resets its location.
    vscode.commands.registerCommand('opencode.chat.focusInput', async () => {
      try {
        await sidebar.focusChat();
      } catch (err) {
        logger.error(
          `opencode.chat.focusInput: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.statusBarClick', async () => {
      try {
        const action = sidebar.getStatusBarClickAction();
        await revealSidebar();
        if (action === 'attention') {
          sidebar.openAttentionSessions();
          return;
        }
        if (action === 'sibling') {
          await sidebar.openSiblingWorkspaceSessions();
        }
      } catch (err) {
        logger.error(
          `opencode.chat.statusBarClick: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.newSession', async () => {
      await sidebar.openNewEditor();
    }),

    vscode.commands.registerCommand('opencode.chat.newSessionHere', async (uri?: vscode.Uri) => {
      if (!(uri instanceof vscode.Uri)) {
        void vscode.window.showErrorMessage(
          'OpenCode: Right-click a folder in Explorer to start a chat there.'
        );
        return;
      }
      try {
        await sidebar.openNewChatHere(uri);
      } catch (error) {
        void vscode.window.showErrorMessage(
          `OpenCode: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }),

    ...EXPLORER_APP_COMMANDS.map(({ id, app }) =>
      vscode.commands.registerCommand(id, (uri: unknown) => {
        const { scheme, fsPath } = asRecord(uri) ?? {};
        // Callers other than the Explorer menu could pass a value the launcher reads as an option.
        if (scheme !== 'file' || typeof fsPath !== 'string' || !isAbsoluteWorkspacePath(fsPath)) {
          void vscode.window.showErrorMessage('OpenCode: Right-click a local folder in Explorer.');
          return;
        }
        openInExternalApp(app, fsPath);
      })
    ),

    vscode.commands.registerCommand('opencode.chat.openSession', async (args: unknown) => {
      const { sessionId, directory } = asRecord(args) ?? {};
      if (!isSafePersistedSessionId(sessionId) || !sessionId.trim() || /\p{Cc}/u.test(sessionId)) {
        throw new Error('opencode.chat.openSession requires a valid sessionId.');
      }
      if (
        directory !== undefined &&
        (typeof directory !== 'string' ||
          !isAbsoluteWorkspacePath(directory) ||
          directory.length > 4096 ||
          /\p{Cc}/u.test(directory))
      ) {
        throw new Error('opencode.chat.openSession expects directory to be an absolute path.');
      }
      await sidebar.openSession(sessionId, directory);
    }),

    vscode.commands.registerCommand('opencode.chat.newEditor', async () => {
      await sidebar.openNewEditor();
    }),

    // A tab menu passes the tab's resource and { groupId, editorIndex }.
    vscode.commands.registerCommand(
      'opencode.chat.copyEditorSessionName',
      async (_resource?: unknown, tabContext?: unknown) => {
        const editorIndex = asRecord(tabContext)?.editorIndex;
        try {
          await sidebar.copyEditorSessionName(
            typeof editorIndex === 'number' ? editorIndex : undefined
          );
        } catch (error) {
          void vscode.window.showErrorMessage(
            `The extension could not copy the session name: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    ),

    vscode.commands.registerCommand(
      'opencode.chat.renameEditorSession',
      async (_resource?: unknown, tabContext?: unknown) => {
        const editorIndex = asRecord(tabContext)?.editorIndex;
        try {
          await sidebar.renameEditorSession(
            typeof editorIndex === 'number' ? editorIndex : undefined
          );
        } catch (error) {
          void vscode.window.showErrorMessage(
            `The extension could not rename the session: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    ),

    vscode.commands.registerCommand('opencode.chat.closeEditorSession', async () => {
      try {
        await sidebar.closeActiveEditorSession();
      } catch (error) {
        void vscode.window.showErrorMessage(
          `The extension could not close the session: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.trashEditorSession', async () => {
      try {
        await sidebar.trashActiveEditorSession();
      } catch (error) {
        void vscode.window.showErrorMessage(
          `The extension could not move the session to the Recycle Bin: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.newWindow', async () => {
      await sidebar.openNewWindow();
    }),

    vscode.commands.registerCommand('opencode.chat.newTerminalEditor', () => {
      sidebar.openNewTerminalEditor();
    }),

    vscode.commands.registerCommand('opencode.chat.searchSessions', async () => {
      try {
        await revealSidebar();
        sidebar.searchSessions();
      } catch (err) {
        logger.error(
          `opencode.chat.searchSessions: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.openSettings', async () => {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'OpenCode >');
    }),

    vscode.commands.registerCommand('opencode.chat.showFileDiffs', async () => {
      await setShowFileDiffs(true);
    }),

    vscode.commands.registerCommand('opencode.chat.hideFileDiffs', async () => {
      await setShowFileDiffs(false);
    }),

    vscode.commands.registerCommand('opencode.chat.enableSingleChatTab', async () => {
      await sidebar.setSingleChatTab(true);
    }),

    vscode.commands.registerCommand('opencode.chat.disableSingleChatTab', async () => {
      await sidebar.setSingleChatTab(false);
    }),

    vscode.commands.registerCommand('opencode.chat.openSkillSettings', async () => {
      sidebar.openSkillSettings();
      await revealSidebar();
    }),

    vscode.commands.registerCommand('opencode.chat.openMcpSettings', async () => {
      sidebar.openMcpSettings();
      await revealSidebar();
    }),

    vscode.commands.registerCommand('opencode.chat.openPluginSettings', async () => {
      sidebar.openPluginSettings();
      await revealSidebar();
    }),

    vscode.commands.registerCommand('opencode.chat.openOpenCodeConfig', async () => {
      if (server.isAttachOnly) {
        await vscode.window.showInformationMessage(
          'Open the OpenCode configuration on the server host. This connection is managed elsewhere.'
        );
        return;
      }
      try {
        await openGlobalOpenCodeConfig();
      } catch (err) {
        const message = `Failed to open OpenCode config: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        void vscode.window.showErrorMessage(message);
      }
    }),

    vscode.commands.registerCommand('opencode.schedules.open', async (args: unknown) => {
      try {
        const { directory } = asRecord(args) ?? {};
        await sidebar.openSchedules(
          typeof directory === 'string' && isAbsoluteWorkspacePath(directory)
            ? directory
            : undefined
        );
      } catch (err) {
        const message = `Could not open schedules: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        void vscode.window.showErrorMessage(message);
      }
    }),

    vscode.commands.registerCommand('opencode.chat.abort', () => sidebar.abortChat()),

    vscode.commands.registerCommand('opencode.chat.nextAgent', () => sidebar.switchAgent('next')),
    vscode.commands.registerCommand('opencode.chat.previousAgent', () =>
      sidebar.switchAgent('previous')
    ),

    vscode.commands.registerCommand('opencode.chat.previousSession', () =>
      sidebar.switchSession('previous')
    ),

    vscode.commands.registerCommand('opencode.chat.nextSession', () =>
      sidebar.switchSession('next')
    ),

    vscode.commands.registerCommand('opencode.chat.navigateBack', () =>
      sidebar.navigateHistory('back')
    ),

    vscode.commands.registerCommand('opencode.chat.navigateForward', () =>
      sidebar.navigateHistory('forward')
    ),

    vscode.commands.registerCommand('opencode.about', async () => {
      let openedPanel: vscode.WebviewPanel | undefined;
      let ownsRefresh = false;
      try {
        const pkg = readPackageJson(context);
        const iconPath = vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png');
        const panel =
          aboutPanel ??
          vscode.window.createWebviewPanel(
            'opencode.about',
            'About OpenCode',
            vscode.ViewColumn.Active,
            {
              enableScripts: true,
              localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'assets')],
            }
          );
        openedPanel = panel;
        if (aboutPanel) {
          panel.reveal(vscode.ViewColumn.Active);
          if (aboutRefreshing) return;
        }
        aboutRefreshing = true;
        ownsRefresh = true;
        if (!aboutPanel) {
          aboutPanel = panel;
          panel.iconPath = panelIconPath(context.extensionUri);
          aboutDiagnostics = '';
          aboutDiagnosticsWithPaths = '';
          const messageSubscription = panel.webview.onDidReceiveMessage(
            async (message: unknown) => {
              if (!message || typeof message !== 'object') return;
              const { action, includePaths } = message as {
                action?: unknown;
                includePaths?: unknown;
              };
              if (action === 'refresh') {
                if (aboutRefreshing || !panel.visible || aboutPanel !== panel) return;
                aboutRefreshing = true;
                try {
                  const updatedInfo = await server.readServerInfo();
                  if (aboutPanel !== panel || !panel.visible) return;
                  const updatedMarkdown = renderAboutMarkdown(context, updatedInfo);
                  aboutDiagnostics = diagnosticTimeline.export(updatedMarkdown);
                  aboutDiagnosticsWithPaths = diagnosticTimeline.export(updatedMarkdown, false);
                  await panel.webview.postMessage({
                    type: 'about-update',
                    data: createAboutViewData(
                      readPackageJson(context),
                      updatedInfo,
                      panel.webview.asWebviewUri(iconPath).toString()
                    ),
                  });
                } catch (error) {
                  logger.warn(
                    `Failed to refresh OpenCode about: ${error instanceof Error ? error.message : String(error)}`
                  );
                } finally {
                  if (aboutPanel === panel) aboutRefreshing = false;
                }
                return;
              }
              if (action !== 'copyDiagnostics' && action !== 'saveDiagnostics') return;
              if (!aboutDiagnostics) {
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: 'Details are still loading.',
                });
                return;
              }
              const report = includePaths === true ? aboutDiagnosticsWithPaths : aboutDiagnostics;
              try {
                if (action === 'copyDiagnostics') {
                  await vscode.env.clipboard.writeText(report);
                } else {
                  const destination = await vscode.window.showSaveDialog({
                    title: 'Save OpenCode diagnostics',
                    filters: { Markdown: ['md'] },
                  });
                  if (!destination) return;
                  await vscode.workspace.fs.writeFile(
                    destination,
                    new TextEncoder().encode(report)
                  );
                }
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: action === 'copyDiagnostics' ? 'Copied' : 'Saved',
                });
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                void vscode.window.showErrorMessage(
                  `Could not export OpenCode diagnostics: ${detail}`
                );
                await panel.webview.postMessage({
                  type: 'diagnostics-result',
                  text: 'Export failed',
                });
              }
            }
          );
          panel.onDidDispose(() => {
            messageSubscription.dispose();
            if (aboutPanel === panel) {
              aboutPanel = undefined;
              aboutRefreshing = false;
            }
          });
          panel.webview.html = renderAboutHtml(
            createInitialAboutViewData(pkg, panel.webview.asWebviewUri(iconPath).toString()),
            panel.webview.cspSource
          );
        }

        const serverInfo = await server.readServerInfo();
        if (aboutPanel !== panel || !panel.visible) return;
        const markdown = renderAboutMarkdown(context, serverInfo);
        aboutDiagnostics = diagnosticTimeline.export(markdown);
        aboutDiagnosticsWithPaths = diagnosticTimeline.export(markdown, false);
        await panel.webview.postMessage({
          type: 'about-update',
          data: createAboutViewData(
            pkg,
            serverInfo,
            panel.webview.asWebviewUri(iconPath).toString()
          ),
        });
        const uri = await sidebar.openMarkdownDocument(markdown, 'OpenCode About', false);
        if (!uri) throw new Error('Could not open the generated about report.');
      } catch (err) {
        const message = `Failed to open OpenCode about: ${err instanceof Error ? err.message : String(err)}`;
        logger.error(message);
        vscode.window.showErrorMessage(message);
        if (openedPanel && aboutPanel === openedPanel && openedPanel.visible) {
          await openedPanel.webview.postMessage({
            type: 'about-update',
            data: createInitialAboutViewData(
              readPackageJson(context),
              openedPanel.webview
                .asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'assets', 'icon.png'))
                .toString(),
              message
            ),
          });
        }
      } finally {
        if (ownsRefresh && aboutPanel === openedPanel) aboutRefreshing = false;
      }
    }),

    // OpenCode V2 publishes its release notes here; the extension attaches to that server.
    vscode.commands.registerCommand('opencode.openOpenCodeChangelog', async () => {
      await vscode.env.openExternal(vscode.Uri.parse('https://opencode.ai/changelog'));
    }),

    vscode.commands.registerCommand('opencode.openGitHub', async () => {
      await vscode.env.openExternal(
        vscode.Uri.parse('https://github.com/kiakimov/vscode-opencode')
      );
    }),

    vscode.commands.registerCommand('opencode.chat.copyLinkText', async (linkContext: unknown) => {
      if (
        !linkContext ||
        typeof linkContext !== 'object' ||
        !('openCodeLinkText' in linkContext) ||
        typeof linkContext.openCodeLinkText !== 'string' ||
        !linkContext.openCodeLinkText
      ) {
        throw new Error('No valid link text was provided');
      }
      await vscode.env.clipboard.writeText(linkContext.openCodeLinkText);
    }),

    vscode.commands.registerCommand('opencode.chat.copyLink', async (linkContext: unknown) => {
      if (
        !linkContext ||
        typeof linkContext !== 'object' ||
        !('openCodeLinkUrl' in linkContext) ||
        typeof linkContext.openCodeLinkUrl !== 'string' ||
        !isAllowedExternalUrl(linkContext.openCodeLinkUrl)
      ) {
        throw new Error('No valid external link was provided');
      }
      await vscode.env.clipboard.writeText(linkContext.openCodeLinkUrl);
    }),

    vscode.commands.registerCommand('opencode.chat.copyPath', async (fileContext: unknown) => {
      if (
        !fileContext ||
        typeof fileContext !== 'object' ||
        !('openCodeFilePath' in fileContext) ||
        typeof fileContext.openCodeFilePath !== 'string' ||
        !fileContext.openCodeFilePath.trim()
      ) {
        throw new Error('No valid file path was provided');
      }
      await vscode.env.clipboard.writeText(fileContext.openCodeFilePath);
    }),

    vscode.commands.registerCommand('opencode.chat.copyQuote', async (quoteContext: unknown) => {
      if (
        !quoteContext ||
        typeof quoteContext !== 'object' ||
        !('openCodeQuoteText' in quoteContext) ||
        typeof quoteContext.openCodeQuoteText !== 'string' ||
        !quoteContext.openCodeQuoteText
      ) {
        throw new Error('No valid quote text was provided');
      }
      await vscode.env.clipboard.writeText(quoteContext.openCodeQuoteText);
    }),

    vscode.commands.registerCommand('opencode.showOutput', () => {
      logger.show();
    }),

    vscode.commands.registerCommand('opencode.openSourceControl', async () => {
      await vscode.commands.executeCommand('workbench.view.scm');
    }),

    vscode.commands.registerCommand(
      'opencode.generateCommitMessage',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.generateCommitMessage(sourceControl);
      }
    ),

    vscode.commands.registerCommand(
      'opencode.walkThroughChanges',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.walkThroughChanges(sourceControl);
      }
    ),

    vscode.commands.registerCommand(
      'opencode.cancelCommitMessage',
      async (sourceControl?: vscode.SourceControl) => {
        await sidebar.cancelCommitMessage(sourceControl);
      }
    ),

    vscode.commands.registerCommand('opencode.agents.openGlobal', async () => {
      try {
        if (server.isAttachOnly) {
          await vscode.window.showInformationMessage(
            'Editing global AGENTS.md is not supported in attach-only mode. Edit it in the OpenCode configuration directory on the server host or inside the container.'
          );
          return;
        }
        await openAgentsFile(vscode.Uri.file(getOpenCodeConfigDirectory()));
      } catch (err) {
        showAgentsFileError('global', err);
      }
    }),

    vscode.commands.registerCommand('opencode.agents.initializeProject', async () => {
      const workspacePath = contextProvider.context.workspacePath;
      if (!workspacePath || contextProvider.context.workspaceFolders?.length === 0) {
        vscode.window.showWarningMessage('OpenCode: Open a project before initializing AGENTS.md.');
        return;
      }

      try {
        await openAgentsFile(vscode.Uri.file(workspacePath));
        await sidebar.openNewChat('/init');
      } catch (err) {
        showAgentsFileError('project', err);
      }
    }),

    vscode.commands.registerCommand('opencode.server.restart', async () => {
      try {
        const url = await server.restart();
        sidebar.post({ type: 'providers/refresh' });
        logger.info(`Reconnected to OpenCode at ${url}`);
      } catch (err) {
        const message = `Failed to reconnect to OpenCode: ${err instanceof Error ? err.message : String(err)}`;
        // An explicit retry needs feedback even when startup already failed.
        errorHub.report({
          code: 'server-start',
          message,
          actions: [{ title: 'Show Output', run: () => logger.show() }],
        });
      }
    }),

    vscode.commands.registerCommand('opencode.chat.addTerminalSelectionToContext', async () => {
      const targetViewId = sidebar.captureContextTarget();
      try {
        const target = await captureTerminalSelectionForContext(
          sidebar,
          contextProvider,
          targetViewId
        );
        if (!target) {
          return;
        }
        await revealPreparedContextTarget(sidebar, target, revealSidebar);
      } catch (err) {
        logger.error(
          `opencode.chat.addTerminalSelectionToContext: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    vscode.commands.registerCommand('opencode.chat.addSelectionToContext', async () => {
      const targetViewId = sidebar.captureContextTarget();
      try {
        const selectionTarget = await getEditorSelectionTarget();
        if (!selectionTarget) return;
        const target = await sidebar.prepareContextTarget(targetViewId);
        sidebar.postDroppedFiles([selectionTarget], target.viewId);
        await revealPreparedContextTarget(sidebar, target, revealSidebar);
      } catch (err) {
        logger.error(
          `opencode.chat.addSelectionToContext: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }),

    ...registerSelectionPromptCommands(sidebar),

    // Flat Review attaches its comments to the draft; the extension never sends them by itself.
    vscode.commands.registerCommand(
      'opencode.chat.addReviewComments',
      async (items?: unknown): Promise<AddReviewCommentsResult> => {
        const { inputs, rejected } = parseReviewCommentInputs(items);
        if (inputs.length === 0) return { accepted: [], rejected };
        try {
          // Comments arrive while you review a diff, so the chat shows without taking the focus.
          const turnedAway = await sidebar.addReviewComments(inputs, async () => {
            await revealSidebar({ preserveFocus: true });
          });
          return {
            accepted: inputs
              .map((input) => input.id)
              .filter((id) => !turnedAway.some((item) => item.id === id)),
            rejected: [...rejected, ...turnedAway],
          };
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          logger.error(`opencode.chat.addReviewComments: ${reason}`);
          return {
            accepted: [],
            rejected: [...rejected, ...inputs.map((input) => ({ id: input.id, reason }))],
          };
        }
      }
    ),

    vscode.commands.registerCommand('opencode.chat.removeReviewComments', (ids?: unknown) => {
      sidebar.removeReviewComments(parseReviewCommentIds(ids));
    }),

    vscode.commands.registerCommand(
      'opencode.chat.addToContext',
      async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
        const targetViewId = sidebar.captureContextTarget();
        try {
          const targets = uris && uris.length > 0 ? uris : uri ? [uri] : [];

          if (targets.length === 0) {
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            targets.push(editor.document.uri);
          }

          const files = await Promise.all(
            targets.map(async (target) => {
              try {
                const stat = await vscode.workspace.fs.stat(target);
                const workspaceFolder = vscode.workspace.getWorkspaceFolder(target);
                const relativePath = getRelativePath(target, workspaceFolder);
                return {
                  path: target.fsPath,
                  relativePath,
                  type:
                    stat.type & vscode.FileType.Directory
                      ? ('directory' as const)
                      : ('file' as const),
                };
              } catch {
                return null;
              }
            })
          );

          const valid = files.filter(
            (f): f is { path: string; relativePath: string; type: 'file' | 'directory' } =>
              f !== null
          );
          if (valid.length > 0) {
            const target = await sidebar.prepareContextTarget(targetViewId);
            sidebar.postDroppedFiles(valid, target.viewId);
            await revealPreparedContextTarget(sidebar, target, revealSidebar);
          }
        } catch (err) {
          logger.error(
            `opencode.chat.addToContext: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    )
  );
}

/** Explorer folder commands that open the folder in a desktop app. */
const EXPLORER_APP_COMMANDS: ReadonlyArray<{ id: string; app: ExternalApp }> = [
  { id: 'opencode.explorer.openInIntelliJ', app: 'idea' },
  { id: 'opencode.explorer.openInSublimeMerge', app: 'smerge' },
];

const SELECTION_PROMPT_COMMANDS = [
  {
    id: 'opencode.chat.explainSelection',
    prompt:
      'Explain the selected code clearly, including its purpose, control flow, important assumptions, and any non-obvious behavior.',
  },
  {
    id: 'opencode.chat.reviewSelection',
    prompt:
      'Review the selected code for correctness, regressions, security, maintainability, and missing tests. Lead with concrete findings ordered by severity.',
  },
  {
    id: 'opencode.chat.improveSelection',
    prompt:
      'Improve the selected code. Preserve its intended behavior unless a change is needed to fix a concrete problem, and verify the result.',
  },
] as const;

function registerSelectionPromptCommands(sidebar: SidebarProvider) {
  return SELECTION_PROMPT_COMMANDS.map(({ id, prompt }) =>
    vscode.commands.registerCommand(id, async () => {
      try {
        const selectionTarget = await getEditorSelectionTarget();
        if (!selectionTarget) {
          vscode.window.showWarningMessage(
            'OpenCode: Select text in a saved workspace file first.'
          );
          return;
        }

        await sidebar.openNewChat(prompt, [selectionTarget]);
      } catch (err) {
        logger.error(`${id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    })
  );
}

async function openAgentsFile(directoryUri: vscode.Uri) {
  const fileUri = vscode.Uri.joinPath(directoryUri, 'AGENTS.md');
  await vscode.workspace.fs.createDirectory(directoryUri);

  try {
    await vscode.workspace.fs.stat(fileUri);
  } catch (err) {
    if (!isFileNotFoundError(err)) throw err;
    await vscode.workspace.fs.writeFile(fileUri, new Uint8Array());
  }

  const document = await vscode.workspace.openTextDocument(fileUri);
  await vscode.window.showTextDocument(document, { preview: false });
}

function isFileNotFoundError(err: unknown) {
  return (
    typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'FileNotFound'
  );
}

function showAgentsFileError(scope: 'global' | 'project', err: unknown) {
  const message = `Failed to open ${scope} AGENTS.md: ${err instanceof Error ? err.message : String(err)}`;
  logger.error(message);
  vscode.window.showErrorMessage(message);
}

type OpenCodeUpdateNotice = {
  title: string;
  headline: string;
  /** What to do after the update, so the new version is used. */
  note?: string;
  command?: string;
  instruction?: string;
};

/** How the extension reaches the server, for About and diagnostics. */
function describeConnectionMode(serverInfo: OpenCodeServerInfo) {
  return serverInfo.mode === 'local' ? 'Local OpenCode service' : 'Remote server';
}

function describeOpenCodeUpdate(serverInfo: OpenCodeServerInfo): OpenCodeUpdateNotice | null {
  const cliVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  if (!cliVersion) return null;
  if (openCodeApiVersion(cliVersion) !== 2) return null;
  const maximumTestedVersion = readMaximumTestedOpenCodeVersion();
  if (compareVersions(cliVersion, maximumTestedVersion) >= 0) return null;
  const command = getUpgradeCommand(serverInfo.installMethod, process.platform);
  const notice: OpenCodeUpdateNotice = {
    title: 'OpenCode update available',
    headline: `OpenCode ${maximumTestedVersion} is available.`,
    note: 'Restart the OpenCode server after the update, then reconnect the extension.',
  };
  if (command) notice.command = command;
  else
    notice.instruction = `To update now, reinstall OpenCode using ${describeInstallMethod(serverInfo.installMethod)}.`;
  return notice;
}

function renderAboutMarkdown(context: vscode.ExtensionContext, serverInfo: OpenCodeServerInfo) {
  const pkg = readPackageJson(context);
  const name = getString(pkg.displayName) || getString(pkg.name) || 'OpenCode';
  const description =
    getString(pkg.description) || 'An OpenCode agent workbench built for Visual Studio Code.';
  const version = getString(pkg.version) || 'unknown';
  const cliVersion = serverInfo.cliVersionError
    ? `error: ${serverInfo.cliVersionError}`
    : serverInfo.cliVersion || 'not found';
  const activeAgents = serverInfo.activeAgentError
    ? `error: ${serverInfo.activeAgentError}`
    : String(serverInfo.activeAgentCount ?? 'unknown');
  const installedVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  const update = describeOpenCodeUpdate(serverInfo);
  const updateNoticeLines = !update
    ? []
    : [
        '',
        `**${update.headline}**`,
        ...(update.command
          ? [
              '',
              update.note
                ? `${update.note} To update now, run:`
                : 'Run this command to install the update:',
              '',
              `\`\`\`${process.platform === 'win32' ? 'powershell' : 'sh'}`,
              update.command,
              '```',
            ]
          : ['', [update.note, update.instruction].filter(Boolean).join(' ')]),
      ];
  const serverStatus =
    serverInfo.status.state === 'running'
      ? `running, event stream ${serverInfo.status.eventStream || 'unknown'}`
      : serverInfo.status.state === 'error'
        ? `error: ${serverInfo.status.message}`
        : serverInfo.status.state;
  return [
    `# ${name}`,
    '',
    `> ${description}`,
    '',
    '| Extension | OpenCode CLI | Server |',
    '| :--- | :--- | :--- |',
    `| ${markdownCode(version)} | ${markdownCode(installedVersion || 'unavailable')} | **${serverInfo.health.healthy ? 'Healthy' : 'Needs attention'}** |`,
    '',
    '[GitHub](https://github.com/kiakimov/vscode-opencode)',
    '',
    '---',
    '',
    '## OpenCode',
    '- **CLI:**',
    `  - **Version:** ${markdownCode(cliVersion)}`,
    `  - **Install method:** ${describeInstallMethod(serverInfo.installMethod)}`,
    `  - **Binary:** ${markdownCode(serverInfo.resolvedCommand || 'not resolved')}`,
    `  - **Installed on:** ${formatAboutDateTime(serverInfo.cliInstalledAt)} (CLI file creation date)`,
    '- **Server:**',
    `  - **Version:** ${markdownCode(serverInfo.health.version || 'unknown')}`,
    `  - **URL:** [${serverInfo.url}](${serverInfo.url})`,
    `  - **PID:** ${markdownCode(String(serverInfo.processId ?? 'Unknown'))}`,
    `  - **Connection:** ${describeConnectionMode(serverInfo)}`,
    `  - **Status:** ${markdownCode(serverStatus)}`,
    `  - **Health:** ${serverInfo.health.healthy ? 'healthy' : 'unhealthy'}`,
    `  - **Active sessions:** ${markdownCode(activeAgents)}`,
    `  - **Started on:** ${formatAboutDateTime(serverInfo.connections?.startedAt)}`,
    `  - **VS Code clients:** ${serverInfo.connections?.vscodeClients ?? 'Unknown'} (local connected processes)`,
    `  - **Other clients:** ${serverInfo.connections?.otherClients ?? 'Unknown'} (local connected processes)`,
    ...updateNoticeLines,
    '',
    '## Runtime',
    `- **VS Code:** ${markdownCode(vscode.version)}`,
    `- **Node:** ${markdownCode(process.version)}`,
    `- **Platform:** ${markdownCode(`${process.platform} ${process.arch}`)}`,
    '',
  ].join('\n');
}

function createAboutViewBase(pkg: ExtensionPackageJson, logoUri: string) {
  return {
    name: getString(pkg.displayName) || getString(pkg.name) || 'OpenCode',
    description:
      'OpenCode agent workbench with project-aware chat, parallel sessions, plan and change review, model and permission controls, commit messages, and usage insights.',
    logoUri,
    openCodeVersion: getString(pkg.version) || 'unknown',
    vscodeVersion: vscode.version,
    nodeVersion: process.version,
    platform: `${process.platform} ${process.arch}`,
  };
}

function createInitialAboutViewData(
  pkg: ExtensionPackageJson,
  logoUri: string,
  error?: string
): AboutViewData {
  const placeholder = error ? 'Unknown' : 'Loading...';
  return {
    ...createAboutViewBase(pkg, logoUri),
    cliVersion: placeholder,
    installMethod: placeholder,
    installedOn: placeholder,
    binary: placeholder,
    serverVersion: placeholder,
    serverUrl: placeholder,
    serverProcessId: placeholder,
    connection: placeholder,
    serverStatus: error ?? 'Loading server details...',
    healthy: false,
    loading: !error,
    activeAgents: placeholder,
    serverStartedOn: placeholder,
    vscodeClients: placeholder,
    otherClients: '0',
  };
}

function createAboutViewData(
  pkg: ExtensionPackageJson,
  serverInfo: OpenCodeServerInfo,
  logoUri: string
): AboutViewData {
  const serverStatus =
    serverInfo.status.state === 'running'
      ? `Running, event stream ${serverInfo.status.eventStream || 'unknown'}`
      : serverInfo.status.state === 'error'
        ? `Error: ${serverInfo.status.message}`
        : serverInfo.status.state;
  const cliVersion = serverInfo.cliVersion ? extractVersion(serverInfo.cliVersion) : null;
  const update = describeOpenCodeUpdate(serverInfo);

  const data: AboutViewData = {
    ...createAboutViewBase(pkg, logoUri),
    cliVersion: cliVersion || (serverInfo.cliVersionError ? 'Unavailable' : 'Not found'),
    installMethod: describeInstallMethod(serverInfo.installMethod),
    installedOn: formatAboutDateTime(serverInfo.cliInstalledAt),
    binary: serverInfo.resolvedCommand || 'Not resolved',
    serverVersion: serverInfo.health.version || 'Unknown',
    serverUrl: serverInfo.url,
    serverProcessId: String(serverInfo.processId ?? 'Unknown'),
    connection: describeConnectionMode(serverInfo),
    serverStatus,
    healthy: serverInfo.health.healthy,
    loading: false,
    activeAgents: serverInfo.activeAgentError
      ? `Error: ${serverInfo.activeAgentError}`
      : String(serverInfo.activeAgentCount ?? 'Unknown'),
    serverStartedOn: formatAboutDateTime(serverInfo.connections?.startedAt),
    vscodeClients: String(serverInfo.connections?.vscodeClients ?? 'Unknown'),
    otherClients: String(serverInfo.connections?.otherClients ?? 'Unknown'),
  };
  if (update) {
    data.updateTitle = update.title;
    data.updateNotice = [
      update.headline,
      update.note,
      update.command ? `To update now, run: ${update.command}` : update.instruction,
    ]
      .filter(Boolean)
      .join(' ');
  }
  return data;
}

function formatAboutDateTime(timestamp: number | null | undefined): string {
  if (timestamp == null || !Number.isFinite(timestamp) || timestamp <= 0) return 'Unknown';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return 'Unknown';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
}

function markdownCode(value: string | number) {
  const text = String(value).replace(/[\r\n]+/g, ' ');
  const longestRun = Math.max(0, ...(text.match(/`+/g)?.map((run) => run.length) ?? []));
  const fence = '`'.repeat(longestRun + 1);
  return `${fence}${text}${fence}`;
}

function readPackageJson(context: vscode.ExtensionContext): ExtensionPackageJson {
  const pkg = (context as { extension?: { packageJSON?: unknown } }).extension?.packageJSON;
  return pkg && typeof pkg === 'object' ? (pkg as ExtensionPackageJson) : {};
}

async function getEditorSelectionTarget() {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return null;

  const document = editor.document;
  if (document.isUntitled || document.uri.scheme === 'untitled') return null;

  try {
    const stat = await vscode.workspace.fs.stat(document.uri);
    if (stat.type & vscode.FileType.Directory) return null;

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(document.uri);
    return {
      path: document.uri.fsPath,
      relativePath: getRelativePath(document.uri, workspaceFolder),
      type: 'file' as const,
      lineRanges: getSelectionRangesFromEditorContext({
        startLine: editor.selection.start.line + 1,
        endLine: editor.selection.end.line + (editor.selection.end.character === 0 ? 0 : 1),
      }),
    };
  } catch {
    return null;
  }
}

async function captureTerminalSelectionForContext(
  sidebar: SidebarProvider,
  contextProvider: ContextProvider,
  targetViewId: string,
  options?: { silent?: boolean }
) {
  let result: Awaited<ReturnType<ContextProvider['captureTerminalSelection']>>;
  try {
    result = await contextProvider.captureTerminalSelection();
  } catch (err) {
    if (targetViewId === 'sidebar') sidebar.postTerminalSelection(null);
    else sidebar.postTerminalSelection(null, targetViewId);
    throw err;
  }

  if (!result.ok) {
    if (targetViewId === 'sidebar') sidebar.postTerminalSelection(null);
    else sidebar.postTerminalSelection(null, targetViewId);
    if (!options?.silent) {
      const message =
        result.reason === 'no-terminal'
          ? 'Open and focus a terminal first.'
          : 'Select text in the terminal first.';
      vscode.window.showWarningMessage(`OpenCode: ${message}`);
    }
    return null;
  }

  // A later capture can replace the shared selection while the target chat opens.
  const selection = contextProvider.terminalSelection;
  const target = await sidebar.prepareContextTarget(targetViewId);
  sidebar.postTerminalSelection(selection, target.viewId);
  return target;
}

/** Shows the chat that received context, unless preparing that chat already showed it. */
async function revealPreparedContextTarget(
  sidebar: SidebarProvider,
  target: Awaited<ReturnType<SidebarProvider['prepareContextTarget']>>,
  revealSidebar: () => PromiseLike<unknown>
) {
  if (target.revealed) return;
  await sidebar.revealContextTarget(target.viewId, async () => {
    await revealSidebar();
  });
}
