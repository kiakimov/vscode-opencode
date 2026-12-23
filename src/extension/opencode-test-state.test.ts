import { resolve, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getOpenCodeTestStateDirectory } from './opencode-test-state';

afterEach(() => vi.unstubAllEnvs());

describe('OpenCode test state paths', () => {
  it('leaves ordinary editor builds on their existing shared paths', () => {
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', undefined);
    vi.stubEnv('OC_VSCODE_TEST_SERVER_URL', undefined);
    expect(getOpenCodeTestStateDirectory('servers')).toBeUndefined();
    expect(getOpenCodeTestStateDirectory('opencode-v2')).toBeUndefined();
    expect(getOpenCodeTestStateDirectory('provider-quota-v2')).toBeUndefined();
    expect(getOpenCodeTestStateDirectory('followups')).toBeUndefined();
  });

  it('uses one explicit test root for ownership and session annotations', () => {
    const root = resolve('artifacts/ai-test-data/path-fixture');
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', root);
    expect(getOpenCodeTestStateDirectory('servers')).toBe(join(root, 'servers'));
    expect(getOpenCodeTestStateDirectory('opencode-v2')).toBe(join(root, 'opencode-v2'));
    expect(getOpenCodeTestStateDirectory('provider-quota-v2')).toBe(
      join(root, 'provider-quota-v2')
    );
    expect(getOpenCodeTestStateDirectory('followups')).toBe(join(root, 'followups'));
  });

  it.each(['', '  ', 'relative/state'])('refuses invalid test state root %j', (root) => {
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', root);
    expect(() => getOpenCodeTestStateDirectory('servers')).toThrow('absolute isolated directory');
    expect(() => getOpenCodeTestStateDirectory('followups')).toThrow('absolute isolated directory');
  });

  it('fails closed instead of using production state when a test endpoint lacks a scope', () => {
    vi.stubEnv('OC_VSCODE_TEST_STATE_ROOT', undefined);
    vi.stubEnv('OC_VSCODE_TEST_SERVER_URL', 'http://127.0.0.1:49999');
    expect(() => getOpenCodeTestStateDirectory('servers')).toThrow('state isolation is missing');
    expect(() => getOpenCodeTestStateDirectory('opencode-v2')).toThrow(
      'state isolation is missing'
    );
    expect(() => getOpenCodeTestStateDirectory('followups')).toThrow('state isolation is missing');
    expect(() => getOpenCodeTestStateDirectory('provider-quota-v2')).toThrow(
      'state isolation is missing'
    );
  });
});
