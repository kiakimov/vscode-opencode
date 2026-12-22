import { describe, expect, it } from 'vitest';
import { detectInstallMethod, getUpgradeCommand } from './opencode-install';

describe('detectInstallMethod', () => {
  it('reports an unrecognized configured command as custom', () => {
    expect(
      detectInstallMethod({
        resolvedCommand: '/opt/custom/bin/opencode',
        configuredCommand: '/custom/opencode',
      })
    ).toBe('custom');
  });

  it('preserves a recognized install method for a configured executable', () => {
    expect(
      detectInstallMethod({
        resolvedCommand:
          '/Users/me/.nvm/versions/node/v22/lib/node_modules/@opencode/cli/bin/opencode',
        configuredCommand: '/Users/me/.nvm/versions/node/v22/bin/opencode',
      })
    ).toBe('npm');
  });

  it('ignores a blank configured command', () => {
    expect(
      detectInstallMethod({
        resolvedCommand: '/Users/me/.opencode/bin/opencode',
        configuredCommand: '   ',
      })
    ).toBe('curl');
  });

  it.each([
    ['/Users/me/.opencode/bin/opencode', 'curl'],
    ['/Users/me/.bun/bin/opencode', 'bun'],
    ['/Users/me/Library/pnpm/opencode', 'pnpm'],
    ['/Users/me/.config/yarn/global/node_modules/@opencode/cli/bin/opencode', 'yarn'],
    ['/home/me/.local/share/yarn/global/node_modules/@opencode/cli/bin/opencode', 'yarn'],
    ['/opt/homebrew/bin/opencode', 'brew'],
    ['/home/linuxbrew/.linuxbrew/bin/opencode', 'brew'],
    ['/Users/me/.npm-global/bin/opencode', 'npm'],
    ['/usr/lib/node_modules/@opencode/cli/bin/opencode', 'npm'],
    ['/Users/me/.nvm/versions/node/v22.12.0/bin/opencode', 'npm'],
    ['/Users/me/.local/share/fnm/node-versions/v22.12.0/installation/bin/opencode', 'npm'],
    ['/Users/me/.volta/bin/opencode', 'npm'],
  ] as const)('detects %s as %s', (resolvedCommand, expected) => {
    expect(detectInstallMethod({ resolvedCommand })).toBe(expected);
  });

  it.each([
    ['C:\\Users\\me\\AppData\\Roaming\\npm\\opencode.cmd', 'npm'],
    ['C:\\Users\\me\\.bun\\bin\\opencode.exe', 'bun'],
    ['C:\\Users\\me\\AppData\\Local\\pnpm\\opencode.exe', 'pnpm'],
    ['C:\\Users\\me\\AppData\\Local\\Yarn\\bin\\opencode.cmd', 'yarn'],
    [
      'C:\\Users\\me\\AppData\\Local\\Yarn\\Data\\global\\node_modules\\@opencode/cli\\bin\\opencode',
      'yarn',
    ],
    ['C:\\Users\\me\\.opencode\\bin\\opencode.exe', 'curl'],
  ] as const)('detects windows path %s as %s', (resolvedCommand, expected) => {
    expect(detectInstallMethod({ resolvedCommand })).toBe(expected);
  });

  it('reports unknown for a bare command name that was never resolved', () => {
    expect(detectInstallMethod({ resolvedCommand: 'opencode' })).toBe('unknown');
    expect(detectInstallMethod({ resolvedCommand: 'opencode.cmd' })).toBe('unknown');
  });

  it('reads an npm global under Homebrew node as npm, not brew', () => {
    // Both installs surface at /opt/homebrew/bin/opencode; only the link target
    // separates them, and `brew upgrade` cannot repair an npm install.
    expect(
      detectInstallMethod({
        resolvedCommand: '/opt/homebrew/lib/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('npm');
    // The real homebrew/core layout: the formula runs `npm install` into
    // libexec, so a brew install carries a node_modules segment too and only
    // the Cellar prefix tells the two apart.
    expect(
      detectInstallMethod({
        resolvedCommand:
          '/opt/homebrew/Cellar/opencode-v2/2.5.1/libexec/lib/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('brew');
    expect(
      detectInstallMethod({
        resolvedCommand:
          '/home/linuxbrew/.linuxbrew/Cellar/opencode-v2/2.5.1/libexec/lib/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('brew');
  });

  it('keeps package-manager globals ahead of their node_modules segment', () => {
    expect(
      detectInstallMethod({
        resolvedCommand: '/home/me/.bun/install/global/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('bun');
    expect(
      detectInstallMethod({
        resolvedCommand: '/home/me/Library/pnpm/global/5/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('pnpm');
  });

  it('reports unknown for an ambiguous shared prefix', () => {
    // /usr/local/bin is used by both Intel Homebrew and system-node npm globals,
    // so recommending either upgrade command could create a second install.
    expect(detectInstallMethod({ resolvedCommand: '/usr/local/bin/opencode' })).toBe('unknown');
  });

  it('does not treat a project-local dependency as a global npm install', () => {
    expect(
      detectInstallMethod({
        resolvedCommand: '/project/node_modules/@opencode/cli/bin/opencode',
      })
    ).toBe('unknown');
  });
});

describe('getUpgradeCommand', () => {
  it('never recommends the shell installer on windows', () => {
    expect(getUpgradeCommand('curl', 'win32')).toBeNull();
  });

  it.each([
    ['npm', 'npm install -g --allow-scripts=@opencode/cli @opencode/cli@latest'],
    ['pnpm', 'pnpm add -g --allow-build=@opencode/cli @opencode/cli@latest'],
    ['yarn', 'yarn global add @opencode/cli@latest'],
    ['bun', 'bun add -g --trust @opencode/cli@latest'],
    ['brew', 'brew upgrade anomalyco/tap/opencode-v2'],
    ['curl', 'curl -fsSL https://opencode.ai/v2/install | bash'],
  ] as const)('keeps v2 %s recovery in the v2 package family', (method, expected) => {
    expect(getUpgradeCommand(method, 'darwin')).toBe(expected);
  });

  it('recommends nothing for custom or unknown installs', () => {
    expect(getUpgradeCommand('custom', 'darwin')).toBeNull();
    expect(getUpgradeCommand('unknown', 'darwin')).toBeNull();
  });

  it('recommends a package command instead of the self-updater', () => {
    for (const method of [
      'curl',
      'npm',
      'pnpm',
      'yarn',
      'bun',
      'brew',
      'custom',
      'unknown',
    ] as const) {
      expect(getUpgradeCommand(method, 'darwin')).not.toBe('opencode upgrade');
    }
  });
});

describe('npm update command', () => {
  // npm 12 blocks the postinstall that installs the binary unless the package is allowed.
  it('lets npm run install scripts for only the package it installs', () => {
    const command = getUpgradeCommand('npm', 'darwin') ?? '';
    const packageName = command
      .split(' ')
      .at(-1)
      ?.replace(/@latest$/, '');
    expect(packageName).toBe('@opencode/cli');
    expect(command.match(/--[a-z-]*scripts\S*/g)).toEqual([`--allow-scripts=${packageName}`]);
  });
});
