import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { FilePart, MessageEntry, TextPart } from '../../src/webview/types';
import type { ServerEvent } from '../../src/shared/protocol';
import { waitForAnimationFrames } from './helpers';

const svg = (width: number, height: number) =>
  'data:image/svg+xml,' +
  encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="#d34a1e"/></svg>`
  );

/** Sets the image of one assistant row, after its text and optionally followed by more text. */
async function setImage(page: Page, messageId: string, url: string, trailingText = false) {
  await page.evaluate(
    ({ id, imageUrl, withText }) => {
      // SAFETY: This page is the isolated E2E harness, which installs these fixture methods.
      const harness = (
        window as Window & {
          __openCodeE2E?: {
            getSessionMessages?: (id: string) => MessageEntry[];
            replayServerEvent?: (event: ServerEvent) => void;
          };
        }
      ).__openCodeE2E;
      const message = harness
        ?.getSessionMessages?.('session-large-transcript')
        .find((entry) => entry.info.id === id);
      if (!message || !harness?.replayServerEvent)
        throw new Error('Transcript fixture unavailable');
      const part: FilePart = {
        id: `${message.parts[0]?.id ?? 'part'}-0image`,
        sessionID: message.info.sessionID,
        messageID: message.info.id,
        type: 'file',
        mime: 'image/svg+xml',
        filename: 'icon.svg',
        url: imageUrl,
      };
      harness.replayServerEvent({ type: 'message.part.updated', properties: { part } });
      if (!withText) return;
      const text: TextPart = {
        id: `${part.id}-1text`,
        sessionID: part.sessionID,
        messageID: part.messageID,
        type: 'text',
        text: Array.from({ length: 30 }, (_, index) => `Text below the image, line ${index}.`).join(
          '\n\n'
        ),
      };
      harness.replayServerEvent({ type: 'message.part.updated', properties: { part: text } });
    },
    { id: messageId, imageUrl: url, withText: trailingText }
  );
}

/** Marks the text element under a point of the list, so its movement can be measured later. */
async function markProbe(page: Page, offsetFromTop: number) {
  return page.locator('.interactive-list').evaluate((list, offset) => {
    const bounds = list.getBoundingClientRect();
    const target = document.elementFromPoint(bounds.left + 120, bounds.top + offset);
    const row = target?.closest<HTMLElement>('[data-msg-id]');
    if (!target || !row) throw new Error('No transcript text at the probe point');
    document.querySelector('[data-anchor-probe]')?.removeAttribute('data-anchor-probe');
    target.setAttribute('data-anchor-probe', '');
    return row.dataset.msgId!;
  }, offsetFromTop);
}

const probeTop = (page: Page) =>
  page.locator('[data-anchor-probe]').evaluate((element) => element.getBoundingClientRect().top);

/** The last mounted assistant row that lies wholly above the viewport. */
async function rowAbove(page: Page) {
  return page.locator('.interactive-list').evaluate((list) => {
    const bounds = list.getBoundingClientRect();
    return [...list.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-assistant"]')]
      .filter((row) => row.getBoundingClientRect().bottom <= bounds.top)
      .at(-1)?.dataset.msgId;
  });
}

/** Opens the transcript detached from the bottom: halfway, or a given distance above the end. */
async function openDetached(page: Page, fromBottom?: number) {
  await page.setViewportSize({ width: 800, height: 800 });
  await page.goto('/e2e/harness/index.html?scenario=large-transcript');
  await expect(page.locator('.interactive-list-track')).toHaveClass(/virtualized/);
  const list = page.locator('.interactive-list');
  await list.evaluate((element, distance) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -10000, bubbles: true }));
    element.scrollTop =
      distance === null
        ? element.scrollHeight / 2
        : element.scrollHeight - element.clientHeight - distance;
    element.dispatchEvent(new Event('scroll'));
  }, fromBottom ?? null);
  await waitForAnimationFrames(page, 20);
}

/** Shows a large image first, then swaps it for a small one, so only the shrink is measured. */
async function shrinkImageAndMeasure(page: Page, messageId: string, probeOffset: number) {
  await setImage(page, messageId, svg(1600, 900));
  await expect(
    page.locator(`[data-msg-id="${messageId}"] .chat-image-img:not(.chat-image-img-natural)`)
  ).toBeAttached();
  await waitForAnimationFrames(page, 20);
  await markProbe(page, probeOffset);
  const before = await probeTop(page);
  await setImage(page, messageId, svg(64, 48));
  await expect(page.locator(`[data-msg-id="${messageId}"] .chat-image-img-natural`)).toBeAttached();
  await waitForAnimationFrames(page, 20);
  return { before, after: await probeTop(page) };
}

test('keeps visible text still when a small image above it shrinks its frame', async ({ page }) => {
  await openDetached(page);
  const above = await rowAbove(page);
  if (!above) throw new Error('No mounted row above the viewport');

  const { before, after } = await shrinkImageAndMeasure(page, above, 300);

  expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
});

test('keeps visible text still when the shrinking image is in the same row above it', async ({
  page,
}) => {
  await openDetached(page);
  const list = page.locator('.interactive-list');
  const rowId = await list.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [
      ...element.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-assistant"]'),
    ].find((row) => row.getBoundingClientRect().top > bounds.top)?.dataset.msgId;
  });
  if (!rowId) throw new Error('No visible assistant row');
  await setImage(page, rowId, svg(1600, 900), true);
  const figure = page.locator(`[data-msg-id="${rowId}"] .chat-image-figure`);
  await expect(figure).toBeAttached();
  await waitForAnimationFrames(page, 20);
  // Put the image just above the viewport, with the text of the same row below it in view.
  await list.evaluate((element) => {
    const frame = element.querySelector('.chat-image-figure')!.getBoundingClientRect();
    element.scrollTop += frame.bottom - element.getBoundingClientRect().top + 20;
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrames(page, 20);
  expect(await markProbe(page, 200)).toBe(rowId);
  const before = await probeTop(page);

  await setImage(page, rowId, svg(64, 48), true);
  await expect(page.locator(`[data-msg-id="${rowId}"] .chat-image-img-natural`)).toBeAttached();
  await waitForAnimationFrames(page, 20);

  expect(Math.abs((await probeTop(page)) - before)).toBeLessThanOrEqual(2);
});

test('fits the frame of a small image that loads in view', async ({ page }) => {
  await openDetached(page);
  const rowId = await page.locator('.interactive-list').evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return [
      ...element.querySelectorAll<HTMLElement>('[data-msg-id^="message-large-assistant"]'),
    ].find((row) => row.getBoundingClientRect().top > bounds.top)?.dataset.msgId;
  });
  if (!rowId) throw new Error('No visible assistant row');

  await setImage(page, rowId, svg(64, 48));

  const trigger = page.locator(`[data-msg-id="${rowId}"] .chat-image-preview-trigger`);
  await expect(trigger.locator('.chat-image-img-fits-frame')).toBeAttached();
  const frame = await trigger.boundingBox();
  expect(frame?.height).toBe(48);
  expect(frame?.width).toBeGreaterThan(300);
});

test('keeps visible text still near the end of the transcript', async ({ page }) => {
  await openDetached(page, 60);
  const above = await rowAbove(page);
  if (!above) throw new Error('No mounted row above the viewport');

  const { before, after } = await shrinkImageAndMeasure(page, above, 300);

  expect(Math.abs(after - before)).toBeLessThanOrEqual(2);
});

test('keeps the frame of a visible image when shrinking it would clamp the scroll position', async ({
  page,
}) => {
  await openDetached(page, 60);
  const list = page.locator('.interactive-list');
  const rowId = 'message-large-assistant-239';
  await setImage(page, rowId, svg(1600, 900));
  const figure = page.locator(`[data-msg-id="${rowId}"] .chat-image-figure`);
  await expect(figure).toBeAttached();
  await waitForAnimationFrames(page, 20);
  // Detached 60px above the end, with the image in view below the text being read.
  await list.evaluate((element) => {
    element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    element.scrollTop = element.scrollHeight - element.clientHeight - 60;
    element.dispatchEvent(new Event('scroll'));
  });
  await waitForAnimationFrames(page, 20);
  const frameTop = await figure.evaluate((element) => element.getBoundingClientRect().top);
  const listTop = (await list.boundingBox())!.y;
  expect(frameTop).toBeGreaterThan(listTop + 120);
  await markProbe(page, 100);
  const before = await probeTop(page);

  await setImage(page, rowId, svg(64, 48));
  await setImage(page, rowId, svg(64, 48));
  await expect(page.locator(`[data-msg-id="${rowId}"] .chat-image-img-natural`)).toBeAttached();
  await waitForAnimationFrames(page, 20);

  await expect(page.locator(`[data-msg-id="${rowId}"] .chat-image-img-fits-frame`)).toHaveCount(0);
  expect(Math.abs((await probeTop(page)) - before)).toBeLessThanOrEqual(2);
});
