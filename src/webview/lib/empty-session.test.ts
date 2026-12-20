import { describe, expect, it } from 'vitest';
import type { Session } from '../types';
import { isEmptySession, shouldHideEmptySessionFromList } from './empty-session';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 'sess-1',
    projectID: 'proj-1',
    directory: '/tmp',
    title: 'New Chat',
    version: '1',
    time: { created: 1000, updated: 1000 },
    ...overrides,
  };
}

const options = {
  isQueued: () => false,
  isAwaitingInput: () => false,
  isRunning: () => false,
  needsAttention: () => false,
  isFailed: () => false,
};

describe('isEmptySession', () => {
  it('returns true when created === updated', () => {
    expect(isEmptySession(makeSession({ time: { created: 1000, updated: 1000 } }))).toBe(true);
  });

  it('returns false when created !== updated', () => {
    expect(isEmptySession(makeSession({ time: { created: 1000, updated: 2000 } }))).toBe(false);
  });
});

describe('shouldHideEmptySessionFromList', () => {
  it('returns true for fresh empty sessions', () => {
    const now = Date.now();
    const session = makeSession({ time: { created: now, updated: now } });
    expect(shouldHideEmptySessionFromList(session, options)).toBe(true);
  });

  it('returns false for non-empty sessions', () => {
    const session = makeSession({ time: { created: 1000, updated: 2000 } });
    expect(shouldHideEmptySessionFromList(session, options)).toBe(false);
  });

  it('does not hide a named fork whose cloned history preserves equal timestamps', () => {
    const session = makeSession({ title: 'VFZ test golden-fork' });
    expect(shouldHideEmptySessionFromList(session, options)).toBe(false);
  });

  it.each([
    { preserve: true },
    { isQueued: () => true },
    { isAwaitingInput: () => true },
    { isRunning: () => true },
    { needsAttention: () => true },
    { isFailed: () => true },
    { statusType: 'busy' },
    { statusType: 'retry' },
  ])('keeps a placeholder visible for %o', (overrides) => {
    expect(shouldHideEmptySessionFromList(makeSession(), { ...options, ...overrides })).toBe(false);
  });
});
