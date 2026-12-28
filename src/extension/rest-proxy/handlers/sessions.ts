import type { RestProxyCallbacks } from '../types';
import type { SessionCatalog } from '../session-catalog';
import {
  parseRecycleBinRequest,
  parsePermanentDeleteRequest,
  parsePinRequest,
  parseTodoRequest,
  parseArchiveRequest,
  parseWorkingSessionRequest,
  parseReorderPinRequest,
  parsePlanOpenRequest,
  openPlanDocument,
} from '../request-parsers';
import type { RouteContext, RouteHandler } from '../request-context';
import { isSessionNotFoundError } from '../session-utils';
export function matchSessionChanges(
  { payload, method, requestGeneration, explicitWorkspaceDirectory }: RouteContext,
  callbacks: Pick<
    RestProxyCallbacks,
    | 'postApiResponse'
    | 'pinnedSessions'
    | 'todoSessions'
    | 'archivedSessions'
    | 'workingSessions'
    | 'closeSessionEditors'
  >,
  catalog: Pick<
    SessionCatalog,
    | 'handleRecycleBinRequest'
    | 'deleteSessionPermanently'
    | 'assertSessionInWorkspace'
    | 'getCurrentWorkspacePath'
    | 'requireAuthorizedSessionDirectory'
    | 'isSessionMissingOnServer'
  >
): RouteHandler | undefined {
  const recycleBinRequest = parseRecycleBinRequest(method, payload.path);
  if (recycleBinRequest)
    return async () => {
      const data = await catalog.handleRecycleBinRequest(recycleBinRequest);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const permanentDeleteRequest = parsePermanentDeleteRequest(method, payload.path);
  if (permanentDeleteRequest)
    return async () => {
      const data = await catalog.deleteSessionPermanently(
        permanentDeleteRequest.sessionID,
        explicitWorkspaceDirectory ?? undefined
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const pinRequest = parsePinRequest(method, payload.path, payload.body);
  if (pinRequest)
    return async () => {
      await catalog.assertSessionInWorkspace(
        pinRequest.sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      const data = await callbacks.pinnedSessions.setPinned(
        pinRequest.sessionID,
        pinRequest.pinned
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const todoRequest = parseTodoRequest(method, payload.path, payload.body);
  if (todoRequest)
    return async () => {
      await catalog.assertSessionInWorkspace(
        todoRequest.sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      const data = await callbacks.todoSessions.setMarked(todoRequest.sessionID, todoRequest.todo);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const archiveRequest = parseArchiveRequest(method, payload.path, payload.body);
  if (archiveRequest)
    return async () => {
      await catalog.assertSessionInWorkspace(
        archiveRequest.sessionID,
        explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
        explicitWorkspaceDirectory ?? undefined
      );
      await callbacks.archivedSessions.setMarked(archiveRequest.sessionID, archiveRequest.archived);
      // Archive acts like Close session: the session leaves the Active list and its chat closes,
      // in a regular or the single chat tab. An archived session closes even if Active fails.
      if (archiveRequest.archived) {
        try {
          await callbacks.workingSessions.setPinned(archiveRequest.sessionID, false);
        } finally {
          callbacks.closeSessionEditors?.([archiveRequest.sessionID]);
        }
      }
      // A prompt can clear the mark while Active is written, so answer with the current marks.
      const data = callbacks.archivedSessions.list();
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const reorderPinRequest = parseReorderPinRequest(method, payload.path, payload.body);
  const workingRequest = parseWorkingSessionRequest(method, payload.path, payload.body);
  if (workingRequest)
    return async () => {
      try {
        await catalog.assertSessionInWorkspace(
          workingRequest.sessionID,
          explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath(),
          explicitWorkspaceDirectory ?? undefined
        );
      } catch (error) {
        // Closing a session the server lost only drops it from the Active list. Its other saved
        // state stays, because another server may still have it. A 404 for a session in another
        // folder is not a loss, so the server must confirm it.
        if (
          workingRequest.active ||
          !isSessionNotFoundError(error) ||
          !(await catalog.isSessionMissingOnServer(workingRequest.sessionID))
        )
          throw error;
      }
      const data = await callbacks.workingSessions.setPinned(
        workingRequest.sessionID,
        workingRequest.active
      );
      if (!workingRequest.active) callbacks.closeSessionEditors?.([workingRequest.sessionID]);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  if (reorderPinRequest)
    return async () => {
      const workspaceDirectory = explicitWorkspaceDirectory ?? catalog.getCurrentWorkspacePath();
      const targetWorkspaceDirectory = reorderPinRequest.targetDirectory
        ? catalog.requireAuthorizedSessionDirectory(
            reorderPinRequest.targetSessionID,
            reorderPinRequest.targetDirectory
          )
        : workspaceDirectory;
      await catalog.assertSessionInWorkspace(
        reorderPinRequest.sourceSessionID,
        workspaceDirectory,
        explicitWorkspaceDirectory ?? undefined
      );
      await catalog.assertSessionInWorkspace(
        reorderPinRequest.targetSessionID,
        targetWorkspaceDirectory,
        targetWorkspaceDirectory
      );
      const data = await callbacks.pinnedSessions.reorder(
        reorderPinRequest.sourceSessionID,
        reorderPinRequest.targetSessionID
      );
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  const planOpenRequest = parsePlanOpenRequest(method, payload.path, payload.body);
  if (planOpenRequest)
    return async () => {
      const data = await openPlanDocument(planOpenRequest.content);
      callbacks.postApiResponse(requestGeneration, { id: payload.id, data });
    };

  return undefined;
}
