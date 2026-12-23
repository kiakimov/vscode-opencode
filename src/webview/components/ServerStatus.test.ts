import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { ServerStatus as Status } from '../../shared/protocol';
import { resetDefaultAppState, setState } from '../lib/state';
import { ServerStatus } from './ServerStatus';

const post = vi.hoisted(() => vi.fn());
/* oxlint-disable anti-slop/no-module-mocking -- Capture recovery requests without starting an extension host. */
vi.mock('../lib/bridge', () => ({ postMessage: post, onMessage: vi.fn() }));

let container: HTMLDivElement;
let cleanup: () => void;

function display(status: Status) {
  setState(storePath('serverStatus', status));
  cleanup = render(() => ServerStatus(), container);
  flushSolid();
}

function click(label: string) {
  const button = [...container.querySelectorAll('button')].find((item) =>
    item.textContent?.trim().startsWith(label)
  );
  if (!button) throw new Error(`Missing ${label}: ${container.textContent}`);
  button.click();
  flushSolid();
}

describe('ServerStatus', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'ResizeObserver',
      class implements ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    container = document.createElement('div');
    document.body.appendChild(container);
    resetDefaultAppState();
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup?.();
    flushSolid();
    container.remove();
    resetDefaultAppState();
    flushSolid();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps a brief connection quiet, then offers elapsed time and the log', () => {
    vi.useFakeTimers();
    display({ state: 'starting' });
    expect(container.textContent).toContain('Connecting to OpenCode...');
    expect(container.querySelectorAll('.loading-dot')).toHaveLength(3);
    expect(container.querySelector('button')).toBeNull();
    vi.advanceTimersByTime(6000);
    flushSolid();
    expect(container.textContent).toContain('6 seconds');
    click('Show connection log');
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'vscode/show-output' });
  });

  it('shows only detection progress before a startup decision', () => {
    setState(storePath('emptyStateLogoUri', 'https://example.test/opencode.png'));
    display({ state: 'stopped' });
    expect(
      container.querySelector('[aria-label="Detecting OpenCode server"] img')?.classList
    ).toContain('animate-pulse-soft');
    expect(container.querySelector('button')).toBeNull();
  });

  it('shows one error screen with the trimmed message and the recovery actions', () => {
    display({
      state: 'error',
      message: '  No OpenCode V2 server at http://127.0.0.1:4096. Start the server.  ',
    });
    expect(container.querySelector('.server-status-heading h2')?.textContent).toBe(
      'OpenCode is unavailable'
    );
    expect(container.querySelector('.whitespace-pre-line')?.textContent).toBe(
      'No OpenCode V2 server at http://127.0.0.1:4096. Start the server.'
    );
    expect(
      [...container.querySelectorAll('button')].map((button) => button.textContent?.trim())
    ).toEqual(['Reconnect', 'Open Settings', 'Show Output']);

    click('Reconnect');
    click('Open Settings');
    click('Show Output');
    expect(post.mock.calls).toEqual([
      [{ type: 'server/restart' }],
      [{ type: 'vscode/open-settings', payload: { query: 'opencode.server' } }],
      [{ type: 'vscode/show-output' }],
    ]);
  });

  it('does not offer local installation, update, or terminal commands', () => {
    display({ state: 'error', message: 'OpenCode CLI not found on PATH' });
    expect(container.textContent).not.toMatch(/Set up OpenCode|Run update|Restart OpenCode|npm/);
    expect(container.querySelector('pre')).toBeNull();
    click('Reconnect');
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'terminal/run' }));
  });

  it('replaces the error screen when the connection starts again', () => {
    display({ state: 'error', message: 'Connection refused' });
    setState(storePath('serverStatus', { state: 'starting' }));
    flushSolid();
    expect(container.textContent).not.toContain('OpenCode is unavailable');
    expect(container.textContent).toContain('Connecting to OpenCode...');
  });
});
