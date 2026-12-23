import { Show, createSignal, onCleanup } from 'solid-js';
import { postMessage } from '../lib/bridge';
import { defaultAppState } from '../lib/state';
import { statusIcons } from '../lib/status-icons';
import { UiIcon } from './UiIcon';

function reconnect() {
  postMessage({ type: 'server/restart' });
}

function showOutput() {
  postMessage({ type: 'vscode/show-output' });
}

function openSettings() {
  postMessage({ type: 'vscode/open-settings', payload: { query: 'opencode.server' } });
}

function ServiceHeading(props: {
  icon: string;
  tone: 'error' | 'waiting';
  title: string;
  description: string;
}) {
  return (
    <div class="server-status-heading">
      <UiIcon
        source={props.icon}
        class={props.tone === 'error' ? 'text-vscode-error' : 'text-vscode-accent'}
        width={24}
        height={24}
      />
      <h2>{props.title}</h2>
      <p class="whitespace-pre-line">{props.description}</p>
    </div>
  );
}

function Connecting() {
  const [elapsed, setElapsed] = createSignal(0);
  const start = Date.now();
  const timer = setInterval(() => setElapsed(Math.floor((Date.now() - start) / 1000)), 1000);
  onCleanup(() => clearInterval(timer));
  return (
    <Show
      when={elapsed() >= 5}
      fallback={
        <>
          <div class="flex items-center gap-2" aria-hidden="true">
            <span class="loading-dot" />
            <span class="loading-dot" style={{ 'animation-delay': '0.3s' }} />
            <span class="loading-dot" style={{ 'animation-delay': '0.6s' }} />
          </div>
          <p role="status">Connecting to OpenCode...</p>
        </>
      }
    >
      <div class="server-status-content">
        <ServiceHeading
          icon={statusIcons.clock}
          tone="waiting"
          title="Connecting to OpenCode..."
          description="You can keep working in the editor. Chat will open here when OpenCode is ready."
        />
        <p class="text-vscode-muted">Still connecting · {elapsed()} seconds</p>
        <button type="button" class="setup-link" onClick={showOutput}>
          Show connection log
        </button>
      </div>
    </Show>
  );
}

const serverStatus = () => defaultAppState.state.serverStatus;

/** Shows connection progress and connection failures before chat can open. */
export function ServerStatus() {
  const message = () => {
    const status = serverStatus();
    return status.state === 'error' ? status.message.trim() : '';
  };

  return (
    <div class="server-status-surface">
      <Show when={serverStatus().state === 'starting'}>
        <Connecting />
      </Show>
      <Show when={serverStatus().state === 'stopped'}>
        <div role="status" aria-label="Detecting OpenCode server">
          <Show when={defaultAppState.state.emptyStateLogoUri}>
            <img
              class="server-status-detecting-logo animate-pulse-soft"
              src={defaultAppState.state.emptyStateLogoUri}
              alt="OpenCode"
            />
          </Show>
        </div>
      </Show>
      <Show when={serverStatus().state === 'error'}>
        <div class="server-status-content">
          <ServiceHeading
            icon={statusIcons.warningCircle}
            tone="error"
            title="OpenCode is unavailable"
            description={message()}
          />
          <button type="button" class="server-status-action-button" onClick={reconnect}>
            Reconnect
          </button>
          <div class="server-status-recovery-actions">
            <button type="button" onClick={openSettings}>
              Open Settings
            </button>
            <button type="button" onClick={showOutput}>
              Show Output
            </button>
          </div>
        </div>
      </Show>
    </div>
  );
}
