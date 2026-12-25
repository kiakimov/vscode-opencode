import { createSignal } from 'solid-js';
import { state } from './state';
import { ralphStore } from './stores/ralph-store';

type DirectSessionReturn = {
  sessionId: string;
  returnSessionId: string;
};

const [directSessionReturn, setDirectSessionReturn] = createSignal<DirectSessionReturn | null>(
  null
);

export function rememberDirectSessionReturn(sessionId: string, returnSessionId: string): void {
  setDirectSessionReturn(sessionId === returnSessionId ? null : { sessionId, returnSessionId });
}

export function getDirectSessionReturnId(sessionId: string | null): string | null {
  const target = directSessionReturn();
  return target?.sessionId === sessionId ? target.returnSessionId : null;
}

export function clearDirectSessionReturn(): void {
  setDirectSessionReturn(null);
}

export function clearDirectSessionReturnUnless(sessionId: string | null): void {
  setDirectSessionReturn((current) => (current?.sessionId === sessionId ? current : null));
}

/**
 * Whether Escape in an editor chat returns from this session: after a jump, from a Ralph
 * iteration, or from a sub-agent. Matches the targets of the chat's return-to-parent action.
 */
export function hasSessionReturnTarget(sessionId: string | null): boolean {
  if (!sessionId) return false;
  if (getDirectSessionReturnId(sessionId)) return true;
  const ralphParentId = ralphStore.findManagerSessionIdForChild(sessionId);
  if (ralphParentId && ralphParentId !== sessionId) return true;
  return !!state.sessions.find((session) => session.id === sessionId)?.parentID;
}
