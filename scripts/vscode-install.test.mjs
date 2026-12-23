import assert from 'node:assert/strict';
import test from 'node:test';
import { selectStaleVsixFiles } from './vscode-install.mjs';

test('removes only builds of this package, not other packages sharing its prefix', () => {
  assert.deepEqual(
    selectStaleVsixFiles(
      [
        'opencode-3.0.0.vsix',
        'opencode-2.0.0-beta.1.vsix',
        'opencode-other-extension-1.0.0.vsix',
        'opencode.vsix',
        'opencode-3.0.0.zip',
      ],
      'opencode'
    ),
    ['opencode-3.0.0.vsix', 'opencode-2.0.0-beta.1.vsix']
  );
});
