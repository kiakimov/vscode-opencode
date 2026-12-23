/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: This E2E check inspects controlled undo requests exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import { getE2EState } from './helpers';

test('undo slash command reverts the latest assistant response', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=undo-session');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  await composer.fill('/undo');
  await page.keyboard.press('Enter');

  const revertRequest = await getE2EState(page, () => {
    const value = (
      window as Window & {
        __openCodeE2E?: { requests: Array<{ method: string; path: string; body?: unknown }> };
      }
    ).__openCodeE2E;
    return (
      value?.requests.find((request) => {
        const url = new URL(request.path, 'http://opencode.test');
        return (
          url.pathname.endsWith('/revert') &&
          url.searchParams.get('directory') === '/workspace/opencode'
        );
      }) || null
    );
  });

  expect(revertRequest).toMatchObject({
    method: 'POST',
    path: '/session/session-undo/revert?directory=%2Fworkspace%2Fopencode',
    body: { messageID: 'message-undo-user' },
  });
});
