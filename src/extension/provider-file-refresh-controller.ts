/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- Provider file and event payloads are decoded at this controller boundary. */
/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: Provider records are asserted only after event and file schema checks. */
import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname } from 'path';
import * as vscode from 'vscode';
import type { OpenCodeModelRouting, OpenCodeModelRoute } from '../shared/opencode-types';
import type { Persistence } from '../shared/persistence';
import type { ServerStatus } from '../shared/protocol';
import { logger } from './logger';
import { getOpenCodeConfigPaths } from './open-code-process';
import type { OpenCodeServer } from './server';

type ProviderFileStats = {
  size: number;
  mtimeMs: number;
  ino: number;
  isFile(): boolean;
};

export type ProviderSignatureFileSystem = {
  stat(path: string): PromiseLike<ProviderFileStats>;
  readFile(path: string, signal: AbortSignal): PromiseLike<Uint8Array>;
};

export const nodeProviderSignatureFileSystem: ProviderSignatureFileSystem = {
  stat,
  readFile: (path, signal) => readFile(path, { signal }),
};

type ProviderFileRefreshDependencies = {
  server: Pick<OpenCodeServer, 'status' | 'request' | 'countBlockingSessions' | 'on' | 'off'> &
    Partial<Pick<OpenCodeServer, 'isAttachOnly'>>;
  persistence: Pick<Persistence, 'get' | 'set' | 'remove'>;
  clearProviderLimitCache(): void;
  postRefresh(options?: { revalidateAuth: true }): void;
  postPendingStatus(pending: boolean): void;
  getWorkspaceDirectories(): readonly string[];
};

type PendingRefreshScope = 'workspace' | 'global';
type PersistedPendingRefreshState =
  | { version: 1; revalidateAuth: boolean }
  | { version: 2; scope: PendingRefreshScope; revalidateAuth: boolean }
  | {
      version: 3;
      scope: PendingRefreshScope;
      revalidateAuth: boolean;
      source: 'auth' | 'config';
    }
  | {
      version: 4;
      scope: PendingRefreshScope;
      revalidateAuth: boolean;
      source: 'auth' | 'config';
      workspaceDirectories: string[];
    };

export class ProviderFileRefreshController {
  private static readonly PENDING_STATE_KEY = 'opencode.providerRefresh.pending';
  private static readonly RETRY_MS = 1_000;
  private static readonly BUSY_RETRY_MAX_MS = 30_000;
  private static readonly MAX_RETRIES = 5;
  private static readonly SIGNATURE_MAX_BYTES = 1024 * 1024;
  private static readonly SIGNATURE_TIMEOUT_MS = 1_000;

  private configWatchers: vscode.FileSystemWatcher[] = [];
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private busyRetryMs = ProviderFileRefreshController.RETRY_MS;
  private refreshGeneration = 0;
  private observedFilesSignature: string | null = null;
  private pendingScope: PendingRefreshScope | null = null;
  private readonly pendingWorkspaceDirectories = new Set<string>();
  private readonly workspaceRoutingBaselines = new Map<string, OpenCodeModelRouting>();
  private workspaceRoutingBaseline: OpenCodeModelRouting | null = null;
  private pendingStatusPosted = false;
  private invalidationInFlight = false;
  private pendingRevision = 0;
  private persistenceOperation: Promise<void> = Promise.resolve();
  private pendingReason = 'pending provider refresh';
  private disposed = false;
  /** The view wants observation; it starts once a verified local service shares this machine. */
  private requestedActive = false;
  private readonly handleServerStatus = (status: ServerStatus) => {
    const observing = this.configWatchers.length > 0;
    if (!this.disposed && observing !== this.shouldObserve) this.applyActive();
    if (
      status.state !== 'running' ||
      !this.pendingScope ||
      this.invalidationInFlight ||
      this.refreshTimer
    ) {
      return;
    }
    void this.maybeInvalidate(this.refreshGeneration, 0);
  };

  constructor(
    private readonly dependencies: ProviderFileRefreshDependencies,
    private readonly fileSystem: ProviderSignatureFileSystem = nodeProviderSignatureFileSystem
  ) {
    const pendingState = dependencies.persistence.get<unknown>(
      ProviderFileRefreshController.PENDING_STATE_KEY
    );
    if (
      isPersistedPendingState(pendingState) &&
      ('source' in pendingState ? pendingState.source === 'config' : !pendingState.revalidateAuth)
    ) {
      this.pendingScope = pendingState.version === 1 ? 'global' : pendingState.scope;
      this.pendingRevision = 1;
      if (pendingState.version === 4) {
        for (const directory of pendingState.workspaceDirectories) {
          this.pendingWorkspaceDirectories.add(directory);
        }
      }
    }
    dependencies.server.on('status', this.handleServerStatus);
  }

  async initializeSignature() {
    if (this.dependencies.server.isAttachOnly) return;
    const generation = this.refreshGeneration;
    const signature = await this.readFilesSignature();
    if (
      this.disposed ||
      generation !== this.refreshGeneration ||
      this.observedFilesSignature !== null
    ) {
      return;
    }
    this.observedFilesSignature = signature;
  }

  setActive(active: boolean) {
    this.requestedActive = active;
    this.applyActive();
  }

  private get shouldObserve() {
    return this.requestedActive && !this.dependencies.server.isAttachOnly;
  }

  private applyActive() {
    if (this.shouldObserve) {
      if (this.configWatchers.length > 0) return;
      const generation = ++this.refreshGeneration;
      this.configWatchers = getOpenCodeConfigPaths().map((path) => this.createFileWatcher(path));
      void this.activate(generation).catch((err) => {
        logger.warn(
          `Failed to activate provider file observation: ${err instanceof Error ? err.message : String(err)}`
        );
      });
      return;
    }

    this.disposeFileWatchers();
  }

  beginDispose() {
    this.disposed = true;
    this.refreshGeneration += 1;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  dispose() {
    this.beginDispose();
    this.dependencies.server.off('status', this.handleServerStatus);
    this.disposeFileWatchers();
  }

  postStatus() {
    // A running remote connection never reloads; the request waits for a local connection.
    const remote =
      this.dependencies.server.status.state === 'running' && this.dependencies.server.isAttachOnly;
    const pending = this.pendingScope !== null && !remote;
    this.pendingStatusPosted = pending;
    this.dependencies.postPendingStatus(pending);
  }

  async retryPendingRefresh() {
    if (this.disposed || !this.pendingScope) return;
    const generation = ++this.refreshGeneration;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.busyRetryMs = ProviderFileRefreshController.RETRY_MS;
    await this.maybeInvalidate(generation, 0);
  }

  async refreshWorkspaceState(
    previousRouting?: OpenCodeModelRouting,
    currentRouting?: OpenCodeModelRouting,
    directory?: string
  ) {
    if (this.disposed) return;
    this.dependencies.clearProviderLimitCache();
    const directoryBaseline = directory ? this.workspaceRoutingBaselines.get(directory) : undefined;
    if (
      directory &&
      directoryBaseline &&
      currentRouting &&
      areOpenCodeRoutesEqual(directoryBaseline, currentRouting)
    ) {
      const generation = ++this.refreshGeneration;
      this.pendingWorkspaceDirectories.delete(directory);
      this.workspaceRoutingBaselines.delete(directory);
      if (this.pendingScope === 'workspace' && this.pendingWorkspaceDirectories.size === 0) {
        await this.cancelWorkspaceRefresh();
      } else if (this.pendingScope === 'workspace') {
        await this.markRefreshPending('workspace');
      }
      if (this.disposed || generation !== this.refreshGeneration) return;
      this.dependencies.postRefresh();
      if (this.pendingScope) await this.maybeInvalidate(generation, 0);
      return;
    }
    if (
      directory &&
      previousRouting &&
      currentRouting &&
      areOpenCodeRoutesEqual(previousRouting, currentRouting)
    ) {
      this.dependencies.postRefresh();
      return;
    }
    const generation = ++this.refreshGeneration;
    if (
      !directory &&
      previousRouting &&
      currentRouting &&
      ((!this.pendingScope && areOpenCodeRoutesEqual(previousRouting, currentRouting)) ||
        (this.pendingScope === 'workspace' &&
          this.workspaceRoutingBaseline &&
          areOpenCodeRoutesEqual(this.workspaceRoutingBaseline, currentRouting)))
    ) {
      await this.cancelWorkspaceRefresh();
      if (this.disposed || generation !== this.refreshGeneration) return;
      this.dependencies.postRefresh();
      return;
    }
    if (!this.pendingScope && previousRouting) {
      this.workspaceRoutingBaseline = previousRouting;
    }
    if (directory) {
      if (previousRouting && !this.workspaceRoutingBaselines.has(directory)) {
        this.workspaceRoutingBaselines.set(directory, previousRouting);
      }
      this.pendingWorkspaceDirectories.add(directory);
    }
    this.pendingReason = 'workspace model routing changed';
    await this.markRefreshPending('workspace');
    if (this.disposed || generation !== this.refreshGeneration) return;
    this.dependencies.postRefresh();
    await this.maybeInvalidate(generation, 0);
  }

  /**
   * Refreshes provider state. The extension's own configuration change (`requireSignatureChange` false)
   * also reloads the shared service. A watcher-observed edit only refreshes the UI; it continues
   * a reload the extension already requested but never widens or starts one.
   */
  async refreshState(generation = ++this.refreshGeneration, requireSignatureChange = false) {
    if (this.disposed || generation !== this.refreshGeneration) return;
    if (!requireSignatureChange) {
      // Record the reload before any await, so the watcher event of this same write cannot
      // supersede it while the signature is read.
      this.pendingReason = 'OpenCode configuration changed';
      await this.markRefreshPending('global');
      if (this.disposed || generation !== this.refreshGeneration) return;
    }
    const signature = await this.readFilesSignature();
    if (this.disposed || generation !== this.refreshGeneration) return;
    const changed = signature !== this.observedFilesSignature;
    if (changed || !requireSignatureChange) {
      const changedFiles = describeChangedProviderFiles(this.observedFilesSignature, signature);
      this.dependencies.clearProviderLimitCache();
      this.observedFilesSignature = signature;
      if (requireSignatureChange)
        logger.info(`OpenCode provider files changed (${changedFiles}); refreshing provider state`);
      else if (changed) this.pendingReason = `${changedFiles} changed`;
      this.dependencies.postRefresh();
    }
    if (this.pendingScope) await this.maybeInvalidate(generation, 0);
  }

  async readFilesSignature() {
    if (this.dependencies.server.isAttachOnly) return '';
    const signatures = await Promise.all(
      getOpenCodeConfigPaths().map(async (path) => {
        try {
          const stats = await this.withSignatureTimeout(this.fileSystem.stat(path));
          if (!stats.isFile()) return `${path}:ignored`;
          if (stats.size > ProviderFileRefreshController.SIGNATURE_MAX_BYTES) {
            return `${path}:oversized:size=${stats.size}:mtime=${stats.mtimeMs}:ino=${stats.ino}`;
          }

          const content = await this.withSignatureTimeout(
            this.fileSystem.readFile(
              path,
              AbortSignal.timeout(ProviderFileRefreshController.SIGNATURE_TIMEOUT_MS)
            )
          );
          if (content.byteLength > ProviderFileRefreshController.SIGNATURE_MAX_BYTES) {
            return `${path}:oversized:size=${content.byteLength}:mtime=${stats.mtimeMs}:ino=${stats.ino}`;
          }
          const digest = createHash('sha256').update(content).digest('hex');
          return `${path}:${digest}`;
        } catch (err) {
          const code =
            err && typeof err === 'object' && 'code' in err ? String(err.code) : 'unavailable';
          return `${path}:${code === 'ENOENT' ? 'missing' : 'unavailable'}`;
        }
      })
    );
    return signatures.join('|');
  }

  private createFileWatcher(path: string) {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(dirname(path)), basename(path))
    );
    watcher.onDidCreate(() => this.scheduleRefresh());
    watcher.onDidChange(() => this.scheduleRefresh());
    watcher.onDidDelete(() => this.scheduleRefresh());
    return watcher;
  }

  private disposeFileWatchers() {
    this.refreshGeneration += 1;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    for (const watcher of this.configWatchers) watcher.dispose();
    this.configWatchers = [];
  }

  private scheduleRefresh() {
    const generation = ++this.refreshGeneration;
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshState(generation, true).catch((err) => {
        logger.warn(
          `Failed to refresh provider file state: ${err instanceof Error ? err.message : String(err)}`
        );
      });
    }, 250);
  }

  private async activate(generation: number) {
    const signature = await this.readFilesSignature();
    if (this.disposed || generation !== this.refreshGeneration) return;

    if (this.observedFilesSignature !== null && signature !== this.observedFilesSignature)
      this.dependencies.clearProviderLimitCache();
    this.observedFilesSignature = signature;
    this.dependencies.postRefresh();
    if (this.pendingScope) {
      await this.maybeInvalidate(generation, 0);
    }
  }

  private async maybeInvalidate(generation: number, retryCount: number) {
    const pendingScope = this.pendingScope;
    if (
      this.disposed ||
      generation !== this.refreshGeneration ||
      !pendingScope ||
      this.invalidationInFlight
    ) {
      return;
    }
    if (this.dependencies.server.status.state === 'starting') {
      this.scheduleInvalidationRetry(generation, retryCount, false);
      return;
    }
    if (this.dependencies.server.status.state !== 'running') {
      return;
    }
    // Only a running remote connection is known to be attach-only; it cannot reload the service.
    if (this.dependencies.server.isAttachOnly) {
      this.pendingStatusPosted = false;
      this.dependencies.postPendingStatus(false);
      return;
    }

    this.invalidationInFlight = true;
    try {
      const idleDirectories =
        pendingScope === 'workspace'
          ? [...this.pendingWorkspaceDirectories]
          : [...new Set(this.dependencies.getWorkspaceDirectories().filter(Boolean))];
      const idleResults = await Promise.all([
        ...(pendingScope === 'global' ? [this.isServerGloballyIdle()] : []),
        ...(idleDirectories.length > 0
          ? idleDirectories.map((directory) => this.isServerIdle(directory))
          : [this.isServerIdle()]),
      ]);
      const idle = idleResults.includes(false) ? false : idleResults.includes(null) ? null : true;
      if (this.disposed || generation !== this.refreshGeneration) return;
      if (idle === false) {
        this.postPendingStatus();
        const delay = this.busyRetryMs;
        this.busyRetryMs = Math.min(delay * 2, ProviderFileRefreshController.BUSY_RETRY_MAX_MS);
        this.scheduleInvalidationRetry(generation, retryCount, false, delay);
        return;
      }
      if (idle === null) {
        this.scheduleInvalidationRetry(generation, retryCount);
        return;
      }

      const pendingRevision = this.pendingRevision;
      if (pendingScope === 'workspace') {
        const directories = [...this.pendingWorkspaceDirectories];
        logger.info(`Reloading OpenCode workspace provider state (${this.pendingReason})`);
        if (directories.length === 0) {
          await this.dependencies.server.request('POST', '/instance/dispose');
        } else {
          await Promise.all(
            directories.map((directory) =>
              this.dependencies.server.request('POST', '/instance/dispose', undefined, {
                directory,
              })
            )
          );
        }
      } else {
        logger.info(`Reloading OpenCode provider state (${this.pendingReason})`);
        await this.dependencies.server.request('POST', '/global/dispose');
      }
      this.busyRetryMs = ProviderFileRefreshController.RETRY_MS;
      if (pendingRevision === this.pendingRevision) {
        this.pendingScope = null;
        this.pendingReason = 'pending provider refresh';
        this.pendingWorkspaceDirectories.clear();
        this.workspaceRoutingBaselines.clear();
        await this.clearPersistedPendingState();
        if (
          !this.disposed &&
          pendingRevision === this.pendingRevision &&
          this.pendingStatusPosted
        ) {
          this.pendingStatusPosted = false;
          this.dependencies.postPendingStatus(false);
        }
      }
      if (this.disposed || generation !== this.refreshGeneration) return;
      this.dependencies.clearProviderLimitCache();
      this.dependencies.postRefresh();
    } catch (err) {
      if (this.disposed || generation !== this.refreshGeneration) return;
      logger.warn(
        `Provider refresh invalidation failed: ${err instanceof Error ? err.message : String(err)}`
      );
      this.scheduleInvalidationRetry(generation, retryCount);
    } finally {
      this.invalidationInFlight = false;
      if (
        !this.disposed &&
        this.pendingScope &&
        !this.refreshTimer &&
        generation !== this.refreshGeneration
      ) {
        void this.maybeInvalidate(this.refreshGeneration, 0);
      }
    }
  }

  private async isServerIdle(directory?: string): Promise<boolean | null> {
    try {
      const request = (path: string) =>
        directory
          ? this.dependencies.server.request('GET', path, undefined, { directory })
          : this.dependencies.server.request('GET', path);
      const [statuses, questions, permissions] = await Promise.all([
        request('/session/status'),
        request('/question'),
        request('/permission'),
      ]);
      if (!statuses || typeof statuses !== 'object' || Array.isArray(statuses)) {
        throw new Error('OpenCode returned an invalid session status response');
      }
      if (!Array.isArray(questions)) {
        throw new Error('OpenCode returned an invalid pending question response');
      }
      if (!Array.isArray(permissions)) {
        throw new Error('OpenCode returned an invalid pending permission response');
      }
      for (const value of Object.values(statuses)) {
        if (!value || typeof value !== 'object') continue;
        const type = (value as Record<string, unknown>).type;
        if (type === 'busy' || type === 'retry') return false;
      }
      return questions.length === 0 && permissions.length === 0;
    } catch (err) {
      logger.warn(
        `Provider refresh idle check failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private async isServerGloballyIdle(): Promise<boolean | null> {
    try {
      return (await this.dependencies.server.countBlockingSessions()) === 0;
    } catch (err) {
      logger.warn(
        `Provider refresh global idle check failed: ${err instanceof Error ? err.message : String(err)}`
      );
      return null;
    }
  }

  private scheduleInvalidationRetry(
    generation: number,
    retryCount: number,
    bounded = true,
    delay = ProviderFileRefreshController.RETRY_MS
  ) {
    if (
      this.disposed ||
      generation !== this.refreshGeneration ||
      !this.pendingScope ||
      this.configWatchers.length === 0
    ) {
      return;
    }
    const slowRetry = bounded && retryCount >= ProviderFileRefreshController.MAX_RETRIES;
    if (slowRetry && retryCount === ProviderFileRefreshController.MAX_RETRIES) {
      logger.info('Provider refresh remains pending; continuing recovery checks every 30 seconds');
    }
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(
      () => {
        this.refreshTimer = null;
        void this.maybeInvalidate(generation, bounded ? retryCount + 1 : 0);
      },
      slowRetry ? ProviderFileRefreshController.BUSY_RETRY_MAX_MS : delay
    );
  }

  private postPendingStatus() {
    if (this.pendingStatusPosted) return;
    this.pendingStatusPosted = true;
    this.dependencies.postPendingStatus(true);
  }

  private async markRefreshPending(scope: PendingRefreshScope) {
    this.busyRetryMs = ProviderFileRefreshController.RETRY_MS;
    this.pendingRevision += 1;
    if (!this.pendingScope || scope === 'global') {
      this.pendingScope = scope;
    }
    if (scope === 'global') {
      this.workspaceRoutingBaseline = null;
      this.workspaceRoutingBaselines.clear();
    }
    try {
      const common = {
        scope: this.pendingScope,
        revalidateAuth: false,
        source: 'config' as const,
      };
      const state =
        this.pendingWorkspaceDirectories.size > 0
          ? {
              version: 4,
              ...common,
              workspaceDirectories: [...this.pendingWorkspaceDirectories],
            }
          : { version: 3, ...common };
      await this.persist(() =>
        this.dependencies.persistence.set(ProviderFileRefreshController.PENDING_STATE_KEY, state)
      );
    } catch (err) {
      logger.warn(
        `Failed to persist provider refresh state: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async clearPersistedPendingState() {
    try {
      await this.persist(() =>
        this.dependencies.persistence.remove(ProviderFileRefreshController.PENDING_STATE_KEY)
      );
    } catch (err) {
      logger.warn(
        `Failed to clear provider refresh state: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async persist(operation: () => void | PromiseLike<void>) {
    const pending = this.persistenceOperation.then(operation);
    this.persistenceOperation = pending.catch(() => undefined);
    await pending;
  }

  private async cancelWorkspaceRefresh() {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    const wasPending = this.pendingScope === 'workspace';
    if (wasPending) {
      this.pendingScope = null;
      this.pendingWorkspaceDirectories.clear();
      this.workspaceRoutingBaselines.clear();
      await this.clearPersistedPendingState();
    }
    this.workspaceRoutingBaseline = null;
    if (wasPending && this.pendingStatusPosted) {
      this.pendingStatusPosted = false;
      this.dependencies.postPendingStatus(false);
    }
  }

  private async withSignatureTimeout<T>(operation: PromiseLike<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('Provider signature read timed out')),
        ProviderFileRefreshController.SIGNATURE_TIMEOUT_MS
      );
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function areOpenCodeRoutesEqual(left: OpenCodeModelRouting, right: OpenCodeModelRouting) {
  if (!areModelRoutesEqual(left.smallModel, right.smallModel)) return false;
  const agentNames = new Set([...Object.keys(left.agentModels), ...Object.keys(right.agentModels)]);
  for (const name of agentNames) {
    if (!areModelRoutesEqual(left.agentModels[name] || null, right.agentModels[name] || null)) {
      return false;
    }
  }
  return true;
}

function areModelRoutesEqual(left: OpenCodeModelRoute | null, right: OpenCodeModelRoute | null) {
  return left?.providerID === right?.providerID && left?.modelID === right?.modelID;
}

function isPersistedPendingState(value: unknown): value is PersistedPendingRefreshState {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (record.version === 1) return typeof record.revalidateAuth === 'boolean';
  if (
    record.version === 2 &&
    (record.scope === 'workspace' || record.scope === 'global') &&
    typeof record.revalidateAuth === 'boolean'
  ) {
    return true;
  }
  return (
    (record.version === 3 || record.version === 4) &&
    (record.scope === 'workspace' || record.scope === 'global') &&
    typeof record.revalidateAuth === 'boolean' &&
    (record.source === 'auth' || record.source === 'config') &&
    (record.version !== 4 ||
      (Array.isArray(record.workspaceDirectories) &&
        record.workspaceDirectories.every((directory) => typeof directory === 'string')))
  );
}

/** Names the provider files whose content differs between two observed signatures. */
function describeChangedProviderFiles(previous: string | null, next: string): string {
  if (previous === null) return 'provider files';
  const paths = getOpenCodeConfigPaths();
  const before = previous.split('|');
  const after = next.split('|');
  const changed = paths
    .filter((_path, index) => before[index] !== after[index])
    .map((path) => basename(path));
  return changed.length > 0 ? changed.join(', ') : 'provider files';
}
