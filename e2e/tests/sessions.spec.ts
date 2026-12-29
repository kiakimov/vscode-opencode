import { expect, test } from '@playwright/test';
import type { ServerEvent } from '../../src/shared/protocol';
import type { MessageEntry } from '../../src/webview/types';
import type { Page } from '@playwright/test';
import {
  getE2EState,
  openSessionFromList,
  postWebviewMessage,
  showSessionList,
  waitForAnimationFrames,
  waitForHarnessStartup,
} from './helpers';

/** Reads the session that the editor chat shows. */
function activeSessionId(page: Page) {
  return getE2EState(
    page,
    () =>
      // SAFETY: The isolated harness exposes its read-only composer state on the page window.
      (
        window as Window & {
          __openCodeE2E?: { getComposerState?: () => { activeSessionId: string | null } };
        }
      ).__openCodeE2E?.getComposerState?.().activeSessionId ?? null
  );
}

for (const source of ['metadata', 'events'] as const) {
  test(`shows idle session compaction as running with a static compress icon via ${source}`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 650, height: 900 });
    await page.goto('/e2e/harness/index.html?scenario=status-filters');
    const row = page
      .locator('.session-item:visible')
      .filter({ hasText: 'Plan awaiting implementation' });
    await expect(row.locator('.is-completed')).toBeVisible();

    const replayCompaction = async (compacting: boolean) => {
      const event: ServerEvent =
        source === 'metadata'
          ? {
              type: 'session.updated',
              properties: {
                info: {
                  id: 'session-plan-filter',
                  projectID: 'project-opencode',
                  directory: '/workspace/opencode',
                  title: 'Plan awaiting implementation',
                  version: '1',
                  time: {
                    created: Date.now() - 30_000,
                    updated: Date.now(),
                    compacting: compacting ? Date.now() : undefined,
                  },
                },
              },
            }
          : {
              type: compacting
                ? 'session.next.compaction.started'
                : 'session.next.compaction.ended',
              properties: { sessionID: 'session-plan-filter', reason: 'manual' },
            };
      await page.evaluate((nextEvent) => {
        // SAFETY: The isolated session-list fixture installs this event transport.
        const harness = (
          window as typeof window & {
            __openCodeE2E: { replayServerEvent: (event: ServerEvent) => void };
          }
        ).__openCodeE2E;
        harness.replayServerEvent(nextEvent);
      }, event);
    };

    await replayCompaction(true);
    const indicator = row.locator('.session-status-indicator.is-compacting');
    await expect(indicator).toBeVisible();
    await expect(indicator).toHaveAttribute('aria-label', 'Compacting');
    await expect(indicator).toHaveCSS('animation-name', 'none');
    await expect(indicator).toHaveCSS('width', '12px');
    await expect(indicator.locator('.ui-icon')).not.toHaveCSS('mask-image', 'none');
    const centerOffset = await indicator.evaluate((element) => {
      const indicatorBox = element.getBoundingClientRect();
      const iconBox = element.querySelector('.ui-icon')!.getBoundingClientRect();
      return Math.abs(
        iconBox.top + iconBox.height / 2 - (indicatorBox.top + indicatorBox.height / 2)
      );
    });
    expect(centerOffset).toBeLessThan(0.5);
    await expect(row.locator('.is-completed')).toHaveCount(0);
    await page.getByRole('button', { name: '2 running sessions' }).click();
    await expect(row).toBeVisible();

    await replayCompaction(false);
    await expect(indicator).toHaveCount(0);
    await expect(row).toHaveCount(0);
    await page.getByRole('button', { name: 'Clear Running filter' }).click();
    await expect(row.locator('.is-completed')).toBeVisible();
  });
}

test('clears manual compaction activity when the completed action arrives without an idle event', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=status-filters');
  const history: MessageEntry[] = [
    {
      info: {
        id: 'prompt-before-compaction',
        sessionID: 'session-plan-filter',
        role: 'user',
        time: { created: Date.now() - 5_000 },
        agent: 'plan',
        model: { providerID: 'openai', modelID: 'gpt-4o' },
      },
      parts: [
        {
          id: 'prompt-text',
          messageID: 'prompt-before-compaction',
          sessionID: 'session-plan-filter',
          type: 'text',
          text: 'Fix the layout.',
        },
      ],
    },
    {
      info: {
        id: 'response-before-compaction',
        sessionID: 'session-plan-filter',
        role: 'assistant',
        parentID: 'prompt-before-compaction',
        time: { created: Date.now() - 4_000, completed: Date.now() - 1_000 },
        providerID: 'openai',
        modelID: 'gpt-4o',
        mode: 'plan',
        agent: 'plan',
        path: { cwd: '/workspace/opencode', root: '/workspace/opencode' },
        cost: 0,
        tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
        finish: 'stop',
      },
      parts: [
        {
          id: 'response-text',
          messageID: 'response-before-compaction',
          sessionID: 'session-plan-filter',
          type: 'text',
          text: 'Layout fixed.',
        },
      ],
    },
  ];
  await page.evaluate((messages) => {
    // SAFETY: The isolated fixture exposes its backend transcript for setup.
    const harness = (
      window as typeof window & {
        __openCodeE2E: {
          updateMessageInfo(info: MessageEntry['info']): void;
          updateMessagePart(part: MessageEntry['parts'][number]): void;
        };
      }
    ).__openCodeE2E;
    for (const message of messages) {
      harness.updateMessageInfo(message.info);
      for (const part of message.parts) harness.updateMessagePart(part);
    }
  }, history);
  const row = page
    .locator('.session-item:visible')
    .filter({ hasText: 'Plan awaiting implementation' });
  await openSessionFromList(page, row);
  await expect(page.getByText('Layout fixed.', { exact: true })).toBeVisible();
  const compaction: MessageEntry = {
    info: {
      id: 'manual-compaction-message',
      sessionID: 'session-plan-filter',
      role: 'user',
      time: { created: Date.now() },
      agent: 'plan',
      model: { providerID: 'openai', modelID: 'gpt-4o' },
    },
    parts: [
      {
        id: 'manual-compaction-part',
        sessionID: 'session-plan-filter',
        messageID: 'manual-compaction-message',
        type: 'compaction',
        auto: false,
        status: 'running',
      },
    ],
  };
  const replayCompaction = async (completed: boolean) => {
    await page.evaluate(
      ({ message, completed: isComplete }) => {
        // SAFETY: The isolated fixture installs this event and transcript transport.
        const harness = (
          window as typeof window & {
            __openCodeE2E: {
              replayServerEvent(event: ServerEvent, message: MessageEntry): void;
            };
          }
        ).__openCodeE2E;
        harness.replayServerEvent(
          {
            type: isComplete ? 'session.next.compaction.ended' : 'session.next.compaction.started',
            properties: { sessionID: message.info.sessionID, reason: 'manual' },
          },
          message
        );
      },
      { message: compaction, completed }
    );
  };
  const part = compaction.parts[0];
  if (part?.type !== 'compaction') throw new Error('Missing compaction fixture part');
  await replayCompaction(false);
  await expect(page.locator('.manual-compaction-action')).toContainText('Compacting context');

  part.status = 'completed';
  await replayCompaction(true);
  await expect(page.locator('.manual-compaction-action')).toContainText(
    'Context compacted manually'
  );
  await expect(page.locator('.interactive-session .loading-indicator')).toHaveCount(0);
  await expect(page.locator('.message-compaction-divider')).toHaveCount(0);
  const summary = page.locator(
    '[data-msg-id="response-before-compaction"] > .assistant-dialog-summary'
  );
  const action = page.locator('.manual-compaction-action');
  await expect(summary).toBeVisible();
  const summaryBox = await summary.boundingBox();
  const actionBox = await action.boundingBox();
  expect(actionBox!.y).toBeGreaterThanOrEqual(summaryBox!.y + summaryBox!.height);
  await expect(action.locator('.ui-icon')).not.toHaveCSS('mask-image', 'none');
  await page.screenshot({ path: testInfo.outputPath('manual-compaction-completed.png') });

  // The sidebar session list clears the row activity from the same completed action.
  await showSessionList(page);
  part.status = 'running';
  await replayCompaction(false);
  await expect(row.locator('.is-compacting')).toBeVisible();
  part.status = 'completed';
  await replayCompaction(true);
  await expect(row.locator('.is-compacting, .is-running')).toHaveCount(0);
});

test('keeps large-list search, status filtering, and session switching working', async ({
  page,
}) => {
  await page.setViewportSize({ width: 650, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  const search = page.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeVisible();
  await expect.poll(() => page.locator('.session-item').count()).toBeLessThan(50);
  await search.fill('Load session 001');
  await expect(page.locator('.session-item')).toHaveCount(10);
  await search.fill('');
  await page.evaluate(() => {
    // SAFETY: The isolated session-list fixture installs this event transport.
    const harness = (
      window as typeof window & {
        __openCodeE2E: { replayServerEvent: (event: ServerEvent) => void };
      }
    ).__openCodeE2E;
    for (let index = 0; index < 100; index += 1) {
      harness.replayServerEvent({
        type: 'session.status',
        properties: {
          sessionID: `load-${250 + index}`,
          status: { type: index % 2 ? 'idle' : 'busy' },
        },
      });
    }
    harness.replayServerEvent({
      type: 'session.status',
      properties: { sessionID: 'load-0', status: { type: 'busy' } },
    });
  });
  await page.getByRole('button', { name: /\d+ running sessions?/ }).click();
  await expect(page.locator('.session-item')).toHaveCount(50);
  await page.getByRole('button', { name: 'Clear Running filter' }).click();
  await search.fill('Load session 0019');
  await expect(page.locator('.session-item')).toHaveCount(1);
  await openSessionFromList(page, page.locator('.session-item'));
  await expect.poll(() => activeSessionId(page)).toBe('load-19');
  await expect(page.getByText('Response 19', { exact: true })).toBeVisible();
  await showSessionList(page);
  await search.fill('Load session 0018');
  await expect(page.locator('.session-item')).toHaveCount(1);
  await search.press('ArrowDown');
  await Promise.all([page.waitForEvent('load'), search.press('Enter')]);
  await waitForHarnessStartup(page);
  await expect.poll(() => activeSessionId(page)).toBe('load-18');
  await expect(page.getByText('Response 18', { exact: true })).toBeVisible();
});

test('windows a large session list while preserving keyboard wrap and visible coverage', async ({
  page,
}) => {
  await page.setViewportSize({ width: 650, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=session-list-load');
  const search = page.getByRole('textbox', { name: 'Search sessions' });
  await expect(search).toBeVisible();
  const scroll = page.locator('.session-list-scroll:visible').first();
  const focused = page.locator('.session-item.keyboard-focus');
  // Row measurement replaces height estimates over several frames after a wrap. Check the
  // settled position: a sliver at the scrollport edge is not a visible keyboard focus.
  const expectFocusedRowFullyVisible = async (sessionId: string) => {
    await expect(focused).toHaveAttribute('data-session-id', sessionId);
    await waitForAnimationFrames(page, 30);
    const bounds = await focused.evaluate((row) => {
      const container = row.closest<HTMLElement>('.session-list-scroll')!;
      const viewport = container.getBoundingClientRect();
      const rect = row.getBoundingClientRect();
      return {
        top: rect.top - viewport.top,
        bottom: rect.bottom - viewport.top,
        height: container.clientHeight,
      };
    });
    expect(bounds.top, JSON.stringify(bounds)).toBeGreaterThanOrEqual(-1);
    expect(bounds.bottom, JSON.stringify(bounds)).toBeLessThanOrEqual(bounds.height + 1);
  };
  await search.press('ArrowUp');
  await expectFocusedRowFullyVisible('load-249');
  await expect.poll(() => page.locator('.session-item').count()).toBeLessThan(50);
  await scroll.evaluate((element) => {
    element.scrollTop = element.scrollHeight / 2;
  });
  await expect
    .poll(() =>
      scroll.evaluate((element) => {
        const bounds = element.getBoundingClientRect();
        const center = (bounds.top + bounds.bottom) / 2;
        return [...element.querySelectorAll('.session-item')].some((row) => {
          const rect = row.getBoundingClientRect();
          return rect.top <= center && rect.bottom >= center;
        });
      })
    )
    .toBe(true);
  await expect.poll(() => page.locator('.session-item').count()).toBeLessThan(50);
  await search.press('ArrowDown');
  await expectFocusedRowFullyVisible('load-0');
});

test('keeps session row geometry unchanged with empty and hover-only metadata', async ({
  page,
}) => {
  await page.goto('/e2e/harness/index.html?scenario=status-filters');
  const rows = page.locator('.session-item:visible');
  await expect(rows).toHaveCount(5);
  const row = rows.first();
  const meta = row.locator('.session-item-stats-meta');
  await row.evaluate((element) => {
    const sessionId = element.getAttribute('data-session-id');
    if (!sessionId) throw new Error('Session row has no ID');
    window.postMessage(
      {
        type: 'session-models/sync',
        payload: {
          models: { [sessionId]: { providerID: 'openai', modelID: 'gpt-6-astra' } },
        },
      },
      '*'
    );
  });
  await expect(row).toHaveClass(/has-model-details/);
  const geometry = () =>
    rows.evaluateAll((elements) =>
      elements.map((element) => {
        const box = element.getBoundingClientRect();
        return { top: box.top, height: box.height };
      })
    );

  await meta.evaluate((element) => {
    element.textContent = '4 files · +35 -13 · 80k tokens · 5m 32s';
  });
  const populated = await geometry();
  await meta.evaluate((element) => element.replaceChildren());
  expect(await geometry()).toEqual(populated);

  await meta.evaluate((element) => {
    const details = document.createElement('span');
    details.className = 'session-item-model-meta';
    details.textContent = 'GPT-6 Astra · High';
    element.append(details);
  });
  await page.mouse.move(0, 0);
  expect(await geometry()).toEqual(populated);
  await row.hover();
  await expect(meta.locator('.session-item-model-meta')).toBeVisible();
  expect(await geometry()).toEqual(populated);
  await page.mouse.move(0, 0);
  await page.keyboard.down('Alt');
  await expect(meta.locator('.session-item-model-meta')).toBeVisible();
  expect(await geometry()).toEqual(populated);
  await page.keyboard.up('Alt');
  expect(await geometry()).toEqual(populated);
});

for (const theme of ['dark', 'light'] as const) {
  test(`replaces the age with context usage for active and running sessions in ${theme}`, async ({
    page,
  }, testInfo) => {
    const open = async (width: number, params: string) => {
      await page.setViewportSize({ width, height: 600 });
      await page.goto(
        `/e2e/harness/index.html?scenario=status-filters&working&theme=${theme}${params}`
      );
      await expect(page.locator('.session-item:visible')).toHaveCount(5);
      // Wait for the summaries that carry the context usage.
      await expect(page.locator('.session-item-meta').first()).toContainText('2 files');
    };
    const ages = () =>
      page.locator('.session-item:visible .session-item-age').evaluateAll((elements) =>
        elements.map((element) => {
          const style = getComputedStyle(element);
          return {
            text: element.textContent,
            tone: ['warning', 'error'].find((tone) => element.classList.contains(tone)) ?? '',
            font: `${style.fontSize} ${style.fontFamily}`,
            color: style.color,
          };
        })
      );

    for (const width of [260, 450]) {
      await open(width, '&contextUsage');
      await page.mouse.move(0, 0);
      const usage = await ages();
      // Rows sort by name. Active rows show 35%, 75%, and 95%; the idle inactive row keeps its
      // age; the running row shows its usage although it is not active.
      expect(usage.map(({ text }) => text)).toEqual(['35%', 'now', '75%', '35%', '95%']);
      expect(usage.map(({ tone }) => tone)).toEqual(['', '', 'warning', '', 'error']);
      // The percent uses the age's font and the composer ring's colors.
      expect(new Set(usage.map(({ font }) => font)).size).toBe(1);
      const ringColors = await page.evaluate(() =>
        ['--color-vscode-icon-fg', '--color-vscode-warning', '--color-vscode-error'].map(
          (variable) => {
            const probe = document.createElement('span');
            probe.style.color = `var(${variable})`;
            document.body.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          }
        )
      );
      expect([usage[0]!.color, usage[2]!.color, usage[4]!.color]).toEqual(ringColors);
      // The row button describes what the bare percent means.
      const description = await page
        .locator('.session-item:visible')
        .first()
        .locator('[aria-describedby]')
        .first()
        .evaluate((button) =>
          (button.getAttribute('aria-describedby') ?? '')
            .split(' ')
            .map((id) => document.getElementById(id)?.textContent ?? '')
            .join(' ')
        );
      expect(description).toContain('Context usage (35%)');
      await page
        .locator('.session-list-view')
        .screenshot({ path: testInfo.outputPath(`context-usage-${theme}-${width}.png`) });
    }

    // Hover swaps the percent for the row action, as it does the age.
    const first = page.locator('.session-item:visible').first();
    await first.hover();
    await expect(first.locator('.session-item-working-action')).toBeVisible();
    await expect(first.locator('.session-item-age')).toBeHidden();

    // The setting turns the percent off everywhere.
    await open(450, '&contextUsage&hideContextUsage');
    await expect(page.locator('.session-item-age.has-context-usage')).toHaveCount(0);
  });
}

test('uses duty-cycled animations only for persistent session statuses', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=status-filters');

  const statusIndicator = (title: string) =>
    page.locator('.session-item').filter({ hasText: title }).locator('.session-item-indicator');

  for (const title of ['Waiting on permission', 'Failing provider sync']) {
    await expect(statusIndicator(title)).toHaveCSS('animation-name', 'status-pulse');
    await expect(statusIndicator(title)).toHaveCSS('animation-duration', '2s');
  }
  // Plan replies are ordinary completions: green and static.
  await expect(statusIndicator('Plan awaiting implementation')).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.chat-header-completed-dot')).toHaveCSS('animation-name', 'none');
  await expect(page.locator('.session-item-plan-tag')).toHaveCount(0);
  for (const [title, kind, color] of [
    ['Plan awaiting implementation', 'completed', 'success'],
    ['Waiting on permission', 'attention', 'orange'],
    ['Failing provider sync', 'failed', 'error'],
  ] as const) {
    const expected = await page.evaluate((token) => {
      const probe = document.createElement('span');
      probe.style.color = `var(--color-vscode-${token})`;
      document.body.append(probe);
      const result = getComputedStyle(probe).color;
      probe.remove();
      return result;
    }, color);
    await expect(statusIndicator(title)).toHaveCSS('background-color', expected);
    await expect(page.locator(`.chat-header-${kind}-dot`)).toHaveCSS('background-color', expected);
  }

  await expect(statusIndicator('Running lint repair')).toHaveCSS('animation-name', 'spin');
  await page.locator('body').evaluate((body) => {
    const indicator = document.createElement('span');
    indicator.className = 'session-item-indicator session-status-indicator is-completed';
    indicator.dataset.testCompletedIndicator = 'true';
    body.append(indicator);
  });
  await expect(page.locator('[data-test-completed-indicator]')).toHaveCSS('animation-name', 'none');

  for (const selector of ['.chat-header-attention-dot', '.chat-header-failed-dot']) {
    await expect(page.locator(selector)).toHaveCSS('animation-name', 'status-pulse');
  }
  await expect(page.locator('.chat-header-running-spinner')).toHaveCSS('animation-name', 'spin');
});

test('centers the running-session counter across font metrics', async ({ page }) => {
  await page.setViewportSize({ width: 490, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=status-filters');
  const counter = page.locator('.chat-header-running-count');
  await expect(counter).toBeVisible();
  await expect(counter).toHaveCSS('text-box-trim', 'trim-both');
  await expect(counter).toHaveCSS('text-box-edge', 'cap alphabetic');
  await expect(counter).toHaveCSS('transform', 'none');

  for (const fontFamily of ['var(--font-mono)', 'Arial, sans-serif', 'serif', 'monospace']) {
    for (const count of ['1', '12', '99']) {
      const geometry = await counter.evaluate(
        (element, options) => {
          element.style.fontFamily = options.fontFamily;
          element.textContent = options.count;
          const badge = element.closest('.chat-header-running-badge');
          if (!badge) throw new Error('Expected the running-session badge');
          const badgeBox = badge.getBoundingClientRect();
          const textBox = element.getBoundingClientRect();
          return {
            badgeWidth: badgeBox.width,
            badgeHeight: badgeBox.height,
            verticalOffset: textBox.top + textBox.height / 2 - (badgeBox.top + badgeBox.height / 2),
            horizontalOffset:
              textBox.left + textBox.width / 2 - (badgeBox.left + badgeBox.width / 2),
            textHeight: textBox.height,
            lineHeight: Number.parseFloat(getComputedStyle(element).lineHeight),
          };
        },
        { fontFamily, count }
      );
      const context = `${fontFamily}, count ${count}`;
      expect(geometry.badgeWidth, context).toBe(20);
      expect(geometry.badgeHeight, context).toBe(20);
      expect(Math.abs(geometry.verticalOffset), context).toBeLessThan(0.1);
      expect(Math.abs(geometry.horizontalOffset), context).toBeLessThan(0.1);
      expect(geometry.textHeight, context).toBeLessThan(geometry.lineHeight);
    }
  }
});

test('keeps running-session spinners rotating with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto('/e2e/harness/index.html?scenario=status-filters');

  const rowSpinner = page
    .locator('.session-item')
    .filter({ hasText: 'Running lint repair' })
    .locator('.session-item-indicator');
  const headerSpinner = page.locator('.chat-header-running-spinner');
  const count = page.locator('.chat-header-running-count');
  for (const spinner of [rowSpinner, headerSpinner]) {
    await expect(spinner).toBeVisible();
    await expect(spinner).toHaveCSS('animation-name', 'spin');
    await expect(spinner).toHaveCSS('animation-iteration-count', 'infinite');
  }

  for (const reducedMotion of ['reduce', 'no-preference'] as const) {
    await page.emulateMedia({ reducedMotion });
    for (const [spinner, durationMs] of [
      [rowSpinner, 850],
      [headerSpinner, 900],
    ] as const) {
      await expect(spinner).toHaveCSS('animation-name', 'spin');
      await expect(spinner).toHaveCSS('animation-duration', `${durationMs / 1000}s`);
      await expect(spinner).toHaveCSS('animation-iteration-count', 'infinite');
      await expect(spinner).toHaveCSS('animation-timing-function', 'linear');
      expect(await spinner.evaluate((element) => element.getAnimations()[0]!.playState)).toBe(
        'running'
      );
      for (const [progress, transform] of [
        [0, 'matrix(1, 0, 0, 1, 0, 0)'],
        [0.25, 'matrix(0, 1, -1, 0, 0, 0)'],
        [0.5, 'matrix(-1, 0, 0, -1, 0, 0)'],
        [1, 'matrix(1, 0, 0, 1, 0, 0)'],
      ] as const) {
        await spinner.evaluate((element, currentTime) => {
          const animation = element.getAnimations()[0]!;
          animation.pause();
          animation.currentTime = currentTime;
        }, progress * durationMs);
        await expect(spinner).toHaveCSS('transform', transform);
        await expect(spinner).toHaveCSS('opacity', '1');
        await expect(count).toHaveCSS('opacity', '1');
        await expect(count).toHaveCSS('transform', 'none');
      }
      await spinner.evaluate((element) => element.getAnimations()[0]!.play());
    }
  }
});

test('keeps persistent statuses static and visible with reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/e2e/harness/index.html?scenario=status-filters');

  const indicator = page
    .locator('.session-item')
    .filter({ hasText: 'Waiting on permission' })
    .locator('.session-item-indicator');

  await expect(indicator).toBeVisible();
  await expect(indicator).toHaveAttribute('aria-label', 'Permission request pending');
  await expect(indicator).toHaveCSS('animation-iteration-count', '1');
  await expect(indicator).toHaveCSS('opacity', '1');

  for (const selector of [
    '.session-item-indicator.is-attention',
    '.session-item-indicator.is-failed',
    '.chat-header-attention-dot',
    '.chat-header-failed-dot',
  ]) {
    await expect(page.locator(selector)).toHaveCSS('animation-iteration-count', '1');
    await expect(page.locator(selector)).toHaveCSS('opacity', '1');
  }
});

test('restores a persisted active session', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=restored-session');

  await expect.poll(() => activeSessionId(page)).toBe('session-restored');
  await expect(page.getByText('Review the refactor status', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Refactor status looks good. The latest cleanup is ready for review.', {
      exact: true,
    })
  ).toBeVisible();
});

test('shows the queued message count of a session in the session list', async ({ page }) => {
  // The sidebar holds the queue of a session that no editor tab shows; a paused item stays queued.
  await page.addInitScript(() => {
    Reflect.set(window, 'openCodeInitialStateOverrides', {
      queuedMessages: [
        {
          id: 'queued-1',
          sessionId: 'session-todo-queue',
          text: 'Queue this follow-up',
          paused: true,
          droppedFiles: [],
          clipboardImages: [],
          terminalSelection: null,
        },
      ],
    });
  });
  await page.goto('/e2e/harness/index.html?scenario=todo-queue&surface=sidebar');
  await waitForHarnessStartup(page);

  const sessionRow = page.locator('.session-item').filter({ hasText: 'Queued follow-up coverage' });
  await expect(sessionRow.getByLabel('1 queued message')).toBeVisible();

  await postWebviewMessage(page, { type: 'queued-messages/sync', payload: { messages: [] } });
  await expect(sessionRow.locator('.session-item-queued-counter')).toHaveCount(0);
});

test('centers the session history scope in the session list search field', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/e2e/harness/index.html?scenario=todo-queue&surface=sidebar');

  const search = page.getByLabel('Search sessions');
  const scope = page.getByLabel('Session history: Folder');
  await expect(scope).toBeVisible();

  const centers = await Promise.all([
    search.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.top + box.height / 2;
    }),
    scope.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return box.top + box.height / 2;
    }),
  ]);
  expect(Math.abs(centers[0] - centers[1])).toBeLessThanOrEqual(1);
});

test('filters sessions by running, failed, attention, and completed status', async ({ page }) => {
  await page.goto('/e2e/harness/index.html?scenario=status-filters');

  await openSessionFromList(
    page,
    page.locator('.session-item').filter({ hasText: 'Completed sticky cleanup' })
  );
  await expect.poll(() => activeSessionId(page)).toBe('session-completed');
  await showSessionList(page);
  await expect(page.getByText('Sessions', { exact: false })).toBeVisible();

  const visibleSessionTitles = page.locator('.session-item:visible .session-item-title-text');
  // Status never moves a row: the list sorts by name.
  await expect(visibleSessionTitles).toHaveText([
    'Completed sticky cleanup',
    'Failing provider sync',
    'Plan awaiting implementation',
    'Running lint repair',
    'Waiting on permission',
  ]);

  await page.getByRole('button', { name: '1 running session' }).click();
  await expect(page.getByText('Filtered:')).toBeVisible();
  await expect(page.getByText('Running', { exact: true })).toBeVisible();
  await expect(page.locator('.session-item:visible .session-item-title-text')).toHaveText([
    'Running lint repair',
    'Waiting on permission',
  ]);
  await expect(page.locator('.session-item')).toHaveCount(2);
  await page.getByRole('button', { name: 'Clear Running filter' }).click();
  await expect(page.getByRole('button', { name: 'Failed sessions' })).toBeVisible();

  await page.getByRole('button', { name: 'Failed sessions' }).click();
  await expect(page.getByText('Failed', { exact: true })).toBeVisible();
  await expect(page.locator('.session-item:visible .session-item-title-text')).toHaveText([
    'Failing provider sync',
  ]);
  await expect(page.locator('.session-item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear Failed filter' }).click();
  await expect(
    page.getByRole('button', { name: 'Sessions waiting for input or permission' })
  ).toBeVisible();

  await page.getByRole('button', { name: 'Sessions waiting for input or permission' }).click();
  await expect(page.getByText('Needs attention', { exact: true })).toBeVisible();
  await expect(page.locator('.session-item:visible .session-item-title-text')).toHaveText([
    'Waiting on permission',
  ]);
  await expect(page.locator('.session-item')).toHaveCount(1);
  await page.getByRole('button', { name: 'Clear Needs attention filter' }).click();
  await expect(
    page.getByRole('button', { name: 'Completed plans ready in another chat' })
  ).toHaveCount(0);

  // A finished plan is an ordinary unread completion.
  await page.getByRole('button', { name: 'Completed sessions' }).click();
  await expect(page.getByText('Completed', { exact: true })).toBeVisible();
  await expect(page.locator('.session-item:visible .session-item-title-text')).toHaveText([
    'Plan awaiting implementation',
  ]);
});
