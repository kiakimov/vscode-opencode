/* oxlint-disable anti-slop/no-unknown-parameters -- Another extension supplies the review comments; this module parses them. */
import { MAX_PASTED_TEXT_BYTES, MAX_PASTED_TEXT_TOTAL_BYTES, pastedTextBytes } from './pasted-text';
import { asRecord, isString } from './type-utils';

/** One review comment that Flat Review attaches to the OpenCode composer. */
export interface ReviewCommentInput {
  /** Stable identifier assigned by Flat Review; unique within one VS Code window. */
  id: string;
  /** Absolute path of the repository root. */
  repository: string;
  /** Absolute path of the file in the working tree. */
  path: string;
  /** Path relative to the workspace folder, for display. */
  relativePath: string;
  /** Diff side of the lines: `old` is HEAD or index, `new` is index or working tree. */
  side: 'old' | 'new';
  /** Diff the comment belongs to: unstaged (index to working tree) or staged (HEAD to index). */
  source: 'unstaged' | 'staged';
  /** 1-based inclusive line ranges on the given side; empty for a comment on the whole file. */
  lineRanges: Array<{ startLine: number; endLine: number }>;
  /** Commented diff lines with `+`, `-` or space markers. */
  excerpt: string;
  /** Comment text entered by the user. */
  comment: string;
}

/** Result of `opencode.chat.addReviewComments`. */
export interface AddReviewCommentsResult {
  accepted: string[];
  rejected: Array<{ id: string; reason: string }>;
}

/** What happened to review comments that left the draft. */
export interface ReviewCommentsChange {
  ids: string[];
  /** `sent`: OpenCode accepted a prompt with them; `removed`: they left the draft unsent. */
  state: 'sent' | 'removed';
}

/** Public API that `activate()` returns to other extensions; the event is a `vscode.Event`. */
export interface OpenCodeApi {
  readonly apiVersion: 1;
  readonly onDidChangeReviewComments: (
    listener: (change: ReviewCommentsChange) => void,
    thisArgs?: unknown,
    disposables?: Array<{ dispose(): void }>
  ) => { dispose(): void };
}

/** Valid review comments of one command call and the reasons for the others. */
export interface ParsedReviewComments {
  inputs: ReviewCommentInput[];
  rejected: AddReviewCommentsResult['rejected'];
}

/** A review comment attachment as the composer reports it to the extension. */
export interface ReviewCommentDraftEntry {
  id: string;
  /** Attachment name the prompt carries, such as `review-comment-1a2b3c4d.txt`. */
  name: string;
}

export const MAX_REVIEW_COMMENTS_PER_CALL = 100;
export const MAX_REVIEW_COMMENT_ID_LENGTH = 256;
const MAX_PATH_LENGTH = 4096;
const MAX_LINE_RANGES = 100;
const PATH_PREFIX = 'opencode-review-comment:';
export const DRAFT_LIMIT_REASON =
  'Text attachments, review comments included, are limited to 256 KB per draft.';
const HEADER = 'Review comment\n\n';

/**
 * The attachment path carries the comment ID, so drafts and queued messages keep it. Encoding
 * keeps path normalization from merging IDs such as `a/b`, `a\\b`, and `a/b/`.
 */
export function reviewCommentPath(id: string): string {
  return `${PATH_PREFIX}${encodeURIComponent(id)}`;
}

export function reviewCommentIdFromPath(path: string): string | null {
  if (!path.startsWith(PATH_PREFIX) || path.length === PATH_PREFIX.length) return null;
  try {
    return decodeURIComponent(path.slice(PATH_PREFIX.length));
  } catch {
    return null;
  }
}

export function isReviewCommentFilename(name: string): boolean {
  return /^review-comment-[a-f0-9]{8}\.txt$/.test(name);
}

/** Review comment attachments among composer or queued files, which can come from storage. */
export function reviewCommentEntries(files: readonly unknown[]): ReviewCommentDraftEntry[] {
  return files.flatMap((file) => {
    const record = asRecord(file);
    const { path, relativePath } = record ?? {};
    if (!isString(path) || !isString(relativePath)) return [];
    const id = reviewCommentIdFromPath(path);
    return id && isReviewCommentFilename(relativePath) ? [{ id, name: relativePath }] : [];
  });
}

/** Validates the untrusted argument of `opencode.chat.removeReviewComments`. */
export function parseReviewCommentIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const valid = ids.filter((id): id is string => isSingleLine(id, MAX_REVIEW_COMMENT_ID_LENGTH));
  return [...new Set(valid)].slice(0, MAX_REVIEW_COMMENTS_PER_CALL);
}

/** Validates the untrusted argument of `opencode.chat.addReviewComments` item by item. */
export function parseReviewCommentInputs(items: unknown): ParsedReviewComments {
  const values: unknown[] = Array.isArray(items) ? items : [items];
  const idOf = (value: unknown) => {
    const id = asRecord(value)?.id;
    return isString(id) ? id : '';
  };
  if (!Array.isArray(items) || items.length > MAX_REVIEW_COMMENTS_PER_CALL) {
    const reason = `Pass an array of at most ${MAX_REVIEW_COMMENTS_PER_CALL} review comments.`;
    return { inputs: [], rejected: values.map((value) => ({ id: idOf(value), reason })) };
  }
  const inputs: ReviewCommentInput[] = [];
  const rejected: AddReviewCommentsResult['rejected'] = [];
  let bytes = 0;
  for (const value of values) {
    const parsed = parseReviewCommentInput(value);
    if ('reason' in parsed) {
      rejected.push({ id: idOf(value), reason: parsed.reason });
    } else if (inputs.some((input) => input.id === parsed.input.id)) {
      rejected.push({ id: parsed.input.id, reason: 'The id repeats in this call.' });
    } else if (bytes + parsed.bytes > MAX_PASTED_TEXT_TOTAL_BYTES) {
      rejected.push({ id: parsed.input.id, reason: DRAFT_LIMIT_REASON });
    } else {
      bytes += parsed.bytes;
      inputs.push(parsed.input);
    }
  }
  return { inputs, rejected };
}

function parseReviewCommentInput(
  value: unknown
): { input: ReviewCommentInput; bytes: number } | { reason: string } {
  const record = asRecord(value);
  if (!record) return { reason: 'The review comment must be an object.' };
  const { id, repository, path, relativePath, side, source, lineRanges, excerpt, comment } = record;
  if (!isSingleLine(id, MAX_REVIEW_COMMENT_ID_LENGTH)) {
    return { reason: 'The id must be a nonempty single line of at most 256 characters.' };
  }
  if (
    !isSingleLine(repository, MAX_PATH_LENGTH) ||
    !isSingleLine(path, MAX_PATH_LENGTH) ||
    !isSingleLine(relativePath, MAX_PATH_LENGTH)
  ) {
    return { reason: 'repository, path, and relativePath must be nonempty single lines.' };
  }
  if (side !== 'old' && side !== 'new') return { reason: "side must be 'old' or 'new'." };
  if (source !== 'unstaged' && source !== 'staged') {
    return { reason: "source must be 'unstaged' or 'staged'." };
  }
  const ranges = parseLineRanges(lineRanges);
  if (!ranges) {
    return {
      reason: `lineRanges must hold at most ${MAX_LINE_RANGES} ranges of positive integers with startLine <= endLine.`,
    };
  }
  if (!isString(excerpt)) return { reason: 'excerpt must be a string.' };
  if (!isString(comment) || !comment.trim()) return { reason: 'comment must not be empty.' };
  const input: ReviewCommentInput = {
    id,
    repository,
    path,
    relativePath,
    side,
    source,
    lineRanges: ranges,
    excerpt,
    comment,
  };
  const bytes = pastedTextBytes(formatReviewComment(input));
  if (bytes > MAX_PASTED_TEXT_BYTES) return { reason: 'The review comment is larger than 64 KB.' };
  return { input, bytes };
}

/** The text the agent receives for one review comment. */
export function formatReviewComment(input: ReviewCommentInput): string {
  const lines = input.lineRanges
    .map((range) =>
      range.startLine === range.endLine
        ? `${range.startLine}`
        : `${range.startLine}-${range.endLine}`
    )
    .join(', ');
  const single = input.lineRanges.length === 1 && !lines.includes('-');
  // A comment on the whole file has no lines, so it quotes none.
  const wholeFile = input.lineRanges.length === 0;
  const excerpt = wholeFile ? '' : input.excerpt.replace(/\s+$/, '');
  return [
    `${HEADER}File: ${input.relativePath}`,
    `Path: ${input.path}`,
    `Diff: ${input.source}, ${input.side} side, ${wholeFile ? 'whole file' : `${single ? 'line' : 'lines'} ${lines}`}`,
    ...(excerpt ? [`\n${excerpt.replace(/^/gm, '> ')}`] : []),
    `\nComment:\n${input.comment.trim()}`,
  ].join('\n');
}

function isSingleLine(value: unknown, maxLength: number): value is string {
  return isString(value) && !!value.trim() && value.length <= maxLength && !/[\r\n]/.test(value);
}

function parseLineRanges(value: unknown): ReviewCommentInput['lineRanges'] | null {
  if (!Array.isArray(value) || value.length > MAX_LINE_RANGES) return null;
  const ranges: ReviewCommentInput['lineRanges'] = [];
  for (const item of value) {
    const range = asRecord(item);
    const startLine = range?.startLine;
    const endLine = range?.endLine;
    if (
      !Number.isSafeInteger(startLine) ||
      !Number.isSafeInteger(endLine) ||
      Number(startLine) < 1 ||
      Number(endLine) < Number(startLine)
    ) {
      return null;
    }
    ranges.push({ startLine: Number(startLine), endLine: Number(endLine) });
  }
  return ranges;
}
