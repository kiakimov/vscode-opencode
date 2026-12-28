/* oxlint-disable anti-slop/no-runtime-typeof -- Persisted mark values are checked before restoring manager state. */
import type { Persistence } from '../shared/persistence';

/** Storage key of the sessions marked as ToDo. */
export const TODO_SESSIONS_KEY = 'opencode.todoSessions';
/** Storage key of the sessions moved to Archive by hand. */
export const ARCHIVED_SESSIONS_KEY = 'opencode.archivedSessions';

/**
 * Sessions the user marked, such as ToDo or moved to Archive. Each mark remembers when it was set
 * so that only prompts sent afterwards clear it.
 */
export class SessionMarkManager {
  private markedAt: Map<string, number>;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly persistence: Persistence,
    private readonly storageKey: string,
    private readonly onChanged?: (sessionIds: string[]) => void,
    private readonly now: () => number = Date.now
  ) {
    const stored = persistence.get<unknown>(storageKey);
    this.markedAt = new Map(
      stored && typeof stored === 'object' && !Array.isArray(stored)
        ? Object.entries(stored).filter(
            (entry): entry is [string, number] =>
              entry[0].length > 0 && typeof entry[1] === 'number' && Number.isFinite(entry[1])
          )
        : []
    );
  }

  list() {
    return [...this.markedAt.keys()];
  }

  async setMarked(sessionID: string, marked: boolean) {
    return this.mutate(() => {
      const next = new Map(this.markedAt);
      if (marked) next.set(sessionID, this.now());
      else next.delete(sessionID);
      return next;
    });
  }

  /**
   * Clears the mark when a prompt created after it was set reaches the session. The check runs in
   * the mutation queue, so a mark still being written is seen too.
   */
  async clearForPrompt(sessionID: string, createdAt: number) {
    return this.mutate(() => {
      const current = this.markedAt.get(sessionID);
      if (current === undefined || createdAt < current) return null;
      const next = new Map(this.markedAt);
      next.delete(sessionID);
      return next;
    });
  }

  async remove(sessionID: string) {
    return this.mutate(() => {
      if (!this.markedAt.has(sessionID)) return null;
      const next = new Map(this.markedAt);
      next.delete(sessionID);
      return next;
    });
  }

  private mutate(update: () => Map<string, number> | null): Promise<string[]> {
    const result = this.mutationQueue.then(async () => {
      const next = update();
      if (!next) return this.list();
      await this.persistence.set(this.storageKey, Object.fromEntries(next));
      this.markedAt = next;
      this.onChanged?.(this.list());
      return this.list();
    });
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}
