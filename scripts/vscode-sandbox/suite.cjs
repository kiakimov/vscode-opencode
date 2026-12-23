/* oxlint-disable typescript/no-require-imports -- VS Code loads extension test suites as CommonJS. */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vscode = require('vscode');

const DEFAULT_WAIT_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 25_000;

const EXPECTATIONS = {
  'single-chat-tab': [],
  'local-service-missing': [
    '  - **Connection:** Local OpenCode service',
    '  - **Status:** `error: No verified local OpenCode V2 service.',
    '  - **Health:** unhealthy',
  ],
  'empty-window-local-service-missing': [
    '  - **Connection:** Local OpenCode service',
    '  - **Status:** `error: No verified local OpenCode V2 service.',
    '  - **Health:** unhealthy',
  ],
  'remote-unreachable': [
    '  - **Connection:** Remote server',
    '  - **Status:** `error: No OpenCode V2 server at http://127.0.0.1:',
    '  - **Health:** unhealthy',
  ],
  'remote-healthy': [
    '  - **Version:** `2.1.15`',
    '  - **Connection:** Remote server',
    '  - **Status:** `running, event stream healthy`',
    '  - **Health:** healthy',
  ],
  // The local service stops once; the extension reattaches when it is registered again.
  'local-service-restart': [
    '  - **Version:** `2.1.15`',
    '  - **Connection:** Local OpenCode service',
    '  - **Status:** `running, event stream healthy`',
    '  - **Health:** healthy',
  ],
  'event-stream-failure': [
    '  - **Version:** `2.1.15`',
    '  - **Status:** `running, event stream degraded`',
    '  - **Health:** healthy',
  ],
  'file-link-open': [
    '  - **Version:** `2.1.15`',
    '  - **Status:** `running, event stream healthy`',
    '  - **Health:** healthy',
  ],
  'healthy-first-run': [
    '- **Version:** `2.1.15`',
    '- **Install method:** a path configured in opencode.server.command',
    '  - **Connection:** Local OpenCode service',
    '  - **Status:** `running, event stream healthy`',
    '  - **Health:** healthy',
  ],
  'v2-first-run': [
    `- **Version:** \`${process.env.OC_VSCODE_SANDBOX_V2_VERSION}\``,
    '  - **Connection:** Local OpenCode service',
    '  - **Status:** `running, event stream healthy`',
    '  - **Health:** healthy',
  ],
};

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function readAboutDocument() {
  const document = vscode.workspace.textDocuments
    .filter(
      (candidate) =>
        candidate.uri.scheme === 'opencode-tool-output' &&
        candidate.uri.path.endsWith('/OpenCode About.md')
    )
    .at(-1);
  if (!document) return '';
  return document.getText();
}

async function waitForExpectedAboutText(expected, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let lastText = '';
  while (Date.now() < deadline) {
    await vscode.commands.executeCommand('opencode.about');
    lastText = await readAboutDocument();
    if (expected.every((text) => lastText.includes(text))) return lastText;
    await delay(250);
  }
  assert.fail(
    `Timed out waiting for About diagnostics:\n${expected.join('\n')}\n\nLast document:\n${lastText}`
  );
}

async function waitForLaunchCount(expected, timeoutMs = DEFAULT_WAIT_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  let launches = [];
  while (Date.now() < deadline) {
    try {
      launches = readFileSync(process.env.OC_VSCODE_SANDBOX_LAUNCH_FILE, 'utf8')
        .trim()
        .split(/\r?\n/)
        .filter(Boolean);
    } catch {}
    if (launches.length >= expected) return launches;
    await delay(250);
  }
  assert.fail(
    `Timed out waiting for ${String(expected)} OpenCode launches; saw ${String(launches.length)}`
  );
}

async function run() {
  const scenario = process.env.OC_VSCODE_SANDBOX_SCENARIO;
  assert.ok(
    scenario && Object.hasOwn(EXPECTATIONS, scenario),
    `Unknown sandbox scenario: ${scenario}`
  );
  const expected = [...EXPECTATIONS[scenario]];
  expected.push(
    '- **CLI:**',
    '  - **Version:**',
    '  - **Binary:**',
    '- **Server:**',
    '  - **URL:**',
    '  - **Status:**',
    '  - **Health:**'
  );

  const extension = vscode.extensions.getExtension('kiakimov.opencode');
  assert.ok(extension, 'OpenCode extension was not loaded in the Extension Development Host');
  if (scenario === 'empty-window-local-service-missing') {
    assert.equal(vscode.workspace.workspaceFolders, undefined, 'Sandbox must have no folder open');
  }
  let activationTimer;
  try {
    await Promise.race([
      extension.activate(),
      new Promise((_, reject) => {
        activationTimer = setTimeout(
          () =>
            reject(new Error('OpenCode activation did not finish before first-run view resolution')),
          DEFAULT_WAIT_TIMEOUT_MS
        );
      }),
    ]);
  } finally {
    clearTimeout(activationTimer);
  }

  const commands = await vscode.commands.getCommands(true);
  assert.ok(commands.includes('opencode.about'), 'OpenCode commands were not registered');
  if (scenario === 'single-chat-tab') {
    const { chromium } = require('playwright');
    const browser = await chromium.connectOverCDP(
      `http://127.0.0.1:${process.env.OC_VSCODE_SANDBOX_INSPECT_PORT}`
    );
    const page = browser
      .contexts()[0]
      .pages()
      .find((item) => item.url().includes('workbench'));
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text().slice(0, 300));
    });
    const document = await vscode.workspace.openTextDocument();
    await vscode.window.showTextDocument(document, { preview: false });
    const group = () => vscode.window.tabGroups.activeTabGroup;
    const file = group().activeTab;
    await vscode.commands.executeCommand('opencode.chat.enableSingleChatTab');
    await vscode.commands.executeCommand('opencode.chat.newEditor');
    const deadline = Date.now() + DEFAULT_WAIT_TIMEOUT_MS;
    while (!group().tabs[0]?.isPinned && Date.now() < deadline) {
      await delay(100);
    }
    const chat = group().tabs[0];
    assert.ok(chat?.input instanceof vscode.TabInputWebview, 'Expected the chat before the file');
    assert.ok(chat.isPinned, 'The first chat tab must be pinned');
    try {
      // The editor webview can attach after the tab is pinned. Ignore the sidebar's status screen.
      const rendered = async () => {
        for (const frame of page.frames()) {
          if (frame.parentFrame()?.parentFrame()?.parentFrame() !== page.mainFrame()) continue;
          if (await frame.locator('.server-status-content').isVisible()) return frame;
        }
        return false;
      };
      while (Date.now() < deadline && !(await rendered())) await delay(100);
      const frame = await rendered();
      assert.ok(frame, 'The chat iframe did not render the connection status screen');
      const server = require('node:http').createServer((_request, response) => {
        response.setHeader('Content-Type', 'text/html');
        response.end('<title>OpenCode link target</title>');
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        await frame.evaluate(
          (url) =>
            window.__sendToExtension({
              type: 'vscode/open-external',
              payload: { url, fromChat: true },
            }),
          `http://127.0.0.1:${server.address().port}/`
        );
        await page.waitForFunction(
          () => window.document.title.includes('OpenCode link target'),
          undefined,
          {
            timeout: 10000,
          }
        );
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
      } finally {
        server.close();
      }
    } catch (error) {
      const frames = await Promise.all(
        page
          .frames()
          .map((frame) =>
            frame
              .evaluate(() => [
                location.pathname,
                document.title,
                document.body.clientWidth,
                document.body.clientHeight,
                document.querySelector('#root')?.innerHTML.slice(0, 200),
                [...document.querySelectorAll('iframe')].map((node) => [
                  node.id,
                  node.className,
                  node.title,
                  node.inert,
                ]),
              ])
              .catch(() => null)
          )
      );
      throw new Error(JSON.stringify({ frames, errors: errors.slice(-8) }), { cause: error });
    } finally {
      await browser.close();
    }
    await vscode.commands.executeCommand('opencode.chat.newEditor');
    assert.equal(group().activeTab, chat);
    assert.equal(group().tabs.length, 2);
    assert.equal(group().tabs[1], file);
    await vscode.commands.executeCommand('workbench.action.unpinEditor');
    await vscode.window.tabGroups.close(chat);
    assert.equal(group().activeTab, file);
    await vscode.window.tabGroups.close(file);
    await vscode.commands.executeCommand('opencode.chat.newEditor');
    const lastTabDeadline = Date.now() + DEFAULT_WAIT_TIMEOUT_MS;
    while (!group().activeTab?.isPinned && Date.now() < lastTabDeadline) await delay(100);
    const last = group().activeTab;
    assert.ok(last?.input instanceof vscode.TabInputWebview);
    assert.ok(last.isPinned, 'The last chat tab must be pinned');
    await vscode.commands.executeCommand('workbench.action.unpinEditor');
    await vscode.window.tabGroups.close(last);
    await delay(500);
    assert.equal(group().tabs.length, 0, 'Closing the last chat must not open a new draft');
    return;
  }

  // A fresh profile should reveal the view and start onboarding without a
  // command from the test. The About status therefore verifies first-run
  // activation as well as the host-side outcome for each scenario.
  if (scenario === 'local-service-restart') await waitForLaunchCount(2);
  const about = await waitForExpectedAboutText(expected);
  assert.match(about, /- \*\*VS Code:\*\* `\d+\.\d+\.\d+`/);
  assert.match(about, /- \*\*Platform:\*\* `(darwin|linux|win32) /);
  if (scenario === 'file-link-open') {
    const root = process.env.OC_VSCODE_SANDBOX_FILE_LINK_ROOT;
    const target = process.env.OC_VSCODE_SANDBOX_FILE_LINK_TARGET;
    assert.ok(root && target, 'File-link sandbox paths were not provided');
    await vscode.commands.executeCommand(
      'opencode.test.openPath',
      `${root}/MarkdownRenderer.tsx`,
      1447
    );
    const editor = vscode.window.activeTextEditor;
    assert.equal(
      editor?.document.uri.fsPath,
      vscode.Uri.file(target).fsPath,
      'The unique nested file was not opened'
    );
    assert.equal(editor?.selection.active.line, 1446, 'The requested line was not selected');
    const missingResult = await vscode.commands.executeCommand(
      'opencode.test.openPath',
      `${root}/DefinitelyMissing.ts`,
      12
    );
    assert.equal(missingResult, 'unavailable', 'A missing file did not report unavailable');
  }
  process.stdout.write(`VS Code sandbox scenario passed: ${scenario}\n`);
}

module.exports = { run };
