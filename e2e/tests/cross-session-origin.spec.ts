import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { UserMessage } from '../../src/shared/opencode-types';
import { waitForHarnessStartup } from './helpers';

// The prompt behind the composer's Implement the plan action, rendered as a compact action.
const PLAN_PROMPT =
  'Implement the plan from your last response in the current workspace. Make the code changes instead of revising the plan.';

/** Adds prompts that agents in other conversations sent with OpenCode's cross-session tools. */
async function mountCrossSessionPrompts(page: Page) {
  await page.goto('/e2e/harness/index.html?scenario=todo-queue');
  await waitForHarnessStartup(page);
  await page.evaluate((planPrompt) => {
    // SAFETY: Synthetic events affect only the isolated E2E harness.
    const harness = (
      window as Window & { __openCodeE2E?: { replayServerEvent(event: ServerEvent): void } }
    ).__openCodeE2E;
    if (!harness) throw new Error('Missing E2E harness');
    const created = Date.now();
    harness.replayServerEvent({
      type: 'session.updated',
      properties: {
        info: {
          id: 'ses_sender',
          projectID: 'project-opencode',
          directory: '/workspace/opencode',
          title: 'Release checklist for the December build with a long descriptive title',
          version: '1',
          time: { created, updated: created },
        },
      },
    });
    const prompts = [
      ['ses_sender', 'Check whether the build passes and report back.'],
      ['ses_gone', 'Check whether the build passes and report back.'],
      ['ses_sender', planPrompt],
    ] as const;
    for (const [index, [origin, text]] of prompts.entries()) {
      const info: UserMessage = {
        id: `cross-session-${index}`,
        sessionID: 'session-todo-queue',
        role: 'user',
        agent: 'build',
        model: { providerID: 'openai', modelID: 'test-model' },
        originSessionID: origin,
        time: { created: created + index },
      };
      harness.replayServerEvent({ type: 'message.updated', properties: { info } });
      harness.replayServerEvent({
        type: 'message.part.updated',
        properties: {
          part: {
            id: `cross-session-${index}-text`,
            sessionID: info.sessionID,
            messageID: info.id,
            type: 'text',
            text,
          },
        },
      });
    }
  }, PLAN_PROMPT);
}

for (const width of [360, 1042]) {
  test(`labels prompts from other conversations at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 800 });
    await mountCrossSessionPrompts(page);

    const known = page.locator('[data-msg-id="cross-session-0"] .user-message-origin');
    await expect(known).toContainText('From conversation:');
    const link = known.locator('a.session-reference-link');
    await expect(link).toContainText('Release checklist');
    const missing = page.locator('[data-msg-id="cross-session-1"] .user-message-origin');
    await expect(missing.locator('.user-message-origin-id')).toHaveText('ses_gone');

    // The label stays on one line inside the bubble, and a long title is truncated.
    const card = page.locator('[data-msg-id="cross-session-0"] .user-message-card');
    const [cardBox, labelBox] = await Promise.all([card.boundingBox(), known.boundingBox()]);
    expect(labelBox!.x).toBeGreaterThanOrEqual(cardBox!.x);
    expect(labelBox!.x + labelBox!.width).toBeLessThanOrEqual(cardBox!.x + cardBox!.width + 0.5);
    expect(labelBox!.height).toBeLessThanOrEqual(22);
    await card.screenshot({ path: testInfo.outputPath(`cross-session-origin-${width}.png`) });

    // A compact action from another conversation still names its sender.
    const action = page.locator('[data-msg-id="cross-session-2"] .user-message-card');
    await expect(action.locator('.user-message-origin')).toContainText('Release checklist');
    await expect(action.locator('.plan-implementation-action-label')).toHaveText(
      'Implement the plan'
    );
    await action.screenshot({ path: testInfo.outputPath(`cross-session-action-${width}.png`) });
  });
}
