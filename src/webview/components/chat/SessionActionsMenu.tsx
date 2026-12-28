import { createEffect, For, Show, createSignal, untrack } from 'solid-js';
import { supportsDetachedEditors } from '../../host/extensions';
import { HostActions } from '../HostActions';
import { Portal } from '@solidjs/web';
import { storePath } from '@solidjs/signals';
import { normalizeSessionTitle } from '../../../shared/session-title';
import { isPastSessionArchiveAge } from '../../../shared/session-list-options';
import { isSameWorkspacePath } from '../../../shared/workspace-path';
import { renameSession } from '../../hooks/useOpenCode';
import { setSessionWorking } from '../../lib/working-sessions';
import { postMessage } from '../../lib/bridge';
import { observePopupViewport, placeMenuAtPoint } from '../../lib/popup-position';
import { client } from '../../lib/client';
import { getSelectedModelForSession, setError, setState, state } from '../../lib/state';
import { openSideQuestion, sideQuestionUnavailableReason } from './side-question';
import { writeClipboard } from '../../lib/write-clipboard';
import type { ExternalApp } from '../../../shared/protocol';
import type { Session } from '../../types';
import { showSessionActionFeedback } from './SessionActionFeedback';
import {
  copySessionFolderPath,
  mergeSessionWorktree,
  moveSessionWorktreeResults,
} from './session-location-actions';

type RenameSelection = { start: number; end: number };

/** Matches the name VS Code uses for its own reveal action on each platform. */
function revealFolderLabel(): string {
  if (/Macintosh|Mac OS X/.test(navigator.userAgent)) return 'Reveal in Finder';
  return /Windows/.test(navigator.userAgent) ? 'Reveal in File Explorer' : 'Open Containing Folder';
}

/** Desktop apps that can open the session folder. */
const EXTERNAL_APP_ITEMS: ReadonlyArray<{ app: ExternalApp; label: string }> = [
  { app: 'idea', label: 'Open in IntelliJ IDEA' },
  { app: 'smerge', label: 'Open in Sublime Merge' },
];

export type SessionActionsState = {
  sessionId: () => string | null;
  position: () => { x: number; y: number };
  renaming: () => boolean;
  renameValue: () => string;
  renameSelection: () => RenameSelection | null;
  renamePending: () => boolean;
  open: (sessionId: string, event: MouseEvent) => void;
  close: () => void;
  beginRename: (title: string) => void;
  setRenameValue: (value: string) => void;
  setRenameSelection: (selection: RenameSelection) => void;
  setRenamePending: (pending: boolean) => void;
};

export function createSessionActionsState(
  options: {
    onOpen?: (sessionId: string) => void;
    onClose?: () => void;
  } = {}
): SessionActionsState {
  const [sessionId, setSessionId] = createSignal<string | null>(null);
  const [position, setPosition] = createSignal({ x: 0, y: 0 });
  const [renaming, setRenaming] = createSignal(false);
  const [renameValue, setRenameValue] = createSignal('');
  const [renameSelection, setRenameSelection] = createSignal<RenameSelection | null>(null);
  const [renamePending, setRenamePending] = createSignal(false);

  return {
    sessionId,
    position,
    renaming,
    renameValue,
    renameSelection,
    renamePending,
    open: (nextSessionId, event) => {
      event.preventDefault();
      options.onOpen?.(nextSessionId);
      setPosition({ x: event.clientX, y: event.clientY });
      setRenaming(false);
      setSessionId(nextSessionId);
    },
    close: () => {
      setSessionId(null);
      setRenaming(false);
      setRenamePending(false);
      options.onClose?.();
    },
    beginRename: (title) => {
      setRenameValue(normalizeSessionTitle(title) || '');
      setRenameSelection(null);
      setRenaming(true);
    },
    setRenameValue,
    setRenameSelection,
    setRenamePending,
  };
}

export function SessionActionsMenu(props: {
  session: Session;
  state: SessionActionsState;
  isPinned: boolean;
  /** Opens the session the same way as a click on its row. */
  onOpen?: () => void;
  /** Lists the session's sub-agent sessions; absent when it has none. */
  onShowSubagents?: () => void;
  editorRootSessionId?: string;
  inputIdPrefix: string;
  onMenuRef: (element: HTMLDivElement) => void;
  onEscape: () => void;
  onTogglePinned: (sessionId: string) => void | Promise<void>;
  onDelete: (sessionId: string) => void | Promise<void>;
  onHide?: (sessionId: string) => void | Promise<void>;
}) {
  let menuRef: HTMLDivElement | undefined;
  let renameInputRef: HTMLInputElement | undefined;
  const isReadOnlyTransfer = () => props.session.transfer?.available === false;

  /** Opens the session in a new VS Code window with its selected model. */
  const openInWindow = () => {
    const sessionId = props.session.id;
    const directory = props.session.directory;
    const title = props.session.title;
    const selectedModel = getSelectedModelForSession(sessionId);
    const sessionModel = props.session.model;
    const model = selectedModel
      ? {
          providerID: selectedModel.providerID,
          modelID: selectedModel.modelID,
          variant: selectedModel.variant,
        }
      : sessionModel
        ? {
            providerID: sessionModel.providerID,
            modelID: sessionModel.id,
            variant: sessionModel.variant,
          }
        : undefined;
    props.state.close();
    postMessage({
      type: 'session/open-in-editor',
      payload: {
        sessionId,
        rootSessionId: props.editorRootSessionId,
        directory,
        title,
        model,
        inWindow: true,
      },
    });
  };

  const beginRename = () => {
    if (isReadOnlyTransfer()) return;
    props.state.beginRename(props.session.title);
    queueMicrotask(() => {
      renameInputRef?.focus();
      renameInputRef?.select();
    });
  };
  const submitRename = async () => {
    if (props.state.renamePending() || isReadOnlyTransfer()) return;
    const title = props.state.renameValue().trim();
    if (!title) return;
    const sessionId = props.session.id;
    props.state.setRenamePending(true);
    const renamed = await renameSession(sessionId, title);
    if (props.state.sessionId() !== sessionId) return;
    props.state.setRenamePending(false);
    if (renamed) props.state.close();
  };
  const copySessionId = async () => {
    const sessionId = props.session.id;
    props.state.close();
    if (!(await writeClipboard(sessionId))) {
      setError('Failed to copy session ID');
      return;
    }
    showSessionActionFeedback('Session ID copied');
  };
  const isTodo = () => state.todoSessionIds.includes(props.session.id);
  const isWorking = () => state.workingSessionIds.includes(props.session.id);
  const toggleWorkingSession = async () => {
    const session = props.session;
    const active = !isWorking();
    props.state.close();
    try {
      await setSessionWorking(session, active);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const toggleTodo = async () => {
    const sessionId = props.session.id;
    const directory = props.session.directory;
    const todo = !isTodo();
    props.state.close();
    try {
      const todoSessionIds = await client.opencode.session.setTodo(sessionId, todo, { directory });
      setState(storePath('todoSessionIds', todoSessionIds));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const isArchived = () => state.archivedSessionIds.includes(props.session.id);
  // The Archive mark moves only a recent, unpinned session; an older one is in Archive anyway.
  const canToggleArchived = () =>
    !props.isPinned &&
    !isPastSessionArchiveAge(
      props.session.time.updated,
      Date.now(),
      state.sessionList.archiveAfterDays
    );
  const toggleArchived = async () => {
    const sessionId = props.session.id;
    const directory = props.session.directory;
    const archived = !isArchived();
    props.state.close();
    try {
      const archivedSessionIds = await client.opencode.session.setArchived(sessionId, archived, {
        directory,
      });
      setState(storePath('archivedSessionIds', archivedSessionIds));
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  };
  const updateRenameSelection = (input: HTMLInputElement) => {
    props.state.setRenameSelection({
      start: input.selectionStart ?? 0,
      end: input.selectionEnd ?? 0,
    });
  };

  createEffect(
    () => [props.state.position(), props.state.renaming()],
    () => {
      const menu = menuRef;
      if (!menu) return;
      const margin = 8;
      menu.style.maxHeight = `calc(100vh - ${2 * margin}px)`;
      return observePopupViewport(menu, () =>
        placeMenuAtPoint(menu, props.state.position(), margin)
      );
    }
  );

  return (
    <Portal>
      <div
        ref={(element) => {
          menuRef = element;
          props.onMenuRef(element);
        }}
        class="session-item-actions-menu"
        role="menu"
        aria-label="Session actions"
        style={{
          left: `${props.state.position().x}px`,
          top: `${props.state.position().y}px`,
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          props.state.close();
          props.onEscape();
        }}
      >
        <Show
          when={props.state.renaming()}
          fallback={
            <>
              <Show when={props.onOpen}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const onOpen = props.onOpen;
                    props.state.close();
                    onOpen?.();
                  }}
                >
                  Open
                </button>
              </Show>
              <Show when={supportsDetachedEditors()}>
                <button type="button" role="menuitem" onClick={openInWindow}>
                  Open in Window
                </button>
              </Show>
              <Show when={props.onShowSubagents}>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const onShowSubagents = props.onShowSubagents;
                    props.state.close();
                    onShowSubagents?.();
                  }}
                >
                  Show sub-agent sessions
                </button>
              </Show>
              <HostActions
                slot="session.actions"
                sessionId={props.session.id}
                directory={props.session.directory}
                onComplete={() => props.state.close()}
              />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const sessionId = props.session.id;
                  const directory = props.session.directory;
                  props.state.close();
                  postMessage({
                    type: 'session/open-in-opencode',
                    payload: { sessionId, directory },
                  });
                }}
              >
                Open in Terminal
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  const sessionId = props.session.id;
                  const directory = props.session.directory;
                  props.state.close();
                  postMessage({ type: 'session/reveal-folder', payload: { sessionId, directory } });
                }}
              >
                {revealFolderLabel()}
              </button>
              <For each={EXTERNAL_APP_ITEMS}>
                {(item) => (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      postMessage({
                        type: 'session/open-in-app',
                        payload: { sessionId, directory, app: item.app },
                      });
                    }}
                  >
                    {item.label}
                  </button>
                )}
              </For>
              <Show
                when={
                  props.session.id === state.activeSessionId &&
                  state.serverStatus.state === 'running'
                }
              >
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={!!sideQuestionUnavailableReason()}
                  title={
                    sideQuestionUnavailableReason() ?? 'Ask without adding to conversation history'
                  }
                  onClick={() => {
                    props.state.close();
                    props.onEscape();
                    openSideQuestion();
                  }}
                >
                  Ask side-question
                </button>
              </Show>
              <Show when={!props.session.parentID}>
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  disabled={isReadOnlyTransfer()}
                  title={
                    isReadOnlyTransfer()
                      ? 'Open the destination folder to rename this moved conversation'
                      : undefined
                  }
                  onClick={beginRename}
                >
                  Rename
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const onTogglePinned = props.onTogglePinned;
                    props.state.close();
                    void onTogglePinned(sessionId);
                  }}
                >
                  {props.isPinned ? 'Unpin session' : 'Pin session'}
                </button>
                <button type="button" role="menuitem" onClick={() => void toggleWorkingSession()}>
                  {isWorking() ? 'Close session' : 'Mark active'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  title={
                    isTodo() ? undefined : 'Mark to come back later; the next prompt clears it'
                  }
                  onClick={() => void toggleTodo()}
                >
                  {isTodo() ? 'Remove ToDo mark' : 'Mark as ToDo'}
                </button>
              </Show>
              <Show
                when={
                  props.session.isGitWorktree ||
                  (props.session.transfer &&
                    !isSameWorkspacePath(
                      props.session.directory,
                      props.session.transfer.originDirectory
                    ))
                }
              >
                <div class="session-item-actions-separator" role="separator" />
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const payload = {
                      sessionId: props.session.id,
                      directory: props.session.directory,
                    };
                    props.state.close();
                    postMessage({ type: 'vscode/open-folder', payload });
                  }}
                >
                  Open folder
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const directory = props.session.directory;
                    props.state.close();
                    void copySessionFolderPath(directory);
                  }}
                >
                  Copy folder path
                </button>
                <Show when={props.session.isGitWorktree}>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isReadOnlyTransfer()}
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      void mergeSessionWorktree(sessionId, directory);
                    }}
                  >
                    Merge changes
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    disabled={isReadOnlyTransfer()}
                    onClick={() => {
                      const sessionId = props.session.id;
                      const directory = props.session.directory;
                      props.state.close();
                      void moveSessionWorktreeResults(sessionId, directory);
                    }}
                  >
                    Migrate changes
                  </button>
                </Show>
              </Show>
              <div class="session-item-actions-separator" role="separator" />
              <button type="button" role="menuitem" onClick={() => void copySessionId()}>
                Copy session ID
              </button>
              <Show when={!props.session.parentID}>
                <div class="session-item-actions-separator" role="separator" />
                <Show when={canToggleArchived()}>
                  <button
                    type="button"
                    role="menuitem"
                    title={isArchived() ? undefined : 'Move to Archive until the next prompt'}
                    onClick={() => void toggleArchived()}
                  >
                    {isArchived() ? 'Move out of Archive' : 'Move to Archive'}
                  </button>
                </Show>
                <Show when={props.onHide}>
                  <button
                    type="button"
                    role="menuitem"
                    title="Hide the moved session's link here without deleting the conversation"
                    onClick={() => {
                      const sessionId = props.session.id;
                      const onHide = props.onHide;
                      props.state.close();
                      void onHide?.(sessionId);
                    }}
                  >
                    Hide from this list
                  </button>
                </Show>
                <button
                  type="button"
                  role="menuitem"
                  class="is-destructive"
                  onClick={() => {
                    const sessionId = props.session.id;
                    const onDelete = props.onDelete;
                    props.state.close();
                    void onDelete(sessionId);
                  }}
                >
                  Move to Recycle Bin
                </button>
              </Show>
            </>
          }
        >
          <form
            class="session-item-rename-form"
            onKeyDown={(event) => {
              // Keep the session list's Enter shortcut from cancelling native form submission.
              if (event.key === 'Enter') event.stopPropagation();
            }}
            onSubmit={(event) => {
              event.preventDefault();
              void submitRename();
            }}
          >
            <label for={`${props.inputIdPrefix}-${props.session.id}`}>Session name</label>
            <input
              ref={(element) => {
                renameInputRef = element;
                const selection = untrack(props.state.renameSelection);
                if (!selection) return;
                queueMicrotask(() => {
                  element.focus();
                  element.setSelectionRange(selection.start, selection.end);
                });
              }}
              id={`${props.inputIdPrefix}-${props.session.id}`}
              value={props.state.renameValue()}
              onInput={(event) => {
                props.state.setRenameValue(event.currentTarget.value);
                props.state.setRenameSelection({
                  start: event.currentTarget.selectionStart ?? event.currentTarget.value.length,
                  end: event.currentTarget.selectionEnd ?? event.currentTarget.value.length,
                });
              }}
              onSelect={(event) => updateRenameSelection(event.currentTarget)}
              onMouseUp={(event) => updateRenameSelection(event.currentTarget)}
              onKeyUp={(event) => updateRenameSelection(event.currentTarget)}
              disabled={props.state.renamePending() || isReadOnlyTransfer()}
            />
            <div class="session-item-rename-actions">
              <button type="button" onClick={props.state.close}>
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  !props.state.renameValue().trim() ||
                  props.state.renamePending() ||
                  isReadOnlyTransfer()
                }
              >
                Save
              </button>
            </div>
          </form>
        </Show>
      </div>
    </Portal>
  );
}
