import type { Locator, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import {
  getListDistanceFromBottom,
  waitForAnimationFrames,
  waitForHarnessStartup,
} from './helpers';

const latest = '[data-msg-id="message-large-assistant-239"]';

async function openTranscript(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/e2e/harness/index.html?scenario=large-transcript&anchorLinks=1');
  await waitForHarnessStartup(page);
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  await expect(page.locator(latest)).toBeVisible();
  return errors;
}

/** Reads the target's distance from the list top and whether the sticky prompt covers it. */
function readTargetPosition(target: Locator) {
  return target.evaluate((element) => {
    const list = element.closest('.interactive-list')!;
    const listTop = list.getBoundingClientRect().top;
    const top = element.getBoundingClientRect().top;
    const stickyBottom = list
      .querySelector('.latest-user-message-sticky-overlay .latest-user-message-sticky-bottom-solid')
      ?.getBoundingClientRect().bottom;
    return {
      fromTop: Math.round(top - listTop),
      covered: stickyBottom !== undefined && top < stickyBottom - 1,
    };
  });
}

/**
 * Expects the target near the top and not under the sticky prompt. The reserved prompt height
 * may remain above it, and a target near the end may stay lower when the list cannot scroll.
 */
async function expectAtVisibleTop(target: Locator) {
  await expect
    .poll(async () => {
      if (!(await target.count())) return 'unmounted';
      const position = await readTargetPosition(target);
      const atBottom = (await getListDistanceFromBottom(target.page())) <= 1;
      return !position.covered && position.fromTop >= 0 && (position.fromTop <= 160 || atBottom)
        ? 'aligned'
        : position;
    })
    .toBe('aligned');
}

/** Returns to the latest response; earlier navigation may have unmounted its row. */
async function returnToLatest(page: Page) {
  await page.getByRole('button', { name: 'Scroll to latest message' }).click();
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  await expect(page.locator(latest)).toBeVisible();
}

function link(page: Page, name: string) {
  return page.locator(latest).getByRole('link', { name, exact: true });
}

test('navigates within one response and prefers its own duplicate top anchor', async ({ page }) => {
  const errors = await openTranscript(page);

  await link(page, 'Later section').click();
  await expectAtVisibleTop(page.locator(latest).locator('h2', { hasText: 'Later section' }));

  await link(page, 'Back to top').click();
  await expectAtVisibleTop(page.locator(`${latest} [data-opencode-anchor="top"]`));
  // The previous report also has #top, but the clicked response owns the nearest match.
  await expect(page.locator(latest)).toBeInViewport();
  expect(errors).toEqual([]);
});

test('renders a named anchor without an href as text, not as a link', async ({ page }) => {
  await openTranscript(page);
  // VS Code injects these unlayered defaults into every webview.
  await page.addStyleTag({
    content: [
      'a { color: rgb(76, 160, 255); }',
      'a:hover { color: rgb(1, 2, 3); }',
      'a code { text-decoration: underline; }',
    ].join('\n'),
  });
  const anchor = page.locator(`${latest} [data-opencode-anchor="tracking-r1"]`);

  // A fragment link still goes to the anchor.
  await link(page, 'Tracking R1').click();
  await expectAtVisibleTop(anchor);
  await expect(anchor).toHaveText('Tracking R1');
  await expect(anchor).not.toHaveAttribute('href');
  const codeDecoration = await page
    .locator(`${latest} [data-opencode-anchor="tracking-code"] code`)
    .evaluate((element) => getComputedStyle(element).textDecorationLine);
  expect(codeDecoration).toBe('none');

  await anchor.hover();
  const styles = await anchor.evaluate((element) => {
    const own = getComputedStyle(element);
    const text = getComputedStyle(element.parentElement!);
    return {
      color: own.color,
      textColor: text.color,
      decoration: own.textDecorationLine,
      cursor: own.cursor,
    };
  });
  expect(styles.color).toBe(styles.textColor);
  expect(styles.decoration).toBe('none');
  expect(styles.cursor).not.toBe('pointer');

  // A real link keeps the link color.
  const backToTop = link(page, 'Back to top');
  const linkColor = await backToTop.evaluate((element) => getComputedStyle(element).color);
  expect(linkColor).not.toBe(styles.textColor);
});

test('scrolls up to earlier and unmounted responses', async ({ page }) => {
  const errors = await openTranscript(page);
  const far = page.locator('[data-msg-id="message-large-assistant-5"]');
  await expect(far).toHaveCount(0);

  await link(page, 'Section 237').click();
  await expectAtVisibleTop(
    page.locator('[data-msg-id="message-large-assistant-237"] h2', { hasText: 'Section 237' })
  );

  await returnToLatest(page);
  await link(page, 'R1').click();
  await expectAtVisibleTop(
    page.locator('[data-msg-id="message-large-assistant-200"] [data-opencode-anchor="r1"]')
  );

  await returnToLatest(page);
  await link(page, 'Section 5').click();
  await expectAtVisibleTop(far.locator('h2', { hasText: 'Section 5' }));
  expect(errors).toEqual([]);
});

test('keeps the anchor when a pending history page arrives', async ({ page }) => {
  await page.goto(
    '/e2e/harness/index.html?scenario=large-transcript&anchorLinks=1&windowed=1&deferHistory=1&messagePageSize=50'
  );
  await waitForHarnessStartup(page);
  const list = page.locator('.interactive-list');
  const pendingHistoryRequests = () =>
    page.evaluate(() =>
      // SAFETY: The isolated harness holds older pages until the test releases them.
      (
        window as typeof window & { __openCodeE2E: { pendingHistoryRequestCount(): number } }
      ).__openCodeE2E.pendingHistoryRequestCount()
    );
  await list.hover();
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -5000);
      return pendingHistoryRequests();
    })
    .toBe(1);
  // The wheel starts loading before the top; keep the request pending and reach the top.
  await expect
    .poll(async () => {
      await page.mouse.wheel(0, -5000);
      return list.evaluate((element) => element.scrollTop);
    })
    .toBe(0);
  expect(await pendingHistoryRequests()).toBe(1);

  const earliest = page.locator('[data-msg-id="message-large-assistant-215"]');
  await earliest.getByRole('link', { name: 'Own section', exact: true }).click();
  const heading = earliest.locator('h2', { hasText: 'Own section' });
  await expectAtVisibleTop(heading);
  // Wait for alignment to settle; the first acceptable frame can still precede the sticky prompt.
  const alignedTop = await heading.evaluate(async (element) => {
    let top = element.getBoundingClientRect().top;
    for (let stable = 0; stable < 10; stable += 1) {
      await new Promise(requestAnimationFrame);
      const next = element.getBoundingClientRect().top;
      if (Math.abs(next - top) > 0.5) stable = -1;
      top = next;
    }
    return top;
  });
  await expectAtVisibleTop(heading);

  // The history load started before the click, so its old anchor must not win on arrival.
  await page.evaluate(() =>
    // SAFETY: The isolated harness exposes its deferred history controls.
    (
      window as typeof window & { __openCodeE2E: { releaseHistoryRequests(): void } }
    ).__openCodeE2E.releaseHistoryRequests()
  );
  await expect(list.locator('.message-history-banner.is-loading')).toHaveCount(0);
  await waitForAnimationFrames(page, 10);
  expect(
    Math.abs(
      (await heading.evaluate((element) => element.getBoundingClientRect().top)) - alignedTop
    )
  ).toBeLessThanOrEqual(1);
});

test('resolves URL-encoded Cyrillic heading anchors from the keyboard', async ({ page }) => {
  await openTranscript(page);

  const cyrillic = link(page, 'Раздел');
  await cyrillic.focus();
  await page.keyboard.press('Enter');
  await expectAtVisibleTop(
    page.locator('[data-msg-id="message-large-assistant-230"] h2', { hasText: 'Раздел' })
  );
});

test('searches the whole transcript and restores the position when an anchor is missing', async ({
  page,
}) => {
  const errors = await openTranscript(page);
  const list = page.locator('.interactive-list');
  const missing = link(page, 'Missing');
  await missing.scrollIntoViewIfNeeded();
  const startScrollTop = await list.evaluate((element) => element.scrollTop);
  const startTop = await missing.evaluate((element) => element.getBoundingClientRect().top);

  await missing.click();
  await expect
    .poll(() => list.evaluate((element) => element.scrollTop), { intervals: [16] })
    .toBeLessThan(startScrollTop / 2);
  await expect
    .poll(
      async () =>
        (await missing.count()) &&
        Math.round(
          (await missing.evaluate((element) => element.getBoundingClientRect().top)) - startTop
        ),
      { timeout: 30_000 }
    )
    .toBe(0);
  expect(errors).toEqual([]);
});

test('returns to the latest message after a missing anchor when following', async ({ page }) => {
  await openTranscript(page);
  await expect.poll(() => getListDistanceFromBottom(page)).toBeLessThanOrEqual(1);
  // Activate from the keyboard so the link click does not first scroll the transcript.
  await link(page, 'Missing').evaluate((element) => element.focus({ preventScroll: true }));
  await page.keyboard.press('Enter');
  await expect
    .poll(() => getListDistanceFromBottom(page), { intervals: [16] })
    .toBeGreaterThan(1000);
  await expect
    .poll(() => getListDistanceFromBottom(page), { timeout: 30_000 })
    .toBeLessThanOrEqual(1);
});
