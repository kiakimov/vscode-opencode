/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: These E2E checks inspect controlled restart state exposed by the harness browser global. */
import { expect, test } from '@playwright/test';
import { getE2EState } from './helpers';

test('explains a connection failure with recovery actions', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=server-error-generic');

  await expect(page.getByRole('heading', { name: 'OpenCode is unavailable' })).toBeVisible();
  await expect(page.getByText('Run "opencode service start"', { exact: false })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open Settings' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show Output' })).toBeVisible();
});

test('reconnects from an error state without the command palette', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=server-error-generic');

  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const value = (
          window as Window & {
            __openCodeE2E?: { serverRestartCount?: number };
          }
        ).__openCodeE2E;
        return value?.serverRestartCount || 0;
      })
    )
    .toBe(1);
});
