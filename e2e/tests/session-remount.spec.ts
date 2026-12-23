import { expect, test } from '@playwright/test';

type RemountWork = {
  peakRows: number;
  rowReads: number;
  mountedIds: string[];
  firstBatchRows: number | null;
  firstOffCore: number | null;
  firstFrameOffCore: number | null;
};
declare global {
  interface Window {
    finishRemountWork?: () => RemountWork;
  }
}

function observeMountWork() {
  const mounted = new Set<Element>();
  const mountedIds = new Set<string>();
  let peakRows = 0;
  let firstBatchRows: number | null = null;
  let firstOffCore: number | null = null;
  let firstFrameOffCore: number | null = null;
  const offCoreCount = () =>
    [...mounted].filter((row) => row.classList.contains('interactive-item-off-core')).length;
  let rowReads = 0;
  const rect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.hasAttribute('data-msg-id')) rowReads += 1;
    return rect.call(this);
  };
  const rows = (node: Node) =>
    node instanceof Element
      ? [
          ...(node.matches('[data-msg-id]') ? [node] : []),
          ...node.querySelectorAll('[data-msg-id]'),
        ]
      : [];
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.removedNodes) for (const row of rows(node)) mounted.delete(row);
      for (const node of record.addedNodes) {
        for (const row of rows(node)) {
          mounted.add(row);
          mountedIds.add(row.getAttribute('data-msg-id')!);
        }
      }
      peakRows = Math.max(peakRows, mounted.size);
    }
    if (firstOffCore === null && mounted.size) {
      firstBatchRows = mounted.size;
      firstOffCore = offCoreCount();
      requestAnimationFrame(() => {
        firstFrameOffCore = offCoreCount();
      });
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  window.finishRemountWork = () => {
    observer.disconnect();
    HTMLElement.prototype.getBoundingClientRect = rect;
    delete window.finishRemountWork;
    return {
      peakRows,
      rowReads,
      mountedIds: [...mountedIds],
      firstBatchRows,
      firstOffCore,
      firstFrameOffCore,
    };
  };
}

for (const width of [486, 360]) {
  test(`cold transcript at ${width}px measures a bounded tail and reconciles unseen rows`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(observeMountWork);
    await page.goto('/e2e/harness/index.html?scenario=large-transcript');
    const list = page.locator('.interactive-list');
    const latest = page.locator('[data-msg-id="message-large-assistant-239"]');
    await expect(latest).toBeInViewport();
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    const work = await page.evaluate(() => window.finishRemountWork!());
    await test.info().attach('cold-mount-work', {
      body: JSON.stringify(work),
      contentType: 'application/json',
    });
    expect(work.peakRows, JSON.stringify(work)).toBeLessThan(90);
    expect(work.rowReads, JSON.stringify(work)).toBeLessThan(500);
    expect(work.mountedIds).not.toContain('message-large-user-0');
    expect(work.firstBatchRows, JSON.stringify(work)).toBe(1);
    expect(work.firstOffCore, JSON.stringify(work)).toBeLessThanOrEqual(2);
    expect(work.firstFrameOffCore, JSON.stringify(work)).toBe(0);
    const measuredTailHeight = await latest.evaluate(
      (element) => element.getBoundingClientRect().height
    );
    expect(measuredTailHeight).toBeGreaterThan(0);
    expect(measuredTailHeight).toBe(Math.round(measuredTailHeight));

    // Home enters rows that have never mounted. Their estimates must be replaced by exact
    // measurements without losing the native destination; returning retains the measured tail.
    await list.click({ position: { x: 2, y: 20 } });
    await list.press('Home');
    await expect.poll(() => list.evaluate((element) => element.scrollTop)).toBeLessThanOrEqual(1);
    await expect(page.locator('[data-msg-id="message-large-user-0"]')).toBeInViewport();
    await expect(latest).toHaveCount(0);
    await list.press('End');
    await expect(latest).toBeInViewport();
    await expect
      .poll(() =>
        list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop)
      )
      .toBeLessThanOrEqual(1);
    expect(await latest.evaluate((element) => element.getBoundingClientRect().height)).toBe(
      measuredTailHeight
    );
  });
}
