import { afterEach, describe, expect, it, vi } from 'vitest';
import { EDITOR_LAYOUT_PENDING_CLASS, whenEditorLayoutSettled } from './editor-layout';

const html = document.documentElement;

async function flushMutations() {
  await Promise.resolve();
}

afterEach(() => {
  html.classList.remove(EDITOR_LAYOUT_PENDING_CLASS);
});

describe('whenEditorLayoutSettled', () => {
  it('runs at once when the root is visible', () => {
    const action = vi.fn();
    whenEditorLayoutSettled(action);
    expect(action).toHaveBeenCalledOnce();
  });

  it('waits until a new editor tab reveals its root', async () => {
    html.classList.add(EDITOR_LAYOUT_PENDING_CLASS);
    const action = vi.fn();
    whenEditorLayoutSettled(action);
    html.classList.add('unrelated-class');
    await flushMutations();
    expect(action).not.toHaveBeenCalled();

    html.classList.remove(EDITOR_LAYOUT_PENDING_CLASS);
    await flushMutations();
    expect(action).toHaveBeenCalledOnce();
    html.classList.remove('unrelated-class');
  });

  it('does not run after it is cancelled', async () => {
    html.classList.add(EDITOR_LAYOUT_PENDING_CLASS);
    const action = vi.fn();
    const cancel = whenEditorLayoutSettled(action);
    cancel();
    html.classList.remove(EDITOR_LAYOUT_PENDING_CLASS);
    await flushMutations();
    expect(action).not.toHaveBeenCalled();
  });
});
