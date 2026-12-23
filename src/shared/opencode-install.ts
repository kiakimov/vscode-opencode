// How OpenCode was installed decides which command can actually update it.
export type OpenCodeInstallMethod =
  | 'curl'
  | 'npm'
  | 'pnpm'
  | 'yarn'
  | 'bun'
  | 'brew'
  | 'custom'
  | 'unknown';

const OPENCODE_SCRIPT_INSTALL_COMMAND = 'curl -fsSL https://opencode.ai/v2/install | bash';

// This module is compiled into the webview bundle too, so it must not reach
// for Node globals: callers pass the platform in.
type InstallPlatform = string;

function normalizeBinaryPath(command: string): string {
  return command.replace(/\\/g, '/').toLowerCase();
}

const METHOD_PATH_MARKERS: Array<{ method: OpenCodeInstallMethod; markers: string[] }> = [
  { method: 'curl', markers: ['/.opencode/bin/'] },
  { method: 'bun', markers: ['/.bun/bin/', '/.bun/install/global/'] },
  { method: 'pnpm', markers: ['/pnpm/', '/.pnpm/'] },
  {
    method: 'yarn',
    markers: ['/yarn/global/', '/yarn/data/global/', '/appdata/local/yarn/bin/', '/.yarn/bin/'],
  },
  // Cellar outranks every npm marker: the homebrew/core formula runs `npm
  // install` into libexec, so a brew install really does live at
  // `.../Cellar/opencode/<version>/libexec/lib/node_modules/@opencode/cli/...`.
  // Only the Cellar segment separates it from an npm global.
  { method: 'brew', markers: ['/cellar/'] },
  // npm is matched before the generic Homebrew prefixes on purpose: an npm
  // global installed under Homebrew's Node resolves inside
  // `/opt/homebrew/lib/node_modules/`, which `brew upgrade` cannot repair.
  {
    method: 'npm',
    markers: [
      '/.npm-global/',
      '/appdata/roaming/npm/',
      '/lib/node_modules/',
      // Node version managers install global bins into version-scoped trees;
      // those globals are still npm-managed.
      '/fnm/',
      '/.nvm/',
      '/.volta/',
      '/volta/bin/',
      '/.asdf/',
      '/n/versions/node/',
    ],
  },
  { method: 'brew', markers: ['/homebrew/', '/linuxbrew/'] },
];

/**
 * Infers the install method from the resolved binary path. Deliberately free:
 * no extra process spawns, and the candidate directories are the same ones
 * `getServerPathEntries` already scans.
 */
export function detectInstallMethod(options: {
  resolvedCommand: string;
  configuredCommand?: string;
}): OpenCodeInstallMethod {
  const normalized = normalizeBinaryPath(options.resolvedCommand.trim());
  if (normalized && normalized.includes('/')) {
    for (const { method, markers } of METHOD_PATH_MARKERS) {
      if (markers.some((marker) => normalized.includes(marker))) return method;
    }
  }

  if (options.configuredCommand?.trim()) return 'custom';
  return 'unknown';
}

/**
 * The command that updates an install of this kind. Returns null when no single
 * command is safe to recommend: guessing would risk creating a second parallel install.
 */
export function getUpgradeCommand(
  method: OpenCodeInstallMethod,
  platform: InstallPlatform
): string | null {
  switch (method) {
    case 'curl':
      // The shell installer is POSIX-only. Keep recovery in the installed CLI family.
      if (platform === 'win32') return null;
      return OPENCODE_SCRIPT_INSTALL_COMMAND;
    case 'npm':
      return `npm install -g --allow-scripts=@opencode/cli @opencode/cli@latest`;
    case 'pnpm':
      return 'pnpm add -g --allow-build=@opencode/cli @opencode/cli@latest';
    case 'yarn':
      return `yarn global add @opencode/cli@latest`;
    case 'bun':
      return 'bun add -g --trust @opencode/cli@latest';
    case 'brew':
      return 'brew upgrade anomalyco/tap/opencode-v2';
    case 'custom':
    case 'unknown':
      return null;
  }
}

export function describeInstallMethod(method: OpenCodeInstallMethod): string {
  switch (method) {
    case 'curl':
      return 'the opencode.ai install script';
    case 'npm':
      return 'npm';
    case 'pnpm':
      return 'pnpm';
    case 'yarn':
      return 'Yarn';
    case 'bun':
      return 'bun';
    case 'brew':
      return 'Homebrew';
    case 'custom':
      return 'a path configured in opencode.server.command';
    case 'unknown':
      return 'an unrecognized method';
  }
}
