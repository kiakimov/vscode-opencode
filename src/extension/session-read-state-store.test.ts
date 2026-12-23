/* oxlint-disable anti-slop/no-module-mocking -- The storage tests run outside the VS Code extension host. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { Persistence } from '../shared/persistence';
import { SessionReadStateStore } from './session-read-state-store';

vi.mock('./logger', () => ({ logger: { warn: vi.fn() } }));

function storage() {
  const values = new Map<string, unknown>();
  const persistence: Persistence = {
    // SAFETY: This in-memory fixture stores the values supplied by Persistence callers.
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: vi.fn(<T>(key: string, value: T) => {
      values.set(key, value);
    }),
    remove: (key: string) => {
      values.delete(key);
    },
  };
  return { persistence, values };
}

describe('SessionReadStateStore', () => {
  it('keeps the previous read markers available without overwriting a damaged file', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'opencode-seen-'));
    try {
      const file = join(directory, 'session-read-state.json');
      await writeFile(file, '{');
      const { persistence, values } = storage();
      values.set('opencode.sessionReadState', { old: 5 });
      const store = new SessionReadStateStore(persistence, directory);
      expect(store.list()).toEqual({ old: 5 });
      await expect(store.set('new', 8)).rejects.toThrow();
      expect(await readFile(file, 'utf8')).toBe('{');
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
  it('merges parallel batches across independent hosts and restores the maximum on restart', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'opencode-seen-'));
    try {
      const a = new SessionReadStateStore(storage().persistence, directory);
      const b = new SessionReadStateStore(storage().persistence, directory);
      await Promise.all([
        a.setMany([
          { sessionId: 'first', seenAt: 1 },
          { sessionId: 'shared', seenAt: 10 },
        ]),
        b.setMany([
          { sessionId: 'second', seenAt: 2 },
          { sessionId: 'shared', seenAt: 5 },
        ]),
      ]);
      const restored = new SessionReadStateStore(storage().persistence, directory);
      const first = restored.list();
      expect(first).toEqual({
        first: 1,
        second: 2,
        shared: 10,
      });
      expect(restored.list()).toBe(first);
      await b.set('first', 3);
      expect(restored.list().first).toBe(3);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes a thousand read markers once', async () => {
    const { persistence } = storage();
    const store = new SessionReadStateStore(persistence);
    await store.setMany(
      Array.from({ length: 1000 }, (_, i) => ({ sessionId: `session-${i}`, seenAt: i }))
    );
    expect(persistence.set).toHaveBeenCalledOnce();
    expect(Object.keys(store.list())).toHaveLength(1000);
  });

  it('shares read timestamps across folder and workspace instances without regressing imported markers', async () => {
    const { persistence } = storage();
    const folder = new SessionReadStateStore(persistence);
    const workspace = new SessionReadStateStore(persistence);
    await folder.set('project-chat', 200);
    expect(workspace.list()).toEqual({ 'project-chat': 200 });
    await workspace.set('project-chat', 100);
    await workspace.set('second-folder-chat', 300);
    await folder.set('project-chat', 400);
    expect(new SessionReadStateStore(persistence).list()).toEqual({
      'project-chat': 400,
      'second-folder-chat': 300,
    });
  });

  it('validates saved timestamps and continues after a failed write', async () => {
    const { persistence, values } = storage();
    values.set('opencode.sessionReadState', {
      valid: 0,
      negative: -1,
      invalid: '100',
      infinite: Infinity,
    });
    const store = new SessionReadStateStore(persistence);
    expect(store.list()).toEqual({ valid: 0 });
    vi.mocked(persistence.set).mockImplementationOnce(() => {
      throw new Error('write failed');
    });
    await expect(store.set('chat', 100)).rejects.toThrow('write failed');
    await store.set('chat', 200);
    await store.dispose();
    expect(store.list()).toEqual({ valid: 0, chat: 200 });
  });
});
