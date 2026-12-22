import { hasSettledCompaction } from './context-breakdown';
import type { AssistantMessage, Message, Part } from './opencode-types';

/** Message shape the context lookup reads; parts reveal compactions on user records. */
type ContextLookupEntry = { info: Message; parts?: readonly Part[] };

type AssistantMessageLookupOptions = {
  includeSubagents?: boolean;
};

/**
 * Returns the latest assistant message whose tokens describe the current context, or null when
 * a later completed compaction replaced that context and no request has measured it yet.
 */
export function getLatestAssistantMessageInfoWithTokens(
  messages: readonly ContextLookupEntry[],
  options?: AssistantMessageLookupOptions
): AssistantMessage | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = messages[index];
    const info = entry?.info;
    // V2 projects compactions as user records; assistant parts never need scanning.
    if (info?.role === 'user' && hasSettledCompaction(entry?.parts)) return null;
    if (info?.role !== 'assistant') continue;
    if (!options?.includeSubagents && info.mode === 'subagent') continue;
    // The extension host passes unvalidated history, so token records may be missing.
    if ((info.tokens?.input || 0) + (info.tokens?.output || 0) > 0) return info;
  }
  return null;
}

/** Tokens a response's request and reply occupy in the model's context window. */
export function getContextTokens(message: AssistantMessage): number {
  return (
    (message.tokens?.input || 0) +
    (message.tokens?.output || 0) +
    (message.tokens?.reasoning || 0) +
    (message.tokens?.cache?.read || 0) +
    (message.tokens?.cache?.write || 0)
  );
}
