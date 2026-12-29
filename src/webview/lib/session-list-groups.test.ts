import { describe, expect, it } from 'vitest';
import type { Session } from '../types';
import { compileTicketPattern, groupSessionRows } from './session-list-groups';

const DAY = 86_400_000;
const NOW = new Date(2026, 11, 29, 12).getTime();

function session(id: string, title: string, updated: number): Session {
  // SAFETY: Grouping reads only the id, title, and time of a session.
  return { id, title, time: { created: updated, updated } } as Session;
}

const summary = (groups: ReturnType<typeof groupSessionRows>) =>
  groups.map((group) => [group.title, group.sessions.map((item) => item.id)]);

describe('groupSessionRows', () => {
  it('lists days newest first and rows inside a day pinned first, then by name', () => {
    const sessions = [
      session('yesterday', 'Yesterday', NOW - DAY),
      session('today-c', 'charlie', NOW - 1_000),
      session('today-a', 'Alpha', NOW - 3_000),
      session('today-pinned', 'zulu', NOW - 2_000),
    ];

    expect(summary(groupSessionRows(sessions, 'day', undefined, NOW, ['today-pinned']))).toEqual([
      ['Today', ['today-pinned', 'today-a', 'today-c']],
      ['2026-12-28', ['yesterday']],
    ]);
  });

  it('lists tickets by key with numbers by value, and sessions without a ticket last', () => {
    const ticket = compileTicketPattern('\\bOPS-\\d+\\b');
    const sessions = [
      session('none', 'Plain work', NOW),
      session('ops-10', 'OPS-10 deploy', NOW - 1_000),
      session('ops-9-b', 'ops-9 second', NOW - 2_000),
      session('ops-9-a', 'OPS-9 first', NOW - 3_000),
    ];

    expect(summary(groupSessionRows(sessions, 'ticket', ticket, NOW))).toEqual([
      ['OPS-9', ['ops-9-a', 'ops-9-b']],
      ['OPS-10', ['ops-10']],
      ['Without ticket', ['none']],
    ]);
  });

  it('orders tickets that collate as equal by their exact key, whatever the input order', () => {
    const ticket = compileTicketPattern('\\bOPS-\\d+\\b');
    const sessions = [
      session('padded', 'OPS-09 padded', NOW),
      session('plain', 'OPS-9 plain', NOW),
    ];

    const keys = (items: Session[]) =>
      groupSessionRows(items, 'ticket', ticket, NOW).map((group) => group.id);
    expect(keys(sessions)).toEqual(['OPS-09', 'OPS-9']);
    expect(keys(sessions.toReversed())).toEqual(['OPS-09', 'OPS-9']);
  });

  it('keeps the group order when a session in a later group becomes active', () => {
    const ticket = compileTicketPattern('\\bOPS-\\d+\\b');
    const sessions = [session('a', 'OPS-1 a', NOW - 2_000), session('b', 'OPS-2 b', NOW - 1_000)];
    const before = summary(groupSessionRows(sessions, 'ticket', ticket, NOW));
    const after = summary(
      groupSessionRows(
        [session('b', 'OPS-2 b', NOW), session('a', 'OPS-1 a', NOW - 5_000)],
        'ticket',
        ticket,
        NOW
      )
    );

    expect(after).toEqual(before);
  });
});
