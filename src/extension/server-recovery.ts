/* oxlint-disable anti-slop/no-unknown-parameters -- Promise rejection values are untrusted and narrowed for logging. */
import { type ServerStatus } from '../shared/protocol';
import { StartupDeadlineError } from '../shared/startup';
import type { OpenCodeProcess } from './open-code-process';
import { logger } from './logger';
import { RetryableStartupError, START_CANCELLED_MESSAGE } from './server-crash';
import type { ServerLifecycleStateMachine } from './server-lifecycle';
import { ProcessInspectionTimeoutError, ServerNotListeningError } from './process-inspection-error';

type ServerErrorStatus = Extract<ServerStatus, { state: 'error' }>;

/** Time without a connection, from the first failure until one runs again. */
type Outage = {
  startedAt: number;
  disposeGeneration: number;
  /** Failed attempts while loading, before the chat view explains the failure. */
  attempts: number;
  /** Set once the chat view explains the failure instead of showing progress. */
  failure?: ServerErrorStatus;
  /** Registration that recovery last tried, so that unchanged evidence is retried slowly. */
  evidence?: string;
  evidenceAt: number;
};

/** The start currently reporting through `setStatus`. Its errors wait for a recovery decision. */
type StartAttempt = {
  /** Background healing behind a visible explanation, which must not flicker. */
  quiet?: boolean;
  /** The user asked to reconnect, so a running connection is replaced. */
  explicit?: boolean;
  error?: ServerErrorStatus;
};

/** One recovery decision shared by every caller that needs a connection. */
type Supervision = {
  promise: Promise<string>;
  abort: AbortController;
  /** An explicit reconnect that took over, and now also answers the waiting callers. */
  successor?: Promise<string>;
};

/** Failures that can pass on their own. Credentials, versions, and settings need the user. */
function isTransientStartError(error: Error): boolean {
  return (
    error instanceof RetryableStartupError ||
    error instanceof StartupDeadlineError ||
    error instanceof ProcessInspectionTimeoutError ||
    // The server stopped, or was replaced, between two steps of connecting to it.
    error instanceof ServerNotListeningError
  );
}

interface RecoveryHost {
  getStatus(): ServerStatus;
  setStatus(status: ServerStatus): void;
  startOperation(): Promise<string>;
  performReconnect(): Promise<string>;
}

/**
 * Shares one recovery decision between implicit starts, lost connections, and explicit
 * reconnects. The extension never launches OpenCode, so recovery only attaches to a server again.
 */
export class ServerRecovery {
  private static readonly MAX_RETRIES = 3;
  private static readonly MAX_RETRY_DELAY_MS = 30_000;
  /** After this, the chat view explains the failure and healing continues in the background. */
  private static readonly MAX_LOADING_MS = 2 * 60_000;
  /** Reads the service registration or probes the port, so a stopped window can reattach. */
  private static readonly HEAL_CHECK_INTERVAL_MS = 3000;
  private static readonly UNCHANGED_EVIDENCE_RETRY_MS = 10_000;
  private healTimer: ReturnType<typeof setTimeout> | null = null;
  private outage: Outage | null = null;
  private attempt: StartAttempt | null = null;
  private attemptOperation: Promise<unknown> | null = null;
  private explicitOperation: Promise<string> | null = null;
  private supervision: Supervision | null = null;

  constructor(
    private readonly lifecycle: ServerLifecycleStateMachine,
    private readonly processManager: Pick<
      OpenCodeProcess,
      'url' | 'readReplacementEvidence' | 'clearResolvedCommandCache'
    >,
    private readonly host: RecoveryHost
  ) {}

  private get status() {
    return this.host.getStatus();
  }

  get quiet() {
    return this.attempt?.quiet;
  }

  /** Defer an attempt's error until supervision decides whether to retry. */
  deferStatus(s: ServerStatus): boolean {
    if (s.state === 'running' || !this.attempt) return false;
    if (s.state === 'error') {
      this.attempt.error = s;
      return true;
    }
    return !!this.attempt.quiet;
  }

  connected() {
    this.attempt = null;
    this.clearOutage();
  }

  cancel() {
    this.attempt = null;
    this.clearOutage();
    this.supervision?.abort.abort();
  }

  start(): Promise<string> {
    if (this.supervision) return this.supervision.promise;
    if (this.status.state !== 'running') {
      this.clearOutage();
      return this.supervise(this.createOutage(), false);
    }
    return this.host.startOperation();
  }

  reconnect(): Promise<string> {
    if (this.explicitOperation) return this.explicitOperation;
    // Reconnect is how the user says "I just installed it, look again", so the
    // memoized CLI lookup must not survive.
    this.processManager.clearResolvedCommandCache();

    // The user's decision replaces automatic recovery. Callers already waiting
    // for that recovery receive the result of this reconnect.
    const superseded = this.supervision;
    this.supervision = null;
    this.clearOutage();
    const supervision: Supervision = { abort: new AbortController(), promise: Promise.resolve('') };
    supervision.promise = this.runExplicitReconnect(supervision);
    this.supervision = supervision;
    if (superseded) {
      superseded.successor = supervision.promise;
      superseded.abort.abort();
    }
    this.explicitOperation = supervision.promise;
    const finish = () => {
      if (this.supervision === supervision) this.supervision = null;
      if (this.explicitOperation === supervision.promise) this.explicitOperation = null;
    };
    void supervision.promise.then(finish, finish);
    return supervision.promise;
  }

  private async runExplicitReconnect(supervision: Supervision): Promise<string> {
    // A start in flight belongs to the recovery that this reconnect replaces.
    this.lifecycle.cancelStart(START_CANCELLED_MESSAGE);
    const { url, error, status } = await this.runStartAttempt(() => this.host.performReconnect(), {
      explicit: true,
    });
    if (url !== undefined) return url;
    if (supervision.abort.signal.aborted) return this.settleSupersededSupervision(supervision);
    if (this.lifecycle.phase === 'disposing') throw error;
    const outage = this.createOutage();
    if (!isTransientStartError(error)) throw this.failOutage(outage, error, status);
    logger.warn(`OpenCode reconnect failed and will be repeated: ${error.message}`);
    outage.attempts = 1;
    return this.runSupervision(outage, supervision, true);
  }

  /** A lost connection waits for evidence that a server is available again. */
  healLostConnection() {
    if (this.status.state !== 'error') return;
    const outage = this.createOutage();
    outage.failure = this.status;
    this.scheduleHealing(outage);
  }

  private createOutage(): Outage {
    const outage: Outage = {
      startedAt: Date.now(),
      disposeGeneration: this.lifecycle.disposeGeneration,
      attempts: 0,
      evidenceAt: 0,
    };
    this.outage = outage;
    return outage;
  }

  private supervise(outage: Outage, waitFirst: boolean): Promise<string> {
    const supervision: Supervision = { abort: new AbortController(), promise: Promise.resolve('') };
    // The first attempt of an ordinary start begins synchronously, like any direct start.
    supervision.promise = this.runSupervision(outage, supervision, waitFirst);
    this.supervision = supervision;
    const finish = () => {
      if (this.supervision === supervision) this.supervision = null;
    };
    void supervision.promise.then(finish, finish);
    return supervision.promise;
  }

  private async runSupervision(
    outage: Outage,
    supervision: Supervision,
    waitFirst: boolean
  ): Promise<string> {
    const { signal } = supervision.abort;
    let waitBeforeAttempt = waitFirst;
    for (;;) {
      if (waitBeforeAttempt) {
        const delayMs = Math.min(
          1000 * 2 ** Math.max(0, outage.attempts - 1),
          ServerRecovery.MAX_RETRY_DELAY_MS
        );
        logger.info(`Reconnecting to OpenCode in ${delayMs}ms (attempt ${outage.attempts + 1})`);
        await this.waitForTimer(delayMs, signal);
        if (signal.aborted) return this.settleSupersededSupervision(supervision);
        if (this.status.state === 'running') return this.status.url;
        if (!this.isCurrentOutage(outage)) throw new Error(START_CANCELLED_MESSAGE);
      }
      const { url, error, status } = await this.runStartAttempt(
        () => this.host.startOperation(),
        {}
      );
      if (url !== undefined) return url;
      if (signal.aborted) return this.settleSupersededSupervision(supervision);
      if (!this.isCurrentOutage(outage)) throw error;
      if (
        isTransientStartError(error) &&
        outage.attempts < ServerRecovery.MAX_RETRIES &&
        Date.now() - outage.startedAt < ServerRecovery.MAX_LOADING_MS
      ) {
        outage.attempts += 1;
        logger.warn(`OpenCode connection attempt failed and will be repeated: ${error.message}`);
        waitBeforeAttempt = true;
        continue;
      }
      throw this.failOutage(outage, error, status);
    }
  }

  private waitForTimer(delayMs: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, delayMs);
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  private settleSupersededSupervision(supervision: Supervision): Promise<string> {
    return supervision.successor ?? Promise.reject(new Error(START_CANCELLED_MESSAGE));
  }

  private isCurrentOutage(outage: Outage): boolean {
    return (
      this.outage === outage &&
      this.lifecycle.disposeGeneration === outage.disposeGeneration &&
      this.lifecycle.phase !== 'disposing'
    );
  }

  /**
   * Runs one start under its own policy. Lifecycle starts join an operation already in flight,
   * so a new policy must wait for the old operation instead of replacing the rules under it.
   */
  private async runStartAttempt(
    operation: () => Promise<string>,
    options: StartAttempt
  ): Promise<
    | { url: string; error?: undefined; status?: undefined }
    | { url?: undefined; error: Error; status: ServerErrorStatus | undefined }
  > {
    while (this.attemptOperation) await this.attemptOperation;
    if (this.status.state === 'running' && !options.explicit) return { url: this.status.url };
    const attempt: StartAttempt = { ...options };
    this.attempt = attempt;
    const run = (async () => {
      try {
        return { url: await operation() };
      } catch (err) {
        return {
          error: err instanceof Error ? err : new Error(String(err)),
          status: attempt.error,
        };
      } finally {
        if (this.attempt === attempt) this.attempt = null;
      }
    })();
    this.attemptOperation = run;
    try {
      return await run;
    } finally {
      if (this.attemptOperation === run) this.attemptOperation = null;
    }
  }

  get hasReportedError(): boolean {
    return this.attempt ? this.attempt.error !== undefined : this.status.state === 'error';
  }

  get unreachableMessage(): string {
    return `No OpenCode V2 server at ${this.processManager.url}. Start the server or check the forwarded port, then reconnect the extension.`;
  }

  /** Shows the final explanation and keeps healing behind it. Returns the error for callers. */
  private failOutage(outage: Outage, error: Error, status?: ServerErrorStatus): Error {
    if (!this.isCurrentOutage(outage)) return error;
    const failure = status ?? { state: 'error', message: error.message };
    outage.failure = failure;
    this.host.setStatus(failure);
    this.scheduleHealing(outage);
    return error;
  }

  private scheduleHealing(outage: Outage) {
    this.clearHealTimer();
    this.healTimer = setTimeout(() => {
      this.healTimer = null;
      void this.heal(outage).catch((err: unknown) => {
        logger.warn(
          `OpenCode recovery check failed: ${err instanceof Error ? err.message : String(err)}`
        );
        if (this.isCurrentOutage(outage)) this.scheduleHealing(outage);
      });
    }, ServerRecovery.HEAL_CHECK_INTERVAL_MS);
    this.healTimer.unref?.();
  }

  /** Attaches to a server that became available again, for example after a service restart. */
  private async heal(outage: Outage): Promise<void> {
    const isIdle = () =>
      this.isCurrentOutage(outage) && outage.failure !== undefined && !this.supervision;
    if (!isIdle()) return;
    const evidence = (await this.processManager.readReplacementEvidence()) ?? undefined;
    if (!isIdle()) return;
    const now = Date.now();
    const attach =
      evidence !== undefined &&
      (evidence !== outage.evidence ||
        now - outage.evidenceAt >= ServerRecovery.UNCHANGED_EVIDENCE_RETRY_MS);
    if (!attach) return this.scheduleHealing(outage);
    outage.evidence = evidence;
    outage.evidenceAt = now;
    const { url } = await this.runStartAttempt(() => this.host.startOperation(), {
      quiet: true,
    });
    if (url !== undefined) {
      logger.info('OpenCode is available again');
      return;
    }
    if (isIdle()) this.scheduleHealing(outage);
  }

  private clearHealTimer() {
    if (!this.healTimer) return;
    clearTimeout(this.healTimer);
    this.healTimer = null;
  }

  private clearOutage() {
    this.outage = null;
    this.clearHealTimer();
  }
}
