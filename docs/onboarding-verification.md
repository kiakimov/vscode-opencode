# Onboarding Verification

This guide covers first-run and recovery testing across the real VS Code Extension Host, the
browser webview harness, unit tests, and Windows CI.

## VS Code Sandbox

Run the complete disposable Extension Host matrix:

```sh
npm run test:vscode-sandbox
```

The runner builds the extension, launches each scenario in a separate VS Code window with isolated user
data, extensions, workspace settings, and global state, and removes the sandbox afterward. It uses
a fake OpenCode CLI/server and does not modify or stop the user's installed OpenCode CLI or service.

The extension never starts OpenCode, so the runner starts the server before VS Code. For local-mode
scenarios it starts the fake CLI with `serve --service`, which registers a local service in the
isolated state directory. For `remote-healthy` it starts a plain `serve` on the configured port.
The `*-missing` and `remote-unreachable` scenarios start no server. In `local-service-restart`,
the fake service exits once and the runner starts it again after one second, like a service manager.

Run one or more scenarios by name:

```sh
npm run test:vscode-sandbox -- local-service-missing
npm run test:vscode-sandbox -- remote-unreachable remote-healthy
node scripts/vscode-sandbox/run.mjs --list
```

Set `OC_VSCODE_VSCODE_EXECUTABLE` to select another VS Code-compatible application binary. This must
be the GUI test executable (`Code`, `Code.exe`, or the Linux `code` binary), not the `code` command
management shim on macOS. Set `OC_VSCODE_KEEP_VSCODE_SANDBOX=1` to retain generated profiles for
inspection.

The Extension Host matrix covers:

| Scenario | Simulated condition | Expected outcome |
| --- | --- | --- |
| `local-service-missing` | Local mode with no registered OpenCode service | Reports `No verified local OpenCode V2 service` with an unhealthy connection |
| `empty-window-local-service-missing` | Same missing service in a window with no folder open | Activates without a workspace folder and reports the same error |
| `remote-unreachable` | Remote mode with nothing listening on the configured port | Reports `No OpenCode V2 server at http://127.0.0.1:<port>` |
| `remote-healthy` | Remote mode with a healthy server on the configured port | Shows **Remote server**, passes health, and connects the event stream |
| `local-service-restart` | The local service stops once and registers again | Reattaches without user action and returns to a healthy event stream |
| `event-stream-failure` | Health remains available but the global event endpoint fails | Keeps the server usable while reporting a degraded event stream |
| `file-link-open` | Healthy server; file links name a directory outside the workspace whose matching file exists only in a nested subdirectory, and the workspace holds unrelated namesakes | Opens the unique nested file at the requested line and reports a missing file as unavailable |
| `healthy-first-run` | Compatible CLI and registered local service | Shows **Local OpenCode service**, passes health, and connects the event stream |

`--list` also shows two optional scenarios that are not part of the default matrix:

- `v2-first-run` starts a released v2 binary as the local service. It requires
  `OC_VSCODE_SANDBOX_V2_COMMAND`; see [OpenCode v2 Support](opencode-v2-support.md).
- `single-chat-tab` checks the pinned single chat tab in the editor.

The assertions use the `OpenCode: About` diagnostics from the real extension host. Webview DOM and
action assertions remain in Playwright because VS Code's stable extension API does not expose a
webview's DOM to Extension Host tests.

## Webview Recovery States

Run the browser-level recovery suite:

```sh
npm run test:e2e -- e2e/tests/error-states.spec.ts e2e/tests/server-status.spec.ts e2e/tests/transport.spec.ts
```

This verifies the connection error with its Reconnect, Open Settings, and Show Output actions,
provider setup, startup races, recovery while the transcript stays visible, and degraded
event-stream UI and actions.

## Host Policy Tests

Run the cross-platform process and lifecycle policy tests:

```sh
npm run test -- src/extension/extension.test.ts src/extension/open-code-transport.test.ts src/extension/server-connection-admission.test.ts src/extension/server-connection-monitor.test.ts src/extension/util/server-path.test.ts src/extension/util/server-launch.test.ts src/extension/vscode-install.test.ts src/shared/opencode-install.test.ts src/webview/components/ServerStatus.test.ts
```

The same process suite runs on `windows-latest` in CI. Windows-specific coverage includes `Path`
casing, npm/pnpm/Yarn/Volta/Bun locations, `.cmd` and `.bat` quoting, missing shims, process-tree
termination, and VSIX installation through `code.cmd`.

Windows CI runs unit and host-policy tests, builds, and packages the VSIX on the Node version pinned in `package.json`. A
manually dispatched workflow (`windows-vscode-smoke.yml`) also launches the real VS Code application
on `windows-latest` for selected sandbox scenarios. Failed sandbox runs upload their isolated
profiles as a `windows-vscode-sandbox-*` artifact.

## Windows Host Placement

Verify native Windows and VS Code WSL separately. They are different extension hosts and must not
share an assumed CLI installation.

1. Open a normal local folder in VS Code on Windows. Download the standalone v2 CLI from the
   [install page](https://opencode.ai/v2/docs/) and set its path in `opencode.server.command`. Run
   `opencode service start` in a Windows terminal, open the extension, and run `OpenCode: About`. Confirm
   `Platform` is `win32`, **Connection** is **Local OpenCode service**, the resolved binary is a
   Windows path, and OpenCode data appears under `%USERPROFILE%\.local\share\opencode`.
2. Open a folder in a VS Code WSL window. Install OpenCode inside that distribution, run
   `opencode service start` there, open the extension, and run `OpenCode: About`. Confirm `Platform` is
   `linux`, the resolved binary is a Linux path, and data appears under `~/.local/share/opencode`
   in the distribution.
3. Confirm a service started on Windows does not satisfy the WSL host and a service started in WSL
   does not satisfy the native host. `opencode.server.command` must also name a path that exists on the
   active extension host.

Verify first run with a supported OpenCode V2 executable. Start the extension before the service, confirm the
error tells you to run `opencode service start`, then start the service and confirm the extension reattaches.
Check that a public model can open chat without credentials and cancelling sign-in returns to the
service choices.

## Native Windows Checks

- Stop the local service, update OpenCode, and start the service again with `opencode service start`.
  Confirm the extension reattaches without a reload and About shows the new version.
- Start a remote server in another Windows account or behind a port forward. Confirm the extension asks for
  consent before it loads sessions, and that dismissal leaves the server untouched.
- With an empty Git index, generate a commit message from a tracked unstaged change plus an untracked
  file. Confirm the tracked diff is present in the helper evidence while the untracked path is marked
  `content unavailable` and its contents are absent.
- Run the focused Antigravity discovery tests. They cover PowerShell CIM process output,
  `Get-NetTCPConnection` port output, malformed data, and command failures:

```sh
npm run test -- src/extension/provider-limits/adapters/antigravity.discovery.test.ts
```

## Manual Checks

Use the `OpenCode: Extension Development Host` launch configuration for exploratory testing. For a
true first install, prefer the sandbox runner because reinstalling into a normal VS Code profile
preserves extension global state.

Before release, manually inspect situations that are not deterministic on every development host:

- Workspace Trust denial and enabling trust afterward.
- Remote SSH, Dev Container, and WSL hosts, where the workspace-side CLI, PATH, and service differ locally.
- Proxy, TLS interception, DNS failure, offline mode, and authentication expiry.
- Read-only home/config directories, executable permission errors, and full disks.
- Sleep/wake, network changes, service restarts and crashes, and multiple VS Code windows attached to one service.
- A stale local service registration whose PID no longer listens, and a remote port that another process takes.
- OpenCode versions newer than the extension's tested version and malformed version output.
- No providers, provider API failure, provider login cancellation, and invalid provider credentials.
- Embedded API-key and OAuth connection, code-based and automatic OAuth completion, provider disconnection, terminal fallbacks, and provider-catalog load failure.
- Expired or revoked provider credentials, targeted reauthentication from both a failed response and the Models view, and authentication-only refresh while another agent is running.
- Corrupt `opencode.json`, and an unsupported or non-OpenCode process on the configured port.
