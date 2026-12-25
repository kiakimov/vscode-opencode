/* oxlint-disable anti-slop/no-module-mocking, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion -- These activation tests intentionally verify module wiring with minimal extension-host fixtures. */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import packageJson from '../../package.json';

const scratchMock = vi.hoisted(() => ({
  prepare: vi.fn(() => Promise.resolve()),
  folders: undefined as { uri: { fsPath: string } }[] | undefined,
}));
const promptTracePreference = vi.hoisted(() => ({ enabled: false }));
type ServerCommandSetting = { globalValue?: string; workspaceValue?: string };
/** The part of `vscode.env` activation reads; `remoteName` is set only for remote windows. */
type ExtensionHostEnv = { appName: string; uriScheme: string; remoteName?: string };
const serverCommandSetting = vi.hoisted<ServerCommandSetting>(() => ({}));
/** User-level values of other settings, such as released keys the startup migration moves. */
const otherSettings = vi.hoisted(() => new Map<string, unknown>());
/** Records user-settings writes and applies them to the fixtures. */
const configUpdateMock = vi.hoisted(() =>
  vi.fn(async (key: string, value: string | undefined, _target: number) => {
    if (key === 'server.command') {
      if (value === undefined) delete serverCommandSetting.globalValue;
      else serverCommandSetting.globalValue = value;
    } else if (value === undefined) otherSettings.delete(key);
    else otherSettings.set(key, value);
  })
);
vi.mock('./opencode-state-paths', async (importOriginal) => ({
  ...(await importOriginal()),
  prepareOpenCodeScratchDirectory: scratchMock.prepare,
}));

const { disposeProcessInspectionMock, prepareProcessInspectionMock } = vi.hoisted(() => ({
  disposeProcessInspectionMock: vi.fn(),
  prepareProcessInspectionMock: vi.fn(),
}));
vi.mock('./process-inspection', () => ({
  disposeProcessInspection: disposeProcessInspectionMock,
  prepareProcessInspection: prepareProcessInspectionMock,
}));

type ConfigChangeEvent = { affectsConfiguration: (key: string) => boolean };
type ConfigChangeListener = (event: ConfigChangeEvent) => void;

const {
  envMock,
  executeCommandMock,
  getCommandsMock,
  getMock,
  onDidChangeConfigurationMock,
  registerWebviewPanelSerializerMock,
  registerWebviewViewProviderMock,
  showInformationMessageMock,
} = vi.hoisted(() => ({
  envMock: { appName: 'Visual Studio Code', uriScheme: 'vscode' } as ExtensionHostEnv,
  executeCommandMock: vi.fn((_command: string, ..._args: unknown[]) => Promise.resolve()),
  getCommandsMock: vi.fn(() => Promise.resolve([] as string[])),
  // Activation tests install `readDefaultConfig` before each case.
  getMock: vi.fn((_key: string, fallback?: unknown) => fallback),
  onDidChangeConfigurationMock: vi.fn((_listener: ConfigChangeListener) => ({ dispose: vi.fn() })),
  registerWebviewPanelSerializerMock: vi.fn(() => ({ dispose: vi.fn() })),
  registerWebviewViewProviderMock: vi.fn(() => ({ dispose: vi.fn() })),
  showInformationMessageMock: vi.fn(() => Promise.resolve('Reload Window')),
}));

const {
  contextProviderMock,
  contextChangeCallback,
  latestContextProviderInstance,
  latestServerInstance,
  latestSidebarProviderInstance,
  loggerMock,
  openCodeServerMock,
  registerCommandsMock,
  sidebarProviderMock,
} = vi.hoisted(() => ({
  contextProviderMock: vi.fn(),
  contextChangeCallback: {
    current: null as
      | null
      | ((context: {
          workspacePath: string | null;
          workspaceFolders?: { name: string; path: string }[];
          activeFile: null;
          selection: null;
          diagnostics: never[];
        }) => void),
  },
  latestContextProviderInstance: { current: null as null | { dispose: ReturnType<typeof vi.fn> } },
  latestServerInstance: {
    current: null as null | {
      dispose: ReturnType<typeof vi.fn>;
      rescopeEventStream: ReturnType<typeof vi.fn>;
      updateCommand: ReturnType<typeof vi.fn>;
    },
  },
  latestSidebarProviderInstance: {
    current: null as null | {
      dispose: ReturnType<typeof vi.fn>;
      post: ReturnType<typeof vi.fn>;
      startProviderFileObservation: ReturnType<typeof vi.fn>;
      view: { visible: boolean };
      reviewComments?: { onDidChange: ReturnType<typeof vi.fn> };
    },
  },
  loggerMock: {
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
    dispose: vi.fn(),
  },
  openCodeServerMock: vi.fn(),
  registerCommandsMock: vi.fn(),
  sidebarProviderMock: vi.fn(),
}));

vi.mock('vscode', () => ({
  version: '1.110.0',
  env: envMock,
  ConfigurationTarget: { Global: 1 },
  workspace: {
    get workspaceFolders() {
      return scratchMock.folders;
    },
    getConfiguration: vi.fn(() => ({
      get: getMock,
      update: configUpdateMock,
      inspect: (key: string) =>
        key === 'server.command'
          ? { ...serverCommandSetting }
          : {
              globalValue:
                key === 'promptTracing.enabled'
                  ? promptTracePreference.enabled
                  : otherSettings.get(key),
            },
    })),
    onDidChangeConfiguration: onDidChangeConfigurationMock,
  },
  window: {
    registerWebviewPanelSerializer: registerWebviewPanelSerializerMock,
    registerWebviewViewProvider: registerWebviewViewProviderMock,
    showInformationMessage: showInformationMessageMock,
  },
  commands: {
    executeCommand: executeCommandMock,
    getCommands: getCommandsMock,
  },
}));

vi.mock('./server', () => ({
  OpenCodeServer: class {
    updateCommand = vi.fn();
    dispose = vi.fn(() => Promise.resolve());
    rescopeEventStream = vi.fn(() => Promise.resolve({ state: 'inactive', directory: undefined }));
    setBackgroundJudgeModelResolver = vi.fn();
    readInstalledCliVersion = vi.fn(() => Promise.resolve(null));
    on = vi.fn();
    off = vi.fn();
    status = { state: 'stopped' };
    url = 'http://127.0.0.1:4096';
    connectedProcessId = null;
    isAttachOnly = false;

    constructor(...args: unknown[]) {
      latestServerInstance.current = {
        updateCommand: this.updateCommand,
        dispose: this.dispose,
        rescopeEventStream: this.rescopeEventStream,
      };
      openCodeServerMock(...args);
    }
  },
}));
vi.mock('./sidebar-provider', () => ({
  SidebarProvider: class {
    static viewType = 'opencode.chat';
    static editorViewType = 'opencode.editor';
    dispose = vi.fn(() => Promise.resolve());
    post = vi.fn();
    startProviderFileObservation = vi.fn();
    syncSingleChatTabContext = vi.fn();
    view = { visible: true };
    reviewComments = { onDidChange: vi.fn(() => ({ dispose: vi.fn() })) };

    constructor(...args: unknown[]) {
      latestSidebarProviderInstance.current = {
        dispose: this.dispose,
        post: this.post,
        startProviderFileObservation: this.startProviderFileObservation,
        view: this.view,
        reviewComments: this.reviewComments,
      };
      sidebarProviderMock(...args);
    }
  },
}));
vi.mock('./context-provider', () => ({
  ContextProvider: class {
    dispose = vi.fn(() => Promise.resolve());

    constructor(...args: unknown[]) {
      latestContextProviderInstance.current = {
        dispose: this.dispose,
      };
      contextChangeCallback.current = args[0] as typeof contextChangeCallback.current;
      contextProviderMock(...args);
    }
  },
}));
vi.mock('./commands', () => ({ registerCommands: registerCommandsMock }));
vi.mock('./logger', () => ({ logger: loggerMock }));

/** Every contributed setting by full key, across the grouped configuration categories. */
function configurationProperties(): Record<string, Record<string, unknown>> {
  return Object.assign(
    {},
    ...packageJson.contributes.configuration.map((group) => group.properties)
  );
}

function readDefaultConfig(key: string, fallback?: unknown) {
  switch (key) {
    case 'server.port':
      return null;
    case 'server.autoStart':
      return true;
    case 'server.command':
      return '';
    case 'debug.simulateNoProviders':
      return false;
    default:
      return fallback;
  }
}

const primarySidebarHosts: [string, string][] = [
  ['Cursor', 'cursor'],
  ['Windsurf', 'windsurf'],
  ['Devin', 'devin'],
  ['Trae', 'trae'],
  ['Trae CN', 'trae-cn'],
  ['TraeCN', 'traecn'],
  ['Cursor Insiders', 'cursor-insiders'],
  ['Unbranded Editor', 'windsurf-next'],
];

type ViewContributions = {
  viewsContainers: Record<string, { id: string }[]>;
  views: Record<string, { id: string }[]>;
};

// Model the editor registration contract, not a successful move command: Cursor rejects
// Secondary, container registration is first-wins, and saved view moves override defaults.
// See ViewsExtensionHandler.addCustomViewContainers/addViews and
// ViewDescriptorService.regroupViews in the editor's workbench sources.
function registerChatContribution(
  contributions: ViewContributions,
  acceptsSecondary: boolean,
  savedViewContainer?: string,
  savedContainerLocations: Record<string, string> = {}
) {
  const containerLocations = new Map<string, string>([['workbench.view.explorer', 'activitybar']]);
  for (const [location, containers] of Object.entries(contributions.viewsContainers)) {
    if (location === 'secondarySidebar' && !acceptsSecondary) continue;
    for (const { id } of containers) {
      const containerId = `workbench.view.extension.${id}`;
      if (!containerLocations.has(containerId)) containerLocations.set(containerId, location);
    }
  }
  for (const [container, location] of Object.entries(savedContainerLocations)) {
    containerLocations.set(container, location);
  }
  for (const [container, views] of Object.entries(contributions.views)) {
    if (!views.some(({ id }) => id === 'opencode.chat')) continue;
    const declaredContainer = `workbench.view.extension.${container}`;
    const defaultContainer = containerLocations.has(declaredContainer)
      ? declaredContainer
      : 'workbench.view.explorer';
    const currentContainer = savedViewContainer ?? defaultContainer;
    return {
      defaultContainer,
      currentContainer,
      location: containerLocations.get(currentContainer),
    };
  }
  throw new Error('The manifest does not declare opencode.chat');
}

/** The awaited step settles within a few ticks, so poll tightly instead of idling for 50 ms. */
function waitFor(check: () => void | Promise<void>) {
  return vi.waitFor(check, { interval: 1 });
}

describe('view registration in restricted forks', () => {
  it('repairs a rejected-container Explorer default before activation, without migration markers', () => {
    const rejectedContributions = {
      ...packageJson.contributes,
      viewsContainers: {
        ...packageJson.contributes.viewsContainers,
        activitybar: packageJson.contributes.viewsContainers.activitybar.filter(
          ({ id }) => id !== 'opencode'
        ),
      },
    };
    expect(registerChatContribution(rejectedContributions, false)).toEqual({
      defaultContainer: 'workbench.view.explorer',
      currentContainer: 'workbench.view.explorer',
      location: 'activitybar',
    });
    expect(registerChatContribution(packageJson.contributes, false)).toEqual({
      defaultContainer: 'workbench.view.extension.opencode',
      currentContainer: 'workbench.view.extension.opencode',
      location: 'activitybar',
    });
  });

  it('keeps native Secondary registration when the host accepts it', () => {
    expect(registerChatContribution(packageJson.contributes, true)).toEqual({
      defaultContainer: 'workbench.view.extension.opencode',
      currentContainer: 'workbench.view.extension.opencode',
      location: 'secondarySidebar',
    });
  });

  it.each([
    ['workbench.view.explorer', 'activitybar'],
    ['workbench.view.extension.opencode-primary', 'activitybar'],
    ['workbench.views.service.panel.saved-opencode', 'panel'],
    ['workbench.views.service.sidebar.saved-opencode', 'activitybar'],
    ['workbench.view.extension.other-extension', 'activitybar'],
  ])('preserves an intentional saved placement in %s', (container, location) => {
    expect(
      registerChatContribution(packageJson.contributes, false, container, { [container]: location })
    ).toEqual({
      defaultContainer: 'workbench.view.extension.opencode',
      currentContainer: container,
      location,
    });
  });

  it('preserves a user-relocated OpenCode container instead of resetting it to Primary', () => {
    expect(
      registerChatContribution(packageJson.contributes, false, undefined, {
        'workbench.view.extension.opencode': 'panel',
      })
    ).toEqual({
      defaultContainer: 'workbench.view.extension.opencode',
      currentContainer: 'workbench.view.extension.opencode',
      location: 'panel',
    });
  });
});

/** A context update that moves the window to `workspacePath` with no editor state. */
function workspaceChange(workspacePath: string) {
  return { workspacePath, activeFile: null, selection: null, diagnostics: [] as never[] };
}

/** The view revealer activation hands to command registration. */
function registeredRevealer() {
  return registerCommandsMock.mock.calls[0]?.[4] as () => Promise<void>;
}

/** Commands executed for view placement, without context-key updates. */
function layoutCommands() {
  return executeCommandMock.mock.calls.filter(([command]) => command !== 'setContext');
}

function createGlobalState(read: (key: string) => boolean) {
  return { get: vi.fn(read), update: vi.fn(() => Promise.resolve()) };
}

function extensionContext(overrides: Record<string, unknown> = {}) {
  return {
    extensionUri: {},
    extension: { id: 'kiakimov.opencode' },
    workspaceState: {},
    subscriptions: [],
    ...overrides,
  } as never;
}

describe('extension activation', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    prepareProcessInspectionMock.mockReset().mockResolvedValue(undefined);
    executeCommandMock.mockImplementation(() => Promise.resolve());
    getCommandsMock.mockReset().mockResolvedValue([]);
    latestContextProviderInstance.current = null;
    contextChangeCallback.current = null;
    latestServerInstance.current = null;
    latestSidebarProviderInstance.current = null;
    envMock.appName = 'Visual Studio Code';
    envMock.uriScheme = 'vscode';
    getMock.mockImplementation(readDefaultConfig);
    scratchMock.folders = undefined;
    scratchMock.prepare.mockResolvedValue(undefined);
    promptTracePreference.enabled = false;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('binds live prompt-tracing preferences only for the active editor host', async () => {
    const { activate, deactivate } = await import('./extension');
    const { tracePrompt } = await import('./prompt-trace');
    const server = { request: vi.fn() };
    const input = {
      purpose: 'commit-message' as const,
      directory: '/repo',
      prompt: 'Write a commit',
    };
    promptTracePreference.enabled = true;
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    await activate(extensionContext());
    expect(await tracePrompt(server, input)).toMatch(/^OC_VSCODE_TRACE_V1 /);
    promptTracePreference.enabled = false;
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    promptTracePreference.enabled = true;
    await deactivate();
    expect(await tracePrompt(server, input)).toBe(input.prompt);
    expect(server.request).not.toHaveBeenCalled();
  });

  it('returns the review comment API to other extensions', async () => {
    const { activate, deactivate } = await import('./extension');
    const api = await activate(extensionContext());
    try {
      expect(api.apiVersion).toBe(1);
      const listener = vi.fn();
      const disposables: Array<{ dispose(): void }> = [];
      api.onDidChangeReviewComments(listener, undefined, disposables);
      // The tracker's own vscode.Event receives thisArgs and disposables too.
      expect(
        latestSidebarProviderInstance.current?.reviewComments?.onDidChange
      ).toHaveBeenCalledWith(listener, undefined, disposables);
    } finally {
      await deactivate();
    }
  });

  it('does not wait for native helper preparation before registering the server and views', async () => {
    prepareProcessInspectionMock.mockReturnValue(new Promise<void>(() => {}));
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(prepareProcessInspectionMock).toHaveBeenCalledOnce();
    expect(openCodeServerMock).toHaveBeenCalledOnce();
    expect(registerWebviewViewProviderMock).toHaveBeenCalledOnce();
    expect(prepareProcessInspectionMock.mock.invocationCallOrder[0]).toBeLessThan(
      openCodeServerMock.mock.invocationCallOrder[0]!
    );
  });

  it('logs failed helper preparation while continuing activation', async () => {
    prepareProcessInspectionMock.mockRejectedValue(new Error('Preparation timed out'));
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Could not prepare Windows process inspection: Preparation timed out'
    );
    expect(openCodeServerMock).toHaveBeenCalledOnce();
    expect(registerWebviewViewProviderMock).toHaveBeenCalledOnce();
  });

  it('passes secret storage into OpenCodeServer without reading compaction settings', async () => {
    const { activate } = await import('./extension');
    const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };

    await activate(extensionContext({ secrets }));

    expect(openCodeServerMock).toHaveBeenCalledExactlyOnceWith('auto', 'local', '', secrets);
    expect(scratchMock.prepare).toHaveBeenCalledOnce();
    expect(getMock).not.toHaveBeenCalledWith('chat.autoCompact', expect.anything());
    expect(getMock).not.toHaveBeenCalledWith(
      'chat.autoCompactionReservedTokens',
      expect.anything()
    );
    expect(scratchMock.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      openCodeServerMock.mock.invocationCallOrder[0]!
    );
  });

  it('passes global state and notification storage to the sidebar provider', async () => {
    const { activate } = await import('./extension');
    const workspaceState = {};
    const globalState = { get: vi.fn(), update: vi.fn(() => Promise.resolve()) };
    const globalStorageUri = { fsPath: '/extension-storage' };
    const secrets = { get: vi.fn(), store: vi.fn(), delete: vi.fn() };

    await activate(extensionContext({ workspaceState, globalState, globalStorageUri, secrets }));

    expect(sidebarProviderMock).toHaveBeenCalledWith(
      {},
      workspaceState,
      globalState,
      expect.anything(),
      expect.anything(),
      'kiakimov.opencode',
      false,
      undefined,
      secrets,
      globalStorageUri
    );
  });

  it('does not prepare scratch when a project is open', async () => {
    scratchMock.folders = [{ uri: { fsPath: '/repo' } }];
    const { activate } = await import('./extension');
    await activate(extensionContext());
    expect(scratchMock.prepare).not.toHaveBeenCalled();
  });

  it('prepares scratch before rescoping after the last folder closes', async () => {
    scratchMock.folders = [{ uri: { fsPath: '/repo' } }];
    const { activate } = await import('./extension');
    await activate(extensionContext());
    // A fake clock lets the test pass the 50 ms rescope retry interval without waiting.
    vi.useFakeTimers();
    const scratchContext = {
      workspacePath: '/opencode/scratch',
      workspaceFolders: [],
      activeFile: null,
      selection: null,
      diagnostics: [],
    };
    contextChangeCallback.current?.(scratchContext);
    await waitFor(() =>
      expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledWith(
        '/opencode/scratch'
      )
    );
    await vi.advanceTimersByTimeAsync(51);
    expect(scratchMock.prepare).toHaveBeenCalledOnce();
    expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledOnce();
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledExactlyOnceWith({
      type: 'context/update',
      payload: scratchContext,
    });
    expect(scratchMock.prepare.mock.invocationCallOrder[0]).toBeLessThan(
      latestServerInstance.current!.rescopeEventStream.mock.invocationCallOrder[0]!
    );
  });

  it('fails activation rather than inheriting a cwd if scratch cannot be created', async () => {
    scratchMock.prepare.mockRejectedValueOnce(new Error('Scratch is not writable'));
    const { activate } = await import('./extension');
    await expect(activate(extensionContext())).rejects.toThrow('Scratch is not writable');
    expect(openCodeServerMock).not.toHaveBeenCalled();
  });

  it.each([null, undefined, 'auto'])(
    'attaches a removed managed mode to the local service for the unset or legacy port %s',
    async (configuredPort) => {
      otherSettings.set('server.mode', 'managed');
      getMock.mockImplementation((key: string, fallback?: unknown) =>
        key === 'server.port' ? configuredPort : readDefaultConfig(key, fallback)
      );
      try {
        const { activate } = await import('./extension');

        await activate(extensionContext());

        expect(openCodeServerMock.mock.lastCall?.[0]).toBe('auto');
        expect(openCodeServerMock.mock.lastCall?.[1]).toBe('local');
      } finally {
        otherSettings.clear();
      }
    }
  );

  it('initializes and refreshes the inline file changes toolbar context', async () => {
    let fileDiffs = true;
    getMock.mockImplementation((key: string, fallback?: unknown) =>
      key === 'chat.showFileDiffs' ? fileDiffs : fallback
    );
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:showFileDiffs', true);

    fileDiffs = false;
    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'opencode.chat.showFileDiffs',
    });

    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:showFileDiffs', false);
  });

  it('does not expose removed settings or react to their changes', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    expect(listener).toBeTypeOf('function');
    getMock.mockClear();

    for (const setting of [
      'opencode.chat.autoCompact',
      'opencode.chat.autoCompactionReservedTokens',
      'opencode.chat.showEmptyStateHistogram',
      'opencode.decisions.jev.autoApprove',
      'opencode.autoApprove.useJev',
      'opencode.autoApprove.jev.enabled',
      'opencode.chat.promptCacheWarming',
      'opencode.chat.promptCacheWarmingMinutes',
      'opencode.chat.defaultPermissionMode',
      'opencode.chat.autoApproveDecisionModel',
      'opencode.chat.followupsEnabled',
      'opencode.chat.followupModel',
      'opencode.chat.groupComposerBlocks',
      'opencode.debug.showNativeDecisionModels',
      'opencode.chat.desktopSessionPaneSide',
      'opencode.chat.sessionsPaneSide',
      'opencode.chat.autoRenameUntitledSessions',
      'opencode.chat.promptCacheWarningTokens',
      'opencode.chat.permissionGuidance',
      'opencode.chat.permissionGuidanceText',
      'opencode.chat.promptCompletionModel',
      'opencode.chat.promptTrace',
      'opencode.providerLimits.statusBarDisplay',
      'opencode.review.model',
      // Removed with the managed server mode.
      'opencode.server.autoUpdate',
      'opencode.server.autoRestart',
      'opencode.server.warnAboutOutdatedServices',
      'opencode.debug.simulateMissingCli',
      'opencode.debug.simulateUpgradeFailure',
      // Names used only during development, never released.
      'opencode.chat.autoExpandThinking',
      'opencode.cli.path',
      'opencode.cli.autoUpdate',
      'opencode.promptCache.expiryWarningTokens',
      'opencode.promptCache.warningTokens',
      'opencode.promptCache.keepWarm',
      'opencode.promptCache.keepWarmMinutes',
      'opencode.autoApprove.model',
      'opencode.autoApprove.decisionModel',
      'opencode.permissions.rejectionGuidance',
      'opencode.permissions.rejectionGuidanceText',
    ]) {
      expect(Object.keys(configurationProperties())).not.toContain(setting);
      listener?.({ affectsConfiguration: (key: string) => key === setting });
    }

    expect(getMock).not.toHaveBeenCalled();
    expect(latestServerInstance.current?.updateCommand).not.toHaveBeenCalled();
    expect(showInformationMessageMock).not.toHaveBeenCalled();
  });

  it('reapplies the CLI command when configuration changes', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'opencode.server.command',
    });

    expect(latestServerInstance.current?.updateCommand).toHaveBeenCalledExactlyOnceWith('');
  });

  it('moves released user settings to their new keys before creating the server', async () => {
    otherSettings.set('chat.autoApproveModel', 'openai/judge');
    try {
      const { activate } = await import('./extension');
      openCodeServerMock.mockImplementationOnce(() => {
        // The server is constructed only after the move has finished.
        expect(configUpdateMock.mock.calls).toEqual([
          ['permissions.approveModel', 'openai/judge', 1],
          ['chat.autoApproveModel', undefined, 1],
        ]);
      });

      await activate(extensionContext());

      expect(openCodeServerMock).toHaveBeenCalledTimes(1);
      expect(otherSettings.get('permissions.approveModel')).toBe('openai/judge');
      expect(otherSettings.has('chat.autoApproveModel')).toBe(false);
    } finally {
      otherSettings.clear();
    }
  });

  it('writes no settings on startup when no released user value is set', async () => {
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(openCodeServerMock).toHaveBeenCalledTimes(1);
    expect(configUpdateMock).not.toHaveBeenCalled();
  });

  it('does not move released user settings in a remote window', async () => {
    otherSettings.set('chat.autoApproveModel', 'openai/judge');
    envMock.remoteName = 'ssh-remote';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(configUpdateMock).not.toHaveBeenCalled();
      expect(openCodeServerMock).toHaveBeenCalledTimes(1);
    } finally {
      otherSettings.clear();
      delete envMock.remoteName;
    }
  });

  it('launches the OpenCode executable configured in user settings', async () => {
    serverCommandSetting.globalValue = '/opt/opencode/bin/opencode';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(openCodeServerMock.mock.lastCall?.[2]).toBe('/opt/opencode/bin/opencode');
      expect(loggerMock.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Ignoring opencode.')
      );
    } finally {
      delete serverCommandSetting.globalValue;
    }
  });

  it('ignores an executable path from workspace settings and says so in the log', async () => {
    serverCommandSetting.workspaceValue = './tools/opencode';
    try {
      const { activate } = await import('./extension');

      await activate(extensionContext());

      expect(openCodeServerMock.mock.lastCall?.[2]).toBe('');
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Ignoring opencode.server.command from workspace settings. Set the OpenCode executable path in user or remote settings.'
      );

      const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
      listener?.({
        affectsConfiguration: (key: string) => key === 'opencode.server.command',
      });
      expect(latestServerInstance.current?.updateCommand).toHaveBeenCalledExactlyOnceWith('');
    } finally {
      delete serverCommandSetting.workspaceValue;
    }
  });

  it('offers to reload the window when the remote server port changes', async () => {
    otherSettings.set('server.mode', 'remote');
    onTestFinished(() => otherSettings.clear());
    const { activate } = await import('./extension');

    await activate(extensionContext());

    const listener = onDidChangeConfigurationMock.mock.lastCall?.[0];
    listener?.({
      affectsConfiguration: (key: string) => key === 'opencode.server.port',
    });
    await Promise.resolve();

    expect(showInformationMessageMock).toHaveBeenCalledWith(
      'Reload VS Code to apply the new OpenCode server connection settings.',
      'Reload Window'
    );
    expect(executeCommandMock).toHaveBeenCalledWith('workbench.action.reloadWindow');
  });

  it('registers the sidebar view provider, commands, and activation context', async () => {
    const { activate } = await import('./extension');
    const context = {
      extensionUri: { path: '/extension' },
      extension: { id: 'kiakimov.opencode' },
      workspaceState: { get: vi.fn(), update: vi.fn() },
      subscriptions: [] as Array<{ dispose: () => void }>,
    };

    await activate(context as never);

    expect(registerWebviewViewProviderMock).toHaveBeenCalledWith(
      'opencode.chat',
      expect.anything(),
      {
        webviewOptions: { retainContextWhenHidden: true },
      }
    );
    expect(registerWebviewPanelSerializerMock).toHaveBeenCalledWith(
      'opencode.editor',
      expect.anything()
    );
    expect(registerCommandsMock).toHaveBeenCalledWith(
      context as never,
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.any(Function)
    );
    expect(registerCommandsMock.mock.calls[0]?.[1]).toMatchObject(
      latestSidebarProviderInstance.current!
    );
    expect(registerCommandsMock.mock.calls[0]?.[2]).toMatchObject(
      latestContextProviderInstance.current!
    );
    expect(registerCommandsMock.mock.calls[0]?.[3]).toMatchObject(latestServerInstance.current!);
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:activated', true);
    expect(
      latestSidebarProviderInstance.current?.startProviderFileObservation
    ).toHaveBeenCalledOnce();
    expect(context.subscriptions).toHaveLength(3);
  });

  it.each(primarySidebarHosts)(
    'moves a new installation to the primary sidebar in %s',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      getCommandsMock.mockResolvedValueOnce(['vscode.moveViews']);
      const globalState = createGlobalState(() => false);
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      expect(executeCommandMock).toHaveBeenCalledWith('vscode.moveViews', {
        viewIds: ['opencode.chat'],
        destinationId: 'workbench.view.extension.opencode-primary',
      });
      expect(globalState.update).toHaveBeenCalledWith('layout.cursorPrimarySidebar.v1', true);
      expect(registerCommandsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
    }
  );

  it('skips startup migration after the marker but registers a repairing revealer', async () => {
    envMock.appName = 'Devin';
    envMock.uriScheme = 'devin';
    const globalState = createGlobalState(() => true);
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    expect(getCommandsMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('vscode.moveViews', expect.anything());
    expect(globalState.update).not.toHaveBeenCalled();
    expect(registerCommandsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.any(Function)
    );
  });

  it('shows the sidebar chat without taking the focus when asked to', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    const reveal = registerCommandsMock.mock.calls[0]?.[4] as (options?: {
      preserveFocus?: boolean;
    }) => Promise<void>;
    const sidebar = latestSidebarProviderInstance.current!;
    const show = vi.fn();
    executeCommandMock.mockClear();

    // Without a resolved view the host's focus command shows the chat and keeps the focus.
    await reveal({ preserveFocus: true });
    expect(executeCommandMock.mock.calls).toEqual([
      ['opencode.chat.focus', { preserveFocus: true }],
    ]);

    executeCommandMock.mockClear();
    // The test provider's view stands for a resolved WebviewView once it can show itself.
    Object.assign(sidebar.view, { show });
    await reveal({ preserveFocus: true });
    expect(show).toHaveBeenCalledExactlyOnceWith(true);
    expect(executeCommandMock).not.toHaveBeenCalled();

    // Other commands still move the focus into the chat.
    await reveal();
    expect(executeCommandMock.mock.calls).toEqual([['opencode.chat.focus']]);
  });

  it('preserves a working fork placement when revealing after a persisted migration', async () => {
    envMock.appName = 'Cursor';
    envMock.uriScheme = 'cursor';
    const globalState = createGlobalState(() => true);
    const { activate } = await import('./extension');
    await activate(extensionContext({ globalState }));
    const reveal = registerCommandsMock.mock.calls[0]?.[4];

    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    await (reveal as () => Promise<void>)();

    expect(executeCommandMock.mock.calls).toEqual([['opencode.chat.focus']]);
  });

  it.each(primarySidebarHosts)(
    'preserves an existing user placement in %s without requiring an old migration marker',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const globalState = createGlobalState(
        (key: string) => key === 'layout.initialSidebarReveal.v1'
      );
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState }));
      const reveal = registeredRevealer();

      expect(layoutCommands()).toEqual([]);
      await reveal();

      expect(layoutCommands()).toEqual([['opencode.chat.focus']]);
      expect(globalState.update).not.toHaveBeenCalled();
    }
  );

  it.each([undefined, 'workbench.view.explorer', 'workbench.views.service.panel.saved-opencode'])(
    'does not force an upgrade move after rejected Secondary registration with saved location %s',
    async (savedContainer) => {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      const registration = registerChatContribution(
        packageJson.contributes,
        false,
        savedContainer,
        {
          'workbench.views.service.panel.saved-opencode': 'panel',
        }
      );
      const globalState = createGlobalState(
        (key: string) =>
          key === 'layout.initialSidebarReveal.v1' || key === 'layout.cursorPrimarySidebar.v1'
      );
      sidebarProviderMock.mockImplementationOnce(() => {
        latestSidebarProviderInstance.current!.view.visible = false;
      });
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'opencode.chat.focus') {
          latestSidebarProviderInstance.current!.view.visible = registration.location !== undefined;
        }
        return Promise.resolve();
      });
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState }));

      expect(layoutCommands()).toEqual([]);
      const reveal = registeredRevealer();
      await reveal();
      await reveal();

      expect(registration.currentContainer).toBe(
        savedContainer ?? 'workbench.view.extension.opencode'
      );
      expect(layoutCommands()).toEqual([['opencode.chat.focus'], ['opencode.chat.focus']]);
      expect(getCommandsMock).not.toHaveBeenCalled();
      expect(globalState.update).not.toHaveBeenCalled();
    }
  );

  it.each(primarySidebarHosts)(
    'recovers a hidden secondary view in %s after a persisted migration',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState: { get: () => true } }));
      const reveal = registeredRevealer();
      const view = latestSidebarProviderInstance.current!.view;
      view.visible = false;
      executeCommandMock.mockClear();
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'vscode.moveViews') view.visible = true;
        return Promise.resolve();
      });

      await reveal();

      expect(executeCommandMock.mock.calls).toEqual([
        ['opencode.chat.focus'],
        [
          'vscode.moveViews',
          {
            viewIds: ['opencode.chat'],
            destinationId: 'workbench.view.extension.opencode-primary',
          },
        ],
        ['opencode.chat.focus'],
      ]);
      executeCommandMock.mockClear();
      await reveal();
      expect(executeCommandMock.mock.calls).toEqual([['opencode.chat.focus']]);
    }
  );

  it('gives the focus back after recovering a hidden view for a review comment', async () => {
    envMock.appName = 'Cursor';
    envMock.uriScheme = 'cursor';
    const { activate } = await import('./extension');
    await activate(extensionContext({ globalState: { get: () => true } }));
    const reveal = registerCommandsMock.mock.calls[0]?.[4] as (options?: {
      preserveFocus?: boolean;
    }) => Promise<void>;
    const view = latestSidebarProviderInstance.current!.view;
    view.visible = false;
    executeCommandMock.mockClear();
    executeCommandMock.mockImplementation((command: string) => {
      if (command === 'vscode.moveViews') view.visible = true;
      return Promise.resolve();
    });

    await reveal({ preserveFocus: true });

    expect(executeCommandMock.mock.calls).toEqual([
      ['opencode.chat.focus', { preserveFocus: true }],
      [
        'vscode.moveViews',
        { viewIds: ['opencode.chat'], destinationId: 'workbench.view.extension.opencode-primary' },
      ],
      ['opencode.chat.focus', { preserveFocus: true }],
      ['workbench.action.focusActiveEditorGroup'],
    ]);
  });

  it.each(['focus rejects', 'move rejects', 'move silently does nothing'])(
    'handles fork recovery when %s without resetting to the unsupported secondary location',
    async (failure) => {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      const { activate } = await import('./extension');
      await activate(extensionContext({ globalState: { get: () => true } }));
      const reveal = registeredRevealer();
      const view = latestSidebarProviderInstance.current!.view;
      view.visible = false;
      executeCommandMock.mockClear();
      executeCommandMock.mockImplementation((command: string) => {
        if (command === 'opencode.chat.focus' && failure === 'focus rejects' && !view.visible) {
          return Promise.reject(new Error('secondary view unavailable'));
        }
        if (command === 'vscode.moveViews') {
          if (failure === 'move rejects') return Promise.reject(new Error('move unavailable'));
          if (failure !== 'move silently does nothing') view.visible = true;
        }
        return Promise.resolve();
      });

      if (failure === 'focus rejects') {
        await expect(reveal()).resolves.toBeUndefined();
      } else {
        await expect(reveal()).rejects.toThrow(
          failure === 'move rejects'
            ? 'move unavailable'
            : 'The host did not reveal the extension in the Primary Sidebar'
        );
      }
      expect(executeCommandMock).toHaveBeenCalledWith('vscode.moveViews', {
        viewIds: ['opencode.chat'],
        destinationId: 'workbench.view.extension.opencode-primary',
      });
      expect(executeCommandMock).not.toHaveBeenCalledWith('opencode.chat.resetViewLocation');
    }
  );

  it('does not remember a failed first-run fork migration or reveal', async () => {
    // A fake clock lets the test outlast a late marker write after the failure is logged.
    vi.useFakeTimers();
    envMock.appName = 'Cursor';
    envMock.uriScheme = 'cursor';
    getCommandsMock.mockResolvedValue(['vscode.moveViews']);
    const globalState = createGlobalState(() => false);
    executeCommandMock.mockImplementation((command: string) => {
      if (command === 'vscode.moveViews') return Promise.reject(new Error('move unavailable'));
      if (command === 'opencode.chat.focus') return Promise.reject(new Error('view unavailable'));
      return Promise.resolve();
    });
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        'Failed to reveal the extension after installation: move unavailable'
      );
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(globalState.update).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('opencode.chat.resetViewLocation');
  });

  it.each([
    ['Visual Studio Code', 'vscode'],
    ['VSCodium', 'vscodium'],
    ['Cursorish Editor', 'vscode'],
  ])(
    'corrects legacy placement once in %s even when the old migration marker is set',
    async (appName, uriScheme) => {
      envMock.appName = appName;
      envMock.uriScheme = uriScheme;
      const globalState = createGlobalState(
        (key: string) =>
          key === 'layout.initialSidebarReveal.v1' || key === 'layout.standardSecondarySidebar.v1'
      );
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      await waitFor(() => {
        expect(globalState.update).toHaveBeenCalledWith(
          'layout.secondarySidebarRegistration.v2',
          true
        );
      });
      expect(layoutCommands()).toEqual([
        ['workbench.view.extension.opencode.resetViewContainerLocation'],
        [
          'vscode.moveViews',
          { viewIds: ['opencode.chat'], destinationId: 'workbench.view.extension.opencode' },
        ],
        ['opencode.chat.focus'],
      ]);
      expect(executeCommandMock).not.toHaveBeenCalledWith('workbench.action.resetViewLocations');
      expect(registerCommandsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.any(Function)
      );
    }
  );

  it.each([
    'opencode.chat.focus',
    'vscode.moveViews',
    'workbench.view.extension.opencode.resetViewContainerLocation',
  ])('finishes first-run activation while %s waits for activation', async (blockedCommand) => {
    vi.useFakeTimers();
    if (blockedCommand === 'vscode.moveViews') {
      envMock.appName = 'Cursor';
      envMock.uriScheme = 'cursor';
      getCommandsMock.mockResolvedValueOnce(['vscode.moveViews']);
    }
    let releaseCommand!: () => void;
    const commandPending = new Promise<void>((resolve) => {
      releaseCommand = resolve;
    });
    executeCommandMock.mockImplementation((command: string) =>
      command === blockedCommand ? commandPending : Promise.resolve()
    );
    const globalState = createGlobalState(
      (key: string) =>
        blockedCommand.endsWith('.resetViewContainerLocation') &&
        key === 'layout.initialSidebarReveal.v1'
    );
    const { activate } = await import('./extension');
    let activated = false;
    const activation = activate(extensionContext({ globalState })).then(() => {
      activated = true;
    });

    await vi.advanceTimersByTimeAsync(50);
    const finishedBeforeCommand = activated;
    expect(executeCommandMock.mock.calls.some(([command]) => command === blockedCommand)).toBe(
      true
    );
    expect(globalState.update).not.toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    releaseCommand();
    await activation;
    await vi.advanceTimersByTimeAsync(0);

    expect(finishedBeforeCommand).toBe(true);
    if (blockedCommand.endsWith('.resetViewContainerLocation')) {
      expect(globalState.update).toHaveBeenCalledWith(
        'layout.secondarySidebarRegistration.v2',
        true
      );
    } else {
      expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    }
    expect(
      latestSidebarProviderInstance.current?.startProviderFileObservation
    ).toHaveBeenCalledOnce();
    executeCommandMock.mockImplementation(() => Promise.resolve());
  });

  it('reveals the declared secondary view without moving it after installation in VS Code', async () => {
    // A fake clock lets the test outlast a late layout command after the marker write.
    vi.useFakeTimers();
    const globalState = createGlobalState(() => false);
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(executeCommandMock).toHaveBeenCalledWith('opencode.chat.focus');
    expect(layoutCommands()).toEqual([['opencode.chat.focus']]);
    expect(globalState.update).toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
    expect(globalState.update).toHaveBeenCalledWith('layout.secondarySidebarRegistration.v2', true);
  });

  it.each(['opencode.chat.focus'])(
    'does not remember the initial reveal when %s fails',
    async (failedCommand) => {
      vi.useFakeTimers();
      executeCommandMock.mockImplementation((command: string) =>
        command === failedCommand
          ? Promise.reject(new Error('view unavailable'))
          : Promise.resolve()
      );
      const globalState = createGlobalState(() => false);
      const { activate } = await import('./extension');

      await activate(extensionContext({ globalState }));

      await waitFor(() => {
        expect(loggerMock.warn).toHaveBeenCalledWith(
          'Failed to reveal the extension after installation: view unavailable'
        );
      });
      await vi.advanceTimersByTimeAsync(50);
      expect(globalState.update).not.toHaveBeenCalledWith('layout.initialSidebarReveal.v1', true);
      expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:activated', true);
    }
  );

  it('preserves saved placement and visibility after secondary migration', async () => {
    const globalState = createGlobalState(
      (key: string) =>
        key === 'layout.initialSidebarReveal.v1' || key === 'layout.secondarySidebarRegistration.v2'
    );
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    expect(getCommandsMock).not.toHaveBeenCalled();
    expect(executeCommandMock).not.toHaveBeenCalledWith('workbench.view.extension.opencode');
    expect(executeCommandMock).not.toHaveBeenCalledWith(
      'workbench.view.extension.opencode-primary'
    );
    expect(executeCommandMock).not.toHaveBeenCalledWith('opencode.chat.focus');
    expect(executeCommandMock).not.toHaveBeenCalledWith('vscode.moveViews', expect.anything());
    expect(globalState.update).not.toHaveBeenCalled();
  });

  it.each([
    'workbench.view.extension.opencode.resetViewContainerLocation',
    'vscode.moveViews',
    'opencode.chat.focus',
    'invisible view',
  ])('does not mark the legacy migration complete when %s fails', async (failure) => {
    vi.useFakeTimers();
    const globalState = createGlobalState(
      (key: string) => key === 'layout.initialSidebarReveal.v1'
    );
    if (failure === 'invisible view') {
      sidebarProviderMock.mockImplementationOnce(() => {
        latestSidebarProviderInstance.current!.view.visible = false;
      });
    }
    executeCommandMock.mockImplementation((command: string) =>
      command === failure ? Promise.reject(new Error('layout command failed')) : Promise.resolve()
    );
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        failure === 'invisible view'
          ? 'Failed to migrate the extension to the Secondary Sidebar: The host did not reveal the extension in the Secondary Sidebar'
          : 'Failed to migrate the extension to the Secondary Sidebar: layout command failed'
      );
    });
    await vi.advanceTimersByTimeAsync(50);
    expect(globalState.update).not.toHaveBeenCalledWith(
      'layout.secondarySidebarRegistration.v2',
      true
    );
  });

  it('logs a failed migration-marker write without reporting completion', async () => {
    const globalState = {
      get: vi.fn((key: string) => key === 'layout.initialSidebarReveal.v1'),
      update: vi.fn(() => Promise.reject(new Error('storage unavailable'))),
    };
    const { activate } = await import('./extension');

    await activate(extensionContext({ globalState }));

    await waitFor(() => {
      expect(loggerMock.warn).toHaveBeenCalledWith(
        "Failed to remember the extension's Secondary Sidebar registration: storage unavailable"
      );
    });
  });

  it('reveals the saved standard-host location on every reveal without moving or resetting it', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    const reveal = registerCommandsMock.mock.calls[0]?.[4];

    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    await (reveal as () => Promise<void>)();
    await (reveal as () => Promise<void>)();

    expect(executeCommandMock.mock.calls).toEqual([
      ['opencode.chat.focus'],
      ['opencode.chat.focus'],
    ]);
  });

  it('does not reset a saved standard-host placement when revealing fails', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    const reveal = registerCommandsMock.mock.calls[0]?.[4];
    expect(reveal).toBeTypeOf('function');
    executeCommandMock.mockClear();
    executeCommandMock.mockRejectedValueOnce(new Error('view unavailable'));

    await expect((reveal as () => Promise<void>)()).rejects.toThrow('view unavailable');

    expect(executeCommandMock.mock.calls).toEqual([['opencode.chat.focus']]);
  });

  it.each([0, -1, 1.5, 65_536, Number.NaN, Number.POSITIVE_INFINITY, '4096', 'fixed'])(
    'rejects invalid remote server port %s before constructing the server',
    async (configuredPort) => {
      otherSettings.set('server.mode', 'remote');
      otherSettings.set('server.port', configuredPort);
      onTestFinished(() => otherSettings.clear());
      const { activate } = await import('./extension');

      await expect(activate(extensionContext())).rejects.toThrow('opencode.server.port');

      expect(openCodeServerMock).not.toHaveBeenCalled();
    }
  );

  it('ignores a remote port from workspace settings', async () => {
    otherSettings.set('server.mode', 'remote');
    onTestFinished(() => otherSettings.clear());
    // `get` merges workspace values; only the user value may choose the endpoint.
    getMock.mockImplementation((key: string, fallback?: unknown) =>
      key === 'server.port' ? 5555 : readDefaultConfig(key, fallback)
    );
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(openCodeServerMock.mock.lastCall?.slice(0, 2)).toEqual(['auto', 'remote']);
  });

  it('ignores a stale port setting in local mode', async () => {
    getMock.mockImplementation((key: string, fallback?: unknown) =>
      key === 'server.port' ? 0 : readDefaultConfig(key, fallback)
    );
    const { activate } = await import('./extension');

    await activate(extensionContext());

    expect(openCodeServerMock.mock.lastCall?.slice(0, 2)).toEqual(['auto', 'local']);
  });

  it('posts a changed workspace only after the event stream is rescoped', async () => {
    let finishRescope!: () => void;
    const rescope = new Promise<{ state: 'connected'; directory: string }>((resolve) => {
      finishRescope = () => resolve({ state: 'connected', directory: '/repo-b' });
    });
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockReturnValueOnce(rescope);
    const nextContext = workspaceChange('/repo-b');

    contextChangeCallback.current?.(nextContext);
    expect(latestServerInstance.current?.rescopeEventStream).toHaveBeenCalledWith('/repo-b');
    expect(latestSidebarProviderInstance.current?.post).not.toHaveBeenCalled();

    finishRescope();
    await rescope;
    await Promise.resolve();
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: nextContext,
    });
  });

  it('publishes a changed workspace after a degraded rescope timeout', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockResolvedValueOnce({
      state: 'degraded',
      directory: '/repo-b',
    });
    const nextContext = workspaceChange('/repo-b');

    contextChangeCallback.current?.(nextContext);
    await Promise.resolve();
    await Promise.resolve();

    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: nextContext,
    });
  });

  it('publishes only C during rapid A to B to C rescoping', async () => {
    let resolveB!: (value: { state: 'superseded'; directory: string }) => void;
    const scopeB = new Promise<{ state: 'superseded'; directory: string }>((resolve) => {
      resolveB = resolve;
    });
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream
      .mockReturnValueOnce(scopeB)
      .mockResolvedValueOnce({ state: 'connected', directory: '/repo-c' });
    const contextB = workspaceChange('/repo-b');
    const contextC = { ...contextB, workspacePath: '/repo-c' };

    contextChangeCallback.current?.(contextB);
    contextChangeCallback.current?.(contextC);
    await Promise.resolve();
    await Promise.resolve();
    resolveB({ state: 'superseded', directory: '/repo-b' });
    await scopeB;
    await Promise.resolve();

    expect(latestServerInstance.current?.rescopeEventStream.mock.calls).toEqual([
      ['/repo-b'],
      ['/repo-c'],
    ]);
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledTimes(1);
    expect(latestSidebarProviderInstance.current?.post).toHaveBeenCalledWith({
      type: 'context/update',
      payload: contextC,
    });
  });

  it('does not publish a workspace scope when event stream rescoping fails', async () => {
    const { activate } = await import('./extension');
    await activate(extensionContext());
    latestServerInstance.current?.rescopeEventStream.mockRejectedValueOnce(
      new Error('stream failed')
    );

    contextChangeCallback.current?.(workspaceChange('/repo-b'));
    await Promise.resolve();
    await Promise.resolve();

    expect(latestSidebarProviderInstance.current?.post).not.toHaveBeenCalled();
    expect(loggerMock.warn).toHaveBeenCalledWith(
      'Failed to rescope OpenCode event stream: stream failed'
    );
  });

  it('disposes the sidebar, context provider, and server during deactivation', async () => {
    const { activate, deactivate } = await import('./extension');

    await activate(extensionContext());

    await deactivate();

    expect(latestSidebarProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestContextProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestServerInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(disposeProcessInspectionMock).toHaveBeenCalledOnce();
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:activated', false);
    expect(loggerMock.dispose).toHaveBeenCalledTimes(1);
  });

  it('logs disposal errors and continues tearing down the extension', async () => {
    const { activate, deactivate } = await import('./extension');

    await activate(extensionContext());

    latestSidebarProviderInstance.current?.dispose.mockRejectedValueOnce(
      new Error('sidebar failed')
    );

    await deactivate();

    expect(loggerMock.error).toHaveBeenCalledWith(
      'Error during sidebarProvider dispose: sidebar failed'
    );
    expect(latestContextProviderInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(latestServerInstance.current?.dispose).toHaveBeenCalledTimes(1);
    expect(executeCommandMock).toHaveBeenCalledWith('setContext', 'opencode:activated', false);
  });
});

describe('extension manifest', () => {
  it('exposes both agent commands and binds only Next Agent by default', () => {
    const { commands, keybindings } = packageJson.contributes;
    expect(commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          command: 'opencode.chat.nextAgent',
          title: 'OpenCode: Next Agent',
        }),
        expect.objectContaining({
          command: 'opencode.chat.previousAgent',
          title: 'OpenCode: Previous Agent',
        }),
      ])
    );
    expect(keybindings.filter(({ command }) => command.endsWith('Agent'))).toEqual([
      { command: 'opencode.chat.nextAgent', key: 'shift+tab', when: 'opencode:canSwitchAgents' },
    ]);
  });

  it('uses a packaged square vector icon for all editor view locations', () => {
    const icon = 'assets/workbench-icon.svg';
    for (const containers of Object.values(packageJson.contributes.viewsContainers)) {
      for (const container of containers) expect(container.icon).toBe(icon);
    }
    for (const views of Object.values(packageJson.contributes.views)) {
      for (const view of views) expect(view.icon).toBe(icon);
    }
    expect(packageJson.files).toContain(icon);
    expect(packageJson.icon).toBe('assets/app-icon.png');
    const svg = readFileSync(new URL('../../assets/workbench-icon.svg', import.meta.url), 'utf8');
    expect(svg).toContain('width="24" height="24" viewBox="0 0 24 24"');
    expect(svg).toContain('@media (max-width: 16px)');
    expect(svg).toContain('.regular { display: none; }');
    expect(svg).toContain('.compact { display: inline; }');
    expect(svg).toContain('class="compact" fill="#d7dae0" transform="scale(1.5)"');
    expect(svg).not.toMatch(/<image\b/);
    const compactStart = svg.indexOf('<g class="compact"');
    expect(compactStart).toBeGreaterThan(svg.indexOf('<g class="regular"'));
    // Each drawing is the OpenCode mark: a frame with a hole and a translucent lower block.
    // The compact drawing uses whole pixels of a 16px grid.
    for (const [variant, grid] of [
      [svg.slice(0, compactStart), 24],
      [svg.slice(compactStart), 16],
    ] as const) {
      const paths = [...variant.matchAll(/<path\s([^>]+)\/>/g)].map(
        ([, attributes]) => attributes ?? ''
      );
      expect(paths).toHaveLength(2);
      expect(paths[0]).toContain('fill-rule="evenodd"');
      expect(paths[1]).toContain('fill-opacity="0.5"');
      const coordinates = paths.flatMap((path) =>
        [...(/d="([^"]+)"/.exec(path)?.[1] ?? '').matchAll(/\d+(?:\.\d+)?/g)].map(Number)
      );
      expect(coordinates.length).toBeGreaterThan(0);
      for (const value of coordinates) {
        expect(Number.isInteger(value)).toBe(true);
        expect(value).toBeLessThanOrEqual(grid);
      }
    }
  });

  it('contributes quick actions to the OpenCode view title', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.openSettings',
      title: 'OpenCode: Open Settings',
      shortTitle: 'Settings',
      icon: '$(gear)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.showFileDiffs',
      title: 'OpenCode: Show File Diffs',
      shortTitle: 'Show File Diffs',
      icon: '$(diff-single)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.hideFileDiffs',
      title: 'OpenCode: Hide File Diffs',
      shortTitle: 'Hide File Diffs',
      icon: '$(list-flat)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.openSkillSettings',
      title: 'OpenCode: Manage Skills',
      shortTitle: 'Manage Skills',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.openMcpSettings',
      title: 'OpenCode: Manage MCPs',
      shortTitle: 'Manage MCPs',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.schedules.open',
      title: 'OpenCode: Show OpenCode Schedules',
      shortTitle: 'Show Schedules',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.openOpenCodeConfig',
      title: 'OpenCode: Open Global OpenCode Config',
      shortTitle: 'OpenCode.json',
    });
    expect(packageJson.contributes.submenus).toContainEqual({
      id: 'opencode.viewActions',
      label: 'More Actions',
      icon: '$(more)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.enableSingleChatTab',
      title: 'OpenCode: Use Single Chat Tab in This Window',
      shortTitle: 'Use Single Chat Tab',
      icon: '$(pin)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.disableSingleChatTab',
      title: 'OpenCode: Use Separate Chat Tabs in This Window',
      shortTitle: 'Use Separate Chat Tabs',
      icon: '$(pinned)',
    });
    expect(packageJson.contributes.menus['view/title']).toEqual([
      {
        command: 'opencode.chat.enableSingleChatTab',
        when: 'view == opencode.chat && !opencode:singleChatTab',
        group: 'navigation@0',
      },
      {
        command: 'opencode.chat.disableSingleChatTab',
        when: 'view == opencode.chat && opencode:singleChatTab',
        group: 'navigation@0',
      },
      {
        submenu: 'opencode.viewActions',
        when: 'view == opencode.chat',
        group: 'navigation@1',
      },
    ]);
    expect(packageJson.contributes.menus['opencode.viewActions']).toEqual([
      { command: 'opencode.chat.openSettings', group: '1_main@1' },
      { command: 'opencode.chat.openSkillSettings', group: '1_main@2' },
      { command: 'opencode.chat.openMcpSettings', group: '1_main@3' },
      { command: 'opencode.chat.openPluginSettings', group: '1_main@4' },
      // Hidden with a server without automations, as in the Command Palette.
      {
        command: 'opencode.schedules.open',
        when: '!opencode:schedulesUnsupported',
        group: '1_main@5',
      },
      { command: 'opencode.chat.openOpenCodeConfig', group: '1_main@6' },
      // A separator keeps the version history, GitHub, and About at the end of the menu.
      { command: 'opencode.openOpenCodeChangelog', group: '9_info@1' },
      { command: 'opencode.openGitHub', group: '9_info@2' },
      { command: 'opencode.about', group: '9_info@3' },
    ]);
    expect(packageJson.contributes.commands).not.toContainEqual(
      expect.objectContaining({ command: 'opencode.chat.openStats' })
    );
    expect(packageJson.contributes.menus.commandPalette).toEqual(
      expect.arrayContaining([
        {
          command: 'opencode.chat.showFileDiffs',
          when: '!opencode:showFileDiffs',
        },
        {
          command: 'opencode.chat.hideFileDiffs',
          when: 'opencode:showFileDiffs',
        },
        {
          command: 'opencode.chat.enableSingleChatTab',
          when: '!opencode:singleChatTab',
        },
        {
          command: 'opencode.chat.disableSingleChatTab',
          when: 'opencode:singleChatTab',
        },
        {
          command: 'opencode.schedules.open',
          when: '!opencode:schedulesUnsupported',
        },
      ])
    );
  });

  it('contributes new chat and terminal actions to OpenCode editor tabs', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.newEditor',
      title: 'OpenCode: New Chat Editor',
      shortTitle: 'New Chat Editor',
      icon: '$(add)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.chat.newTerminalEditor',
      title: 'OpenCode: New Terminal Editor',
      shortTitle: 'New Terminal Editor',
      icon: '$(terminal)',
    });
    expect(packageJson.contributes.menus['editor/title']).toEqual([
      {
        command: 'opencode.chat.renameEditorSession',
        when: 'activeWebviewPanelId == opencode.editor && opencode:activeEditorHasSession',
        group: '1_opencode@1',
      },
      {
        command: 'opencode.chat.copyEditorSessionName',
        when: 'activeWebviewPanelId == opencode.editor && opencode:activeEditorHasSession',
        group: '1_opencode@2',
      },
      {
        command: 'opencode.chat.closeEditorSession',
        when: 'activeWebviewPanelId == opencode.editor && opencode:activeEditorHasSession',
        group: '1_opencode@3',
      },
      {
        command: 'opencode.chat.trashEditorSession',
        when: 'activeWebviewPanelId == opencode.editor && opencode:activeEditorHasSession',
        group: '1_opencode@4',
      },
      {
        command: 'opencode.chat.newEditor',
        when: 'activeWebviewPanelId == opencode.editor',
        group: 'navigation@1',
      },
      {
        command: 'opencode.chat.newTerminalEditor',
        when: 'activeWebviewPanelId == opencode.editor',
        group: 'navigation@2',
      },
      {
        command: 'opencode.chat.showFileDiffs',
        when: 'activeWebviewPanelId == opencode.editor && !opencode:showFileDiffs',
        group: 'navigation@0',
      },
      {
        command: 'opencode.chat.hideFileDiffs',
        when: 'activeWebviewPanelId == opencode.editor && opencode:showFileDiffs',
        group: 'navigation@0',
      },
    ]);
    // A tab menu sets the clicked tab's resource keys. VS Code 1.107 and later name a webview
    // panel's resource webview-panel/webview-<view type>-<uuid>.
    const tabMenu = packageJson.contributes.menus['editor/title/context'];
    expect(tabMenu).toEqual([
      {
        command: 'opencode.chat.renameEditorSession',
        when: 'resourceScheme == webview-panel && resourceFilename =~ /^webview-opencode\\.editor-/',
        group: '1_opencode@1',
      },
      {
        command: 'opencode.chat.copyEditorSessionName',
        when: 'resourceScheme == webview-panel && resourceFilename =~ /^webview-opencode\\.editor-/',
        group: '1_opencode@2',
      },
    ]);
    const filenamePattern = /resourceFilename =~ \/(.+)\/$/.exec(tabMenu[0]!.when)?.[1] ?? '';
    expect(new RegExp(filenamePattern).test('webview-opencode.editor-0b1c2d3e')).toBe(true);
    expect(new RegExp(filenamePattern).test('webview-opencode.about-0b1c2d3e')).toBe(false);
    expect(new RegExp(filenamePattern).test('webview-opencodeXeditor-0b1c2d3e')).toBe(false);
    for (const command of [
      'opencode.chat.renameEditorSession',
      'opencode.chat.copyEditorSessionName',
      'opencode.chat.closeEditorSession',
      'opencode.chat.trashEditorSession',
    ]) {
      expect(packageJson.contributes.menus.commandPalette).toContainEqual({
        command,
        when: 'activeWebviewPanelId == opencode.editor && opencode:activeEditorHasSession',
      });
    }
  });

  it('contributes desktop app actions to Explorer folders only', () => {
    const commands = [
      { command: 'opencode.explorer.openInIntelliJ', title: 'Open in IntelliJ IDEA' },
      { command: 'opencode.explorer.openInSublimeMerge', title: 'Open in Sublime Merge' },
    ];
    for (const [index, { command, title }] of commands.entries()) {
      expect(packageJson.contributes.commands).toContainEqual({ command, title });
      expect(packageJson.contributes.menus['explorer/context']).toContainEqual({
        command,
        when: 'explorerResourceIsFolder && resourceScheme == file',
        group: `navigation@${50 + index}`,
      });
      expect(packageJson.contributes.menus.commandPalette).toContainEqual({
        command,
        when: 'false',
      });
    }
  });

  it('contributes commit-message generation and repository-scoped cancellation', () => {
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.generateCommitMessage',
      title: 'OpenCode: Generate Commit Message',
      icon: '$(wand)',
    });
    expect(packageJson.contributes.commands).toContainEqual({
      command: 'opencode.cancelCommitMessage',
      title: 'OpenCode: Cancel Commit Message Generation',
      icon: '$(debug-stop)',
      enablement: 'opencode:generatingCommitMessage',
    });
    expect(packageJson.contributes.menus['scm/title']).toEqual([
      {
        command: 'opencode.generateCommitMessage',
        when: 'scmProvider == git && scmProviderRootUri not in opencode:commitMessageGenerationRoots',
        group: 'navigation@99',
      },
      {
        command: 'opencode.cancelCommitMessage',
        when: 'scmProvider == git && scmProviderRootUri in opencode:commitMessageGenerationRoots',
        group: 'navigation@99',
      },
    ]);
  });

  it('contributes repository-scoped commit-message rules', () => {
    expect(configurationProperties()['opencode.commitMessage.rules']).toMatchObject({
      type: 'string',
      scope: 'resource',
      default: '',
    });
  });

  it('keeps every contributed setting key to opencode.<group>.<name>', () => {
    for (const [key, property] of Object.entries(configurationProperties())) {
      // Deprecated stubs keep their released names.
      if ('markdownDeprecationMessage' in property) continue;
      expect(key.split('.'), key).toHaveLength(3);
      expect(key.split('.')[0], key).toBe('opencode');
    }
  });

  it.each(['opencode.chat', 'opencode.permissions', 'opencode.debug'])(
    'keeps the %s category to its own key prefix, apart from released stubs',
    (id) => {
      const group = packageJson.contributes.configuration.find((item) => item.id === id);
      const keys = Object.entries(group?.properties ?? {})
        .filter(([, property]) => !('markdownDeprecationMessage' in property))
        .map(([key]) => key);

      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys) expect(key.startsWith(`${id}.`), key).toBe(true);
    }
  );

  it('lists the settings of each category in order', () => {
    expect(
      Object.fromEntries(
        packageJson.contributes.configuration.map((group) => [
          group.title,
          Object.entries(group.properties)
            .filter(([, property]) => !('markdownDeprecationMessage' in property))
            .map(([key]) => key),
        ])
      )
    ).toEqual({
      Chat: [
        'opencode.chat.autoAttachActiveFile',
        'opencode.chat.autoAttachProblems',
        'opencode.chat.busySendMode',
        'opencode.chat.showFileDiffs',
        'opencode.chat.expandThinking',
        'opencode.chat.groupActiveEdits',
        'opencode.chat.remoteImages',
        'opencode.chat.showChangedFiles',
        'opencode.chat.showContextUsageForActiveSessions',
        'opencode.chat.sessionTicketPattern',
        'opencode.chat.sessionArchiveAfterDays',
        'opencode.chat.sessionGroupsPerPage',
        'opencode.chat.fontSize',
      ],
      Permissions: [
        'opencode.permissions.defaultMode',
        'opencode.permissions.approveModel',
        'opencode.permissions.decisionModel',
        'opencode.permissions.onReject',
        'opencode.permissions.onRejectCustom',
        'opencode.permissions.showAutoApproveDots',
      ],
      Utilities: [
        'opencode.followups.enabled',
        'opencode.followups.model',
        'opencode.promptCompletion.model',
        'opencode.commitMessage.model',
        'opencode.commitMessage.rules',
        'opencode.walkthrough.model',
        'opencode.promptTracing.enabled',
        'opencode.chat.fallbackTitle',
        'opencode.vscodeMcp.enableIntegration',
      ],
      Notifications: ['opencode.notifications.native', 'opencode.notifications.sound'],
      'Usage and Limits': [
        'opencode.providerLimits.statusBar',
        'opencode.chat.cacheWarningTokens',
        'opencode.usageReports.showCacheWrite',
      ],
      'OpenCode CLI and Server': [
        'opencode.server.command',
        'opencode.server.mode',
        'opencode.server.port',
      ],
      Debug: [
        'opencode.debug.simulateNoProviders',
        'opencode.debug.showQuotaWarning',
        'opencode.debug.resetWarningDays',
        'opencode.debug.showDecisionModels',
      ],
    });
  });

  it('constrains the server port setting to valid TCP ports', () => {
    const properties = configurationProperties();

    // A nullable integer renders as a number box in the Settings editor; `oneOf` does not.
    expect(properties['opencode.server.port']).toMatchObject({
      type: ['integer', 'null'],
      minimum: 1,
      maximum: 65_535,
      default: null,
    });
    expect(properties['opencode.server.port']).not.toHaveProperty('oneOf');
  });

  it('contributes user-scoped helper model settings', () => {
    const properties = configurationProperties();

    for (const key of ['opencode.commitMessage.model', 'opencode.permissions.approveModel']) {
      expect(properties[key]).toMatchObject({
        type: 'string',
        scope: 'application',
        default: '',
        pattern: '^$|^[^/\\s]+/[^\\s]+$',
      });
    }
  });

  it('contributes a nullable OpenCode chat font-size override', () => {
    const properties = configurationProperties();

    expect(properties['opencode.chat.fontSize']).toMatchObject({
      type: ['number', 'null'],
      minimum: 6,
      maximum: 100,
      default: null,
    });
  });

  it('keeps auto-approve activity dots off by default', () => {
    const properties = configurationProperties();

    expect(properties['opencode.permissions.showAutoApproveDots']).toMatchObject({
      type: 'boolean',
      default: false,
    });
  });

  it('contributes the queue-by-default busy send mode setting', () => {
    const properties = configurationProperties();

    expect(properties['opencode.chat.busySendMode']).toMatchObject({
      type: 'string',
      enum: ['queue', 'steer'],
      default: 'queue',
    });
  });

  it('groups settings into uniquely titled categories with an explicit order', () => {
    const groups = packageJson.contributes.configuration;

    expect(groups.map((group) => group.title)).toEqual([
      'Chat',
      'Permissions',
      'Utilities',
      'Notifications',
      'Usage and Limits',
      'OpenCode CLI and Server',
      'Debug',
    ]);
    expect(groups.map((group) => group.order)).toEqual(groups.map((_, index) => index + 1));
    expect(new Set(groups.map((group) => group.id)).size).toBe(groups.length);
    const keys = groups.flatMap((group) => Object.keys(group.properties));
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('orders every setting explicitly, with renamed settings last in their category', () => {
    for (const group of packageJson.contributes.configuration) {
      const properties: Record<string, unknown>[] = Object.values(group.properties);
      // VS Code sorts settings without an order lexicographically, not in manifest order.
      expect(properties.map((property) => property.order)).toEqual(
        properties.map((_, index) => index + 1)
      );
      const firstDeprecated = properties.findIndex(
        (property) => 'markdownDeprecationMessage' in property
      );
      if (firstDeprecated === -1) continue;
      expect(
        properties
          .slice(firstDeprecated)
          .every((property) => 'markdownDeprecationMessage' in property)
      ).toBe(true);
    }
  });

  it('hides only debug settings and the deliberate few as advanced', () => {
    const advanced = Object.entries(configurationProperties())
      .filter(
        ([key, property]) => !key.startsWith('opencode.debug.') && property.tags !== undefined
      )
      .map(([key, property]) => [key, property.tags]);
    expect(advanced).toEqual([['opencode.promptCompletion.model', ['advanced']]]);
    // Decision review, including TypeSafe's Jev, is a supported setting, not an experiment.
    expect(configurationProperties()['opencode.permissions.decisionModel']).not.toHaveProperty(
      'tags'
    );
  });

  it('enables automatic title fallback by default', () => {
    expect(configurationProperties()['opencode.chat.fallbackTitle']).toHaveProperty(
      'default',
      true
    );
  });

  it('hides debug settings as advanced instead of marking them deprecated', () => {
    const debug = Object.entries(configurationProperties()).filter(([key]) =>
      key.startsWith('opencode.debug.')
    );

    expect(debug).toHaveLength(4);
    for (const [, property] of debug) {
      expect(property.tags).toEqual(['advanced']);
      expect(property).not.toHaveProperty('deprecationMessage');
      expect(property).not.toHaveProperty('markdownDeprecationMessage');
    }
  });

  it('declares scopes that keep user-only settings out of workspace settings', () => {
    const properties = configurationProperties();

    for (const key of [
      'opencode.permissions.approveModel',
      'opencode.permissions.decisionModel',
      'opencode.permissions.onReject',
      'opencode.permissions.onRejectCustom',
      'opencode.followups.enabled',
      'opencode.followups.model',
      'opencode.promptTracing.enabled',
      'opencode.chat.remoteImages',
    ]) {
      expect(properties[key]?.scope, key).toBe('application');
    }
    // Machine scope would drop a local user value in remote windows; the extension reads only user
    // and remote settings itself and ignores workspace values.
    expect(properties['opencode.server.command']).not.toHaveProperty('scope');
  });

  it('gives every provider/model setting a pattern error message', () => {
    for (const [key, property] of Object.entries(configurationProperties())) {
      if (!('pattern' in property) || 'markdownDeprecationMessage' in property) continue;
      expect(property.patternErrorMessage, key).toEqual(expect.any(String));
    }
  });

  it('links other settings only from Markdown descriptions and only to contributed settings', () => {
    const properties = configurationProperties();

    for (const [key, property] of Object.entries(properties)) {
      for (const field of ['description', 'enumDescriptions'] as const) {
        expect(JSON.stringify(property[field] ?? ''), `${key}.${field}`).not.toMatch(/#opencode\./);
      }
      const markdown = JSON.stringify([
        property.markdownDescription,
        property.markdownEnumDescriptions,
        property.markdownDeprecationMessage,
      ]);
      for (const match of markdown.matchAll(/`#(opencode\.[\w.]+)#`/g)) {
        const linked = match[1] ?? '';
        expect(properties[linked], `${key} links ${linked}`).toBeDefined();
        expect(properties[linked], `${key} links deprecated ${linked}`).not.toHaveProperty(
          'markdownDeprecationMessage'
        );
      }
    }
  });

  it.each([['opencode.permissions.approveModel', 'opencode.chat.autoApproveModel']])(
    'contributes %s and keeps %s as a deprecated stub',
    (key, legacyKey) => {
      const properties = configurationProperties();
      const current = properties[key];
      const stub = properties[legacyKey];

      expect(current).toBeDefined();
      expect(current).not.toHaveProperty('markdownDeprecationMessage');
      expect(stub?.markdownDeprecationMessage).toBe(
        `Renamed to \`#${key}#\`. The extension moves a user setting to the new name when it starts, and reads this one only while the new setting is unset.`
      );
      // The stub keeps the same scope, or VS Code would accept values the extension ignores.
      expect(stub?.scope).toBe(current?.scope);
      expect(stub?.default).toEqual(current?.default);
      expect(stub?.enum).toEqual(current?.enum);
      expect(stub?.pattern).toEqual(current?.pattern);
      expect(stub).not.toHaveProperty('description');
      expect(stub).not.toHaveProperty('markdownDescription');
      // The stub sits in the same category as its replacement.
      const group = packageJson.contributes.configuration.find((item) => key in item.properties);
      expect(group?.properties).toHaveProperty([legacyKey]);
    }
  );

  it('describes settings without the "composer" jargon', () => {
    expect(JSON.stringify(packageJson.contributes.configuration)).not.toMatch(/composer/i);
  });

  it('keeps a deprecated stub for exactly the released renames', () => {
    const stubs = Object.entries(configurationProperties())
      .filter(([, property]) => 'markdownDeprecationMessage' in property)
      .map(([key]) => key)
      .toSorted();
    expect(stubs).toEqual(['opencode.chat.autoApproveModel']);
  });

  it('contributes no Jev on/off setting under any name', () => {
    for (const key of [
      'opencode.autoApprove.jev.enabled',
      'opencode.autoApprove.useJev',
      'opencode.decisions.jev.autoApprove',
    ]) {
      expect(configurationProperties()).not.toHaveProperty([key]);
    }
  });

  it('uses integer types for whole-number settings', () => {
    const properties = configurationProperties();

    expect(properties['opencode.chat.cacheWarningTokens']?.type).toBe('integer');
    expect(properties['opencode.chat.cacheWarningTokens']?.default).toBe(300_000);
    expect(properties['opencode.debug.resetWarningDays']?.type).toBe('integer');
  });

  it('activates on the extension use instead of every VS Code startup', () => {
    expect(packageJson.contributes.views.opencode).toContainEqual(
      expect.objectContaining({ id: 'opencode.chat' })
    );
    expect(packageJson.activationEvents).not.toContain('onView:opencode.chat');
    expect(packageJson.activationEvents).not.toContain('onStartupFinished');
  });

  it('declares Secondary first and the same container in Primary for hosts that reject Secondary', () => {
    expect(Object.keys(packageJson.contributes.viewsContainers)).toEqual([
      'secondarySidebar',
      'activitybar',
    ]);
    expect(packageJson.contributes.viewsContainers.secondarySidebar).toContainEqual(
      expect.objectContaining({ id: 'opencode' })
    );
    expect(packageJson.contributes.viewsContainers.activitybar).toContainEqual(
      expect.objectContaining({ id: 'opencode-primary' })
    );
    expect(packageJson.contributes.viewsContainers.activitybar).toContainEqual(
      expect.objectContaining({ id: 'opencode' })
    );
    expect(Object.keys(packageJson.contributes.views)).toEqual(['opencode']);
    expect(packageJson.contributes.commands).toContainEqual(
      expect.objectContaining({ command: 'opencode.chat.focusInput' })
    );
    expect(packageJson.contributes.commands).not.toContainEqual(
      expect.objectContaining({ command: 'opencode.chat.focus' })
    );
  });
});
