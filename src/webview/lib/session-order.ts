import { normalizeSessionTitle } from '../../shared/session-title';
import type { Session } from '../types';

type NamedSession = Pick<Session, 'id' | 'title' | 'time'>;

// Case-insensitive, with numbers compared by value, so `PROJ-9` comes before `PROJ-10`.
const titleCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function getUpdateAgeBucket(timestamp: number, now: number): number {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 60) return minutes;

  const hours = Math.floor(minutes / 60);
  if (hours < 24) return 60 + hours;

  const days = Math.floor(hours / 24);
  if (days < 7) return 84 + days;

  return 91 + Math.floor(days / 7);
}

function compareIds(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Compares names as shown in rows, so the order matches what the list displays. */
export function compareSessionTitles(left: string, right: string) {
  return titleCollator.compare(left, right);
}

/**
 * Sorts by activity: newer age buckets first, then newer creation. Keys are read once per
 * session, because store proxies make every comparison-time read tracked work.
 */
export function sortSessionsByActivity<T extends Pick<Session, 'time'>>(
  sessions: readonly T[],
  now: number
): T[] {
  return sessions
    .map((session) => {
      const time = session.time;
      return { session, bucket: getUpdateAgeBucket(time.updated, now), created: time.created };
    })
    .toSorted((left, right) => left.bucket - right.bucket || right.created - left.created)
    .map(({ session }) => session);
}

/**
 * Sorts pinned sessions first, then the rest, each by displayed name. Activity and status never
 * move a row; equal names fall back to newer creation, then id.
 */
export function sortSessionsForDisplay<T extends NamedSession>(
  sessions: readonly T[],
  pinnedSessionIds: readonly string[]
): T[] {
  const pinned = new Set(pinnedSessionIds);
  return sessions
    .map((session) => ({
      session,
      id: session.id,
      pinned: pinned.has(session.id),
      title: normalizeSessionTitle(session.title) || 'Untitled',
      created: session.time.created,
    }))
    .toSorted(
      (left, right) =>
        Number(right.pinned) - Number(left.pinned) ||
        compareSessionTitles(left.title, right.title) ||
        right.created - left.created ||
        compareIds(left.id, right.id)
    )
    .map(({ session }) => session);
}

/**
 * Sorts newest update first, then by id, in the order the extension pages sessions after merging
 * workspace roots. Loading another page then appends rows instead of inserting them between loaded
 * ones.
 */
export function sortSessionsByUpdated<T extends Pick<Session, 'id' | 'time'>>(
  sessions: readonly T[]
): T[] {
  return sessions
    .map((session) => ({ session, id: session.id, updated: session.time.updated }))
    .toSorted((left, right) => right.updated - left.updated || left.id.localeCompare(right.id))
    .map(({ session }) => session);
}
