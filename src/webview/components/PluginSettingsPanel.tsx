import { createEffect, createMemo, createSignal, For, onCleanup, Show } from 'solid-js';
import { ariaBoolean } from '../lib/aria';
import { client } from '../lib/client';
import type { PluginSummary } from '../lib/client';
import { setShowPluginSettings, state } from '../lib/state';
import { IntegrationSettingsHeader } from './IntegrationSettingsHeader';
import { SettingsListSearch } from './SettingsListSearch';

const SOURCE_LABELS: Record<PluginSummary['source'], string> = {
  builtin: 'Built-in',
  package: 'Package',
  local: 'Local',
  sdk: 'SDK',
};

/**
 * Says which updated plugins changed version, which were already current, and which OpenCode
 * reported without a version or still as outdated, so the panel never claims an unconfirmed result.
 */
function describeUpdate(before: PluginSummary[], after: PluginSummary[]): string {
  const changed: string[] = [];
  const current: string[] = [];
  const unconfirmed: string[] = [];
  for (const plugin of before) {
    const next = after.find((candidate) => candidate.target === plugin.target);
    if (!next?.version || !plugin.version || next.failed || next.updating) {
      unconfirmed.push(plugin.name);
    } else if (next.version !== plugin.version) {
      changed.push(`${plugin.name} v${plugin.version} → v${next.version}`);
    } else if (next.outdated) {
      unconfirmed.push(plugin.name);
    } else {
      current.push(plugin.name);
    }
  }
  const parts: string[] = [];
  if (changed.length > 0) parts.push(`Updated ${changed.join(', ')}.`);
  if (current.length > 0) parts.push(`Already up to date: ${current.join(', ')}.`);
  if (unconfirmed.length > 0) {
    parts.push(`OpenCode did not confirm a new version for ${unconfirmed.join(', ')}.`);
  }
  return parts.join(' ');
}

/** Lists the external plugins OpenCode loaded and updates package plugins on request. */
export function PluginSettingsPanel() {
  const [plugins, setPlugins] = createSignal<PluginSummary[] | null>(null);
  const [loading, setLoading] = createSignal(true);
  const [checking, setChecking] = createSignal(false);
  // Package specs whose update request is still running.
  const [updating, setUpdating] = createSignal<ReadonlySet<string>>(new Set());
  const [query, setQuery] = createSignal('');
  const [error, setError] = createSignal('');
  // Result of the last update, so an update that changed nothing still answers the click.
  const [notice, setNotice] = createSignal('');
  let generation = 0;
  let disposed = false;

  // Built-in plugins ship with OpenCode and offer nothing to manage here.
  const sortedPlugins = createMemo(() =>
    (plugins() ?? [])
      .filter((plugin) => plugin.source !== 'builtin')
      .toSorted((left, right) => left.name.localeCompare(right.name))
  );
  const visiblePlugins = createMemo(() => {
    const search = query().trim().toLocaleLowerCase();
    if (!search) return sortedPlugins();
    return sortedPlugins().filter((plugin) =>
      [plugin.name, plugin.target, plugin.path].some((text) =>
        text?.toLocaleLowerCase().includes(search)
      )
    );
  });
  const outdatedTargets = createMemo(() =>
    sortedPlugins().flatMap((plugin) => (plugin.outdated && plugin.target ? [plugin.target] : []))
  );
  const busy = () => loading() || checking() || updating().size > 0;
  const activity = () => {
    if (updating().size > 0) return 'Updating...';
    if (checking()) return 'Checking for updates...';
    return loading() && plugins() ? 'Refreshing...' : '';
  };

  function isUpdating(plugin: PluginSummary) {
    return plugin.updating || (!!plugin.target && updating().has(plugin.target));
  }

  function pluginDetail(plugin: PluginSummary) {
    const parts = [SOURCE_LABELS[plugin.source]];
    if (plugin.target && plugin.target !== plugin.name) parts.push(plugin.target);
    if (plugin.path && plugin.path !== plugin.name) parts.push(plugin.path);
    if (plugin.version) parts.push(`v${plugin.version}`);
    if (plugin.failed) parts.push('Failed to load');
    if (isUpdating(plugin)) parts.push('Updating');
    else if (plugin.outdated) parts.push('Update available');
    return parts.join(' · ');
  }

  function reportError(request: number, cause: unknown) {
    if (!disposed && request === generation)
      setError(cause instanceof Error ? cause.message : String(cause));
  }

  /**
   * Reads the plugin list. An update reload keeps the update error visible.
   * Returns whether this read replaced the list.
   */
  async function load(clearError = true): Promise<boolean> {
    const request = ++generation;
    setLoading(true);
    if (clearError) setError('');
    try {
      const next = await client.plugin.list();
      if (disposed || request !== generation) return false;
      setPlugins(next);
      return true;
    } catch (cause) {
      reportError(request, cause);
      return false;
    } finally {
      if (!disposed && request === generation) setLoading(false);
    }
  }

  async function checkForUpdates() {
    const request = generation;
    setChecking(true);
    setError('');
    setNotice('');
    try {
      const next = await client.plugin.check();
      if (disposed || request !== generation) return;
      setPlugins(next);
    } catch (cause) {
      reportError(request, cause);
    } finally {
      if (!disposed && request === generation) setChecking(false);
    }
  }

  async function update(targets: string[]) {
    if (targets.length === 0) return;
    const request = generation;
    const before = sortedPlugins().filter(
      (plugin) => plugin.target && targets.includes(plugin.target)
    );
    let updated = false;
    setUpdating((current) => new Set([...current, ...targets]));
    setError('');
    setNotice('');
    try {
      await client.plugin.update(targets);
      updated = true;
    } catch (cause) {
      reportError(request, cause);
    } finally {
      // A workspace change already reset the state this update belonged to.
      if (!disposed && request === generation) {
        setUpdating((current) => {
          const next = new Set(current);
          for (const target of targets) next.delete(target);
          return next;
        });
        // OpenCode reloaded the updated plugins; read their new versions and states.
        void load(false).then((loaded) => {
          if (loaded && updated) setNotice(describeUpdate(before, plugins() ?? []));
        });
      }
    }
  }

  createEffect(
    () => state.editorContext.workspacePath,
    () => {
      // Plugins load per location, so each workspace has its own list.
      setPlugins(null);
      setUpdating(new Set<string>());
      setChecking(false);
      setNotice('');
      void load();
    }
  );
  onCleanup(() => {
    disposed = true;
    generation += 1;
  });

  return (
    <section class="mcp-settings-panel plugin-settings-panel" aria-label="Plugin settings">
      <IntegrationSettingsHeader
        title="Plugin settings"
        activity={activity()}
        showAdd={false}
        saving={busy()}
        onAdd={() => undefined}
        onBack={() => setShowPluginSettings(false)}
      />
      <div class="mcp-settings-body">
        <div class="mcp-settings-content">
          <p class="mcp-settings-description">
            OpenCode loads these plugins for this workspace. Package plugins update from their
            registry or Git source, and OpenCode reloads them.
          </p>
          <Show when={error()}>
            <div class="mcp-settings-error" role="alert">
              <span>{error()}</span>
              <Show when={!busy()}>
                <button type="button" onClick={() => void load()}>
                  Retry
                </button>
              </Show>
            </div>
          </Show>
          <Show when={loading() && !plugins()}>
            <div class="chat-messages-loading" role="status" aria-label="Loading plugins">
              <span class="chat-messages-loading-dot" />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.3s' }} />
              <span class="chat-messages-loading-dot" style={{ 'animation-delay': '0.6s' }} />
            </div>
          </Show>
          <Show when={plugins()}>
            <div class="mcp-settings-toolbar">
              <Show when={sortedPlugins().length > 0}>
                <SettingsListSearch value={query()} label="Search plugins" onInput={setQuery} />
              </Show>
              <button
                type="button"
                disabled={busy() || !sortedPlugins().some((plugin) => plugin.target)}
                onClick={() => void checkForUpdates()}
              >
                Check for updates
              </button>
              <Show when={outdatedTargets().length > 0}>
                <button
                  type="button"
                  disabled={busy()}
                  onClick={() => void update(outdatedTargets())}
                >
                  Update all ({outdatedTargets().length})
                </button>
              </Show>
            </div>
            <Show when={notice()}>
              <p class="mcp-settings-note" role="status">
                {notice()}
              </p>
            </Show>
            <Show
              when={visiblePlugins().length > 0}
              fallback={
                <p class="mcp-settings-empty">
                  {sortedPlugins().length === 0
                    ? 'No external plugins are loaded.'
                    : `No plugins match "${query().trim()}".`}
                </p>
              }
            >
              <div class="mcp-settings-servers" aria-busy={ariaBoolean(busy())}>
                <For each={visiblePlugins()}>
                  {(plugin) => (
                    <div class="mcp-settings-server">
                      <span class="plugin-settings-name">{plugin.name}</span>
                      {/* Check for updates marks outdated plugins; others have nothing to update. */}
                      <Show when={plugin.outdated ? plugin.target : undefined}>
                        {(target) => (
                          <button
                            type="button"
                            class="mcp-settings-reset"
                            aria-label={`Update ${plugin.name}`}
                            title={target()}
                            disabled={busy() || isUpdating(plugin)}
                            onClick={() => void update([target()])}
                          >
                            Update
                          </button>
                        )}
                      </Show>
                      <p
                        class={`mcp-settings-server-detail mcp-settings-note${plugin.failed ? ' mcp-settings-server-error' : ''}`}
                        title={plugin.path ?? plugin.target}
                      >
                        {pluginDetail(plugin)}
                      </p>
                    </div>
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </div>
      </div>
    </section>
  );
}
