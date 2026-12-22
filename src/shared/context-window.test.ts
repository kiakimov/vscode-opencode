import { describe, expect, it } from 'vitest';
import { getContextTokens, getLatestAssistantMessageInfoWithTokens } from './context-window';
import type { AssistantMessage, Message, Part } from './opencode-types';

/** Transcript record as the context lookup receives it. */
type HistoryEntry = { info: Message; parts: Part[] };

function assistant(
  id: string,
  tokens: Partial<AssistantMessage['tokens']>,
  mode = 'build'
): HistoryEntry {
  return {
    info: {
      id,
      sessionID: 'session',
      role: 'assistant',
      time: { created: 1 },
      parentID: 'user',
      modelID: 'gpt',
      providerID: 'openai',
      mode,
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 }, ...tokens },
    },
    parts: [],
  };
}

function compaction(status: 'running' | 'completed'): HistoryEntry {
  return {
    info: {
      id: `compaction-${status}`,
      sessionID: 'session',
      role: 'user',
      time: { created: 2 },
      agent: 'build',
      model: { providerID: 'openai', modelID: 'gpt' },
    },
    parts: [
      {
        id: `part-${status}`,
        sessionID: 'session',
        messageID: `compaction-${status}`,
        type: 'compaction',
        auto: true,
        status,
      },
    ],
  };
}

describe('context window lookup', () => {
  it('skips responses without usage and subagent-mode responses unless requested', () => {
    const messages = [
      assistant('primary', { input: 10 }),
      assistant('subagent', { output: 5 }, 'subagent'),
      assistant('empty', { reasoning: 3 }),
    ];
    expect(getLatestAssistantMessageInfoWithTokens(messages)?.id).toBe('primary');
    expect(getLatestAssistantMessageInfoWithTokens(messages, { includeSubagents: true })?.id).toBe(
      'subagent'
    );
  });

  it('stops at a settled compaction but not a running one', () => {
    const before = assistant('before', { input: 10 });
    expect(getLatestAssistantMessageInfoWithTokens([before, compaction('completed')])).toBeNull();
    expect(getLatestAssistantMessageInfoWithTokens([before, compaction('running')])?.id).toBe(
      'before'
    );
  });

  it('counts every token kind the request and reply occupy', () => {
    const message = assistant('full', {
      input: 1,
      output: 2,
      reasoning: 4,
      cache: { read: 8, write: 16 },
    }).info;
    expect(message.role === 'assistant' && getContextTokens(message)).toBe(31);
  });
});
