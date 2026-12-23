import type { DroppedFile } from '../../shared/protocol';
import { reviewCommentEntries, type ReviewCommentDraftEntry } from '../../shared/review-comments';
import { postMessage } from './bridge';

type FileNames = ReadonlyArray<Pick<DroppedFile, 'path' | 'relativePath'>>;

/**
 * Tells the extension which Flat Review comments this view still holds, so it can report the
 * ones that left unsent. A send in progress holds its comments: the composer drops them before
 * OpenCode accepts the prompt, and restores them when the send fails.
 */
let draftFiles: FileNames = [];
let editBackupFiles: FileNames = [];
const sending = new Set<FileNames>();
let reported: string | undefined;

export function reportReviewCommentDraft(files: FileNames) {
  draftFiles = files;
  report();
}

/** The draft an inline message edit put aside still holds its comments. */
export function reportReviewCommentEditBackup(files: FileNames) {
  editBackupFiles = files;
  report();
}

/** Keeps the comments of a send in progress; call the result once the send settles. */
export function holdSendingReviewComments(files: FileNames): () => void {
  if (reviewCommentEntries(files).length === 0) return () => {};
  const held = [...files];
  sending.add(held);
  report();
  return () => {
    sending.delete(held);
    report();
  };
}

/** OpenCode had accepted a queued message whose send the extension lost track of. */
export function reportSentReviewComments(files: FileNames) {
  const comments = reviewCommentEntries(files);
  if (comments.length > 0) postMessage({ type: 'review-comments/sent', payload: { comments } });
}

function report() {
  const entries = new Map<string, ReviewCommentDraftEntry>();
  for (const files of [draftFiles, editBackupFiles, ...sending]) {
    // A send in progress can hold an older version of a comment the draft holds too.
    for (const entry of reviewCommentEntries(files))
      entries.set(`${entry.id}\0${entry.name}`, entry);
  }
  const comments = [...entries.values()].toSorted(
    (a, b) => a.id.localeCompare(b.id) || a.name.localeCompare(b.name)
  );
  const key = JSON.stringify(comments);
  if (key === reported) return;
  reported = key;
  postMessage({ type: 'review-comments/draft', payload: { comments } });
}
