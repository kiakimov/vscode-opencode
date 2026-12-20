import { createSignal } from 'solid-js';
import type { ExtensionContext } from '../../shared/extension-context';
import type {
  ChatModelSelection,
  DroppedFile,
  InlineProblemAttachment,
} from '../../shared/protocol';
import type { AttachedDiagnostics, ClipboardImage, NativePdfAttachment } from './app-state-types';
import type { IssueAttachment } from './editor-problems';
import { STORAGE_KEYS, writeStored } from './state-storage';
import { reportReviewCommentEditBackup } from './review-comment-drafts';
import { reviewCommentIdFromPath } from '../../shared/review-comments';

export type MessageEditContext = {
  files: DroppedFile[];
  images: ClipboardImage[];
  pdfs?: NativePdfAttachment[];
  terminalSelection: { text: string; terminalName: string } | null;
  issues?: IssueAttachment;
  attachedDiagnostics?: AttachedDiagnostics;
  inlineProblems?: InlineProblemAttachment[];
  extensionContexts?: ExtensionContext[];
};

export type MessageEditDraftBackup = MessageEditContext & { text: string };

export type MessageEditRequest = {
  messageId: string;
  sessionId: string;
  text: string;
  context: MessageEditContext;
  model: ChatModelSelection | null;
  agent: string | null;
};

const [editingMessage, setEditingMessage] = createSignal<MessageEditRequest | null>(null);
let messageEditDraftBackup: MessageEditDraftBackup | null = null;

// DOM node inside the edited message row that hosts the relocated composer.
// Null when no row currently offers an inline slot (not editing, or the row
// is virtualized away) - the composer then falls back to its bottom slot.
// Rows unregister their slot from cleanup when they unmount.
const [inlineEditMount, setInlineEditMount] = createSignal<HTMLElement | null>(null, {
  ownedWrite: true,
});

export { editingMessage, inlineEditMount };

export function registerInlineEditMount(element: HTMLElement) {
  setInlineEditMount(element);
}

export function unregisterInlineEditMount(element: HTMLElement) {
  setInlineEditMount((current) => (current === element ? null : current));
}

export function editingMessageId() {
  return editingMessage()?.messageId ?? null;
}

export function startEditingMessage(
  messageId: string,
  sessionId: string,
  text: string,
  context: MessageEditContext = { files: [], images: [], terminalSelection: null },
  model: ChatModelSelection | null = null,
  agent: string | null = null
) {
  if (!editingMessage()) clearMessageEditDraftBackup();
  setEditingMessage({ messageId, sessionId, text, context, model, agent });
}

export function stopEditingMessage(messageId: string) {
  const current = editingMessage();
  if (current?.messageId !== messageId) return;
  setEditingMessage(null);
  clearMessageEditDraftBackup();
}

export function resetMessageEditState() {
  setEditingMessage(null);
  clearMessageEditDraftBackup();
}

export function getMessageEditDraftBackup() {
  return messageEditDraftBackup;
}

export function setMessageEditDraftBackup(backup: MessageEditDraftBackup) {
  messageEditDraftBackup = backup;
  // A view recreated during the edit returns this draft; images stay with the extension.
  writeStored(STORAGE_KEYS.messageEditDraftText, backup.text);
  writeStored(STORAGE_KEYS.messageEditDraftFiles, backup.files.length > 0 ? backup.files : null);
  reportReviewCommentEditBackup(backup.files);
}

/**
 * Applies a Flat Review comment change from the extension to the draft an inline edit put
 * aside, when that draft holds the comment. Returns the files the active composer takes.
 */
export function applyReviewCommentsToEditBackup(
  files: readonly DroppedFile[],
  removedPath?: string
): DroppedFile[] {
  const backup = messageEditDraftBackup;
  if (!backup) return [...files];
  const held = (path: string) =>
    reviewCommentIdFromPath(path) !== null && backup.files.some((file) => file.path === path);
  const replaced = files.filter((file) => held(file.path));
  if (replaced.length === 0 && !(removedPath && held(removedPath))) return [...files];
  setMessageEditDraftBackup({
    ...backup,
    files: backup.files.flatMap((file) =>
      file.path === removedPath ? [] : [replaced.find((next) => next.path === file.path) ?? file]
    ),
  });
  return files.filter((file) => !held(file.path));
}

export function clearMessageEditDraftBackup() {
  messageEditDraftBackup = null;
  writeStored(STORAGE_KEYS.messageEditDraftText, null);
  writeStored(STORAGE_KEYS.messageEditDraftFiles, null);
  reportReviewCommentEditBackup([]);
}
