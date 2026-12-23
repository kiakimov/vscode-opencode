import { lstat, mkdir } from 'node:fs/promises';
import { homedir } from 'os';
import { isAbsolute, join } from 'node:path';
import { getOpenCodeTestStateDirectory, type OpenCodeStateKind } from './opencode-test-state';

/**
 * Shared across editor distributions, profiles, workspaces, and extension versions. The root is
 * separate from the state directories of OpenCode itself.
 */
export function getOpenCodeStateDirectory(kind: OpenCodeStateKind): string {
  const isolated = getOpenCodeTestStateDirectory(kind);
  if (isolated) return isolated;
  const home = homedir();
  const root =
    process.platform === 'win32'
      ? join(
          absoluteEnvironmentPath('LOCALAPPDATA') || join(home, 'AppData', 'Local'),
          'OpenCode for VS Code'
        )
      : process.platform === 'darwin'
        ? join(home, 'Library', 'Application Support', 'OpenCode for VS Code')
        : join(
            absoluteEnvironmentPath('XDG_STATE_HOME') || join(home, '.local', 'state'),
            'opencode-vscode'
          );
  return join(root, kind);
}

/** Persistent no-project files are separate from server records and credentials. */
export async function prepareOpenCodeScratchDirectory(): Promise<void> {
  const directory = getOpenCodeStateDirectory('scratch');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) {
    throw new Error(`Expected a real OpenCode scratch directory: ${directory}`);
  }
}

/** Creates a private state directory. */
export async function prepareOpenCodeStateDirectory(directory: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function absoluteEnvironmentPath(name: 'LOCALAPPDATA' | 'XDG_STATE_HOME'): string | undefined {
  const value = process.env[name];
  return value && isAbsolute(value) ? value : undefined;
}
