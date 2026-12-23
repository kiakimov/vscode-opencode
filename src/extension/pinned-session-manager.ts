/* oxlint-disable anti-slop/no-runtime-typeof -- Persisted pin values are checked before restoring manager state. */
import type { Persistence } from '../shared/persistence';

const PINNED_SESSION_IDS_KEY = 'opencode.pinnedSessionIds';

export class PinnedSessionManager {
  private ids: string[];
  /** Sessions the connected server does not have; kept in storage for other servers. */
  private hidden = new Set<string>();
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly persistence: Persistence,
    private readonly onChanged?: (sessionIds: string[]) => void,
    private readonly storageKey = PINNED_SESSION_IDS_KEY
  ) {
    const stored = persistence.get<unknown>(storageKey);
    this.ids = Array.isArray(stored)
      ? [...new Set(stored.filter((id): id is string => typeof id === 'string' && id.length > 0))]
      : [];
  }

  list() {
    return this.ids.filter((id) => !this.hidden.has(id));
  }

  /** Every stored session, including hidden ones. */
  listStored() {
    return [...this.ids];
  }

  /** Replaces the hidden sessions without changing what is stored. */
  setHidden(sessionIDs: readonly string[]) {
    const next = new Set(sessionIDs);
    if (next.size === this.hidden.size && [...next].every((id) => this.hidden.has(id))) return;
    this.hidden = next;
    this.onChanged?.(this.list());
  }

  async setPinned(sessionID: string, pinned: boolean) {
    return this.mutate(async () => {
      if (!pinned && !this.ids.includes(sessionID)) return this.list();
      const next = this.ids.filter((id) => id !== sessionID);
      if (pinned) next.unshift(sessionID);
      await this.persistence.set(this.storageKey, next);
      this.ids = next;
      this.onChanged?.(this.list());
      return this.list();
    });
  }

  /** Removes sessions in one write; a no-op when none of them is listed. */
  async remove(sessionIDs: readonly string[]) {
    return this.mutate(async () => {
      const removed = new Set(sessionIDs);
      const next = this.ids.filter((id) => !removed.has(id));
      if (next.length === this.ids.length) return this.list();
      await this.persistence.set(this.storageKey, next);
      this.ids = next;
      this.onChanged?.(this.list());
      return this.list();
    });
  }

  /** Adds a session at the top unless it is listed already; never reorders the list. */
  async pinIfAbsent(sessionID: string) {
    return this.mutate(async () => {
      if (this.ids.includes(sessionID)) return this.list();
      const next = [sessionID, ...this.ids];
      await this.persistence.set(this.storageKey, next);
      this.ids = next;
      this.onChanged?.(this.list());
      return this.list();
    });
  }

  async reorder(sourceSessionID: string, targetSessionID: string) {
    return this.mutate(async () => {
      if (sourceSessionID === targetSessionID) return this.list();
      const sourceIndex = this.ids.indexOf(sourceSessionID);
      const targetIndex = this.ids.indexOf(targetSessionID);
      if (sourceIndex < 0 || targetIndex < 0) throw new Error('Pinned session not found');

      const next = [...this.ids];
      const [sourceID] = next.splice(sourceIndex, 1);
      next.splice(targetIndex, 0, sourceID!);
      await this.persistence.set(this.storageKey, next);
      this.ids = next;
      this.onChanged?.(this.list());
      return this.list();
    });
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}
