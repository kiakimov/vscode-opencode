// Bump this only when the extension starts relying on APIs from a newer OpenCode release.
// Keeping it explicit avoids forcing a CLI update for SDK-only patch releases.
// Side questions send attachments to session generation, added in 2.6.0, and Resume steering
// assumes the doorbell wake from 2.6.5 that also runs queued prompts.
export const MINIMUM_SUPPORTED_OPENCODE_V2_VERSION = '2.6.5';
export const MINIMUM_SUPPORTED_OPENCODE_VERSION = MINIMUM_SUPPORTED_OPENCODE_V2_VERSION;

export function getMaximumTestedOpenCodeVersion<T>(packageJson: T): string {
  const packageRecord = asRecord(packageJson);
  if (!packageRecord) {
    throw new Error('OpenCode package.json is not an object');
  }

  const dependencies = asRecord(packageRecord.dependencies);
  if (!dependencies) {
    throw new Error('OpenCode package.json does not declare dependencies');
  }

  const packageName = '@opencode/client';
  const declaredVersion = dependencies[packageName];
  if (!isString(declaredVersion)) {
    throw new Error(`OpenCode package.json does not declare ${packageName}`);
  }

  const version = declaredVersion.match(/\d+\.\d+\.\d+/)?.[0];
  if (!version) {
    throw new Error(`Invalid ${packageName} version: ${declaredVersion}`);
  }
  return version;
}

import { asRecord, isString } from './type-utils';
