import { flush as flushSolid, createRoot } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, describe, expect, it } from 'vitest';
import { setState } from '../../lib/state';
import { fixture } from '../../test-fixtures';
import type { Message, Provider } from '../../types';
import { createComposerModel } from './composer-model';

function assistant(id: string, providerID: string, modelID: string): Message {
  return {
    id,
    sessionID: 'session-1',
    role: 'assistant',
    time: { created: 1 },
    parentID: 'user-1',
    modelID,
    providerID,
    mode: 'build',
    path: { cwd: '/repo', root: '/repo' },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
}

// The composer reads only the provider ID, name, and models by ID.
const provider = fixture<Provider>({
  id: 'openai',
  name: 'OpenAI',
  models: { 'gpt-default': { id: 'gpt-default', name: 'GPT Default' } },
});

afterEach(() => {
  setState(storePath('messages', []));
  setState(storePath('providers', []));
  setState(storePath('providerDefaults', {}));
  flushSolid();
});

describe('createComposerModel', () => {
  it('falls back to the default model after a turn that named no model', () => {
    setState(storePath('selectedModel', null));
    setState(storePath('providers', [provider]));
    setState(storePath('providerDefaults', { openai: 'gpt-default' }));
    // V2 projects an interrupted turn that named no model with empty IDs.
    setState(
      storePath('messages', [
        { info: assistant('served', 'anthropic', 'opus'), parts: [] },
        { info: assistant('interrupted', '', ''), parts: [] },
      ])
    );
    flushSolid();

    createRoot((dispose) => {
      const model = createComposerModel({
        editSelectedModel: () => null,
        composerEditingMessage: () => null,
      });
      flushSolid();
      expect(model()).toMatchObject({ providerID: 'openai', modelName: 'GPT Default' });
      dispose();
    });
  });
});
