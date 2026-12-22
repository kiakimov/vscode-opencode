import { Show } from 'solid-js';
import { postMessage } from '../lib/bridge';
import { navArrowLeftIcon, openNewWindowIcon } from '../lib/ui-icons';
import { UiIcon } from './UiIcon';

/** Opens setup documentation in the external browser. */
export function SetupLink(props: { url: string; label: string; primary?: boolean }) {
  return (
    <button
      type="button"
      class={props.primary ? 'server-status-action-button' : 'setup-link'}
      onClick={() => postMessage({ type: 'vscode/open-external', payload: { url: props.url } })}
    >
      {props.label} <UiIcon source={openNewWindowIcon} width={13} height={13} />
    </button>
  );
}

/** Heading row of the provider connection step, with an optional way back. */
export function SetupStep(props: { back?: () => void }) {
  return (
    <div class="setup-step">
      <span>Connect</span>
      <Show when={props.back}>
        <button type="button" onClick={() => props.back?.()}>
          <UiIcon source={navArrowLeftIcon} width={12} height={12} /> Back
        </button>
      </Show>
    </div>
  );
}
