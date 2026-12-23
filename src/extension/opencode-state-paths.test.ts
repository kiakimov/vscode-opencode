/* oxlint-disable anti-slop/no-module-mocking -- Keep platform path tests away from the user's home while using real filesystem fixtures. */
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import * as os from 'os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getOpenCodeStateDirectory,
  prepareOpenCodeStateDirectory,
  prepareOpenCodeScratchDirectory,
} from './opencode-state-paths';

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof os>();
  const homedir = vi.fn(actual.homedir);
  return { ...actual, default: { ...actual, homedir }, homedir };
});

const platform = process.platform;
const kinds = [
  'servers',
  'opencode-v2',
  'provider-quota-v2',
  'scratch',
  'thumbnails',
  'followups',
] as const;
let root: string;

beforeEach(async () => {
  const parent = resolve('artifacts/ai-test-data');
  await mkdir(parent, { recursive: true });
  root = await mkdtemp(join(parent, 'state-paths-'));
  vi.mocked(os.homedir).mockReturnValue(join(root, 'home'));
  vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', undefined);
  vi.stubEnv('OC_VSCODE_TEST_SERVER_URL', undefined);
  vi.stubEnv('XDG_STATE_HOME', join(root, 'xdg-state'));
  vi.stubEnv('LOCALAPPDATA', join(root, 'local-appdata'));
  for (const kind of kinds) expect(getOpenCodeStateDirectory(kind).startsWith(root)).toBe(true);
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe('OpenCode state directories', () => {
  // OpenCode itself keeps state in `opencode` and `OpenCode` directories of the same roots.
  it.each(['darwin', 'linux', 'win32'])(
    'uses one native root for all state, apart from OpenCode itself, on %s',
    (osPlatform) => {
      Object.defineProperty(process, 'platform', { value: osPlatform, configurable: true });
      const nativeRoot =
        osPlatform === 'darwin'
          ? join(root, 'home', 'Library', 'Application Support', 'OpenCode for VS Code')
          : osPlatform === 'win32'
            ? join(root, 'local-appdata', 'OpenCode for VS Code')
            : join(root, 'xdg-state', 'opencode-vscode');
      for (const kind of kinds)
        expect(getOpenCodeStateDirectory(kind)).toBe(join(nativeRoot, kind));
    }
  );

  it.each(['', 'relative/state'])('ignores non-absolute environment paths %j', (value) => {
    vi.stubEnv('XDG_STATE_HOME', value);
    vi.stubEnv('LOCALAPPDATA', value);
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    expect(getOpenCodeStateDirectory('servers')).toBe(
      join(root, 'home', '.local', 'state', 'opencode-vscode', 'servers')
    );
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    expect(getOpenCodeStateDirectory('servers')).toBe(
      join(root, 'home', 'AppData', 'Local', 'OpenCode for VS Code', 'servers')
    );
  });

  it.each(['darwin', 'linux', 'win32'])('isolates all state on %s', (osPlatform) => {
    Object.defineProperty(process, 'platform', { value: osPlatform, configurable: true });
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', join(root, 'profile'));
    for (const kind of kinds)
      expect(getOpenCodeStateDirectory(kind)).toBe(join(root, 'profile', kind));
  });

  it('fails closed for every state kind when test isolation is missing or invalid', () => {
    vi.stubEnv('OC_VSCODE_TEST_SERVER_URL', 'http://127.0.0.1:49999');
    for (const kind of kinds)
      expect(() => getOpenCodeStateDirectory(kind)).toThrow('isolation is missing');
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', 'relative/profile');
    for (const kind of kinds)
      expect(() => getOpenCodeStateDirectory(kind)).toThrow('absolute isolated directory');
  });

  it('creates private native directories on a fresh installation and reuses them', async () => {
    const directory = join(root, 'native', 'opencode-v2');
    await expect(prepareOpenCodeStateDirectory(directory)).resolves.toBe(directory);
    await writeFile(join(directory, 'ses_fixture.json'), '{"kept":true}');
    await expect(prepareOpenCodeStateDirectory(directory)).resolves.toBe(directory);
    expect(await readFile(join(directory, 'ses_fixture.json'), 'utf8')).toBe('{"kept":true}');
    expect((await stat(directory)).isDirectory()).toBe(true);
    if (platform !== 'win32') expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  it('creates and reuses an isolated private scratch folder without discarding files', async () => {
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', join(root, 'profile'));
    const directory = getOpenCodeStateDirectory('scratch');
    await prepareOpenCodeScratchDirectory();
    await writeFile(join(directory, 'notes.txt'), 'keep me');
    await prepareOpenCodeScratchDirectory();
    expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('keep me');
    if (platform !== 'win32') expect((await stat(directory)).mode & 0o777).toBe(0o700);
  });

  it('refuses a scratch folder redirected to another directory', async () => {
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', root);
    const unrelated = join(root, 'unrelated');
    await mkdir(unrelated);
    await symlink(
      unrelated,
      getOpenCodeStateDirectory('scratch'),
      platform === 'win32' ? 'junction' : 'dir'
    );
    await expect(prepareOpenCodeScratchDirectory()).rejects.toThrow(
      'Expected a real OpenCode scratch directory'
    );
  });
});
