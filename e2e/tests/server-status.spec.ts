/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled restart state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getE2EState, openSessionFromList, postWebviewMessage, showSessionList } from './helpers';

/** Reads the session that the editor chat shows. */
function activeSessionId(page: Page) {
  return getE2EState(
    page,
    () =>
      (
        window as Window & {
          __openCodeE2E?: { getComposerState?: () => { activeSessionId: string | null } };
        }
      ).__openCodeE2E?.getComposerState?.().activeSessionId ?? null
  );
}

test('shows restored chat while optional startup status never settles', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers&startupBackgroundPending');
  await expect.poll(() => activeSessionId(page)).toBe('session-mcp-picker');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText('Restoring workspace', { exact: true })).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __openCodeE2E?: { requests: Array<{ path: string }> } })
          .__openCodeE2E;
        return state?.requests.map((request) => request.path) ?? [];
      })
    )
    .toEqual(
      expect.arrayContaining([
        '/mcp',
        '/provider/auth',
        '/experimental/workspace/status',
        '/opencode/session-trash',
      ])
    );
});

test('retries transient startup health without needing another server status event', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupHealthRetry');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __openCodeE2E?: { requests: Array<{ path: string }> } })
          .__openCodeE2E;
        return state?.requests.filter((request) => request.path === '/opencode/health').length ?? 0;
      })
    )
    .toBe(2);
  await expect(page.getByText(/Failed to connect to OpenCode server/)).toHaveCount(0);
});

test('keeps failed essential catalogs gated and retries without restarting the server', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupCatalogFailure');
  await expect(
    page.getByText('Failed to load OpenCode startup data: Could not load routing catalogs', {
      exact: true,
    })
  ).toBeVisible();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toHaveCount(0);
  await page.evaluate(() => {
    const url = new URL(window.location.href);
    url.searchParams.set('startupCatalogRecovered', '');
    window.history.replaceState(null, '', url);
  });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText(/Failed to load OpenCode startup data/)).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __openCodeE2E?: { requests: Array<{ path: string }> } })
          .__openCodeE2E;
        return state?.requests.filter((request) => request.path === '/opencode/health').length ?? 0;
      })
    )
    .toBe(2);
});

test('finishes startup when catalog events supersede the first routing loads', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank&startupCatalogEvents');
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByText(/Failed to load OpenCode startup data/)).toHaveCount(0);
  await expect
    .poll(() =>
      getE2EState(page, () => {
        const state = (window as Window & { __openCodeE2E?: { requests: Array<{ path: string }> } })
          .__openCodeE2E;
        return state?.requests.filter((request) => request.path === '/agent').length ?? 0;
      })
    )
    .toBeGreaterThanOrEqual(2);
});

test('offers a public model, lets users cancel account setup and opens a chat from the list', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=free-model-setup');
  // First-run setup belongs to the sidebar. A URL surface would keep later list opens there too.
  await showSessionList(page);
  await expect(page.getByRole('heading', { name: 'OpenCode is ready' })).toBeVisible();
  await expect(page.getByText('Public Chat', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Connect my own account instead' }).click();
  await page.getByRole('button', { name: 'Use an API key' }).click();
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page.getByRole('option', { name: /OpenAI/i }).click();
  await expect(page.locator('input[type="password"]')).toHaveAccessibleName('OpenAI API key');
  await page.getByRole('button', { name: 'Back to providers' }).click();
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Sign in with ChatGPT' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Finish in your browser' })).toBeVisible();
  await page.getByRole('button', { name: 'Reopen sign-in page' }).click();
  await page.getByRole('button', { name: 'Paste a redirect URL' }).click();
  await expect(page.getByLabel('Browser redirect URL')).toBeVisible();
  await page.getByRole('button', { name: 'Choose another service' }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Start chatting for free' }).click();
  const newChat = page.getByRole('button', { name: 'New chat', exact: true });
  await expect(newChat).toBeVisible();
  await expect(page.locator('.server-status-surface')).toHaveCount(0);
  await page.reload();
  await expect(newChat).toBeVisible();
  await expect(page.getByRole('heading', { name: 'OpenCode is ready' })).toHaveCount(0);
  // The sidebar shows only the session list; its New chat button opens the chat in an editor tab.
  await openSessionFromList(page, newChat);
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'OpenCode / Public Chat' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'OpenCode is ready' })).toHaveCount(0);
});

test('offers provider setup only after empty provider reads are confirmed', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=no-providers&surface=sidebar');
  const banner = page.locator('.chat-provider-setup-banner');

  await expect(page.getByRole('heading', { name: 'Checking available models...' })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(page.locator('.models-panel')).toHaveCount(0);
  await expect(page.locator('.provider-connect-dialog')).toHaveCount(0);

  await expect(page.getByRole('heading', { name: 'Choose an AI service' })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('No providers connected');
  expect(
    await getE2EState(page, () => {
      const state = (window as Window & { __openCodeE2E?: { requests: Array<{ path: string }> } })
        .__openCodeE2E;
      return state?.requests.filter((request) => request.path === '/config/providers').length ?? 0;
    })
  ).toBeGreaterThanOrEqual(4);
  await expect(page.locator('.models-panel')).toHaveCount(0);
  await expect(page.locator('.server-status-surface')).toHaveCount(0);
  await expect(page.getByText('opencode auth login', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Provider setup docs/ })).toHaveCount(0);

  await banner.getByRole('button', { name: 'Connect provider', exact: true }).click();
  await page.getByRole('button', { name: 'Browse all providers' }).click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByLabel('Search providers')).toBeVisible();
  await page
    .locator('.provider-connect-dialog')
    .getByRole('button', { name: 'Close', exact: true })
    .click();
  await expect(page.locator('.provider-connect-dialog')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Choose an AI service' })).toBeVisible();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __openCodeE2E?: {
              terminalCommands?: Array<{ command: string; title?: string }>;
              externalUrls?: string[];
            };
          }
        ).__openCodeE2E;
        return {
          terminal: value?.terminalCommands ?? [],
          urls: value?.externalUrls ?? [],
        };
      })
    )
    .toEqual({
      terminal: [],
      urls: [],
    });
});

test('recovers when the webview reloads while startup is still in progress', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=dispose-during-start&holdStartup');

  await expect(page.getByText('Connecting to OpenCode...', { exact: true })).toBeVisible();

  await page.reload();

  await expect(page.getByText('Connecting to OpenCode...', { exact: true })).toBeVisible();
  await page.evaluate(() => {
    const harness = (window as Window & { __openCodeE2E?: { releaseStartup?: () => void } })
      .__openCodeE2E;
    if (!harness?.releaseStartup) throw new Error('Startup release gate was not installed');
    harness.releaseStartup();
  });
  await expect.poll(() => activeSessionId(page)).toBe('session-dispose-during-start');
  await expect(
    page.getByText('Startup completed without losing the restored session.', { exact: true })
  ).toBeVisible();
  await expect(page.getByText('OpenCode is unavailable', { exact: true })).toHaveCount(0);
});

test('recovers when the first startup connection attempt loses the race', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=startup-race');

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
            (request) => request.method === 'GET' && request.path === '/opencode/health'
          ).length || 0
        );
      })
    )
    .toBe(2);

  await expect
    .poll(() =>
      page.evaluate(() => {
        const value = (
          window as Window & {
            __openCodeE2E?: { requests: Array<{ method: string; path: string }> };
          }
        ).__openCodeE2E;
        return (value?.requests || []).map((request) => `${request.method} ${request.path}`);
      })
    )
    .toEqual(
      expect.arrayContaining([
        'GET /opencode/health',
        'GET /session?limit=100',
        'GET /agent',
        'GET /config/providers',
      ])
    );

  await expect(page.getByText('Failed to connect to OpenCode server', { exact: true })).toHaveCount(
    0
  );
  await expect.poll(() => activeSessionId(page)).toBe('session-startup-race');
  await expect(
    page.getByText('The second startup attempt connected and restored the session state.', {
      exact: true,
    })
  ).toBeVisible();
});

test('preserves composer input when startup recovers after a race', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=startup-race');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();

  await expect(
    page.getByText('The second startup attempt connected and restored the session state.', {
      exact: true,
    })
  ).toBeVisible();

  await composer.fill('Keep this draft through startup recovery');
  await expect(composer).toHaveText('Keep this draft through startup recovery');

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
  });

  await expect(composer).toHaveText('Keep this draft through startup recovery');
  await expect(composer).toBeEditable();
});

test('keeps the transcript while OpenCode recovers, then names OpenCode if it cannot', async ({
  page,
}) => {
  await page.setViewportSize({ width: 430, height: 520 });
  await page.goto('/e2e/harness/index.html?scenario=mcp-pickers');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();

  // A short outage keeps the chat on screen, without letting it be used.
  await postWebviewMessage(page, { type: 'server/status', payload: { state: 'starting' } });
  await expect(composer).toBeVisible();
  await expect(page.locator('[inert]')).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath('recovering.png') });

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: {
      state: 'error',
      message: 'No OpenCode V2 server at http://127.0.0.1:4096. Start it, then reconnect the extension.',
    },
  });
  await expect(page.getByRole('heading', { name: 'OpenCode is unavailable' })).toBeVisible();
  await expect(page.getByText(/No OpenCode V2 server at http:\/\/127\.0\.0\.1:4096/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Reconnect', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show Output' })).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('unavailable.png') });

  // A new connection attempt replaces every field of the previous status.
  await postWebviewMessage(page, { type: 'server/status', payload: { state: 'starting' } });
  await expect(page.getByRole('heading', { name: 'OpenCode is unavailable' })).toHaveCount(0);

  await postWebviewMessage(page, {
    type: 'server/status',
    payload: { state: 'running', url: 'mock://opencode', eventStream: 'healthy' },
  });
  await expect(composer).toBeVisible();
  await expect(page.locator('[inert]')).toHaveCount(0);
});
