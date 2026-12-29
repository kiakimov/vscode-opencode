import { expect, it } from 'vitest';
import {
  sortSessionsByActivity,
  sortSessionsByUpdated,
  sortSessionsForDisplay,
} from './session-order';

const NOW = 10_000_000_000;

/** Sessions whose `time` getter counts reads, like tracked store proxies. */
function countedSessions(count: number) {
  let reads = 0;
  const sessions = Array.from({ length: count }, (_, index) => {
    const time = { created: NOW - index * 7_919, updated: NOW - ((index * 104_729) % 900_000_000) };
    return {
      id: `s-${index}`,
      title: `Session ${(index * 7_919) % 1000}`,
      get time() {
        reads += 1;
        return time;
      },
    };
  });
  return { sessions, reads: () => reads };
}

function named(id: string, title: string, created: number, updated = created) {
  return { id, title, time: { created, updated } };
}

const ids = (sessions: readonly { id: string }[]) => sessions.map((session) => session.id);

it('reads each session time once per sort', () => {
  const activity = countedSessions(1000);
  sortSessionsByActivity(activity.sessions, NOW);
  const display = countedSessions(1000);
  sortSessionsForDisplay(display.sessions, ids(display.sessions.slice(0, 20)));
  const updated = countedSessions(1000);
  sortSessionsByUpdated(updated.sessions);

  // Baseline with comparator sorts: 3,880 and 3,840 reads for the same 1,000 sessions.
  expect(activity.reads()).toBe(1000);
  expect(display.reads()).toBe(1000);
  expect(updated.reads()).toBe(1000);
});

it('orders activity by age bucket, then newer creation', () => {
  const minute = 60_000;
  const sessions = [
    { id: 'old', time: { created: 1, updated: NOW - 3 * 24 * 60 * minute } },
    { id: 'same-bucket-older', time: { created: 10, updated: NOW - 30_000 } },
    { id: 'same-bucket-newer', time: { created: 20, updated: NOW - 10_000 } },
    { id: 'hour', time: { created: 30, updated: NOW - 2 * 60 * minute } },
  ];

  expect(ids(sortSessionsByActivity(sessions, NOW))).toEqual([
    'same-bucket-newer',
    'same-bucket-older',
    'hour',
    'old',
  ]);
});

it('puts pinned sessions first and sorts both parts by displayed name', () => {
  const sessions = [
    named('beta', 'beta', 1),
    named('pinned-zeta', 'Zeta', 2),
    named('alpha', 'Alpha', 3),
    named('pinned-gamma', 'gamma', 4),
    named('ticket-10', 'PROJ-10 fix', 5),
    named('ticket-9', 'PROJ-9 fix', 6),
  ];

  expect(ids(sortSessionsForDisplay(sessions, ['pinned-zeta', 'pinned-gamma']))).toEqual([
    'pinned-gamma',
    'pinned-zeta',
    'alpha',
    'beta',
    'ticket-9',
    'ticket-10',
  ]);
});

it('sorts placeholder titles by the name a row shows, then newer creation and id', () => {
  const sessions = [
    named('untitled', '', 1),
    named('generated-older', 'New session - 2026-04-22T17:00:10.819Z', 2),
    named('generated-newer', 'New session', 3),
    named('same-b', 'Same', 4),
    named('same-a', 'Same', 4),
  ];

  expect(ids(sortSessionsForDisplay(sessions, []))).toEqual([
    'generated-newer',
    'generated-older',
    'same-a',
    'same-b',
    'untitled',
  ]);
});

it('keeps the display order when activity changes', () => {
  const sessions = [named('b', 'b', 1, NOW - 10_000), named('a', 'a', 2, NOW - 20_000)];
  const before = ids(sortSessionsForDisplay(sessions, []));
  const after = ids(
    sortSessionsForDisplay(
      sessions.map((session) => ({ ...session, time: { ...session.time, updated: NOW } })),
      []
    )
  );

  expect(before).toEqual(['a', 'b']);
  expect(after).toEqual(before);
});

it('sorts by newest update, then by id, as the extension pages sessions', () => {
  const sessions = [
    named('older', 'z', 1, 100),
    named('tie-b', 'y', 2, 200),
    named('newest', 'x', 3, 300),
    named('tie-a', 'w', 4, 200),
  ];

  expect(ids(sortSessionsByUpdated(sessions))).toEqual(['newest', 'tie-a', 'tie-b', 'older']);
});
