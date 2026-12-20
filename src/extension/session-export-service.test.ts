/* oxlint-disable anti-slop/no-module-mocking -- VS Code is not available in the unit test process. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionExportService } from './session-export-service';

const mocks = vi.hoisted(() => ({
  openTextDocument: vi.fn(),
  showTextDocument: vi.fn(),
  showErrorMessage: vi.fn(),
}));

vi.mock('vscode', () => ({ workspace: mocks, window: mocks }));

const info = { id: 'session-1', directory: '/repo' };
const data = { info, messages: [] };

function createFixture() {
  const server = {
    getWorkspaceCwd: vi.fn(() => '/repo'),
    request: vi.fn().mockResolvedValueOnce(info),
  };
  return { server, service: new SessionExportService(server, 1000) };
}

describe('SessionExportService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.openTextDocument.mockResolvedValue({ uri: 'untitled:session-export.json' });
  });

  it('exports through the authenticated server API', async () => {
    const { server, service } = createFixture();
    server.request.mockResolvedValueOnce({ data });

    await service.exportSession('session-1');

    expect(server.request).toHaveBeenLastCalledWith(
      'GET',
      '/api/experimental/session/session-1/export',
      undefined,
      { directory: '/repo', maxResponseBytes: 64 * 1024 * 1024, signal: expect.any(AbortSignal) }
    );
    expect(mocks.openTextDocument).toHaveBeenCalledWith({
      language: 'json',
      content: JSON.stringify(data, null, 2),
    });
    expect(mocks.showTextDocument).toHaveBeenCalledOnce();
  });

  it.each([null, {}, { data: null }, { data: { info: {}, messages: 'invalid' } }])(
    'rejects malformed export data: %j',
    async (response) => {
      const { server, service } = createFixture();
      server.request.mockResolvedValueOnce(response);
      await expect(service.exportSession('session-1')).rejects.toThrow(
        'OpenCode export returned invalid session data'
      );
      expect(mocks.openTextDocument).not.toHaveBeenCalled();
    }
  );

  it('preserves the workspace check when the export is in flight', async () => {
    const { server, service } = createFixture();
    server.request.mockImplementationOnce(async () => {
      server.getWorkspaceCwd.mockReturnValue('/other-repo');
      return { data };
    });
    await expect(service.exportSession('session-1')).rejects.toThrow(
      'Workspace changed during session export'
    );
    expect(mocks.openTextDocument).not.toHaveBeenCalled();
  });
});
