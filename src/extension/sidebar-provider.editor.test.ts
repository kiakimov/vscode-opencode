/* oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/no-unknown-parameters, anti-slop/require-safety-comment-for-type-assertion -- The panel fixture implements the VS Code host boundary and inspects private lifecycle state used by these tests. */
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  attachTestView,
  createContextProvider,
  createServer,
  createSidebarProviderInstance,
  createStoredWorkspaceState,
  createWorkspaceState,
  getLoggerMock,
  getVscodeMock,
  waitFor,
} from './sidebar-provider.test-support';
import type {
  DroppedFile,
  EditorContext,
  QueuedMessageSnapshot,
  ServerEvent,
  SiblingWorkspaceAlert,
} from '../shared/protocol';
import type { SessionStateManager } from './session-state-manager';
import type { RestProxyCallbacks } from './rest-proxy/types';
import { parseExtensionMessage } from '../shared/extension-message';
import { asRecord } from '../shared/type-utils';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

it.each([undefined, { fsPath: '/private/lookup-state', scheme: 'file', authority: '' }])(
  'opens only the project window for a cross-project reference with storage %j',
  async (globalStorageUri) => {
    const reference = { id: 'ses_other', title: 'Other', directory: '/other' };
    const server = createServer({ request: vi.fn(async () => reference) });
    const { provider } = await createSidebarProviderInstance({ server, globalStorageUri });
    const openEditor = vi.spyOn(provider, 'openSessionInEditor');
    attachTestView(provider);
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 99, method: 'POST', path: '/opencode/session/ses_other/reference' },
      });
      expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
        'vscode.openFolder',
        expect.objectContaining({ fsPath: '/other' }),
        { forceNewWindow: true }
      );
      expect(openEditor).not.toHaveBeenCalled();
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
    } finally {
      await provider.dispose();
    }
  }
);

function lastEditorContext(messages: unknown[]) {
  return (messages as Array<{ type?: string; payload?: EditorContext }>)
    .filter((message) => message.type === 'context/update')
    .at(-1)?.payload;
}

function lastSiblingWorkspaceAlerts(messages: unknown[]) {
  return (messages as Array<{ type?: string; payload?: SiblingWorkspaceAlert[] }>)
    .filter((message) => message.type === 'sibling-workspace-alerts/update')
    .at(-1)?.payload;
}

function createPanel() {
  const messageListeners: Array<(message: unknown) => void> = [];
  const disposeListeners: Array<() => void> = [];
  const viewStateListeners: Array<(event: { webviewPanel: unknown }) => void> = [];
  const registeredDisposables: Array<{ dispose: ReturnType<typeof vi.fn> }> = [];
  const registration = () => {
    const disposable = { dispose: vi.fn() };
    registeredDisposables.push(disposable);
    return disposable;
  };
  const panel = {
    title: '',
    iconPath: undefined as unknown,
    options: { retainContextWhenHidden: true },
    visible: true,
    active: false,
    viewColumn: 2,
    reveal: vi.fn(),
    dispose: vi.fn(() => {
      for (const listener of disposeListeners) listener();
    }),
    webview: {
      cspSource: 'vscode-webview-resource:',
      options: {},
      html: '',
      postMessage: vi.fn<(_message: unknown) => boolean | Promise<boolean>>(() => true),
      onDidReceiveMessage: vi.fn((listener: (message: unknown) => void) => {
        messageListeners.push(listener);
        return registration();
      }),
      asWebviewUri: vi.fn((uri: { toString(): string }) => uri),
    },
    onDidDispose: vi.fn((listener: () => void) => {
      disposeListeners.push(listener);
      return registration();
    }),
    onDidChangeViewState: vi.fn((listener: (event: { webviewPanel: unknown }) => void) => {
      viewStateListeners.push(listener);
      return registration();
    }),
  };
  return {
    panel,
    registeredDisposables,
    receive: (message: unknown) => messageListeners.at(-1)?.(message),
    ready: () => {
      const documentId = panel.webview.html.match(/"documentId":(\d+)/)?.[1];
      expect(documentId).toBeDefined();
      messageListeners.at(-1)?.({ type: 'ready', payload: { documentId: Number(documentId) } });
    },
    setVisible: (visible: boolean) => {
      panel.visible = visible;
      for (const listener of viewStateListeners) listener({ webviewPanel: panel });
    },
    setActive: (active: boolean) => {
      panel.active = active;
      for (const listener of viewStateListeners) listener({ webviewPanel: panel });
    },
  };
}

type TestProvider = Awaited<ReturnType<typeof createSidebarProviderInstance>>['provider'];

/** A provider whose global workspace is `/repo-a`, with the sidebar view attached. */
async function createRepoAProvider(options: { singleChatTab?: boolean } = {}) {
  const contextProvider = createContextProvider();
  contextProvider.context.workspacePath = '/repo-a';
  const instance = await createSidebarProviderInstance({ contextProvider, ...options });
  return { ...instance, posted: attachTestView(instance.provider).posted };
}

async function openNewEditorPanel(provider: TestProvider) {
  const editor = createPanel();
  getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
  await provider.openNewEditor();
  return editor;
}

/** Opens a loaded editor chat and focuses it, so it receives new context. */
async function focusEditorChat(provider: TestProvider) {
  const editor = await openNewEditorPanel(provider);
  editor.ready();
  editor.receive({ type: 'webview/focus', payload: { focused: true } });
  return editor;
}

function droppedFilesOf(editor: ReturnType<typeof createPanel>) {
  return editor.panel.webview.postMessage.mock.calls.flatMap(([message]) => {
    const record = message as { type: string; payload: DroppedFile[] };
    return record.type === 'files/dropped' ? record.payload : [];
  });
}

/** Restores `editor-first` and `editor-second` panels and waits for both editor surfaces. */
async function restoreTwoEditors(provider: TestProvider, workspacePaths?: [string, string]) {
  const first = createPanel();
  const second = createPanel();
  await provider.deserializeWebviewPanel(first.panel as never, {
    'opencode.editorViewId': 'editor-first',
    ...(workspacePaths && { 'opencode.workspacePath': workspacePaths[0] }),
  });
  await provider.deserializeWebviewPanel(second.panel as never, {
    'opencode.editorViewId': 'editor-second',
    ...(workspacePaths && { 'opencode.workspacePath': workspacePaths[1] }),
  });
  await waitFor(() => expect(first.panel.webview.html).toContain('opencode-editor-surface'));
  await waitFor(() => expect(second.panel.webview.html).toContain('opencode-editor-surface'));
  return { first, second };
}

/** Restores two ready editors and waits until `editor-first` owns permission automation. */
async function restoreTwoReadyEditors(provider: TestProvider) {
  const editors = await restoreTwoEditors(provider);
  editors.first.receive({ type: 'ready' });
  editors.second.receive({ type: 'ready' });
  await waitFor(() =>
    expect(editors.first.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'permission-automation/update',
      payload: expect.objectContaining({ owner: true }),
    })
  );
  return editors;
}

function sessionStateOf(provider: TestProvider) {
  return (provider as unknown as { sessionState: SessionStateManager }).sessionState;
}

function waitForEditorWorkspace(editor: ReturnType<typeof createPanel>, workspacePath: string) {
  return waitFor(() =>
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.workspacePath
    ).toBe(workspacePath)
  );
}

describe('SidebarProvider editor panels', () => {
  it('does not restore an empty single tab as a new chat without a command', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const orphan = createPanel();
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.deserializeWebviewPanel(orphan.panel as never, undefined);
      expect(orphan.panel.dispose).toHaveBeenCalledOnce();
      expect(orphan.panel.webview.html).toBe('');
      await provider.openNewEditor();
      expect(editor.panel.title).toBe('OpenCode: New Session');
      editor.panel.dispose();
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
    } finally {
      await provider.dispose();
    }
  });

  it('recreates a single tab with the current conversation instead of its original new chat', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const sent = () =>
      editor.panel.webview.postMessage.mock.calls.map(
        ([message]) => message as { type: string; id: string; value: string }
      );
    try {
      await provider.openNewEditor();
      editor.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() =>
        expect(
          sent().some(
            (m) => m.type === 'render' && m.value.includes('"initialRoute":{"type":"new-session"')
          )
        ).toBe(true)
      );
      const id = sent().find((m) => m.type === 'show')!.id;
      editor.receive({
        type: 'frame',
        id,
        message: {
          type: 'editor/route-changed',
          payload: { route: { type: 'session', sessionId: 'ses_created', title: 'Created' } },
        },
      });
      await waitFor(() => expect(editor.panel.title).toBe('Created'));
      editor.panel.webview.postMessage.mockClear();
      editor.receive({ type: 'container-ready', instanceId: 'second' });
      await waitFor(() =>
        expect(
          sent().some(
            (m) =>
              m.type === 'render' &&
              m.value.includes('"initialRoute":{"type":"session","sessionId":"ses_created"')
          )
        ).toBe(true)
      );
    } finally {
      await provider.dispose();
    }
  });

  it('lists two drafts in one tab and reveals each by its own view id', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const shown = () =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string })
        .filter((message) => message.type === 'show')
        .map((message) => message.id);
    try {
      await provider.openNewEditor();
      editor.receive({ type: 'container-ready', instanceId: 'first' });
      await provider.openNewEditor('/repo');
      const [first, second] = shown();
      expect(shown()).toHaveLength(2);
      if (!first || !second) throw new Error('Expected two draft views');
      expect(first).not.toBe(second);
      // The single tab shows the second draft, which therefore receives new context.
      expect(posted).toContainEqual({
        type: 'editor-tabs/state',
        payload: {
          open: true,
          sessionIds: [],
          openSessionIds: [],
          draftViewIds: [first, second],
          activeDraftViewId: second,
        },
      });
      await provider.handleMessage({ type: 'chat/reveal-draft', payload: { viewId: first } });
      await provider.handleMessage({ type: 'chat/reveal-draft', payload: { viewId: second } });
      expect(shown()).toEqual([first, second, first, second]);
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
    } finally {
      await provider.dispose();
    }
  });

  it('reveals separate editor drafts and replaces a submitted draft with its session', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const tabs = () =>
      posted.map(parseExtensionMessage).findLast((message) => message?.type === 'editor-tabs/state')
        ?.payload;
    try {
      await provider.openNewEditor();
      await provider.openNewEditor('/repo');
      second.setActive(true);
      second.receive({ type: 'webview/focus', payload: { focused: true } });
      const [firstId, secondId] = tabs()?.draftViewIds ?? [];
      if (!firstId || !secondId) throw new Error('Expected two draft views');
      expect(secondId).not.toBe(firstId);
      expect(tabs()?.activeDraftViewId).toBe(secondId);
      await provider.handleMessage({ type: 'chat/reveal-draft', payload: { viewId: firstId } });
      expect(first.panel.reveal).toHaveBeenCalledWith(first.panel.viewColumn, false);
      expect(second.panel.reveal).not.toHaveBeenCalled();

      second.receive({
        type: 'editor/route-changed',
        payload: { route: { type: 'session', sessionId: 'ses_created', title: 'Created' } },
      });
      await waitFor(() =>
        expect(tabs()).toMatchObject({
          draftViewIds: [firstId],
          activeSessionId: 'ses_created',
          openSessionIds: ['ses_created'],
        })
      );
      await provider.handleMessage({ type: 'chat/reveal-draft', payload: { viewId: secondId } });
      expect(second.panel.reveal).not.toHaveBeenCalled();
      first.panel.dispose();
      expect(tabs()?.draftViewIds).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('marks the editor chat that receives context until another chat takes focus', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const tabs = () =>
      posted.map(parseExtensionMessage).findLast((message) => message?.type === 'editor-tabs/state')
        ?.payload;
    const openSession = async (editor: ReturnType<typeof createPanel>, sessionId: string) => {
      await provider.openNewEditor();
      editor.receive({
        type: 'editor/route-changed',
        payload: { route: { type: 'session', sessionId, title: sessionId } },
      });
      await waitFor(() => expect(tabs()?.openSessionIds).toContain(sessionId));
    };
    try {
      await openSession(first, 'ses_first');
      await openSession(second, 'ses_second');

      // An active tab that never had focus does not receive context, so it is not marked.
      first.setActive(true);
      expect(tabs()?.activeSessionId).toBeUndefined();
      expect(provider.captureContextTarget()).toBe('sidebar');

      first.receive({ type: 'webview/focus', payload: { focused: true } });
      await waitFor(() => expect(tabs()?.activeSessionId).toBe('ses_first'));
      const target = provider.captureContextTarget();
      expect(target).not.toBe('sidebar');

      // Focus moves to a text editor, such as a Flat Review diff, that hides the chat tab.
      first.receive({ type: 'webview/focus', payload: { focused: false } });
      first.setActive(false);
      first.setVisible(false);
      expect(tabs()?.activeSessionId).toBe('ses_first');
      expect(provider.captureContextTarget()).toBe(target);
      first.setVisible(true);

      second.receive({ type: 'webview/focus', payload: { focused: true } });
      await waitFor(() => expect(tabs()?.activeSessionId).toBe('ses_second'));

      // The sidebar, not an editor chat, decides where context goes after it had focus.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      expect(provider.captureContextTarget()).toBe('sidebar');
      expect(tabs()?.activeSessionId).toBeUndefined();

      first.receive({ type: 'webview/focus', payload: { focused: true } });
      await waitFor(() => expect(tabs()?.activeSessionId).toBe('ses_first'));
      expect(provider.captureContextTarget()).toBe(target);
      first.panel.dispose();
      await waitFor(() => expect(tabs()?.activeSessionId).toBeUndefined());
    } finally {
      await provider.dispose();
    }
  });

  it('updates the session list when a draft becomes a session that another tab shows', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const existing = createPanel();
    const draft = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(existing.panel)
      .mockReturnValueOnce(draft.panel);
    const tabs = () =>
      posted.map(parseExtensionMessage).findLast((message) => message?.type === 'editor-tabs/state')
        ?.payload;
    try {
      await provider.openSessionInEditor('ses_shared', 'Shared');
      await provider.openNewEditor();
      draft.receive({ type: 'webview/focus', payload: { focused: true } });
      await waitFor(() => expect(tabs()?.activeDraftViewId).toBeDefined());

      draft.receive({
        type: 'editor/route-changed',
        payload: { route: { type: 'session', sessionId: 'ses_shared', title: 'Shared' } },
      });

      expect(draft.panel.dispose).toHaveBeenCalledOnce();
      expect(existing.panel.reveal).toHaveBeenCalled();
      expect(tabs()).toMatchObject({ openSessionIds: ['ses_shared'] });
      expect(tabs()?.draftViewIds).toBeUndefined();
      expect(tabs()?.activeDraftViewId).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('keeps one unsent draft for New Chat and removes it everywhere when closed', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    const third = createPanel();
    const createPanelMock = getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel)
      .mockReturnValueOnce(third.panel);
    const tabs = () =>
      posted.map(parseExtensionMessage).findLast((message) => message?.type === 'editor-tabs/state')
        ?.payload;
    try {
      await provider.openNewEditor();
      await provider.openNewEditor();
      await provider.openNewEditor();
      expect(createPanelMock).toHaveBeenCalledOnce();
      expect(first.panel.reveal).toHaveBeenCalledTimes(2);
      const [draftId] = tabs()?.draftViewIds ?? [];
      expect(tabs()?.draftViewIds).toEqual([draftId]);

      // A folder-specific draft is separate, and New Chat prefers the draft on screen.
      await provider.openNewEditor('/repo-b');
      expect(createPanelMock).toHaveBeenCalledTimes(2);
      second.setActive(true);
      await provider.openNewEditor();
      expect(second.panel.reveal).toHaveBeenCalledOnce();
      expect(first.panel.reveal).toHaveBeenCalledTimes(2);

      // A plan always gets its own draft.
      await provider.openNewEditor(undefined, { prompt: 'Implement the plan' });
      expect(createPanelMock).toHaveBeenCalledTimes(3);

      if (!draftId) throw new Error('Expected a draft view');
      await provider.handleMessage({ type: 'chat/close-draft', payload: { viewId: draftId } });
      expect(first.panel.dispose).toHaveBeenCalledOnce();
      expect(tabs()?.draftViewIds).not.toContain(draftId);
      expect(tabs()?.draftViewIds).toHaveLength(2);
    } finally {
      await provider.dispose();
    }
  });

  it('wakes a chat closed with the single chat tab as it was when its conversation reopens', async () => {
    const vscode = getVscodeMock();
    const storage = new Map<string, unknown>();
    const { provider } = await createSidebarProviderInstance({
      singleChatTab: true,
      workspaceState: createStoredWorkspaceState(storage),
    });
    const first = createPanel();
    const second = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const image = {
      id: 'img-1',
      url: 'data:image/png;base64,AA==',
      mime: 'image/png',
      filename: 'image.png',
      size: 1,
    };
    const renders = (editor: ReturnType<typeof createPanel>) =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; value: string; state?: unknown })
        .filter((message) => message.type === 'render');
    const frameFor = (editor: ReturnType<typeof createPanel>, sessionId: string) =>
      renders(editor).find((message) => message.value.includes(`"sessionId":"${sessionId}"`));
    const draftState = { 'opencode.inputDraft:alpha': 'half-written question' };
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      first.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(frameFor(first, 'ses_a')).toBeDefined());
      const alpha = frameFor(first, 'ses_a')!.id;
      first.receive({ type: 'frame-state', id: alpha, state: draftState });
      first.receive({
        type: 'frame',
        id: alpha,
        message: { type: 'composer/images-update', payload: { images: [image] } },
      });
      provider.postDroppedFiles(
        [{ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' }],
        alpha
      );
      await provider.openSessionInEditor('ses_b', 'Beta');
      await waitFor(() => expect(frameFor(first, 'ses_b')).toBeDefined());

      // The tab's close button disposes every chat in it.
      first.panel.dispose();
      // A sleeping chat keeps its images in memory only.
      await waitFor(() =>
        expect(Object.keys(asRecord(storage.get('opencode.inputDraftImages')) ?? {})).not.toContain(
          alpha
        )
      );
      await provider.openSessionInEditor('ses_a', 'Alpha');
      second.receive({ type: 'container-ready', instanceId: 'second' });

      await waitFor(() => expect(frameFor(second, 'ses_a')).toBeDefined());
      const woken = frameFor(second, 'ses_a')!;
      expect(woken.id).toBe(alpha);
      expect(woken.state).toEqual(draftState);
      expect(woken.value).toContain('"/repo/a.ts"');
      second.receive({ type: 'frame', id: alpha, message: { type: 'ready' } });
      await waitFor(() =>
        expect(second.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'message',
            id: alpha,
            value: { type: 'composer/images-sync', payload: { images: [image] } },
          })
        )
      );
      // Only the reopened conversation comes back.
      expect(frameFor(second, 'ses_b')).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('does not wake a sleeping chat in another folder of a moved conversation', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const first = createPanel();
    const second = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const renders = (editor: ReturnType<typeof createPanel>) =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; state?: unknown })
        .filter((message) => message.type === 'render');
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha', undefined, undefined, '/repo-a');
      first.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(renders(first)).toHaveLength(1));
      const alpha = renders(first)[0]!.id;
      first.receive({ type: 'frame-state', id: alpha, state: { draft: 'from repo-a' } });
      first.panel.dispose();

      await provider.openSessionInEditor('ses_a', 'Alpha', undefined, undefined, '/repo-b');
      second.receive({ type: 'container-ready', instanceId: 'second' });
      await waitFor(() => expect(renders(second)).toHaveLength(1));
      expect(renders(second)[0]!.id).not.toBe(alpha);
      expect(renders(second)[0]!.state).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('forgets a sleeping chat when its conversation moves to the recycle bin', async () => {
    const vscode = getVscodeMock();
    const session = {
      id: 'ses_a',
      slug: 'alpha',
      projectID: 'project',
      directory: '/repo',
      title: 'Alpha',
      version: '2',
      time: { created: 1, updated: 2 },
    };
    const server = createServer({
      request: vi.fn(async (method: string, path: string) => {
        if (method === 'GET' && path.startsWith('/session/ses_a/children')) return [];
        if (method === 'GET' && path.startsWith('/session/ses_a')) return session;
        if (method === 'GET' && path.startsWith('/session/status')) return {};
        if (method === 'GET' && path.startsWith('/session')) return [session];
        return true;
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server, singleChatTab: true });
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const renders = (editor: ReturnType<typeof createPanel>) =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; state?: unknown })
        .filter((message) => message.type === 'render');
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      first.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(renders(first)).toHaveLength(1));
      const alpha = renders(first)[0]!.id;
      first.receive({ type: 'frame-state', id: alpha, state: { draft: 'x' } });
      first.panel.dispose();

      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 9100, method: 'DELETE', path: '/session/ses_a?directory=%2Frepo' },
      });
      await waitFor(() =>
        expect(posted).toContainEqual({ type: 'api/response', payload: { id: 9100, data: true } })
      );

      await provider.openSessionInEditor('ses_a', 'Alpha');
      second.receive({ type: 'container-ready', instanceId: 'second' });
      await waitFor(() => expect(renders(second)).toHaveLength(1));
      expect(renders(second)[0]!.id).not.toBe(alpha);
    } finally {
      await provider.dispose();
    }
  });

  it('forgets a sleeping chat when its conversation is deleted', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const first = createPanel();
    const second = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const renders = (editor: ReturnType<typeof createPanel>) =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; state?: unknown })
        .filter((message) => message.type === 'render');
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      first.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(renders(first)).toHaveLength(1));
      const alpha = renders(first)[0]!.id;
      first.receive({ type: 'frame-state', id: alpha, state: { draft: 'x' } });
      first.panel.dispose();
      provider.post({
        type: 'server/event',
        payload: { type: 'session.deleted', properties: { info: { id: 'ses_a' } } } as never,
      });

      await provider.openSessionInEditor('ses_a', 'Alpha');
      second.receive({ type: 'container-ready', instanceId: 'second' });
      await waitFor(() => expect(renders(second)).toHaveLength(1));
      expect(renders(second)[0]!.id).not.toBe(alpha);
      expect(renders(second)[0]!.state).toBeUndefined();
    } finally {
      await provider.dispose();
    }
  });

  it('reuses one pinned tab without changing Active on open, switch or close', async () => {
    const vscode = getVscodeMock();
    const storage = new Map<string, unknown>([
      ['opencode.workingSessionIds', ['ses_a']],
      ['opencode.singleChatTab', true],
    ]);
    const { provider, workspaceState } = await createSidebarProviderInstance({
      workspaceState: createStoredWorkspaceState(storage),
    });
    const editor = createPanel();
    editor.setActive(true);
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(editor.panel)
      .mockReturnValueOnce(createPanel().panel)
      .mockReturnValueOnce(createPanel().panel);
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      editor.receive({ type: 'container-ready', instanceId: 'original' });
      await provider.openSessionInEditor('ses_b', 'Beta');
      expect(editor.panel.title).toBe('Beta');
      await provider.openSessionInEditor('ses_a', 'Alpha');
      expect(editor.panel.title).toBe('Alpha');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith('workbench.action.pinEditor');
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith('moveActiveEditor', {
        by: 'tab',
        to: 'first',
      });
      const shows = editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string })
        .filter((m) => m.type === 'show');
      expect(shows).toHaveLength(3);
      expect(shows[0]!.id).toBe(shows[2]!.id);
      expect(shows[0]!.id).not.toBe(shows[1]!.id);
      editor.panel.webview.postMessage.mockClear();
      editor.receive({ type: 'container-ready', instanceId: 'moved' });
      editor.receive({ type: 'container-ready', instanceId: 'moved' });
      const restored = editor.panel.webview.postMessage.mock.calls.map(
        ([message]) => message as { type: string; id: string }
      );
      expect(restored.filter((m) => m.type === 'render').map((m) => m.id)).toEqual([
        shows[0]!.id,
        shows[1]!.id,
      ]);
      expect(restored.filter((m) => m.type === 'show').map((m) => m.id)).toEqual([shows[0]!.id]);
      await provider.setSingleChatTab(false);
      editor.panel.dispose();
      await provider.openSessionInEditor('ses_a', 'Alpha');
      await provider.openSessionInEditor('ses_b', 'Beta');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(3);
      expect(storage.get('opencode.workingSessionIds')).toEqual(['ses_a']);
      expect(workspaceState.update).not.toHaveBeenCalledWith(
        'opencode.workingSessionIds',
        expect.anything()
      );
    } finally {
      await provider.dispose();
    }
  });

  it('applies a single chat tab mode change to the next chat and leaves open tabs alone', async () => {
    const vscode = getVscodeMock();
    const storage = new Map<string, unknown>();
    const { provider } = await createSidebarProviderInstance({
      workspaceState: createStoredWorkspaceState(storage),
    });
    const regular = createPanel();
    const shared = createPanel();
    const separate = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(regular.panel)
      .mockReturnValueOnce(shared.panel)
      .mockReturnValueOnce(separate.panel);
    try {
      expect(provider.isSingleChatTabEnabled()).toBe(false);
      await provider.openSessionInEditor('ses_a', 'Alpha');
      await waitFor(() => expect(regular.panel.webview.html).toContain('opencode-editor-surface'));

      await provider.setSingleChatTab(true);
      expect(storage.get('opencode.singleChatTab')).toBe(true);
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
        'setContext',
        'opencode:singleChatTab',
        true
      );
      await provider.openSessionInEditor('ses_b', 'Beta');
      expect(shared.panel.webview.html).toContain('container-ready');
      expect(shared.panel.title).toBe('Beta');
      // A recreated shared container reloads only its own chats, not the regular tab.
      const { WebviewSession } = await import('./webview-session');
      const reload = vi.spyOn(WebviewSession.prototype, 'reload').mockResolvedValue(undefined);
      shared.receive({ type: 'container-ready', instanceId: 'first' });
      shared.receive({ type: 'container-ready', instanceId: 'second' });
      expect(reload).toHaveBeenCalledOnce();
      reload.mockRestore();
      await provider.openSessionInEditor('ses_a', 'Alpha');
      expect(regular.panel.reveal).toHaveBeenCalled();
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);

      await provider.setSingleChatTab(false);
      expect(vscode.commands.executeCommand).toHaveBeenLastCalledWith(
        'setContext',
        'opencode:singleChatTab',
        false
      );
      await provider.openSessionInEditor('ses_c', 'Gamma');
      await waitFor(() => expect(separate.panel.webview.html).toContain('opencode-editor-surface'));
      expect(shared.panel.title).toBe('Beta');
      await provider.openSessionInEditor('ses_b', 'Beta');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(3);
    } finally {
      await provider.dispose();
    }
  });

  it('discards a sleeping chat when its conversation opens in a separate tab', async () => {
    const vscode = getVscodeMock();
    const storage = new Map<string, unknown>([['opencode.singleChatTab', true]]);
    const { provider } = await createSidebarProviderInstance({
      workspaceState: createStoredWorkspaceState(storage),
    });
    const shared = createPanel();
    shared.setActive(true);
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(shared.panel)
      .mockReturnValueOnce(createPanel().panel);
    const sleepingChats = () =>
      (provider as unknown as { sleepingChats: Map<string, unknown> }).sleepingChats;
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      shared.receive({ type: 'container-ready', instanceId: 'first' });
      const id = shared.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string })
        .find((message) => message.type === 'show')!.id;
      shared.receive({ type: 'frame-state', id, state: { draft: 'old draft' } });

      await provider.setSingleChatTab(false);
      shared.panel.dispose();
      expect(sleepingChats().size).toBe(1);
      await provider.openSessionInEditor('ses_a', 'Alpha');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledTimes(2);
      expect(sleepingChats().size).toBe(0);
    } finally {
      await provider.dispose();
    }
  });

  it('drops a restored single chat tab container after the mode was turned off', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance();
    const container = createPanel();
    try {
      await provider.deserializeWebviewPanel(container.panel as never, {
        'opencode.singleChatContainer': true,
      });
      expect(container.panel.dispose).toHaveBeenCalledOnce();
      expect(container.panel.webview.html).toBe('');
      expect(vscode.window.createWebviewPanel).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('excludes selected providers only from visible chats in this window', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { ProviderLimitStatusBar } = await import('./provider-limits/status-bar');
    const excluded = vi.spyOn(ProviderLimitStatusBar.prototype, 'setVisibleChatProviders');
    const sidebar = createPanel();
    const editor = createPanel();
    try {
      await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
      await waitFor(() => expect(sidebar.panel.webview.html).toContain('documentId'));
      sidebar.ready();
      sidebar.receive({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'openai', modelID: 'gpt' },
        },
      });
      await waitFor(() => expect(excluded).toHaveBeenLastCalledWith(['openai']));

      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      await provider.openNewEditor();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      editor.receive({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'anthropic', modelID: 'claude' },
        },
      });
      await waitFor(() => expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']));
      editor.setVisible(false);
      expect(excluded).toHaveBeenLastCalledWith(['openai']);
      editor.setVisible(true);
      expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']);
      sidebar.setVisible(false);
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      sidebar.setVisible(true);
      expect(excluded).toHaveBeenLastCalledWith(['openai', 'anthropic']);

      await provider.handleMessage({
        type: 'commands/state',
        payload: {
          canAbort: false,
          canSwitchSessions: false,
          model: { providerID: 'openai', modelID: 'gpt' },
          modelVisible: false,
        },
      });
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      await provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      expect(excluded).toHaveBeenLastCalledWith(['anthropic']);
      editor.panel.dispose();
      expect(excluded).toHaveBeenLastCalledWith([]);
    } finally {
      excluded.mockRestore();
      await provider.dispose();
    }
  });

  it('marks a fork active and has every view reload its session list', async () => {
    const fork = {
      id: 'fork-a',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Fork of the chat',
      version: '2',
      time: { created: 3, updated: 3 },
      metadata: { opencode: { schemaVersion: 1, workspaceScope: 'folder' } },
    };
    const { provider, server } = await createSidebarProviderInstance();
    server.request.mockImplementation(async (method: string, path: string) => {
      if (method === 'GET' && path.startsWith('/session/session-a'))
        return { id: 'session-a', directory: '/repo' };
      if (method === 'POST' && path.startsWith('/session/session-a/fork')) return fork;
      if (method === 'GET' && path.startsWith('/session/fork-a')) return fork;
      if (method === 'PATCH' && path.startsWith('/session/fork-a')) return fork;
      throw new Error(`Unexpected request: ${method} ${path}`);
    });
    const { posted } = attachTestView(provider);
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9019,
          method: 'POST',
          path: '/session/session-a/fork?directory=%2Frepo',
          body: {},
        },
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: { id: 9019, data: expect.objectContaining({ id: 'fork-a' }) },
      });
      // session.forked carries no session row; the lists reload instead of waiting for it.
      expect(posted).toContainEqual({ type: 'session/catalog-invalidated' });
      expect(posted).toContainEqual({
        type: 'working-sessions/sync',
        payload: { sessionIds: expect.arrayContaining(['fork-a']) },
      });
    } finally {
      await provider.dispose();
    }
  });

  it('persists hiding a moved link and invalidates lists without changing the conversation', async () => {
    const workspaceState = createWorkspaceState();
    const moved = {
      id: 'moved',
      projectID: 'project-1',
      directory: '/outside',
      title: 'Moved chat',
      version: '2',
      time: { created: 1, updated: 2 },
      transfer: { originDirectory: '/repo', available: false },
    };
    workspaceState.get.mockImplementation((key, fallback) =>
      key === 'opencode.sessionTransfers'
        ? [{ server: 'http://127.0.0.1:4096', origins: ['/repo'], session: moved }]
        : fallback
    );
    const { provider, server } = await createSidebarProviderInstance({ workspaceState });
    const { posted } = attachTestView(provider);
    try {
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 9020,
          method: 'POST',
          path: '/opencode/session-transfer/hide?directory=%2Frepo',
          body: { sessionID: 'moved' },
        },
      });
      expect(workspaceState.update).toHaveBeenCalledWith('opencode.sessionTransfers', [
        {
          server: server.url,
          origins: ['/repo'],
          hiddenOrigins: ['/repo'],
          session: moved,
        },
      ]);
      expect(posted).toContainEqual({ type: 'session/catalog-invalidated' });
      expect(posted).toContainEqual({ type: 'api/response', payload: { id: 9020, data: true } });
      expect(server.request).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('records the original folder even when a different workspace folder is selected', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/other';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo', path: '/repo' },
      { name: 'Other', path: '/other' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' || path === '/other' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({
        id: 'session-1',
        directory: '/outside',
        projectID: 'project-1',
        title: 'Transferred chat',
        version: '2',
        time: { created: 1, updated: 2 },
      })),
    });
    const { provider, workspaceState } = await createSidebarProviderInstance({
      contextProvider,
      server,
    });
    try {
      provider.post({
        type: 'server/event',
        payload: {
          type: 'session.next.moved',
          workspaceDirectory: '/repo',
          properties: { sessionID: 'session-1', location: { directory: '/outside' } },
        },
      });
      await waitFor(() =>
        expect(workspaceState.update).toHaveBeenCalledWith('opencode.sessionTransfers', [
          expect.objectContaining({
            origins: ['/repo'],
            session: expect.objectContaining({
              transfer: { originDirectory: '/repo', available: false },
            }),
          }),
        ])
      );
    } finally {
      await provider.dispose();
    }
  });

  it('does not turn an unverified editor route into a transfer read capability', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({ id: 'foreign', directory: '/outside' })),
    });
    const { provider, workspaceState } = await createSidebarProviderInstance({
      contextProvider,
      server,
    });
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('foreign', undefined, undefined, undefined, '/repo');
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      provider.post({
        type: 'server/event',
        payload: {
          type: 'session.next.moved',
          workspaceDirectory: '/outside',
          properties: { sessionID: 'foreign', location: { directory: '/outside' } },
        },
      });
      await Promise.resolve();
      expect(server.request).not.toHaveBeenCalledWith('GET', '/session/foreign');
      expect(workspaceState.update).not.toHaveBeenCalledWith(
        'opencode.sessionTransfers',
        expect.anything()
      );
    } finally {
      await provider.dispose();
    }
  });
  it.each([
    ['/other', true],
    ['/outside', true],
    ['/worktrees/feature', true],
    ['/unverified', false],
  ] as const)(
    'handles an active conversation moving to %s without treating it as deleted',
    async (directory, available) => {
      const contextProvider = createContextProvider();
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' || path === '/other' ? path : null
      );
      const server = createServer({
        request: vi.fn(async (_method, path, _body, options) => {
          if (path === '/project/current') return { id: 'project-1', worktree: '/repo' };
          if (path === '/project') return [{ id: 'project-1', vcs: 'git' }];
          if (path.startsWith('/experimental/worktree'))
            return [{ directory: '/worktrees/feature', strategy: 'git' }];
          return {
            id: 'session-1',
            directory,
            projectID:
              directory === '/unverified' && options?.directory === '/repo'
                ? 'different-project'
                : 'project-1',
            title: 'Transferred chat',
            version: '2',
            time: { created: 1, updated: 2 },
          };
        }),
      });
      const { provider } = await createSidebarProviderInstance({ contextProvider, server });
      const editor = createPanel();
      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      try {
        await provider.openSessionInEditor(
          'session-1',
          'Transferred chat',
          undefined,
          undefined,
          '/repo'
        );
        await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
        editor.ready();
        const move = {
          type: 'server/event',
          payload: {
            type: 'session.next.moved',
            seq: 9,
            workspaceDirectory: '/repo',
            properties: { sessionID: 'session-1', location: { directory } },
          },
        } as const;
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
          provider.post(move);
          expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
            type: 'server/event',
            payload: {
              type: 'session.next.moved',
              properties: { sessionID: 'session-1' },
              seq: 9,
              sequenceOnly: true,
            },
          });
          // Under fake timers each poll also advances the fake clock.
          await vi.waitFor(() =>
            expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
              type: 'session/transferred',
              payload: { sessionId: 'session-1', directory, available },
            })
          );
          // Let time pass so a delayed close of the moved conversation's panel would show.
          await vi.advanceTimersByTimeAsync(1_000);
        } finally {
          vi.useRealTimers();
        }
        expect(editor.panel.dispose).not.toHaveBeenCalled();
        if (directory === '/outside' || directory === '/unverified') {
          expect(server.request).toHaveBeenCalledWith(
            'GET',
            '/session/session-1',
            undefined,
            expect.objectContaining({ directory: '/repo' })
          );
          expect(
            server.request.mock.calls.some(([, , , options]) => options?.directory === directory)
          ).toBe(false);
        }
        expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
          'vscode.openFolder',
          expect.anything(),
          expect.anything()
        );
        editor.panel.webview.postMessage.mockClear();
        provider.post(move);
        await Promise.resolve();
        expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'session/transferred' })
        );
        if (directory === '/outside' || !available) {
          await provider.handleMessage({
            type: 'session/open-transferred',
            payload: { sessionId: 'foreign' },
          });
          expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
            'vscode.openFolder',
            expect.anything(),
            expect.anything()
          );
          editor.receive({ type: 'session/open-transferred', payload: { sessionId: 'session-1' } });
          await waitFor(() =>
            expect(getVscodeMock().commands.executeCommand).toHaveBeenCalledWith(
              'vscode.openFolder',
              expect.objectContaining({ fsPath: directory }),
              true
            )
          );
        }
        expect(server.request.mock.calls.every(([method]) => method === 'GET')).toBe(true);
      } finally {
        await provider.dispose();
      }
    }
  );

  it('ignores foreign and obsolete session moves', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
      path === '/repo' ? path : null
    );
    const server = createServer({
      request: vi.fn(async () => ({ id: 'session-1', directory: '/newer' })),
    });
    const { provider } = await createSidebarProviderInstance({ server, contextProvider });
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    // Move events start this handler without awaiting it.
    const transfers = vi.spyOn(
      provider as unknown as {
        handleSessionTransfer(sessionId: string, directory: string): Promise<void>;
      },
      'handleSessionTransfer'
    );
    try {
      await provider.openSessionInEditor('session-1', undefined, undefined, undefined, '/repo');
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        for (const sessionID of ['foreign', 'session-1'])
          provider.post({
            type: 'server/event',
            payload: {
              type: 'session.next.moved',
              workspaceDirectory: sessionID === 'session-1' ? '/repo' : '/outside',
              properties: { sessionID, location: { directory: '/obsolete' } },
            },
          });
        // Under fake timers each poll also advances the fake clock.
        await vi.waitFor(() =>
          expect(server.request).toHaveBeenCalledWith('GET', '/session/session-1')
        );
        expect(transfers).toHaveBeenCalledWith('session-1', '/obsolete', expect.anything());
        await Promise.allSettled(transfers.mock.results.map((result) => result.value));
        // Let time pass after the refused move, so a later transfer notice would show.
        await vi.advanceTimersByTimeAsync(1_000);
      } finally {
        vi.useRealTimers();
      }
      expect(server.request).not.toHaveBeenCalledWith('GET', '/session/foreign');
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session/transferred' })
      );
    } finally {
      await provider.dispose();
    }
  });
  it('refreshes only the requesting tab when a request finds a moved conversation', async () => {
    const { provider } = await createSidebarProviderInstance();
    const requesting = createPanel();
    const other = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(requesting.panel)
      .mockReturnValueOnce(other.panel);
    try {
      await provider.openSessionInEditor('session-1', undefined, undefined, undefined, '/repo');
      await provider.openSessionInEditor('session-2', undefined, undefined, undefined, '/repo');
      await waitFor(() => expect(other.panel.webview.html).toContain('documentId'));
      requesting.ready();
      other.ready();
      const { endpoints } = provider as unknown as {
        endpoints: Set<{
          surface: string;
          route: { type: string; sessionId?: string };
          restProxy: { callbacks: RestProxyCallbacks };
        }>;
      };
      const endpoint = [...endpoints].find(
        (entry) => entry.surface === 'editor' && entry.route.sessionId === 'session-1'
      );
      requesting.panel.webview.postMessage.mockClear();
      other.panel.webview.postMessage.mockClear();

      endpoint?.restProxy.callbacks.sessionRelocated?.('session-1', '/repo/nested');

      expect(requesting.panel.webview.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'session/transferred',
        payload: { sessionId: 'session-1', directory: '/repo/nested', available: true },
      });
      expect(other.panel.webview.postMessage).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('opens a session by ID in an editor tab for its recorded workspace', async () => {
    const { provider, server, contextProvider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const open = vi.spyOn(provider, 'openSessionInEditor');
    try {
      server.request.mockResolvedValue({ id: 'ses_1', directory: '/second' });
      await provider.openSession('ses_1');
      expect(open).toHaveBeenCalledExactlyOnceWith(
        'ses_1',
        undefined,
        undefined,
        'ses_1',
        '/second'
      );
      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
      await waitFor(() => expect(editor.panel.webview.html).toContain('"sessionId":"ses_1"'));
      // The session list keeps its workspace and never opens the chat itself.
      expect(contextProvider.selectWorkspace).not.toHaveBeenCalled();
      await provider.handleMessage({ type: 'ready' });
      await provider.handleMessage({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      expect(posted).not.toContainEqual(expect.objectContaining({ type: 'command/open-session' }));
      expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
        'opencode.chat.focusInput'
      );
    } finally {
      await provider.dispose();
    }
  });

  it('reveals an existing editor and routes to the requested child instead of opening a duplicate', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('root', 'Root', undefined, 'root', '/repo');
      server.request.mockResolvedValue({ id: 'child', parentID: 'root', directory: '/repo' });
      await provider.openSession('child', '/repo');
      expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(editor.panel.dispose).not.toHaveBeenCalled();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      editor.receive({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: false, model: null },
      });
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/open-session',
          payload: { sessionId: 'child', directory: '/repo' },
        })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('rejects foreign, mismatched and unknown sessions without changing the active chat', async () => {
    const { provider, contextProvider, server } = await createSidebarProviderInstance();
    try {
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path) =>
        path === '/repo' ? path : null
      );
      await expect(provider.openSession('ses_1', '/foreign')).rejects.toThrow(
        'not open in this window'
      );
      expect(server.request).not.toHaveBeenCalled();
      server.request.mockResolvedValue({ id: 'ses_1', directory: '/foreign' });
      await expect(provider.openSession('ses_1')).rejects.toThrow('not open in this window');
      await expect(provider.openSession('ses_1', '/repo')).rejects.toThrow('requested directory');
      server.request.mockResolvedValue(null);
      await expect(provider.openSession('missing')).rejects.toThrow('missing');
      expect(contextProvider.selectWorkspace).not.toHaveBeenCalled();
      expect(getVscodeMock().commands.executeCommand).not.toHaveBeenCalledWith(
        'opencode.chat.focusInput'
      );
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('notification clicks reveal the existing root panel and route to its child chat', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.openSessionInEditor('root', 'Root chat', undefined, 'root', '/repo');
      const open = vi.spyOn(provider, 'openSessionInEditor');
      const handler = vscode.window.registerUriHandler.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error('Missing notification URI handler');
      await handler.handleUri({
        authority: 'kiakimov.opencode',
        path: '/notification',
        query: 'session=child&root=root&directory=%2Frepo',
      } as never);
      expect(open).toHaveBeenCalledExactlyOnceWith('child', undefined, undefined, 'root', '/repo');
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
      expect(editor.panel.dispose).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('restores only the saved reverse flag when window chats are reopened', async () => {
    const values = new Map<string, unknown>();
    const globalState = createWorkspaceState();
    globalState.get.mockImplementation((key, fallback) => values.get(key) ?? fallback);
    globalState.update.mockImplementation(async (key, value) => {
      values.set(key, value);
    });
    const vscode = getVscodeMock();
    for (const [source, reversed] of [
      ['Dark Modern', false],
      ['Light+', true],
      ['Dark 2026', false],
    ] as const) {
      const { provider } = await createSidebarProviderInstance({ globalState });
      await vscode.workspace.getConfiguration('workbench').update('colorTheme', source);
      const editor = createPanel();
      vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
      await provider.openNewWindow();
      await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
      editor.ready();
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              windowChatTheme: expect.objectContaining({ source, reversed }),
            }),
          })
        )
      );
      editor.receive({ type: 'window-chat-theme/set-reversed', payload: { reversed: !reversed } });
      expect(values.get('opencode.windowChatThemeReversed')).toBe(!reversed);
      expect(globalState.update).toHaveBeenCalledWith(
        'opencode.windowChatThemeReversed',
        !reversed
      );
      editor.panel.dispose();
      await provider.dispose();
    }
  });

  it('refreshes an open window counterpart after the configured theme catches up with its kind', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    await vscode.workspace.getConfiguration('workbench').update('colorTheme', 'Dark Modern');
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openNewWindow();
    await waitFor(() => expect(editor.panel.webview.html).toContain('documentId'));
    editor.ready();
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: expect.objectContaining({
            windowChatTheme: expect.objectContaining({ source: 'Dark Modern' }),
          }),
        })
      )
    );
    const changeConfiguredTheme = async (theme: string) => {
      await vscode.workspace.getConfiguration('workbench').update('colorTheme', theme);
      editor.panel.webview.postMessage.mockClear();
      // Notify every subscriber, including those registered when the editor opens.
      for (const [listener] of vscode.workspace.onDidChangeConfiguration.mock.calls) {
        listener?.({ affectsConfiguration: (key) => key === 'workbench.colorTheme' });
      }
    };
    try {
      vscode.window.activeColorTheme.kind = vscode.ColorThemeKind.Light;
      await changeConfiguredTheme('Light Modern');
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              theme: 'light',
              windowChatTheme: expect.objectContaining({ source: 'Light Modern' }),
            }),
          })
        )
      );
      // A same-kind change has no active-color-theme event, but still changes the pair.
      await changeConfiguredTheme('Light+');
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'theme/update',
            payload: expect.objectContaining({
              theme: 'light',
              windowChatTheme: expect.objectContaining({ source: 'Light+' }),
            }),
          })
        )
      );
    } finally {
      vscode.window.activeColorTheme.kind = vscode.ColorThemeKind.Dark;
      editor.panel.dispose();
      await provider.dispose();
    }
  });

  it('offers a local theme toggle only to window chats and drops it when that panel closes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const windowEditor = createPanel();
    const regularEditor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(windowEditor.panel)
      .mockReturnValueOnce(regularEditor.panel);
    await provider.openNewWindow();
    await waitFor(() => expect(windowEditor.panel.webview.html).toContain('documentId'));
    windowEditor.ready();
    await waitFor(() =>
      expect(windowEditor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: expect.objectContaining({ windowChatTheme: expect.any(Object) }),
        })
      )
    );
    windowEditor.panel.dispose();
    await provider.openNewEditor();
    await waitFor(() => expect(regularEditor.panel.webview.html).toContain('documentId'));
    regularEditor.ready();
    await waitFor(() =>
      expect(regularEditor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'theme/update',
          payload: { theme: 'dark', windowChatTheme: undefined },
        })
      )
    );
  });

  it('moves an existing session editor into a compact window without duplicating it', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('session-1');
    await provider.openSessionInEditor(
      'session-1',
      undefined,
      undefined,
      undefined,
      undefined,
      true
    );
    expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
    expect(editor.panel.reveal).toHaveBeenCalledWith(editor.panel.viewColumn, false);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.moveEditorToNewWindow'
    );
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
      'workbench.action.enableCompactAuxiliaryWindow'
    );
  });

  it('enables compact mode only after moving the new editor into its window', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const moveStarted = deferred<void>();
    const moved = deferred<void>();
    vscode.commands.executeCommand.mockImplementation(async (command?: string) => {
      if (command === 'workbench.action.moveEditorToNewWindow') {
        moveStarted.resolve();
        await moved.promise;
      }
      return undefined;
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const opening = provider.openNewWindow();
      await moveStarted.promise;
      // Let time pass while the move is still pending, so a delayed activation would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(editor.panel.reveal).toHaveBeenCalledWith(editor.panel.viewColumn, false);
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith(
        'workbench.action.enableCompactAuxiliaryWindow'
      );
      moved.resolve();
      await opening;
      expect(vscode.commands.executeCommand).toHaveBeenCalledWith(
        'workbench.action.enableCompactAuxiliaryWindow'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('loads folder read status from global storage in a separate multi-root workspace', async () => {
    const values = new Map<string, unknown>();
    const globalState = createWorkspaceState();
    globalState.get.mockImplementation((key, fallback) => values.get(key) ?? fallback);
    globalState.update.mockImplementation(async (key, value) => {
      values.set(key, value);
    });
    const folder = await createSidebarProviderInstance({ globalState });
    await folder.provider.handleMessage({
      type: 'session-read-state/update',
      payload: { sessionId: 'project-chat', seenAt: 200 },
    });
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const workspace = await createSidebarProviderInstance({
      globalState: folder.globalState,
      contextProvider,
    });
    expect(workspace.workspaceState).not.toBe(folder.workspaceState);
    const editor = await openNewEditorPanel(workspace.provider);
    expect(editor.panel.webview.html).toContain('"sessionReadState":{"project-chat":200}');
  });

  it('shares read status between windows through the locked global storage file', async () => {
    const fs = await vi.importActual<typeof FsPromises>('node:fs/promises');
    const storage = await fs.mkdtemp(join(tmpdir(), 'opencode-read-state-'));
    const globalStorageUri = { fsPath: storage, scheme: 'file', authority: '' };
    const first = await createSidebarProviderInstance({ globalStorageUri });
    const second = await createSidebarProviderInstance({ globalStorageUri });
    try {
      await first.provider.handleMessage({
        type: 'session-read-state/update',
        payload: { sessionId: 'other-window-chat', seenAt: 300 },
      });
      expect(second.globalState).not.toBe(first.globalState);
      const editor = await openNewEditorPanel(second.provider);
      expect(editor.panel.webview.html).toContain('"sessionReadState":{"other-window-chat":300}');
    } finally {
      await first.provider.dispose();
      await second.provider.dispose();
      await fs.rm(storage, { recursive: true, force: true });
    }
  });

  it('sets chat focus context keys for the focused sidebar or editor chat', async () => {
    const { provider } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    const executeCommand = getVscodeMock().commands.executeCommand;
    const focusContext = () =>
      (executeCommand.mock.calls as unknown[][])
        .filter(
          ([command, key]) =>
            command === 'setContext' &&
            (key === 'opencode:chatFocused' || key === 'opencode:focusedChatSurface')
        )
        .map(([, key, value]) => [key, value]);
    executeCommand.mockClear();

    await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
    expect(focusContext()).toEqual([
      ['opencode:chatFocused', true],
      ['opencode:focusedChatSurface', 'sidebar'],
    ]);

    executeCommand.mockClear();
    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    await waitFor(() =>
      expect(focusContext()).toEqual([
        ['opencode:chatFocused', true],
        ['opencode:focusedChatSurface', 'editor'],
      ])
    );

    executeCommand.mockClear();
    editor.receive({ type: 'webview/focus', payload: { focused: false } });
    await waitFor(() =>
      expect(focusContext()).toEqual([
        ['opencode:chatFocused', false],
        ['opencode:focusedChatSurface', undefined],
      ])
    );

    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    await waitFor(() => expect(focusContext()).toHaveLength(4));
    executeCommand.mockClear();
    editor.panel.dispose();
    expect(focusContext()).toEqual([
      ['opencode:chatFocused', false],
      ['opencode:focusedChatSurface', undefined],
    ]);
    await provider.dispose();
  });

  it('delivers agent commands only to the focused ready chat', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    const executeCommand = getVscodeMock().commands.executeCommand;
    const next = { type: 'command/switch-agent', payload: { direction: 'next' } };
    const previous = { type: 'command/switch-agent', payload: { direction: 'previous' } };

    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    editor.receive({ type: 'composer/agent-shortcut', payload: { enabled: true } });
    provider.switchAgent('next');
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(next);

    editor.ready();
    await waitFor(() =>
      expect(executeCommand).toHaveBeenCalledWith('setContext', 'opencode:canSwitchAgents', true)
    );
    editor.receive({ type: 'composer/agent-shortcut', payload: { enabled: false } });
    await waitFor(() =>
      expect(executeCommand).toHaveBeenCalledWith('setContext', 'opencode:canSwitchAgents', false)
    );
    provider.switchAgent('next');
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(next);
    expect(posted).not.toContainEqual(next);

    editor.setVisible(false);
    provider.switchAgent('previous');
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(previous);
    expect(posted).not.toContainEqual(previous);
  });

  it('routes external context to the last focused chat, never to the list, and clears only that draft', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.ready();
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'config/update' })
      )
    );
    editor.receive({ type: 'webview/focus', payload: { focused: true } });
    const targetViewId = provider.captureContextTarget();
    const sidebarFile = {
      path: '/repo-a/sidebar.ts',
      relativePath: 'sidebar.ts',
      type: 'file',
    } as const;
    const editorFile = {
      path: '/repo-a/editor.ts',
      relativePath: 'editor.ts',
      type: 'file',
    } as const;

    expect(() => provider.postDroppedFiles([sidebarFile])).toThrow(
      'The chat for this context was closed'
    );
    provider.postDroppedFiles([editorFile], targetViewId);
    provider.postTerminalSelection({ text: 'npm test', terminalName: 'Terminal 1' }, targetViewId);

    expect(targetViewId).not.toBe('sidebar');
    expect(posted).not.toContainEqual({ type: 'files/dropped', payload: [sidebarFile] });
    expect(posted).not.toContainEqual({ type: 'files/dropped', payload: [editorFile] });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'files/dropped',
      payload: [editorFile],
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'terminal-selection/update',
      payload: { text: 'npm test', terminalName: 'Terminal 1' },
    });

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.panel.webview.postMessage.mockClear();
    editor.receive({ type: 'context/request' });

    expect(provider.getContextFiles()).toEqual([]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'terminal-selection/update',
      payload: null,
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'files/dropped' })
    );
  });

  it('attaches review comments once per id, replaces their text, and removes them from drafts', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await focusEditorChat(provider);
    const revealSidebar = vi.fn(async () => {});
    const comment = {
      id: 'comment-1',
      repository: '/repo-a',
      path: '/repo-a/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [{ startLine: 3, endLine: 4 }],
      excerpt: '+ const a = 1;',
      comment: 'Why one?',
    };
    const sent = () => editor.panel.webview.postMessage.mock.calls.map(([message]) => message);
    try {
      await provider.addReviewComments([comment], revealSidebar);
      await provider.addReviewComments([{ ...comment, comment: 'Why not two?' }], revealSidebar);

      const [first, second] = droppedFilesOf(editor);
      expect(first?.path).toBe('opencode-review-comment:comment-1');
      expect(second?.path).toBe(first?.path);
      expect(second?.pastedText).toContain('Comment:\nWhy not two?');
      // The session list never holds a draft.
      expect(provider.getContextFiles()).toEqual([]);
      expect(posted).not.toContainEqual(expect.objectContaining({ type: 'files/dropped' }));
      // Replacing a comment in place does not move the focus again.
      expect(editor.panel.reveal).toHaveBeenCalledExactlyOnceWith(editor.panel.viewColumn, true);
      expect(revealSidebar).not.toHaveBeenCalled();

      // A draft restored after a reload holds comments the extension never posted.
      editor.receive({
        type: 'review-comments/draft',
        payload: {
          comments: [
            { id: 'comment-1', name: second!.relativePath },
            { id: 'restored-comment', name: 'review-comment-1a2b3c4d.txt' },
          ],
        },
      });
      provider.removeReviewComments(['comment-1', 'restored-comment', 'unknown']);
      expect(sent()).toContainEqual({
        type: 'files/removed',
        payload: { path: 'opencode-review-comment:comment-1' },
      });
      expect(sent()).toContainEqual({
        type: 'files/removed',
        payload: { path: 'opencode-review-comment:restored-comment' },
      });
      expect(sent()).not.toContainEqual({
        type: 'files/removed',
        payload: { path: 'opencode-review-comment:unknown' },
      });
      expect(posted).not.toContainEqual(expect.objectContaining({ type: 'files/removed' }));
    } finally {
      await provider.dispose();
    }
  });

  it('shows the editor chat that receives review comments without taking the focus', async () => {
    const { provider } = await createRepoAProvider();
    const vscode = getVscodeMock();
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const comment = (id: string) => ({
      id,
      repository: '/repo-a',
      path: '/repo-a/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [],
      excerpt: '',
      comment: 'Split this file.',
    });
    const revealSidebar = vi.fn(async () => {});
    try {
      await provider.addReviewComments([comment('comment-1')], revealSidebar);
      // A new chat tab opens in the active group without the focus; the extension never splits it.
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledExactlyOnceWith(
        'opencode.editor',
        expect.any(String),
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
        expect.anything()
      );

      editor.ready();
      await provider.addReviewComments([comment('comment-2')], revealSidebar);
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(editor.panel.reveal).toHaveBeenLastCalledWith(editor.panel.viewColumn, true);

      // Commands that move the user into the chat keep doing so.
      const { viewId } = await provider.prepareContextTarget('sidebar');
      await provider.revealContextTarget(viewId, revealSidebar);
      expect(editor.panel.reveal).toHaveBeenLastCalledWith(editor.panel.viewColumn, false);
      await provider.revealContextTarget(viewId, revealSidebar, true);
      expect(editor.panel.reveal).toHaveBeenLastCalledWith(editor.panel.viewColumn, true);
      expect(revealSidebar).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('leaves a chat hidden behind the reviewed editor where it is', async () => {
    const { provider } = await createRepoAProvider();
    const vscode = getVscodeMock();
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    const comment = (id: string) => ({
      id,
      repository: '/repo-a',
      path: '/repo-a/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [],
      excerpt: '',
      comment: 'Split this file.',
    });
    try {
      await provider.addReviewComments([comment('comment-1')], async () => {});
      editor.ready();

      // The chat tab sits hidden behind the diff in the group the user works in.
      window.tabGroups = {
        activeTabGroup: {
          viewColumn: editor.panel.viewColumn,
          activeTab: { input: { modified: '/repo-a/a.ts' } },
        },
      };
      editor.panel.reveal.mockClear();
      await provider.addReviewComments([comment('comment-2')], async () => {});
      // Showing it would hide the diff, and moving it would split the editor area.
      expect(editor.panel.reveal).not.toHaveBeenCalled();

      // A chat already in front of its group stays where it is.
      window.tabGroups = {
        activeTabGroup: {
          viewColumn: editor.panel.viewColumn,
          activeTab: { input: { viewType: 'mainThreadWebview-opencode.editor' } },
        },
      };
      await provider.addReviewComments([comment('comment-3')], async () => {});
      expect(editor.panel.reveal).toHaveBeenLastCalledWith(editor.panel.viewColumn, true);
    } finally {
      delete window.tabGroups;
      await provider.dispose();
    }
  });

  it('opens a chat for review comments inside a single chat tab hidden behind the editor', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createRepoAProvider({ singleChatTab: true });
    const host = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(host.panel);
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      host.receive({ type: 'container-ready', instanceId: 'first' });
      // The user last worked in the sidebar session list, so a new chat receives the comment.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      // The chat tab sits behind the diff in the group the user works in.
      host.setVisible(false);
      window.tabGroups = {
        activeTabGroup: {
          viewColumn: host.panel.viewColumn,
          activeTab: { input: { modified: '/repo-a/a.ts' } },
        },
      };
      host.panel.reveal.mockClear();
      host.panel.webview.postMessage.mockClear();

      await provider.addReviewComments(
        [
          {
            id: 'comment-1',
            repository: '/repo-a',
            path: '/repo-a/a.ts',
            relativePath: 'a.ts',
            side: 'new',
            source: 'unstaged',
            lineRanges: [],
            excerpt: '',
            comment: 'Split this file.',
          },
        ],
        async () => {}
      );

      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(host.panel.reveal).not.toHaveBeenCalled();
      const shown = await waitFor(() => {
        const show = host.panel.webview.postMessage.mock.calls
          .map(([message]) => message as { type: string; id: string; value?: string })
          .find((message) => message.type === 'show');
        expect(show?.value).toBe('keep-focus');
        return show!.id;
      });
      // The tab already shows the new chat, so the comment is there when the user returns.
      expect(host.panel.title).toBe('OpenCode: New Session');
      host.setVisible(true);
      host.receive({ type: 'frame', id: shown, message: { type: 'ready' } });
      await waitFor(() =>
        expect(host.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'message',
            id: shown,
            value: {
              type: 'files/dropped',
              payload: [expect.objectContaining({ path: 'opencode-review-comment:comment-1' })],
            },
          })
        )
      );

      // Back to Alpha, then to the sidebar and the diff: the next comment reuses the unsent chat,
      // and the hidden tab switches to it without coming forward.
      await provider.openSessionInEditor('ses_a', 'Alpha');
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      host.setVisible(false);
      host.panel.reveal.mockClear();
      host.panel.webview.postMessage.mockClear();
      await provider.addReviewComments(
        [
          {
            id: 'comment-2',
            repository: '/repo-a',
            path: '/repo-a/a.ts',
            relativePath: 'a.ts',
            side: 'new',
            source: 'unstaged',
            lineRanges: [],
            excerpt: '',
            comment: 'And this one.',
          },
        ],
        async () => {}
      );
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(host.panel.reveal).not.toHaveBeenCalled();
      expect(host.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'show', id: shown, value: 'keep-focus' })
      );
      expect(host.panel.title).toBe('OpenCode: New Session');
    } finally {
      delete window.tabGroups;
      await provider.dispose();
    }
  });

  it('pins a single chat tab opened for review comments only once it is really active', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createRepoAProvider({ singleChatTab: true });
    const host = createPanel();
    // VS Code reports a new panel as active until its real state arrives.
    host.panel.active = true;
    vscode.window.createWebviewPanel.mockReturnValue(host.panel);
    const pins = () =>
      vscode.commands.executeCommand.mock.calls.filter(
        (call: unknown[]) => call[0] === 'workbench.action.pinEditor'
      );
    try {
      vscode.commands.executeCommand.mockClear();
      await provider.addReviewComments(
        [
          {
            id: 'comment-1',
            repository: '/repo-a',
            path: '/repo-a/a.ts',
            relativePath: 'a.ts',
            side: 'new',
            source: 'unstaged',
            lineRanges: [],
            excerpt: '',
            comment: 'Split this file.',
          },
        ],
        async () => {}
      );
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledWith(
        'opencode.editor',
        expect.any(String),
        { viewColumn: vscode.ViewColumn.Active, preserveFocus: true },
        expect.anything()
      );
      expect(pins()).toEqual([]);
      // The container shows the chat once it loads, still without taking the focus.
      host.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() =>
        expect(host.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'show', value: 'keep-focus' })
        )
      );

      host.setActive(false);
      expect(pins()).toEqual([]);
      host.setActive(true);
      await waitFor(() => expect(pins()).toHaveLength(1));
    } finally {
      await provider.dispose();
    }
  });

  it('gives the first review comment after a session switch to the chat the single tab shows', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const host = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(host.panel);
    const renders = () =>
      host.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; value: string })
        .filter((message) => message.type === 'render');
    const frameFor = (sessionId: string) =>
      renders().find((message) => message.value.includes(`"sessionId":"${sessionId}"`))?.id;
    const droppedIn = (id: string) =>
      host.panel.webview.postMessage.mock.calls.some(([message]) => {
        const record = message as { type: string; id: string; value?: { type?: string } };
        return (
          record.type === 'message' && record.id === id && record.value?.type === 'files/dropped'
        );
      });
    const comment = (id: string) => ({
      id,
      repository: '/repo',
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [],
      excerpt: '',
      comment: 'Split this file.',
    });
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      host.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(frameFor('ses_a')).toBeDefined());
      const alpha = frameFor('ses_a')!;
      host.receive({ type: 'frame', id: alpha, message: { type: 'ready' } });
      host.receive({
        type: 'frame',
        id: alpha,
        message: { type: 'webview/focus', payload: { focused: true } },
      });

      // Switching sessions shows another chat before it reports any focus.
      await provider.openSessionInEditor('ses_b', 'Beta');
      await waitFor(() => expect(frameFor('ses_b')).toBeDefined());
      const beta = frameFor('ses_b')!;
      host.receive({ type: 'frame', id: beta, message: { type: 'ready' } });
      await provider.addReviewComments([comment('comment-1')], async () => {});

      await waitFor(() => expect(droppedIn(beta)).toBe(true));
      expect(droppedIn(alpha)).toBe(false);
      // Add to Context uses the same target.
      expect(provider.captureContextTarget()).toBe(beta);

      // A switch from the sidebar session list targets the chat the tab now shows.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      expect(provider.captureContextTarget()).toBe('sidebar');
      await provider.openSessionInEditor('ses_a', 'Alpha');
      expect(provider.captureContextTarget()).toBe(alpha);
      // Real focus in the sidebar later still wins.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      expect(provider.captureContextTarget()).toBe('sidebar');
      await provider.openSessionInEditor('ses_b', 'Beta');

      // Back in Alpha, an edited comment stays in the Beta draft that holds it. Beta is hidden
      // now, so it receives the new text with its next boot messages.
      await provider.openSessionInEditor('ses_a', 'Alpha');
      expect(provider.captureContextTarget()).toBe(alpha);
      host.panel.webview.postMessage.mockClear();
      await provider.addReviewComments(
        [{ ...comment('comment-1'), comment: 'Edited' }],
        async () => {}
      );
      const contextOf = (viewId: string) =>
        [
          ...(
            provider as unknown as {
              endpoints: Set<{
                viewId: string;
                contextFilesState: { getContextFiles(): DroppedFile[] };
              }>;
            }
          ).endpoints,
        ]
          .find((endpoint) => endpoint.viewId === viewId)!
          .contextFilesState.getContextFiles();
      expect(contextOf(beta).map((file) => file.pastedText)).toEqual([
        expect.stringContaining('Comment:\nEdited'),
      ]);
      expect(contextOf(alpha)).toEqual([]);
      expect(droppedIn(alpha)).toBe(false);
    } finally {
      await provider.dispose();
    }
  });

  it('keeps review comments within the draft limit and attaches them when the reveal fails', async () => {
    const { provider } = await createRepoAProvider();
    const editor = await focusEditorChat(provider);
    editor.panel.reveal.mockImplementation(() => {
      throw new Error('The view is gone');
    });
    const big = (id: string) => ({
      id,
      repository: '/repo-a',
      path: '/repo-a/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [{ startLine: 1, endLine: 1 }],
      excerpt: '',
      comment: 'x'.repeat(60 * 1024),
    });
    const revealSidebar = vi.fn(async () => {});
    try {
      await expect(
        provider.addReviewComments([big('a'), big('b'), big('c'), big('d')], revealSidebar)
      ).resolves.toEqual([]);
      expect(editor.panel.reveal).toHaveBeenCalled();
      expect(droppedFilesOf(editor)).toHaveLength(4);

      // Replacing a comment keeps the draft size; a fifth comment would exceed it.
      await expect(
        provider.addReviewComments([{ ...big('a'), comment: 'short' }, big('e')], revealSidebar)
      ).resolves.toEqual([{ id: 'e', reason: expect.stringContaining('256 KB') }]);
      expect(droppedFilesOf(editor).map((file) => file.path)).toEqual([
        'opencode-review-comment:a',
        'opencode-review-comment:b',
        'opencode-review-comment:c',
        'opencode-review-comment:d',
        'opencode-review-comment:a',
      ]);
      expect(revealSidebar).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('replaces and removes a review comment in a sleeping chat when it wakes', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createSidebarProviderInstance({ singleChatTab: true });
    const first = createPanel();
    const second = createPanel();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    const renders = (editor: ReturnType<typeof createPanel>) =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type: string; id: string; value: string })
        .filter((message) => message.type === 'render');
    const comment = {
      id: 'comment-1',
      repository: '/repo',
      path: '/repo/a.ts',
      relativePath: 'a.ts',
      side: 'new' as const,
      source: 'unstaged' as const,
      lineRanges: [{ startLine: 1, endLine: 1 }],
      excerpt: '',
      comment: 'Edited while asleep',
    };
    try {
      await provider.openSessionInEditor('ses_a', 'Alpha');
      first.receive({ type: 'container-ready', instanceId: 'first' });
      await waitFor(() => expect(renders(first)).toHaveLength(1));
      const alpha = renders(first)[0]!.id;
      first.receive({
        type: 'frame',
        id: alpha,
        message: {
          type: 'review-comments/draft',
          payload: {
            comments: [
              { id: 'comment-1', name: 'review-comment-1a2b3c4d.txt' },
              { id: 'comment-2', name: 'review-comment-2a2b3c4d.txt' },
            ],
          },
        },
      });
      first.receive({ type: 'frame-state', id: alpha, state: { draft: 'x' } });
      first.panel.dispose();

      await expect(provider.addReviewComments([comment], async () => {})).resolves.toEqual([]);
      provider.removeReviewComments(['comment-2']);
      // The comment stays with the sleeping chat instead of a new one.
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();

      await provider.openSessionInEditor('ses_a', 'Alpha');
      second.receive({ type: 'container-ready', instanceId: 'second' });
      await waitFor(() => expect(renders(second)).toHaveLength(1));
      expect(renders(second)[0]!.value).toContain('Edited while asleep');
      second.receive({ type: 'frame', id: alpha, message: { type: 'ready' } });
      await waitFor(() =>
        expect(second.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            type: 'message',
            id: alpha,
            value: {
              type: 'files/removed',
              payload: { path: 'opencode-review-comment:comment-2' },
            },
          })
        )
      );
    } finally {
      await provider.dispose();
    }
  });

  it('replaces a review comment in the editor draft that holds it', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.ready();
    const comment = {
      id: 'comment-1',
      repository: '/repo-a',
      path: '/repo-a/a.ts',
      relativePath: 'a.ts',
      side: 'old' as const,
      source: 'staged' as const,
      lineRanges: [{ startLine: 1, endLine: 1 }],
      excerpt: '',
      comment: 'Edited in Flat Review',
    };
    try {
      editor.receive({
        type: 'review-comments/draft',
        payload: { comments: [{ id: 'comment-1', name: 'review-comment-1a2b3c4d.txt' }] },
      });
      await provider.addReviewComments([comment], async () => {});

      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'files/dropped',
          payload: [expect.objectContaining({ path: 'opencode-review-comment:comment-1' })],
        })
      );
      expect(posted).not.toContainEqual(expect.objectContaining({ type: 'files/dropped' }));
    } finally {
      await provider.dispose();
    }
  });

  it('hands context for a session-less sidebar to an editor chat when editors are the default', async () => {
    const { provider } = await createRepoAProvider();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    const target = await provider.prepareContextTarget('sidebar');

    expect(target.viewId).not.toBe('sidebar');
    expect(target.revealed).toBe(true);
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();

    // The unsent editor chat stays the target instead of opening another one.
    await expect(provider.prepareContextTarget('sidebar')).resolves.toEqual(target);
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    await provider.dispose();
  });

  it('delivers context to a new editor chat when it loads instead of before', async () => {
    const { provider } = await createRepoAProvider();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const file = { path: '/repo-a/a.ts', relativePath: 'a.ts', type: 'file' } as const;
    const selection = { text: 'npm test', terminalName: 'Terminal 1' };
    const { viewId } = await provider.prepareContextTarget('sidebar');

    provider.postDroppedFiles([file], viewId);
    provider.postTerminalSelection(selection, viewId);

    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'files/dropped' })
    );
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'terminal-selection/update' })
    );

    editor.ready();
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'files/dropped',
        payload: [file],
      })
    );
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'terminal-selection/update',
      payload: selection,
    });
    await provider.dispose();
  });

  it('sends nothing to a loading single chat tab when context arrives twice', async () => {
    const vscode = getVscodeMock();
    const { provider } = await createRepoAProvider({ singleChatTab: true });
    const editor = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    const file = { path: '/repo-a/a.ts', relativePath: 'a.ts', type: 'file' } as const;
    try {
      const first = await provider.prepareContextTarget('sidebar');
      provider.postDroppedFiles([file], first.viewId);
      const second = await provider.prepareContextTarget('sidebar');
      provider.postDroppedFiles([file], second.viewId);
      // The active file changes while the tab still loads.
      provider.post({
        type: 'context/update',
        payload: { ...createContextProvider().context, workspacePath: '/repo-a' },
      });

      // A single chat tab reports a failed delivery asynchronously.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(second.viewId).toBe(first.viewId);
      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(getLoggerMock().warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Webview message was not delivered')
      );
    } finally {
      await provider.dispose();
    }
  });

  it('hands context to an editor chat even when the sidebar reports a selected session', async () => {
    const { provider } = await createRepoAProvider();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(createPanel().panel);
    await provider.handleMessage({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null, sessionId: 'session-1' },
    });

    const target = await provider.prepareContextTarget('sidebar');

    expect(target).toMatchObject({ revealed: true });
    expect(target.viewId).not.toBe('sidebar');
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    await provider.dispose();
  });

  it('keeps context in a focused editor chat without opening another one', async () => {
    const { provider } = await createRepoAProvider();
    await focusEditorChat(provider);
    const viewId = provider.captureContextTarget();

    await expect(provider.prepareContextTarget(viewId)).resolves.toEqual({
      viewId,
      revealed: false,
    });
    expect(viewId).not.toBe('sidebar');
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    await provider.dispose();
  });

  it('excludes completed plans from actionable sibling alerts', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);

    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'plan-1', agent: 'plan', directory: '/repo-b' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'idle' } },
    });

    expect(sessionState.completed.has('plan-1')).toBe(true);
    expect(lastSiblingWorkspaceAlerts(posted) ?? []).toEqual([]);

    await provider.handleMessage({ type: 'session/seen', payload: { sessionId: 'plan-1' } });
    expect(sessionState.completed.has('plan-1')).toBe(true);

    await provider.handleMessage({
      type: 'session-read-state/update',
      payload: { sessionId: 'plan-1', seenAt: Date.now() },
    });
    expect(sessionState.completed.has('plan-1')).toBe(false);
  });

  it('alerts only for requested sibling events while the extension is hidden', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
      { name: 'Repo C', path: '/repo-c' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted, view } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    view.visible = false;
    const sessionState = sessionStateOf(provider);

    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'sibling', directory: '/repo-b', title: 'Sibling work' } },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-1',
        sessionID: 'sibling',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'regular', directory: '/repo-b', title: 'Regular work' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'regular', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'regular', status: { type: 'idle' } },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 1 },
    ]);
    const statusItemIndex = getVscodeMock().window.createStatusBarItem.mock.calls.findIndex(
      ([id]) => id === 'opencode.session-status'
    );
    const statusItem =
      getVscodeMock().window.createStatusBarItem.mock.results[statusItemIndex]?.value;
    expect(statusItem?.text).toBe('$(bell-dot) OpenCode: 1 workspace event');
    expect(statusItem?.tooltip).toContain('Repo B: 1');
    expect(statusItem?.show).toHaveBeenCalled();

    view.visible = true;
    await provider.openSiblingWorkspaceSessions();

    expect(contextProvider.selectWorkspace).toHaveBeenCalledWith('/repo-b');
    expect(posted).toContainEqual({ type: 'command/search-sessions' });

    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('sibling');
    await waitFor(() => expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalled());
    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'sibling' } },
    });

    await waitFor(() => expect(lastSiblingWorkspaceAlerts(posted)).toEqual([]));
  });

  it('recomputes sibling alerts when workspace folders change', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [{ name: 'Repo A', path: '/repo-a' }];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'sibling', directory: '/repo-b' } },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-1',
        sessionID: 'sibling',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });
    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([]);

    contextProvider.context.workspaceFolders.push({ name: 'Repo B', path: '/repo-b' });
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 1 },
    ]);
  });

  it('alerts when the previously open session needs attention after switching workspaces', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    await provider.handleMessage({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'session-a',
      },
    });

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 1 },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: {
        id: 'question-a',
        sessionID: 'session-a',
        questions: [{ header: 'Choice', question: 'Choose', options: [] }],
      },
    });

    expect(lastSiblingWorkspaceAlerts(posted)).toEqual([
      { name: 'Repo A', path: '/repo-a', kinds: ['attention'], count: 1 },
    ]);
  });

  it.each(['sidebar', 'editor'] as const)(
    'acknowledges %s workspace selection when global context emits no update',
    async (surface) => {
      const contextProvider = createContextProvider();
      const { provider } = await createSidebarProviderInstance({ contextProvider });
      const { posted } = attachTestView(provider);
      const editor = await openNewEditorPanel(provider);
      // Another endpoint already selected this global workspace, so no context event fires.
      contextProvider.context.workspacePath = '/repo-b';
      contextProvider.selectWorkspace.mockResolvedValueOnce(undefined);
      posted.length = 0;
      editor.panel.webview.postMessage.mockClear();

      const selectionMessage = {
        type: 'workspace/select' as const,
        payload: { path: '/repo-b', requestId: 7 },
      };
      if (surface === 'sidebar') await provider.handleMessage(selectionMessage);
      else editor.receive(selectionMessage);

      await waitFor(() => {
        const messages =
          surface === 'sidebar'
            ? posted
            : editor.panel.webview.postMessage.mock.calls.map(([message]) => message);
        expect(lastEditorContext(messages)?.workspacePath).toBe('/repo-b');
        expect(messages).not.toContainEqual(
          expect.objectContaining({ type: 'workspace/select-failed' })
        );
      });
    }
  );

  it('posts authoritative sidebar context and a correlated failure when persistence rejects', async () => {
    const contextProvider = createContextProvider();
    contextProvider.selectWorkspace.mockRejectedValueOnce(new Error('Persistence failed'));
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 8 },
    });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(posted).toContainEqual({
      type: 'workspace/select-failed',
      payload: { path: '/repo-b', requestId: 8, error: 'Persistence failed' },
    });
    expect(
      posted
        .map(parseExtensionMessage)
        .filter(
          (message) =>
            message?.type === 'context/update' || message?.type === 'workspace/select-failed'
        )
        .slice(-2)
        .map((message) => message.type)
    ).toEqual(['context/update', 'workspace/select-failed']);
  });

  it('keeps workspace selections independent while sharing active editor context', async () => {
    const contextProvider = createContextProvider();
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    await provider.handleMessage({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: 1 },
    });
    contextProvider.context.activeFile = {
      path: '/repo-b/app.ts',
      relativePath: 'app.ts',
      language: 'typescript',
    };
    contextProvider.context.activeWorkspacePath = '/repo-b';
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
    ).toMatchObject({ workspacePath: '/repo', activeFile: contextProvider.context.activeFile });

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-c', requestId: 2 } });
    await waitForEditorWorkspace(editor, '/repo-c');
    expect(contextProvider.selectWorkspace).not.toHaveBeenCalledWith('/repo-c');
    contextProvider.context.activeFile = null;
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.workspacePath).toBe('/repo-b');
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.workspacePath
    ).toBe('/repo-c');

    // Only one unsent draft exists, so start the conversation before opening another chat.
    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'ses_started' } },
    });
    const secondEditor = await openNewEditorPanel(provider);
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(
      lastEditorContext(
        secondEditor.panel.webview.postMessage.mock.calls.map(([message]) => message)
      )?.workspacePath
    ).toBe('/repo-b');
  });

  it('scopes editor API requests to the editor workspace', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.receive({
      type: 'api/request',
      payload: { id: 41, method: 'GET', path: '/config/providers' },
    });

    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/config/providers',
        undefined,
        expect.objectContaining({ directory: '/repo-b' })
      )
    );
  });

  it('keeps an API request in the workspace where dispatch started', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const editor = await openNewEditorPanel(provider);

    editor.receive({
      type: 'api/request',
      payload: { id: 42, method: 'GET', path: '/config/providers' },
    });
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() =>
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/config/providers',
        undefined,
        expect.objectContaining({ directory: '/repo' })
      )
    );
  });

  it('opens relative editor paths from the editor workspace', async () => {
    const contextProvider = createContextProvider();
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    editor.receive({ type: 'vscode/open', payload: { path: 'src/app.ts', kind: 'file' } });

    await waitFor(() =>
      expect(contextProvider.openPath).toHaveBeenCalledWith('src/app.ts', {
        line: undefined,
        kind: 'file',
        view: undefined,
        workspaceDirectory: '/repo-b',
      })
    );
  });

  it('rejects workspace selections outside the open workspace folders', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
      path === '/repo' ? path : null
    );
    const { provider, server } = await createSidebarProviderInstance({ contextProvider });
    const editor = await openNewEditorPanel(provider);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      editor.receive({ type: 'workspace/select', payload: { path: '/outside', requestId: 1 } });
      editor.receive({
        type: 'api/request',
        payload: { id: 42, method: 'GET', path: '/config/providers' },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() => expect(server.request).toHaveBeenCalled());
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'workspace/select-failed',
          payload: {
            path: '/outside',
            requestId: 1,
            error: 'Selected workspace folder is not open',
          },
        })
      );
      // Let time pass after the refusal, so a later request scoped to the folder would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(server.request).not.toHaveBeenCalledWith(
      'GET',
      '/config/providers',
      undefined,
      expect.objectContaining({ directory: '/outside' })
    );
  });

  it('routes session events only to endpoints in the matching workspace', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');

    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    const eventA = {
      type: 'session.status' as const,
      seq: 10,
      properties: { sessionID: 'session-a', status: { type: 'busy' as const } },
    };
    const eventB = {
      type: 'session.status' as const,
      seq: 20,
      properties: { sessionID: 'session-b', status: { type: 'busy' as const } },
    };
    provider.post({ type: 'server/event', payload: eventA });
    provider.post({ type: 'server/event', payload: eventB });

    const sidebarEvents = (posted as Array<{ type?: string; payload?: unknown }>).filter(
      (message) => message.type === 'server/event'
    );
    const editorEvents = editor.panel.webview.postMessage.mock.calls
      .map(([message]) => message as { type?: string; payload?: unknown })
      .filter((message) => message.type === 'server/event');
    expect(sidebarEvents).toEqual([
      { type: 'server/event', payload: eventA },
      {
        type: 'server/event',
        payload: { type: eventB.type, properties: eventB.properties },
      },
    ]);
    expect(editorEvents).toEqual([
      {
        type: 'server/event',
        payload: { type: eventA.type, properties: eventA.properties },
      },
      { type: 'server/event', payload: eventB },
    ]);
  });

  it('routes unsaved multi-root workspace events by stored session scope', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceDirectory = '/repo-a';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
      directory === '/repo-a' || directory === '/repo-b' ? directory : null
    );
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'ordinary-a', directory: '/repo-a' } },
    });
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: {
        info: {
          id: 'workspace-a',
          directory: '/repo-a',
          metadata: { opencode: { workspaceScope: 'workspace', schemaVersion: 1 } },
        },
      },
    });
    const ordinaryPermission = {
      type: 'permission.asked' as const,
      properties: { id: 'permission-ordinary', sessionID: 'ordinary-a', permission: 'bash' },
    };
    const workspaceQuestion = {
      type: 'question.asked' as const,
      properties: { id: 'question-workspace', sessionID: 'workspace-a', questions: [] },
    };
    sessionState.handleServerEvent(ordinaryPermission);
    sessionState.handleServerEvent(workspaceQuestion);
    posted.length = 0;

    provider.post({ type: 'server/event', payload: ordinaryPermission });
    provider.post({ type: 'server/event', payload: workspaceQuestion });

    expect(posted).not.toContainEqual({ type: 'server/event', payload: ordinaryPermission });
    expect(posted).toContainEqual({ type: 'server/event', payload: workspaceQuestion });
  });

  it('projects sibling catalog events without detailed session data', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    posted.length = 0;
    const event = {
      type: 'session.updated' as const,
      seq: 42,
      properties: {
        info: {
          id: 'session-b',
          directory: '/repo-b',
          title: 'Sibling',
          permission: { edit: 'allow' },
          revert: { messageID: 'message-b' },
          metadata: { secret: true },
          path: { cwd: '/repo-b', root: '/repo-b' },
          summary: {
            additions: 3,
            deletions: 4,
            files: 2,
            diffs: [{ file: 'sibling.ts', before: '', after: 'secret' }],
          },
        },
      },
    };

    provider.post({ type: 'server/event', payload: event as never });

    expect(posted).toEqual([
      {
        type: 'server/event',
        payload: {
          type: 'session.updated',
          properties: {
            info: {
              id: 'session-b',
              directory: '/repo-b',
              title: 'Sibling',
              summary: { additions: 3, deletions: 4, files: 2 },
            },
          },
        },
      },
    ]);

    posted.length = 0;
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        seq: 43,
        properties: {
          sessionID: 'session-b',
          status: { type: 'busy', metadata: { secret: true } },
        },
      } as never,
    });
    expect(posted).toEqual([
      {
        type: 'server/event',
        payload: {
          type: 'session.status',
          properties: { sessionID: 'session-b', status: { type: 'busy' } },
        },
      },
    ]);
  });

  it.each(['session.created', 'session.updated'] as const)(
    'provisionally authorizes an unknown nested %s event for immediate activation',
    async (eventType) => {
      const contextProvider = createContextProvider();
      contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
        path === '/repo' ? '/repo' : null
      );
      const server = createServer({
        request: vi.fn(async (method: string, path: string) => {
          if (method === 'GET' && path === '/session/nested') {
            return { id: 'nested', directory: '/repo/packages/app' };
          }
          throw new Error(`Unexpected request: ${method} ${path}`);
        }),
      });
      const { provider } = await createSidebarProviderInstance({ contextProvider, server });
      const { posted } = attachTestView(provider);
      const scopeStore = (
        provider as unknown as {
          sessionHistoryScopes: {
            associate(root: string, key: string): Promise<void>;
            set(key: string, scope: 'descendants'): Promise<void>;
          };
        }
      ).sessionHistoryScopes;
      await scopeStore.associate('/repo', 'directory:/repo');
      await scopeStore.set('directory:/repo', 'descendants');
      const event = {
        type: eventType,
        properties: {
          info: {
            id: 'nested',
            directory: '/repo/packages/app',
            title: 'Nested',
            permission: { edit: 'allow' },
          },
        },
      };

      provider.post({ type: 'server/event', payload: event as never });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 301,
          method: 'POST',
          path: '/opencode/session/nested/activate',
          body: { directory: '/repo/packages/app' },
        },
      });
      const outsideEvent = {
        type: eventType,
        properties: { info: { id: 'outside', directory: '/outside' } },
      };
      provider.post({ type: 'server/event', payload: outsideEvent as never });
      await provider.handleMessage({
        type: 'api/request',
        payload: {
          id: 302,
          method: 'POST',
          path: '/opencode/session/outside/activate',
          body: { directory: '/outside' },
        },
      });

      expect(posted).toContainEqual({
        type: 'server/event',
        payload: {
          type: eventType,
          properties: {
            info: { id: 'nested', directory: '/repo/packages/app', title: 'Nested' },
          },
        },
      });
      expect(server.request).toHaveBeenCalledOnce();
      expect(server.request).toHaveBeenCalledWith(
        'GET',
        '/session/nested',
        undefined,
        expect.objectContaining({
          directory: '/repo/packages/app',
          signal: expect.any(AbortSignal),
        })
      );
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 301,
          data: { id: 'nested', directory: '/repo/packages/app' },
        },
      });
      expect(posted).not.toContainEqual({
        type: 'server/event',
        payload: expect.objectContaining({
          properties: expect.objectContaining({
            info: expect.objectContaining({ id: 'outside' }),
          }),
        }),
      });
      expect(posted).toContainEqual({
        type: 'api/response',
        payload: {
          id: 302,
          error: 'Workspace directory is not an open workspace folder',
        },
      });
    }
  );

  it('refreshes Project scope once before routing an unknown project session', async () => {
    const contextProvider = createContextProvider();
    contextProvider.getOpenWorkspaceRoot.mockImplementation((path: string) =>
      path === '/repo' ? '/repo' : null
    );
    const server = createServer({
      request: vi.fn(async (_method: string, path: string) => {
        if (path === '/project/current') {
          return { id: 'project-1', worktree: '/repo', vcs: 'git' };
        }
        if (path === '/session?limit=1000000&scope=project') {
          return [
            {
              id: 'project-session',
              projectID: 'project-1',
              directory: '/worktrees/feature',
            },
          ];
        }
        throw new Error(`Unexpected path: ${path}`);
      }),
    });
    const { provider } = await createSidebarProviderInstance({ contextProvider, server });
    const { posted } = attachTestView(provider);
    const scopeStore = (
      provider as unknown as {
        sessionHistoryScopes: {
          associate(root: string, key: string): Promise<void>;
          set(key: string, scope: 'project'): Promise<void>;
        };
      }
    ).sessionHistoryScopes;
    await scopeStore.associate('/repo', 'project:project-1');
    await scopeStore.set('project:project-1', 'project');
    const authorized = {
      type: 'session.status' as const,
      properties: { sessionID: 'project-session', status: { type: 'busy' as const } },
    };

    provider.post({ type: 'server/event', payload: authorized });
    await waitFor(() =>
      expect(posted).toContainEqual({ type: 'server/event', payload: authorized })
    );
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        properties: { sessionID: 'unrelated', status: { type: 'busy' } },
      },
    });
    await Promise.resolve();

    expect(
      server.request.mock.calls.filter(
        ([, path]) => path === '/session?limit=1000000&scope=project'
      )
    ).toHaveLength(1);
    expect(posted).not.toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          properties: expect.objectContaining({ sessionID: 'unrelated' }),
        }),
      })
    );
  });

  it('drops detailed events that have no provable workspace owner', async () => {
    const { provider, posted } = await createRepoAProvider();
    const event = {
      type: 'message.updated' as const,
      properties: { info: { id: 'message-without-session', role: 'assistant' as const } },
    };

    provider.post({ type: 'server/event', payload: event as never });

    expect(posted).toEqual([]);
  });

  it('routes envelope-scoped workspace events only to the matching endpoint', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = { type: 'catalog.updated' as const, workspaceDirectory: '/repo-b' };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toEqual([]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
  });

  it('broadcasts unscoped plugin-added events so provider catalogs refresh', async () => {
    const { provider, posted } = await createRepoAProvider();
    const event = { type: 'plugin.updated' as const, properties: {} };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
  });

  it('does not broadcast folder events when the workspace file is inside that folder', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    contextProvider.context.workspaceDirectory = '/repo-a';
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'message.updated' as const,
      workspaceDirectory: '/repo-a',
      properties: {
        info: { id: 'message-a', sessionID: 'session-a', role: 'assistant' as const },
      },
    };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
  });

  it('does not defer message updates because their info id is a message id', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    const event = {
      type: 'message.updated' as const,
      properties: {
        info: { id: 'message-1', sessionID: 'session-a', role: 'assistant' as const },
      },
    };

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toContainEqual({ type: 'server/event', payload: event });
  });

  it('reconciles healthy roots without marking failed-root sessions idle', async () => {
    const server = createServer({
      request: vi.fn(
        async (
          _method: string,
          _path: string,
          _body?: unknown,
          options?: { directory?: string }
        ) => {
          if (options?.directory === '/repo-b') throw new Error('repo-b unavailable');
          return {};
        }
      ),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const { posted } = attachTestView(provider);
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    for (const [sessionID, directory] of [
      ['session-a', '/repo-a'],
      ['session-b', '/repo-b'],
    ] as const) {
      internals.sessionState.handleServerEvent({
        type: 'session.created',
        properties: { info: { id: sessionID, directory } },
      });
    }
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });
    const failedPromptAttempt = internals.sessionState.markSessionBusy('session-b');
    if (!failedPromptAttempt) throw new Error('Expected a busy attempt');
    internals.sessionState.deferPromptFailure(failedPromptAttempt);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000);

    await internals.runSessionReconcile();
    now.mockReturnValue(11_001);
    await internals.runSessionReconcile();
    now.mockRestore();

    expect(internals.sessionState.busy.has('session-a')).toBe(false);
    expect(internals.sessionState.busy.has('session-b')).toBe(true);
    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { type: 'session.idle', properties: { sessionID: 'session-a' } },
    });
    expect(posted).not.toContainEqual({
      type: 'server/event',
      payload: { type: 'session.idle', properties: { sessionID: 'session-b' } },
    });
  });

  it('preserves a deferred prompt added while status reconciliation is in flight', async () => {
    const status = deferred<unknown>();
    const server = createServer({
      request: vi.fn(() => status.promise),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    const failedPromptAttempt = internals.sessionState.markSessionBusy('session-a');
    if (!failedPromptAttempt) throw new Error('Expected a busy attempt');

    const reconciliation = internals.runSessionReconcile();
    await waitFor(() => expect(server.request).toHaveBeenCalledOnce());
    internals.sessionState.deferPromptFailure(failedPromptAttempt);
    status.resolve({});
    await reconciliation;

    expect(internals.sessionState.busy.has('session-a')).toBe(true);
  });

  it('coalesces concurrent session reconciliation into one follow-up pass', async () => {
    const requests: Array<ReturnType<typeof deferred<unknown>>> = [];
    let activePasses = 0;
    let maximumActivePasses = 0;
    const server = createServer({
      request: vi.fn(() => {
        activePasses += 1;
        maximumActivePasses = Math.max(maximumActivePasses, activePasses);
        const request = deferred<unknown>();
        requests.push(request);
        return request.promise.finally(() => {
          activePasses -= 1;
        });
      }),
    });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });

    const first = internals.runSessionReconcile();
    await waitFor(() => expect(requests).toHaveLength(1));
    const second = internals.runSessionReconcile();
    const third = internals.runSessionReconcile();

    expect(second).toBe(first);
    expect(third).toBe(first);
    expect(activePasses).toBe(1);
    requests[0]?.resolve({ 'session-a': { type: 'busy' } });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(activePasses).toBe(1);
    requests[1]?.resolve({ 'session-a': { type: 'busy' } });
    await Promise.all([first, second, third]);

    expect(server.request).toHaveBeenCalledTimes(2);
    expect(maximumActivePasses).toBe(1);
  });

  it('does not rerun session reconciliation after disposal starts', async () => {
    const status = deferred<unknown>();
    const server = createServer({ request: vi.fn(() => status.promise) });
    const { provider } = await createSidebarProviderInstance({ server });
    const internals = provider as unknown as {
      disposing: boolean;
      sessionState: SessionStateManager;
      runSessionReconcile(): Promise<void>;
    };
    internals.sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    internals.sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'session-a', status: { type: 'busy' } },
    });

    const reconciliation = internals.runSessionReconcile();
    await waitFor(() => expect(server.request).toHaveBeenCalledOnce());
    void internals.runSessionReconcile();
    internals.disposing = true;
    status.resolve({});
    await reconciliation;

    expect(server.request).toHaveBeenCalledOnce();
    expect(internals.sessionState.busy.has('session-a')).toBe(true);
  });

  it('routes sibling session lifecycle events to the endpoint that owns its queue', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const internals = provider as unknown as {
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      runSessionReconcile(): Promise<void>;
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-b',
        text: 'Continue in sibling workspace',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    server.request.mockResolvedValueOnce({});
    await internals.runSessionReconcile();
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'idle' },
    });
    const busyEvent = {
      type: 'session.status' as const,
      properties: { sessionID: 'session-b', status: { type: 'busy' as const } },
    };
    const idleEvent = {
      type: 'session.idle' as const,
      properties: { sessionID: 'session-b' },
    };
    const completionEvent = {
      type: 'message.updated' as const,
      properties: {
        info: {
          id: 'assistant-1',
          sessionID: 'session-b',
          role: 'assistant' as const,
          time: { created: 1, completed: 2 },
        },
      },
    };

    provider.post({ type: 'server/event', payload: busyEvent });
    provider.post({ type: 'server/event', payload: idleEvent });
    sessionState.handleServerEvent(busyEvent);
    const idleStatusCountBeforeCompletion = (
      posted as Array<{ type?: string; payload?: unknown }>
    ).filter(
      (message) =>
        message.type === 'queued-messages/session-status' &&
        (message.payload as { status?: string } | undefined)?.status === 'idle'
    ).length;
    sessionState.handleServerEvent(completionEvent);
    provider.post({ type: 'server/event', payload: completionEvent });

    const lifecycleEvents = (posted as Array<{ type?: string; payload?: unknown }>).filter(
      (message) => message.type === 'server/event'
    );
    expect(lifecycleEvents).toEqual([
      { type: 'server/event', payload: busyEvent },
      { type: 'server/event', payload: idleEvent },
    ]);
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'busy' },
    });
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'idle' },
    });
    expect(idleStatusCountBeforeCompletion).toBe(2);
    expect(
      (posted as Array<{ type?: string; payload?: unknown }>).filter(
        (message) =>
          message.type === 'queued-messages/session-status' &&
          (message.payload as { status?: string } | undefined)?.status === 'idle'
      )
    ).toHaveLength(idleStatusCountBeforeCompletion);

    posted.length = 0;
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.status',
        properties: {
          sessionID: 'session-b',
          status: { type: 'retry', attempt: 1, message: 'Retrying', next: 8_000 },
        },
      },
    });
    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-b', status: 'busy' },
    });
  });

  it('does not report queued-message idle while a newer busy attempt remains', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    const internals = provider as unknown as {
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      postQueuedSessionStatusFor(sessionId: string, status: 'busy' | 'idle'): void;
      sessionState: SessionStateManager;
    };
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'Follow up',
        droppedFiles: [],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);
    internals.sessionState.markSessionBusy('session-1');
    posted.length = 0;

    internals.postQueuedSessionStatusFor('session-1', 'idle');

    expect(posted).toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-1', status: 'busy' },
    });
    expect(posted).not.toContainEqual({
      type: 'queued-messages/session-status',
      payload: { sessionId: 'session-1', status: 'idle' },
    });
  });

  it('elects one permission automation owner in each endpoint workspace', async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.receive({ type: 'ready' });

    await waitFor(() => {
      const sidebarOwner = (posted as Array<{ type?: string; payload?: { owner?: boolean } }>)
        .filter((message) => message.type === 'permission-automation/update')
        .at(-1)?.payload?.owner;
      const editorOwner = editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type?: string; payload?: { owner?: boolean } })
        .filter((message) => message.type === 'permission-automation/update')
        .at(-1)?.payload?.owner;
      expect(sidebarOwner).toBe(true);
      expect(editorOwner).toBe(true);
    });
  });

  it('advances the permission automation lease when an owner changes workspaces', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'permission-automation/update' })
      )
    );
    const updates = () =>
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type?: string; payload?: { lease?: number } })
        .filter((message) => message.type === 'permission-automation/update');
    const initialLease = updates().at(-1)?.payload?.lease;

    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() => expect(updates().at(-1)?.payload?.lease).not.toBe(initialLease));
    expect(updates().at(-1)?.payload?.lease).toBeGreaterThan(initialLease ?? -1);
  });

  it("keeps workspace A's permission automation lease when workspace B loses its owner", async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 2 } });
    editor.receive({ type: 'ready' });

    const sidebarUpdates = () =>
      (posted as Array<{ type?: string; payload?: { lease?: number } }>).filter(
        (message) => message.type === 'permission-automation/update'
      );
    await waitFor(() => expect(sidebarUpdates().at(-1)?.payload?.lease).toBeTypeOf('number'));
    const workspaceALease = sidebarUpdates().at(-1)?.payload?.lease;

    editor.setVisible(false);

    await waitFor(() => expect(sidebarUpdates().length).toBeGreaterThan(1));
    expect(sidebarUpdates().at(-1)?.payload?.lease).toBe(workspaceALease);
  });

  it('routes session deletion before removing its workspace metadata', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.created',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1];

    eventHandler?.({ type: 'session.deleted', properties: { info: { id: 'session-a' } } });

    expect(posted).toContainEqual({
      type: 'server/event',
      payload: { type: 'session.deleted', properties: { info: { id: 'session-a' } } },
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: { type: 'session.deleted', properties: { info: { id: 'session-a' } } },
    });
  });

  it('defers unknown-session events until their workspace is known', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'permission.asked' as const,
      properties: { id: 'permission-unknown', sessionID: 'session-unknown', permission: 'bash' },
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent(event);

    provider.post({ type: 'server/event', payload: event });

    expect(posted).toEqual([]);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalled();

    const created = {
      type: 'session.created' as const,
      properties: { info: { id: 'session-unknown', directory: '/repo-b' } },
    };
    sessionState.handleServerEvent(created);
    provider.post({ type: 'server/event', payload: created });

    expect(posted).toEqual([{ type: 'server/event', payload: created }]);
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: created,
    });
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'server/event',
      payload: event,
    });
    expect(
      editor.panel.webview.postMessage.mock.calls
        .map(([message]) => message as { type?: string; payload?: unknown })
        .filter((message) => message.type === 'server/event')
        .map((message) => message.payload)
    ).toEqual([event, created]);
  });

  it('flushes deferred events when REST bootstrap learns the session workspace', async () => {
    const { provider, server, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();
    const event = {
      type: 'permission.asked' as const,
      properties: {
        id: 'permission-bootstrap',
        sessionID: 'session-bootstrap',
        permission: 'bash',
      },
    };
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent(event);
    provider.post({ type: 'server/event', payload: event });
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-bootstrap', directory: '/repo-b' }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      editor.receive({
        type: 'api/request',
        payload: { id: 43, method: 'GET', path: '/session' },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'server/event',
          payload: event,
        })
      );
      // Let time pass with both views ready, so a later delivery to the sidebar would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(posted).not.toContainEqual({ type: 'server/event', payload: event });
  });

  it('coalesces session-directory reconciliation during bulk bootstrap', async () => {
    const { provider } = await createSidebarProviderInstance();
    const access = provider as unknown as {
      sessionState: SessionStateManager;
      flushDeferredWorkspaceEvents(): void;
      reconcilePermissionAutomationOwners(): void;
    };
    const flushDeferred = vi.spyOn(access, 'flushDeferredWorkspaceEvents');
    const reconcileOwners = vi.spyOn(access, 'reconcilePermissionAutomationOwners');

    access.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-a', directory: '/repo-a' } },
    });
    access.sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-b', directory: '/repo-b' } },
    });

    expect(flushDeferred).not.toHaveBeenCalled();
    expect(reconcileOwners).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(flushDeferred).toHaveBeenCalledOnce();
    expect(reconcileOwners).toHaveBeenCalledOnce();
  });

  it('rescans deferred workspace events only after a session directory is learned', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    const deferredEvents = Array.from({ length: 100 }, (_, index) => ({
      type: 'todo.updated' as const,
      properties: { sessionID: `deferred-${index}`, todos: [] },
    }));
    for (const event of deferredEvents) provider.post({ type: 'server/event', payload: event });
    const directoryFor = vi.spyOn(sessionState, 'directoryFor');

    for (let index = 0; index < 50; index += 1) {
      provider.post({
        type: 'server/event',
        payload: {
          type: 'todo.updated',
          properties: { sessionID: `known-${index}`, todos: [] },
          workspaceDirectory: '/repo-a',
        },
      });
    }
    const unrelatedLookups = directoryFor.mock.calls.filter(([sessionID]) =>
      sessionID.startsWith('deferred-')
    ).length;
    expect(posted).not.toContainEqual({ type: 'server/event', payload: deferredEvents[0] });

    posted.length = 0;
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'deferred-0', directory: '/repo-a' } },
    });
    await Promise.resolve();

    // Fifty unrelated events once rescanned all 100 deferred events each time.
    expect(unrelatedLookups).toBe(0);
    expect(
      posted.filter((message) => (message as { type?: string }).type === 'server/event')
    ).toEqual([{ type: 'server/event', payload: deferredEvents[0] }]);
  });

  it('delivers a deferred event for an old session learned from a large catalog page', async () => {
    const { provider, posted } = await createRepoAProvider();
    const sessionState = sessionStateOf(provider);
    const queued = {
      type: 'todo.updated' as const,
      properties: { sessionID: 'old-session', todos: [] },
    };
    provider.post({ type: 'server/event', payload: queued });
    expect(posted).not.toContainEqual({ type: 'server/event', payload: queued });

    // Oldest first, as the catalog applies pages; 1,000 rows exceed the bounded metadata.
    sessionState.rememberSessionPage([
      { id: 'old-session', directory: '/repo-a', time: { updated: 1 } },
      ...Array.from({ length: 999 }, (_, index) => ({
        id: `newer-${index}`,
        directory: '/repo-a',
        time: { updated: index + 2 },
      })),
    ]);
    await Promise.resolve();

    // Before the retention fix the old session's directory was evicted before the queue rescan.
    expect(posted).toContainEqual({ type: 'server/event', payload: queued });
  });

  it('reassigns an actionable permission after its session workspace is discovered', async () => {
    const { provider, posted } = await createRepoAProvider();
    await provider.handleMessage({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    const consumeRecoverySnapshot = vi.spyOn(sessionState, 'consumeRecoverySnapshot');
    const editor = await openNewEditorPanel(provider);
    // Finish recovery before ready so its boot replay cannot race the reconciliation assertions.
    expect(consumeRecoverySnapshot).toHaveBeenCalledOnce();
    await consumeRecoverySnapshot.mock.results[0]!.value;
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      })
    );
    sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'permission-late-workspace',
        sessionID: 'session-late-workspace',
        permission: 'bash',
      },
    });
    const access = provider as unknown as {
      reconcilePermissionAutomationOwners(resendActionable?: boolean): void;
    };
    access.reconcilePermissionAutomationOwners(true);
    expect(posted).not.toContainEqual({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    posted.length = 0;
    editor.panel.webview.postMessage.mockClear();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      sessionState.handleServerEvent({
        type: 'session.created',
        properties: { info: { id: 'session-late-workspace', directory: '/repo-b' } },
      });

      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'permission/actionable',
          payload: { permissionId: 'permission-late-workspace' },
        })
      );
      // Let time pass with both views ready, so a later delivery to a non-owner would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(posted).not.toContainEqual({
      type: 'permission/actionable',
      payload: { permissionId: 'permission-late-workspace' },
    });
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'permission-automation/update' })
    );
  });

  it('exposes an external active file to workspace-scoped endpoints', async () => {
    const { provider, posted, contextProvider } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });
    contextProvider.context.activeWorkspacePath = null;
    contextProvider.context.activeFile = {
      path: '/tmp/notes.ts',
      relativePath: '/tmp/notes.ts',
      language: 'typescript',
    };
    provider.post({ type: 'context/update', payload: contextProvider.context });

    expect(lastEditorContext(posted)?.activeFile).toEqual(contextProvider.context.activeFile);
    expect(
      lastEditorContext(editor.panel.webview.postMessage.mock.calls.map(([message]) => message))
        ?.activeFile
    ).toEqual(contextProvider.context.activeFile);
  });

  it('runs editor terminal commands in the editor workspace', async () => {
    const { provider } = await createSidebarProviderInstance();
    attachTestView(provider);
    const editor = await openNewEditorPanel(provider);
    editor.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 2 } });
    await waitForEditorWorkspace(editor, '/repo-b');
    editor.receive({
      type: 'terminal/run',
      payload: { command: 'opencode auth login', title: 'OpenCode' },
    });

    await waitFor(() =>
      expect(getVscodeMock().window.createTerminal).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'OpenCode', cwd: '/repo-b' })
      )
    );
  });

  it('restores an editor workspace from its persisted panel state', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-a';
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    attachTestView(provider);
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.editorViewId': 'editor-repo-b',
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-b' },
      'opencode.workspacePath': '/repo-b',
    });
    restored.receive({ type: 'ready' });

    await waitForEditorWorkspace(restored, '/repo-b');
  });

  it('retains editor content and readiness across tab switches without another handshake', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = await openNewEditorPanel(provider);

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledWith(
      'opencode.editor',
      'OpenCode: New Session',
      expect.anything(),
      { enableScripts: true, retainContextWhenHidden: true }
    );
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: [],
        openSessionIds: [],
        draftViewIds: [expect.any(String)],
      },
    });

    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    const visibleHtml = editor.panel.webview.html;
    editor.ready();
    const internals = provider as unknown as {
      editorPanels: Map<
        string,
        { ready: boolean; webviewSession: { isReady: boolean; getRequestGeneration(): number } }
      >;
    };
    const endpoint = [...internals.editorPanels.values()][0]!;
    await waitFor(() => expect(endpoint.ready).toBe(true));
    const generation = endpoint.webviewSession.getRequestGeneration();

    for (let cycle = 0; cycle < 3; cycle += 1) {
      editor.setVisible(false);
      expect(endpoint.ready).toBe(false);
      expect(endpoint.webviewSession.isReady).toBe(true);
      expect(editor.panel.webview.html).toBe(visibleHtml);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation);
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: false }),
      });

      editor.panel.webview.postMessage.mockClear();
      const event: ServerEvent = {
        type: 'session.status',
        seq: cycle + 1,
        workspaceDirectory: '/repo',
        properties: { sessionID: 'session-1', status: { type: 'busy' } },
      };
      provider.post({ type: 'server/event', payload: event });
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/event',
        payload: event,
      });

      editor.setVisible(true);
      expect(endpoint.ready).toBe(true);
      expect(editor.panel.webview.html).toBe(visibleHtml);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation);
      expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledOnce();
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      });
    }

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/status',
        payload: expect.anything(),
      })
    );

    editor.panel.dispose();
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: { open: false, sessionIds: [], openSessionIds: [] },
    });
  });

  it('suspends restored non-retained editors until their replacement document is ready', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    editor.panel.options.retainContextWhenHidden = false;
    try {
      await provider.deserializeWebviewPanel(editor.panel as never, {
        'opencode.editorViewId': 'legacy-editor',
        'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1' },
      });
      await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
      editor.ready();
      const internals = provider as unknown as {
        editorPanels: Map<
          string,
          { ready: boolean; webviewSession: { isReady: boolean; getRequestGeneration(): number } }
        >;
      };
      const endpoint = [...internals.editorPanels.values()][0]!;
      await waitFor(() => expect(endpoint.ready).toBe(true));
      const generation = endpoint.webviewSession.getRequestGeneration();
      editor.setVisible(false);
      expect(endpoint.ready).toBe(false);
      expect(endpoint.webviewSession.isReady).toBe(false);
      expect(endpoint.webviewSession.getRequestGeneration()).toBe(generation + 1);

      editor.panel.webview.postMessage.mockClear();
      const event: ServerEvent = {
        type: 'session.status',
        seq: 1,
        workspaceDirectory: '/repo',
        properties: { sessionID: 'session-1', status: { type: 'busy' } },
      };
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        provider.post({ type: 'server/event', payload: event });
        // Let time pass while the editor stays suspended, so a deferred delivery would show.
        await vi.advanceTimersByTimeAsync(1_000);
      } finally {
        vi.useRealTimers();
      }
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith({
        type: 'server/event',
        payload: event,
      });

      editor.setVisible(true);
      expect(endpoint.ready).toBe(false);
      expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledTimes(2);
      editor.ready();
      await waitFor(() => expect(endpoint.ready).toBe(true));
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      expect(editor.panel.dispose).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });

  it('broadcasts only visible editor sessions as read', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1');
    expect(posted).toContainEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: ['session-1'],
        openSessionIds: ['session-1'],
      },
    });

    const hiddenMessagesStart = posted.length;
    editor.setVisible(false);
    expect(posted.slice(hiddenMessagesStart)).toContainEqual({
      type: 'editor-tabs/state',
      payload: { open: true, sessionIds: [], openSessionIds: ['session-1'] },
    });

    const visibleMessagesStart = posted.length;
    editor.setVisible(true);
    expect(posted.slice(visibleMessagesStart)).toContainEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: ['session-1'],
        openSessionIds: ['session-1'],
      },
    });
  });

  it('publishes the focused chat session even when both editor panels stay visible', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const first = createPanel();
    const second = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    await provider.openSessionInEditor('session-1');
    await provider.openSessionInEditor('child', undefined, undefined, 'session-2');
    first.setActive(true);
    first.receive({ type: 'webview/focus', payload: { focused: true } });
    first.setActive(false);
    second.setActive(true);
    second.receive({ type: 'webview/focus', payload: { focused: true } });

    expect(
      posted.filter((message) => (message as { type?: string }).type === 'editor-tabs/state').at(-1)
    ).toEqual({
      type: 'editor-tabs/state',
      payload: {
        open: true,
        sessionIds: ['session-1', 'session-2'],
        openSessionIds: ['session-1', 'session-2'],
        activeSessionId: 'session-2',
      },
    });
  });

  it('renames the session from the active editor even if focus changes in the input box', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const first = createPanel();
    const second = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    await provider.openSessionInEditor('session-1', 'Old name', undefined, undefined, '/repo');
    await provider.openSessionInEditor('session-2', 'Other name', undefined, undefined, '/repo');
    first.setActive(true);
    vscode.window.showInputBox.mockImplementationOnce(async () => {
      first.setActive(false);
      second.setActive(true);
      return 'New name';
    });
    server.request
      .mockResolvedValueOnce({
        id: 'session-1',
        directory: '/repo',
        title: 'Old name',
      })
      .mockResolvedValueOnce({
        id: 'session-1',
        directory: '/repo',
        title: 'New name',
      });

    await provider.renameEditorSession();
    expect(server.request).toHaveBeenCalledWith(
      'PATCH',
      '/session/session-1',
      { title: 'New name' },
      { directory: '/repo' }
    );
    expect(first.panel.title).toBe('New name');
    expect(second.panel.title).toBe('Other name');
  });

  it('copies the session name of a right-clicked tab, and explains a chat without a session', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const second = createPanel();
    const vscode = getVscodeMock();
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    await provider.openSessionInEditor('session-1', 'First name', undefined, undefined, '/repo');
    await provider.openNewEditor();
    second.setActive(true);
    const chatTab = (label: string) => ({
      label,
      input: { viewType: 'mainThreadWebview-opencode.editor' },
    });
    window.tabGroups = {
      all: [{ viewColumn: 2, tabs: [chatTab('First name'), chatTab(second.panel.title)] }],
    };
    try {
      await provider.copyEditorSessionName(0);
      expect(vscode.env.clipboard.writeText).toHaveBeenLastCalledWith('First name');

      // The active chat is a draft, so there is no session name to copy.
      vscode.env.clipboard.writeText.mockClear();
      await provider.copyEditorSessionName();
      expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith(
        'This chat has no session yet. Send its first message, then copy its name.'
      );

      // Before its metadata loads, the tab shows a placeholder title that is not the name.
      const third = createPanel();
      vscode.window.createWebviewPanel.mockReturnValueOnce(third.panel);
      await provider.openSessionInEditor('session-3');
      expect(third.panel.title).toBe('OpenCode: Session');
      second.setActive(false);
      third.setActive(true);
      await provider.copyEditorSessionName();
      expect(vscode.env.clipboard.writeText).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenLastCalledWith(
        'The session name has not loaded yet. Try again in a moment.'
      );
    } finally {
      delete window.tabGroups;
    }
  });

  it('renames the session of a right-clicked tab rather than the active one', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const first = createPanel();
    const second = createPanel();
    const vscode = getVscodeMock();
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    vscode.window.createWebviewPanel
      .mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);
    await provider.openSessionInEditor('session-1', 'Old name', undefined, undefined, '/repo');
    await provider.openSessionInEditor('session-2', 'Other name', undefined, undefined, '/repo');
    second.setActive(true);
    const chatTab = (label: string) => ({
      label,
      input: { viewType: 'mainThreadWebview-opencode.editor' },
    });
    // Another group has a file at the same index, so only one chat tab matches.
    window.tabGroups = {
      all: [
        { viewColumn: 1, tabs: [{ label: 'a.ts', input: { uri: '/repo/a.ts' } }] },
        { viewColumn: 2, tabs: [chatTab('Old name'), chatTab('Other name')] },
      ],
    };
    vscode.window.showInputBox.mockResolvedValueOnce('New name');
    server.request
      .mockResolvedValueOnce({ id: 'session-1', directory: '/repo', title: 'Old name' })
      .mockResolvedValueOnce({ id: 'session-1', directory: '/repo', title: 'New name' });
    try {
      await provider.renameEditorSession(0);

      expect(server.request).toHaveBeenCalledWith(
        'PATCH',
        '/session/session-1',
        { title: 'New name' },
        { directory: '/repo' }
      );
      expect(second.panel.title).toBe('Other name');

      // Same titles in one group: the group shows the active second chat, so the right-clicked
      // first tab is the hidden one, not the active chat.
      first.panel.title = 'Same';
      second.panel.title = 'Same';
      first.setVisible(false);
      window.tabGroups = {
        all: [
          {
            viewColumn: 2,
            tabs: [
              { ...chatTab('Same'), isActive: false },
              { ...chatTab('Same'), isActive: true },
            ],
          },
        ],
      };
      server.request.mockClear();
      vscode.window.showInputBox.mockResolvedValueOnce('Renamed');
      server.request
        .mockResolvedValueOnce({ id: 'session-1', directory: '/repo', title: 'Same' })
        .mockResolvedValueOnce({ id: 'session-1', directory: '/repo', title: 'Renamed' });
      await provider.renameEditorSession(0);
      expect(server.request).toHaveBeenCalledWith(
        'PATCH',
        '/session/session-1',
        { title: 'Renamed' },
        { directory: '/repo' }
      );

      // Chat tabs at the same index in two groups cannot be told apart, so nothing is renamed,
      // not even the active chat.
      first.panel.viewColumn = 1;
      first.setVisible(true);
      window.tabGroups = {
        all: [
          { viewColumn: 1, tabs: [{ ...chatTab(first.panel.title), isActive: true }] },
          { viewColumn: 2, tabs: [{ ...chatTab(second.panel.title), isActive: true }] },
        ],
      };
      vscode.window.showInputBox.mockClear();
      vscode.window.showInformationMessage.mockClear();
      await provider.renameEditorSession(0);
      expect(vscode.window.showInputBox).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('Select the tab')
      );
    } finally {
      delete window.tabGroups;
    }
  });

  it('renames the chat a background single chat tab shows, not one it hides', async () => {
    const { provider, server } = await createSidebarProviderInstance({ singleChatTab: true });
    const vscode = getVscodeMock();
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    const host = createPanel();
    vscode.window.createWebviewPanel.mockReturnValue(host.panel);
    await provider.openSessionInEditor('session-1', 'Same', undefined, undefined, '/repo');
    await provider.openSessionInEditor('session-2', 'Same', undefined, undefined, '/repo');
    // The tab is in the background, so neither chat is visible; only the shown one has the tab.
    host.setVisible(false);
    window.tabGroups = {
      all: [
        {
          viewColumn: host.panel.viewColumn,
          tabs: [
            {
              label: 'Same',
              isActive: false,
              input: { viewType: 'mainThreadWebview-opencode.editor' },
            },
          ],
        },
      ],
    };
    vscode.window.showInputBox.mockResolvedValueOnce('Renamed');
    server.request
      .mockResolvedValueOnce({ id: 'session-2', directory: '/repo', title: 'Same' })
      .mockResolvedValueOnce({ id: 'session-2', directory: '/repo', title: 'Renamed' });
    try {
      await provider.renameEditorSession(0);
      expect(server.request).toHaveBeenCalledWith(
        'PATCH',
        '/session/session-2',
        { title: 'Renamed' },
        { directory: '/repo' }
      );
    } finally {
      delete window.tabGroups;
      await provider.dispose();
    }
  });

  it('explains that an unsent chat can be renamed after its first message', async () => {
    const { provider } = await createSidebarProviderInstance();
    const vscode = getVscodeMock();
    const window = vscode.window as typeof vscode.window & { tabGroups?: unknown };
    const editor = await openNewEditorPanel(provider);
    editor.panel.title = 'New Chat';
    window.tabGroups = {
      all: [
        {
          viewColumn: 2,
          tabs: [
            {
              label: 'New Chat',
              isActive: true,
              input: { viewType: 'mainThreadWebview-opencode.editor' },
            },
          ],
        },
      ],
    };
    try {
      await provider.renameEditorSession(0);
      expect(vscode.window.showInputBox).not.toHaveBeenCalled();
      expect(vscode.window.showInformationMessage).toHaveBeenCalledWith(
        expect.stringContaining('no session yet')
      );
    } finally {
      delete window.tabGroups;
    }
  });

  it('does not rename a session that moved out of its recorded directory', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('session-1', 'Old name', undefined, undefined, '/repo');
    editor.setActive(true);
    vscode.window.showInputBox.mockResolvedValueOnce('New name');
    server.request.mockResolvedValueOnce({ id: 'session-1', directory: '/elsewhere' });
    await expect(provider.renameEditorSession()).rejects.toThrow('does not belong');
    expect(server.request).not.toHaveBeenCalledWith(
      'PATCH',
      expect.anything(),
      expect.anything(),
      expect.anything()
    );
  });

  it('puts a requested fork draft in the new editor bootstrap state', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    attachTestView(provider);
    const fork = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(fork.panel);
    server.request.mockResolvedValue({ id: 'fork', directory: '/repo' });
    await provider.handleMessage({
      type: 'session/open-in-editor',
      payload: { sessionId: 'fork', directory: '/repo', draftText: 'Prompt to edit' },
    });
    await waitFor(() => expect(fork.panel.webview.html).toContain('"draftText":"Prompt to edit"'));
  });

  it('closes only the working session editor requested from the sidebar', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    attachTestView(provider);
    const target = createPanel();
    const unrelated = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(target.panel)
      .mockReturnValueOnce(unrelated.panel);
    await provider.openSessionInEditor('child', undefined, undefined, 'session-1', '/repo');
    await provider.openSessionInEditor('session-2', undefined, undefined, undefined, '/repo');
    server.request.mockResolvedValue({ id: 'session-1', directory: '/repo' });

    await provider.handleMessage({
      type: 'api/request',
      payload: {
        id: 1,
        method: 'POST',
        path: '/opencode/session/session-1/working?directory=%2Frepo',
        body: { active: false },
      },
    });
    expect(target.panel.dispose).toHaveBeenCalledOnce();
    expect(unrelated.panel.dispose).not.toHaveBeenCalled();
  });

  const closingSessionRequests = [
    ['Close session', '/opencode/session/session-1/working?directory=%2Frepo', { active: false }],
    [
      'Move to Archive',
      '/opencode/session/session-1/archive?directory=%2Frepo',
      { archived: true },
    ],
  ] as const;

  it.each(closingSessionRequests)(
    'closes the session chat in the single chat tab on %s',
    async (_label, path, body) => {
      const vscode = getVscodeMock();
      const { provider, server } = await createSidebarProviderInstance({ singleChatTab: true });
      const { posted } = attachTestView(provider);
      const editor = createPanel();
      vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
      const sent = () =>
        editor.panel.webview.postMessage.mock.calls.map(
          ([message]) => message as { type: string; id: string }
        );
      try {
        await provider.openSessionInEditor('session-1', undefined, undefined, undefined, '/repo');
        editor.receive({ type: 'container-ready', instanceId: 'first' });
        await provider.openSessionInEditor('session-2', undefined, undefined, undefined, '/repo');
        const [first] = sent()
          .filter((message) => message.type === 'show')
          .map((message) => message.id);
        server.request.mockResolvedValue({ id: 'session-1', directory: '/repo' });

        await provider.handleMessage({
          type: 'api/request',
          payload: { id: 1, method: 'POST', path, body },
        });

        expect(sent()).toContainEqual(expect.objectContaining({ type: 'remove', id: first }));
        // The shared tab stays open for the other session.
        expect(editor.panel.dispose).not.toHaveBeenCalled();
        const tabs = posted.filter(
          (message) => (message as { type?: string }).type === 'editor-tabs/state'
        );
        expect(tabs.at(-1)).toMatchObject({ payload: { openSessionIds: ['session-2'] } });
      } finally {
        await provider.dispose();
      }
    }
  );

  it.each(closingSessionRequests)(
    'closes the regular session tab and leaves the Active list on %s',
    async (_label, path, body) => {
      const storage = new Map<string, unknown>([
        ['opencode.workingSessionIds', ['session-1', 'session-2']],
      ]);
      const { provider, server } = await createSidebarProviderInstance({
        workspaceState: createStoredWorkspaceState(storage),
      });
      const { posted } = attachTestView(provider);
      const target = createPanel();
      const unrelated = createPanel();
      getVscodeMock()
        .window.createWebviewPanel.mockReturnValueOnce(target.panel)
        .mockReturnValueOnce(unrelated.panel);
      await provider.openSessionInEditor('session-1', undefined, undefined, undefined, '/repo');
      await provider.openSessionInEditor('session-2', undefined, undefined, undefined, '/repo');
      server.request.mockResolvedValue({ id: 'session-1', directory: '/repo' });

      await provider.handleMessage({
        type: 'api/request',
        payload: { id: 1, method: 'POST', path, body },
      });

      expect(storage.get('opencode.workingSessionIds')).toEqual(['session-2']);
      expect(posted).toContainEqual({
        type: 'working-sessions/sync',
        payload: { sessionIds: ['session-2'] },
      });
      expect(target.panel.dispose).toHaveBeenCalledOnce();
      expect(unrelated.panel.dispose).not.toHaveBeenCalled();
    }
  );

  describe('tab menu session actions', () => {
    /** Answers session lookups as OpenCode would, with parent links the extension has not seen. */
    function mockSessionTree(
      server: { request: ReturnType<typeof vi.fn> },
      sessions: Record<string, { parentID?: string; directory?: string }>
    ) {
      server.request.mockImplementation(async (_method: string, path: string) => {
        const id = /^\/session\/([^/?]+)$/.exec(path)?.[1];
        const session = id ? sessions[decodeURIComponent(id)] : undefined;
        return session ? { id: decodeURIComponent(id!), directory: '/repo', ...session } : null;
      });
    }

    /** Opens a sub-agent tab whose route still names the sub-agent as root, as after a restart. */
    async function openRestoredSubagentTab(options: { storage?: Map<string, unknown> } = {}) {
      const { provider, server } = await createSidebarProviderInstance(
        options.storage ? { workspaceState: createStoredWorkspaceState(options.storage) } : {}
      );
      const { posted } = attachTestView(provider);
      const target = createPanel();
      const unrelated = createPanel();
      getVscodeMock()
        .window.createWebviewPanel.mockReturnValueOnce(target.panel)
        .mockReturnValueOnce(unrelated.panel);
      await provider.openSessionInEditor('child', undefined, undefined, undefined, '/repo');
      await provider.openSessionInEditor('session-2', undefined, undefined, undefined, '/repo');
      target.setActive(true);
      mockSessionTree(server, {
        child: { parentID: 'session-1' },
        'session-1': {},
        'session-2': {},
      });
      return { provider, server, posted, target, unrelated };
    }

    async function makeReady(editor: ReturnType<typeof createPanel>) {
      await waitFor(() => expect(editor.panel.webview.html).toContain('type="module"'));
      editor.ready();
      editor.receive({
        type: 'commands/state',
        payload: { canAbort: false, canSwitchSessions: true, model: null },
      });
    }

    it('closes the root session that OpenCode reports for the active tab', async () => {
      const storage = new Map<string, unknown>([
        ['opencode.workingSessionIds', ['session-1', 'session-2']],
      ]);
      const { provider, posted, target, unrelated } = await openRestoredSubagentTab({ storage });

      await provider.closeActiveEditorSession();

      expect(storage.get('opencode.workingSessionIds')).toEqual(['session-2']);
      expect(posted).toContainEqual({
        type: 'working-sessions/sync',
        payload: { sessionIds: ['session-2'] },
      });
      expect(target.panel.dispose).toHaveBeenCalledOnce();
      expect(unrelated.panel.dispose).not.toHaveBeenCalled();
    });

    it('does not close a session that left the tab workspace', async () => {
      const storage = new Map<string, unknown>([['opencode.workingSessionIds', ['session-1']]]);
      const { provider, server, target } = await openRestoredSubagentTab({ storage });
      mockSessionTree(server, { child: { directory: '/elsewhere' } });

      await expect(provider.closeActiveEditorSession()).rejects.toThrow('does not belong');

      expect(storage.get('opencode.workingSessionIds')).toEqual(['session-1']);
      expect(target.panel.dispose).not.toHaveBeenCalled();
    });

    it('asks the active editor to move its root session to the Recycle Bin', async () => {
      const { provider, target, unrelated } = await openRestoredSubagentTab();
      await makeReady(target);

      await provider.trashActiveEditorSession();

      const trash = { type: 'command/trash-session', payload: { sessionId: 'session-1' } };
      await waitFor(() => expect(target.panel.webview.postMessage).toHaveBeenCalledWith(trash));
      expect(unrelated.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'command/trash-session' })
      );
      expect(getVscodeMock().window.showErrorMessage).not.toHaveBeenCalled();
    });

    it('reports a Recycle Bin request that the chat did not receive', async () => {
      const { provider, target } = await openRestoredSubagentTab();
      await makeReady(target);
      target.panel.webview.postMessage.mockImplementation(
        (message) => (message as { type?: string }).type !== 'command/trash-session'
      );

      await provider.trashActiveEditorSession();

      await waitFor(() =>
        expect(getVscodeMock().window.showErrorMessage).toHaveBeenCalledWith(
          expect.stringContaining('could not move the session to the Recycle Bin')
        )
      );
    });

    it('ignores tab menu session actions in a new chat editor', async () => {
      const storage = new Map<string, unknown>([['opencode.workingSessionIds', ['session-1']]]);
      const { provider, server } = await createSidebarProviderInstance({
        workspaceState: createStoredWorkspaceState(storage),
      });
      const draft = createPanel();
      getVscodeMock().window.createWebviewPanel.mockReturnValueOnce(draft.panel);
      await provider.openNewEditor();
      draft.setActive(true);
      await makeReady(draft);
      server.request.mockClear();

      await provider.closeActiveEditorSession();
      await provider.trashActiveEditorSession();

      expect(server.request).not.toHaveBeenCalledWith(
        'GET',
        expect.stringMatching(/^\/session\//),
        undefined,
        expect.anything()
      );
      expect(storage.get('opencode.workingSessionIds')).toEqual(['session-1']);
      expect(draft.panel.dispose).not.toHaveBeenCalled();
      expect(draft.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'command/trash-session' })
      );
    });
  });

  it('restores and deduplicates a persisted session panel', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const duplicate = createPanel();
    const state = {
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    };

    await provider.deserializeWebviewPanel(first.panel as never, state);
    await provider.deserializeWebviewPanel(duplicate.panel as never, state);

    expect(first.panel.title).toBe('OpenCode: Session');
    expect(getVscodeMock().Uri.joinPath).toHaveBeenCalledWith(
      expect.anything(),
      'assets',
      'icon.png'
    );
    expect(first.panel.iconPath).toEqual(
      expect.objectContaining({ toString: expect.any(Function) })
    );
    expect(first.panel.reveal).toHaveBeenCalledOnce();
    expect(duplicate.panel.dispose).toHaveBeenCalledOnce();
  });

  it('normalizes a persisted trashed-session route to a new session', async () => {
    const trashedSession = {
      id: 'session-trashed',
      projectID: 'project-1',
      directory: '/repo',
      title: 'Trashed session',
      version: '1',
      time: { created: 1, updated: 2 },
    };
    const storage = new Map<string, unknown>([
      [
        'opencode.sessionTrash',
        [
          {
            rootID: trashedSession.id,
            deletedAt: 3,
            expiresAt: 4,
            root: trashedSession,
            sessions: [trashedSession],
          },
        ],
      ],
    ]);
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) =>
        storage.has(key) ? storage.get(key) : fallback
      ),
      update: vi.fn(() => Promise.resolve()),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.lastOpenedView': { type: 'session', sessionId: trashedSession.id, timestamp: 1 },
    });
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('OpenCode: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('deduplicates restored panels that share a persisted view identity', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const duplicate = createPanel();

    await provider.deserializeWebviewPanel(first.panel as never, {
      'opencode.editorViewId': 'editor-shared',
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    await provider.deserializeWebviewPanel(duplicate.panel as never, {
      'opencode.editorViewId': 'editor-shared',
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-2', timestamp: 2 },
    });

    expect(first.panel.reveal).toHaveBeenCalledOnce();
    expect(duplicate.panel.dispose).toHaveBeenCalledOnce();
  });

  it('rejects a new-chat route until a restored session is confirmed', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('OpenCode: Session');
    expect(restored.panel.webview.postMessage).toHaveBeenCalledWith({
      type: 'command/open-session',
      payload: { sessionId: 'session-1' },
    });

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'session-1', title: 'Restored session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('Restored session');
  });

  it('releases the restored-session latch when the editor becomes ready', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({ type: 'ready' });
    await waitFor(() =>
      expect(
        lastEditorContext(restored.panel.webview.postMessage.mock.calls.map(([message]) => message))
      ).toBeDefined()
    );
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('OpenCode: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('does not restore the previous route after a busy session is detached', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
    });
    restored.receive({ type: 'ready' });
    await waitFor(() =>
      expect(
        lastEditorContext(restored.panel.webview.postMessage.mock.calls.map(([message]) => message))
      ).toBeDefined()
    );
    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'commands/state',
      payload: {
        canAbort: true,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-1',
      },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('OpenCode: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it.each([
    { source: 'header', route: { type: 'new-session' }, title: 'OpenCode: New Session' },
    {
      source: 'notification',
      route: { type: 'session', sessionId: 'session-2', title: 'Notified session' },
      title: 'Notified session',
    },
  ])(
    'accepts $source navigation after command state confirms the restored session',
    async ({ route, title }) => {
      const { provider } = await createSidebarProviderInstance();
      const restored = createPanel();

      await provider.deserializeWebviewPanel(restored.panel as never, {
        'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
      });
      restored.receive({
        type: 'commands/state',
        payload: {
          canAbort: true,
          canSwitchSessions: true,
          model: null,
          sessionId: 'session-1',
        },
      });
      await Promise.resolve();
      restored.panel.webview.postMessage.mockClear();

      restored.receive({ type: 'editor/route-changed', payload: { route } });
      await Promise.resolve();

      expect(restored.panel.title).toBe(title);
      expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'command/open-session' })
      );
    }
  );

  it('releases a restored-session latch after authoritative deletion', async () => {
    const { provider, server } = await createSidebarProviderInstance();
    const restored = createPanel();

    await provider.deserializeWebviewPanel(restored.panel as never, {
      'opencode.lastOpenedView': { type: 'session', sessionId: 'session-deleted', timestamp: 1 },
    });
    const eventHandler = server.on.mock.calls.find(([type]) => type === 'event')?.[1];
    eventHandler?.({
      type: 'session.deleted',
      properties: { info: { id: 'session-deleted' } },
    });
    restored.panel.webview.postMessage.mockClear();

    restored.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'new-session' } },
    });
    await Promise.resolve();

    expect(restored.panel.title).toBe('OpenCode: New Session');
    expect(restored.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
  });

  it('rekeys a draft when its editor route changes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const draft = createPanel();

    await provider.deserializeWebviewPanel(draft.panel as never, undefined);
    draft.receive({
      type: 'editor/route-changed',
      payload: {
        route: { type: 'session', sessionId: 'session-2', title: 'Fix editor sessions' },
      },
    });
    await Promise.resolve();
    await provider.openSessionInEditor('session-2');

    expect(draft.panel.title).toBe('Fix editor sessions');
    expect(draft.panel.reveal).toHaveBeenCalledOnce();
  });

  it('highlights only the reselected editor once it is ready, including repeated selections', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    const otherEditor = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(editor.panel)
      .mockReturnValueOnce(otherEditor.panel);

    await provider.openSessionInEditor('session-1');
    await provider.openSessionInEditor('session-2');
    const highlight = { type: 'command/highlight-session' };
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);

    await provider.openSessionInEditor('session-1');
    expect(editor.panel.reveal).toHaveBeenCalledWith(2, false);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);
    await waitFor(() => expect(editor.panel.webview.html).toContain('type="module"'));
    editor.ready();
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await waitFor(() => expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(highlight));
    const delivered = editor.panel.webview.postMessage.mock.calls
      .map(([message]) => parseExtensionMessage(message))
      .find((message) => message?.type === highlight.type);
    expect(delivered).toEqual(highlight);

    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('session-1');
    expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(highlight);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'command/open-session' })
    );
    expect(otherEditor.panel.webview.postMessage).not.toHaveBeenCalledWith(highlight);
    expect(posted).not.toContainEqual(highlight);
    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledTimes(2);
  });

  it('reuses an editor for another session in the same conversation tree', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('root-session', 'Root', undefined, 'root-session');
    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    editor.receive({ type: 'ready' });
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.objectContaining({ owner: true }),
      })
    );
    editor.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: true, model: null },
    });
    await Promise.resolve();
    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('child-session', 'Child', undefined, 'root-session');
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'command/open-session',
        payload: { sessionId: 'child-session' },
      })
    );
    editor.panel.webview.postMessage.mockClear();
    await provider.openSessionInEditor('root-session', 'Root', undefined, 'root-session');

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    expect(editor.panel.reveal).toHaveBeenCalledTimes(2);
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'command/open-session',
        payload: { sessionId: 'root-session' },
      })
    );
  });

  it('stores and broadcasts the model variant before opening an editor', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1', 'Session 1', {
      providerID: 'openai',
      modelID: 'gpt-5.6-sol',
      variant: 'xhigh',
    });

    expect(workspaceState.update).toHaveBeenCalledWith('opencode.sessionSelectedModels', {
      'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
    });
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: {
        models: {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        },
      },
    });
  });

  it('uses authoritative session metadata for an editor title', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openSessionInEditor('session-1');
    expect(editor.panel.title).toBe('OpenCode: Session');

    (
      provider as unknown as {
        sessionState: {
          handleServerEvent(event: {
            type: 'session.updated';
            properties: { info: { id: string; title: string } };
          }): void;
        };
      }
    ).sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Authoritative title' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'Authoritative title' } },
      },
    });

    expect(editor.panel.title).toBe('Authoritative title');
  });

  it('sends a renamed tab title to the session list right away', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    await provider.openSessionInEditor('session-1');
    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'session-1', title: 'Review the patch' } },
    });
    await waitFor(() =>
      expect(posted).toContainEqual({
        type: 'editor-tabs/state',
        payload: expect.objectContaining({ sessionTitles: { 'session-1': 'Review the patch' } }),
      })
    );
  });

  it('does not replace a known editor title with placeholder updates', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const sessionState = sessionStateOf(provider);

    await provider.openSessionInEditor('session-1');
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'Stable title' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'Stable title' } },
      },
    });

    editor.receive({
      type: 'editor/route-changed',
      payload: { route: { type: 'session', sessionId: 'session-1', title: 'New Chat' } },
    });
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'session-1', title: 'New Chat' } },
    });
    provider.post({
      type: 'server/event',
      payload: {
        type: 'session.updated',
        properties: { info: { id: 'session-1', title: 'New Chat' } },
      },
    });

    expect(editor.panel.title).toBe('Stable title');
  });

  it('treats only the ready sidebar active route as visible attention', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    const isVisible = (sessionId: string) =>
      (
        provider as unknown as {
          isSessionAttentionVisible(id: string): boolean;
        }
      ).isSessionAttentionVisible(sessionId);

    expect(isVisible('session-1')).toBe(false);
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    expect(isVisible('session-1')).toBe(false);

    sidebar.receive({ type: 'ready' });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'session-1',
      },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(true));
    expect(isVisible('session-2')).toBe(false);

    sidebar.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(true));

    sidebar.receive({
      type: 'commands/state',
      payload: { canAbort: false, canSwitchSessions: false, model: null, sessionId: null },
    });
    await waitFor(() => expect(isVisible('session-1')).toBe(false));
  });

  it('shows status attention only while every OpenCode chat is hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    sidebar.receive({ type: 'ready' });
    const sessionState = sessionStateOf(provider);
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'OpenCode Attention'
    )?.value;

    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'session-1', title: 'Blocked work', directory: '/repo' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'session-1', questions: [] },
    });
    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();

    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-1',
      },
    });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: true,
        model: null,
        sessionId: 'session-2',
      },
    });

    expect(statusItem?.show).not.toHaveBeenCalled();
    expect(statusItem?.hide).not.toHaveBeenCalled();
    expect(provider.getStatusBarClickAction()).toBe('focus');

    sidebar.setVisible(false);

    expect(statusItem?.show).toHaveBeenCalledOnce();
    expect(statusItem?.text).toBe('$(bell-dot) OpenCode: 1 waiting');
    expect(provider.getStatusBarClickAction()).toBe('attention');

    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();
    sessionState.handleServerEvent({
      type: 'question.replied',
      properties: { requestID: 'question-1', sessionID: 'session-1' },
    });
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'session-1', title: 'Updated blocked work', directory: '/repo' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-2', sessionID: 'session-1', questions: [] },
    });

    expect(statusItem?.show).not.toHaveBeenCalled();
    expect(statusItem?.hide).not.toHaveBeenCalled();
    expect(statusItem?.text).toBe('$(bell-dot) OpenCode: 1 waiting');

    sidebar.setVisible(true);

    expect(statusItem?.hide).toHaveBeenCalledOnce();
    expect(provider.getStatusBarClickAction()).toBe('focus');
  });

  it('shows status attention for a dedicated multi-root workspace request', async () => {
    const contextProvider = createContextProvider();
    contextProvider.context.workspacePath = '/repo-b';
    contextProvider.context.workspaceDirectory = '/workspaces';
    contextProvider.context.workspaceFolders = [
      { name: 'Repo A', path: '/repo-a' },
      { name: 'Repo B', path: '/repo-b' },
    ];
    contextProvider.getOpenWorkspaceRoot.mockImplementation((directory: string) =>
      directory === '/repo-a' || directory === '/repo-b' ? directory : null
    );
    const { provider } = await createSidebarProviderInstance({ contextProvider });
    const { view } = attachTestView(provider);
    await provider.handleMessage({ type: 'ready' });
    view.visible = false;
    const sessionState = sessionStateOf(provider);
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: { info: { id: 'workspace-session', directory: '/workspaces' } },
    });
    sessionState.handleServerEvent({
      type: 'permission.asked',
      properties: {
        id: 'workspace-permission',
        sessionID: 'workspace-session',
        permission: 'bash',
      },
    });
    sessionState.revealPermission('workspace-permission');
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'OpenCode Attention'
    )?.value;

    expect(statusItem?.text).toBe('$(bell-dot) OpenCode: 1 waiting');
    expect(provider.getStatusBarClickAction()).toBe('attention');
  });

  it('does not pulse plan attention while the visible chat resumes from a question', async () => {
    const { provider } = await createSidebarProviderInstance();
    const sidebar = createPanel();
    await provider.resolveWebviewView(sidebar.panel as never, {} as never, {} as never);
    await waitFor(() => expect(sidebar.panel.webview.html).toContain('__initialWebviewState'));
    sidebar.receive({ type: 'ready' });
    sidebar.receive({
      type: 'commands/state',
      payload: {
        canAbort: false,
        canSwitchSessions: false,
        model: null,
        sessionId: 'plan-1',
      },
    });
    await waitFor(() =>
      expect(
        (
          provider as unknown as {
            isSessionAttentionVisible(sessionId: string): boolean;
          }
        ).isSessionAttentionVisible('plan-1')
      ).toBe(true)
    );
    const sessionState = (
      provider as unknown as {
        sessionState: {
          handleServerEvent(event: unknown): void;
          setSessionUnreadState(
            sessionId: string,
            kind: 'completed',
            unread: boolean,
            directory: string,
            markerAt: number
          ): void;
          completed: ReadonlySet<string>;
        };
      }
    ).sessionState;
    sessionState.handleServerEvent({
      type: 'session.updated',
      properties: {
        info: { id: 'plan-1', title: 'Visible plan', directory: '/repo', agent: 'plan' },
      },
    });
    sessionState.handleServerEvent({
      type: 'question.asked',
      properties: { id: 'question-1', sessionID: 'plan-1', questions: [] },
    });
    sessionState.handleServerEvent({
      type: 'question.replied',
      properties: { requestID: 'question-1', sessionID: 'plan-1' },
    });
    const statusItem = getVscodeMock().window.createStatusBarItem.mock.results.find(
      (result) => result.value.name === 'OpenCode Attention'
    )?.value;
    statusItem?.show.mockClear();
    statusItem?.hide.mockClear();

    sessionState.setSessionUnreadState('plan-1', 'completed', true, '/repo', 500);

    expect(sessionState.completed.has('plan-1')).toBe(false);
    expect(statusItem?.show).not.toHaveBeenCalled();

    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'busy' } },
    });
    sessionState.handleServerEvent({
      type: 'session.status',
      properties: { sessionID: 'plan-1', status: { type: 'idle' } },
    });

    expect(sessionState.completed.has('plan-1')).toBe(true);
    expect(statusItem?.show).not.toHaveBeenCalled();
  });

  it('omits plan-specific notifications even when the extension is hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { view } = attachTestView(provider);
    const sessionState = (
      provider as unknown as {
        sessionState: { handleServerEvent(event: unknown): void };
      }
    ).sessionState;
    const completePlan = (sessionId: string, title: string) => {
      sessionState.handleServerEvent({
        type: 'session.updated',
        properties: { info: { id: sessionId, title } },
      });
      sessionState.handleServerEvent({
        type: 'message.updated',
        properties: { info: { sessionID: sessionId, role: 'assistant', agent: 'plan' } },
      });
      sessionState.handleServerEvent({
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'busy' } },
      });
      sessionState.handleServerEvent({
        type: 'session.status',
        properties: { sessionID: sessionId, status: { type: 'idle' } },
      });
    };

    completePlan('session-visible', 'Visible plan');
    view.visible = false;
    completePlan('session-hidden', 'Hidden plan');
    expect(getVscodeMock().window.showInformationMessage).not.toHaveBeenCalled();
  });

  it('moves a sidebar queue to an editor opened for the same session', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    const internals = provider as unknown as {
      endpoints: Set<{ ready: boolean; surface: string; viewId: string }>;
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      setEndpointReady(endpoint: unknown, ready: boolean): void;
    };
    const sidebar = [...internals.endpoints].find((endpoint) => endpoint.surface === 'sidebar');
    if (!sidebar) throw new Error('Expected sidebar endpoint');
    internals.setEndpointReady(sidebar, true);
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        sessionId: 'session-1',
        text: 'Continue in the editor',
        agent: 'build',
        droppedFiles: [{ path: '/repo/file.ts', relativePath: 'file.ts', type: 'file' }],
        clipboardImages: [],
        terminalSelection: null,
      },
    ]);

    await provider.openSessionInEditor('session-1');
    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    editor.receive({ type: 'ready' });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [
            expect.objectContaining({
              id: 'queue-1',
              sessionId: 'session-1',
              text: 'Continue in the editor',
              agent: 'build',
              ownerViewId: expect.stringMatching(/^editor-/),
              droppedFiles: [{ path: '/repo/file.ts', relativePath: 'file.ts', type: 'file' }],
            }),
          ],
        },
      })
    );
  });

  it('gives the session list the queue counts of every view', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = await openNewEditorPanel(provider);
    try {
      editor.ready();
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'config/update' })
        )
      );
      editor.receive({
        type: 'queued-messages/update',
        payload: {
          mutationId: 'enqueue-1',
          messages: [
            {
              id: 'queue-1',
              sessionId: 'session-1',
              text: 'Continue',
              droppedFiles: [],
              clipboardImages: [],
              terminalSelection: null,
            },
          ],
        },
      });

      await waitFor(() =>
        expect(posted).toContainEqual({
          type: 'queued-messages/sync',
          payload: { messages: [], sessionCounts: { 'session-1': 1 } },
        })
      );
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'queued-messages/sync',
          payload: expect.objectContaining({ sessionCounts: expect.anything() }),
        })
      );

      // A session list that starts later receives the counts with its boot messages.
      posted.length = 0;
      await provider.handleMessage({ type: 'ready' });
      await waitFor(() =>
        expect(posted).toContainEqual({
          type: 'queued-messages/sync',
          payload: { messages: [], sessionCounts: { 'session-1': 1 } },
        })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('transfers an editor queue to the next ready view when hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoEditors(provider);
    first.receive({ type: 'ready' });
    second.receive({ type: 'ready' });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'permission-automation/update',
        payload: expect.any(Object),
      })
    );
    first.receive({
      type: 'queued-messages/update',
      payload: {
        mutationId: 'enqueue-1',
        messages: [
          {
            id: 'queue-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1' })],
          mutationId: 'enqueue-1',
        },
      })
    );
    second.panel.webview.postMessage.mockClear();

    first.setVisible(false);

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
  });

  it('transfers an editor queue when delivery failure makes its endpoint unavailable', async () => {
    const { provider } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-1',
            messageId: 'message-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-1' })] },
      })
    );
    second.panel.webview.postMessage.mockClear();
    first.panel.webview.postMessage.mockResolvedValueOnce(false);

    provider.post({ type: 'command/focus-input' });

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
  });

  it('does not leave an optimistically transferred queue unclaimable after persistence fails', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-1',
            sessionId: 'session-1',
            text: 'Continue',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    const queuedMessages = (
      provider as unknown as { queuedMessages: { whenIdle(): Promise<void> } }
    ).queuedMessages;
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-1' })] },
      })
    );
    await queuedMessages.whenIdle();

    let rejectedOwnershipWrite = false;
    workspaceState.update.mockImplementation((key: string) => {
      if (!rejectedOwnershipWrite && key === 'opencode.queuedMessages') {
        rejectedOwnershipWrite = true;
        return Promise.reject(new Error('ownership write failed'));
      }
      return Promise.resolve();
    });
    second.panel.webview.postMessage.mockClear();

    first.panel.dispose();

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: {
          messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
        },
      })
    );
    await queuedMessages.whenIdle();
    const latestSnapshot = (
      second.panel.webview.postMessage.mock.calls.map(([message]) => message) as Array<{
        type?: string;
        payload?: { messages?: QueuedMessageSnapshot[] };
      }>
    )
      .filter((message) => message.type === 'queued-messages/sync')
      .at(-1);
    second.receive({
      type: 'queued-messages/claim',
      payload: { requestId: 91, itemId: 'queue-1', sessionId: 'session-1' },
    });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/claim-result',
        payload: expect.objectContaining({ requestId: 91 }),
      })
    );
    const claimResult = (
      second.panel.webview.postMessage.mock.calls.map(([message]) => message) as Array<{
        type?: string;
        payload?: { requestId?: number; granted?: boolean };
      }>
    ).findLast((message) => message.type === 'queued-messages/claim-result');

    expect({
      messages: latestSnapshot?.payload?.messages ?? [],
      granted: claimResult?.payload?.granted,
    }).toEqual({
      messages: [expect.objectContaining({ id: 'queue-1', ownerViewId: 'editor-second' })],
      granted: true,
    });
  });

  it('retries queue ownership after two persistence failures remove the durable owner', async () => {
    const { provider, workspaceState } = await createSidebarProviderInstance();
    const { first, second } = await restoreTwoReadyEditors(provider);
    first.receive({
      type: 'queued-messages/update',
      payload: {
        messages: [
          {
            id: 'queue-retry',
            sessionId: 'session-retry',
            text: 'Continue after persistence recovers',
            droppedFiles: [],
            clipboardImages: [],
            terminalSelection: null,
          },
        ],
      },
    });
    const queuedMessages = (
      provider as unknown as { queuedMessages: { whenIdle(): Promise<void> } }
    ).queuedMessages;
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/sync',
        payload: { messages: [expect.objectContaining({ id: 'queue-retry' })] },
      })
    );
    await queuedMessages.whenIdle();

    let ownershipWriteAttempts = 0;
    workspaceState.update.mockImplementation((key: string) => {
      if (key !== 'opencode.queuedMessages') return Promise.resolve();
      ownershipWriteAttempts += 1;
      return ownershipWriteAttempts <= 2
        ? Promise.reject(new Error(`ownership write ${ownershipWriteAttempts} failed`))
        : Promise.resolve();
    });

    first.panel.dispose();
    await queuedMessages.whenIdle();

    expect(ownershipWriteAttempts).toBe(3);
    second.receive({
      type: 'queued-messages/claim',
      payload: { requestId: 92, itemId: 'queue-retry', sessionId: 'session-retry' },
    });
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'queued-messages/claim-result',
        payload: expect.objectContaining({ requestId: 92, granted: true }),
      })
    );
  });

  it('keeps interrupted recovery claimable until the elected view acknowledges it', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider);
    expect(first.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      first.receive({ type: 'ready' });
      second.receive({ type: 'ready' });
      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 1, sessionIds: ['session-1'] },
        })
      );
      // Let time pass with both views ready, so a later claim to the other view would show.
      await vi.advanceTimersByTimeAsync(1_000);
    } finally {
      vi.useRealTimers();
    }
    expect(second.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    first.setVisible(false);
    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    first.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: ['session-1'] },
    });
    await Promise.resolve();
    expect(storage.get('opencode.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);

    second.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 2, consumedSessionIds: ['session-1'] },
    });
    await waitFor(() => expect(storage.get('opencode.interruptedSessions')).toEqual([]));
    await provider.dispose();

    const restarted = await createSidebarProviderInstance({ workspaceState });
    const third = await openNewEditorPanel(restarted.provider);
    await waitFor(() => expect(third.panel.webview.html).toContain('opencode-editor-surface'));
    third.receive({ type: 'ready' });
    await Promise.resolve();
    expect(third.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );
  });

  it('partitions interrupted recovery claims by endpoint workspace', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [
          { id: 'session-a', title: 'A', directory: '/repo-a' },
          { id: 'session-b', title: 'B', directory: '/repo-b' },
        ],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider, ['/repo-a', '/repo-b']);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      first.receive({ type: 'ready' });
      second.receive({ type: 'ready' });
      // Under fake timers each poll also advances the fake clock.
      await vi.waitFor(() =>
        expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 1, sessionIds: ['session-a'] },
        })
      );
      // Let time pass with both views ready, so a later claim to the other workspace would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(second.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'recovery/interrupted-sessions',
          payload: expect.objectContaining({ sessionIds: expect.arrayContaining(['session-a']) }),
        })
      );

      first.receive({
        type: 'recovery/interrupted-sessions-ack',
        payload: { claimId: 1, consumedSessionIds: ['session-a'] },
      });
      await vi.waitFor(() =>
        expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'recovery/interrupted-sessions',
          payload: { claimId: 2, sessionIds: ['session-b'] },
        })
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(first.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'recovery/interrupted-sessions',
          payload: expect.objectContaining({ sessionIds: expect.arrayContaining(['session-b']) }),
        })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reassigns interrupted recovery when the claiming view changes workspace', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [{ id: 'session-a', title: 'Interrupted', directory: '/repo-a' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { first, second } = await restoreTwoEditors(provider, ['/repo-a', '/repo-a']);
    first.receive({ type: 'ready' });
    second.receive({ type: 'ready' });
    await waitFor(() =>
      expect(first.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-a'] },
      })
    );

    first.receive({ type: 'workspace/select', payload: { path: '/repo-b', requestId: 1 } });

    await waitFor(() =>
      expect(second.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-a'] },
      })
    );
  });

  it('retains legacy interrupted recovery until bootstrap resolves its workspace', async () => {
    const storage = new Map<string, unknown>([
      ['opencode.interruptedSessions', [{ id: 'session-legacy', title: 'Legacy' }]],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider, server } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'opencode.editorViewId': 'editor-legacy',
      'opencode.workspacePath': '/repo-b',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    editor.receive({ type: 'ready' });
    await Promise.resolve();
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );
    expect(storage.get('opencode.interruptedSessions')).toEqual([
      { id: 'session-legacy', title: 'Legacy' },
    ]);
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session?limit=1000000') {
        return [{ id: 'session-legacy', directory: '/repo-b' }];
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    editor.receive({
      type: 'api/request',
      payload: { id: 44, method: 'GET', path: '/session' },
    });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-legacy'] },
      })
    );
  });

  it('redelivers an unacknowledged recovery claim after the webview reloads', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'opencode.editorViewId': 'editor-recovery',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-1'] },
      })
    );

    const endpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<string, { webviewSession: { reload(): Promise<void> } }>;
        }
      ).editorPanels.values(),
    ][0];
    if (!endpoint) throw new Error('Expected an editor endpoint');
    editor.panel.webview.postMessage.mockClear();
    await endpoint.webviewSession.reload();
    editor.receive({ type: 'ready' });

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    expect(storage.get('opencode.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);
    await provider.dispose();
  });

  it('retains failed recovery work without retrying until the webview reloads', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [{ id: 'session-1', title: 'Interrupted', directory: '/repo' }],
      ],
    ]);
    const workspaceState = createStoredWorkspaceState(storage);
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'opencode.editorViewId': 'editor-recovery',
    });
    await waitFor(() => expect(editor.panel.webview.html).toContain('opencode-editor-surface'));
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-1'] },
      })
    );

    editor.panel.webview.postMessage.mockClear();
    editor.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: [] },
    });
    await waitFor(() =>
      expect(workspaceState.update).toHaveBeenCalledWith('opencode.interruptedSessions', [
        { id: 'session-1', title: 'Interrupted', directory: '/repo' },
      ])
    );
    expect(storage.get('opencode.interruptedSessions')).toEqual([
      { id: 'session-1', title: 'Interrupted', directory: '/repo' },
    ]);
    expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    const endpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<string, { webviewSession: { reload(): Promise<void> } }>;
        }
      ).editorPanels.values(),
    ][0];
    if (!endpoint) throw new Error('Expected an editor endpoint');
    await endpoint.webviewSession.reload();
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-1'] },
      })
    );
    await provider.dispose();
  });

  it('releases failed recovery only when its claimant endpoint becomes unready', async () => {
    const storage = new Map<string, unknown>([
      [
        'opencode.interruptedSessions',
        [{ id: 'session-a', title: 'Interrupted', directory: '/repo-a' }],
      ],
    ]);
    const workspaceState = {
      get: vi.fn((key: string, fallback?: unknown) =>
        storage.has(key) ? storage.get(key) : fallback
      ),
      update: vi.fn((key: string, value: unknown) => {
        storage.set(key, value);
        return Promise.resolve();
      }),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const claimant = createPanel();
    const unrelated = createPanel();
    await provider.deserializeWebviewPanel(claimant.panel as never, {
      'opencode.editorViewId': 'editor-claimant',
      'opencode.workspacePath': '/repo-a',
    });
    await provider.deserializeWebviewPanel(unrelated.panel as never, {
      'opencode.editorViewId': 'editor-unrelated',
      'opencode.workspacePath': '/repo-b',
    });
    await waitFor(() => expect(claimant.panel.webview.html).toContain('opencode-editor-surface'));
    await waitFor(() => expect(unrelated.panel.webview.html).toContain('opencode-editor-surface'));
    claimant.receive({ type: 'ready' });
    unrelated.receive({ type: 'ready' });
    await waitFor(() =>
      expect(claimant.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 1, sessionIds: ['session-a'] },
      })
    );
    claimant.receive({
      type: 'recovery/interrupted-sessions-ack',
      payload: { claimId: 1, consumedSessionIds: [] },
    });
    await waitFor(() =>
      expect(workspaceState.update).toHaveBeenCalledWith(
        'opencode.interruptedSessions',
        expect.any(Array)
      )
    );
    claimant.panel.webview.postMessage.mockClear();

    unrelated.setVisible(false);
    await Promise.resolve();

    expect(claimant.panel.webview.postMessage).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'recovery/interrupted-sessions' })
    );

    const claimantEndpoint = [
      ...(
        provider as unknown as {
          editorPanels: Map<
            string,
            { viewId: string; webviewSession: { reload(): Promise<void> } }
          >;
        }
      ).editorPanels.values(),
    ].find((endpoint) => endpoint.viewId === 'editor-claimant');
    if (!claimantEndpoint) throw new Error('Expected the claimant editor endpoint');
    await claimantEndpoint.webviewSession.reload();
    claimant.receive({ type: 'ready' });

    await waitFor(() =>
      expect(claimant.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'recovery/interrupted-sessions',
        payload: { claimId: 2, sessionIds: ['session-a'] },
      })
    );
    await provider.dispose();
  });

  it('releases decoded editor draft image files when the panel closes', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'opencode.editorViewId': 'editor-draft',
    });
    editor.receive({ type: 'ready' });
    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'context/update' })
      )
    );
    const internals = provider as unknown as {
      draftImages: {
        list(viewId: string): Array<{ contextFile?: DroppedFile }>;
        update(images: unknown[], viewId: string): Promise<void>;
      };
      droppedFilesService: {
        fromContent(...args: unknown[]): Promise<DroppedFile[]>;
        removeOwnedFiles(paths: Iterable<string>): Promise<void>;
      };
    };
    vi.spyOn(internals.droppedFilesService, 'fromContent').mockResolvedValue([
      {
        path: '/tmp/opencode/image.png',
        relativePath: 'image.png',
        type: 'file',
      },
    ]);
    const removeOwnedFiles = vi
      .spyOn(internals.droppedFilesService, 'removeOwnedFiles')
      .mockResolvedValue();
    editor.receive({
      type: 'composer/images-update',
      payload: {
        images: [
          {
            id: 'image-1',
            url: 'data:image/png;base64,AA==',
            mime: 'image/png',
            filename: 'image.png',
            size: 1,
          },
        ],
      },
    });
    await waitFor(() => expect(internals.draftImages.list('editor-draft')).toHaveLength(1));
    editor.receive({
      type: 'images/store',
      payload: { id: 'image-1', name: 'image.png', content: 'AA==', size: 1 },
    });
    await waitFor(() =>
      expect(internals.draftImages.list('editor-draft')[0]?.contextFile?.path).toBe(
        '/tmp/opencode/image.png'
      )
    );

    editor.panel.dispose();

    await waitFor(() => expect(removeOwnedFiles).toHaveBeenCalledWith(['/tmp/opencode/image.png']));
    expect(internals.draftImages.list('editor-draft')).toEqual([]);
  });

  it('keeps editor draft image files still referenced by a transferred queued message', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    await provider.deserializeWebviewPanel(editor.panel as never, {
      'opencode.editorViewId': 'editor-draft',
    });
    const contextFile: DroppedFile = {
      path: '/tmp/opencode/image.png',
      relativePath: 'image.png',
      type: 'file',
    };
    const image = {
      id: 'image-1',
      url: 'data:image/png;base64,AA==',
      mime: 'image/png',
      filename: 'image.png',
      size: 1,
      contextFile,
    };
    const internals = provider as unknown as {
      draftImages: { update(images: unknown[], viewId: string): Promise<void> };
      queuedMessages: { update(messages: QueuedMessageSnapshot[]): Promise<void> };
      droppedFilesService: { removeOwnedFiles(paths: Iterable<string>): Promise<void> };
    };
    const removeOwnedFiles = vi
      .spyOn(internals.droppedFilesService, 'removeOwnedFiles')
      .mockResolvedValue();
    // The panel's dispose handler starts this release without awaiting it.
    const transfer = vi.spyOn(
      provider as unknown as { transferEditorDraftState(viewId: string): Promise<void> },
      'transferEditorDraftState'
    );
    await internals.draftImages.update([image], 'editor-draft');
    await internals.queuedMessages.update([
      {
        id: 'queue-1',
        ownerViewId: 'editor-draft',
        sessionId: 'session-1',
        text: 'Inspect the image',
        droppedFiles: [],
        clipboardImages: [image],
        terminalSelection: null,
      },
    ]);

    editor.panel.dispose();
    expect(transfer).toHaveBeenCalledExactlyOnceWith('editor-draft');
    await transfer.mock.results[0]?.value;

    expect(removeOwnedFiles).toHaveBeenCalled();
    expect(removeOwnedFiles.mock.calls.flatMap(([paths]) => [...paths])).not.toContain(
      contextFile.path
    );
  });

  it('removes a stored image if its target disappears before storage completes', async () => {
    const { provider } = await createSidebarProviderInstance();
    let finishStore!: (files: DroppedFile[]) => void;
    const stored = new Promise<DroppedFile[]>((resolve) => {
      finishStore = resolve;
    });
    const service = (
      provider as unknown as {
        droppedFilesService: {
          fromContent(...args: unknown[]): Promise<DroppedFile[]>;
          removeOwnedFile(path: string): Promise<void>;
        };
      }
    ).droppedFilesService;
    vi.spyOn(service, 'fromContent').mockReturnValue(stored);
    const removeOwnedFile = vi.spyOn(service, 'removeOwnedFile').mockResolvedValue();
    const post = vi.fn();
    let available = true;
    const operation = (
      provider as unknown as {
        storeImage(
          payload: { id: string; name: string; content: string; size: number },
          postMessage: (message: unknown) => void,
          isAvailable: () => boolean
        ): Promise<void>;
      }
    ).storeImage(
      { id: 'image-1', name: 'image.png', content: 'AA==', size: 1 },
      post,
      () => available
    );
    available = false;
    finishStore([{ path: '/tmp/opencode/late.png', relativePath: 'late.png', type: 'file' }]);
    await operation;

    expect(removeOwnedFile).toHaveBeenCalledWith('/tmp/opencode/late.png');
    expect(post).not.toHaveBeenCalled();
  });

  it('waits for model persistence so delayed hints reach initial state and existing views', async () => {
    const updateStarted = deferred<void>();
    const updated = deferred<void>();
    const workspaceState = {
      get: vi.fn((_key: string, fallback?: unknown) => fallback),
      update: vi
        .fn()
        .mockImplementationOnce(() => {
          updateStarted.resolve();
          return updated.promise;
        })
        .mockResolvedValue(undefined),
    };
    const { provider } = await createSidebarProviderInstance({ workspaceState });
    const { posted } = attachTestView(provider);
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const opening = provider.openSessionInEditor('session-1', 'Session 1', {
        providerID: 'openai',
        modelID: 'gpt-5.6-sol',
        variant: 'xhigh',
      });
      await updateStarted.promise;
      // Let time pass while persistence is still pending, so an early panel would show.
      await vi.advanceTimersByTimeAsync(1_000);
      expect(workspaceState.update).toHaveBeenCalledOnce();
      expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
      updated.resolve();
      await opening;
    } finally {
      vi.useRealTimers();
    }

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    await waitFor(() => expect(editor.panel.webview.html).toContain('gpt-5.6-sol'));
    expect(posted).toContainEqual({
      type: 'session-models/sync',
      payload: {
        models: {
          'session-1': { providerID: 'openai', modelID: 'gpt-5.6-sol', variant: 'xhigh' },
        },
      },
    });
  });

  it('reopens a session editor after its previous panel is closed', async () => {
    const { provider } = await createSidebarProviderInstance();
    const first = createPanel();
    const second = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(first.panel)
      .mockReturnValueOnce(second.panel);

    await provider.openSessionInEditor('session-1');
    first.panel.dispose();
    await provider.openSessionInEditor('session-1');

    expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledTimes(2);
    expect(second.panel.title).toBe('OpenCode: Session');
  });

  it('leaves panels open while the extension deactivates so VS Code can restore them', async () => {
    const { provider } = await createSidebarProviderInstance();
    const panel = createPanel();
    await provider.deserializeWebviewPanel(panel.panel as never, undefined);

    await provider.dispose();

    expect(panel.panel.dispose).not.toHaveBeenCalled();
    expect(panel.registeredDisposables.length).toBeGreaterThan(0);
    expect(panel.registeredDisposables.every((item) => item.dispose.mock.calls.length === 1)).toBe(
      true
    );
  });

  it('does not create or attach editor endpoints after deactivation starts', async () => {
    const { provider } = await createSidebarProviderInstance();
    const restored = createPanel();
    await provider.dispose();

    await provider.openNewEditor();
    await provider.deserializeWebviewPanel(restored.panel as never, undefined);

    expect(getVscodeMock().window.createWebviewPanel).not.toHaveBeenCalled();
    expect(restored.panel.onDidDispose).not.toHaveBeenCalled();
    expect(restored.panel.webview.onDidReceiveMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'prepares a hidden restored editor with retention %s for its first reveal',
    async (retainsContext) => {
      const { provider } = await createSidebarProviderInstance();
      const panel = createPanel();
      panel.panel.options.retainContextWhenHidden = retainsContext;
      panel.panel.visible = false;

      await provider.deserializeWebviewPanel(panel.panel as never, {
        'opencode.lastOpenedView': { type: 'session', sessionId: 'session-1', timestamp: 1 },
      });

      expect(panel.panel.webview.html).toContain('--vscode-editor-background');
      expect(panel.panel.webview.html).not.toContain('webview.mjs');

      panel.setVisible(true);
      await waitFor(() => expect(panel.panel.webview.html).toContain('type="module"'));
      expect(panel.panel.webview.onDidReceiveMessage).toHaveBeenCalledTimes(retainsContext ? 1 : 2);

      panel.panel.webview.postMessage.mockClear();
      panel.ready();
      await waitFor(() =>
        expect(panel.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'server/status',
          payload: expect.anything(),
        })
      );
    }
  );

  it('initializes a new editor whose panel starts hidden', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    editor.panel.visible = false;
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);

    await provider.openNewEditor();
    await waitFor(() => expect(editor.panel.webview.html).toContain('type="module"'));
    editor.panel.webview.postMessage.mockClear();
    editor.ready();

    await waitFor(() =>
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'server/status',
        payload: expect.anything(),
      })
    );
    const internals = provider as unknown as {
      editorPanels: Map<string, { ready: boolean; webviewSession: { isReady: boolean } }>;
    };
    const endpoint = [...internals.editorPanels.values()][0]!;
    expect(endpoint.webviewSession.isReady).toBe(true);
    expect(endpoint.ready).toBe(false);
    editor.setVisible(true);
    expect(endpoint.ready).toBe(true);
    expect(editor.panel.webview.onDidReceiveMessage).toHaveBeenCalledOnce();
  });
});

describe('SidebarProvider chat commands', () => {
  const COMMAND_CONTEXT_KEYS = [
    'opencode:canAbortSession',
    'opencode:canSwitchSessions',
    'opencode:canNavigateBack',
    'opencode:canNavigateForward',
  ];

  /** The last value the extension set for each command context key. */
  function commandContext() {
    const values: Record<string, boolean> = {};
    const calls: ReadonlyArray<readonly unknown[]> =
      getVscodeMock().commands.executeCommand.mock.calls;
    for (const [command, key, value] of calls) {
      if (
        command === 'setContext' &&
        COMMAND_CONTEXT_KEYS.includes(String(key)) &&
        (value === true || value === false)
      ) {
        values[String(key)] = value;
      }
    }
    return values;
  }

  function commandState(canAbort: boolean, canNavigateBack = false) {
    return {
      type: 'commands/state' as const,
      payload: {
        canAbort,
        canSwitchSessions: canAbort,
        canNavigateBack,
        canNavigateForward: false,
        model: null,
      },
    };
  }

  function sentTypes(editor: ReturnType<typeof createPanel>) {
    return editor.panel.webview.postMessage.mock.calls.map(
      ([message]) => (message as { type: string }).type
    );
  }

  it('mirrors the command state of the last focused editor chat into context keys', async () => {
    const { provider } = await createRepoAProvider();
    try {
      await provider.handleMessage({ type: 'ready' });
      await provider.handleMessage(commandState(false));
      expect(commandContext()).toEqual({
        'opencode:canAbortSession': false,
        'opencode:canSwitchSessions': false,
        'opencode:canNavigateBack': false,
        'opencode:canNavigateForward': false,
      });

      const editor = await focusEditorChat(provider);
      editor.receive(commandState(true, true));
      await waitFor(() =>
        expect(commandContext()).toEqual({
          'opencode:canAbortSession': true,
          'opencode:canSwitchSessions': true,
          'opencode:canNavigateBack': true,
          'opencode:canNavigateForward': false,
        })
      );

      // The session list reports its own state without taking the commands from the editor.
      getVscodeMock().commands.executeCommand.mockClear();
      await provider.handleMessage(commandState(false));
      expect(commandContext()).toEqual({});

      // Focusing the session list keeps the commands on the editor chat used last.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      expect(commandContext()).toEqual({});
      editor.receive(commandState(false));
      await waitFor(() =>
        expect(commandContext()).toEqual({
          'opencode:canAbortSession': false,
          'opencode:canSwitchSessions': false,
          'opencode:canNavigateBack': false,
        })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('clears the command context keys when the focused editor chat closes', async () => {
    const { provider } = await createRepoAProvider();
    try {
      await provider.handleMessage({ type: 'ready' });
      await provider.handleMessage(commandState(false));
      const editor = await focusEditorChat(provider);
      editor.receive(commandState(true, true));
      await waitFor(() => expect(commandContext()['opencode:canAbortSession']).toBe(true));

      editor.panel.dispose();

      expect(commandContext()).toMatchObject({
        'opencode:canAbortSession': false,
        'opencode:canSwitchSessions': false,
        'opencode:canNavigateBack': false,
      });
    } finally {
      await provider.dispose();
    }
  });

  it('sends abort, session switching, and history navigation to the last focused chat', async () => {
    const { provider, posted } = await createRepoAProvider();
    try {
      await provider.handleMessage({ type: 'ready' });
      await provider.handleMessage(commandState(false));
      const editor = await focusEditorChat(provider);
      editor.receive(commandState(true, true));

      provider.abortChat();
      provider.switchSession('next');
      provider.navigateHistory('back');

      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/navigate-history',
          payload: { direction: 'back' },
        })
      );
      expect(
        sentTypes(editor).filter((type) =>
          ['command/abort', 'command/switch-session', 'command/navigate-history'].includes(type)
        )
      ).toEqual(['command/abort', 'command/switch-session', 'command/navigate-history']);
      expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
        type: 'command/switch-session',
        payload: { direction: 'next' },
      });
      expect(posted).not.toContainEqual(expect.objectContaining({ type: 'command/abort' }));
      expect(posted).not.toContainEqual(
        expect.objectContaining({ type: 'command/switch-session' })
      );

      // The session list has no chat, so its focus keeps the commands on the editor chat.
      await provider.handleMessage({ type: 'webview/focus', payload: { focused: true } });
      provider.switchSession('previous');
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/switch-session',
          payload: { direction: 'previous' },
        })
      );
      expect(posted).not.toContainEqual(
        expect.objectContaining({ type: 'command/switch-session' })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('focuses the composer of the editor chat used last', async () => {
    const { provider, posted } = await createRepoAProvider();
    try {
      const editor = await focusEditorChat(provider);
      editor.panel.reveal.mockClear();

      await provider.focusChat();

      expect(editor.panel.reveal).toHaveBeenCalledExactlyOnceWith(editor.panel.viewColumn, false);
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/focus-input',
        })
      );
      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
      expect(posted).not.toContainEqual({ type: 'command/focus-input' });
    } finally {
      await provider.dispose();
    }
  });

  it('focuses the active editor chat before any chat had the focus', async () => {
    const { provider } = await createRepoAProvider();
    try {
      const editor = await openNewEditorPanel(provider);
      editor.ready();
      editor.setActive(true);
      editor.panel.reveal.mockClear();

      await provider.focusChat();

      expect(editor.panel.reveal).toHaveBeenCalledExactlyOnceWith(editor.panel.viewColumn, false);
      await waitFor(() =>
        expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/focus-input',
        })
      );
      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledOnce();
    } finally {
      await provider.dispose();
    }
  });

  it('opens a new editor chat to focus when no editor chat is open', async () => {
    const { provider, posted } = await createRepoAProvider();
    const editor = createPanel();
    getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      await provider.focusChat();

      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledExactlyOnceWith(
        'opencode.editor',
        expect.any(String),
        expect.objectContaining({ preserveFocus: false }),
        expect.anything()
      );
      expect(posted).not.toContainEqual({ type: 'command/focus-input' });
    } finally {
      await provider.dispose();
    }
  });

  it.each([
    [true, true],
    [false, false],
  ])(
    'prefills a new editor chat and attaches files only after delivery (delivered: %s)',
    async (delivered, attached) => {
      const { provider, posted } = await createRepoAProvider();
      const editor = createPanel();
      getVscodeMock().window.createWebviewPanel.mockReturnValue(editor.panel);
      const prefill = deferred<boolean>();
      editor.panel.webview.postMessage.mockImplementation((message) =>
        (message as { type: string }).type === 'command/new-session' ? prefill.promise : true
      );
      const file = { path: '/repo-a/a.ts', relativePath: 'a.ts', type: 'file' } as const;
      try {
        await provider.openNewChat('Explain this.', [file]);
        editor.ready();
        editor.receive(commandState(false));

        await waitFor(() =>
          expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
            type: 'command/new-session',
            payload: { prefill: 'Explain this.' },
          })
        );
        expect(sentTypes(editor)).not.toContain('files/dropped');

        prefill.resolve(delivered);
        if (attached) {
          await waitFor(() =>
            expect(editor.panel.webview.postMessage).toHaveBeenCalledWith({
              type: 'files/dropped',
              payload: [file],
            })
          );
          const types = sentTypes(editor);
          expect(types.indexOf('command/new-session')).toBeLessThan(types.indexOf('files/dropped'));
        } else {
          await prefill.promise;
          await new Promise((resolve) => setTimeout(resolve, 0));
          expect(sentTypes(editor)).not.toContain('files/dropped');
        }
        expect(posted).not.toContainEqual(expect.objectContaining({ type: 'files/dropped' }));
        expect(posted).not.toContainEqual(expect.objectContaining({ type: 'command/new-session' }));
      } finally {
        await provider.dispose();
      }
    }
  );

  it('keeps an unsent draft and opens a separate tab for a prepared prompt or installation chat', async () => {
    const { provider } = await createRepoAProvider();
    const draft = createPanel();
    const prompt = createPanel();
    const setup = createPanel();
    getVscodeMock()
      .window.createWebviewPanel.mockReturnValueOnce(draft.panel)
      .mockReturnValueOnce(prompt.panel)
      .mockReturnValueOnce(setup.panel);
    const request = {
      guide: { kind: 'mcp', scope: 'project' },
      request: 'Install docs',
      model: { providerID: 'openai', modelID: 'gpt-5' },
    } as const;
    try {
      await provider.openNewEditor();
      await provider.openNewChat('/init');
      await provider.openSetupChat(request);

      expect(getVscodeMock().window.createWebviewPanel).toHaveBeenCalledTimes(3);
      for (const editor of [prompt, setup]) {
        editor.ready();
        editor.receive(commandState(false));
      }
      await waitFor(() =>
        expect(prompt.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/new-session',
          payload: { prefill: '/init' },
        })
      );
      await waitFor(() =>
        expect(setup.panel.webview.postMessage).toHaveBeenCalledWith({
          type: 'command/start-setup',
          payload: request,
        })
      );
      expect(sentTypes(draft)).not.toContain('command/new-session');
    } finally {
      await provider.dispose();
    }
  });

  it('tells the session list about a session that an editor chat found missing', async () => {
    const { provider, posted, server } = await createRepoAProvider();
    server.request.mockImplementation(async (_method: string, path: string) => {
      if (path === '/session/session-other-folder') return { id: 'session-other-folder' };
      throw new Error('404 Session not found: session-gone');
    });
    const editor = await openNewEditorPanel(provider);
    try {
      editor.ready();
      // A folder-scoped 404 for a session that another folder still has is not forwarded.
      editor.receive({
        type: 'session/unavailable',
        payload: { sessionId: 'session-other-folder' },
      });
      editor.receive({ type: 'session/unavailable', payload: { sessionId: 'session-gone' } });

      await waitFor(() =>
        expect(posted).toContainEqual({
          type: 'session/unavailable',
          payload: { sessionId: 'session-gone' },
        })
      );
      expect(server.request).toHaveBeenCalledWith('GET', '/session/session-gone', undefined, {
        unscoped: true,
      });
      expect(posted).not.toContainEqual(
        expect.objectContaining({ payload: { sessionId: 'session-other-folder' } })
      );
      expect(editor.panel.webview.postMessage).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'session/unavailable' })
      );
    } finally {
      await provider.dispose();
    }
  });

  it('opens a notification chat in a new editor tab when none is open', async () => {
    const { provider } = await createSidebarProviderInstance();
    const editor = createPanel();
    const vscode = getVscodeMock();
    vscode.window.createWebviewPanel.mockReturnValue(editor.panel);
    try {
      const handler = vscode.window.registerUriHandler.mock.calls.at(-1)?.[0];
      if (!handler) throw new Error('Missing notification URI handler');
      await handler.handleUri({
        authority: 'kiakimov.opencode',
        path: '/notification',
        query: 'session=child&root=root&directory=%2Frepo',
      } as never);

      expect(vscode.window.createWebviewPanel).toHaveBeenCalledOnce();
      await waitFor(() => expect(editor.panel.webview.html).toContain('"sessionId":"child"'));
      expect(vscode.commands.executeCommand).not.toHaveBeenCalledWith('opencode.chat.focusInput');
      expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
    } finally {
      await provider.dispose();
    }
  });
});
