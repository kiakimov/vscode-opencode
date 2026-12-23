import { describe, expect, it } from 'vitest';
import {
  mergeOpenCodeSessionMetadata,
  readSessionAgentMetadata,
  readSessionModelMetadata,
} from './session-selection-metadata';

describe('session selection metadata', () => {
  it('rejects malformed selections without affecting independent fields', () => {
    for (const metadata of [
      undefined,
      null,
      {},
      { opencode: { model: 'model' } },
      { opencode: { model: { provider: '', model: 'model' } } },
      { opencode: { model: { provider: 'provider', model: ' ' } } },
      { opencode: { model: { provider: 'provider', model: 'model', variant: 5 } } },
    ]) {
      expect(readSessionModelMetadata(metadata)).toBeUndefined();
    }
    for (const agent of [undefined, null, '', ' ', 5, {}]) {
      expect(readSessionAgentMetadata({ opencode: { agent } })).toBeUndefined();
    }
    expect(
      readSessionAgentMetadata({ opencode: { model: 'invalid', agent: 'custom-agent' } })
    ).toBe('custom-agent');
    expect(
      readSessionModelMetadata({
        opencode: { model: { provider: 'provider', model: 'model', variant: 'low' } },
      })
    ).toEqual({ providerID: 'provider', modelID: 'model', variant: 'low' });
    expect(
      readSessionModelMetadata({ opencode: { model: { provider: 'provider', model: 'model' } } })
    ).toEqual({ providerID: 'provider', modelID: 'model' });
  });

  it('merges nested selections while preserving workspace scope and unrelated metadata', () => {
    const metadata = {
      other: { enabled: true },
      opencode: {
        schemaVersion: 1,
        workspaceScope: 'folder',
        custom: 'kept',
        permissionMode: 'auto',
        model: { provider: 'old', model: 'old-model', variant: 'high' },
      },
    };
    const next = mergeOpenCodeSessionMetadata(metadata, {
      model: { providerID: 'openai', modelID: 'new-model' },
      agent: 'build',
    });
    expect(next).toEqual({
      other: { enabled: true },
      opencode: {
        schemaVersion: 1,
        workspaceScope: 'folder',
        custom: 'kept',
        permissionMode: 'auto',
        model: { provider: 'openai', model: 'new-model' },
        agent: 'build',
      },
    });
    expect(metadata.opencode.model.variant).toBe('high');
    expect(mergeOpenCodeSessionMetadata(undefined, { permissionMode: 'full' })).toEqual({
      opencode: { schemaVersion: 1, permissionMode: 'full' },
    });
  });
});
