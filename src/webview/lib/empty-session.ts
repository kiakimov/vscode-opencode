import { isPlaceholderSessionTitle } from '../../shared/session-title';
import type { Session } from '../types';

type EmptySessionStateOptions = {
  isQueued: (sessionId: string) => boolean;
  isAwaitingInput: (sessionId: string) => boolean;
  isRunning: (sessionId: string) => boolean;
  needsAttention: (sessionId: string) => boolean;
  isFailed: (sessionId: string) => boolean;
  preserve?: boolean;
  statusType?: string;
};

// Another tab may already have messages. Local timestamps are only a display hint.
export function isEmptySession(session: Session) {
  return session.time.created === session.time.updated;
}

export function shouldHideEmptySessionFromList(
  session: Session,
  options: EmptySessionStateOptions
) {
  if (!isEmptySession(session) || !isPlaceholderSessionTitle(session.title)) return false;
  if (options.preserve) return false;
  if (options.isQueued(session.id)) return false;
  if (options.isAwaitingInput(session.id)) return false;
  if (options.isRunning(session.id)) return false;
  if (options.needsAttention(session.id)) return false;
  if (options.isFailed(session.id)) return false;
  return options.statusType !== 'busy' && options.statusType !== 'retry';
}
