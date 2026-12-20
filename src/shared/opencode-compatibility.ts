// Bump this only when Varro starts relying on APIs from a newer OpenCode release.
// Keeping it explicit avoids forcing a CLI update for SDK-only patch releases.
// Global configuration refresh requires POST /api/location/reload, added in 2.0.6.
export const MINIMUM_SUPPORTED_OPENCODE_V2_VERSION = '2.0.6';
export const MINIMUM_SUPPORTED_OPENCODE_VERSION = MINIMUM_SUPPORTED_OPENCODE_V2_VERSION;

export function getMaximumTestedOpenCodeVersion<T>(packageJson: T): string {
  const packageRecord = asRecord(packageJson);
  if (!packageRecord) {
    throw new Error('Varro package.json is not an object');
  }

  const dependencies = asRecord(packageRecord.dependencies);
  if (!dependencies) {
    throw new Error('Varro package.json does not declare dependencies');
  }

  const packageName = '@opencode/client';
  const declaredVersion = dependencies[packageName];
  if (!isString(declaredVersion)) {
    throw new Error(`Varro package.json does not declare ${packageName}`);
  }

  const version = declaredVersion.match(/\d+\.\d+\.\d+/)?.[0];
  if (!version) {
    throw new Error(`Invalid ${packageName} version: ${declaredVersion}`);
  }
  return version;
}

export const OPENCODE_UPDATE_REQUIRED_PREFIX = 'OpenCode update required.';
import { asRecord, isString } from './type-utils';
