/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- Server and extension API values are validated before state transitions. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Server assertions follow lifecycle and response validation. */
import { EventEmitter } from 'events';
import { stat } from 'fs/promises';
import * as vscode from 'vscode';
import { type OpenCodeInstallMethod } from '../shared/opencode-install';
import type { ServerStatus } from '../shared/protocol';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import { asRecord } from '../shared/type-utils';
import {
  measureStartupPhase,
  STARTUP_CREDENTIAL_TIMEOUT_MS,
  withStartupDeadline,
} from '../shared/startup';
import type { StartupPhase } from '../shared/startup';
import { OpenCodeProcess, type OpenCodePortSetting } from './open-code-process';
import {
  OpenCodeTransport,
  type OpenCodeRequestOptions,
  type OpenCodeRescopeResult,
} from './open-code-transport';
import type { BackgroundJudgeModelResolver } from './background-process-judge';
import { logger } from './logger';
import { RetryableStartupError, START_CANCELLED_MESSAGE } from './server-crash';
import { diagnosticTimeline } from './diagnostics';
import { ServerLifecycleStateMachine } from './server-lifecycle';
import { normalizeRunningStatus } from './server-utils';
import { basicAuthorization } from './opencode-connection';
import { inspectLocalServerAccount, isProcessAlive } from './process-inspection';
import { ProcessInspectionTimeoutError } from './process-inspection-error';
import { readLocalServerConnectionInfo } from './server-connection-info';
import type { ServerConnectionInfo } from './server-connection-info';
import { ServerConnectionAdmission } from './server-connection-admission';
import { ServerConnectionMonitor } from './server-connection-monitor';
import type { ServerMode } from './extension-config';
import { isSupportedOpenCodeVersion } from './server-compatibility';
import { ServerRecovery } from './server-recovery';

export interface OpenCodeServerInfo {
  status: ServerStatus;
  url: string;
  port: number;
  mode: ServerMode;
  command: string;
  processId: number | null;
  cliVersion: string | null;
  cliVersionError: string | null;
  cliInstalledAt: number | null;
  connections: ServerConnectionInfo;
  installMethod: OpenCodeInstallMethod;
  resolvedCommand: string;
  searchedPaths: string[];
  activeAgentCount: number | null;
  activeAgentError: string | null;
  health: { healthy: boolean; version?: string };
  workspaceCwd: string | undefined;
}

function addActiveAgentIDs(value: unknown, activeAgentIDs: Set<string>) {
  if (!value || typeof value !== 'object') return;
  for (const [sessionID, status] of Object.entries(value as Record<string, unknown>)) {
    const entry = status && typeof status === 'object' ? (status as Record<string, unknown>) : null;
    const type = typeof entry?.type === 'string' ? entry.type : undefined;
    if (type === 'busy' || type === 'retry') activeAgentIDs.add(sessionID);
  }
}

function getSessionID(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const info =
    record.info && typeof record.info === 'object'
      ? (record.info as Record<string, unknown>)
      : null;
  const id = record.sessionID ?? record.sessionId ?? info?.sessionID ?? info?.sessionId;
  return typeof id === 'string' && id.trim() ? id : null;
}

/**
 * The extension's connection to an OpenCode V2 server that runs independently of the editor: the user's
 * own local service (`local`) or a server on a loopback port (`remote`).
 */
export class OpenCodeServer extends EventEmitter {
  private readonly lifecycle = new ServerLifecycleStateMachine();
  private readonly processManager: OpenCodeProcess;
  private readonly transport: OpenCodeTransport;
  private _status: ServerStatus = { state: 'stopped' };

  private readonly recovery: ServerRecovery;
  private startupOperationId = '';

  private measureStartup<T>(phase: StartupPhase, operation: () => PromiseLike<T>): Promise<T> {
    const operationId = this.startupOperationId;
    const generation = this.disposeGeneration;
    return measureStartupPhase(phase, operation, (timing) => {
      diagnosticTimeline.record({
        event: 'startup-phase',
        operationId,
        generation,
        platform: process.platform,
        arch: process.arch,
        runtime: process.version,
        ...timing,
      });
    });
  }
  /** Counts connections, so a window can tell that it reached a newer server. */
  private connectionEpoch = 0;
  private savedServerAuthorization: { url: string; value: string } | undefined;
  private backgroundJudgeModel: BackgroundJudgeModelResolver | undefined;
  private readonly admission: ServerConnectionAdmission;
  private readonly connectionMonitor: ServerConnectionMonitor;

  constructor(
    port: OpenCodePortSetting,
    readonly mode: ServerMode,
    command?: string,
    private readonly secrets?: vscode.SecretStorage
  ) {
    super();
    this.processManager = new OpenCodeProcess(port, mode, command);
    this.admission = new ServerConnectionAdmission(
      () => this.url,
      async () => {
        const account = await inspectLocalServerAccount(this.processManager.port);
        if (this.mode === 'local' && !this.processManager.matchesLocalListener(account))
          throw new Error('The registered local OpenCode listener could not be verified.');
        return account;
      },
      async (account, url) => {
        // Background healing must not interrupt the user. The visible error offers a reconnect.
        if (this.recovery.quiet) return false;
        const description =
          account.kind === 'different-user'
            ? 'The listening process belongs to another OS user.'
            : 'The extension could not verify which OS user owns the listening process.';
        const answer = await vscode.window.showWarningMessage(
          `Connect to OpenCode at ${url}? ${description} Connecting can expose that server's sessions and execute tools under its account. Supplied credentials alone do not prove the server enforces authentication.`,
          { modal: true },
          'Connect anyway'
        );
        return answer === 'Connect anyway';
      }
    );
    this.connectionMonitor = new ServerConnectionMonitor({
      getUrl: () => this.url,
      getAccount: () => this.admission.confirmedAccount,
      isProcessAlive,
      inspectAccount: () => inspectLocalServerAccount(this.processManager.port),
      reportDiagnostic: (message) => logger.warn(message),
    });
    this.transport = new OpenCodeTransport({
      authorizeConnection: async (reconnect) => {
        const url = this.url;
        const generation = this.disposeGeneration;
        if (!reconnect && this._status.state === 'running' && this.connectionMonitor.canReuse()) {
          // A short adapter ticket, not another OS inspection. The confirmed
          // connection remains monitored independently of request frequency.
          return { expiresAt: Date.now() + 1000 };
        }
        // A stream that reconnects needs fresh evidence. So does the first local stream: a slow
        // health check can outlive the registration check, and a same-user check never prompts.
        if (reconnect && (this._status.state === 'running' || this.mode === 'local'))
          this.connectionMonitor.invalidate();
        const force = this.connectionMonitor.requiresVerification;
        const monitorGeneration = this.connectionMonitor.generation;
        try {
          await this.admission.verify(reconnect, force);
          if (
            this.mode === 'local' &&
            !this.processManager.matchesLocalListener(this.admission.confirmedAccount)
          )
            throw new Error('Local OpenCode service changed. Reconnect the extension.');
          if (url !== this.url || generation !== this.disposeGeneration)
            throw new Error('OpenCode connection changed during verification');
          if (this._status.state === 'running' && !this.isDisposing)
            this.connectionMonitor.confirm(this.admission.confirmedAccount, monitorGeneration);
          return { expiresAt: this.admission.verificationExpiresAt };
        } catch (error) {
          if (
            this._status.state === 'running' &&
            url === this.url &&
            generation === this.disposeGeneration &&
            !this.isDisposing &&
            !(error instanceof ProcessInspectionTimeoutError)
          ) {
            this.stopEventStream();
            this.setStatus({
              state: 'error',
              message: error instanceof Error ? error.message : String(error),
            });
            this.recovery.healLostConnection();
          }
          throw error;
        }
      },
      getUrl: () => this.url,
      getWorkspaceCwd: () => this.processManager.getWorkspaceCwd(),
      canAliasWorkspacePaths: () => !this.isAttachOnly,
      canSampleLocalProcesses: () => !this.isAttachOnly,
      getStatus: () => this._status,
      isDisposing: () => this.isDisposing,
      updateEventStreamState: (eventStream) => this.updateEventStreamState(eventStream),
      emitEvent: (event, parsed) => this.emit('event', event, parsed),
      resolveBackgroundJudgeModel: (sessionModel, directory) =>
        this.backgroundJudgeModel
          ? this.backgroundJudgeModel(sessionModel, directory)
          : Promise.resolve(sessionModel),
      getAuthorization: () =>
        this.savedServerAuthorization?.url === this.url
          ? this.savedServerAuthorization.value
          : this.processManager.serverAuthorization,
      openExternal: async (value) => {
        const url = new URL(value);
        if (url.protocol !== 'http:' && url.protocol !== 'https:')
          throw new Error('Unsupported OpenCode authentication URL');
        return vscode.env.openExternal(vscode.Uri.parse(url.href));
      },
    });

    this.recovery = new ServerRecovery(this.lifecycle, this.processManager, {
      getStatus: () => this._status,
      setStatus: (next) => this.setStatus(next),
      startOperation: () => this.startOperation(),
      performReconnect: () => {
        this.stopEventStream();
        return this.startOperation();
      },
    });
  }

  get status(): ServerStatus {
    return this._status;
  }

  /** Lets the background process judge reuse the auto-approve reviewer model. */
  setBackgroundJudgeModelResolver(resolver: BackgroundJudgeModelResolver | undefined): void {
    this.backgroundJudgeModel = resolver;
  }

  get supportsEditorMcp() {
    return this.transport.supportsEditorMcp && this.hasSharedLocalAccess;
  }

  get connectionGeneration() {
    return this.connectionEpoch;
  }

  editorDirectory(directory: string) {
    return this.transport
      .editorDirectory(directory)
      .replace(/^[a-z]:[\\/]/, (drive) => drive.toUpperCase());
  }

  get url(): string {
    return this.processManager.url;
  }

  /** PID of the connected server, from its health response. */
  get connectedProcessId(): number | null {
    return this.transport.serverPid ?? null;
  }

  private get disposeGeneration(): number {
    return this.lifecycle.disposeGeneration;
  }

  private get isDisposing(): boolean {
    return this.lifecycle.isDisposing;
  }

  private setStatus(s: ServerStatus) {
    if (this.recovery.deferStatus(s)) return;
    const previousStatus = this._status;
    const nextStatus = normalizeRunningStatus(s, this._status);
    if (previousStatus.state !== nextStatus.state) {
      diagnosticTimeline.record({ event: 'server-state', state: nextStatus.state });
    }
    this._status = nextStatus;
    if (nextStatus.state !== 'running') this.connectionMonitor.reset();
    if (nextStatus.state === 'running') {
      this.recovery.connected();
      if (previousStatus.state !== 'running') this.connectionEpoch += 1;
    }
    this.emit('status', nextStatus);
  }

  private setRunningStatus(url = this.url, eventStream?: 'healthy' | 'degraded') {
    const status: Extract<ServerStatus, { state: 'running' }> = {
      state: 'running',
      url,
    };
    if (eventStream) status.eventStream = eventStream;
    this.setStatus(status);
  }

  private updateEventStreamState(eventStream: 'healthy' | 'degraded') {
    if (this._status.state !== 'running' || this._status.eventStream === eventStream) return;
    this.setRunningStatus(this._status.url, eventStream);
  }

  start(): Promise<string> {
    return this.recovery.start();
  }

  /** Tries saved credentials, then asks the user only when `interactive` allows a prompt. */
  private async recoverServerAuthentication(signal: AbortSignal, interactive: boolean) {
    const url = this.url;
    const secrets = this.secrets;
    if (!secrets) return { healthy: false };
    const key = `opencode.opencode.serverCredentials:${url}`;
    const checkCurrent = () => {
      signal.throwIfAborted();
      if (this.url !== url)
        throw new Error('OpenCode server address changed during authentication');
    };
    const stored = await withStartupDeadline(
      () => secrets.get(key),
      STARTUP_CREDENTIAL_TIMEOUT_MS,
      'Server credential lookup',
      signal
    );
    checkCurrent();
    let username = 'opencode';
    if (stored) {
      try {
        const credentials: unknown = JSON.parse(stored);
        if (
          credentials &&
          typeof credentials === 'object' &&
          'username' in credentials &&
          typeof credentials.username === 'string' &&
          'password' in credentials &&
          typeof credentials.password === 'string' &&
          credentials.password
        ) {
          username = credentials.username;
          this.savedServerAuthorization = {
            url,
            value: basicAuthorization(credentials.password, username),
          };
        }
      } catch {
        logger.warn('Could not parse saved OpenCode server credentials');
      }
      if (this.savedServerAuthorization?.url === url) {
        logger.info('Using OpenCode server credentials from VS Code secret storage; password=*');
        const health = await this.transport.readHealthInfo(signal);
        checkCurrent();
        if (health.healthy || !this.transport.healthError?.includes('authentication'))
          return health;
      }
    }
    if (!interactive) return { healthy: false };

    const enteredUsername = await vscode.window.showInputBox({
      title: 'Connect to OpenCode server',
      prompt: `Authentication required for ${url}. Enter the server username.`,
      value: username,
      ignoreFocusOut: true,
      validateInput: (value) =>
        !value.trim()
          ? 'Enter a username'
          : value.includes(':')
            ? 'Username cannot contain :'
            : null,
    });
    checkCurrent();
    if (enteredUsername === undefined) return { healthy: false };
    const password = await vscode.window.showInputBox({
      title: 'Connect to OpenCode server',
      prompt: `Enter the password for ${url}. Verified credentials are saved in VS Code secret storage.`,
      password: true,
      ignoreFocusOut: true,
      validateInput: (value) => (value ? null : 'Enter a password'),
    });
    checkCurrent();
    if (!password) return { healthy: false };
    this.savedServerAuthorization = {
      url,
      value: basicAuthorization(password, enteredUsername),
    };
    const health = await this.transport.readHealthInfo(signal);
    checkCurrent();
    if (health.healthy) {
      void withStartupDeadline(
        () => secrets.store(key, JSON.stringify({ username: enteredUsername, password })),
        STARTUP_CREDENTIAL_TIMEOUT_MS,
        'Server credential persistence'
      ).catch(() =>
        logger.warn('Could not persist verified OpenCode credentials in secret storage')
      );
    } else {
      this.savedServerAuthorization = undefined;
    }
    return health;
  }

  private startOperation(): Promise<string> {
    return this.lifecycle.setStartPromise(async (signal) => {
      this.startupOperationId = diagnosticTimeline.nextId('startup');
      try {
        const disposeGeneration = this.lifecycle.beginStart();
        this.throwIfStartCancelled(disposeGeneration, signal);
        this.setStatus({ state: 'starting' });
        // Requests admitted for the previous connection must verify this one.
        this.transport.revokeRequestAdmissions();
        if (this.mode === 'local' || !this.recovery.quiet) {
          // A local registration and an explicit connect are verified afresh. Only quiet
          // reattachment to a remote listener keeps the consent the user already gave.
          this.admission.reset();
          this.connectionMonitor.reset();
        } else {
          this.admission.beginConnection();
        }
        if (this.mode === 'local') {
          const registration = await this.measureStartup('registration', () =>
            this.processManager.connectLocalService(signal)
          );
          this.throwIfStartCancelled(disposeGeneration, signal);
          await this.admission.admit();
          this.throwIfStartCancelled(disposeGeneration, signal);
          if (!this.processManager.matchesLocalListener(this.admission.confirmedAccount))
            throw new Error('Local OpenCode listener changed during connection.');
          const health = await this.measureStartup('health', () => this.readHealthInfo(signal));
          this.throwIfStartCancelled(disposeGeneration, signal);
          if (
            !health.healthy ||
            !isSupportedOpenCodeVersion(health.version) ||
            this.transport.serverPid !== registration.pid ||
            health.version !== registration.version
          )
            throw new Error(
              this.transport.healthError ??
                'Verify the local OpenCode V2 service and reconnect the extension.'
            );
          this.beginRunningEventStream();
          return this.url;
        }

        let health = await this.measureStartup('health', () => this.readHealthInfo(signal));
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (
          !health.healthy &&
          this.transport.healthError?.includes('authentication') &&
          this.secrets
        ) {
          // Background healing reads saved credentials but never prompts.
          health = await this.recoverServerAuthentication(signal, !this.recovery.quiet);
          this.throwIfStartCancelled(disposeGeneration, signal);
        }
        if (
          this.transport.healthError?.startsWith('Unsupported OpenCode') ||
          (!health.healthy && this.transport.healthError?.includes('authentication'))
        )
          throw new Error(this.transport.healthError);
        // No answer at all can pass on its own; supervision retries it a few times.
        if (!health.healthy) throw new RetryableStartupError(this.recovery.unreachableMessage);

        await this.measureStartup('admission', () => this.admission.admit());
        this.throwIfStartCancelled(disposeGeneration, signal);
        if (!isSupportedOpenCodeVersion(health.version)) {
          const observed = health.version
            ? `the running server is ${health.version}`
            : 'the running server version could not be determined';
          throw new Error(
            `OpenCode update required: ${observed}. Update OpenCode on the server host or rebuild the Docker image, then reconnect the extension.`
          );
        }
        logger.info(`Connected to OpenCode server at ${this.url}`);
        this.beginRunningEventStream();
        return this.url;
      } catch (error) {
        if (!signal.aborted && !this.isDisposing && !this.recovery.hasReportedError) {
          this.setStatus({
            state: 'error',
            message: error instanceof Error ? error.message : String(error),
          });
        }
        throw error;
      }
    });
  }

  async request(
    method: string,
    path: string,
    body?: unknown,
    options?: OpenCodeRequestOptions
  ): Promise<unknown> {
    if (this.isDisposing) {
      throw new Error('OpenCode server is not accepting requests while stopping');
    }
    return this.transport.request(method, path, body, options);
  }

  async rescopeEventStream(directory?: string): Promise<OpenCodeRescopeResult> {
    const result = await this.transport.rescopeEventStream(directory);
    return this._status.state === 'running' ? result : { state: 'inactive', directory };
  }

  async readServerInfo(options?: {
    includeActiveAgentCount?: boolean;
  }): Promise<OpenCodeServerInfo> {
    let cliVersion: string | null = null;
    let cliVersionError: string | null = null;
    let activeAgentCount: number | null = null;
    let activeAgentError: string | null = null;

    try {
      // Local version inspection does not grant lifecycle rights to the connected server.
      cliVersion = await this.readInstalledCliVersion();
    } catch (err) {
      cliVersionError = err instanceof Error ? err.message : String(err);
    }
    // Status-bar reads do not need activity. Enumerating historical
    // directories for it can boot unrelated V2 locations while chat is starting.
    if (this._status.state === 'running' && options?.includeActiveAgentCount !== false) {
      try {
        activeAgentCount = await this.readActiveAgentCount();
      } catch (err) {
        activeAgentError = err instanceof Error ? err.message : String(err);
      }
    }

    const install = this.processManager.getInstallInfo();
    // A local port is probed only while its registration is verified.
    const health =
      this.mode === 'local' && this._status.state !== 'running'
        ? { healthy: false }
        : await this.readHealthInfo();
    const connectionUrl = this.url;
    const serverPid = this.transport.serverPid ?? null;
    let processId = health.healthy && this._status.state === 'running' ? serverPid : null;
    let connections: ServerConnectionInfo = {
      startedAt: null,
      vscodeClients: null,
      otherClients: null,
    };
    if (health.healthy && this._status.state === 'running') {
      connections = await readLocalServerConnectionInfo(this.processManager.port, serverPid);
    }
    let cliInstalledAt: number | null = null;
    if (install.found) {
      try {
        // stat follows CLI symlinks. Modification times can be package build dates,
        // so only use the local file creation time as an installation estimate.
        const { birthtimeMs } = await stat(install.resolvedCommand);
        if (Number.isFinite(birthtimeMs) && birthtimeMs > 0) cliInstalledAt = birthtimeMs;
      } catch {
        // Installation dates are best-effort when the CLI is missing or inaccessible.
      }
    }
    if (
      this.url !== connectionUrl ||
      this._status.state !== 'running' ||
      (this.transport.serverPid ?? null) !== serverPid
    ) {
      connections = { startedAt: null, vscodeClients: null, otherClients: null };
      processId = null;
    }

    return {
      status: this._status,
      url: this.url,
      port: this.processManager.port,
      mode: this.mode,
      command: this.resolveCommand(),
      installMethod: install.installMethod,
      resolvedCommand: install.resolvedCommand,
      searchedPaths: install.searchedPaths,
      processId,
      cliVersion,
      cliVersionError,
      cliInstalledAt,
      connections,
      activeAgentCount,
      activeAgentError,
      health,
      workspaceCwd: this.getWorkspaceCwd(),
    };
  }

  private async readActiveAgentCount() {
    const sessions = await this.request('GET', '/experimental/session?limit=100', undefined, {
      unscoped: true,
    });
    if (!Array.isArray(sessions)) {
      throw new Error('OpenCode returned an invalid global session list');
    }

    const directories = new Set<string>();
    for (const value of sessions) {
      if (!value || typeof value !== 'object') continue;
      const directory = (value as Record<string, unknown>).directory;
      if (typeof directory === 'string' && directory.trim()) directories.add(directory);
    }
    const workspaceCwd = this.getWorkspaceCwd();
    if (workspaceCwd) directories.add(workspaceCwd);

    const activeAgentIDs = new Set<string>();
    const values = [...directories];
    for (let index = 0; index < values.length; index += 8) {
      const statuses = await Promise.all(
        values
          .slice(index, index + 8)
          .map((directory) =>
            this.request('GET', `/session/status?directory=${encodeURIComponent(directory)}`)
          )
      );
      for (const status of statuses) addActiveAgentIDs(status, activeAgentIDs);
    }
    return activeAgentIDs.size;
  }

  private beginRunningEventStream() {
    // Start the subscription request before publishing running state so snapshot
    // reads triggered by that status cannot get ahead of the SSE subscription.
    const stream = this.measureStartup('sse', () => this.transport.startEventStream());
    this.setRunningStatus(this.url, 'degraded');
    void stream.catch((error: unknown) => {
      // Admission failure already published its outcome, including recovery.
      if (this.isDisposing || this._status.state !== 'running') return;
      this.setStatus({
        state: 'error',
        message: error instanceof Error ? error.message : String(error),
      });
      this.recovery.healLostConnection();
    });
  }

  private stopEventStream() {
    this.transport.stopEventStream();
  }

  /**
   * Counts sessions that are busy or wait for an answer in any location the server has loaded.
   * Callers use it to avoid reloading OpenCode state under running work.
   */
  async countBlockingSessions(signal?: AbortSignal): Promise<number> {
    const blockingSessionIDs = new Set<string>();
    const readSnapshot = async (directory?: string) => {
      signal?.throwIfAborted();
      const scope = directory ? { directory } : { unscoped: true };
      const options = signal ? { ...scope, signal } : scope;
      const [statuses, questions, permissions] = await Promise.all([
        this.transport.request('GET', '/session/status', undefined, options),
        this.transport.request('GET', '/question', undefined, options),
        this.transport.request('GET', '/permission', undefined, options),
      ]);
      signal?.throwIfAborted();
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) {
        throw new Error('OpenCode returned an invalid session status response');
      }
      if (!Array.isArray(questions)) {
        throw new Error('OpenCode returned an invalid pending question response');
      }
      if (!Array.isArray(permissions)) {
        throw new Error('OpenCode returned an invalid pending permission response');
      }
      for (const [sessionID, value] of Object.entries(statuses)) {
        const status = asRecord(value);
        if (
          !sessionID.trim() ||
          !status ||
          (status.type !== 'idle' && status.type !== 'busy' && status.type !== 'retry')
        ) {
          throw new Error('OpenCode returned an invalid session status response');
        }
        if (status.type === 'busy' || status.type === 'retry') blockingSessionIDs.add(sessionID);
      }
      for (const question of questions) {
        const sessionID = getSessionID(question);
        if (!sessionID) throw new Error('OpenCode returned an invalid pending question response');
        blockingSessionIDs.add(sessionID);
      }
      for (const permission of permissions) {
        const sessionID = getSessionID(permission);
        if (!sessionID) {
          throw new Error('OpenCode returned an invalid pending permission response');
        }
        blockingSessionIDs.add(sessionID);
      }
    };

    await readSnapshot();

    // V2 attention and shells belong to loaded location services, not session
    // history. Do not stat or initialize historical paths (including UNC shares).
    // Global status and observed attention still cover their blocking sessions.
    const locations = await this.transport.request(
      'GET',
      '/api/debug/location',
      undefined,
      signal ? { unscoped: true, signal } : { unscoped: true }
    );
    signal?.throwIfAborted();
    if (!Array.isArray(locations)) {
      throw new Error('OpenCode returned an invalid loaded location list');
    }
    const probeDirectories = new Map<string, string>();
    for (const location of locations) {
      const directory = asRecord(location)?.directory;
      const identity = typeof directory === 'string' ? normalizeWorkspaceIdentity(directory) : null;
      if (typeof directory !== 'string' || !identity) {
        throw new Error('OpenCode returned an invalid loaded location list');
      }
      probeDirectories.set(identity, directory);
    }

    const directories = [...probeDirectories.values()];
    for (let index = 0; index < directories.length; index += 8) {
      await Promise.all(
        directories.slice(index, index + 8).map((directory) => readSnapshot(directory))
      );
    }
    for (const sessionID of this.transport.getPendingAttentionSessionIDs()) {
      blockingSessionIDs.add(sessionID);
    }
    return blockingSessionIDs.size;
  }

  /** Cached local CLI version. Reading it does not grant lifecycle rights to any server. */
  async readInstalledCliVersion(): Promise<string | null> {
    return this.processManager.readInstalledCliVersion();
  }

  private readHealthInfo(signal?: AbortSignal): Promise<{ healthy: boolean; version?: string }> {
    return this.transport.readHealthInfo(signal);
  }

  /** Closes the connection. The server keeps running because the extension does not own it. */
  async dispose() {
    this.connectionMonitor.reset();
    this.admission.reset();
    this.lifecycle.beginDispose(START_CANCELLED_MESSAGE);
    this.recovery.cancel();
    this.stopEventStream();
    this.transport.clearPendingAttentionRequests();
    this.transport.abortRequests();
    await this.lifecycle.waitForOperationsSettlement();
    this.setStatus({ state: 'stopped' });
  }

  updateCommand(command: string) {
    this.processManager.updateCommand(command);
  }

  /** Verified same-user local service: The extension may use its files, configuration, and CLI. */
  get hasSharedLocalAccess(): boolean {
    return (
      this.mode === 'local' &&
      this._status.state === 'running' &&
      this.processManager.matchesLocalListener(this.admission.confirmedAccount)
    );
  }

  async localTerminalConnection() {
    if (!this.hasSharedLocalAccess)
      throw new Error('Connect to a verified local OpenCode service first.');
    const url = this.url;
    await this.admission.verify(true, true);
    const password = this.processManager.localServicePassword;
    if (!password || url !== this.url || !this.hasSharedLocalAccess)
      throw new Error('Local OpenCode service changed. Reconnect the extension.');
    return { url, password };
  }

  /**
   * Remote endpoints may be Docker ports or tunnels, even on loopback, so the extension uses only the
   * server API with them. Only a verified local service shares this machine's files.
   */
  get isAttachOnly(): boolean {
    return !this.hasSharedLocalAccess;
  }

  /** Connects again, also when a connection is running, for example after a service restart. */
  restart(): Promise<string> {
    return this.recovery.reconnect();
  }

  getWorkspaceCwd(): string | undefined {
    return this.transport.getWorkspaceDirectory();
  }

  resolveCommand(): string {
    return this.processManager.resolveCommand();
  }

  private throwIfStartCancelled(disposeGeneration: number, signal: AbortSignal) {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(START_CANCELLED_MESSAGE);
    }
    this.lifecycle.throwIfStartCancelled(disposeGeneration, START_CANCELLED_MESSAGE);
  }
}
