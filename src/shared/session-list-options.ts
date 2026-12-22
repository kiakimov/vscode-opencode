import { isNumber, isString, type UnknownRecord } from './type-utils';

export const DEFAULT_SESSION_TICKET_PATTERN = '\\b[A-Z][A-Z0-9]*-\\d+\\b';

export type SessionGrouping = 'none' | 'day' | 'ticket';

export function isSessionGrouping(value: unknown): value is SessionGrouping {
  return value === 'none' || value === 'day' || value === 'ticket';
}

export type SessionListOptions = {
  showComposer: boolean;
  /** Replace the age with the context usage percent for active and running sessions. */
  showContextUsageForActiveSessions: boolean;
  grouping: SessionGrouping;
  ticketPattern: string;
  defaultAction: 'editor' | 'sidebar';
  groupsPerPage: number;
};

export function readSessionListOptions(options?: UnknownRecord): SessionListOptions {
  const grouping = options?.grouping;
  const groupsPerPage = options?.groupsPerPage;
  return {
    showComposer: options?.showComposer !== false,
    showContextUsageForActiveSessions: options?.showContextUsageForActiveSessions !== false,
    grouping: isSessionGrouping(grouping) ? grouping : 'none',
    ticketPattern: isString(options?.ticketPattern)
      ? options.ticketPattern
      : DEFAULT_SESSION_TICKET_PATTERN,
    defaultAction: options?.defaultAction === 'sidebar' ? 'sidebar' : 'editor',
    groupsPerPage:
      isNumber(groupsPerPage) &&
      Number.isInteger(groupsPerPage) &&
      groupsPerPage >= 1 &&
      groupsPerPage <= 50
        ? groupsPerPage
        : 10,
  };
}
