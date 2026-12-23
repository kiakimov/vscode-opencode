import { expect, test } from '@playwright/test';
import { postWebviewMessage, showSessionList, waitForHarnessStartup } from './helpers';

test('focus-input without pending attention focuses textarea but does not show attention filter', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=statusbar-focus');
  await waitForHarnessStartup(page);

  // Input focus goes to the editor chat; the attention filter belongs to the sidebar list.
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();
  await showSessionList(page);
  await expect(page.locator('.session-item-title')).toContainText([
    'Status bar focus test',
    'Second session no attention',
  ]);
  await expect(page.getByText('Filtered:', { exact: true })).not.toBeVisible();
  await expect(page.locator('.chat-header-filter-chip-label')).not.toBeVisible();
});

test('open-attention-sessions with pending attention shows filter and lists sessions', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=command-events');
  await waitForHarnessStartup(page);

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();
  await showSessionList(page);
  await expect(page.getByText('Filtered:', { exact: true })).toBeVisible();
  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await expect(page.locator('.session-item-title')).toContainText([
    'Follow up attention queue',
    'Build approval required',
  ]);
});

test('posting focus-input at runtime focuses textarea without activating attention filter', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=blank');
  await waitForHarnessStartup(page);

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeVisible();
  await postWebviewMessage(page, { type: 'command/focus-input' });
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();

  await showSessionList(page);
  await postWebviewMessage(page, { type: 'command/focus-input' });
  await expect(page.getByText('Filtered:', { exact: true })).not.toBeVisible();
  await expect(page.locator('.chat-header-filter-chip-label')).not.toBeVisible();
});

test('focus-input followed by open-attention-sessions switches from plain focus to attention filter', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=command-events');
  await waitForHarnessStartup(page);

  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();

  await showSessionList(page);
  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await postWebviewMessage(page, { type: 'command/focus-input' });
  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
});
