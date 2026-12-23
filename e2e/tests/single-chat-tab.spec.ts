import { expect, test } from '@playwright/test';
import { containerHtml } from '../../src/extension/single-chat-html';

test('hidden chat keeps its dialog and receives only its own background response', async ({
  page,
}) => {
  const nonce = 'abc123';
  await page.addInitScript(() => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({ postMessage: () => {}, setState: () => {} }),
    });
  });
  await page.route('**/fake.html?id=host', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<body></body>' })
  );
  await page.route('**/index.html?id=host&scenario=restored-session', (route) =>
    route.fulfill({
      contentType: 'text/html',
      body: containerHtml("'self'", nonce),
    })
  );
  await page.goto('/index.html?id=host&scenario=restored-session');
  const send = (type: string, id: string, value = '') =>
    page.evaluate((data) => window.postMessage(data, window.origin), { type, id, value, nonce });
  const html = `<body><input><output></output><script nonce="${nonce}">
    window.frameElement.openCodeApi.initialize();
    window.onmessage = e => document.querySelector('output').textContent = e.data;
    </script></body>`;
  await send('render', 'a', html);
  await send('show', 'a');
  await expect(page.locator('iframe').first()).toHaveAttribute(
    'src',
    new URL('/fake.html?id=host', page.url()).href
  );
  const a = page.locator('iframe').first().contentFrame();
  await a.locator('input').fill('pending follow-up');
  await send('render', 'b', html);
  await send('show', 'b');
  const b = page.locator('iframe').last().contentFrame();
  await expect(b.locator('input')).toHaveValue('');
  await expect(a.locator('input')).toBeHidden();
  await send('message', 'a', 'finished');
  await expect(a.locator('output')).toHaveText('finished');
  await expect(b.locator('output')).toBeEmpty();
  await send('show', 'a');
  await expect(a.locator('input')).toBeVisible();
  await expect(a.locator('input')).toHaveValue('pending follow-up');
  await send('remove', 'a');
  await expect(page.locator('iframe')).toHaveCount(1);

  const chat = `<body><div id="root"></div>
    <script nonce="${nonce}">window.frameElement.openCodeApi.initialize();</script>
    <script type="module" src="/e2e/harness/main.ts"></script></body>`;
  await send('render', 'a', chat);
  await send('show', 'a');
  const current = page.locator('iframe').last().contentFrame();
  const composer = current.locator('.rich-composer').first();
  await expect(composer).toBeVisible();
  await composer.evaluate(() =>
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'server/status',
          payload: { state: 'running', url: 'mock://opencode' },
        },
      })
    )
  );
  await composer.fill('/btw');
  await composer.press('Enter');
  const dialog = current.getByRole('dialog', { name: 'Side question' });
  await dialog.getByRole('textbox').fill('Keep my draft');
  await send('show', 'b');
  await expect(dialog).toBeHidden();
  await send('show', 'a');
  await expect(dialog.getByRole('textbox')).toHaveText('Keep my draft');
});

/** A message the container sends to the extension host. */
type PostedMessage = { type?: string; id?: string; state?: Record<string, string> };
/** The state the container persists for VS Code to restore. */
type ContainerState = Record<string, boolean>;

test('reports chat state to the extension and starts a woken chat from it', async ({ page }) => {
  const nonce = 'abc123';
  await page.addInitScript(() => {
    const posted: PostedMessage[] = [];
    const states: ContainerState[] = [];
    Object.assign(window, {
      openCodePosted: posted,
      openCodeContainerStates: states,
      acquireVsCodeApi: () => ({
        postMessage: (message: PostedMessage) => posted.push(message),
        setState: (state: ContainerState) => states.push(state),
      }),
    });
  });
  await page.route('**/fake.html?id=host', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<body></body>' })
  );
  await page.route('**/index.html?id=host&scenario=sleeping-chat', (route) =>
    route.fulfill({ contentType: 'text/html', body: containerHtml("'self'", nonce) })
  );
  await page.goto('/index.html?id=host&scenario=sleeping-chat');
  const html = `<body><output></output><script nonce="${nonce}">
    const api = window.frameElement.openCodeApi;
    api.initialize();
    document.querySelector('output').textContent = JSON.stringify(api.getState() ?? null);
    api.setState({ draft: 'edited', 'opencode.queuedMessages': [{ id: 'queued' }] });
    </script></body>`;
  await page.evaluate(
    (data) => window.postMessage(data, window.origin),
    { type: 'render', id: 'a', value: html, state: { draft: 'saved' }, nonce }
  );

  const frame = page.locator('iframe').first().contentFrame();
  await expect(frame.locator('output')).toHaveText('{"draft":"saved"}');
  await expect
    .poll(() =>
      page.evaluate(() =>
        // SAFETY: The init script above installs openCodePosted before the container loads.
        (window as { openCodePosted?: PostedMessage[] }).openCodePosted?.filter(
          (message) => message.type === 'frame-state'
        )
      )
    )
    // Queued messages have their own store in the extension.
    .toEqual([{ type: 'frame-state', id: 'a', state: { draft: 'edited' } }]);
  // The restored container is recognized by its own marker; chat state never replaces it.
  expect(
    await page.evaluate(
      // SAFETY: The init script above installs openCodeContainerStates before the container loads.
      () => (window as { openCodeContainerStates?: ContainerState[] }).openCodeContainerStates
    )
  ).toEqual([{ 'opencode.singleChatContainer': true }]);
});

test('shows a chat without taking the focus when the extension keeps it elsewhere', async ({
  page,
}) => {
  const nonce = 'abc123';
  await page.addInitScript(() => {
    Object.assign(window, {
      acquireVsCodeApi: () => ({ postMessage: () => {}, setState: () => {} }),
    });
  });
  await page.route('**/fake.html?id=host', (route) =>
    route.fulfill({ contentType: 'text/html', body: '<body></body>' })
  );
  await page.route('**/index.html?id=host&scenario=keep-focus', (route) =>
    route.fulfill({ contentType: 'text/html', body: containerHtml("'self'", nonce) })
  );
  await page.goto('/index.html?id=host&scenario=keep-focus');
  const send = (type: string, id: string, value = '') =>
    page.evaluate((data) => window.postMessage(data, window.origin), { type, id, value, nonce });
  const html = `<body><script nonce="${nonce}">
    window.frameElement.openCodeApi.initialize();
    </script></body>`;
  const focusedFrame = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('iframe')].findIndex(
        (frame) => frame === document.activeElement
      )
    );
  await send('render', 'a', html);
  await send('render', 'b', html);
  await page.evaluate(() => document.body.focus());

  await send('show', 'a', 'keep-focus');
  await expect(page.locator('iframe').first()).toBeVisible();
  expect(await focusedFrame()).toBe(-1);

  await send('show', 'b');
  await expect.poll(focusedFrame).toBe(1);
});
