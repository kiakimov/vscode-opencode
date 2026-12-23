import { flush as flushSolid } from 'solid-js';
import { storePath } from '@solidjs/signals';
import { render } from '@solidjs/web';
import { alignJustifyIcon, alignRightIcon } from '../../lib/ui-icons';
import {
  reportNestedSubagents,
  setSubagentListView,
  subagentListView,
} from '../../lib/subagent-list-view';
import { toCssUrl } from '../UiIcon';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WebviewMessage } from '../../../shared/protocol';
import { manualWorkspaceSelection, setManualWorkspaceSelection, setState } from '../../lib/state';
import { SessionPickerHeader } from './ChatHeader';
import { SessionActionFeedback } from './SessionActionFeedback';

let container: HTMLDivElement;
let cleanup: (() => void) | undefined;

function renderHeader(options: { failedCount?: number; subagentParentId?: string } = {}) {
  cleanup = render(
    () => (
      <>
        <SessionPickerHeader
          filterLabel={options.subagentParentId ? 'Sub-agents for Parent' : null}
          filterPrefix={options.subagentParentId ? 'Viewing:' : 'Filtered:'}
          primarySessionsCount={1}
          showFailedBadge={(options.failedCount ?? 0) > 0}
          showAttentionBadge={false}
          showCompletedBadge={false}
          showRunningBadge={false}
          failedCount={options.failedCount ?? 0}
          attentionCount={0}
          completedCount={0}
          runningCount={0}
          subagentParentId={options.subagentParentId}
          onClearFilter={vi.fn()}
          onOpenFailedSessions={vi.fn()}
          onOpenAttentionSessions={vi.fn()}
          onOpenCompletedSessions={vi.fn()}
          onOpenRunningSessions={vi.fn()}
          onOpenPendingSessions={vi.fn()}
        />
        <SessionActionFeedback />
      </>
    ),
    container
  );
}

function captureBridge() {
  const send = vi.fn<(message: WebviewMessage) => void>();
  // SAFETY: The fixture provides the bridge callback used by postMessage.
  (window as { __sendToExtension?: (message: WebviewMessage) => void }).__sendToExtension = send;
  return send;
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  setState(storePath('siblingWorkspaceAlerts', []));
  flushSolid();
  setManualWorkspaceSelection(false);
  flushSolid();
  setState(storePath('pendingWorkspaceSelectionPath', null));
  flushSolid();
});

afterEach(() => {
  cleanup?.();
  flushSolid();
  cleanup = undefined;
  container.remove();
  flushSolid();
  setState(storePath('siblingWorkspaceAlerts', []));
  flushSolid();
  setManualWorkspaceSelection(false);
  flushSolid();
  setState(storePath('pendingWorkspaceSelectionPath', null));
  flushSolid();
  Reflect.deleteProperty(window, '__sendToExtension');
  flushSolid();
  vi.restoreAllMocks();
  flushSolid();
});

describe('SessionActionFeedback icon state', () => {
  it('uses an exclamation mark for errors and preserves dismissal behavior', () => {
    const onDismissError = vi.fn();
    cleanup = render(
      () => (
        <SessionActionFeedback error={() => 'Session failed'} onDismissError={onDismissError} />
      ),
      container
    );
    flushSolid();

    const feedback = document.body.querySelector<HTMLElement>('.session-action-feedback');
    expect(feedback?.classList).toContain('is-error');
    expect(feedback?.getAttribute('role')).toBe('alert');

    expect(feedback?.querySelector('.session-action-feedback-attention-glyph')?.textContent).toBe(
      '!'
    );
    expect(feedback?.querySelector('.session-action-feedback-glyph')).toBeNull();

    const dismissIcon = feedback?.querySelector<HTMLElement>(
      '.session-action-feedback-dismiss-icon'
    );
    expect(dismissIcon?.classList).toContain('ui-icon');
    expect(dismissIcon?.style.getPropertyValue('--ui-icon-width')).toBe('13px');

    feedback?.querySelector<HTMLButtonElement>('.session-action-feedback-dismiss')?.click();
    flushSolid();
    expect(onDismissError).toHaveBeenCalledOnce();
  });
});

describe('SessionPickerHeader', () => {
  it('opens a single sibling workspace alert directly before status indicators', () => {
    const send = captureBridge();
    setState(
      storePath('siblingWorkspaceAlerts', [
        { name: 'Repo B', path: '/repo-b', kinds: ['error'], count: 1 },
      ])
    );
    flushSolid();
    renderHeader({ failedCount: 1 });
    flushSolid();

    const actions = container.querySelector('.chat-header-actions')!;
    const alertButton = actions.querySelector<HTMLButtonElement>('.chat-header-sibling-alerts')!;
    expect(
      alertButton.querySelector('.chat-header-sibling-alert-icon')?.getAttribute('data-kind')
    ).toBe('error');
    expect(actions.firstElementChild).toBe(alertButton);
    alertButton.click();
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'workspace/select',
      payload: { path: '/repo-b', requestId: expect.any(Number) },
    });
    expect(manualWorkspaceSelection()).toBe(true);
    expect(document.body.querySelector('.sibling-workspace-alerts-menu')).toBeNull();
  });

  it('offers a workspace dropdown when sibling events span multiple workspaces', async () => {
    const send = captureBridge();
    setState(
      storePath('siblingWorkspaceAlerts', [
        { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 2 },
        { name: 'Repo C', path: '/repo-c', kinds: ['completed'], count: 1 },
      ])
    );
    flushSolid();
    renderHeader();
    flushSolid();

    container.querySelector<HTMLButtonElement>('.chat-header-sibling-alerts')!.click();
    flushSolid();
    await Promise.resolve();
    flushSolid();

    const menu = document.body.querySelector<HTMLElement>('.sibling-workspace-alerts-menu');
    expect(menu?.getAttribute('role')).toBe('menu');
    const repoC = Array.from(
      menu?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []
    ).find((button) => button.textContent?.includes('Repo C'))!;
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    flushSolid();
    expect(document.activeElement).toBe(repoC);
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    flushSolid();
    expect(document.activeElement).toBe(menu?.querySelector('[role="menuitem"]'));
    menu?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    flushSolid();
    expect(document.activeElement).toBe(repoC);
    repoC.click();
    flushSolid();

    expect(send).toHaveBeenCalledWith({
      type: 'workspace/select',
      payload: { path: '/repo-c', requestId: expect.any(Number) },
    });
    expect(document.body.querySelector('.sibling-workspace-alerts-menu')).toBeNull();
  });

  it('animates the sibling workspace notification icon every 10 seconds', () => {
    vi.useFakeTimers();
    try {
      renderHeader();
      flushSolid();

      setState(
        storePath('siblingWorkspaceAlerts', [
          { name: 'Repo B', path: '/repo-b', kinds: ['attention'], count: 1 },
        ])
      );
      flushSolid();

      const icon = container.querySelector('.chat-header-sibling-alert-icon')!;
      expect(icon.classList.contains('is-ringing')).toBe(true);

      icon.classList.remove('is-ringing');
      flushSolid();
      vi.advanceTimersByTime(9_999);
      flushSolid();
      expect(icon.classList.contains('is-ringing')).toBe(false);
      vi.advanceTimersByTime(1);
      flushSolid();
      expect(icon.classList.contains('is-ringing')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cycles the sibling workspace notification color through distinct event kinds', () => {
    vi.useFakeTimers();
    try {
      setState(
        storePath('siblingWorkspaceAlerts', [
          {
            name: 'Repo B',
            path: '/repo-b',
            kinds: ['attention', 'error'],
            count: 2,
          },
          {
            name: 'Repo C',
            path: '/repo-c',
            kinds: ['completed', 'error'],
            count: 2,
          },
        ])
      );
      flushSolid();
      renderHeader();
      flushSolid();

      const icon = container.querySelector('.chat-header-sibling-alert-icon')!;
      expect(icon.getAttribute('data-kind')).toBe('attention');
      vi.advanceTimersByTime(2_000);
      flushSolid();
      expect(icon.getAttribute('data-kind')).toBe('completed');
      vi.advanceTimersByTime(2_000);
      flushSolid();
      expect(icon.getAttribute('data-kind')).toBe('error');
      vi.advanceTimersByTime(2_000);
      flushSolid();
      expect(icon.getAttribute('data-kind')).toBe('attention');
    } finally {
      vi.useRealTimers();
    }
  });

  it('renders a plain new-chat tooltip without a modifier shortcut', async () => {
    vi.useFakeTimers();
    try {
      renderHeader();
      flushSolid();
      container
        .querySelector<HTMLButtonElement>('[aria-label="New chat"]')!
        .dispatchEvent(new MouseEvent('mouseenter'));
      flushSolid();
      vi.advanceTimersByTime(1000);
      flushSolid();
      await Promise.resolve();
      flushSolid();

      const tooltip = document.body.querySelector<HTMLElement>('[role="tooltip"]');
      expect(tooltip?.textContent).toBe('New chat');
      expect(tooltip?.textContent).not.toContain('click to open in editor');
    } finally {
      vi.useRealTimers();
    }
  });

  it('opens every new chat in an editor tab and offers only editor and window chats', () => {
    const send = captureBridge();
    renderHeader();
    flushSolid();

    const plus = container.querySelector<HTMLButtonElement>('[aria-label="New chat"]')!;
    plus.click();
    flushSolid();
    plus.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
    flushSolid();
    expect(send.mock.calls).toEqual([[{ type: 'chat/new-editor' }], [{ type: 'chat/new-editor' }]]);

    plus.dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 30, clientY: 40 })
    );
    flushSolid();
    let menu = document.body.querySelector<HTMLElement>('[aria-label="New chat actions"]')!;
    expect(
      Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).map((button) =>
        button.textContent?.trim()
      )
    ).toEqual(['New Chat Editor', 'New Chat Window']);
    expect(menu.style.left).toBe('30px');
    expect(menu.style.top).toBe('40px');
    menu.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click();
    flushSolid();
    expect(send).toHaveBeenLastCalledWith({ type: 'chat/new-editor' });

    plus.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    flushSolid();
    menu = document.body.querySelector<HTMLElement>('[aria-label="New chat actions"]')!;
    Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((button) => button.textContent?.trim() === 'New Chat Window')!
      .click();
    flushSolid();
    expect(send).toHaveBeenLastCalledWith({ type: 'chat/new-window' });
    expect(document.body.querySelector('[aria-label="New chat actions"]')).toBeNull();
  });

  it('offers the sub-agent layout toggle only for nested sub-agent lists', () => {
    renderHeader({ subagentParentId: 'parent' });
    flushSolid();
    const toggle = () => container.querySelector<HTMLButtonElement>('.chat-header-subagent-layout');
    expect(toggle()).toBeNull();

    const release = reportNestedSubagents('parent');
    flushSolid();
    try {
      // The button shows the layout it switches to: a flat list from the default tree.
      expect(toggle()?.getAttribute('aria-label')).toBe('Show as flat list');
      expect(
        toggle()?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(alignJustifyIcon));

      toggle()!.click();
      flushSolid();

      expect(subagentListView()).toBe('flat');
      expect(toggle()?.getAttribute('aria-label')).toBe('Show as tree');
      expect(
        toggle()?.querySelector<HTMLElement>('.ui-icon')?.style.getPropertyValue('--ui-icon-mask')
      ).toBe(toCssUrl(alignRightIcon));
    } finally {
      release();
      setSubagentListView('tree');
      flushSolid();
    }
    expect(toggle()).toBeNull();
  });
});
