import type { Accessor, Setter } from 'solid-js';
import { createEffect, createSignal, onCleanup, onSettled } from 'solid-js';
import {
  state,
  currentDraftKey,
  inputText,
  readLatestDraftText,
  setInputText,
} from '../../lib/state';
import { postMessage } from '../../lib/bridge';
import { getNewChatDraftGeneration } from '../../lib/new-chat-draft';
import { type MessageEditRequest } from '../../lib/message-edit-state';
import { getComposerHistoryAction, type ComposerHistoryAction } from '../../lib/composer-history';
import { isAgentPickerSearchable } from './agent-picker-groups';
import type { createComposerCompletions } from './composer-completions';
import type { createComposerSend } from './composer-send';
import type { createPromptHistory } from './prompt-history';
import type { createSendAvailability } from './send-availability';

interface KeyboardOptions {
  completion: Pick<
    ReturnType<typeof createComposerCompletions>,
    | 'activeCompletion'
    | 'composerCompletions'
    | 'showCompletionMenu'
    | 'moveCompletionSelection'
    | 'acceptHighlightedCompletion'
  >;
  send: Pick<ReturnType<typeof createComposerSend>, 'sendFromUi' | 'sendWithBusyDefault'>;
  navigation: Pick<
    ReturnType<typeof createPromptHistory>,
    'promptCompletion' | 'navigateMessageHistory'
  >;
  availability: Pick<ReturnType<typeof createSendAvailability>, 'canSend' | 'reportBlockedSend'>;
  readonly mcpAuthDialogRef: HTMLDivElement | undefined;
  readonly editor: HTMLDivElement | undefined;
  showAgentPicker: Accessor<boolean>;
  setShowAgentPicker: Setter<boolean>;
  setShowWorkspacePicker: Setter<boolean>;
  agentFocusIndex: Accessor<number>;
  setAgentFocusIndex: Setter<number>;
  composerSessionId: () => string | null;
  composerEditingMessage: () => MessageEditRequest | null;
  closePopups: (except?: 'mcp') => void;
  anyComposerPopupOpen: () => boolean;
  isFocused: Accessor<boolean>;
  setCompletionIndex: Setter<number>;
  suppressCompletion: Accessor<boolean>;
  setSuppressCompletion: Setter<boolean>;
  applyComposerHistoryAction: (action: ComposerHistoryAction) => void;
  setComposerValue: (value: string) => void;
  cancelMessageEdit: () => void;
  selectComposerAgent: (agentName: string) => void;
  canCycleAgents: () => boolean;
  cycleComposerAgent: (direction: 'previous' | 'next') => void;
}
export function createComposerKeyboard(options: KeyboardOptions) {
  const {
    showAgentPicker,
    setShowAgentPicker,
    setShowWorkspacePicker,
    agentFocusIndex,
    setAgentFocusIndex,
    composerSessionId,
    composerEditingMessage,
    closePopups,
    anyComposerPopupOpen,
    isFocused,
    setCompletionIndex,
    suppressCompletion,
    setSuppressCompletion,
    applyComposerHistoryAction,
    setComposerValue,
    cancelMessageEdit,
    selectComposerAgent,
  } = options;
  const {
    activeCompletion,
    composerCompletions,
    showCompletionMenu,
    moveCompletionSelection,
    acceptHighlightedCompletion,
  } = options.completion;
  const { sendFromUi, sendWithBusyDefault } = options.send;
  const { promptCompletion, navigateMessageHistory } = options.navigation;
  const { canSend, reportBlockedSend } = options.availability;

  const [tabPending, setTabPending] = createSignal(false);
  let tabTimeout: ReturnType<typeof setTimeout> | undefined;
  let tabHandoff:
    | {
        target: EventTarget | null;
        sessionId: string | null;
        draftKey: string;
        draftGeneration: number;
        edit: MessageEditRequest | null;
      }
    | undefined;

  const canApplyAgentShortcut = () =>
    options.canCycleAgents() &&
    !options.mcpAuthDialogRef &&
    !anyComposerPopupOpen() &&
    !showCompletionMenu();
  const agentShortcutEnabled = () => (isFocused() || tabPending()) && canApplyAgentShortcut();
  const postAgentShortcut = (enabled: boolean) =>
    postMessage({ type: 'composer/agent-shortcut', payload: { enabled } });
  let agentShortcutAdvertised = false;
  createEffect(agentShortcutEnabled, (enabled) => {
    if (enabled === agentShortcutAdvertised) return;
    agentShortcutAdvertised = enabled;
    postAgentShortcut(enabled);
  });

  function endTabBindingWindow() {
    if (tabTimeout !== undefined) clearTimeout(tabTimeout);
    tabTimeout = undefined;
    setTabPending(false);
  }

  function clearTabHandoff() {
    tabHandoff = undefined;
    endTabBindingWindow();
  }

  onSettled(() => {
    document.addEventListener('keydown', clearTabHandoff, true);
    document.addEventListener('pointerdown', clearTabHandoff, true);
    window.addEventListener('blur', clearTabHandoff);
    return () => {
      document.removeEventListener('keydown', clearTabHandoff, true);
      document.removeEventListener('pointerdown', clearTabHandoff, true);
      window.removeEventListener('blur', clearTabHandoff);
    };
  });
  onCleanup(() => {
    if (tabTimeout !== undefined) clearTimeout(tabTimeout);
    if (agentShortcutAdvertised) postAgentShortcut(false);
  });

  function noteTabFocusTarget(event: FocusEvent) {
    if (tabHandoff && tabHandoff.target === null) tabHandoff.target = event.relatedTarget;
  }

  function switchAgent(direction: 'previous' | 'next') {
    const { editor } = options;
    if (!editor?.isConnected || !document.hasFocus() || !canApplyAgentShortcut()) return;
    if (
      tabHandoff &&
      (tabHandoff.sessionId !== composerSessionId() ||
        tabHandoff.draftKey !== currentDraftKey() ||
        tabHandoff.draftGeneration !== getNewChatDraftGeneration() ||
        tabHandoff.edit !== composerEditingMessage())
    ) {
      return;
    }
    if (document.activeElement !== editor) {
      if (!tabHandoff?.target || tabHandoff.target !== document.activeElement) return;
      editor.focus({ preventScroll: true });
    }
    clearTabHandoff();
    options.cycleComposerAgent(direction);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key.toLowerCase() === 's' && (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      if (e.isComposing || e.repeat) return;
      sendFromUi('queue-paused');
      return;
    }

    const historyAction = getComposerHistoryAction(e);
    if (historyAction) {
      // Always swallow the shortcut so native contenteditable undo never
      // fires against the programmatically managed editor DOM.
      e.preventDefault();
      if (!e.isComposing) applyComposerHistoryAction(historyAction);
      return;
    }

    const showingCompletions =
      isFocused() && composerCompletions().length > 0 && !suppressCompletion();

    // A searchable agent picker owns list navigation from its search field.
    if (
      showAgentPicker() &&
      !isAgentPickerSearchable(state.agents.length) &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey
    ) {
      const agents = state.agents;
      if (agents.length === 0) {
        if (e.key === 'Escape') {
          e.preventDefault();
          setShowAgentPicker(false);
        }
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setAgentFocusIndex((i) => (i + 1) % agents.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setAgentFocusIndex((i) => (i <= 0 ? agents.length - 1 : i - 1));
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        const agent = agents[agentFocusIndex()];
        if (agent) {
          selectComposerAgent(agent.name);
          setShowAgentPicker(false);
        }
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setShowAgentPicker(false);
        setShowWorkspacePicker(false);
        return;
      }
    }

    if (showingCompletions && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        moveCompletionSelection(e.key === 'ArrowDown' ? 1 : -1);
        return;
      }

      if (e.key === 'Tab') {
        e.preventDefault();
        acceptHighlightedCompletion();
        return;
      }
    }

    // Even an empty or loading completion menu owns Escape before session navigation.
    if (
      e.key === 'Escape' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.isComposing &&
      isFocused() &&
      showCompletionMenu()
    ) {
      e.preventDefault();
      setCompletionIndex(0);
      const completion = activeCompletion();
      if (completion?.type === 'slash' && completion.start === 0) setInputText('');
      else setSuppressCompletion(true);
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      if (showingCompletions) {
        e.preventDefault();
        acceptHighlightedCompletion();
        return;
      }
    }

    if (
      promptCompletion.suggestion() &&
      !anyComposerPopupOpen() &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.isComposing
    ) {
      if (e.key === 'Tab') {
        e.preventDefault();
        const value = inputText() + promptCompletion.suggestion();
        (() => {
          setComposerValue(value);
          promptCompletion.dismiss(value);
        })();
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        promptCompletion.dismiss();
        return;
      }
    }

    if (!e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing) {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (navigateMessageHistory(e.key === 'ArrowUp' ? -1 : 1)) {
          e.preventDefault();
          return;
        }
      }

      if (e.key === 'Escape') {
        if (anyComposerPopupOpen()) {
          e.preventDefault();
          closePopups();
          return;
        }
        if (composerEditingMessage()) {
          e.preventDefault();
          cancelMessageEdit();
          return;
        }
      }
    }

    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!canSend(readLatestDraftText())) {
        reportBlockedSend();
        return;
      }
      sendWithBusyDefault(e.ctrlKey || e.metaKey);
    }

    if (e.key === 'Tab' && !e.defaultPrevented && agentShortcutEnabled()) {
      // Native Tab navigation can finish before VS Code delivers its resolved command.
      // Only that command may restore focus; an unbound Tab keeps its native destination.
      tabHandoff = {
        target: null,
        sessionId: composerSessionId(),
        draftKey: currentDraftKey(),
        draftGeneration: getNewChatDraftGeneration(),
        edit: composerEditingMessage(),
      };
      setTabPending(true);
      // Expire eligibility for new bindings, but keep authorization for a command VS Code resolved.
      tabTimeout = setTimeout(endTabBindingWindow, 250);
    }
  }

  function handlePopupEscape(e: KeyboardEvent) {
    if (
      e.defaultPrevented ||
      e.key !== 'Escape' ||
      e.altKey ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.isComposing ||
      options.mcpAuthDialogRef ||
      !anyComposerPopupOpen()
    ) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    Object.assign(e, { openCodeHandled: true });
    closePopups();
  }
  return { handleKeydown, handlePopupEscape, noteTabFocusTarget, switchAgent };
}
