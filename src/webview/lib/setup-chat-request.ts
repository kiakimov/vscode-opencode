import { createSignal } from 'solid-js';
import type { SessionSetupRequest } from '../../shared/protocol';

// The session list asks the host for an editor tab, which starts the installation chat.
// The chat shell clears the request once it starts the chat or unmounts.
const [setupChatRequest, setSetupChatRequest] = createSignal<SessionSetupRequest | null>(null, {
  ownedWrite: true,
});

export { setupChatRequest };

export function requestSetupChat(request: SessionSetupRequest) {
  setSetupChatRequest(request);
}

export function clearSetupChatRequest() {
  setSetupChatRequest(null);
}
