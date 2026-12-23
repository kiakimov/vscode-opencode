# OpenCode compatibility testing

## OpenCode V2 adapter tests

```sh
npm run test:compatibility:adapters
```

The matrix installs the declared V2 minimum and the version of the client dependency. It exercises the transport, adapter, and process manager with isolated servers. A local deterministic provider tests streaming and tools without external model credentials. To test explicit releases, run `npm run test:compatibility:adapters -- 2.5.1 2.6.1`.

CLI installations and the verification report live under `artifacts/opencode-adapters/`. Fixture servers use separate databases, configuration, and state directories under `artifacts/ai-test-data/`.

Fixtures retain cleanup ownership across simulated editor reloads and stop the actual listener and launch tree, not only the CLI wrapper. Cleanup attempts every resource even when disposal or evidence writes fail. Each adapter run also checks its unique CLI installation for surviving servers and tool descendants after normal completion, failure, timeout, output-limit failure, or SIGINT/SIGTERM interruption. The guard rechecks process birth and command before signalling, escalates when needed, and verifies no scoped server remains. Recovered PIDs are recorded as `recoveredProcesses` in `verified.json`; any recovered process or cleanup error fails that version even when its assertions passed. Cleanup never targets the normal OpenCode installation or another run's CLI directory.

To test an existing binary directly:

```sh
OC_VSCODE_OPENCODE_TEST_BINARY=/absolute/path/to/opencode npm run test -- src/extension/opencode-v2.integration.test.ts src/extension/opencode-startup.integration.test.ts
```

## Real-editor v2 chat check

```sh
OC_VSCODE_OPENCODE_TEST_BINARY=/absolute/path/to/opencode2 npm run test:compatibility:ui
```

This launches a fresh VS Code development window and drives the actual OpenCode composer. It verifies a visible streamed reply, a visible failure before an assistant turn starts, an HTTP 401 with a Re-authenticate action, a subsequent reply from a working provider, reopening the transcript, and a complete window reload. Internal agent/model records must not become user bubbles.

The fixture uses local deterministic model endpoints and verifies that the server PID owns its separate database under `artifacts/ai-test-data/` before sending prompts. It deletes the sessions it created, checks cleanup, and closes its editor. Screenshots, native events, and the result are retained in the fixture directory. This command requires VS Code and POSIX `lsof`; use `OC_VSCODE_VSCODE_EXECUTABLE` to override the default macOS executable path.
