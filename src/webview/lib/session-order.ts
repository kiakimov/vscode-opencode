import type { Session } from '../types';

type SessionTime = Pick<Session['time'], 'created' | 'updated'>;

function getUpdateAgeBucket(timestamp: number, now: number): number {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 60) return minutes;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return 60 + hours;

  const days = Math.floor(hours / 24);
  if (days < 7) return 84 + days;

  return 91 + Math.floor(days / 7);
}

/**
 * Sorts by activity: newer age buckets first, then newer creation. Keys are read once per
 * session, because store proxies make every comparison-time read tracked work.
 */
export function sortSessionsByActivity<T extends Pick<Session, 'time'>>(
  sessions: readonly T[],
  now: number,
  activity: (session: T) => SessionTime = (session) => session.time
): T[] {
  return sessions
    .map((session) => {
      const time = activity(session);
      return { session, bucket: getUpdateAgeBucket(time.updated, now), created: time.created };
    })
    .toSorted((left, right) => left.bucket - right.bucket || right.created - left.created)
    .map(({ session }) => session);
}

/** Sorts pinned sessions first in pin order, then the rest by activity. */
export function sortSessionsForDisplay<T extends Pick<Session, 'id' | 'time'>>(
  sessions: readonly T[],
  now: number,
  pinnedSessionIds: readonly string[]
): T[] {
  const pinIndexes = new Map(pinnedSessionIds.map((id, index) => [id, index]));
  return sessions
    .map((session) => {
      const time = session.time;
      return {
        session,
        pin: pinIndexes.get(session.id) ?? Number.POSITIVE_INFINITY,
        bucket: getUpdateAgeBucket(time.updated, now),
        created: time.created,
      };
    })
    .toSorted(
      (left, right) =>
        (left.pin === right.pin ? 0 : left.pin < right.pin ? -1 : 1) ||
        left.bucket - right.bucket ||
        right.created - left.created
    )
    .map(({ session }) => session);
}
