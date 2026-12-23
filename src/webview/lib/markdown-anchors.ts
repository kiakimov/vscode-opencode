import { asRecord, getString } from './runtime-values';

/** Holds a validated Markdown anchor ID. Raw `id` and `name` values never reach the DOM. */
export const MARKDOWN_ANCHOR_ATTRIBUTE = 'data-opencode-anchor';

/** Bubbles from a clicked fragment link so the transcript can search other messages. */
export const MARKDOWN_ANCHOR_EVENT = 'opencode-markdown-anchor';

/** Identifies the anchor that a fragment link requests. */
export type MarkdownAnchorRequest = { id: string };

/** Reads the requested anchor ID, or an empty string when the event carries none. */
export function getMarkdownAnchorRequestId(event: Event): string {
  return event instanceof CustomEvent ? getString(asRecord(event.detail)?.id) : '';
}

const MAX_ANCHOR_LENGTH = 256;

export function normalizeAnchorId(value: string): string | null {
  const id = value.trim().normalize('NFC');
  // oxlint-disable-next-line no-control-regex -- Anchor IDs never contain whitespace or control characters.
  if (!id || id.length > MAX_ANCHOR_LENGTH || /[\s\u0000-\u001f\u007f]/.test(id)) return null;
  return id;
}

/** Returns the anchor ID of a fragment-only href such as `#r1`, or null for any other href. */
export function parseFragmentHref(href: string | null | undefined): string | null {
  if (!href?.startsWith('#')) return null;
  const raw = href.slice(1);
  try {
    return normalizeAnchorId(decodeURIComponent(raw));
  } catch {
    // A literal percent sign is not an escape sequence.
    return normalizeAnchorId(raw);
  }
}

/** Builds a GitHub-style heading slug without its duplicate suffix. */
export function githubSlug(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc}\s-]/gu, '')
    .replace(/\s/g, '-');
}

/** Finds an explicit anchor or a heading with a matching slug in rendered Markdown. */
export function findMarkdownAnchor(root: Element, id: string): HTMLElement | null {
  // Compare attribute values instead of building a selector from model-authored text.
  for (const element of root.querySelectorAll<HTMLElement>(`[${MARKDOWN_ANCHOR_ATTRIBUTE}]`)) {
    if (element.getAttribute(MARKDOWN_ANCHOR_ATTRIBUTE) === id) return element;
  }

  const slug = id.toLowerCase();
  const documents = root.matches('.rendered-markdown')
    ? [root]
    : Array.from(root.querySelectorAll('.rendered-markdown'));
  for (const markdown of documents) {
    // GitHub numbers repeated slugs within one document and skips suffixes already taken,
    // so `Foo`, `Foo-1`, `Foo` become foo, foo-1, foo-2.
    const occurrences = new Map<string, number>();
    for (const heading of markdown.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
      const base = githubSlug(heading.textContent ?? '');
      let candidate = base;
      while (occurrences.has(candidate)) {
        const count = (occurrences.get(base) ?? 0) + 1;
        occurrences.set(base, count);
        candidate = `${base}-${count}`;
      }
      occurrences.set(candidate, 0);
      if (candidate === slug) return heading;
    }
  }
  return null;
}
