import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@solidjs/web';
import type { PluginSummary } from '../lib/client';
import {
  resetDefaultAppState,
  setShowPluginSettings,
  setState,
  showPluginSettings,
} from '../lib/state';
import { PluginSettingsPanel } from './PluginSettingsPanel';

const mocks = vi.hoisted(() => ({
  list: vi.fn<() => Promise<PluginSummary[]>>(),
  check: vi.fn<() => Promise<PluginSummary[]>>(),
  update: vi.fn<(targets: string[]) => Promise<void>>(),
}));

/* oxlint-disable anti-slop/no-module-mocking -- Exercise plugin settings against the client boundary. */
vi.mock('../lib/client', () => ({
  client: { plugin: { list: mocks.list, check: mocks.check, update: mocks.update } },
}));

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

function plugin(name: string, extra: Partial<PluginSummary> = {}): PluginSummary {
  return { name, source: 'package', outdated: false, updating: false, failed: false, ...extra };
}

const MEM = plugin('mem', { target: 'opencode-mem@latest', version: '1.0.0' });
const TOOLS = plugin('tools', { target: 'opencode-tools', version: '2.0.0' });
const LOCAL = plugin('/repo/.opencode/plugin/local.ts', {
  source: 'local',
  path: '/repo/.opencode/plugin/local.ts',
  failed: true,
});

const BUILTIN = plugin('opencode-claude', { source: 'builtin', version: '2.6.7' });

async function flush() {
  for (let index = 0; index < 6; index += 1) await Promise.resolve();
  flushSolid();
}

async function renderPanel() {
  cleanup = render(() => PluginSettingsPanel(), container);
  flushSolid();
  await flush();
}

function rows() {
  return [...container.querySelectorAll<HTMLElement>('.mcp-settings-server')].map((row) => ({
    name: row.querySelector('.plugin-settings-name')?.textContent,
    detail: row.querySelector('.mcp-settings-server-detail')?.textContent,
    canUpdate: !!row.querySelector('button'),
  }));
}

function button(label: string) {
  const element = [...container.querySelectorAll<HTMLButtonElement>('button')].find(
    (candidate) =>
      candidate.textContent?.startsWith(label) || candidate.getAttribute('aria-label') === label
  );
  if (!element) throw new Error(`Missing ${label} button`);
  return element;
}

beforeEach(() => {
  flushSolid();
  resetDefaultAppState();
  flushSolid();
  setShowPluginSettings(true);
  setState(storePath('editorContext', 'workspacePath', '/repo'));
  flushSolid();
  mocks.list.mockReset().mockResolvedValue([TOOLS, LOCAL, MEM, BUILTIN]);
  mocks.check.mockReset().mockResolvedValue([{ ...MEM, outdated: true }, TOOLS, LOCAL]);
  mocks.update.mockReset().mockResolvedValue();
  container = document.createElement('div');
  document.body.appendChild(container);
});

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  flushSolid();
  container.remove();
  resetDefaultAppState();
  flushSolid();
});

describe('PluginSettingsPanel', () => {
  it('lists external plugins by name with their source, version, and load state', async () => {
    await renderPanel();

    expect(rows()).toEqual([
      {
        name: '/repo/.opencode/plugin/local.ts',
        detail: 'Local · Failed to load',
        canUpdate: false,
      },
      { name: 'mem', detail: 'Package · opencode-mem@latest · v1.0.0', canUpdate: false },
      { name: 'tools', detail: 'Package · opencode-tools · v2.0.0', canUpdate: false },
    ]);
    expect(container.textContent).not.toContain('Update all');
  });

  it('offers Update only for plugins that Check for updates marked outdated', async () => {
    await renderPanel();

    button('Check for updates').click();
    await flush();

    expect(rows().map((row) => row.canUpdate)).toEqual([false, true, false]);
  });

  it('says no external plugins are loaded when OpenCode loaded only built-in ones', async () => {
    mocks.list.mockResolvedValue([BUILTIN]);

    await renderPanel();

    expect(rows()).toEqual([]);
    expect(container.textContent).toContain('No external plugins are loaded.');
  });

  it('updates one package plugin, reloads the list, and reports the new version', async () => {
    mocks.list.mockResolvedValue([TOOLS, LOCAL, { ...MEM, outdated: true }]);
    await renderPanel();
    mocks.list.mockResolvedValueOnce([{ ...MEM, version: '1.1.0' }]);

    button('Update mem').click();
    await flush();

    expect(mocks.update).toHaveBeenCalledWith(['opencode-mem@latest']);
    expect(mocks.list).toHaveBeenCalledTimes(2);
    expect(rows()).toEqual([
      { name: 'mem', detail: 'Package · opencode-mem@latest · v1.1.0', canUpdate: false },
    ]);
    expect(container.querySelector('.mcp-settings-note[role="status"]')?.textContent).toBe(
      'Updated mem v1.0.0 → v1.1.0.'
    );
  });

  it('says an updated plugin was already up to date when its version did not change', async () => {
    mocks.list.mockResolvedValue([TOOLS, LOCAL, { ...MEM, outdated: true }]);
    await renderPanel();
    mocks.list.mockResolvedValueOnce([MEM]);

    button('Update mem').click();
    await flush();

    expect(container.querySelector('.mcp-settings-note[role="status"]')?.textContent).toBe(
      'Already up to date: mem.'
    );
  });

  it('checks for updates and updates every outdated plugin at once', async () => {
    await renderPanel();

    button('Check for updates').click();
    await flush();

    expect(rows()[1]?.detail).toBe('Package · opencode-mem@latest · v1.0.0 · Update available');
    button('Update all (1)').click();
    await flush();
    expect(mocks.update).toHaveBeenCalledWith(['opencode-mem@latest']);
  });

  it.each([
    { name: 'still outdated', after: [{ ...MEM, outdated: true }] },
    { name: 'without a version', after: [{ ...MEM, version: undefined }] },
    { name: 'missing', after: [] },
    { name: 'failing to load', after: [{ ...MEM, version: '1.1.0', failed: true }] },
  ])('does not claim a result for a plugin reported $name after the update', async ({ after }) => {
    mocks.list.mockResolvedValue([TOOLS, LOCAL, { ...MEM, outdated: true }]);
    await renderPanel();
    mocks.list.mockResolvedValueOnce(after);

    button('Update mem').click();
    await flush();

    expect(container.querySelector('.mcp-settings-note[role="status"]')?.textContent).toBe(
      'OpenCode did not confirm a new version for mem.'
    );
  });

  it('disables plugin actions while an update runs', async () => {
    let finish!: () => void;
    mocks.update.mockReturnValueOnce(new Promise<void>((resolve) => (finish = resolve)));
    mocks.list.mockResolvedValue([{ ...TOOLS, outdated: true }, LOCAL, { ...MEM, outdated: true }]);
    await renderPanel();

    button('Update mem').click();
    await flush();

    expect(button('Update tools').disabled).toBe(true);
    expect(button('Check for updates').disabled).toBe(true);
    expect(rows()[1]?.detail).toContain('Updating');
    finish();
    await flush();
    expect(button('Update tools').disabled).toBe(false);
  });

  it('enables actions for a new workspace while the old check is still running', async () => {
    mocks.check.mockReturnValueOnce(new Promise<PluginSummary[]>(() => {}));
    mocks.list.mockResolvedValue([{ ...TOOLS, outdated: true }, LOCAL, MEM]);
    await renderPanel();
    button('Check for updates').click();
    await flush();
    expect(button('Update tools').disabled).toBe(true);

    setState(storePath('editorContext', 'workspacePath', '/other'));
    flushSolid();
    await flush();

    expect(button('Update tools').disabled).toBe(false);
    expect(button('Check for updates').disabled).toBe(false);
  });

  it('shows an update failure and keeps the list', async () => {
    mocks.update.mockRejectedValueOnce(new Error('Failed to update plugin packages: mem'));
    mocks.list.mockResolvedValue([TOOLS, LOCAL, { ...MEM, outdated: true }]);
    await renderPanel();

    button('Update mem').click();
    await flush();

    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to update plugin packages: mem'
    );
    expect(container.querySelector('.mcp-settings-note[role="status"]')).toBeNull();
    expect(rows()).toHaveLength(3);
  });

  it('closes from the back button', async () => {
    await renderPanel();

    button('Back').click();
    flushSolid();

    expect(showPluginSettings()).toBe(false);
  });
});
