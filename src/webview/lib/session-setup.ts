import { flush } from 'solid-js';
import type { ChatModelSelection, SessionSetupRequest } from '../../shared/protocol';
import type { SessionSetupGuide } from '../../shared/session-setup';
import { postMessage } from './bridge';
import { readWebviewInstanceContext } from './state-stored-values';
import { getBuildAgentName } from '../hooks/routing-state';
import type { SendMessageOptions } from '../hooks/runtime/open-code-runtime-instance';
import { sendMessage } from '../hooks/useOpenCode';
import { setNewChatDraftSetup, startNewChatDraft } from './new-chat-draft';
import { setShowMcpSettings, setShowSkillSettings, state } from './state';

const DEFAULT_REQUESTS: Record<SessionSetupGuide['kind'], string> = {
  mcp: 'Help me install a new MCP server.',
  skill: 'Help me install a new skill.',
};

/**
 * Starts a new chat with the selected model whose system context asks the agent to walk the
 * user through installing an MCP server or skill in the given scope.
 */
export async function startSetupSession(
  guide: SessionSetupGuide,
  request: string,
  model?: ChatModelSelection
): Promise<boolean> {
  // A new draft follows the default agent's model, so keep the one selected now.
  const selectedModel = model
    ? { ...model }
    : state.selectedModel
      ? { ...state.selectedModel }
      : null;
  setShowMcpSettings(false);
  setShowSkillSettings(false);
  // The sidebar is the session list, so the installation chat starts in its own editor tab.
  if (readWebviewInstanceContext()?.surface !== 'editor') {
    const payload: SessionSetupRequest = { guide, request };
    if (selectedModel) payload.model = selectedModel;
    return postMessage({ type: 'chat/new-setup', payload });
  }
  startNewChatDraft();
  // Commit the draft before sending: session creation compares the active session it reads
  // now with the one after the server responds, and opens the new chat only if they match.
  flush();
  setNewChatDraftSetup(guide);
  try {
    const options: SendMessageOptions = {
      targetSessionId: null,
      omitContext: true,
      preserveComposer: true,
    };
    // Installing edits config files, which needs an agent that can write.
    const agent = getBuildAgentName(state.agents);
    if (agent) options.agent = agent;
    if (selectedModel) options.selectedModel = selectedModel;
    return await sendMessage(request.trim() || DEFAULT_REQUESTS[guide.kind], options);
  } finally {
    setNewChatDraftSetup(null);
  }
}
