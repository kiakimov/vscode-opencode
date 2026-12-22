/* oxlint-disable anti-slop/no-runtime-typeof -- Server health values are validated before use. */
import { MINIMUM_SUPPORTED_OPENCODE_V2_VERSION } from '../shared/opencode-compatibility';
import { compareVersions, extractVersion } from './server-utils';
import { openCodeApiVersion } from './opencode-connection';

export function isSupportedOpenCodeVersion(version: string | undefined): boolean {
  const normalized = typeof version === 'string' ? extractVersion(version) : null;
  return (
    normalized !== null &&
    openCodeApiVersion(normalized) === 2 &&
    compareVersions(normalized, MINIMUM_SUPPORTED_OPENCODE_V2_VERSION) >= 0
  );
}
