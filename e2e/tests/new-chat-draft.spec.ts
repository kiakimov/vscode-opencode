/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E callbacks read harness-owned debug state exposed on the controlled test window. */
/*
 * Regression coverage for the "+" (new chat) button during an active
 * busy/streaming session. A removed transcript used to crash virtualized rows
 * mid update flush (VirtualizedContent dereferencing a cleared message entry),
 * which left the draft unopened, killed every chat handler, and misrouted
 * subsequent sends. See AUDIT.md (2026-08-31).
 */
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { openSessionFromList, showSessionList } from './helpers';
import { appendStreamingDelta } from './scroll-helpers';
import type { StreamingPartTarget } from './scroll-helpers';

const BUSY_TARGET: StreamingPartTarget = {
  sessionID: 'session-busy-stop-send',
  messageID: 'message-busy-assistant',
  partID: 'message-busy-assistant-part-1',
};

/** The VS Code view that the harness page emulates. */
type HarnessView =
  | { surface: 'sidebar' }
  | {
      surface: 'editor';
      route: { type: 'session'; sessionId: string } | { type: 'new-session' };
    };

/** Reads the emulated VS Code view and the chat it shows. */
function getHarnessChat(page: Page) {
  return page.evaluate(() => {
    const harness = (
      window as Window & {
        __openCodeE2E?: {
          getView?: () => HarnessView;
          getComposerState?: () => { activeSessionId: string | null };
        };
      }
    ).__openCodeE2E;
    return {
      view: harness?.getView?.(),
      activeSessionId: harness?.getComposerState?.().activeSessionId,
    };
  });
}

/** Clicks New chat in the sidebar session list, which opens the draft in an editor tab. */
async function openNewChatFromList(page: Page) {
  await showSessionList(page);
  await openSessionFromList(
    page,
    page.getByRole('button', { name: 'New chat', exact: true }).first()
  );
  await expect
    .poll(() => getHarnessChat(page))
    .toEqual({
      view: { surface: 'editor', route: { type: 'new-session' } },
      activeSessionId: null,
    });
}

test('quiet chat logo is ready on the first frame from sessions even when image requests stall', async ({
  page,
}) => {
  let releaseImage: (() => void) | undefined;
  const imageReady = new Promise<void>((resolve) => {
    releaseImage = resolve;
  });
  await page.route('**/assets/icon.png', async (route) => {
    await imageReady;
    await route.continue();
  });
  // New chat opens an editor tab, so check the logo on the first frame that shows it there.
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      const logo = document.querySelector<HTMLImageElement>('.chat-empty-logo');
      if (!logo) return;
      observer.disconnect();
      requestAnimationFrame(() => {
        const box = logo.getBoundingClientRect();
        const ready = logo.complete && logo.naturalWidth > 0 && box.width > 0 && box.height > 0;
        document.body.dataset.newChatLogoFirstFrame = String(ready);
      });
    });
    observer.observe(document, { childList: true, subtree: true });
  });

  try {
    await page.goto('/e2e/harness/index.html?scenario=busy-stop-send', {
      waitUntil: 'domcontentloaded',
    });
    await expect(
      page.getByText('Still working through the requested refactor steps.', { exact: true })
    ).toBeVisible();
    await page.evaluate(() => localStorage.setItem('opencode.starterHintsDismissed', 'true'));

    await openNewChatFromList(page);
    await expect(page.locator('body')).toHaveAttribute('data-new-chat-logo-first-frame', 'true', {
      timeout: 5_000,
    });
    const logo = page.locator('.chat-empty-logo');
    await expect(logo).toBeVisible();
    await expect(logo).toHaveAttribute('src', /^data:image\/png;base64,/);
  } finally {
    releaseImage?.();
  }
});

test('new chat during active streaming opens a draft and keeps handlers alive', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.goto('/e2e/harness/index.html?scenario=busy-stop-send');
  await expect(
    page.getByText('Still working through the requested refactor steps.', { exact: true })
  ).toBeVisible();

  for (let index = 0; index < 6; index += 1) {
    await appendStreamingDelta(
      page,
      BUSY_TARGET,
      `\n\nStreaming chunk ${index} with extra prose. `
    );
  }
  await expect(page.getByText('Streaming chunk 5', { exact: false })).toBeVisible();

  await openNewChatFromList(page);

  // Draft should be blank: streamed transcript hidden.
  await expect(
    page.getByText('Still working through the requested refactor steps.', { exact: true })
  ).toBeHidden();

  // Old-session deltas keep arriving after the draft starts.
  for (let index = 0; index < 6; index += 1) {
    await appendStreamingDelta(page, BUSY_TARGET, `\n\nPost-draft chunk ${index}. `);
  }

  // Draft must not resurrect the old transcript.
  await expect(page.getByText('Post-draft chunk 3', { exact: false })).toBeHidden();
  expect(await getHarnessChat(page)).toEqual({
    view: { surface: 'editor', route: { type: 'new-session' } },
    activeSessionId: null,
  });

  // Handlers must still work: navigate to the session list.
  await showSessionList(page);
  await expect(page.getByText('Busy stop and send', { exact: false }).first()).toBeVisible();

  expect(errors).toEqual([]);
});

test('message typed in the draft after + goes to a new session, not the busy one', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(String(error)));

  await page.goto('/e2e/harness/index.html?scenario=busy-stop-send');
  await expect(
    page.getByText('Still working through the requested refactor steps.', { exact: true })
  ).toBeVisible();

  await appendStreamingDelta(page, BUSY_TARGET, '\n\nStill going. ');
  await expect(page.getByText('Still going.', { exact: false })).toBeVisible();
  await openNewChatFromList(page);
  await appendStreamingDelta(page, BUSY_TARGET, '\n\nStill going after draft. ');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Hello from the draft chat.');
  await composer.press('Enter');

  await expect(page.locator('.chat-turn-user').last()).toContainText('Hello from the draft chat.');

  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __openCodeE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__openCodeE2E;
        return (
          value?.requests.filter(
            (request) =>
              request.method === 'POST' &&
              new URL(request.path, 'http://opencode.test').pathname.endsWith('/prompt_async')
          ).length ?? 0
        );
      })
    )
    .toBe(1);

  const requests = await page.evaluate(() => {
    const value = (
      window as Window & {
        __openCodeE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
      }
    ).__openCodeE2E;
    return value?.requests || [];
  });

  const promptRequests = requests.filter(
    (request) =>
      request.method === 'POST' &&
      new URL(request.path, 'http://opencode.test').pathname.endsWith('/prompt_async')
  );
  expect(promptRequests).toHaveLength(1);
  const promptPath = new URL(promptRequests[0]!.path, 'http://opencode.test').pathname;
  const promptSessionId = promptPath.match(/^\/session\/([^/]+)\/prompt_async$/)?.[1];
  if (!promptSessionId) throw new Error(`Unexpected prompt path: ${promptPath}`);
  const decodedPromptSessionId = decodeURIComponent(promptSessionId);
  expect(decodedPromptSessionId).not.toBe(BUSY_TARGET.sessionID);

  const deliveredToPromptSession = await page.evaluate((sessionId) => {
    const harness = window as Window & {
      __openCodeE2E?: {
        getSessionMessages?: (id: string) => Array<{ parts: Array<{ text?: string }> }>;
      };
    };
    return !!harness.__openCodeE2E
      ?.getSessionMessages?.(sessionId)
      .some((message) => message.parts.some((part) => part.text === 'Hello from the draft chat.'));
  }, decodedPromptSessionId);
  expect(deliveredToPromptSession).toBe(true);

  // The prompt route only accepts a session created by the preceding request.
  expect(
    requests.some((request) => request.method === 'POST' && /\/session(\?|$)/.test(request.path))
  ).toBe(true);

  expect(errors).toEqual([]);
});
