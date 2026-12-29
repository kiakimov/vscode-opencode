import type { Session } from '../types';
import { compareSessionTitles, sortSessionsForDisplay } from './session-order';

function dayKey(timestamp: number) {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

/**
 * Groups rows by update day, newest day first, or by ticket key, with sessions without a ticket
 * last. Rows inside a group follow the list order: pinned first, then by name.
 */
export function groupSessionRows(
  sessions: readonly Session[],
  grouping: 'day' | 'ticket',
  ticket: RegExp | undefined,
  now: number,
  pinnedSessionIds: readonly string[] = []
) {
  const today = dayKey(now);
  const groups = new Map<string, { id: string; title: string; sessions: Session[] }>();

  // Sorting once keeps every group in list order when sessions are split by key.
  for (const session of sortSessionsForDisplay(sessions, pinnedSessionIds)) {
    const key =
      grouping === 'day'
        ? dayKey(session.time.updated)
        : ticket?.exec(session.title)?.[0].toUpperCase() || '';
    let group = groups.get(key);
    if (!group) {
      const title = grouping === 'day' && key === today ? 'Today' : key || 'Without ticket';
      group = { id: key, title, sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }

  const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  return [...groups.values()].toSorted((left, right) => {
    // Day keys are zero-padded dates, so string order is date order.
    if (grouping === 'day') return compareKeys(right.id, left.id);
    if (!left.id || !right.id) return Number(!left.id) - Number(!right.id);
    // Keys such as OPS-9 and OPS-09 collate as equal; the exact key keeps their order fixed.
    return compareSessionTitles(left.id, right.id) || compareKeys(left.id, right.id);
  });
}

export function compileTicketPattern(pattern: string): RegExp | undefined {
  if (!pattern.trim()) return undefined;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return undefined;
  }
}
