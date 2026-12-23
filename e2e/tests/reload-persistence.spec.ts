import { expect, test } from '@playwright/test';
import {
  getE2EState,
  getFirstPromptParts,
  openSessionFromList,
  postWebviewMessage,
} from './helpers';

const SESSION_ID = 'session-reload-persistence';

test('restores the main chat in a folder after a month away', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=session-search');
  await openSessionFromList(
    page,
    page.locator('.session-item').filter({ hasText: 'Beta rollout notes' })
  );
  // Editor chats have no title header, so check which session the chat shows.
  const activeSessionId = () =>
    getE2EState(
      page,
      () =>
        // SAFETY: The isolated harness exposes its composer state on the page window.
        (
          window as Window & {
            __openCodeE2E?: { getComposerState?: () => { activeSessionId: string | null } };
          }
        ).__openCodeE2E?.getComposerState?.().activeSessionId
    );
  await expect.poll(activeSessionId).toBe('session-search-beta');

  await page.evaluate(() => {
    localStorage.setItem(
      'opencode.lastOpenedView:/workspace/opencode',
      JSON.stringify({
        type: 'session',
        sessionId: 'session-search-beta',
        directory: '/workspace/opencode',
        timestamp: Date.now() - 30 * 24 * 60 * 60 * 1000,
      })
    );
  });
  await page.reload();
  await expect.poll(activeSessionId).toBe('session-search-beta');
});

test('keeps selected model, agent, MCP, and permission mode after reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=reload-persistence');

  await page.getByLabel('Select agent').click();
  await page.getByRole('button', { name: /Plan Draft implementation plans/i }).click();
  await expect(page.getByLabel('Select agent')).toContainText('Plan');

  await page.getByLabel('GitHub Copilot / GPT-5 mini').click();
  await page.getByRole('button', { name: 'GLM 5.1', exact: true }).click();
  await expect(page.locator('.model-name-text')).toContainText('GLM 5.1');
  await expect(page.getByLabel('Thinking level')).toContainText('Default');

  await page.getByRole('button', { name: 'Default permissions' }).click();
  await page.getByRole('button', { name: 'Full access' }).click();
  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();

  const mcpButton = page.getByRole('button', { name: /MCPs? enabled/i });
  await mcpButton.click();
  await page.getByRole('button', { name: /github/i }).click();
  await expect(page.locator('.dropdown-item.selected').filter({ hasText: 'github' })).toBeVisible();
  await page.keyboard.press('Escape');

  await expect
    .poll(() =>
      getE2EState(page, () => ({
        sessionSelectedAgents: localStorage.getItem('opencode.sessionSelectedAgents'),
        sessionSelectedModels: localStorage.getItem('opencode.sessionSelectedModels'),
        sessionPermissionModes: localStorage.getItem('opencode.sessionPermissionModes'),
        sessionSelectedMcps: localStorage.getItem('opencode.sessionSelectedMcps'),
      }))
    )
    .toMatchObject({
      sessionSelectedAgents: JSON.stringify({ [SESSION_ID]: 'plan' }),
      sessionSelectedModels: JSON.stringify({
        [SESSION_ID]: { providerID: 'z-ai', modelID: 'glm-5.1' },
      }),
      sessionPermissionModes: JSON.stringify({ [SESSION_ID]: 'full' }),
      sessionSelectedMcps: JSON.stringify({ [SESSION_ID]: ['chrome', 'github'] }),
    });

  await page.reload();

  await expect(page.getByLabel('Select agent')).toContainText('Plan');
  await expect(page.locator('.model-name-text')).toContainText('GLM 5.1');
  await expect(page.getByLabel('Thinking level')).toContainText('Default');
  await expect(page.getByRole('button', { name: 'Full access permissions' })).toBeVisible();

  await mcpButton.click();
  await expect(page.locator('.dropdown-item.selected').filter({ hasText: 'chrome' })).toBeVisible();
  await expect(page.locator('.dropdown-item.selected').filter({ hasText: 'github' })).toBeVisible();
});

test('keeps composer text and attached files after reload', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=blank');

  const composer = page.locator('[role="textbox"][aria-multiline="true"]').first();
  await expect(composer).toBeVisible();
  await composer.fill('Keep this file context');
  await postWebviewMessage(page, {
    type: 'files/dropped',
    payload: [
      {
        path: '/workspace/opencode/src/persisted.ts',
        relativePath: 'src/persisted.ts',
        type: 'file',
      },
    ],
  });
  await expect(
    page.locator('.chat-attachment-chip').filter({ hasText: 'persisted.ts' })
  ).toBeVisible();

  await page.reload();

  await expect(composer).toHaveText('Keep this file context');
  await expect(
    page.locator('.chat-attachment-chip').filter({ hasText: 'persisted.ts' })
  ).toBeVisible();
  await composer.press('Enter');

  await expect
    .poll(
      async () =>
        !!(await getFirstPromptParts(page))?.some(
          (part) => part.type === 'text' && part.text === '[Attached file: src/persisted.ts]'
        )
    )
    .toBe(true);
  await expect(
    page
      .locator('.chat-attachments-container .chat-attachment-chip')
      .filter({ hasText: 'persisted.ts' })
  ).toHaveCount(0);
});
