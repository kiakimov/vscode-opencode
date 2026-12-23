/** Hides a new editor tab's root until its first host layout settles. */
export const EDITOR_LAYOUT_PENDING_CLASS = 'opencode-editor-layout-pending';

/**
 * Runs `action` once the root is visible. A hidden root cannot take focus, so focus requests
 * that arrive while a new editor tab settles its first layout wait for it. Returns a cancel.
 */
export function whenEditorLayoutSettled(action: () => void): () => void {
  const html = document.documentElement;
  if (!html.classList.contains(EDITOR_LAYOUT_PENDING_CLASS)) {
    action();
    return () => {};
  }
  const observer = new MutationObserver(() => {
    if (html.classList.contains(EDITOR_LAYOUT_PENDING_CLASS)) return;
    observer.disconnect();
    action();
  });
  observer.observe(html, { attributes: true, attributeFilter: ['class'] });
  return () => observer.disconnect();
}
