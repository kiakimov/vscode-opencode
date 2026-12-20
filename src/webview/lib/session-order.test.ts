import { expect, it } from 'vitest';
import { sortSessionsByActivity, sortSessionsForDisplay } from './session-order';

const NOW = 10_000_000_000;

/** Sessions whose `time` getter counts reads, like tracked store proxies. */
function countedSessions(count: number) {
  let reads = 0;
  const sessions = Array.from({ length: count }, (_, index) => {
    const time = { created: NOW - index * 7_919, updated: NOW - ((index * 104_729) % 900_000_000) };
    return {
      id: `s-${index}`,
      get time() {
        reads += 1;
        return time;
      },
    };
  });
  return { sessions, reads: () => reads };
}

it('reads each session time once per sort', () => {
  const activity = countedSessions(1000);
  sortSessionsByActivity(activity.sessions, NOW);
  const display = countedSessions(1000);
  sortSessionsForDisplay(
    display.sessions,
    NOW,
    display.sessions.slice(0, 20).map((session) => session.id)
  );

  // Baseline with comparator sorts: 3,880 and 3,840 reads for the same 1,000 sessions.
  expect(activity.reads()).toBe(1000);
  expect(display.reads()).toBe(1000);
});

it('orders by age bucket, then newer creation, and puts pinned sessions first in pin order', () => {
  const minute = 60_000;
  const sessions = [
    { id: 'old', time: { created: 1, updated: NOW - 3 * 24 * 60 * minute } },
    { id: 'same-bucket-older', time: { created: 10, updated: NOW - 30_000 } },
    { id: 'same-bucket-newer', time: { created: 20, updated: NOW - 10_000 } },
    { id: 'hour', time: { created: 30, updated: NOW - 2 * 60 * minute } },
  ];

  expect(sortSessionsByActivity(sessions, NOW).map((session) => session.id)).toEqual([
    'same-bucket-newer',
    'same-bucket-older',
    'hour',
    'old',
  ]);
  expect(
    sortSessionsForDisplay(sessions, NOW, ['old', 'hour']).map((session) => session.id)
  ).toEqual(['old', 'hour', 'same-bucket-newer', 'same-bucket-older']);
  expect(
    sortSessionsByActivity(sessions, NOW, (session) =>
      session.id === 'old' ? { created: 1, updated: NOW } : session.time
    ).map((session) => session.id)
  ).toEqual(['same-bucket-newer', 'same-bucket-older', 'old', 'hour']);
});
