# OpenCode version bumps

The extension supports OpenCode V2 only.

1. Check `npm view @opencode/client version` and `npm view @opencode/cli version`.
2. From the OpenCode root, prepare a current, clean upstream checkout at `../opencode`. If it does not exist, run `git clone https://github.com/anomalyco/opencode.git ../opencode`. If it exists, verify it is clean with `git -C ../opencode status --short`, then update it with `git -C ../opencode pull --ff-only`. Do not discard unrelated changes from a dirty checkout.
3. Review the complete upstream release diff in `../opencode` before editing the extension. Find the release commits with `git -C ../opencode log --all --grep='v<version>'`, then compare the previous and target release commits with `git -C ../opencode diff <previous-commit> <target-commit>`.
4. Pay particular attention to public HTTP routes, v2 `/api/event` SSE names and payloads, generated client/SDK/OpenAPI changes, protocol/schema types, configuration behavior, provider/model metadata, permissions/questions, session/message/part shapes, and `serve`/upgrade CLI behavior. Cross-check affected surfaces against `src/shared/opencode-types.ts`, `src/shared/protocol.ts`, `src/extension/open-code-transport.ts`, the v2 adapter modules, and request paths under `src/extension`.
5. Separate required compatibility work from optional parity work. App, desktop, TUI, localization, and styling changes usually do not require the extension changes unless they reveal behavior the extension intentionally mirrors.
6. Update the dependency and lockfile with `npm install @opencode/client@^<version>`. Do not hand-edit the lockfile.
7. Keep `MINIMUM_SUPPORTED_OPENCODE_V2_VERSION` and `MINIMUM_SUPPORTED_OPENCODE_VERSION` unchanged unless the extension starts relying on an API introduced after that family's floor. The client and SDK dependencies record tested versions, not runtime support caps or automatic-update limits.
8. Run `npm run test:compatibility:adapters` against both the minimum and tested V2 releases.
9. Run `npm run test -- src/shared/opencode-compatibility.test.ts` for the manifest and report validation rules. Check the generated adapter report separately.
10. Update user-facing tested-version references in `README.md`, `docs/usage.md`, and the current implementation notes in `docs/opencode-v2-support.md`. Search the repository for the previous version; preserve explicitly historical observations and lower-bound fixtures.
11. If the upstream diff changes a consumed contract, implement the smallest required adaptation and add targeted tests. Otherwise, do not churn local compatibility types merely to match SDK declarations that the extension does not consume.
12. Finish with `npm run lint:check`, `npm run typecheck`, the focused compatibility test, and `npm run build`. Report compatibility check counts and any advisory caveats separately from required failures.

## V2 releases


Run `npm run test:compatibility:adapters` after changing the adapter, a support floor, or the v2 dependency. It checks the actual published binaries and records observed versions. Use the served OpenAPI document and released package contracts when upstream `dev` or the documentation differs from the release. V2.0.6 added `/api/info` and `/api/location/reload`. The health fallback to `/api/status` still identifies older servers such as v2.0.5 so the extension can report the version without stopping the process.

The runner's per-version manifest allows only that pinned CLI's install script,
which npm 12 requires to replace the executable placeholder. Missing platform
packages still block verification. Do not substitute an older binary under the
target version or count another architecture as native-platform coverage.

The optional real-editor startup check is `OC_VSCODE_SANDBOX_V2_COMMAND=/absolute/path/to/opencode node scripts/vscode-sandbox/run.mjs v2-first-run`. It reads the expected version from the selected binary's `--version` output, so changing the tested v2 release needs no script update.
