import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createServer,
  createSidebarProviderInstance,
  getSpawnMock,
  getVscodeMock,
  loadSidebarProvider,
} from './sidebar-provider.test-support';

const vscodeMock = getVscodeMock();
const spawnMock = getSpawnMock();

function createExportServer() {
  return createServer({
    url: 'http://127.0.0.1:54321',
    request: vi.fn(async (method: string, path: string) => {
      if (method === 'GET' && path === '/session/session-1') {
        return { id: 'session-1', directory: '/repo' };
      }
      if (method === 'GET' && path === '/api/experimental/session/session-1/export') {
        return { data: { info: { id: 'session-1', directory: '/repo' }, messages: [] } };
      }
      throw new Error(`Unexpected request: ${method} ${path}`);
    }),
    resolveCommand: vi.fn(() => 'opencode'),
    getWorkspaceCwd: vi.fn(() => '/repo'),
  });
}

describe('SidebarProvider export flows', () => {
  beforeEach(async () => {
    // The shared hook resets modules. Load the provider before the export test's deadline
    // so a slow Windows cold import cannot leave an export running into the next case.
    await loadSidebarProvider();
  });

  it('exports a native session and opens the result', async () => {
    const { provider } = await createSidebarProviderInstance({
      server: createExportServer(),
    });

    const exportPromise = provider.handleMessage({
      type: 'session/export',
      payload: { sessionId: 'session-1' },
    });

    await exportPromise;

    expect(spawnMock).not.toHaveBeenCalled();

    expect(vscodeMock.workspace.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content: JSON.stringify(
        {
          info: { id: 'session-1', directory: '/repo' },
          messages: [],
        },
        null,
        2
      ),
    });
    expect(vscodeMock.window.showTextDocument).toHaveBeenCalled();
  });
});
