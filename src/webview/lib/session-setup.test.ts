import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InitialWebviewState } from '../../shared/protocol';
import type { SendMessageOptions } from '../hooks/runtime/open-code-runtime-instance';

const mocks = vi.hoisted(() => ({
  sendMessage: vi.fn<(text: string, options?: SendMessageOptions) => Promise<boolean>>(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- The send path is covered elsewhere; this checks where the chat starts. */
vi.mock('../hooks/useOpenCode', () => ({ sendMessage: mocks.sendMessage }));

// SAFETY: Tests own these optional host globals and remove them after each case.
const hostWindow = window as typeof window & {
  __initialWebviewState?: Partial<InitialWebviewState>;
};

function installSurface(surface: 'sidebar' | 'editor') {
  hostWindow.__initialWebviewState = {
    webviewContext: { viewId: surface, surface, initialRoute: { type: 'new-session' } },
  };
}

beforeEach(() => {
  vi.resetModules();
  mocks.sendMessage.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  delete hostWindow.__initialWebviewState;
  delete window.__sendToExtension;
});

describe('startSetupSession', () => {
  it('asks the host for an editor tab from the sidebar session list', async () => {
    installSurface('sidebar');
    const send = vi.fn();
    window.__sendToExtension = send;
    const { startSetupSession } = await import('./session-setup');

    await expect(
      startSetupSession({ kind: 'mcp', scope: 'project' }, 'Install docs', {
        providerID: 'openai',
        modelID: 'gpt-5',
      })
    ).resolves.toBe(true);

    expect(send).toHaveBeenCalledWith({
      type: 'chat/new-setup',
      payload: {
        guide: { kind: 'mcp', scope: 'project' },
        request: 'Install docs',
        model: { providerID: 'openai', modelID: 'gpt-5' },
      },
    });
    expect(mocks.sendMessage).not.toHaveBeenCalled();
  });

  it('starts the installation chat in an editor tab', async () => {
    installSurface('editor');
    const { startSetupSession } = await import('./session-setup');

    await startSetupSession({ kind: 'skill', scope: 'global' }, '', {
      providerID: 'openai',
      modelID: 'gpt-5',
    });

    expect(mocks.sendMessage).toHaveBeenCalledWith(
      'Help me install a new skill.',
      expect.objectContaining({
        targetSessionId: null,
        selectedModel: { providerID: 'openai', modelID: 'gpt-5' },
      })
    );
  });
});
