import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { resolveVscodeExecutable, writeVscodeLaunchMetadata } from '../vscode-launch-process.mjs';
import { isolateOpenCodeTestState } from '../opencode-test-state.mjs';

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(scriptDirectory, '../..');
const suitePath = path.join(scriptDirectory, 'suite.cjs');
const fakeCliPath = path.join(scriptDirectory, 'fake-opencode.mjs');
const keepSandboxes = process.env.OC_VSCODE_KEEP_VSCODE_SANDBOX === '1';
const OPTIONAL_SCENARIOS = ['v2-first-run', 'single-chat-tab'];

const SCENARIOS = [
  'local-service-missing',
  'empty-window-local-service-missing',
  'remote-unreachable',
  'remote-healthy',
  'local-service-restart',
  'event-stream-failure',
  'file-link-open',
  'healthy-first-run',
];

/** Which server the runner starts before VS Code: none, the fake local service, or a fake remote. */
function getScenarioServer(scenario) {
  switch (scenario) {
    case 'local-service-missing':
    case 'empty-window-local-service-missing':
    case 'remote-unreachable':
    case 'single-chat-tab':
      return null;
    case 'remote-healthy':
      return 'remote';
    case 'v2-first-run':
      return 'real-service';
    default:
      return 'service';
  }
}

function selectScenarios(args) {
  const requested = args.filter((arg) => !arg.startsWith('-'));
  if (args.includes('--list')) {
    process.stdout.write(`${[...SCENARIOS, ...OPTIONAL_SCENARIOS].join('\n')}\n`);
    process.exit(0);
  }
  if (requested.length === 0) return SCENARIOS;
  for (const scenario of requested) {
    if (![...SCENARIOS, ...OPTIONAL_SCENARIOS].includes(scenario)) {
      throw new Error(`Unknown VS Code sandbox scenario: ${scenario}`);
    }
  }
  return requested;
}

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Node's socket boundary returns either an address object or a pipe name.
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not reserve a local sandbox port'));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

function quoteShellArgument(value) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function createFakeCliLauncher(root) {
  if (process.platform === 'win32') {
    const launcher = path.join(root, 'fake-opencode.cmd');
    await writeFile(launcher, `@"${process.execPath}" "${fakeCliPath}" %*\r\n`);
    return launcher;
  }

  const launcher = path.join(root, 'fake-opencode');
  await writeFile(
    launcher,
    `#!/bin/sh\nexec ${quoteShellArgument(process.execPath)} ${quoteShellArgument(fakeCliPath)} "$@"\n`,
    { mode: 0o755 }
  );
  return launcher;
}

function getScenarioSettings(scenario, port, command) {
  const common = {
    'security.workspace.trust.enabled': false,
    'telemetry.telemetryLevel': 'off',
    'update.mode': 'none',
    'workbench.startupEditor': 'none',
    'opencode.server.command': command,
    'opencode.server.mode': 'local',
  };
  if (scenario === 'remote-unreachable' || scenario === 'remote-healthy')
    return { ...common, 'opencode.server.mode': 'remote', 'opencode.server.port': port };
  if (scenario === 'single-chat-tab')
    return {
      ...common,
      'workbench.browser.openLocalhostLinks': false,
      'workbench.externalUriOpeners': { '*': 'workbench.integratedBrowser' },
    };
  return common;
}

function getScenarioFakeMode(scenario) {
  if (scenario === 'local-service-restart') return 'crash-once';
  if (scenario === 'event-stream-failure') return 'event-error';
  return 'healthy';
}

async function waitForServer(port, password, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${String(port)}/api/info`, {
        headers: { authorization },
        signal: AbortSignal.timeout(1000),
      });
      if (response.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`The sandbox OpenCode server on port ${String(port)} did not become ready`);
}

/**
 * Starts the server that VS Code attaches to. The fake local service exits once in the restart
 * scenario, and the runner starts it again like a service manager would.
 */
function startServer(kind, command, port, environment, restartOnce) {
  const args = ['serve', '--hostname', '127.0.0.1', '--port', String(port)];
  if (kind !== 'remote') args.splice(1, 0, '--service');
  let restarted = false;
  let stopped = false;
  let child;
  const spawnServer = () => {
    child =
      kind === 'real-service'
        ? spawn(command, args, { env: environment, stdio: 'ignore', windowsHide: true })
        : spawn(process.execPath, [fakeCliPath, ...args], {
            env: environment,
            stdio: 'ignore',
            windowsHide: true,
          });
    child.once('exit', () => {
      if (stopped || !restartOnce || restarted) return;
      restarted = true;
      setTimeout(() => {
        if (!stopped) spawnServer();
      }, 1000);
    });
  };
  spawnServer();
  return {
    stop() {
      stopped = true;
      child.kill();
    },
  };
}

function runCode(executable, args, env, launchDetails) {
  return new Promise((resolve, reject) => {
    const launchEnvironment = { ...env };
    // Integrated terminals can inherit this from VS Code itself. Leaving it
    // set makes the Electron application binary run as plain Node.
    delete launchEnvironment.ELECTRON_RUN_AS_NODE;
    const child = spawn(executable, args, {
      cwd: projectRoot,
      env: launchEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let output = '';
    const appendOutput = (chunk) => {
      output = `${output}${String(chunk)}`.slice(-100_000);
    };
    child.stdout.on('data', appendOutput);
    child.stderr.on('data', appendOutput);
    child.once('error', reject);
    void writeVscodeLaunchMetadata(launchDetails.metadataPath, {
      pid: child.pid,
      executable,
      profileRoot: launchDetails.profileRoot,
      userDataDir: launchDetails.userDataDir,
      extensionsDir: launchDetails.extensionsDir,
      workspace: launchDetails.workspace,
    }).catch((error) => {
      child.kill();
      reject(error);
    });
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }
      const outcome = signal ? `signal ${signal}` : `exit code ${String(code)}`;
      reject(new Error(`${executable} failed with ${outcome}\n${output.slice(-20_000)}`));
    });
  });
}

async function runScenario(scenario, vscodeExecutable) {
  // Keep this short: macOS limits local IPC socket paths to roughly 103 bytes.
  const root = await mkdtemp(path.join(os.tmpdir(), 'vr-'));
  let dataRoot = root;
  if (scenario === 'v2-first-run') {
    const parent = path.join(projectRoot, 'artifacts', 'ai-test-data');
    await mkdir(parent, { recursive: true });
    dataRoot = await mkdtemp(path.join(parent, 'vscode-v2-'));
  }
  const emptyWindow = scenario === 'empty-window-local-service-missing';
  const workspace = emptyWindow ? undefined : path.join(root, 'w');
  const userData = path.join(root, 'u');
  // the extension reads its executable path from user settings only, so every scenario configures the
  // sandbox profile rather than the workspace.
  const settingsDirectory = path.join(userData, 'User');
  const extensions = path.join(root, 'e');
  const launchFile = path.join(root, 'launches.log');
  let server;

  try {
    await mkdir(settingsDirectory, { recursive: true });
    if (workspace) await mkdir(workspace, { recursive: true });
    await mkdir(extensions);
    await mkdir(path.join(root, 'home'));
    let fileLinkRoot = '';
    let fileLinkTarget = '';
    if (scenario === 'file-link-open') {
      fileLinkRoot = path.join(root, 'project');
      fileLinkTarget = path.join(fileLinkRoot, 'src/webview/components/MarkdownRenderer.tsx');
      await mkdir(path.dirname(fileLinkTarget), { recursive: true });
      await writeFile(
        fileLinkTarget,
        `${Array.from({ length: 1_500 }, (_, index) => `// line ${String(index + 1)}`).join('\n')}\n`
      );
      await writeFile(path.join(workspace, 'MarkdownRenderer.tsx'), '// unrelated project file\n');
      await writeFile(path.join(workspace, 'DefinitelyMissing.ts'), '// unrelated namesake\n');
    }
    const port = await reservePort();
    const inspectPort = scenario === 'single-chat-tab' ? await reservePort() : undefined;
    const command =
      scenario === 'v2-first-run'
        ? process.env.OC_VSCODE_SANDBOX_V2_COMMAND
        : await createFakeCliLauncher(root);
    if (!command) throw new Error('Set OC_VSCODE_SANDBOX_V2_COMMAND to a released v2 binary');
    await access(command);
    const settings = getScenarioSettings(scenario, port, command);
    const password = randomBytes(24).toString('hex');
    const environment = { ...process.env };
    await isolateOpenCodeTestState(environment, root);
    Object.assign(environment, {
      XDG_DATA_HOME: path.join(dataRoot, 'data'),
      XDG_STATE_HOME: path.join(dataRoot, 'state'),
      XDG_CACHE_HOME: path.join(dataRoot, 'cache'),
      XDG_CONFIG_HOME: path.join(dataRoot, 'config'),
      OPENCODE_DB: path.join(dataRoot, 'opencode.db'),
      OPENCODE_PID: '',
      OC_VSCODE_SANDBOX_LAUNCH_FILE: launchFile,
      OC_VSCODE_SANDBOX_FAKE_MODE: getScenarioFakeMode(scenario),
      OC_VSCODE_SANDBOX_FAKE_VERSION: '2.1.15',
    });
    if (scenario === 'v2-first-run') {
      for (const key of Object.keys(environment)) {
        if (/^OPENCODE_|_API_KEY$|_TOKEN$|^AWS_|^AZURE_|^GOOGLE_|^ANTHROPIC_/.test(key))
          delete environment[key];
      }
      environment.OPENCODE_DB = path.join(dataRoot, 'opencode.db');
      environment.OPENCODE_TEST_HOME = path.join(root, 'home');
      environment.OPENCODE_CONFIG = path.join(dataRoot, 'opencode.json');
      await writeFile(environment.OPENCODE_CONFIG, JSON.stringify({ enabled_providers: [] }));
      const { stdout } = await promisify(execFile)(command, ['--version'], {
        env: environment,
        timeout: 10_000,
        windowsHide: true,
      });
      const version = /^(?:opencode\s+v?)?(2\.\d+\.\d+(?:-[\w.-]+)?)\s*$/.exec(stdout.trim())?.[1];
      if (!version) throw new Error(`Expected a released v2 executable, got ${stdout.trim()}`);
      environment.OC_VSCODE_SANDBOX_V2_VERSION = version;
      // The real service reads its password from its configuration directory.
      await mkdir(path.join(environment.XDG_CONFIG_HOME, 'opencode'), { recursive: true });
      await writeFile(
        path.join(environment.XDG_CONFIG_HOME, 'opencode', 'service.json'),
        JSON.stringify({ password }),
        { mode: 0o600 }
      );
    }
    await writeFile(
      path.join(settingsDirectory, 'settings.json'),
      `${JSON.stringify(settings, null, 2)}\n`
    );

    const serverKind = getScenarioServer(scenario);
    if (serverKind) {
      server = startServer(
        serverKind,
        command,
        port,
        { ...environment, OPENCODE_SERVER_PASSWORD: password },
        scenario === 'local-service-restart'
      );
      await waitForServer(port, password);
    }

    const editorEnvironment = {
      ...environment,
      OC_VSCODE_SANDBOX_PORT: String(port),
      OC_VSCODE_SANDBOX_INSPECT_PORT: inspectPort?.toString(),
      OC_VSCODE_SANDBOX_SCENARIO: scenario,
      OC_VSCODE_SANDBOX_FILE_LINK_ROOT: fileLinkRoot,
      OC_VSCODE_SANDBOX_FILE_LINK_TARGET: fileLinkTarget,
    };
    // Only the remote server takes its credentials from the editor environment.
    if (serverKind === 'remote') editorEnvironment.OPENCODE_SERVER_PASSWORD = password;

    process.stdout.write(`\nRunning VS Code sandbox scenario: ${scenario}\n`);
    await runCode(
      vscodeExecutable,
      [
        '--no-sandbox',
        '--disable-gpu-sandbox',
        // Each scenario uses a throwaway user data directory, so the OS keychain
        // has no encryption key for it. Without these flags macOS shows a modal
        // "Keychain Not Found" dialog that blocks the extension host forever.
        '--password-store=basic',
        '--use-mock-keychain',
        '--disable-updates',
        '--disable-extensions',
        '--disable-workspace-trust',
        '--no-cached-data',
        '--skip-welcome',
        '--skip-release-notes',
        ...(inspectPort ? [`--remote-debugging-port=${inspectPort}`] : []),
        `--user-data-dir=${userData}`,
        `--extensions-dir=${extensions}`,
        `--extensionDevelopmentPath=${projectRoot}`,
        `--extensionTestsPath=${suitePath}`,
        ...(workspace ? [workspace] : []),
      ],
      editorEnvironment,
      {
        metadataPath: path.join(root, 'launch.json'),
        profileRoot: root,
        userDataDir: userData,
        extensionsDir: extensions,
        workspace,
      }
    );
    process.stdout.write(`VS Code sandbox scenario passed: ${scenario}\n`);
    if (scenario === 'v2-first-run')
      await writeFile(
        path.join(dataRoot, 'result.json'),
        JSON.stringify(
          { scenario, passed: true, command, database: path.join(dataRoot, 'opencode.db') },
          null,
          2
        )
      );
  } finally {
    server?.stop();
    if (keepSandboxes) process.stdout.write(`Kept VS Code sandbox: ${root}\n`);
    else await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const scenarios = selectScenarios(process.argv.slice(2));
const vscodeExecutable = await resolveVscodeExecutable('Code, Code.exe, or the Linux code binary');
const failures = [];
for (const scenario of scenarios) {
  try {
    await runScenario(scenario, vscodeExecutable);
  } catch (error) {
    failures.push({ scenario, error });
    process.stderr.write(
      `VS Code sandbox scenario failed: ${scenario}: ${error instanceof Error ? error.message : String(error)}\n`
    );
  }
}

if (failures.length > 0) {
  process.exitCode = 1;
} else {
  process.stdout.write(`\n${String(scenarios.length)} VS Code sandbox scenarios passed.\n`);
}
