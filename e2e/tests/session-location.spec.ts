import { expect, test } from '@playwright/test';
import { waitForHarnessStartup } from './helpers';

test('keeps the same chat and draft through a worktree round trip', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=restored-session&sessionMoves=1');
  await waitForHarnessStartup(page);
  const messages = page.getByLabel('Chat messages', { exact: true });
  await expect(messages).toBeVisible();
  const firstMessageId = await messages
    .locator('[data-msg-id]')
    .first()
    .getAttribute('data-msg-id');
  expect(firstMessageId).toBeTruthy();
  const composer = page.locator('[contenteditable="true"][role="textbox"]');
  await composer.fill('Keep my unsent draft');
  for (const directory of ['/worktrees/feature', '/workspace/opencode']) {
    await page.evaluate((target) => {
      // SAFETY: Only the isolated harness exposes this fixture mutation and request log.
      const harness = (
        window as typeof window & {
          __openCodeE2E: {
            updateSessionLocation(sessionId: string, directory: string): void;
            requests: unknown[];
          };
        }
      ).__openCodeE2E;
      harness.requests.length = 0;
      harness.updateSessionLocation('session-restored', target);
    }, directory);
    await waitForHarnessStartup(page);
    await expect
      .poll(() =>
        page.evaluate(() => {
          // SAFETY: The harness records every request made by this webview.
          const { requests } = (
            window as typeof window & {
              __openCodeE2E: { requests: Array<{ method: string; path: string }> };
            }
          ).__openCodeE2E;
          return requests
            .filter(
              (request) =>
                request.method === 'GET' &&
                /^\/session\/session-restored(?:\/message)?\?/.test(request.path)
            )
            .map((request) => new URL(request.path, location.href).searchParams.get('directory'));
        })
      )
      .toEqual([directory, directory]);
    await expect(messages.locator(`[data-msg-id="${firstMessageId}"]`)).toBeVisible();
    await expect(composer).toHaveText('Keep my unsent draft');
    await expect(page.getByText('This conversation is unavailable', { exact: false })).toHaveCount(
      0
    );
    await expect(page.getByText('Failed to load messages', { exact: true })).toHaveCount(0);
  }
  await expect(page.getByRole('button', { name: 'Send (Enter)', exact: true })).toBeEnabled();
});

for (const [width, isGitWorktree] of [
  [460, false],
  [460, true],
  [1600, false],
  [1600, true],
] as const) {
  test(`shows list location icons and actions at ${width}px with worktree=${isGitWorktree}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(
      '/e2e/harness/index.html?scenario=restored-session&locationAlignment=1&surface=sidebar'
    );
    await waitForHarnessStartup(page);
    const row = page.locator('.session-item[data-session-id="session-restored"]');
    await expect(row).toBeVisible();
    await page.evaluate((worktree) => {
      window.postMessage(
        {
          type: 'server/event',
          payload: {
            type: 'session.updated',
            properties: {
              info: {
                id: 'session-restored',
                projectID: 'project-opencode',
                directory: '/workspace/opencode',
                title: 'Fix top three reliability issues',
                version: '1',
                isGitWorktree: worktree,
                transfer: worktree
                  ? undefined
                  : { originDirectory: '/workspace/origin', available: true },
                time: { created: 1, updated: Date.now() + 1_000 },
              },
            },
          },
        },
        '*'
      );
    }, isGitWorktree);

    // The row actions menu keeps the folder actions of a moved or worktree session.
    const menu = page.getByRole('menu', { name: 'Session actions' });
    await row.click({ button: 'right' });
    await expect(menu.getByRole('menuitem', { name: 'Open folder', exact: true })).toBeVisible();
    await expect(
      menu.getByRole('menuitem', { name: 'Copy folder path', exact: true })
    ).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Merge changes', exact: true })).toHaveCount(
      isGitWorktree ? 1 : 0
    );
    await expect(menu.getByRole('menuitem', { name: 'Migrate changes', exact: true })).toHaveCount(
      isGitWorktree ? 1 : 0
    );
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    if (!isGitWorktree) return;

    await expect(row.locator('.session-item-folder')).toHaveText(/^opencode$/i);
    const gitIcon = row.locator('.session-item-folder [aria-label="Git worktree"]');
    await expect(gitIcon).toBeVisible();
    const gitMask = await gitIcon.evaluate((element) =>
      getComputedStyle(element).getPropertyValue('--ui-icon-mask')
    );
    expect(gitMask).not.toBe('');
    const rowCenters = await row.locator('.session-item-folder').evaluate((element) => {
      const icon = element.querySelector('.session-item-folder-meta-icon')!.getBoundingClientRect();
      const text = element.querySelector('span:not(.ui-icon)')!.getBoundingClientRect();
      return [icon.top + icon.height / 2, text.top + text.height / 2];
    });
    expect(Math.abs(rowCenters[0]! - rowCenters[1]!)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('list-worktree.png') });
  });
}
