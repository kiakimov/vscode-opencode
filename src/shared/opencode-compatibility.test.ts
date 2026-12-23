import { describe, expect, it } from 'vitest';
import { getMaximumTestedOpenCodeVersion } from './opencode-compatibility';

describe('getMaximumTestedOpenCodeVersion', () => {
  it('reads the pinned OpenCode client version', () => {
    expect(
      getMaximumTestedOpenCodeVersion({
        dependencies: {
          '@opencode/client': '^2.0.7',
        },
      })
    ).toBe('2.0.7');
  });
  it('rejects a manifest without a valid SDK version', () => {
    expect(() => getMaximumTestedOpenCodeVersion({ dependencies: {} })).toThrow(
      'OpenCode package.json does not declare @opencode/client'
    );
  });
});
