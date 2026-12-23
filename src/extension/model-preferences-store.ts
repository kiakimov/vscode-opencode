import type { Persistence } from '../shared/persistence';
import type { ModelPreferences } from '../shared/protocol';
import { parseModelPreferences, parseRequiredModelPreferences } from '../shared/model-preferences';
import { asRecord } from '../shared/type-utils';

const MODEL_PREFERENCES_KEY = 'opencode.modelPreferences';
const MODEL_PREFERENCES_MIGRATION_KEY = 'opencode.modelPreferences.hostMigration.v1';
const MODEL_PREFERENCES_MIGRATION_BASE_KEY = 'opencode.modelPreferences.hostMigrationBase.v1';

export class ModelPreferencesStore {
  private preferences: ModelPreferences;
  private migrationComplete: boolean;
  private migrationBase: ModelPreferences | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly persistence: Persistence,
    legacyWorkspacePersistence?: Persistence
  ) {
    const storedPreferences = persistence.get<unknown>(MODEL_PREFERENCES_KEY);
    const storedMigrationComplete =
      persistence.get<boolean>(MODEL_PREFERENCES_MIGRATION_KEY) === true;
    const storedMigrationBase = persistence.get<unknown>(MODEL_PREFERENCES_MIGRATION_BASE_KEY);
    // A standalone migration base may be left by a failed write in an older host.
    const hasGlobalState = storedPreferences !== undefined || storedMigrationComplete;
    const source = hasGlobalState ? persistence : legacyWorkspacePersistence;

    const snapshot = hasGlobalState
      ? storedPreferences
      : source?.get<unknown>(MODEL_PREFERENCES_KEY);
    this.preferences = parseModelPreferences(snapshot);
    this.migrationComplete = hasGlobalState
      ? storedMigrationComplete
      : source?.get<boolean>(MODEL_PREFERENCES_MIGRATION_KEY) === true;
    if (!this.migrationComplete && parseRequiredModelPreferences(snapshot)) {
      this.migrationBase = parseRequiredModelPreferences(
        asRecord(snapshot)?.migrationBase ??
          (hasGlobalState
            ? storedMigrationBase
            : source?.get<unknown>(MODEL_PREFERENCES_MIGRATION_BASE_KEY))
      );
    }
    if (!hasGlobalState && source) {
      this.mutationQueue = this.persist(this.migrationComplete);
    }
  }

  get() {
    return cloneModelPreferences(this.preferences);
  }

  needsMigration() {
    return !this.migrationComplete;
  }

  update(base: ModelPreferences, preferences: ModelPreferences): Promise<ModelPreferences> {
    return this.mutate(async () => {
      const initial = !this.migrationComplete && !this.migrationBase;
      const next = initial
        ? cloneModelPreferences(preferences)
        : mergeModelPreferences(this.preferences, base, preferences);
      const migrationBase = initial ? cloneModelPreferences(base) : this.migrationBase;
      if (this.migrationComplete) await this.persistence.set(MODEL_PREFERENCES_KEY, next);
      else await this.persist(false, next, migrationBase);
      this.preferences = next;
      this.migrationBase = migrationBase;
      return this.get();
    });
  }

  migrateLegacy(preferences: ModelPreferences): Promise<ModelPreferences> {
    return this.mutate(async () => {
      if (this.migrationComplete) return this.get();
      const next = this.migrationBase
        ? mergeModelPreferences(preferences, this.migrationBase, this.preferences)
        : cloneModelPreferences(preferences);
      await this.persist(true, next);
      this.preferences = next;
      this.migrationBase = null;
      return this.get();
    });
  }

  dispose(): Promise<void> {
    return this.mutationQueue;
  }

  private async persist(
    completeMigration: boolean,
    next = this.preferences,
    base = this.migrationBase
  ) {
    await this.persistence.set(
      MODEL_PREFERENCES_KEY,
      !completeMigration && base ? { ...next, migrationBase: base } : next
    );
    if (!completeMigration) return;
    await this.persistence.set(MODEL_PREFERENCES_MIGRATION_KEY, true);
    await this.persistence.remove(MODEL_PREFERENCES_MIGRATION_BASE_KEY);
    this.migrationComplete = true;
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutationQueue.then(operation);
    this.mutationQueue = result.then(
      () => undefined,
      () => undefined
    );
    return result;
  }
}

function mergeModelPreferences(
  current: ModelPreferences,
  base: ModelPreferences,
  next: ModelPreferences
): ModelPreferences {
  const selectionChanged =
    base.lastSelectedModel?.providerID !== next.lastSelectedModel?.providerID ||
    base.lastSelectedModel?.modelID !== next.lastSelectedModel?.modelID ||
    base.lastSelectedModel?.variant !== next.lastSelectedModel?.variant;
  const lastSelectedModel = selectionChanged ? next.lastSelectedModel : current.lastSelectedModel;
  const merged: ModelPreferences = {
    modelVariantSelections: mergeRecord(
      current.modelVariantSelections,
      base.modelVariantSelections,
      next.modelVariantSelections
    ),
    providerOrder: mergeOrder(current.providerOrder, base.providerOrder, next.providerOrder),
    modelOrder: mergeOrder(current.modelOrder, base.modelOrder, next.modelOrder),
    hiddenProviders: mergeArray(
      current.hiddenProviders,
      base.hiddenProviders,
      next.hiddenProviders
    ),
    hiddenModels: mergeArray(current.hiddenModels, base.hiddenModels, next.hiddenModels),
    addedModels: mergeArray(current.addedModels, base.addedModels, next.addedModels),
    removedModels: mergeArray(
      current.removedModels ?? [],
      base.removedModels ?? [],
      next.removedModels ?? []
    ),
    pinnedModels: mergeArray(current.pinnedModels, base.pinnedModels, next.pinnedModels),
    modelDisplayNames: mergeRecord(
      current.modelDisplayNames,
      base.modelDisplayNames,
      next.modelDisplayNames
    ),
  };
  if (current.providerLimitPins || base.providerLimitPins || next.providerLimitPins) {
    merged.providerLimitPins = mergeRecord(
      current.providerLimitPins ?? {},
      base.providerLimitPins ?? {},
      next.providerLimitPins ?? {}
    );
  }
  if (current.pinnedAgents || base.pinnedAgents || next.pinnedAgents) {
    merged.pinnedAgents = mergeArray(
      current.pinnedAgents ?? [],
      base.pinnedAgents ?? [],
      next.pinnedAgents ?? []
    );
  }
  if (lastSelectedModel) merged.lastSelectedModel = { ...lastSelectedModel };
  return merged;
}

function mergeOrder(current: string[], base: string[], next: string[]) {
  if (base.length === next.length && base.every((item, index) => item === next[index])) {
    return [...current];
  }
  return [...next];
}

function mergeArray(current: string[], base: string[], next: string[]) {
  const nextSet = new Set(next);
  const baseSet = new Set(base);
  const removed = new Set(base.filter((item) => !nextSet.has(item)));
  const merged = current.filter((item) => !removed.has(item));
  const mergedSet = new Set(merged);
  for (const item of next) {
    if (!baseSet.has(item) && !mergedSet.has(item)) {
      merged.push(item);
      mergedSet.add(item);
    }
  }
  return merged;
}

function mergeRecord<T extends string | null>(
  current: Record<string, T>,
  base: Record<string, T>,
  next: Record<string, T>
) {
  const merged = { ...current };
  for (const key of new Set([...Object.keys(base), ...Object.keys(next)])) {
    if (base[key] === next[key] && Object.hasOwn(base, key) === Object.hasOwn(next, key)) continue;
    if (Object.hasOwn(next, key)) merged[key] = next[key]!;
    else delete merged[key];
  }
  return merged;
}

function cloneModelPreferences(preferences: ModelPreferences): ModelPreferences {
  const cloned: ModelPreferences = {
    modelVariantSelections: { ...preferences.modelVariantSelections },
    providerOrder: [...preferences.providerOrder],
    modelOrder: [...preferences.modelOrder],
    hiddenProviders: [...preferences.hiddenProviders],
    hiddenModels: [...preferences.hiddenModels],
    addedModels: [...preferences.addedModels],
    removedModels: [...(preferences.removedModels ?? [])],
    pinnedModels: [...preferences.pinnedModels],
    modelDisplayNames: { ...preferences.modelDisplayNames },
  };
  if (preferences.providerLimitPins)
    cloned.providerLimitPins = { ...preferences.providerLimitPins };
  if (preferences.pinnedAgents) cloned.pinnedAgents = [...preferences.pinnedAgents];
  if (preferences.lastSelectedModel)
    cloned.lastSelectedModel = { ...preferences.lastSelectedModel };
  return cloned;
}
