import { expect, test } from '@playwright/test';

test('keeps the selected suggestion visible when the help panel appears after a resize', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 360 });
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/');
  const items = page.locator('.composer-completion-item');
  await expect(items.first()).toBeVisible();
  const count = await items.count();
  for (let index = 1; index < count; index++) await composer.press('ArrowDown');
  const selected = page.locator('.composer-completion-item.selected');
  await expect(items.last()).toHaveClass(/\bselected\b/);
  await expect(page.locator('.composer-completion-help')).toHaveCount(0);

  // Narrow the descriptions so the selected one truncates, then resize to remeasure.
  await page.addStyleTag({ content: '.composer-completion-detail { max-width: 12px; }' });
  await page.setViewportSize({ width: 1000, height: 360 });
  await expect(page.locator('.composer-completion-help')).toBeVisible();

  const menu = page.locator('.composer-completion-menu');
  await expect
    .poll(async () => {
      const [menuBox, selectedBox] = await Promise.all([
        menu.boundingBox(),
        selected.boundingBox(),
      ]);
      return (
        selectedBox!.y >= menuBox!.y - 1 &&
        selectedBox!.y + selectedBox!.height <= menuBox!.y + menuBox!.height + 1
      );
    })
    .toBe(true);
});

test('opens each new command description in the help panel from its top', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  // Truncate every description and keep the panel short so its text scrolls.
  await page.addStyleTag({
    content:
      '.composer-completion-detail { max-width: 12px; } .composer-completion-help { max-height: 24px; }',
  });
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('/');
  const help = page.locator('.composer-completion-help');
  await expect(help).toBeVisible();
  const scrollTop = () => help.evaluate((element) => element.scrollTop);
  await expect
    .poll(() =>
      help.evaluate((element) => {
        element.scrollTop = element.scrollHeight;
        return element.scrollTop;
      })
    )
    .toBeGreaterThan(0);

  await composer.press('ArrowDown');
  await expect(help).toBeVisible();
  await expect.poll(scrollTop).toBe(0);
});
