import { isNumber, isString, type UnknownRecord } from './type-utils';

export const DEFAULT_SESSION_TICKET_PATTERN = '\\b[A-Z][A-Z0-9]*-\\d+\\b';
export const DEFAULT_SESSION_ARCHIVE_AFTER_DAYS = 2;
const MAX_SESSION_ARCHIVE_AFTER_DAYS = 365;

export type SessionGrouping = 'none' | 'day' | 'ticket';

export function isSessionGrouping(value: unknown): value is SessionGrouping {
  return value === 'none' || value === 'day' || value === 'ticket';
}

export type SessionListOptions = {
  /** Replace the age with the context usage percent for active and running sessions. */
  showContextUsageForActiveSessions: boolean;
  grouping: SessionGrouping;
  ticketPattern: string;
  /**
   * The extension always opens rows in editor tabs. Only the e2e harness, which renders the
   * sidebar chat without an editor host, still opens rows in place with `sidebar`.
   */
  defaultAction: 'editor' | 'sidebar';
  groupsPerPage: number;
  /** Days without updates after which an ordinary session moves to the Archive section. */
  archiveAfterDays: number;
};

export function readSessionListOptions(options?: UnknownRecord): SessionListOptions {
  const grouping = options?.grouping;
  const groupsPerPage = options?.groupsPerPage;
  const archiveAfterDays = options?.archiveAfterDays;
  return {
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
    archiveAfterDays:
      isNumber(archiveAfterDays) &&
      Number.isInteger(archiveAfterDays) &&
      archiveAfterDays >= 1 &&
      archiveAfterDays <= MAX_SESSION_ARCHIVE_AFTER_DAYS
        ? archiveAfterDays
        : DEFAULT_SESSION_ARCHIVE_AFTER_DAYS,
  };
}
