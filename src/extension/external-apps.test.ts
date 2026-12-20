/* oxlint-disable anti-slop/no-module-mocking -- These tests replace process creation and VS Code notifications at the module boundary. */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  showErrorMessage: vi.fn(),
  logger: { warn: vi.fn() },
}));

vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('vscode', () => ({ window: { showErrorMessage: mocks.showErrorMessage } }));
vi.mock('./logger', () => ({ logger: mocks.logger }));

import { openInExternalApp } from './external-apps';

/** A launcher process whose stderr and lifecycle events the test controls. */
class FakeChild extends EventEmitter {
  readonly stderr = new PassThrough();
}

function startApp(...args: Parameters<typeof openInExternalApp>) {
  const child = new FakeChild();
  mocks.spawn.mockReturnValueOnce(child);
  openInExternalApp(...args);
  return child;
}

describe('openInExternalApp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['idea', 'idea'],
    ['smerge', 'smerge'],
  ] as const)('passes the folder to %s as one argument without a shell', (app, command) => {
    const folder = "/repo/it's $(touch x) & dir";
    const child = startApp(app, folder);

    expect(mocks.spawn).toHaveBeenCalledWith(command, [folder], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.emit('close', 0);
    expect(mocks.showErrorMessage).not.toHaveBeenCalled();
  });

  it('explains a missing launcher once', () => {
    const child = startApp('idea', '/repo');

    child.emit('error', Object.assign(new Error('spawn idea ENOENT'), { code: 'ENOENT' }));
    child.emit('close', -2);

    expect(mocks.showErrorMessage).toHaveBeenCalledOnce();
    expect(mocks.showErrorMessage).toHaveBeenCalledWith(
      'The "idea" command was not found. Install the IntelliJ IDEA command-line launcher and add it to PATH.'
    );
  });

  it('reports a failed launch with the end of its error output', async () => {
    const child = startApp('smerge', '/repo');

    child.stderr.write(`${'x'.repeat(600)}fatal: not a repository`);
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 1);

    const message = String(mocks.showErrorMessage.mock.calls[0]?.[0]);
    expect(message.startsWith('Sublime Merge exited with code 1: ')).toBe(true);
    expect(message.endsWith('fatal: not a repository')).toBe(true);
    expect(message.length).toBeLessThanOrEqual('Sublime Merge exited with code 1: '.length + 500);
  });
});
