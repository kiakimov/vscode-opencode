import type { Session } from '../types';

function dayKey(timestamp: number) {
  const date = new Date(timestamp);
  return [
    String(date.getFullYear()).padStart(4, '0'),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
}

export function groupSessionRows(
  sessions: readonly Session[],
  grouping: 'day' | 'ticket',
  ticket: RegExp | undefined,
  now: number
) {
  const today = dayKey(now);
  const groups = new Map<string, { id: string; title: string; sessions: Session[] }>();

  for (const session of sessions.toSorted((a, b) => b.time.updated - a.time.updated)) {
    const updated = session.time.updated;
    const key =
      grouping === 'day' ? dayKey(updated) : ticket?.exec(session.title)?.[0].toUpperCase() || '';
    let group = groups.get(key);
    if (!group) {
      const title = grouping === 'day' && key === today ? 'Today' : key || 'Without ticket';
      group = { id: key, title, sessions: [] };
      groups.set(key, group);
    }
    group.sessions.push(session);
  }
  return [...groups.values()];
}

export function compileTicketPattern(pattern: string): RegExp | undefined {
  if (!pattern.trim()) return undefined;
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return undefined;
  }
}
