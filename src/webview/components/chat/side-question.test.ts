import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, Session } from '../../types/index';
import type { ClipboardImage, NativePdfAttachment } from '../../lib/app-state-types';
import { fixture } from '../../test-fixtures';
import * as feedback from './SessionActionFeedback';
import {
  MAX_SIDE_QUESTION_ATTACHMENTS,
  MAX_SIDE_QUESTION_CONTEXT_LENGTH,
  MAX_SIDE_QUESTION_LENGTH,
  formatSideQuestion,
} from '../../../shared/side-question';
import {
  closeSideQuestion,
  openSideQuestion,
  sideQuestionUnavailableReason,
  sideQuestionView,
} from './side-question';
import { inputText, resetDefaultAppState, setInputText, setState, state } from '../../lib/state';

beforeEach(() => {
  resetDefaultAppState();
  flushSolid();
  setInputText('');
  flushSolid();
  closeSideQuestion();
  flushSolid();
  setState(storePath('serverStatus', { state: 'running', url: 'mock://opencode' }));
  flushSolid();
  setState(storePath('sessions', [fixture<Session>({ id: 'ses_side', directory: '/repo' })]));
  flushSolid();
  setState(storePath('activeSessionId', 'ses_side'));
  flushSolid();
  setState(storePath('currentDocumentEnabled', true));
  flushSolid();
  setState(
    storePath('allAgents', [fixture<Agent>({ name: 'explore' }), fixture<Agent>({ name: 'build' })])
  );
  flushSolid();
  vi.spyOn(feedback, 'showSessionActionFeedback').mockImplementation(() => {});
});

afterEach(() => {
  closeSideQuestion();
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
});

describe('side-question prompt compatibility and context', () => {
  it('allows side questions after a move despite stale availability metadata', () => {
    setState(
      storePath('sessions', 0, 'transfer', { originDirectory: '/origin', available: false })
    );
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
  });

  it.each([
    ['/btw @explore Why?', 'subagents'],
    ['/btw /test example', 'commands'],
    ['/btw session:ses_other Why?', 'other conversations'],
  ])('blocks incompatible inline content in %s without losing the draft', (text, reason) => {
    setInputText(text);
    flushSolid();
    expect(sideQuestionUnavailableReason()).toContain(reason);
    expect(openSideQuestion(text)).toBe(false);
    flushSolid();
    expect(inputText()).toBe(text);
    expect(sideQuestionView()).toBeNull();
  });

  it('asks with an inline skill and keeps the skill marker in the question', () => {
    setInputText('/btw $[docs] Why?');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('$[docs] Why?')).toBe(true);
    flushSolid();
    expect(sideQuestionView()).toMatchObject({ question: '$[docs] Why?' });
    // The skill goes as a native skill, not as an instruction to call the skill tool.
    expect(sideQuestionView()?.context ?? '').not.toContain('Use the skill tool');
  });

  it('does not copy skill instructions from the main draft into an empty side question', () => {
    setInputText('$[docs] Draft for later');
    flushSolid();
    expect(openSideQuestion()).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('');
    expect(sideQuestionView()?.context ?? '').not.toContain('Use the skill tool');
    expect(sideQuestionView()?.context ?? '').not.toContain('[Attached skill:');
  });

  it('excludes images and their placeholders without consuming the attachments', () => {
    const image = fixture<ClipboardImage>({
      id: 'image',
      filename: 'Image 1',
      mime: 'image/png',
      url: 'data:image/png;base64,eA==',
    });
    setState(storePath('clipboardImages', [image]));
    flushSolid();
    setInputText('/btw [Image 1] Why?');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('[Image 1] Why?')).toBe(true);
    flushSolid();
    expect(sideQuestionView()).toMatchObject({ question: 'Why?' });
    expect(sideQuestionView()?.context ?? '').toBe('');
    expect(inputText()).toBe('/btw [Image 1] Why?');
    expect(state.clipboardImages).toEqual([image]);
  });

  it('includes the given images, keeps their placeholders, and leaves them attached', () => {
    const included = fixture<ClipboardImage>({
      id: 'included',
      filename: 'Image 1',
      mime: 'image/png',
      url: 'data:image/png;base64,eA==',
    });
    const excluded = fixture<ClipboardImage>({
      id: 'excluded',
      filename: 'Image 2',
      mime: 'image/png',
      url: 'data:image/png;base64,eQ==',
    });
    setState(storePath('clipboardImages', [included, excluded]));
    flushSolid();
    setInputText('/btw [Image 1] [Image 2] Why?');
    flushSolid();
    expect(
      openSideQuestion('[Image 1] [Image 2] Why?', inputText(), { images: [included], pdfs: [] })
    ).toBe(true);
    flushSolid();
    expect(sideQuestionView()).toMatchObject({
      question: '[Image 1] Why?',
      attachments: [{ type: 'inline', name: 'Image 1', url: included.url }],
    });
    expect(state.clipboardImages).toEqual([included, excluded]);
  });

  it('keeps the composer attachment order across files, line ranges, images, and PDFs', () => {
    const pdf = fixture<NativePdfAttachment>({
      id: 'pdf',
      filename: 'spec.pdf',
      url: 'data:application/pdf;base64,eA==',
      attachmentSequence: 1,
    });
    const image = fixture<ClipboardImage>({
      id: 'image',
      filename: 'Image 1',
      url: 'data:image/png;base64,eA==',
      attachmentSequence: 3,
    });
    setState(
      storePath('droppedFiles', [
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          attachmentSequence: 2,
          lineRanges: [
            { startLine: 1, endLine: 2 },
            { startLine: 5, endLine: 6 },
          ],
        },
        { path: '/repo/late.ts', relativePath: 'late.ts', type: 'file' },
      ])
    );
    flushSolid();
    setInputText('/btw Compare them');
    flushSolid();
    expect(openSideQuestion('Compare them', inputText(), { images: [image], pdfs: [pdf] })).toBe(
      true
    );
    flushSolid();
    expect(sideQuestionView()?.attachments?.map((attachment) => attachment.name)).toEqual([
      'spec.pdf',
      'a.ts:1-2',
      'a.ts:5-6',
      'Image 1',
      'late.ts',
    ]);
  });

  it.each([
    [MAX_SIDE_QUESTION_ATTACHMENTS, true],
    [MAX_SIDE_QUESTION_ATTACHMENTS + 1, false],
  ])('checks %s attachments before opening and keeps the draft', (ranges, opens) => {
    setState(
      storePath('droppedFiles', [
        {
          path: '/repo/a.ts',
          relativePath: 'a.ts',
          type: 'file',
          lineRanges: Array.from({ length: ranges }, (_, index) => ({
            startLine: index * 2 + 1,
            endLine: index * 2 + 1,
          })),
        },
      ])
    );
    flushSolid();
    setInputText('/btw Why?');
    flushSolid();
    expect(openSideQuestion('Why?')).toBe(opens);
    flushSolid();
    expect(inputText()).toBe('/btw Why?');
    if (opens) {
      expect(sideQuestionView()?.attachments).toHaveLength(ranges);
    } else {
      expect(sideQuestionView()).toBeNull();
      expect(feedback.showSessionActionFeedback).toHaveBeenCalledWith(
        `The side question has ${ranges} attachments and line ranges; the limit is ${MAX_SIDE_QUESTION_ATTACHMENTS}. Remove some from the composer.`,
        'warning',
        undefined,
        true
      );
    }
  });

  it('includes the given PDFs as attachments and leaves them attached', () => {
    const pdf = fixture<NativePdfAttachment>({
      id: 'pdf',
      filename: 'file.pdf',
      url: 'data:application/pdf;base64,eA==',
    });
    setState(storePath('nativePdfs', [pdf]));
    flushSolid();
    setInputText('/btw Why?');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('Why?', inputText(), { images: [], pdfs: [pdf] })).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.attachments).toEqual([
      { type: 'inline', name: 'file.pdf', url: pdf.url },
    ]);
    expect(state.nativePdfs).toEqual([pdf]);
  });

  it('attaches files and line ranges for OpenCode to read without confusing file names with agent mentions', () => {
    setInputText('/btw @build.ts Explain this');
    flushSolid();
    setState(storePath('editorContext', 'workspacePath', '/repo'));
    flushSolid();
    setState(
      storePath('droppedFiles', [
        { path: '/repo/build.ts', relativePath: 'build.ts', type: 'file' },
        {
          path: '/repo/other.ts',
          relativePath: 'other.ts',
          type: 'file',
          lineRanges: [{ startLine: 2, endLine: 4 }],
        },
      ])
    );
    flushSolid();
    const files = state.droppedFiles;
    expect(sideQuestionUnavailableReason()).toBeNull();
    expect(openSideQuestion('@build.ts Explain this')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('@build.ts Explain this');
    expect(sideQuestionView()?.attachments).toEqual([
      { type: 'file', name: 'build.ts', path: '/repo/build.ts' },
      { type: 'file', name: 'other.ts:2-4', path: '/repo/other.ts', startLine: 2, endLine: 4 },
    ]);
    expect(sideQuestionView()?.context).toContain('[Attached file: build.ts]');
    expect(sideQuestionView()?.context).toContain('[Selection from other.ts lines 2-4]');
    expect(state.droppedFiles).toBe(files);
  });

  it('captures editor and terminal text as an immutable snapshot', () => {
    setState(storePath('editorContext', 'workspacePath', '/repo'));
    flushSolid();
    setState(
      storePath('editorContext', 'editorText', {
        kind: 'selection',
        path: '/repo/file.ts',
        relativePath: 'file.ts',
        language: 'typescript',
        range: { startLine: 2, endLine: 3 },
        text: 'const captured = 42;',
        truncated: false,
      })
    );
    flushSolid();
    setState(storePath('terminalSelection', { terminalName: 'Tests', text: 'Assertion failed' }));
    flushSolid();
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    const context = sideQuestionView()?.context;
    expect(context).toContain('[Unsaved selection from file.ts lines 2-3]');
    expect(context).toContain('const captured = 42;');
    expect(context).toContain('[Selection from terminal Tests]');
    expect(context).toContain('Assertion failed');
    setState(storePath('editorContext', 'editorText', 'text', 'changed'));
    flushSolid();
    expect(sideQuestionView()?.context).toBe(context);
  });

  it('omits automatic file and Problems context when their settings are disabled', () => {
    setState(storePath('autoAttachActiveFile', false));
    flushSolid();
    setState(storePath('autoAttachProblems', false));
    flushSolid();
    setState(
      storePath('editorContext', {
        workspacePath: '/repo',
        activeFile: { path: '/repo/file.ts', relativePath: 'file.ts', language: 'typescript' },
        selection: null,
        diagnostics: [
          { path: '/repo/file.ts', severity: 'error', line: 1, message: 'Automatic error' },
        ],
      })
    );
    flushSolid();
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context ?? '').toBe('');
  });

  it('includes pasted text instead of sending an unreadable data URL', () => {
    setState(
      storePath('droppedFiles', [
        {
          path: 'opencode-paste:one',
          relativePath: 'pasted.txt',
          type: 'file',
          pastedText: 'kept text',
        },
      ])
    );
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context).toContain('[Unsaved buffer from pasted.txt lines 1-1]');
    expect(sideQuestionView()?.context).toContain('kept text');
    expect(sideQuestionView()?.context).not.toContain('data:');
  });

  it('includes explicitly attached diagnostics instead of losing inline problem context', () => {
    setState(storePath('autoAttachProblems', true));
    flushSolid();
    setState(
      storePath('attachedDiagnostics', {
        inline: true,
        total: 1,
        diagnostics: [
          { path: '/repo/file.ts', severity: 'error', message: 'Expected a number', line: 2 },
        ],
      })
    );
    flushSolid();
    setInputText('/btw [Problems] Explain');
    flushSolid();
    expect(openSideQuestion('[Problems] Explain')).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.context).toContain('Expected a number');
    closeSideQuestion();
    flushSolid();
    expect(openSideQuestion()).toBe(true);
    flushSolid();
    expect(sideQuestionView()?.question).toBe('');
    expect(sideQuestionView()?.context).toContain('Expected a number');
    expect(inputText()).toBe('/btw [Problems] Explain');
  });

  it('blocks a disabled problems marker rather than stripping it from the prompt', () => {
    setState(storePath('autoAttachProblems', false));
    flushSolid();
    setInputText('/btw [Problems] Explain');
    flushSolid();
    expect(sideQuestionUnavailableReason()).toContain('Enable problems context');
    expect(openSideQuestion('[Problems] Explain')).toBe(false);
    flushSolid();
    expect(inputText()).toBe('/btw [Problems] Explain');
  });

  function setUnsavedText(text: string) {
    setState(
      storePath('editorContext', 'editorText', {
        kind: 'dirty-buffer',
        path: '/repo/big.ts',
        relativePath: 'big.ts',
        language: 'typescript',
        range: { startLine: 1, endLine: 300 },
        text,
        truncated: true,
      })
    );
    flushSolid();
  }

  it.each([16 * 1024, 32 * 1024])(
    'opens with %i characters of automatically attached unsaved text',
    (length) => {
      setUnsavedText('x'.repeat(length));
      expect(openSideQuestion('Why?')).toBe(true);
      flushSolid();
      expect(sideQuestionView()?.question).toBe('Why?');
      expect(sideQuestionView()?.context).toContain('x'.repeat(length));
      expect(feedback.showSessionActionFeedback).not.toHaveBeenCalled();
    }
  );

  it('limits only the typed question to 8,000 characters', () => {
    setUnsavedText('x'.repeat(16 * 1024));
    expect(openSideQuestion('q'.repeat(MAX_SIDE_QUESTION_LENGTH))).toBe(true);
    flushSolid();
    closeSideQuestion();
    flushSolid();
    expect(openSideQuestion('q'.repeat(MAX_SIDE_QUESTION_LENGTH + 1))).toBe(false);
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    expect(feedback.showSessionActionFeedback).toHaveBeenCalledExactlyOnceWith(
      'The question is 8,001 characters; the limit is 8,000. Shorten it.',
      'warning',
      undefined,
      true
    );
  });

  it('accepts exactly 128,000 characters and rejects one more without losing the draft', () => {
    setUnsavedText('x');
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    const overhead = formatSideQuestion(sideQuestionView()!).length - 1;
    closeSideQuestion();
    flushSolid();

    setUnsavedText('x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - overhead));
    expect(openSideQuestion('Why?')).toBe(true);
    flushSolid();
    closeSideQuestion();
    flushSolid();

    setInputText('/btw Why?');
    setUnsavedText('x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH - overhead + 1));
    expect(openSideQuestion('Why?')).toBe(false);
    flushSolid();
    expect(sideQuestionView()).toBeNull();
    expect(inputText()).toBe('/btw Why?');
    const message = vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0];
    expect(message).toContain('128,001 characters; the limit is 128,000');
    expect(message).toContain('unsaved text from big.ts');
    expect(message).toContain('Save the file, or click its chip');
  });

  it('names the largest attachment when several exceed the budget together', () => {
    setUnsavedText('x'.repeat(16 * 1024));
    const files = [30_000, 60_000, 40_000].map((length, index) => ({
      path: `opencode-paste:${index}`,
      relativePath: `pasted-${index}.txt`,
      type: 'file' as const,
      pastedText: 'x'.repeat(length),
    }));
    setState(storePath('droppedFiles', files));
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(false);
    flushSolid();
    expect(state.droppedFiles).toHaveLength(3);
    const message = vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0];
    expect(message).toContain('The largest item is pasted-1.txt (60,');
    expect(message).toContain('Remove the attachment from the composer.');
  });

  it('names an oversized terminal selection', () => {
    setState(
      storePath('terminalSelection', {
        terminalName: 'Tests',
        text: 'x'.repeat(MAX_SIDE_QUESTION_CONTEXT_LENGTH),
      })
    );
    flushSolid();
    expect(openSideQuestion('Explain')).toBe(false);
    expect(vi.mocked(feedback.showSessionActionFeedback).mock.calls[0]![0]).toContain(
      'the Tests terminal selection'
    );
  });
});
