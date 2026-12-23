import { describe, expect, it } from 'vitest';
import { appendPromptTextAttachments, splitPromptTextAttachments } from './prompt-text-attachments';
import {
  formatReviewComment,
  parseReviewCommentIds,
  parseReviewCommentInputs,
  reviewCommentEntries,
  reviewCommentIdFromPath,
  reviewCommentPath,
  type ReviewCommentInput,
} from './review-comments';

const comment: ReviewCommentInput = {
  id: 'comment-1',
  repository: '/work/api',
  path: '/work/api/src/Order.java',
  relativePath: 'api/src/Order.java',
  side: 'new',
  source: 'unstaged',
  lineRanges: [{ startLine: 40, endLine: 41 }],
  excerpt: '- if (x) {\n+ if (x != null) {\n',
  comment: '  Why check null here and not in apply()?  ',
};

describe('review comments', () => {
  it('formats the text the agent receives', () => {
    expect(formatReviewComment(comment)).toBe(
      [
        'Review comment',
        '',
        'File: api/src/Order.java',
        'Path: /work/api/src/Order.java',
        'Diff: unstaged, new side, lines 40-41',
        '',
        '> - if (x) {',
        '> + if (x != null) {',
        '',
        'Comment:',
        'Why check null here and not in apply()?',
      ].join('\n')
    );
  });

  it('names a single line and several ranges and omits an empty excerpt', () => {
    expect(
      formatReviewComment({ ...comment, lineRanges: [{ startLine: 7, endLine: 7 }] })
    ).toContain('Diff: unstaged, new side, line 7\n');
    const text = formatReviewComment({
      ...comment,
      side: 'old',
      source: 'staged',
      excerpt: '',
      lineRanges: [
        { startLine: 3, endLine: 3 },
        { startLine: 9, endLine: 12 },
      ],
    });
    expect(text).toContain('Diff: staged, old side, lines 3, 9-12\n\nComment:\n');
  });

  it('accepts valid items and rejects each invalid one with a reason', () => {
    const result = parseReviewCommentInputs([
      comment,
      { ...comment, id: '' },
      { ...comment, id: 'bad-range', lineRanges: [{ startLine: 5, endLine: 4 }] },
      {
        ...comment,
        id: 'too-many-ranges',
        lineRanges: Array.from({ length: 101 }, (_, index) => ({
          startLine: index + 1,
          endLine: index + 1,
        })),
      },
      { ...comment, id: 'blank', comment: '   ' },
      { ...comment, id: 'side', side: 'left' },
      { ...comment, id: 'huge', comment: 'x'.repeat(70 * 1024) },
      { ...comment, comment: 'duplicate' },
      'not an object',
    ]);

    expect(result.inputs).toEqual([comment]);
    expect(result.rejected.map((item) => item.id)).toEqual([
      '',
      'bad-range',
      'too-many-ranges',
      'blank',
      'side',
      'huge',
      'comment-1',
      '',
    ]);
    expect(result.rejected.every((item) => item.reason.length > 0)).toBe(true);
  });

  it('accepts a comment on the whole file and quotes no lines for it', () => {
    const wholeFile = {
      ...comment,
      id: 'whole-file',
      lineRanges: [],
      comment: 'Split this class.',
    };
    expect(parseReviewCommentInputs([wholeFile]).inputs).toEqual([wholeFile]);
    expect(formatReviewComment(wholeFile)).toBe(
      [
        'Review comment',
        '',
        'File: api/src/Order.java',
        'Path: /work/api/src/Order.java',
        'Diff: unstaged, new side, whole file',
        '',
        'Comment:',
        'Split this class.',
      ].join('\n')
    );
  });

  it('rejects everything when the argument is not a small array', () => {
    expect(parseReviewCommentInputs(comment)).toEqual({
      inputs: [],
      rejected: [{ id: 'comment-1', reason: expect.any(String) }],
    });
    expect(parseReviewCommentInputs(Array.from({ length: 101 }, () => comment)).inputs).toEqual([]);
  });

  it('keeps the comment ID in the attachment path', () => {
    const path = reviewCommentPath('comment-1');
    expect(reviewCommentIdFromPath(path)).toBe('comment-1');
    expect(reviewCommentIdFromPath('opencode-paste:comment-1')).toBeNull();
    expect(
      reviewCommentEntries([
        { path, relativePath: 'review-comment-1a2b3c4d.txt' },
        { path: 'opencode-paste:x', relativePath: 'pasted-text-1a2b3c4d.txt' },
        { path, relativePath: 'renamed.txt' },
      ])
    ).toEqual([{ id: 'comment-1', name: 'review-comment-1a2b3c4d.txt' }]);
  });

  it('keeps IDs apart that path normalization would merge', () => {
    const ids = ['a/b', 'a\\b', 'a/b/', 'A/B', '%2F'];
    const paths = ids.map(reviewCommentPath);
    expect(new Set(paths).size).toBe(ids.length);
    expect(paths.every((path) => !/[\\/]/.test(path))).toBe(true);
    expect(paths.map(reviewCommentIdFromPath)).toEqual(ids);
    expect(reviewCommentIdFromPath('opencode-review-comment:%E0%A4%A')).toBeNull();
  });

  it('caps the text one call adds at the draft limit', () => {
    const big = { ...comment, comment: 'x'.repeat(60 * 1024) };
    const result = parseReviewCommentInputs(
      Array.from({ length: 5 }, (_, index) => ({ ...big, id: `big-${index}` }))
    );
    expect(result.inputs.map((input) => input.id)).toEqual(['big-0', 'big-1', 'big-2', 'big-3']);
    expect(result.rejected.map((item) => item.id)).toEqual(['big-4']);
  });

  it('accepts unique valid IDs to remove', () => {
    expect(parseReviewCommentIds(['a', 'a', '', 42, 'line\nbreak', 'b'])).toEqual(['a', 'b']);
    expect(parseReviewCommentIds('a')).toEqual([]);
  });

  it('travels as a prompt text attachment that survives compaction', () => {
    const attachment = { name: 'review-comment-1a2b3c4d.txt', text: formatReviewComment(comment) };
    expect(splitPromptTextAttachments(appendPromptTextAttachments('Fix it', [attachment]))).toEqual(
      { text: 'Fix it', attachments: [attachment] }
    );
  });
});
