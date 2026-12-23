import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { getE2EState, openEditorChat, waitForHarnessStartup } from './helpers';

async function openRalphForm(page: Page) {
  await waitForHarnessStartup(page);
  await openEditorChat(page);
  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.click();
  await composer.fill('/ralph');
  await expect(page.getByText('Start a Ralph loop on a plan document')).toBeVisible();
  await composer.press('Enter');
  await expect(page.locator('.ralph-form-card')).toBeVisible();
  return composer;
}

test('start form behaves as a modal and restores focus on Escape', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  const composer = await openRalphForm(page);

  const dialog = page.getByRole('dialog', { name: 'Start Ralph loop' });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Close' })).toBeFocused();

  await page.keyboard.press('Escape');

  await expect(dialog).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test('start form keeps actions reachable while its model picker is open at short heights', async ({
  page,
}) => {
  await page.setViewportSize({ width: 600, height: 360 });
  await page.goto('/e2e/harness/index.html?scenario=slash-commands');
  await openRalphForm(page);

  await page.getByRole('button', { name: /Advanced/ }).click();
  await page.locator('.ralph-form-card .model-picker-btn').click();
  await expect(page.locator('.ralph-form-card .dropdown-menu')).toBeVisible();

  const layout = await page.locator('.ralph-form-card').evaluate((card) => {
    const body = card.querySelector<HTMLElement>('.ralph-form-body');
    const footer = card.querySelector<HTMLElement>('.ralph-form-footer');
    if (!body || !footer) throw new Error('Ralph form layout is incomplete');
    const cardBox = card.getBoundingClientRect();
    const footerBox = footer.getBoundingClientRect();
    return {
      bodyOverflowY: getComputedStyle(body).overflowY,
      bodyHasOverflow: body.scrollHeight > body.clientHeight,
      cardTop: cardBox.top,
      cardBottom: cardBox.bottom,
      footerTop: footerBox.top,
      footerBottom: footerBox.bottom,
      viewportHeight: window.innerHeight,
    };
  });

  expect(layout.bodyOverflowY).toBe('auto');
  expect(layout.bodyHasOverflow).toBe(true);
  expect(layout.cardTop).toBeGreaterThanOrEqual(0);
  expect(layout.cardBottom).toBeLessThanOrEqual(layout.viewportHeight);
  expect(layout.footerTop).toBeGreaterThanOrEqual(layout.cardTop);
  expect(layout.footerBottom).toBeLessThanOrEqual(layout.viewportHeight);
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeInViewport();
  await expect(page.getByRole('button', { name: 'Start loop' })).toBeInViewport();
});

test('running dashboard shows status and iteration count', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');

  const dashboard = page.locator('.ralph-dashboard');
  await expect(dashboard).toBeVisible();

  await expect(page.locator('.ralph-dashboard-tag')).toContainText('Ralph');
  await expect(page.locator('.ralph-dashboard-plan')).toContainText('plan-abc123.md');
  await expect(page.locator('.ralph-dashboard-status-running')).toContainText('running');
  await expect(page.locator('.ralph-dashboard-meta')).toContainText('Iterations: 3 / 5');
});

test('iteration cards show verification verdicts for passed iteration', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');

  const passedCard = page.locator('.ralph-iter-card.ralph-iter-passed');
  await expect(passedCard).toBeVisible();
  await expect(passedCard.locator('.ralph-iter-index')).toContainText('#1');
  await expect(passedCard.locator('.ralph-iter-status')).toContainText('Passed');

  const passVerdicts = passedCard.locator('.ralph-iter-verdict-pass');
  await expect(passVerdicts).toHaveCount(3);

  const runningCard = page.locator('.ralph-iter-card.ralph-iter-running');
  await expect(runningCard).toBeVisible();
  await expect(runningCard.locator('.ralph-iter-index')).toContainText('#2');

  const pendingCard = page.locator('.ralph-iter-card.ralph-iter-pending');
  await expect(pendingCard).toBeVisible();
  await expect(pendingCard.locator('.ralph-iter-index')).toContainText('#3');
});

test('verification distinguishes skipped checks and command discrepancies after reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 600, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');
  await page.evaluate(() => {
    const runs = JSON.parse(localStorage.getItem('opencode.ralph.runs')!);
    const run = runs['session-ralph-1'];
    run.status = 'incomplete';
    run.stopReason = 'iteration_limit_with_gap';
    run.iterations[0].status = 'unverified';
    run.iterations[0].verification = { lint: 'skipped' };
    run.iterations[1].status = 'failed';
    run.iterations[1].endedAt = run.updatedAt;
    run.iterations[1].verification = { test: 'fail' };
    run.iterations[1].verificationEvidence = {
      test: {
        sessionId: 'session-ralph-child-2',
        messageId: 'msg-test',
        partId: 'part-test',
        command: 'npm test',
        exitCode: 1,
        reportedVerdict: 'pass',
      },
    };
    localStorage.setItem('opencode.ralph.runs', JSON.stringify(runs));
  });
  await page.reload();
  await expect(page.locator('.ralph-iter-status-unverified')).toHaveText('Unverified');
  await expect(page.locator('.ralph-iter-verdict-skipped')).toHaveText('lint:skipped (reported)');
  await expect(page.locator('.ralph-iter-verdict-fail')).toHaveText('test:fail (command)');
  await page.getByText('Verification command evidence', { exact: true }).click();
  await expect(page.getByRole('button', { name: /npm test - exit 1/ })).toContainText(
    'model reported PASS; command failed'
  );
});

test('stop button transitions run to stopped with manual_stop reason', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');

  await expect(page.locator('.ralph-dashboard-status-running')).toBeVisible();

  await page.getByRole('button', { name: 'Stop' }).click();

  await expect(page.locator('.ralph-dashboard-status-stopped')).toBeVisible();
  await expect(page.locator('.ralph-dashboard-stop-reason')).toHaveCount(0);

  await expect
    .poll(() =>
      getE2EState(page, () => {
        const raw = localStorage.getItem('opencode.ralph.runs');
        const runs = raw ? JSON.parse(raw) : {};
        const run = runs['session-ralph-1'];
        return { status: run?.status, stopReason: run?.stopReason };
      })
    )
    .toEqual({ status: 'stopped', stopReason: 'manual_stop' });
});

test('pause button transitions to paused and shows resume', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');

  await page.getByRole('button', { name: 'Pause' }).click();

  await expect(page.locator('.ralph-dashboard-status-paused')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Resume' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
});

test('incomplete runs show add-runs-and-continue action', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=ralph-dashboard');

  await page.evaluate(() => {
    const raw = window.localStorage.getItem('opencode.ralph.runs');
    const runs = raw ? JSON.parse(raw) : {};
    const run = runs['session-ralph-1'];
    runs['session-ralph-1'] = {
      ...run,
      status: 'incomplete',
      stopReason: 'iteration_limit_with_gap',
      currentIteration: 5,
      iterations: Array.from({ length: 5 }, (_, index) => ({
        index: index + 1,
        childSessionId: `session-ralph-child-${index + 1}`,
        status: 'passed',
        startedAt: run.updatedAt - (5 - index) * 100,
        endedAt: run.updatedAt - (5 - index) * 50,
        filesChanged: [],
        verification: { lint: 'pass', typecheck: 'pass', test: 'pass' },
      })),
    };
    window.localStorage.setItem('opencode.ralph.runs', JSON.stringify(runs));
  });

  await page.reload();

  await expect(page.locator('.ralph-dashboard-status-incomplete')).toBeVisible();
  await expect(page.locator('.ralph-dashboard-meta')).toContainText('Iterations: 5 / 5');
  await expect(page.getByRole('button', { name: 'Add 5 runs & continue' })).toBeVisible();
});
