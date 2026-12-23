/* oxlint-disable anti-slop/no-module-mocking -- The test VS Code module has no EventEmitter; this one delivers events synchronously. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueuedMessageSnapshot } from '../shared/protocol';
import type { ReviewCommentInput, ReviewCommentsChange } from '../shared/review-comments';
import { createReviewCommentFile, ReviewComments } from './review-comments';

vi.mock('vscode', () => ({
  EventEmitter: class<T> {
    private readonly listeners = new Set<(value: T) => void>();
    event = (listener: (value: T) => void) => {
      this.listeners.add(listener);
      return { dispose: () => this.listeners.delete(listener) };
    };
    fire(value: T) {
      for (const listener of this.listeners) listener(value);
    }
    dispose() {
      this.listeners.clear();
    }
  },
}));

const input: ReviewCommentInput = {
  id: 'comment-1',
  repository: '/repo',
  path: '/repo/a.ts',
  relativePath: 'a.ts',
  side: 'new',
  source: 'unstaged',
  lineRanges: [{ startLine: 1, endLine: 1 }],
  excerpt: '+ a',
  comment: 'Why?',
};
const first = createReviewCommentFile(input);
const second = createReviewCommentFile({ ...input, id: 'comment-2' });
const queued = (file: typeof first): QueuedMessageSnapshot => ({
  id: 'q1',
  sessionId: 's',
  text: '',
  droppedFiles: [file],
  clipboardImages: [],
  terminalSelection: null,
});
const entry = (file: typeof first) => ({
  id: file.path.slice('opencode-review-comment:'.length),
  name: file.relativePath,
});

describe('createReviewCommentFile', () => {
  it('keeps the path of an ID and names each version of its text', () => {
    const edited = createReviewCommentFile({ ...input, comment: 'Edited' });
    expect(edited.path).toBe(first.path);
    expect(createReviewCommentFile(input)).toEqual(first);
    expect(edited.relativePath).not.toBe(first.relativePath);
    expect(first.relativePath).toMatch(/^review-comment-[a-f0-9]{8}\.txt$/);
    expect(second.relativePath).not.toBe(first.relativePath);
    expect(edited.pastedText).toContain('Comment:\nEdited');
  });
});

describe('ReviewComments', () => {
  let queue: QueuedMessageSnapshot[];
  let comments: ReviewComments;
  let changes: ReviewCommentsChange[];

  beforeEach(() => {
    vi.useFakeTimers();
    queue = [];
    comments = new ReviewComments(() => queue);
    changes = [];
    comments.onDidChange((change) => changes.push(change));
  });

  afterEach(() => {
    comments.dispose();
    vi.useRealTimers();
  });

  const settle = () => vi.advanceTimersByTime(ReviewComments.SETTLE_MS);

  it('reports a comment removed once no draft or queue holds it', () => {
    comments.report('sidebar', [entry(first), entry(second)]);
    settle();
    comments.report('sidebar', [entry(second)]);
    expect(changes).toEqual([]);
    settle();

    expect(changes).toEqual([{ ids: ['comment-1'], state: 'removed' }]);
    expect(comments.ownerOf('comment-2')).toBe('sidebar');
    expect(comments.ownerOf('comment-1')).toBeUndefined();
  });

  it('keeps a comment that moved from the draft to the queue', () => {
    comments.report('sidebar', [entry(first)]);
    comments.report('sidebar', []);
    queue = [queued(first)];
    comments.queueChanged();
    settle();
    expect(changes).toEqual([]);

    queue = [];
    comments.queueChanged();
    settle();
    expect(changes).toEqual([{ ids: ['comment-1'], state: 'removed' }]);
  });

  it('reports sent comments once, even when a draft still shows them until the send settles', () => {
    comments.report('sidebar', [entry(first)]);
    comments.markSent(['pasted-text-1a2b3c4d.txt', first.relativePath]);
    comments.report('sidebar', [entry(first)]);
    comments.report('sidebar', []);
    settle();

    expect(changes).toEqual([{ ids: ['comment-1'], state: 'sent' }]);
  });

  it('tracks a sent comment again after Flat Review attaches it again', () => {
    comments.report('sidebar', [entry(first)]);
    comments.markSent([first.relativePath]);
    comments.attach(first, 'sidebar');
    comments.report('sidebar', [entry(first)]);
    comments.report('sidebar', []);
    settle();

    expect(changes.map((change) => change.state)).toEqual(['sent', 'removed']);
  });

  it('reports only the newer version when a queued older version is sent', () => {
    const edited = createReviewCommentFile({ ...input, comment: 'Edited' });
    queue = [queued(first)];
    comments.queueChanged();
    comments.attach(edited, 'sidebar');
    comments.report('sidebar', [entry(edited)]);
    // OpenCode accepts the queued prompt before the webview drops it from the queue.
    comments.markSent([first.relativePath]);
    queue = [];
    comments.queueChanged();
    comments.report('sidebar', []);
    settle();

    expect(changes).toEqual([{ ids: ['comment-1'], state: 'removed' }]);

    comments.attach(edited, 'sidebar');
    comments.report('sidebar', [entry(edited)]);
    comments.markSent([edited.relativePath]);
    expect(changes.at(-1)).toEqual({ ids: ['comment-1'], state: 'sent' });
  });

  it('knows the owner of a comment before the view reports it', () => {
    comments.attach(first, 'editor-1');
    expect(comments.ownerOf('comment-1')).toBe('editor-1');
    comments.report('editor-2', [entry(first)]);
    expect(comments.holdersOf('comment-1')).toEqual(['editor-2']);
    comments.attach(second, 'editor-3');
    comments.forgetView('editor-3');
    expect(comments.ownerOf('comment-2')).toBeUndefined();
  });

  it('skips malformed queued attachments restored from storage', () => {
    // SAFETY: Storage can hold any JSON; these values model a corrupted queued snapshot.
    queue = [{ ...queued(first), droppedFiles: [{} as never, null as never, first] }];
    const restored = new ReviewComments(() => queue);
    try {
      restored.markSent([first.relativePath]);
    } finally {
      restored.dispose();
    }
    expect(() => comments.queueChanged()).not.toThrow();
  });

  it('ignores prompts without known review comments', () => {
    comments.markSent(['review-comment-00000000.txt', 'notes.txt']);
    expect(changes).toEqual([]);
  });

  it('finds queued comments that were never reported since activation', () => {
    queue = [queued(first)];
    comments.markSent([first.relativePath]);
    expect(changes).toEqual([{ ids: ['comment-1'], state: 'sent' }]);
  });

  it('removes the comments of a view that closed with its draft', () => {
    comments.report('editor-1', [entry(first)]);
    comments.report('sidebar', [entry(second)]);
    comments.forgetView('editor-1');
    settle();
    expect(changes).toEqual([{ ids: ['comment-1'], state: 'removed' }]);
  });
});
