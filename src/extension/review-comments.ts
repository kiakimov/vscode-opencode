import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { DroppedFile, QueuedMessageSnapshot } from '../shared/protocol';
import {
  formatReviewComment,
  isReviewCommentFilename,
  reviewCommentEntries,
  reviewCommentPath,
  type ReviewCommentDraftEntry,
  type ReviewCommentInput,
  type ReviewCommentsChange,
} from '../shared/review-comments';

/**
 * The attachment for a review comment. The path keeps the ID, so a draft replaces the comment in
 * place. The name follows the text, so a sent version cannot be mistaken for a newer one.
 */
export function createReviewCommentFile(input: ReviewCommentInput): DroppedFile {
  const text = formatReviewComment(input);
  const hash = createHash('sha256').update(input.id).update('\0').update(text).digest('hex');
  return {
    path: reviewCommentPath(input.id),
    relativePath: `review-comment-${hash.slice(0, 8)}.txt`,
    type: 'file',
    pastedText: text,
  };
}

/**
 * Tells Flat Review what became of the review comments it attached. Chat views report the
 * comments in their draft and in their sends in progress; the queue holds the rest. A comment
 * that leaves all of them without an accepted prompt is removed.
 */
export class ReviewComments implements vscode.Disposable {
  /** Waits out the gap between a composer clearing and its queue update or send. */
  static readonly SETTLE_MS = 1000;
  /** Sent versions remembered to ignore drafts that still show them while their send settles. */
  private static readonly MAX_SENT_NAMES = 1000;

  private readonly changes = new vscode.EventEmitter<ReviewCommentsChange>();
  readonly onDidChange = this.changes.event;
  /** Review comments each chat view last reported, by view ID. */
  private readonly views = new Map<string, ReviewCommentDraftEntry[]>();
  /** Views that received a comment and have not reported it yet: ID to view ID. */
  private readonly assigned = new Map<string, string>();
  /** Comments seen since activation without a `sent` or `removed` event yet: ID to name. */
  private readonly pending = new Map<string, string>();
  /** Attachment names of sent versions, oldest first. */
  private readonly sentNames = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly queuedMessages: () => readonly QueuedMessageSnapshot[]) {
    this.queueChanged();
  }

  /** The chat view that holds a comment in its draft or was just given it, if any. */
  ownerOf(id: string): string | undefined {
    return this.holdersOf(id)[0];
  }

  /** Every chat view that reported a comment or was just given it. */
  holdersOf(id: string): string[] {
    const holders = [...this.views]
      .filter(([, entries]) => entries.some((entry) => entry.id === id))
      .map(([viewId]) => viewId);
    const assigned = this.assigned.get(id);
    return assigned && !holders.includes(assigned) ? [...holders, assigned] : holders;
  }

  /**
   * A chat view received a comment; it owns the comment until its report says otherwise.
   * Attaching a sent version again makes it trackable again.
   */
  attach(file: Pick<DroppedFile, 'path' | 'relativePath'>, viewId: string) {
    const [entry] = reviewCommentEntries([file]);
    if (!entry) return;
    this.assigned.set(entry.id, viewId);
    this.sentNames.delete(entry.name);
  }

  report(viewId: string, entries: ReviewCommentDraftEntry[]) {
    this.views.set(viewId, entries);
    for (const entry of entries) this.assigned.delete(entry.id);
    this.track(entries);
    this.schedule();
  }

  /** A chat view closed for good, together with its draft. */
  forgetView(viewId: string) {
    for (const [id, owner] of this.assigned) {
      if (owner === viewId) this.assigned.delete(id);
    }
    if (this.views.delete(viewId)) this.schedule();
  }

  queueChanged() {
    this.track(this.queuedEntries());
    this.schedule();
  }

  /**
   * OpenCode accepted a prompt with these attachment names. `entries` names comments the caller
   * knows from the prompt itself, such as a queued message found in the session history.
   */
  markSent(filenames: readonly string[], entries: readonly ReviewCommentDraftEntry[] = []) {
    const names = new Set(filenames.filter(isReviewCommentFilename));
    if (names.size === 0) return;
    const known = [
      ...entries,
      ...[...this.pending].map(([id, name]) => ({ id, name })),
      ...[...this.views.values()].flat(),
      ...this.queuedEntries(),
    ];
    const ids = [...new Set(known.flatMap((entry) => (names.has(entry.name) ? [entry.id] : [])))];
    if (ids.length === 0) return;
    for (const name of names) this.sentNames.add(name);
    for (const name of [...this.sentNames].slice(0, -ReviewComments.MAX_SENT_NAMES)) {
      this.sentNames.delete(name);
    }
    // A newer version of the comment in a draft or the queue keeps it pending, and Flat Review
    // keeps its thread, until that version is sent or removed.
    const sent = ids.filter((id) => {
      const current = this.pending.get(id);
      return current === undefined || names.has(current);
    });
    for (const id of sent) this.pending.delete(id);
    if (sent.length > 0) this.changes.fire({ ids: sent, state: 'sent' });
  }

  dispose() {
    clearTimeout(this.timer);
    this.changes.dispose();
  }

  private track(entries: readonly ReviewCommentDraftEntry[]) {
    for (const entry of entries) {
      if (!this.sentNames.has(entry.name)) this.pending.set(entry.id, entry.name);
    }
  }

  private queuedEntries() {
    return reviewCommentEntries(this.queuedMessages().flatMap((message) => message.droppedFiles));
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.settle(), ReviewComments.SETTLE_MS);
  }

  private settle() {
    this.timer = undefined;
    const present = new Set(
      [...[...this.views.values()].flat(), ...this.queuedEntries()].map((entry) => entry.id)
    );
    const removed = [...this.pending.keys()].filter((id) => !present.has(id));
    if (removed.length === 0) return;
    for (const id of removed) this.pending.delete(id);
    this.changes.fire({ ids: removed, state: 'removed' });
  }
}
