import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_ARCHIVE_AFTER_DAYS, readSessionListOptions } from './session-list-options';

describe('readSessionListOptions', () => {
  it.each([1, 2, 365])('keeps an archive period of %i days', (archiveAfterDays) => {
    expect(readSessionListOptions({ archiveAfterDays }).archiveAfterDays).toBe(archiveAfterDays);
  });

  it.each([undefined, 0, 366, 1.5, -1, '3'])(
    'uses the default archive period for %j',
    (archiveAfterDays) => {
      expect(readSessionListOptions({ archiveAfterDays }).archiveAfterDays).toBe(
        DEFAULT_SESSION_ARCHIVE_AFTER_DAYS
      );
    }
  );

  it('defaults to two days and opens rows in editor tabs', () => {
    expect(readSessionListOptions()).toMatchObject({
      archiveAfterDays: 2,
      defaultAction: 'editor',
    });
  });
});
