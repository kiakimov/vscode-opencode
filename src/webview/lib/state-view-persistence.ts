import type { SelectedModel } from './app-state-types';
import { normalizeWorkspaceIdentity } from '../../shared/workspace-path';
import {
  readLatestActiveSessionId,
  sessionListOwnsComposer,
  setShowSessionPicker,
  state,
} from './app-state';
import { resolveNewChatAgentModel } from './agent-model-selection';
import {
  canBeNewChatDefaultAgent,
  getSelectedModelForSession,
  setSelectedModel,
} from './state-model-selection';
import { STORAGE_KEYS, writeStored } from './state-storage';
import {
  readStoredSelectedModelForWorkspace,
  readStoredString,
  readWebviewInstanceContext,
} from './state-stored-values';

export type LastOpenedView =
  | { type: 'new-session'; directory?: string; timestamp: number }
  | { type: 'sessions-list'; timestamp: number }
  | { type: 'session'; sessionId: string; directory?: string; timestamp: number };

type LastOpenedViewInput =
  | { type: 'new-session'; directory?: string }
  | { type: 'sessions-list' }
  | { type: 'session'; sessionId: string; directory?: string };

export function setPersistentShowSessionPicker(value: boolean, draftDirectory?: string) {
  setShowSessionPicker(value);
  if (value) {
    // A covered list keeps the visible chat's composer and its model.
    if (sessionListOwnsComposer()) restoreSelectedModelForComposer(null);
    persistLastOpenedView({ type: 'sessions-list' });
    return;
  }
  // Opening a session and closing the list happen in one tick.
  const activeSessionId = readLatestActiveSessionId();
  restoreSelectedModelForComposer(activeSessionId);
  persistLastOpenedView(
    activeSessionId
      ? {
          type: 'session',
          sessionId: activeSessionId,
          directory: state.sessions.find((session) => session.id === activeSessionId)?.directory,
        }
      : { type: 'new-session', directory: draftDirectory }
  );
}

export function getEffectiveComposerSessionId(): string | null {
  return sessionListOwnsComposer() ? null : state.activeSessionId;
}

export function restoreSelectedModelForComposer(
  sessionId: string | null,
  newChatAgent = state.selectedAgent
) {
  const model =
    (sessionId ? getSelectedModelForSession(sessionId) : resolveNewChatAgentModel(newChatAgent)) ??
    getPersistedSelectedModel();
  setSelectedModel(model, { persistGlobal: false, composerSessionId: sessionId });
}

/** Applies the new-chat agent's model once agents or providers finish loading. */
export function syncNewChatComposerAgentModel() {
  if (getEffectiveComposerSessionId()) return;
  const model = resolveNewChatAgentModel(state.selectedAgent);
  if (model) setSelectedModel(model, { persistGlobal: false, composerSessionId: null });
}

export function persistActiveSessionId(id: string | null) {
  writeStored(viewStorageKey(STORAGE_KEYS.lastActiveSessionId), id);
}

function viewStorageKey(key: string): string {
  // Editor tabs have their own route. Only the main chat follows the selected folder.
  if (readWebviewInstanceContext()?.surface === 'editor') return key;
  const workspaceIdentity = normalizeWorkspaceIdentity(state.editorContext.workspacePath);
  return workspaceIdentity ? `${key}:${workspaceIdentity}` : key;
}

export function persistLastOpenedView(view: LastOpenedViewInput, now = Date.now()) {
  const key = viewStorageKey(STORAGE_KEYS.lastOpenedView);
  const stored = { ...view, timestamp: now };
  writeStored(key, stored);
}

export function getPersistedSelectedModel(): SelectedModel | null {
  return readStoredSelectedModelForWorkspace(state.editorContext.workspacePath);
}

export function getPersistedSelectedAgent(): string | null {
  const agent = readStoredString(STORAGE_KEYS.selectedAgent);
  // Earlier versions also saved Ask and Plan.
  return agent && canBeNewChatDefaultAgent(agent) ? agent : null;
}
