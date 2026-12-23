import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewMessage } from '../../shared/protocol';
import { flush as flushSolid } from 'solid-js';
import {
  applyReviewCommentsToEditBackup,
  clearMessageEditDraftBackup,
  getMessageEditDraftBackup,
  setMessageEditDraftBackup,
} from './message-edit-state';
import {
  holdSendingReviewComments,
  reportReviewCommentDraft,
  reportReviewCommentEditBackup,
  reportSentReviewComments,
} from './review-comment-drafts';
import { addContextFile, clearContextFiles } from './state-attachments';

const comment = (id: string) => ({
  path: `opencode-review-comment:${id}`,
  relativePath: `review-comment-${id}.txt`,
  type: 'file' as const,
  pastedText: 'Review comment',
});

describe('review comment drafts', () => {
  let send: ReturnType<typeof vi.fn<(message: WebviewMessage) => void>>;
  const reports = () =>
    send.mock.calls.flatMap(([message]) =>
      message.type === 'review-comments/draft' ? [message.payload.comments.map((c) => c.id)] : []
    );

  beforeEach(() => {
    send = vi.fn<(message: WebviewMessage) => void>();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    (window as { __sendToExtension?: typeof send }).__sendToExtension = send;
    reportReviewCommentEditBackup([]);
    reportReviewCommentDraft([]);
    send.mockClear();
  });

  afterEach(() => {
    clearContextFiles();
    flushSolid();
    // SAFETY: The fixture provides the unknown fields read by this statement.
    delete (window as { __sendToExtension?: unknown }).__sendToExtension;
  });

  it('reports the comments of the composer whenever its attachments change', () => {
    addContextFile(comment('aaaaaaaa'));
    addContextFile({ path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' });
    addContextFile(comment('bbbbbbbb'));
    clearContextFiles();
    flushSolid();

    // The plain file changes nothing the extension tracks, so it sends no report.
    expect(reports()).toEqual([['aaaaaaaa'], ['aaaaaaaa', 'bbbbbbbb'], []]);
  });

  it('applies changes from the extension to the draft an inline edit put aside', () => {
    const plain = { path: '/repo/a.ts', relativePath: 'a.ts', type: 'file' as const };
    setMessageEditDraftBackup({
      text: 'draft',
      files: [comment('aaaaaaaa'), comment('bbbbbbbb'), plain],
      images: [],
      terminalSelection: null,
    });
    try {
      const edited = { ...comment('aaaaaaaa'), pastedText: 'Edited' };
      // The edited message keeps the active composer; new comments still go there.
      expect(applyReviewCommentsToEditBackup([edited, comment('cccccccc')])).toEqual([
        comment('cccccccc'),
      ]);
      applyReviewCommentsToEditBackup([], comment('bbbbbbbb').path);

      expect(getMessageEditDraftBackup()?.files).toEqual([edited, plain]);
      expect(reports().at(-1)).toEqual(['aaaaaaaa']);
    } finally {
      clearMessageEditDraftBackup();
    }
    expect(applyReviewCommentsToEditBackup([comment('aaaaaaaa')])).toEqual([comment('aaaaaaaa')]);
  });

  it('confirms the comments of a queued message OpenCode had already accepted', () => {
    reportSentReviewComments([comment('aaaaaaaa'), { path: '/repo/a.ts', relativePath: 'a.ts' }]);
    reportSentReviewComments([{ path: '/repo/a.ts', relativePath: 'a.ts' }]);

    expect(send.mock.calls.map(([message]) => message)).toEqual([
      {
        type: 'review-comments/sent',
        payload: { comments: [{ id: 'aaaaaaaa', name: 'review-comment-aaaaaaaa.txt' }] },
      },
    ]);
  });

  it('keeps the comments of a send in progress and of a draft an inline edit put aside', () => {
    reportReviewCommentDraft([comment('aaaaaaaa')]);
    const release = holdSendingReviewComments([comment('aaaaaaaa')]);
    // The composer clears before OpenCode accepts the prompt.
    reportReviewCommentDraft([]);
    reportReviewCommentEditBackup([comment('bbbbbbbb')]);
    release();
    reportReviewCommentEditBackup([]);

    expect(reports()).toEqual([['aaaaaaaa'], ['aaaaaaaa', 'bbbbbbbb'], ['bbbbbbbb'], []]);
  });
});
