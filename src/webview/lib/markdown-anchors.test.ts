import { describe, expect, it } from 'vitest';
import {
  findMarkdownAnchor,
  githubSlug,
  normalizeAnchorId,
  parseFragmentHref,
} from './markdown-anchors';

describe('markdown anchors', () => {
  it.each([
    ['#r1', 'r1'],
    ['#%D1%80%D1%83', 'ру'],
    ['#100%', '100%'],
    ['#', null],
    ['#a%20b', null],
    [`#${'x'.repeat(257)}`, null],
    ['r1', null],
    ['https://example.test/#r1', null],
    [null, null],
  ])('parses the fragment href %s', (href, expected) => {
    expect(parseFragmentHref(href)).toBe(expected);
  });

  it('rejects control characters in anchor IDs', () => {
    expect(normalizeAnchorId('a\u0000b')).toBeNull();
  });

  it.each([
    ['R1 — First issue', 'r1--first-issue'],
    ['Привет, мир!', 'привет-мир'],
    ['`code` and snake_case', 'code-and-snake_case'],
  ])('slugifies the heading %s', (heading, slug) => {
    expect(githubSlug(heading)).toBe(slug);
  });

  it('prefers explicit anchors and numbers repeated headings per document', () => {
    const root = document.createElement('div');
    root.innerHTML = [
      '<div class="rendered-markdown"><h2>Problem</h2><h2>Problem</h2></div>',
      '<div class="rendered-markdown"><h2>Problem</h2><a data-opencode-anchor="problem"></a></div>',
    ].join('');
    const [first, second, third] = root.querySelectorAll('h2');

    expect(findMarkdownAnchor(root, 'problem')).toBe(root.querySelector('a'));
    expect(findMarkdownAnchor(root, 'problem-1')).toBe(second);
    expect(findMarkdownAnchor(root.firstElementChild!, 'problem')).toBe(first);
    // Explicit IDs match exactly, as in HTML; heading slugs ignore case.
    expect(findMarkdownAnchor(root.lastElementChild!, 'PROBLEM')).toBe(third);
    expect(findMarkdownAnchor(root, 'missing')).toBeNull();
  });

  it('skips duplicate suffixes already taken by another heading', () => {
    const root = document.createElement('div');
    root.className = 'rendered-markdown';
    root.innerHTML = '<h2>Foo</h2><h2>Foo-1</h2><h2>Foo</h2>';
    const headings = root.querySelectorAll('h2');

    expect(findMarkdownAnchor(root, 'foo-1')).toBe(headings[1]);
    expect(findMarkdownAnchor(root, 'foo-2')).toBe(headings[2]);
  });
});
