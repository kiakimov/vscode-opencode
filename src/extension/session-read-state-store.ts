/* oxlint-disable anti-slop/no-runtime-typeof -- Persisted read timestamps require runtime validation. */
import { randomUUID } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Persistence } from '../shared/persistence';
import type { SessionReadMarker } from '../shared/protocol';
import { asRecord, type UnknownRecord } from '../shared/type-utils';
import { acquireFileLock } from './file-lock';
import { logger } from './logger';

const SESSION_READ_STATE_KEY = 'opencode.sessionReadState';
const writes = new WeakMap<Persistence, Promise<void>>();

export class SessionReadStateStore {
  private readonly file?: string;
  private snapshot?: { revision: string; markers: Readonly<Record<string, number>> };

  constructor(
    private readonly persistence: Persistence,
    directory?: string
  ) {
    if (directory) this.file = join(directory, 'session-read-state.json');
  }

  list() {
    try {
      if (!this.file) return this.read();
      // The tray polls this on status changes. A rename publishes a new file identity.
      const info = statSync(this.file, { bigint: true, throwIfNoEntry: false });
      if (!info) return this.read();
      const revision = `${info.ino}:${info.ctimeNs}:${info.size}`;
      if (this.snapshot?.revision !== revision) {
        this.snapshot = { revision, markers: Object.freeze(this.read(this.file)) };
      }
      return this.snapshot.markers;
    } catch (error) {
      // A damaged marker file must not prevent the chat from opening.
      logger.warn(
        `Failed to load shared read markers: ${error instanceof Error ? error.message : String(error)}`
      );
      return this.read();
    }
  }

  private read(file?: string) {
    const markers: Record<string, number> = Object.create(null);
    const merge = (stored: UnknownRecord) => {
      for (const [sessionId, value] of Object.entries(stored)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          markers[sessionId] = Math.max(markers[sessionId] ?? 0, value);
        }
      }
    };
    merge(asRecord(this.persistence.get<unknown>(SESSION_READ_STATE_KEY)) ?? {});
    if (file) {
      try {
        const shared = asRecord(JSON.parse(readFileSync(file, 'utf8')));
        if (!shared) throw new Error('Invalid session read state');
        merge(shared);
      } catch (error) {
        if (asRecord(error)?.code !== 'ENOENT') throw error;
      }
    }
    return markers;
  }

  set(sessionId: string, seenAt: number): Promise<void> {
    return this.setMany([{ sessionId, seenAt }]);
  }

  setMany(updates: readonly SessionReadMarker[]): Promise<void> {
    const result = (writes.get(this.persistence) ?? Promise.resolve()).then(() =>
      this.save(updates)
    );
    writes.set(
      this.persistence,
      result.catch(() => undefined)
    );
    return result;
  }

  private async save(updates: readonly SessionReadMarker[]) {
    // Memento snapshots can be stale across extension hosts. Read the shared file under the lock.
    const release = this.file ? await acquireFileLock(`${this.file}.lock`) : undefined;
    try {
      const markers = this.read(this.file);
      let changed = false;
      for (const { sessionId, seenAt } of updates) {
        if ((markers[sessionId] ?? -1) >= seenAt) continue;
        markers[sessionId] = seenAt;
        changed = true;
      }
      if (!changed) return;
      if (!this.file) {
        await this.persistence.set(SESSION_READ_STATE_KEY, markers);
        return;
      }
      const temporary = `${this.file}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, JSON.stringify(markers), { mode: 0o600, flag: 'wx' });
        await rename(temporary, this.file);
        this.snapshot = undefined;
      } finally {
        await rm(temporary, { force: true });
      }
    } finally {
      await release?.();
    }
  }

  dispose(): Promise<void> {
    return writes.get(this.persistence) ?? Promise.resolve();
  }
}
