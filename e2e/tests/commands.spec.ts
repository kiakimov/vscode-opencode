import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import {
  openEditorChat,
  openSessionFromList,
  showSessionList,
  waitForHarnessStartup,
} from './helpers';

/** The VS Code view that the harness page emulates. */
type HarnessView =
  | { surface: 'sidebar' }
  | {
      surface: 'editor';
      route: { type: 'session'; sessionId: string } | { type: 'new-session' };
    };

type HarnessStateWindow = Window & {
  __openCodeE2E?: {
    getView?: () => HarnessView;
    getComposerState?: () => { activeSessionId: string | null };
  };
};

function getHarnessView(page: Page) {
  // SAFETY: The isolated harness exposes its view state on the page window.
  return page.evaluate(() => (window as HarnessStateWindow).__openCodeE2E?.getView?.());
}

function getActiveSessionId(page: Page) {
  return page.evaluate(
    // SAFETY: The isolated harness exposes its composer state on the page window.
    () => (window as HarnessStateWindow).__openCodeE2E?.getComposerState?.().activeSessionId
  );
}

test('explains native command execution without inventing a delegation badge', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=slash-commands&nativeCommand=1');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/aud');
  await expect(
    page.locator('.composer-completion-item').filter({ hasText: '/audit' })
  ).toContainText('Runs according to its OpenCode definition');
  await expect(page.locator('.composer-completion-help')).toContainText(
    'Follow children in the session list'
  );
  await expect(page.locator('.composer-completion-help')).toContainText(
    'results return to the parent'
  );
  await expect(page.locator('.composer-completion-item')).not.toContainText('Delegated');
  await composer.press('Tab');
  await expect(composer).toContainText('/audit');
});

for (const [width, height] of [
  [460, 600],
  [1100, 600],
  [460, 360],
] as const) {
  test(`shows command help in a separate panel above suggestions at ${width}x${height}`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({ width, height });
    await page.goto('/e2e/harness/index.html?scenario=slash-commands&nativeCommand=1');
    const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
    await composer.fill('/');
    const command = page.locator('.composer-completion-item').filter({ hasText: '/audit' });
    await expect(command).toBeVisible();
    // Select the native command without closing the suggestions.
    const itemCount = await page.locator('.composer-completion-item').count();
    for (let index = 0; index < itemCount; index++) {
      if (await command.evaluate((element) => element.classList.contains('selected'))) break;
      await composer.press('ArrowDown');
    }
    const help = page.locator('.composer-completion-help');
    const menu = page.locator('.composer-completion-menu');
    await expect(help).toBeVisible();
    await expect(menu.locator('.composer-completion-help')).toHaveCount(0);
    await page.locator('.composer-completion-popup').evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    const helpBox = await help.boundingBox();
    const menuBox = await menu.boundingBox();
    expect(helpBox).not.toBeNull();
    expect(menuBox).not.toBeNull();
    expect(helpBox!.y).toBeGreaterThanOrEqual(8);
    expect(helpBox!.y + helpBox!.height + 6).toBeLessThanOrEqual(menuBox!.y);
    expect(Math.abs(helpBox!.width - menuBox!.width)).toBeLessThanOrEqual(1);
    expect(menuBox!.height).toBeLessThanOrEqual(220);
    expect(await help.evaluate((element) => element.scrollHeight <= element.clientHeight)).toBe(
      true
    );
    await menu.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(help).toBeVisible();
    expect(Math.abs((await help.boundingBox())!.y - helpBox!.y)).toBeLessThanOrEqual(1);
    await page.screenshot({ path: testInfo.outputPath('command-help-above.png') });
    await composer.fill('/plan');
    await expect(help).toHaveCount(0);
  });
}

test('sends multiple inline skill chips without duplicating them above the message', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('Use $[browser-bridge] to inspect the page, then $[unslop].');
  await expect(composer.locator('[data-chip-type="mention-skill"]')).toHaveText([
    'browser-bridge',
    'unslop',
  ]);
  await composer.press('Enter');
  const message = page.locator('.user-message-card').last();
  await expect(message.locator('.user-message-text .inline-chip')).toHaveText([
    'browser-bridge',
    'unslop',
  ]);
  await expect(message.locator('.message-attachments')).toHaveCount(0);
  await expect(message).not.toContainText('Use the skill tool');
  await page.screenshot({ path: testInfo.outputPath('inline-skills.png') });
});

test('shows multiple leading skill chips above the message', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 500, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  const prompt = 'Inspect the page and rewrite the copy without changing its meaning.';
  await composer.fill(`$[browser-bridge] $[unslop] ${prompt}`);
  await expect(composer.locator('[data-chip-type="mention-skill"]')).toHaveText([
    'browser-bridge',
    'unslop',
  ]);
  await composer.press('Enter');
  const message = page.locator('.user-message-card').last();
  await expect(message.locator('.user-message-text')).toHaveText(prompt);
  await expect(message.locator('.user-message-text .inline-chip')).toHaveCount(0);
  const attachments = message.locator('.message-attachments-leading');
  await expect(attachments.locator('.message-attachment-chip .chip-label')).toHaveText([
    'browser-bridge',
    'unslop',
  ]);
  await expect(message).not.toContainText('Use the skill tool');
  const railBox = await attachments.boundingBox();
  const textBox = await message.locator('.user-message-text').boundingBox();
  expect(railBox).not.toBeNull();
  expect(textBox).not.toBeNull();
  expect(railBox!.y + railBox!.height).toBeLessThanOrEqual(textBox!.y);
  await page.screenshot({ path: testInfo.outputPath('skill-attachments.png') });
});

test('hides disabled slash commands', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  for (const [command, description] of [
    ['/new', 'Start a new chat session'],
    ['/sessions', 'Open the session list'],
    ['/fork', 'Fork the current session'],
    ['/attach', 'Pick files or folders to attach'],
    ['/abort', 'Stop the current run'],
    ['/models', 'Open the model picker'],
  ] as const) {
    await composer.fill(command);
    await expect(page.getByText(description, { exact: true })).not.toBeVisible();
  }
});

test('reacts to host command events for focus and attention sessions', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  // The host sends input focus to an editor chat.
  await page.goto('/e2e/harness/index.html?scenario=command-events');
  await waitForHarnessStartup(page);
  await expect
    .poll(() => getHarnessView(page))
    .toEqual({
      surface: 'editor',
      route: { type: 'session', sessionId: 'session-command-events' },
    });
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();

  // The host sends the attention filter to the sidebar session list.
  await showSessionList(page);
  await expect(page.getByText('Filtered:', { exact: true })).toBeVisible();
  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await expect(page.locator('.session-item-title')).toContainText([
    'Follow up attention queue',
    'Build approval required',
  ]);
});

test('opens a session from the attention-filtered list in an editor chat', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=command-events');
  await waitForHarnessStartup(page);
  await showSessionList(page);

  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await openSessionFromList(
    page,
    page
      .locator('.session-item')
      .filter({ hasText: 'Build approval required' })
      .getByRole('button')
      .first()
  );

  await expect
    .poll(() => getHarnessView(page))
    .toEqual({
      surface: 'editor',
      route: { type: 'session', sessionId: 'session-command-events-3' },
    });
  await expect.poll(() => getActiveSessionId(page)).toBe('session-command-events-3');
});

test('reapplies the attention filter after reload when host command events fire again', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.goto('/e2e/harness/index.html?scenario=command-events');
  await waitForHarnessStartup(page);
  await showSessionList(page);

  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await page.reload();
  await waitForHarnessStartup(page);

  await expect(page.locator('.chat-header-filter-chip-label')).toHaveText('Needs attention');
  await expect(page.locator('.session-item-title')).toContainText([
    'Follow up attention queue',
    'Build approval required',
  ]);

  await openEditorChat(page, 'session-command-events');
  await page.reload();
  await waitForHarnessStartup(page);
  await expect(page.locator('[role="textbox"][aria-multiline="true"]').first()).toBeFocused();
});
