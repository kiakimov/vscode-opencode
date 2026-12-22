import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  asRecord,
  compareVersions,
  extractVersion,
  findSseChunkBoundary,
  getString,
  normalizeRunningStatus,
} from './server-utils';

describe('server utils', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('normalizes running status', () => {
    expect(
      normalizeRunningStatus(
        { state: 'running', url: 'http://127.0.0.1:4096' },
        { state: 'stopped' }
      )
    ).toEqual({
      state: 'running',
      url: 'http://127.0.0.1:4096',
      eventStream: 'degraded',
    });

    // A running update without stream state keeps the previous one, or assumes degraded.
    expect(
      normalizeRunningStatus(
        { state: 'running', url: 'http://127.0.0.1:4096' },
        { state: 'running', url: 'http://127.0.0.1:4096', eventStream: 'degraded' }
      )
    ).toEqual({
      state: 'running',
      url: 'http://127.0.0.1:4096',
      eventStream: 'degraded',
    });
    expect(
      normalizeRunningStatus(
        { state: 'running', url: 'http://127.0.0.1:4096' },
        { state: 'running', url: 'http://127.0.0.1:4096', eventStream: 'healthy' }
      )
    ).toEqual({
      state: 'running',
      url: 'http://127.0.0.1:4096',
      eventStream: 'healthy',
    });
    expect(
      normalizeRunningStatus(
        { state: 'running', url: 'http://127.0.0.1:4096' },
        { state: 'running', url: 'http://127.0.0.1:4096' }
      )
    ).toEqual({
      state: 'running',
      url: 'http://127.0.0.1:4096',
      eventStream: 'degraded',
    });
  });

  it('finds SSE chunk boundaries and compares versions', () => {
    expect(findSseChunkBoundary('data: one\n\ndata: two', 0)).toEqual({ index: 9, length: 2 });
    expect(findSseChunkBoundary('data: one\r\n\r\n', 0)).toEqual({ index: 9, length: 4 });
    expect(findSseChunkBoundary('data: one', 0)).toBeNull();

    expect(extractVersion('opencode 1.2.3')).toBe('1.2.3');
    expect(extractVersion('opencode version 1.2.3-beta.1+cli.42\n')).toBe('1.2.3-beta.1+cli.42');
    expect(extractVersion('missing')).toBeNull();
    expect(compareVersions('1.2.3', '1.2.2')).toBeGreaterThan(0);
    expect(compareVersions('1.2.0', '1.2')).toBe(0);
    expect(compareVersions('1.2.0', '1.3.0')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta', '1.2.3-beta.1')).toBeLessThan(0);
    expect(compareVersions('1.2.3-beta.1', '1.2.3-rc.2')).toBeLessThan(0);
    expect(compareVersions('1.2.3-rc.2', '1.2.3')).toBeLessThan(0);
    expect(compareVersions('1.2.3', '1.2.3+build.7')).toBe(0);
    expect(compareVersions('1.2.3-beta.1+build.1', '1.2.3-beta.1+build.2')).toBe(0);
    expect(compareVersions('1.2.9007199254740993', '1.2.9007199254740992')).toBeGreaterThan(0);
    expect(
      compareVersions('1.2.3-beta.9007199254740993', '1.2.3-beta.9007199254740992')
    ).toBeGreaterThan(0);
  });

  it('coerces records and strings', () => {
    expect(asRecord({ ok: true })).toEqual({ ok: true });
    expect(asRecord(null)).toBeNull();
    expect(getString('value')).toBe('value');
    expect(getString(1)).toBeUndefined();
  });
});
