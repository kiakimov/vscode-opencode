import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, expect } from '@playwright/test';
import { DatabaseSync } from 'node:sqlite';
import { isolateOpenCodeTestState } from '../opencode-test-state.mjs';
import {
  executeVscodeCommand,
  reserveLoopbackPort,
  writeVscodeLaunchMetadata,
} from '../vscode-launch-process.mjs';

const project = resolve(import.meta.dirname, '../..');
const binary = process.env.OC_VSCODE_OPENCODE_TEST_BINARY;
if (!binary) throw new Error('Set OC_VSCODE_OPENCODE_TEST_BINARY to the released CLI being tested');
const executable =
  process.env.OC_VSCODE_VSCODE_EXECUTABLE || '/Applications/Visual Studio Code.app/Contents/MacOS/Code';
const parent = join(project, 'artifacts/ai-test-data');
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, 'v2-ui-'));
const profiles = join(tmpdir(), 'opencode');
await mkdir(profiles, { recursive: true });
const profile = await mkdtemp(join(profiles, 'vui-'));
const workspace = join(root, 'workspace');
const database = join(root, 'data', 'opencode.db');
for (const path of [
  workspace,
  join(root, 'data'),
  join(root, 'home'),
  join(profile, 'user', 'User'),
  join(profile, 'extensions'),
])
  await mkdir(path, { recursive: true });
assert.equal(spawnSync('git', ['init', '--quiet'], { cwd: workspace }).status, 0);
const port = await reserveLoopbackPort();
const debugPort = await reserveLoopbackPort();
const serverUrl = `http://127.0.0.1:${port}`;
const errors = [];
const requests = [];
const provider = createServer((request, response) => {
  handleProviderRequest(request, response).catch((error) => {
    errors.push(`UI fixture provider: ${error.stack || error.message}`);
    if (!response.headersSent) response.writeHead(500);
    response.end();
  });
});
async function handleProviderRequest(request, response) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const source = Buffer.concat(chunks).toString();
  const body = source ? JSON.parse(source) : {};
  requests.push({ path: request.url, model: body.model, stream: body.stream });
  if (body.model === 'unauthorized') {
    response.writeHead(401, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        error: {
          message: 'UI fixture authentication rejected',
          type: 'authentication_error',
          code: 'invalid_api_key',
        },
      })
    );
    return;
  }
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        id: 'completion-ui',
        object: 'chat.completion',
        created: 1,
        model: 'fixture',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'UI adapter reply.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    );
    return;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const content of ['UI ', 'adapter ', 'reply.']) {
    response.write(
      `data: ${JSON.stringify({ id: 'completion-ui', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
    );
    await delay(100);
  }
  response.end(
    `data: ${JSON.stringify({ id: 'completion-ui', object: 'chat.completion.chunk', created: 1, model: 'fixture', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`
  );
}
await new Promise((done) => provider.listen(0, '127.0.0.1', done));
const modelUrl = `http://127.0.0.1:${provider.address().port}/v1`;
await writeFile(
  join(workspace, 'opencode.json'),
  JSON.stringify({
    model: 'fixture/fixture',
    small_model: 'fixture/fixture',
    agents: { title: { model: 'fixture/fixture' } },
    provider: {
      fixture: {
        npm: '@ai-sdk/openai-compatible',
        name: 'UI fixture',
        options: { baseURL: modelUrl, apiKey: 'fixture-only' },
        models: {
          fixture: { name: 'UI fixture model', limit: { context: 32000, output: 1000 } },
          unauthorized: {
            name: 'UI authorization failure',
            limit: { context: 32000, output: 1000 },
          },
        },
      },
      recovery: {
        npm: '@ai-sdk/openai-compatible',
        name: 'UI recovery fixture',
        options: { baseURL: modelUrl, apiKey: 'fixture-only' },
        models: {
          recovery: { name: 'UI recovery model', limit: { context: 32000, output: 1000 } },
        },
      },
      openai: { options: { baseURL: modelUrl } },
      missing: {
        name: 'Missing provider fixture',
        models: {
          broken: { name: 'UI preflight failure', limit: { context: 32000, output: 1000 } },
        },
      },
    },
  })
);
// the extension reads its executable path from user settings only, so the isolated profile carries it.
await writeFile(
  join(profile, 'user', 'User', 'settings.json'),
  JSON.stringify({
    'opencode.server.command': resolve(binary),
    'opencode.server.mode': 'local',
    'security.workspace.trust.enabled': false,
    'workbench.startupEditor': 'none',
    'telemetry.telemetryLevel': 'off',
  })
);
const env = {
  PATH: process.env.PATH,
  TMPDIR: tmpdir(),
  HOME: join(root, 'home'),
  XDG_DATA_HOME: join(root, 'data'),
  XDG_CONFIG_HOME: join(root, 'config'),
  XDG_STATE_HOME: join(root, 'state'),
  XDG_CACHE_HOME: join(root, 'cache'),
  OPENCODE_DB: database,
  OPENCODE_TEST_HOME: join(root, 'home'),
  OC_VSCODE_TEST_SERVER_URL: serverUrl,
};
await isolateOpenCodeTestState(env, profile);
// the extension attaches to the local OpenCode service; the fixture runs it like `opencode service start`.
const servicePassword = randomBytes(24).toString('hex');
const registrationPath = join(env.XDG_STATE_HOME, 'opencode', 'service.json');
await mkdir(join(env.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
await writeFile(
  join(env.XDG_CONFIG_HOME, 'opencode', 'service.json'),
  JSON.stringify({ password: servicePassword }),
  { mode: 0o600 }
);
const service = spawn(
  resolve(binary),
  ['serve', '--service', '--hostname', '127.0.0.1', '--port', String(port)],
  { cwd: workspace, env: { ...env, OPENCODE_SERVER_PASSWORD: servicePassword }, stdio: 'ignore' }
);
const readRegistration = async () => JSON.parse(await readFile(registrationPath, 'utf8'));
const code = spawn(
  executable,
  [
    '--no-sandbox',
    '--disable-gpu-sandbox',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-updates',
    '--disable-workspace-trust',
    '--skip-welcome',
    '--skip-release-notes',
    '--new-window',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${join(profile, 'user')}`,
    `--extensions-dir=${join(profile, 'extensions')}`,
    `--extensionDevelopmentPath=${project}`,
    workspace,
  ],
  { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] }
);
let codeLog = '';
code.stdout.on('data', (data) => {
  codeLog = (codeLog + data).slice(-20000);
});
code.stderr.on('data', (data) => {
  codeLog = (codeLog + data).slice(-20000);
});
let browser;
let frame;
let authorization;
const ownedServerPids = new Set();
const ownsDatabase = (pid) =>
  spawnSync('lsof', ['-t', '-a', '-p', String(pid), database], { encoding: 'utf8' })
    .stdout.trim()
    .split(/\s+/)
    .includes(String(pid));
const sessions = new Set();
const events = [];
const stream = new AbortController();
const api = async (method, path, body) => {
  const options = {
    method,
    headers: { Authorization: authorization, 'content-type': 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD')
    options.body = JSON.stringify(body);
  const response = await fetch(serverUrl + path, options);
  if (response.status === 204) return null;
  if (response.status === 404 && method === 'DELETE') return null;
  if (!response.ok) throw new Error(`Fixture ${method} ${path}: ${response.status}`);
  return response.json();
};
const serverInfo = async () => {
  const response = await fetch(serverUrl + '/api/info', {
    headers: { Authorization: authorization },
    redirect: 'error',
    signal: AbortSignal.timeout(10000),
  });
  return response.ok ? response.json() : api('GET', '/api/status');
};
/** Finds the visible webview frame in which `locate` finds a visible element. */
const findVisibleFrame = async (locate, description) => {
  for (let attempt = 0; attempt < 150; attempt++) {
    for (const page of browser.contexts().flatMap((context) => context.pages())) {
      for (const candidate of page.frames()) {
        if (
          await locate(candidate)
            .first()
            .isVisible()
            .catch(() => false)
        )
          return candidate;
      }
    }
    await delay(200);
  }
  throw new Error(`The isolated the extension ${description} did not appear`);
};
// Chats open in editor tabs; the sidebar only shows the session list.
const findFrame = () =>
  findVisibleFrame((candidate) => candidate.locator('.model-picker-btn'), 'editor chat');
let listFrame;
const showSessionList = async () => {
  await executeVscodeCommand(debugPort, 'OpenCode: Search Sessions');
  listFrame = await findVisibleFrame(
    (candidate) => candidate.getByLabel('Search sessions', { exact: true }),
    'session list'
  );
  return listFrame;
};
/**
 * Covers the open chat with another editor, so a list row click must reveal it again. Without
 * this, a row click that does nothing would still find the chat on screen.
 */
const coverChat = async () => {
  const covered = frame;
  await executeVscodeCommand(debugPort, 'File: New Untitled Text File');
  await expect.poll(() => isChatShown(covered), { timeout: 10000 }).toBe(false);
};
/**
 * A retained webview keeps its DOM, and the test host keeps it rendering, while VS Code hides it.
 * Only the workbench iframe that hosts it shows whether the chat is on screen.
 */
const isChatShown = async (chat) => {
  let hosted = chat;
  while (hosted.parentFrame() && hosted.parentFrame() !== chat.page().mainFrame()) {
    hosted = hosted.parentFrame();
  }
  return (await hosted.frameElement()).isVisible();
};
/** Opens a list row in its editor tab and returns the chat frame that shows it. */
const openFromList = async (row) => {
  await row.click();
  frame = await findFrame();
  await expect.poll(() => isChatShown(frame), { timeout: 10000 }).toBe(true);
  return frame;
};
let outcome;
try {
  await writeVscodeLaunchMetadata(join(root, 'launch.json'), {
    pid: code.pid,
    executable,
    profileRoot: profile,
    userDataDir: join(profile, 'user'),
    extensionsDir: join(profile, 'extensions'),
    workspace,
    remoteDebuggingPort: debugPort,
  });
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
      break;
    } catch {
      await delay(200);
    }
  }
  assert.ok(browser, `Could not connect to the isolated editor: ${codeLog}`);
  for (let attempt = 0; ; attempt++) {
    try {
      await executeVscodeCommand(debugPort, 'OpenCode: Focus Chat');
      break;
    } catch (error) {
      if (attempt >= 100) throw error;
      await delay(200);
    }
  }
  frame = await findFrame();
  let lease;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      lease = await readRegistration();
      if (lease.password) break;
    } catch {}
    await delay(200);
  }
  assert.ok(
    lease?.password,
    'The v2 fixture service did not publish an authenticated registration'
  );
  assert.equal(lease.url, serverUrl);
  assert.equal(await realpath(database), database);
  assert.equal((await stat(database)).nlink, 1);
  const owner = spawnSync('lsof', ['-t', '-a', '-p', String(lease.pid), database], {
    encoding: 'utf8',
  });
  assert.ok(
    owner.stdout.trim().split(/\s+/).includes(String(lease.pid)),
    'The fixture listener does not hold the isolated database'
  );
  ownedServerPids.add(lease.pid);
  authorization = `Basic ${Buffer.from(`opencode:${lease.password}`).toString('base64')}`;
  assert.equal((await serverInfo()).pid, lease.pid);
  assert.equal((await api('GET', '/api/session')).data.length, 0);
  void (async () => {
    const response = await fetch(serverUrl + '/api/event', {
      headers: { Authorization: authorization },
      signal: stream.signal,
    });
    let buffer = '';
    for await (const chunk of response.body) {
      buffer += new TextDecoder().decode(chunk);
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const text = buffer
          .slice(0, end)
          .split('\n')
          .find((line) => line.startsWith('data:'))
          ?.slice(5);
        buffer = buffer.slice(end + 2);
        if (!text) continue;
        const event = JSON.parse(text);
        events.push(event);
        if (event.type === 'session.created') sessions.add(event.data.sessionID);
      }
    }
  })().catch((error) => {
    if (!stream.signal.aborted) errors.push(error.message);
  });
  await frame.locator('.model-picker-btn').click();
  await frame.locator('.model-picker-item').filter({ hasText: 'UI fixture model' }).click();
  await frame.getByLabel('Select agent', { exact: true }).click();
  await frame.locator('.agent-popover').getByText('Build', { exact: true }).click();
  const composer = frame.locator('[role="textbox"][aria-multiline="true"]').first();
  await composer.fill('UI healthy probe.');
  await composer.press('Enter');
  await expect(frame.locator('.chat-turn-assistant')).toContainText('UI adapter reply.', {
    timeout: 30000,
  });
  await expect(frame.locator('.chat-turn-assistant').last()).toBeVisible();
  await frame.page().screenshot({ path: join(root, 'healthy.png') });
  await showSessionList();
  await listFrame.locator('.session-item').first().click({ button: 'right' });
  await expect(listFrame.getByRole('menu', { name: 'Session actions' })).toBeVisible();
  await expect(
    listFrame.getByRole('menuitem', { name: /^(?:Unshare|Share) session$/ })
  ).toHaveCount(0);
  await listFrame.page().screenshot({ path: join(root, 'unsupported-actions-hidden.png') });
  await listFrame.page().keyboard.press('Escape');

  const approvalSession = (await api('GET', '/api/session')).data[0];
  assert.ok(approvalSession?.id);
  await api('PATCH', `/api/session/${approvalSession.id}`, {
    permissions: [{ action: '*', resource: '*', effect: 'ask' }],
  });
  for (const action of ['Allow once', 'Reject']) {
    const pending = fetch(`${serverUrl}/api/session/${approvalSession.id}/permission`, {
      method: 'POST',
      headers: { Authorization: authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        action: 'shell',
        resources: [`fixture ${action}`],
        save: [],
        metadata: {},
      }),
      signal: AbortSignal.timeout(30000),
    }).then(async (response) => ({ status: response.status, body: await response.json() }));
    await expect(frame.locator('.permission-prompt')).toBeVisible({ timeout: 10000 });
    // Opening the row from the list reveals the covered chat tab with its pending prompt.
    await coverChat();
    await openFromList(listFrame.locator('.session-item').first());
    await expect(frame.locator('.permission-prompt')).toBeVisible();
    await frame.getByRole('button', { name: action, exact: true }).click();
    await pending;
    await expect(frame.locator('.permission-prompt')).toHaveCount(0);
    assert.equal((await api('GET', '/api/permission/request')).data.length, 0);
  }
  const question = (
    await api('POST', `/api/session/${approvalSession.id}/form`, {
      title: 'Deep parity choice',
      fields: [
        {
          key: 'choice',
          type: 'string',
          title: 'Choose a rollout',
          options: [
            { value: 'canary', label: 'Canary' },
            { value: 'all', label: 'All users' },
          ],
        },
      ],
    })
  ).data;
  // A form field with options renders as a select; only question forms use radio choices.
  await expect(frame.getByRole('combobox', { name: /Choose a rollout/ })).toBeVisible();
  await coverChat();
  await openFromList(listFrame.locator('.session-item').first());
  const rollout = frame.getByRole('combobox', { name: /Choose a rollout/ });
  await rollout.click();
  await frame.getByRole('option', { name: 'Canary' }).click();
  await frame.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(rollout).toHaveCount(0);
  assert.equal((await api('GET', '/api/form')).data.length, 0);
  const answered = (await api('GET', `/api/session/${approvalSession.id}/form/${question.id}`))
    .data;
  assert.equal(answered.state.status, 'answered');
  assert.equal(answered.state.answer.choice, 'canary');
  await api('POST', `/api/session/${approvalSession.id}/form`, {
    title: 'Deep parity cancel',
    fields: [{ key: 'answer', type: 'string', title: 'Optional detail' }],
  });
  await expect(frame.getByRole('button', { name: 'Skip', exact: true })).toBeVisible();
  await frame.getByRole('button', { name: 'Skip', exact: true }).click();
  await expect(frame.getByRole('button', { name: 'Skip', exact: true })).toHaveCount(0);
  assert.equal((await api('GET', '/api/form')).data.length, 0);
  await frame.page().screenshot({ path: join(root, 'approvals-settled.png') });
  await frame.locator('.model-picker-btn').click();
  await frame.locator('.model-picker-item').filter({ hasText: 'UI preflight failure' }).click();
  await composer.fill('UI failed probe.');
  await composer.press('Enter');
  await expect(frame.locator('.assistant-message-flow-item-error')).toBeVisible({ timeout: 30000 });
  await expect(frame.locator('.chat-turn-user')).toHaveCount(2);
  await frame.page().screenshot({ path: join(root, 'failed-visible.png') });
  await frame.locator('.model-picker-btn').click();
  await frame.locator('.model-picker-item').filter({ hasText: 'UI authorization failure' }).click();
  await composer.fill('UI authentication probe.');
  await composer.press('Enter');
  await expect(frame.locator('.assistant-message-flow-item-error').last()).toContainText(
    'Re-authenticate',
    { timeout: 30000 }
  );
  await expect(
    frame
      .locator('.assistant-message-flow-item-error')
      .last()
      .getByRole('button', { name: 'Re-authenticate', exact: true })
  ).toBeVisible();
  await expect(frame.locator('.chat-turn-user')).toHaveCount(3);
  await expect(frame.locator('.assistant-message-flow-item-error')).toHaveCount(2);
  await frame.page().screenshot({ path: join(root, 'auth-failure.png') });
  await frame.locator('.model-picker-btn').click();
  await frame.locator('.model-picker-item').filter({ hasText: 'UI recovery model' }).click();
  await composer.fill('UI recovery probe.');
  await composer.press('Enter');
  await expect(frame.locator('.chat-turn-assistant').last()).toContainText('UI adapter reply.', {
    timeout: 30000,
  });
  await expect(frame.locator('.chat-turn-assistant').last()).toBeVisible();
  await expect(frame.locator('.chat-turn-user')).toHaveCount(4);
  // Close the chat tab and reopen the session from the list to load its history again.
  const closedFrame = frame;
  await executeVscodeCommand(debugPort, 'View: Close Editor');
  await expect.poll(() => closedFrame.isDetached(), { timeout: 15000 }).toBe(true);
  await showSessionList();
  await openFromList(listFrame.locator('.session-item').first());
  await expect(frame.locator('.assistant-message-flow-item-error')).toHaveCount(2, {
    timeout: 10000,
  });
  await expect(frame.locator('.chat-turn-user')).toHaveCount(4);
  await frame.page().screenshot({ path: join(root, 'reopened.png') });
  stream.abort();
  const previousFrame = frame;
  await executeVscodeCommand(debugPort, 'Developer: Reload Window');
  await expect.poll(() => previousFrame.isDetached(), { timeout: 15000 }).toBe(true);
  frame = await findFrame();
  await expect(frame.locator('.assistant-message-flow-item-error')).toHaveCount(2, {
    timeout: 20000,
  });
  await expect(frame.locator('.chat-turn-user')).toHaveCount(4);
  await frame.page().screenshot({ path: join(root, 'reloaded.png') });
  // Reloading the editor reattaches to the same service; the extension never restarts it.
  const renewed = await readRegistration();
  assert.equal(renewed.pid, lease.pid);
  const renewedOwner = spawnSync('lsof', ['-t', '-a', '-p', String(renewed.pid), database], {
    encoding: 'utf8',
  });
  assert.ok(renewedOwner.stdout.trim().split(/\s+/).includes(String(renewed.pid)));
  ownedServerPids.add(renewed.pid);
  authorization = `Basic ${Buffer.from(`opencode:${renewed.password}`).toString('base64')}`;
  assert.equal((await serverInfo()).pid, renewed.pid);
  const list = await showSessionList();
  const activeSession = list.locator('.session-item:not(.recycle-bin-item)').first();
  await activeSession.click({ button: 'right' });
  await expect(list.getByRole('menuitem', { name: /^(?:Unshare|Share) session$/ })).toHaveCount(0);
  await list.getByText('Move to Recycle Bin', { exact: true }).click();
  await expect(list.locator('.session-item:not(.recycle-bin-item)')).toHaveCount(0);
  if (await list.getByLabel('Expand Recycle Bin', { exact: true }).isVisible())
    await list.getByLabel('Expand Recycle Bin', { exact: true }).click();
  await expect(list.locator('.recycle-bin-item')).toHaveCount(1);
  await list.locator('.recycle-bin-item').getByLabel('Restore', { exact: true }).click();
  await expect(activeSession).toBeVisible();
  await openFromList(activeSession);
  await expect(frame.locator('.chat-turn-user')).toHaveCount(4);
  await showSessionList();
  await activeSession.click({ button: 'right' });
  await list.getByText('Move to Recycle Bin', { exact: true }).click();
  await expect(list.locator('.session-item:not(.recycle-bin-item)')).toHaveCount(0);
  if (await list.getByLabel('Expand Recycle Bin', { exact: true }).isVisible())
    await list.getByLabel('Expand Recycle Bin', { exact: true }).click();
  await list.locator('.recycle-bin-item').getByLabel('Delete permanently', { exact: true }).click();
  await list.getByLabel('Confirm permanent delete', { exact: true }).click();
  await expect(list.locator('.session-item')).toHaveCount(0);
  assert.equal((await api('GET', '/api/session')).data.length, 0);
  await list.page().screenshot({ path: join(root, 'deleted.png') });
  const unavailable = (
    await api('POST', '/api/session', {
      title: 'Unavailable backend fixture',
      location: { directory: workspace },
    })
  ).data;
  sessions.add(unavailable.id);
  const unavailableRow = list
    .locator('.session-item')
    .filter({ hasText: 'Unavailable backend fixture' });
  await expect(unavailableRow).toBeVisible();
  // Remove only this tracked fixture row without a deletion event, reproducing a stale backend catalog.
  const fixtureDatabase = new DatabaseSync(database);
  try {
    fixtureDatabase.prepare('DELETE FROM session_v2 WHERE id=?').run(unavailable.id);
  } finally {
    fixtureDatabase.close();
  }
  await unavailableRow.click();
  // The list that asked to open it shows the compact unavailable-conversation message and drops the row.
  await expect(list.getByText('Conversation unavailable', { exact: true })).toBeVisible();
  await expect(unavailableRow).toHaveCount(0);
  await expect(list.getByLabel('Search sessions', { exact: true })).toBeVisible();
  await list.page().screenshot({ path: join(root, 'unavailable-session.png') });
  outcome = { passed: true };
} catch (error) {
  outcome = { passed: false, error: error.stack };
  // The VS Code profile is removed below, so keep its logs, including the OpenCode output, as evidence.
  await cp(join(profile, 'user', 'logs'), join(root, 'vscode-logs'), { recursive: true }).catch(
    () => {}
  );
  if (browser)
    await writeFile(
      join(root, 'frames.json'),
      JSON.stringify(
        browser
          .contexts()
          .flatMap((context) => context.pages())
          .map((page) => ({
            url: page.url(),
            frames: page.frames().map((candidate) => candidate.url()),
          })),
        null,
        2
      )
    );
  if (frame) {
    await writeFile(
      join(root, 'dom.txt'),
      await frame
        .locator('body')
        .innerText()
        .catch(() => 'Frame closed')
    );
    await frame
      .page()
      .screenshot({ path: join(root, 'failure.png') })
      .catch(() => {});
  }
  process.exitCode = 1;
} finally {
  stream.abort();
  try {
    const cleanupLease = await readRegistration();
    if (ownsDatabase(cleanupLease.pid)) {
      ownedServerPids.add(cleanupLease.pid);
      authorization = `Basic ${Buffer.from(`opencode:${cleanupLease.password}`).toString('base64')}`;
    }
  } catch (error) {
    if (error.code !== 'ENOENT')
      errors.push(`Could not read the fixture service registration: ${error.message}`);
  }
  for (const sessionID of sessions) {
    try {
      await api('DELETE', `/api/session/${sessionID}`);
    } catch (error) {
      errors.push(`Cleanup ${sessionID}: ${error.message}`);
    }
  }
  if (authorization) {
    try {
      const remaining = await api('GET', '/api/session');
      if (remaining.data.length)
        errors.push(
          `Fixture sessions remain: ${remaining.data.map((session) => session.id).join(', ')}`
        );
    } catch (error) {
      errors.push(`Could not verify fixture cleanup: ${error.message}`);
    }
  }
  await browser?.close();
  code.kill('SIGTERM');
  await Promise.race([new Promise((done) => code.once('exit', done)), delay(3000)]);
  if (code.exitCode === null && code.signalCode === null) code.kill('SIGKILL');
  service.kill('SIGTERM');
  for (const pid of ownedServerPids) {
    if (!ownsDatabase(pid)) continue;
    process.kill(pid, 'SIGTERM');
    for (let attempt = 0; attempt < 20 && ownsDatabase(pid); attempt++) await delay(100);
    if (ownsDatabase(pid)) process.kill(pid, 'SIGKILL');
    for (let attempt = 0; attempt < 20 && ownsDatabase(pid); attempt++) await delay(100);
    if (ownsDatabase(pid)) errors.push(`Fixture server ${pid} did not stop`);
  }
  provider.closeAllConnections();
  await new Promise((done) => provider.close(done));
  // Evidence stays under artifacts; the VS Code profile is disposable.
  await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(
    (error) => errors.push(`Could not remove the VS Code profile: ${error.message}`)
  );
  if (errors.length) {
    outcome.passed = false;
    process.exitCode = 1;
  }
  await writeFile(
    join(root, 'result.json'),
    JSON.stringify({ ...outcome, database, requests, errors }, null, 2)
  );
  await writeFile(join(root, 'events.json'), JSON.stringify(events, null, 2));
  process.stdout.write(`${JSON.stringify({ ...outcome, artifacts: root, errors })}\n`);
}
