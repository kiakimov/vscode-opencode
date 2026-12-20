import * as vscode from 'vscode';
import { asRecord } from '../shared/type-utils';
import { normalizeWorkspaceIdentity } from '../shared/workspace-path';
import type { OpenCodeServer } from './server';
import { assertSessionInCurrentWorkspace } from './session-workspace';

const MAX_EXPORT_BYTES = 64 * 1024 * 1024;

export class SessionExportService {
  constructor(
    private readonly server: Pick<OpenCodeServer, 'getWorkspaceCwd' | 'request'>,
    private readonly exportTimeoutMs: number
  ) {}

  async exportSession(sessionId: string, directory?: string) {
    try {
      const workspacePath = directory ?? this.server.getWorkspaceCwd();
      const workspaceIdentity = normalizeWorkspaceIdentity(workspacePath);
      await assertSessionInCurrentWorkspace(this.server, sessionId, directory);
      if (!directory) this.assertWorkspaceUnchanged(workspaceIdentity);

      const response = asRecord(
        await this.server.request(
          'GET',
          `/api/experimental/session/${encodeURIComponent(sessionId)}/export`,
          undefined,
          {
            directory: workspacePath,
            maxResponseBytes: MAX_EXPORT_BYTES,
            signal: AbortSignal.timeout(this.exportTimeoutMs),
          }
        )
      );
      const data = asRecord(response?.data);
      if (!asRecord(data?.info) || !Array.isArray(data?.messages))
        throw new Error('OpenCode export returned invalid session data');

      if (!directory) this.assertWorkspaceUnchanged(workspaceIdentity);
      const document = await vscode.workspace.openTextDocument({
        language: 'json',
        content: JSON.stringify(data, null, 2),
      });
      if (!directory) this.assertWorkspaceUnchanged(workspaceIdentity);
      await vscode.window.showTextDocument(document, { preview: false });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await vscode.window.showErrorMessage(`Failed to export session: ${message}`);
      throw err;
    }
  }

  private assertWorkspaceUnchanged(workspaceIdentity: string | null): void {
    if (
      workspaceIdentity &&
      normalizeWorkspaceIdentity(this.server.getWorkspaceCwd()) !== workspaceIdentity
    )
      throw new Error('Workspace changed during session export');
  }
}
