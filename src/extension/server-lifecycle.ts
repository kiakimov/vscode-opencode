/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: The start promise type is selected by the caller that created it. */
export type ServerLifecyclePhase = 'idle' | 'starting' | 'disposing';

type LifecycleOperation = {
  promise: Promise<unknown>;
  controller: AbortController;
};

/** Serializes connection starts and cancels them when the window disconnects. */
export class ServerLifecycleStateMachine {
  private _phase: ServerLifecyclePhase = 'idle';
  private _disposeGeneration = 0;
  private startOperation: LifecycleOperation | null = null;

  get phase(): ServerLifecyclePhase {
    return this._phase;
  }

  get isDisposing(): boolean {
    return this._phase === 'disposing';
  }

  get disposeGeneration(): number {
    return this._disposeGeneration;
  }

  beginStart(): number {
    if (this._phase !== 'disposing') this._phase = 'starting';
    return this._disposeGeneration;
  }

  beginDispose(cancellationMessage: string): number {
    this._phase = 'disposing';
    this._disposeGeneration += 1;
    this.abortOperation(this.startOperation, cancellationMessage);
    return this._disposeGeneration;
  }

  /** Cancels a start whose caller was replaced, without invalidating a running connection. */
  cancelStart(cancellationMessage: string) {
    this.abortOperation(this.startOperation, cancellationMessage);
  }

  setStartPromise<T>(factory: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.startOperation) return this.startOperation.promise as Promise<T>;

    const controller = new AbortController();
    let operation: Promise<T>;
    try {
      operation = factory(controller.signal);
    } catch (err) {
      operation = Promise.reject(err);
    }
    const trackedOperation = { promise: operation, controller };
    this.startOperation = trackedOperation;
    void operation.then(
      () => this.finishStart(trackedOperation),
      () => this.finishStart(trackedOperation)
    );
    return operation;
  }

  async waitForOperationsSettlement(): Promise<void> {
    const operation = this.startOperation;
    if (!operation) return;
    try {
      await operation.promise;
    } catch {
      // Cancellation callers only need the underlying operation to stop.
    }
  }

  private finishStart(operation: LifecycleOperation) {
    if (this.startOperation === operation) this.startOperation = null;
    if (this._phase === 'starting') this._phase = 'idle';
  }

  isCurrentGeneration(disposeGeneration: number): boolean {
    return this._phase !== 'disposing' && this._disposeGeneration === disposeGeneration;
  }

  throwIfStartCancelled(disposeGeneration: number, message: string) {
    if (!this.isCurrentGeneration(disposeGeneration)) throw new Error(message);
  }

  private abortOperation(operation: LifecycleOperation | null, message: string) {
    if (operation && !operation.controller.signal.aborted) {
      operation.controller.abort(new Error(message));
    }
  }
}
