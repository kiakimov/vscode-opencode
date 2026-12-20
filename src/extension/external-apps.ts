import { spawn } from 'node:child_process';
import * as vscode from 'vscode';
import type { ExternalApp } from '../shared/protocol';
import { logger } from './logger';

/** Display name and command-line launcher for each supported desktop app. */
const EXTERNAL_APPS: Record<ExternalApp, { name: string; command: string }> = {
  idea: { name: 'IntelliJ IDEA', command: 'idea' },
  smerge: { name: 'Sublime Merge', command: 'smerge' },
};

/** Keeps failure notifications readable when a launcher prints a long trace. */
const MAX_STDERR_LENGTH = 500;

/** Starts an app's launcher for a folder and reports launch failures without blocking the caller. */
export function openInExternalApp(app: ExternalApp, directory: string): void {
  const { name, command } = EXTERNAL_APPS[app];
  let stderr = '';
  let reported = false;
  const report = (message: string) => {
    if (reported) return;
    reported = true;
    logger.warn(message);
    void vscode.window.showErrorMessage(message);
  };

  // The folder is a separate argument without a shell, so its characters are never interpreted.
  const child = spawn(command, [directory], { stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-MAX_STDERR_LENGTH);
  });
  child.on('error', (error: NodeJS.ErrnoException) => {
    report(
      error.code === 'ENOENT'
        ? `The "${command}" command was not found. Install the ${name} command-line launcher and add it to PATH.`
        : `Could not start ${name}: ${error.message}`
    );
  });
  child.on('close', (code) => {
    if (code === null || code === 0) return;
    const detail = stderr.trim();
    report(`${name} exited with code ${code}${detail ? `: ${detail}` : ''}`);
  });
}
