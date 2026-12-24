import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { InitialWebviewState } from '../../src/shared/protocol';
import type { Session } from '../../src/webview/types';
import {
  installPlaybackCapture,
  postWebviewMessage,
  showSessionList,
  waitForHarnessStartup,
} from './helpers';

test('shows both editor drafts and replaces the submitted one with its session', async ({
  page,
}) => {
  await page.setViewportSize({ width: 450, height: 650 });
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await expect(page.getByRole('textbox', { name: 'Search sessions' })).toBeVisible();

  await postWebviewMessage(page, {
    type: 'editor-tabs/state',
    payload: {
      open: true,
      sessionIds: [],
      openSessionIds: [],
      draftViewIds: ['editor-1', 'editor-2'],
      activeDraftViewId: 'editor-2',
    },
  });
  const drafts = page.getByRole('group', { name: 'Open drafts' });
  const first = drafts.getByRole('button', { name: 'New session 1' });
  const second = drafts.getByRole('button', { name: 'New session 2' });
  await expect(first).toBeVisible();
  await expect(second).toHaveAttribute('aria-current', 'page');
  const revealedDrafts = () =>
    page.evaluate(() => {
      // SAFETY: The browser harness exposes the draft reveal requests it receives.
      const harness = (
        window as typeof window & { __openCodeE2E?: { revealedDraftViewIds: string[] } }
      ).__openCodeE2E;
      return harness?.revealedDraftViewIds;
    });
  await first.click({ position: { x: 2, y: 2 } });
  await expect.poll(revealedDrafts).toEqual(['editor-1']);
  await page.keyboard.press('Tab');
  await expect(second).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.session-item.keyboard-focus')).toHaveCount(0);
  await page.keyboard.press('Enter');
  await expect.poll(revealedDrafts).toEqual(['editor-1', 'editor-2']);

  const time = Date.now();
  await postWebviewMessage(page, {
    type: 'server/event',
    payload: {
      type: 'session.created',
      workspaceDirectory: '/workspace/opencode',
      properties: {
        info: {
          id: 'ses_submitted',
          projectID: 'project-opencode',
          directory: '/workspace/opencode',
          title: 'New Chat',
          version: '2',
          time: { created: time, updated: time },
        },
      },
    },
  });
  await postWebviewMessage(page, {
    type: 'editor-tabs/state',
    payload: {
      open: true,
      sessionIds: ['ses_submitted'],
      openSessionIds: ['ses_submitted'],
      activeSessionId: 'ses_submitted',
      draftViewIds: ['editor-2'],
    },
  });
  // The only remaining draft needs no number.
  const remaining = drafts.getByRole('button', { name: 'New session', exact: true });
  await expect(remaining).toBeVisible();
  await expect(first).toHaveCount(0);
  await expect(second).toHaveCount(0);
  await expect(
    page.locator('.session-item-main[aria-current="page"]').getByText('New Chat', { exact: true })
  ).toBeVisible();
  await remaining.click();
  await expect.poll(revealedDrafts).toEqual(['editor-1', 'editor-2', 'editor-2']);
});

test('closes an unsent draft from its row menu and lists it under Active', async ({ page }) => {
  await page.setViewportSize({ width: 450, height: 650 });
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await expect(page.getByRole('textbox', { name: 'Search sessions' })).toBeVisible();
  await postWebviewMessage(page, {
    type: 'editor-tabs/state',
    payload: { open: true, sessionIds: [], openSessionIds: [], draftViewIds: ['editor-1'] },
  });
  const draft = page
    .getByRole('group', { name: 'Open drafts' })
    .getByRole('button', { name: 'New session', exact: true });

  // Draft titles line up with session titles and use the same text style, including the
  // centered wide list.
  const draftTitle = draft.locator('.session-item-title-text');
  const sessionTitle = page
    .locator('.session-item[data-session-id] .session-item-title-text')
    .first();
  const titleStyle = (element: Element) => ({
    x: Math.round(element.getBoundingClientRect().x),
    font: getComputedStyle(element).font,
  });
  for (const width of [450, 1200]) {
    await page.setViewportSize({ width, height: 650 });
    await expect(draftTitle).toBeVisible();
    await expect(sessionTitle).toBeVisible();
    await expect
      .poll(async () => [
        await draftTitle.evaluate(titleStyle),
        await sessionTitle.evaluate(titleStyle),
      ])
      .toEqual([await sessionTitle.evaluate(titleStyle), await sessionTitle.evaluate(titleStyle)]);
  }
  await page.setViewportSize({ width: 450, height: 650 });

  await page.getByRole('button', { name: 'Show only active sessions' }).click();
  await expect(page.getByRole('button', { name: 'Clear Active filter' })).toBeVisible();
  await expect(draft).toBeVisible();

  await draft.click({ button: 'right' });
  const menu = page.getByRole('menu', { name: 'Draft actions' });
  await expect(menu.getByRole('menuitem', { name: 'Close session' })).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(draft).toBeFocused();

  // A click near the right edge keeps the whole menu inside the window, like session menus.
  // The hover close button takes the last pixels of the row.
  const row = await draft.boundingBox();
  await draft.click({ button: 'right', position: { x: (row?.width ?? 0) - 30, y: 8 } });
  await expect(menu).toBeVisible();
  await expect
    .poll(() => menu.evaluate((element) => element.getBoundingClientRect().right))
    .toBeLessThanOrEqual(450 - 8);
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);

  // A very narrow panel keeps both 8px margins around the menu.
  await page.setViewportSize({ width: 180, height: 650 });
  await draft.click({ button: 'right', position: { x: 4, y: 8 } });
  await expect(menu).toBeVisible();
  await expect
    .poll(() =>
      menu.evaluate((element) => {
        const { left, right } = element.getBoundingClientRect();
        return { left: Math.round(left), right: Math.round(right) };
      })
    )
    .toEqual({ left: 8, right: 180 - 8 });
  await page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await page.setViewportSize({ width: 450, height: 650 });
  await draft.click({ button: 'right' });
  await menu.getByRole('menuitem', { name: 'Close session' }).click();
  await expect(menu).toHaveCount(0);
  const closedDrafts = () =>
    page.evaluate(() => {
      // SAFETY: The browser harness exposes the draft close requests it receives.
      const harness = (
        window as typeof window & { __openCodeE2E?: { closedDraftViewIds: string[] } }
      ).__openCodeE2E;
      return harness?.closedDraftViewIds;
    });
  await expect.poll(closedDrafts).toEqual(['editor-1']);

  // Hovering the row shows the same close button as an active session row has.
  const close = page
    .getByRole('group', { name: 'Open drafts' })
    .getByRole('button', { name: 'Close session: New session' });
  await expect(close).toBeHidden();
  await draft.hover();
  await expect(close).toBeVisible();
  // The close button sits beside the open button, not over its edge.
  const closeBox = (await close.boundingBox())!;
  const draftBox = (await draft.boundingBox())!;
  expect(draftBox.x + draftBox.width).toBeLessThanOrEqual(closeBox.x);
  // A press that starts on the close button and ends on the title neither closes nor opens it.
  await page.mouse.move(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(draftBox.x + 20, draftBox.y + draftBox.height / 2);
  await page.mouse.up();
  await expect.poll(closedDrafts).toEqual(['editor-1']);
  await close.click();
  await expect.poll(closedDrafts).toEqual(['editor-1', 'editor-1']);
  // The close button does not also open the draft.
  const revealed = await page.evaluate(
    () =>
      // SAFETY: The browser harness exposes the draft reveal requests it receives.
      (window as typeof window & { __openCodeE2E?: { revealedDraftViewIds: string[] } })
        .__openCodeE2E?.revealedDraftViewIds ?? []
  );
  expect(revealed).toEqual([]);
});

test('opens rows in a narrow grouped list and reveals groups in batches', async ({ page }) => {
  await page.setViewportSize({ width: 450, height: 650 });
  const sessions = Array.from({ length: 30 }, (_, index): Session => {
    const date = new Date();
    date.setHours(12, 0, 0, 0);
    date.setDate(date.getDate() - index);
    const updated = date.getTime();
    return {
      id: `session-${index}`,
      projectID: 'fixture',
      directory: '/repo',
      title: `Conversation ${index}`,
      version: '2',
      time: { created: updated, updated },
      summary: { files: 0, additions: 0, deletions: 0 },
    };
  });
  await installPlaybackCapture(page, {
    session: sessions[0],
    initialMessages: [],
    childSessions: [
      ...Array.from({ length: 101 }, (_, index) => ({
        ...sessions[0]!,
        id: `session-today-${index}`,
        title: `Today conversation ${index}`,
      })),
      ...sessions.slice(1),
    ].map((session) => ({ session, status: { type: 'idle' } })),
  });
  const settings: Partial<InitialWebviewState> = {
    sessionList: {
      showContextUsageForActiveSessions: true,
      grouping: 'day',
      ticketPattern: '',
      groupsPerPage: 10,
      archiveAfterDays: 2,
    },
    workingSessionIds: ['session-0'],
  };
  await page.addInitScript((state) => {
    Reflect.set(window, 'openCodeInitialStateOverrides', state);
  }, settings);
  await page.goto('/e2e/harness/index.html?scenario=session-playback&surface=sidebar');
  await expect(page.locator('.session-list-custom-groups > .session-list-section')).toHaveCount(10);
  const today = page.locator('.session-list-custom-groups > .session-list-section').first();
  await expect(today.getByText('Conversation 0', { exact: true })).toBeInViewport();
  const listTitle = page.locator('.chat-header-title-text').filter({ hasText: 'Sessions' }).first();
  const groupTitle = today.locator('.chat-header-title-text');
  await expect(groupTitle).toHaveText('Today (102)');
  const titleStyle = (element: Element) => ({
    x: element.getBoundingClientRect().x,
    font: getComputedStyle(element).font,
  });
  expect(await groupTitle.evaluate(titleStyle)).toEqual(await listTitle.evaluate(titleStyle));
  await page.setViewportSize({ width: 1200, height: 370 });
  await expect
    .poll(async () => {
      const group = await groupTitle.evaluate(titleStyle);
      const header = await listTitle.evaluate(titleStyle);
      return { offset: group.x - header.x, sameFont: group.font === header.font };
    })
    .toEqual({ offset: 0, sameFont: true });
  await page.setViewportSize({ width: 450, height: 650 });
  const second = page.locator('.session-list-custom-groups > .session-list-section').nth(1);
  await expect(second.locator('.session-list-section-title')).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
  await second.locator('.session-list-section-toggle').click();
  await expect(second.getByText('Conversation 1', { exact: true })).toBeInViewport();
  await page.getByRole('button', { name: 'Show more sessions' }).click();
  await expect(page.locator('.session-list-custom-groups > .session-list-section')).toHaveCount(20);
  await page.getByRole('button', { name: 'Show only active sessions' }).click();
  const clearActive = page.getByRole('button', { name: 'Clear Active filter' });
  await expect(clearActive).toBeVisible();
  await expect(page.getByRole('button', { name: 'Show only active sessions' })).toHaveCount(0);
  await expect(page.locator('.session-list-custom-groups')).toHaveCount(0);
  await expect(page.locator('.session-list-view .session-item')).toHaveCount(1);
  await expect(page.locator('.session-list-view .session-item')).toContainText('Conversation 0');
  await clearActive.click();
  await expect(page.locator('.session-list-custom-groups > .session-list-section')).toHaveCount(10);
});

test('marks active sessions and toggles them from the button over the age', async ({ page }) => {
  await page.setViewportSize({ width: 450, height: 650 });
  const updated = Date.now() - 3 * 60_000;
  const sessions = ['active', 'closed'].map((id): Session => ({
    id,
    projectID: 'fixture',
    directory: '/repo',
    title: `Conversation ${id}`,
    version: '2',
    time: { created: updated, updated },
    summary: { files: 0, additions: 0, deletions: 0 },
  }));
  await installPlaybackCapture(page, {
    session: sessions[0]!,
    initialMessages: [],
    // The capture already lists its main session; a second copy would duplicate its list row.
    childSessions: sessions.slice(1).map((session) => ({ session, status: { type: 'idle' } })),
  });
  const settings: Partial<InitialWebviewState> = { workingSessionIds: ['active'] };
  await page.addInitScript((state) => {
    Reflect.set(window, 'openCodeInitialStateOverrides', state);
  }, settings);
  await page.goto('/e2e/harness/index.html?scenario=session-playback');
  await showSessionList(page);
  const row = (id: string) => page.locator(`.session-item[data-session-id="${id}"]`);
  const close = row('active').getByRole('button', { name: 'Close session: Conversation active' });
  const age = row('active').locator('.session-item-age');
  await expect(age).toBeVisible();
  await expect(close).toBeHidden();
  // An active session without another status shows the Active filter's blue dot.
  const activeMark = row('active').locator('.session-item-leading .session-status-indicator');
  await expect(activeMark).toHaveClass(/is-working/);
  const filterDot = page.locator('.chat-header-active-dot');
  await expect(filterDot).toBeVisible();
  await expect(activeMark).toHaveCSS(
    'background-color',
    await filterDot.evaluate((dot) => getComputedStyle(dot).backgroundColor)
  );
  await expect(
    row('closed').locator('.session-item-leading .session-status-indicator')
  ).toHaveCount(0);
  const markActive = row('closed').getByRole('button', {
    name: 'Mark active: Conversation closed',
  });
  await expect(markActive).toBeHidden();
  await row('closed').hover();
  await expect(markActive.locator('.session-item-working-dot')).toBeVisible();
  await expect(row('closed').locator('.session-item-age')).toBeHidden();

  await row('active').hover();
  await expect(close).toBeVisible();
  await expect(age).toBeHidden();
  // The button covers the right edge of the age instead of moving the row content.
  const ageBox = (await age.boundingBox())!;
  const closeBox = (await close.boundingBox())!;
  expect(Math.abs(closeBox.y + closeBox.height / 2 - (ageBox.y + ageBox.height / 2))).toBeLessThan(
    1
  );
  expect(closeBox.x + closeBox.width).toBeGreaterThanOrEqual(ageBox.x + ageBox.width);
  expect(closeBox.x + closeBox.width).toBeLessThanOrEqual(ageBox.x + ageBox.width + 4);

  // A press on Close released over the title cancels it and does not open the session.
  await markPage(page);
  await page.mouse.move(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
  await page.mouse.down();
  await row('active').locator('.session-item-title').hover();
  await page.mouse.up();
  await expect(close).toBeVisible();
  // Opening a session reloads the harness page as its editor tab, which drops the marker.
  expect(await keptMarkedPage(page)).toBe(true);
  expect(await harnessView(page)).toEqual({ surface: 'sidebar' });
  // After a click on the action, arrow keys and Enter open the selected session, not the action.
  await page.mouse.click(closeBox.x + closeBox.width / 2, closeBox.y + closeBox.height / 2);
  await expect(row('active').locator('.session-item-main')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await Promise.all([page.waitForEvent('load'), page.keyboard.press('Enter')]);
  await waitForHarnessStartup(page);
  expect(await harnessView(page)).toEqual({
    surface: 'editor',
    route: { type: 'session', sessionId: 'closed' },
  });
  await showSessionList(page);
  await row('active').hover();

  // The same release without the press opens it, so the check above can fail.
  await Promise.all([
    page.waitForEvent('load'),
    (async () => {
      await page.mouse.down();
      await page.mouse.up();
    })(),
  ]);
  await waitForHarnessStartup(page);
  expect(await harnessView(page)).toEqual({
    surface: 'editor',
    route: { type: 'session', sessionId: 'active' },
  });
});

/** The VS Code view that the harness page emulates. */
type HarnessView =
  | { surface: 'sidebar' }
  | { surface: 'editor'; route: { type: 'session'; sessionId: string } | { type: 'new-session' } };

type HarnessViewWindow = Window & {
  __openCodeE2E?: { getView?: () => HarnessView };
  openCodeKeptPageMarker?: boolean;
};

/** Returns the VS Code view that the harness page currently emulates. */
function harnessView(page: Page) {
  // SAFETY: The isolated harness exposes its view state on the page window.
  return page.evaluate(() => (window as HarnessViewWindow).__openCodeE2E?.getView?.());
}

/** Marks the current page document, so a later check can detect a harness reload. */
function markPage(page: Page) {
  return page.evaluate(() => {
    // SAFETY: Only this spec reads the marker on the isolated harness window.
    (window as HarnessViewWindow).openCodeKeptPageMarker = true;
  });
}

/** Whether the marked page document survives a frame and the harness navigation delay. */
function keptMarkedPage(page: Page) {
  return page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    // SAFETY: `markPage` sets this optional marker on the isolated harness window.
    return (window as HarnessViewWindow).openCodeKeptPageMarker === true;
  });
}
