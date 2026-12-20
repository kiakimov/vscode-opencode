import { expect, test } from '@playwright/test';
import { containerHtml } from '../../src/extension/single-chat-html';

test('hidden chat keeps its dialog and receives only its own background response', async ({
  page,
}) => {
  const nonce = 'abc123';
  await page.addInitScript(() => {
    Object.assign(window, { acquireVsCodeApi: () => ({ postMessage: () => {} }) });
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
    window.frameElement.varroApi.initialize();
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
    <script nonce="${nonce}">window.frameElement.varroApi.initialize();</script>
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
