# OpenCode V2 support

The extension requires OpenCode V2, starting at 2.6.5. The tested version is 2.6.7.

See the [usage guide](usage.md#choose-and-update-opencode) for installation and updates.

Since 2.0.0, the extension never starts, stops, updates, or restarts OpenCode, and it talks to OpenCode only through the HTTP API. `local` mode attaches to the user's registered OpenCode V2 service, and `remote` mode attaches to a loopback port. Compatibility reviews below that mention managed `serve` or upgrade arguments, launch ownership, runtime config injection, or database reads describe the managed mode and local-database features that 2.0.0 removed.

## Implementation and verification

- `src/extension/opencode-connection.ts` accepts only V2 version strings and removes startup credentials before logging, including credentials split across process-output chunks.
- `open-code-process.ts` reads the registered local service (`$XDG_STATE_HOME/opencode/service.json`), verifies its loopback URL, password, listener account, and PID, and keeps its credentials bound to that URL. It also resolves the local CLI for version checks and terminal actions.
- `open-code-transport.ts` authenticates health, REST, and SSE requests and selects the adapter from validated server responses.
- `opencode/v2/adapter.ts`, `opencode/v2/projection.ts`, and `opencode/v2/events.ts` translate requests, transcript records, catalogs, permissions, forms, and events into the existing OpenCode contracts.
- `opencode/v2/session-state.ts` persists the extension's session metadata, prompt delivery and follow-up titles, and legacy timestamp overrides under `~/Library/Application Support/OpenCode for VS Code/opencode-v2/` on macOS, `%LOCALAPPDATA%\OpenCode for VS Code\opencode-v2\` on Windows, and `$XDG_STATE_HOME/opencode-vscode/opencode-v2/` (default `~/.local/state`) on Linux. Native metadata updates are available from 2.0.15, but the extension still uses local metadata annotations. Archive changes use the native API when the server advertises its archive field; older servers retain local archive annotations.
- The extension preserves existing configuration keys accepted by the supported server.

Session-info statistics, step files, and the session catalog come from the OpenCode API.
The extension does not read the OpenCode SQLite database.

Annotation updates and deletions share a per-session queue within each store instance. A failed
update does not block later deletion. Cancelled updates check their signal before reading, after
reading, and before replacing the annotation file, so cancellation while queued or preparing a write
does not commit that update.

`npm run test:compatibility:adapters` tests the supported floor and tested release in isolated directories.

Fresh VS Code sandbox windows passed `v2-first-run` and the existing `healthy-first-run` scenario. These editor checks verify activation, local service attachment, health, and event-stream connection. `test:compatibility:ui` additionally exercises the actual composer, successful replies, pre-turn failures, HTTP 401 handling, recovery through a working provider, and reopening history. Full visual streaming performance remains a separate verification task.

V2 control records such as agent/model selection are excluded from the transcript while their selection context is preserved. A failed execution that never created an assistant turn gets a stable error row derived from the native failure record. Live errors retain the server's diagnostic message; reopened history without that live detail still shows the recorded failure. This prevents a provider authorization error from appearing as a silently unanswered prompt.

Run the v2 editor check after building:

```sh
OC_VSCODE_SANDBOX_V2_COMMAND=/absolute/path/to/opencode2 node scripts/vscode-sandbox/run.mjs v2-first-run
```

The editor profile is disposable, and its OpenCode database is isolated under `artifacts/ai-test-data/`.

OpenCode V2 does not expose session sharing or arbitrary message deletion. Inline edits use staged revert and commit.

### Stopping background processes

On OpenCode 2.4.0 and later, **Stop process** checks shell ownership, finds the running
job with the same session and shell IDs, and calls `POST /api/experimental/job/{id}/cancel`.
This works for services too. It leaves other jobs and the session itself running.
OpenCode 2.5.1 can wake the agent with a `cancelled` shell result. The extension's session
instructions tell the agent to leave the process stopped unless the user asks otherwise.

Older servers, missing job routes (404), and shells without a running job use
`DELETE /api/shell/{id}`. This can produce a `Shell.NotFoundError` notice, which the
instructions also cover. Other job lookup or cancellation errors surface in the dialog.

**Stop** on a session waiting for background work includes descendant jobs, skips
services, and interrupts the session after cancelling its work.

### Persistent shells and job progress

A shell job with `persistent: true` is a service: the model marked it as used after
the task ends. The extension saves this as an automatic choice, so the background
judge does not review it, **Stop** leaves it running, and the process list shows it
as a service. An explicit **Wait for completion** choice still wins. OpenCode sends the
marker only with its `subagent_join` flag on.

A running job's `progress` shows beside the waiting row as its percent done, step,
and time left, such as `40% · Rendering · about 3 min left`. `experimental.job.updated`
events republish the status when the label changes. In 2.6.7 only video generation
reports progress.

### Background-job reconciliation

On v2.2.6+, status snapshots use `/api/experimental/job` for shell, subagent,
and image jobs. The server-wide list includes descendant-owned jobs; the extension loads
their native ancestry once per snapshot and scopes each owner and ancestor to
the requested workspace. Running jobs and completed/error results still awaiting
consumption keep idle sessions waiting. Cancelled jobs and shells marked as
services do not. Active model execution remains busy, not background-waiting.

Older or unidentified servers retain shell-based tracking. A missing job route
also falls back until reconnection or a version change; other errors surface
without clearing pending work. Snapshot ordering, live shell events, interruption,
reset, and the existing completion-handoff window remain guarded. This changes
status tracking, not the available cancellation APIs or permission handling.

### Configuration discovery and provider connection lifecycle

Project configuration reads now follow v2's documented discovery order through the filesystem
root, followed by `.opencode` files from farthest to nearest. When an inherited `.opencode`
config would override a direct local edit, the extension writes the override inside the workspace's
`.opencode` directory. New model-routing overrides retain the inherited native `agents` format.
Released server fixtures verify
the ancestor and `.opencode` precedence described in the [v2 configuration guide](https://opencode.ai/v2/docs/config).

Provider dialogs cancel pending authentication on unmount, reject duplicate
submissions, and prevent a cancelled request from re-enabling controls for a newer request.

Provider forms preserve visible scalar defaults and text placeholders. Boolean fields use Yes/No
choices; the adapter converts their answers and numeric answers from the dialog's strings into native
v2 values before evaluating hidden-field conditions. Both OAuth and API-key connections submit hidden
defaults. Invalid boolean, non-finite numeric, and fractional integer inputs fail before authentication
starts. Regression tests cover both connection paths, false and zero values, and default initialization
in the dialog.

OAuth authorization responses retain their attempt IDs through the dialog and completion request.
Pending attempts are checked against their provider and workspace, so overlapping connections in
separate chat views cannot complete or remove each other's attempts. Legacy callbacks without an
attempt ID are accepted only when there is one matching pending attempt.

Provider and MCP auth responses preserve the optional native `paste: true`
capability without changing automatic attempts into code-only attempts. Older servers omit the field
and keep their existing behavior. A pasted redirect URL travels unchanged through
the callback's `code` field; the server still validates it and attempt status still
acknowledges completion. With this capability, the provider dialog exposes a browser redirect-URL
input alongside automatic completion. Its submission-only callback acknowledges the paste without
polling or cancelling the native attempt, including after a rejected or aborted submission. The
original callback still owns completion and cancellation. MCP opens its fallback field with
redirect-URL wording; older responses retain the authorization-code wording.

Hidden provider fields retain their defaults and conditions in the dialog's form definition without
rendering controls. Visible fields can depend on those defaults, including conditional hidden fields.
Removing model-routing overrides from mixed-format files targets the original `small_model`, `agent`,
or `agents` property instead of inferring its location from unrelated native settings.

### Workspace path compatibility

Directory headers use URI encoding to match server
header decoding. Raw Unicode and embedded newlines previously caused Fetch to reject the
request before it reached OpenCode. Encoding also preserves literal percent escapes in headers.

V2 location queries retain normal URL encoding.
The released-server adapter tests cover exact workspace resolution for Japanese text, emoji,
and literal percent escapes. Unit tests also cover header construction with embedded newlines
and preservation of Windows separators and casing.

### Auxiliary usage reporting

Usage reports include native `session.usage.recorded.1`
records from each V2 session log. `generate` covers side questions
and any cache warming from earlier OpenCode releases that remains in history; title
and compaction records are included separately. The event
timestamp controls date windows independently of the unchanged session update time.
Only the owning session's events contribute, without counting step events twice.

Default published V2 servers do not persist event rows. Reports also reconcile
native cumulative counters against messages and retained events. The remainder
is undated and has unknown source, model, and request count; it can include side
questions, warming, and other usage no longer represented in history. It appears
separately from dated windows and contributes to All time.

The backend records no provider/model identity for these events. Markdown labels
them Unattributed. Prompt and assistant-duration totals do not increase.
Reports read bounded finite logs through the API, bypass timestamp-only usage caching,
and warn if auxiliary coverage cannot be read completely.

The CSV export, cleanup archives, and local-database reports were removed in 2.0.0.
The following verification records their earlier state. Verification passed 292 focused usage, CSV, migration-timing, cleanup, and
transcript-archive tests. The published v2.2.7 fixture also passed a real
side-question plus keep-alive generation check: no assistant messages were added,
26 tokens and $0.000088 were retained in CSV from native counters, and the API-only
Markdown report showed the same undated token total. The check uses an isolated
database and deterministic local provider, not a live account. Retained-event
fixtures cover exact dates, sources, archive round trips, and reconciliation
without duplicate counting. Older archives remain read-only, and malformed usage
blocks archival rather than authorizing deletion with incomplete statistics.

`npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass. Suggestion diagnostics
are zero. Evidence uses the `artifacts/auxiliary-usage-` prefix. This targeted
published-server check does not rerun or clear the startup failures recorded below.

The full `npm run test` run passed 12,181 Vitest tests with 58 skipped, plus 284
script tests with three skipped. There were no failures. Evidence is
`artifacts/auxiliary-usage-all-tests.log`.

### V2 minimum raised to 2.0.6

Global provider configuration refresh calls `POST /api/location/reload`, first
available in v2.0.6. V2.0.5 could not reload that configuration on an attached
server.

The focused v2.0.6 check changed a provider name in isolated global configuration
and verified that OpenCode served the new name after the extension requested a reload,
with the same server PID. This check is separate from the stream-timeout test,
which still requires v2.0.20.

The macOS ARM64 run passed all 164 applicable checks with no recovered server
processes. Logs are in `artifacts/opencode-2.0.6-floor-adapters.log` and
`artifacts/opencode-2.0.6-global-config-reload.log`.

### 2.6.7 compatibility review

Between `v2.5.1` and `v2.6.7`, OpenCode grows from 171 to 174 HTTP paths. It
removes the experimental secrets endpoint and the `env_secret.updated` event,
which the extension does not use. It adds session assets behind the
`session_asset` flag, speech and transcription generation, a scratch location,
and `PATCH` for automations. The session, message, permission, and form schemas
the extension reads are unchanged. Assistant messages and step events gain an
optional `credentialID`, and jobs gain optional `progress` and `persistent`
fields. The extension ignores them.

Two changes affect the extension, and the support floor moves to 2.6.5 for them:

- From 2.6.0, `POST /api/session/{id}/generate` accepts `files` and `skills`.
  Side questions send composer files, line ranges, images, and PDFs as `files`.
  OpenCode reads `file:` URIs itself and limits them with `start` and `end`.
  Skills named as `$[skill]` in the question or in earlier side questions go as
  `skills`.
- From 2.6.5, `interrupt?resume=true` rings a doorbell that also runs queued
  prompts after the resumed steering. Before 2.6.5, queued prompts stayed parked.
  OpenCode has no steering-only wake, so **Resume steering** accepts the new
  behavior. See [session stall recovery](session-stall-recovery.md).

With the 2.6.5 floor, the adapter no longer checks for older releases before it
uses background jobs, job cancellation, native model catalogs, or the editor MCP
endpoint. It also no longer adds models from configuration files to the native
catalog, and **Redo** clears a revert without moving a parked fork notice.

Other 2.6 changes the extension adopts:

- From 2.6.4, a job cancellation notice wakes its session. **Stop** cancels
  background jobs with `quiet=true`, so the agent does not start another turn
  before the interrupt. **Stop process** keeps the notice, so the agent learns
  that the process is gone.
- From 2.6.5, OpenCode continues on its own after an empty model response, as it
  already did after the output token limit. The transcript labels these
  continuations. An `empty-response` or `output-limit` failure after two
  continuations shows what to do next instead of the retry count.
- Cross-session tools let an agent prompt another local conversation. The prompt
  carries `metadata.sessionOrigin.sessionID`, and its message shows **From
  conversation** with a link to the sender. OpenCode plans to rename the key to
  `metadata.origin`.
- From 2.6.4, the server compresses `/api/event` with gzip when the client accepts
  it. Node fetch accepts gzip and decompresses each event as it arrives.
- A permission request pending while a location shuts down is rejected with
  "Permission request cancelled because the location shut down." The extension
  removes the request and does not count it as a user decision.
- A question asked inside Code Mode links to the parent `execute` call, so it
  appears in the Code Mode card.
- A message attachment whose stored media is gone reads as a text file that
  names the lost media, such as `[media unavailable: shot.png (image/png)]`.
- `experimental.defaultVariant` names the provider's effort for a model. The
  reasoning menu shows it beside **Default**, such as **Default (Medium)**.
- Assistant messages can carry the `credentialID` of the sign-in that served them.
  When the provider has several sign-ins, the session list names that account with
  the connection labels from `/api/integration`. This feature does not read
  `/api/credential`, which returns secrets. A response without `credentialID` names
  no account.
- `needs_auth` on a sign-in other than the first, which OpenCode uses, does not mark
  the provider.
- `needs_auth` status on an integration (`experimental.status`) or on its first
  connection marks the provider **Reconnect** in the Models view with OpenCode's
  message and a **Sign in** link when it gives a URL. An OAuth attempt's `notice`
  shows in the connection dialog while you sign in.

### 2.5.1 compatibility review

The `v2.5.1` tag keeps all 170 HTTP paths from `v2.5.0` and adds an experimental
secrets endpoint and an `env_secret.updated` event. Existing session, message,
permission, and form schemas are unchanged. The config patch accepts more
agent keys, and provider and model metadata gained optional experimental fields.
The extension displays the new `interrupted` status for nested Code Mode calls using
its existing stopped-tool styling. On revert commit, the extension already reloads
message history from the server.

### 2.5.0 compatibility review

The `v2.5.0` tag keeps all 168 HTTP paths from `v2.4.6` and adds two experimental
MCP App endpoints. The session, event, permission, and form schemas the extension reads
are unchanged. Code Mode can attach metadata to individual tool calls, and still
reports file changes in `metadata.files`, where the extension reads them.

### 2.4.6 compatibility review

Between the `v2.4.5` and `v2.4.6` tags (`891bb1ba27` to `9f37636147`), OpenCode
kept all 166 HTTP paths and added two experimental endpoints for inspecting a
session's context. The changes to artifact providers, remote pairing, and the
removal of `Model.Info.experimental.speed` do not affect requests or fields the extension
uses. The session, message, permission, form, and event schemas the extension consumes
are unchanged.

### 2.4.5 compatibility review

With the experimental `full_codemode` flag enabled, OpenCode emits
`session.tool.durable` when it saves the data needed to resume a tool call.
The extension counts the event in the session sequence without changing the tool row.
Running-tool history also omits the server's resume data. A unit test covers
the event projection; the published-server matrix did not exercise it live.

History can now return text before its matching stream event arrives. The extension
tracks how much of the displayed part the stream has delivered, so late deltas
don't duplicate the history text and later repetitions still append.

### 2.4.4 compatibility review

From `4e517ca498` to `5b84793fac`, OpenCode added managed policies for manual approval
and saving permission rules. The extension now leaves requests marked `metadata.required: true`
for the user in every mode. A v2 request without `save` patterns no longer offers a
standing approval. OpenCode also stopped implicitly unarchiving sessions on prompt
and changed the experimental blob API, which the extension does not call.

All 763 focused adapter and permission tests passed. Lint, formatting, the TypeScript
suggestion check, and the build passed. The main typecheck reported 12 nullability
errors in `src/webview/components/MarkdownRenderer.tsx`; the same errors reproduced
on clean OpenCode commit `0959fa3e` with the previous lockfile.

### 2.4.3 compatibility review

From `fc31a48531` to `4e517ca498`, OpenCode kept every HTTP path and added seven
experimental paths for spaces, feature flags, and browser tunnels. The extension does not
read the changed experimental machine-status response or subscribe to space events.
It recognizes `server.connected` by event type, so the new `data.stream` field
needs no adapter change. Filesystem, PTY, and session shell routes can now return
a typed 503 when the service is unavailable. Their success responses are unchanged.
In Markdown agent definitions, `name` in frontmatter now overrides the filename.

The published-server matrix recorded 165 passed and 67 skipped, including 56
passed on 2.4.3. The first run exposed a fixture issue on
both v2 versions: its 60 ms reply was shorter than the 100 ms minimum for a
generation-speed estimate. Only the cold-reconnect case now streams a longer
reply interval; the production threshold and test assertions are unchanged.

### 2.4.2 compatibility review

The matrix passed all 164 applicable checks, with 68 family/platform skips and no
recovered processes. The first run failed one v2.4.2 case because the integration
test's `vscode` mock lacked `workspace.getConfiguration`, which the usage report has
read since `abc0e693`. The mock now returns defaults. All five compatibility-summary
tests pass afterward. `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass. Evidence is
`artifacts/opencode-2.4.2-adapters.log`, `artifacts/opencode-adapters/run-GOFUCq/`,
and `artifacts/opencode-2.4.2-build.log`. Real-editor visuals, native Windows, and
Docker image builds are outside this bump's verification.

### 2.4.1 compatibility review

The matrix passed all 162 applicable checks, with 66 family/platform skips and no
leaked or recovered processes. All five compatibility-summary tests pass afterward.
The 1,617 focused v2 adapter, transport, REST proxy, and shared tests pass, with the
47 published-server integration cases covered by the matrix. `npm run lint:check`,
`npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` pass.
Evidence is `artifacts/opencode-2.4.1-adapters.log`,
`artifacts/opencode-adapters/run-R4vIiV/`, and the other `artifacts/opencode-2.4.1-`
logs. Real-editor visuals, native Windows, and Docker image builds are outside this
bump's verification.

### 2.4.0 compatibility review

The new native `video` job kind required validation and waiting-status support.
The extension now accepts its output path, prefers its native title, and preserves
descendant ownership and completion/error notification handoff. Cancelled jobs
remain settled. Subagent notifications now use
`<background-result kind="subagent">` instead of `<subagent>`. The extension recognizes
both envelopes for pending child work and strips both from displayed result text,
while retaining native metadata as the sole source of child attribution. Shell
notices use the new wrapper too; their command, completion/failure label, and
output remain visible without the XML envelope. Fourteen regression cases failed
before these fixes.

Session Stop now uses the new `experimental.job.cancel` route on 2.4.0 and later; see
the background-process notes above. The new `experimental.job.updated` SSE event is ephemeral; the existing snapshot
reconciliation remains valid without subscribing to it. Code Mode file changes
use the existing `metadata.files` contract. Assistant part rows are now the default;
the extension's existing local-summary API fallback already handles them.

Other changes remain server-owned: automations are enabled by default and use the
top-level `automations` setting, replacing `experimental.automations` and
`experimental.schedules`; scheduled shell actions and MCP push events are added.
Video generation is available by default, media tools are renamed to
`generate_image` and `generate_video`, MCP negotiation defaults to `auto`, and
ChatGPT subscription model lists follow models.dev. Optional machine, home-memory,
project-overlay, full Code Mode, and session-search behavior does not require
OpenCode UI changes. No user configuration is migrated by this bump.

All 1,175 focused adapter, transport, protocol, transcript, local-summary,
development-compatibility, and component tests pass. The 47 published-server
integration cases skipped in that focused run are exercised separately by the
adapter matrix. `npm run lint`, `npm run fmt`, `npm run fmt:check`,
`npm run lint:check`, `npm run typecheck`, `npm run typecheck:suggestions`, and
`npm run build` pass, with no lint warnings or suggestion diagnostics.
Evidence uses the `artifacts/opencode-2.4.0-` prefix. The lockfile also synchronizes
the user's existing the extension `0.36.3` manifest version. npm audit reports zero
vulnerabilities.

The first published-server matrix passed 161 checks, failed one, and skipped 66
family/platform cases, with no leaked or recovered processes. On v2.4.0, the
configured-model stateless-generation case received the existing safe
model-unavailable fallback instead of a native response. A focused rerun
reproduced it. Upstream removed the generation handler's plugin-activation wait;
configuration visibility and workspace-model readiness do not establish base
model readiness.

The fixture now waits up to five seconds for the exact configured model in the
base configuration directory's native catalog, then submits generation once.
That focused check passes, preserving the one-provider-call and no-helper-session
assertions. No production generation retry or readiness workaround was added.
Cold stateless generation can still use the extension's existing helper fallback after an
explicit model-unavailable response. Keep that fallback and the base-catalog
precondition rather than retrying admitted inference.

Initial evidence remains in `artifacts/opencode-2.4.0-adapters.log`,
`artifacts/opencode-adapters/run-gWzsRM/`, and the
`artifacts/opencode-2.4.0-generation-` logs.

The corrected full matrix passed all 162 applicable checks, with 66
family/platform skips and no leaked or recovered processes. All five
compatibility-summary tests passed afterward. Final evidence is
`artifacts/opencode-2.4.0-adapters-final.log`,
`artifacts/opencode-adapters/run-kIUFhI/`, and
`artifacts/opencode-2.4.0-summary-tests-final.log`.

### 2.3.2 compatibility review

V2 replaces four experimental schedule paths with automation paths and adds
video-generation and blob endpoints. The extension consumes none of those routes.
The remaining 135 paths retain their operations; only the experimental job
route changes its schema, adding the `codemode` job kind. The extension now validates
that kind and uses its native title or "Code Mode script" in waiting status.
Six regression cases failed before the fix. They cover reopening, descendant
ownership, titles, completion/error handoff, and cancellation.

Consumed SSE names and payloads, session/message/inbox records, permission/form
schemas, and managed serve/upgrade arguments remain compatible. Nested Code Mode
permission sources now point to their parent tool row on the server, and denial
only settles sibling requests for the same source message. No OpenCode permission
change is needed.

All 615 focused adapter, transport, event, protocol, and development-compatibility
tests pass, along with five native-form script tests. `npm run lint`,
`npm run fmt`, `npm run fmt:check`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass. Suggestion diagnostics
are zero. Lint reports 12 warnings in unrelated E2E and AI-runner tests.

`npm run test:compatibility:adapters` passed all 162 applicable checks, with 66
family/platform skips and no leaked or recovered processes. Evidence is
`artifacts/opencode-2.3.2-adapters.log` and
`artifacts/opencode-adapters/run-BHqJHl/`.

No further adapter fixes are indicated. Keep the Code Mode job regression cases
when changing background status reconciliation. Real-editor visuals, live-account
action parity, and native Windows checks are outside this bump's verification.
npm audit reports seven high-severity findings in unchanged development
dependencies; dependency-security remediation is separate from this bump.

### 2.3.0 compatibility review

The new durable `session.step.first-token` event exposed a sequence-accounting
gap: The extension's broad step-event projection emitted an unknown event name, which
the event bridge dropped. The next event could then trigger missed-event
reconciliation. Step projection now handles only its supported event names;
other durable step events use the existing sequence-only fallback without UI
activity. Both the released first-token event and an unknown future step event
failed the regression before the fix. Native first-token timing display remains
optional parity work.

Other additions are server-owned: experimental MCP events, provider client
certificates, freeform model tool inputs, timed-out foreground shells moving to
the background, shell output retention on interruption, and durable child-session
reports/recovery. Tool execution still receives object inputs, file edits retain
their `metadata.files` diffs, and shell metadata retains the fields the extension consumes.
Desktop/TUI, client-store, localization, and site changes require no adaptation.

The dependency install also synchronized the user's existing OpenCode version,
`@vscode/vsce`, and `jsdom` manifest edits into the lockfile. npm reported a
blocked `@vscode/vsce-sign@2.1.1` postinstall because the existing allowlist pins
`2.1.0`; this bump does not expand install-script permissions.

All 674 focused adapter, transport, bridge, and session-event tests pass after
the fix. `npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass. Suggestion diagnostics
are zero. Both lint commands report one existing `no-shadow` warning in
`e2e/tests/attachment-paste.spec.ts`. Evidence uses the
`artifacts/opencode-2.3.0-` prefix.

The published-server matrix passed all 158 applicable checks, with 62
family/platform skips and no leaked or recovered processes. Evidence is
`artifacts/opencode-2.3.0-adapters.log` and
`artifacts/opencode-adapters/run-viLCfJ/`. The 2.3.0 checks loaded the
sequence-event fix; earlier matrix entries began before that fix. All five
compatibility-summary tests passed after the matrix completed.

No further product fixes are indicated by these checks. Keep the durable
sequence-only fallback when adding support for native first-token timing.

A post-fix v2.0.5 adapter-contract recheck also passed all 35 applicable cases,
with 10 family/platform skips, in `artifacts/opencode-2.3.0-floor-recheck.log`.
The full `npm run test` run passed 12,423 tests, skipped 58, and failed one:
`src/test/development-compatibility.test.ts` requires the npm install-script
allowlist to match the locked versions. The existing VSCE manifest update now
locks `@vscode/vsce-sign@2.1.1`, but the allowlist still names `2.1.0`. This is
a development-configuration mismatch, not an OpenCode adapter failure. Review
that package's postinstall before updating its allowlist entry, then rerun the
development-compatibility test and full suite. This bump leaves that permission
unchanged. The script-test phase did not run after the unit failure. Evidence is
`artifacts/opencode-2.3.0-all-tests.log`.

### 2.2.7 compatibility review

Some catalogs no longer wait for plugin activation. The extension subscribes before
bootstrap and refreshes routing catalogs on native `agent.updated`,
`integration.updated`, `command.updated`, and `skill.updated` events. Model and
provider endpoints still wait where managed policy applies. The expanded
`credential.updated` payload retains the existing catalog-refresh behavior.
Session generation adds `tokens` and `cost` beside `text`; existing side-question
and helper readers accept those fields. Regression tests cover the released
generation response and both credential-update shapes. No production adapter
changes are required by these contracts.

The first published-server matrix passed 155 checks, failed two, and skipped 59
family/platform cases, with no leaked or recovered processes. Both failures were
in the URL-specific global-config permission fixture, on v2.0.5 and v2.2.7. The
fixture read a changed config document, then called the raw permission endpoint
before the configuration plugin had applied its rules to the Build agent. Retained
snapshots show the file's `webfetch` rules present while the agent still had its
default rules. An isolated v2.0.5 rerun reproduced the readiness race.

The fixture now waits up to five seconds for the exact effective agent rules,
then issues one permission check per project. It never retries a permission
decision or replaces it with a local answer. Both released binaries pass the
focused corrected case. Keep this readiness precondition for raw permission API
tests; config-file visibility alone does not establish effective policy. No
production permission handling changed. This investigation does not establish
that the raw endpoint is safe to call before plugin activation.

Original evidence remains in `artifacts/opencode-2.2.7-adapters.log`,
`artifacts/opencode-adapters/run-ihh9rf/`, and
`artifacts/opencode-2.2.7-floor-recheck.log`. Corrected focused checks are in
`artifacts/opencode-2.2.7-floor-readiness-recheck.log` and
`artifacts/opencode-2.2.7-current-readiness-recheck.log`.

Functionality review:

- Copilot Auto is a server-provided chat-model catalog entry. The extension's existing
  picker and model submission can use it without a special routing UI; the server
  owns routing, fallback, and the discount. Signed-in Copilot Auto is not verified
  by fixture-only compatibility checks.
- Session generation, including side questions and cache-warming pings, now records
  `session.usage.recorded` with `source: "generate"` and updates native session
  totals. The release review identified a reporting gap because the extension aggregated
  assistant-message records only. The auxiliary usage implementation above now
  includes these records without inventing messages or model attribution.
- Console event watches can wake sessions for external changes, but require the
  `console_watches` flag and Console workspace support. They are opt-in backend
  behavior, not something this dependency bump enables. A dedicated watch manager
  would be separate UI work.
- Predicate decision questions add optional true/false criteria. Existing native
  reviewer requests remain valid; revising judge criteria is optional policy work.
- Manual read/unread controls and side-panel tab shortcuts are app/TUI parity
  choices. ACP steering and direct `@opencode/ai` embedding/image API changes do
  not affect the extension's HTTP integration.

Server-owned fixes cover MCP OAuth refresh locking and transient failures,
Copilot billing and endpoint refresh, Claude Agent compaction/tool continuity,
legacy configuration/model capabilities, file tail reads, shell exit/timeout
messages, and cache-warming timing. These do not require local reimplementation.

The lockfile also synchronizes the pre-existing manifest edits for the extension's version,
marked, oxfmt, oxlint, Vite, and the minimatch override. `npm install` reports zero
vulnerabilities.

All 576 focused adapter, transcript, side-question, inbox, background-job,
transport, usage, local-summary, native-decision, catalog-loader, mount-bridge,
authentication-store, and one-shot generation tests pass. `npm run lint`, `npm run fmt`,
`npm run lint:check`, `npm run typecheck`, `npm run typecheck:suggestions`, and
`npm run build` pass, with zero suggestion diagnostics. Evidence uses the
`artifacts/opencode-2.2.7-` prefix.

The full `npm run test` run also passes: 12,166 Vitest tests passed with 57 skipped,
and 284 script tests passed with three skipped. Evidence is
`artifacts/opencode-2.2.7-all-tests.log`.

The full corrected published-server matrix is **not clean**. All API contract
cases passed, including the corrected global-config permission fixture, but three
managed-startup cases failed. The run passed 154 checks, failed three, and skipped
59 family/platform cases, with no leaked or recovered processes.

The v2.2.7 failures timed out while detecting the CLI version, then reached
authenticated health without the expected private `service.json` registration.
Both startup modes passed a focused rerun after the concurrent full unit run
finished. This is not proof that the underlying failure is fixed or caused solely
by load. Recommended diagnostics: retain CLI-version subprocess duration and
launch selection, then distinguish a failed registration assertion from
failed server startup before changing production recovery or its deadlines.

The v2.0.5 marker-reload timeout recurred in the focused rerun without the full
unit run. The original timeline shows successful initial attachment and two
marker handoffs before a CLI-version timeout, a new launch on a different port,
and unsuccessful health recovery. Recommended next investigation: trace the
selected endpoint, private registration, and generation through marker handoff
and version-unknown fallback. Do not relax ownership checks, extend deadlines, or
raise the support floor based on this run alone.

Retained evidence is `artifacts/opencode-2.2.7-adapters-final.log`,
`artifacts/opencode-adapters/run-upxeno/`,
`artifacts/opencode-2.2.7-startup-recheck.log`, and
`artifacts/opencode-2.2.7-floor-startup-recheck.log`. The five compatibility-summary
tests passed after the matrix finished, in
`artifacts/opencode-2.2.7-summary-tests-final.log`. The generated adapter summary
still records the failed matrix; focused reruns do not overwrite it.

### 2.2.6 compatibility review

Optional additions include MCP connection pooling, per-provider/model cache warming,
OAuth redirect-URL pasting, `websearch.use` policies, and the experimental Code Mode
VM. `opencode run` adds `--worktree` and `--archived`, waits for background jobs,
and cancels sessions/jobs on SIGTERM. Long-lived jobs now keep scripted runs open,
so CI callers should set a timeout. GUI-plugin themes, code-block registries,
mobile composer changes, and TUI scroll-on-send settings are not OpenCode UI changes.

Server-owned fixes bound Console config requests to five seconds and MCP startup
waits before model calls to two seconds, preserve partially specified legacy model
limits, support Microsoft Store PowerShell, and restore npm upgrade install scripts.
File/media responses are sandboxed downloads and cross-site API requests are
restricted. The extension makes these requests in the extension host, not the webview.
The opt-in `experimental.part_rows` write path remains compatible with the extension's
existing API fallback for local summaries and separately stored transcript parts.

The lockfile also synchronizes the pre-existing `@azure/msal-node` override to
`7.2.1`, including its `@azure/msal-common` dependency. `npm install` reports zero
vulnerabilities.

All 589 focused adapter, transcript, inbox, transport, authentication, local-summary,
usage-database, and native-decision tests pass. `npm run lint`, `npm run fmt`,
`npm run lint:check`, `npm run typecheck`, `npm run typecheck:suggestions`, and
`npm run build` pass, with zero suggestion diagnostics. Evidence uses the
`artifacts/opencode-2.2.6-` prefix.

The published-server adapter matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. The five
compatibility-summary tests passed afterward. Evidence is
`artifacts/opencode-2.2.6-adapters.log`,
`artifacts/opencode-adapters/run-CQqzWD/`, and
`artifacts/opencode-2.2.6-summary-tests.log`.

### 2.2.5 compatibility review

Optional additions include artifact APIs/tools and `artifact.updated`, persistent
terminal renaming with `userTitle` and `persistent-pty.updated`, and percentage
`compaction.buffer` values. The extension does not consume the changed persistent-PTY
contract. The direct `@opencode/ai` API refactor does not affect its HTTP client.
App/TUI, desktop terminal, quote-popup, and styling changes are optional parity work.

Server-owned changes move background-job markers into a SQLite `job` table,
cancel jobs when deleting their session, coordinate opt-in schedules under `serve`,
allow local overrides of Console-supplied providers, and bypass environment proxies
for CLI loopback requests. The extension does not read the old job markers. MCP framing and
shutdown, compaction limits, reasoning replay, tool diagnostics, and the `bash` to
`shell` fallback also remain server-owned behavior.

All 309 focused adapter, transcript, inbox, transport, and authentication tests
pass, along with 120 local-summary, usage-database, background-work, and native
decision tests. `npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass, with zero suggestion
diagnostics. Evidence uses the `artifacts/opencode-2.2.5-` prefix. The lockfile
also synchronizes the existing the extension `0.33.31` manifest version change.

`npm audit` reports two moderate findings in the unchanged development-tool
chain, `@vscode/vsce` and its `minimatch` dependency, with no automatic fix available.
They are advisory to this OpenCode bump; no unrelated dependency changes were made.

The published-server adapter matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. The five
compatibility-summary tests passed afterward. Evidence is
`artifacts/opencode-2.2.5-adapters.log`,
`artifacts/opencode-adapters/run-6Xxtkq/`, and
`artifacts/opencode-2.2.5-summary-tests.log`.

### 2.2.3 compatibility review

Managed policy adds `integration.connect`, `mcp.use`, `skill.use`, and `plugin.use`.
Legacy prefixed `integration.use` rules migrate upstream; bare rules now cover
integration accounts only. Credential creation and connection can return a policy
denial, which the extension's existing error handling preserves. The new Claude Agent
provider uses the existing external-authentication contract and requires a separate
Claude Code installation and login. These are server-owned changes, not local
configuration migrations.

Code Mode now applies webfetch permissions to `fetch`, preserves permission feedback,
and keeps nested tool progress from replacing parent call rows. The portable shell
permission scanner is now always enabled. Schedule Code Mode conditions and the
opt-in client media-reference helper are optional additions. Breaking direct
`@opencode/ai` tool/media exports and OpenTUI 0.8 plugin requirements do not affect
the extension's HTTP client. App/TUI, desktop, and streaming-renderer changes are optional
parity work.

All 301 focused adapter, transcript, transport, and authentication tests pass.
`npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass, with zero suggestion
diagnostics. Evidence uses the `artifacts/opencode-2.2.3-` prefix.

The published-server adapter matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. The five
compatibility-summary tests passed afterward. Evidence is
`artifacts/opencode-2.2.3-adapters.log`,
`artifacts/opencode-adapters/run-VfnvqM/`, and
`artifacts/opencode-2.2.3-summary-tests.log`.

### 2.2.2 compatibility review

The new `session_part` table allows assistant content to live outside message
envelopes. Local session summaries now defer to the API when the selected session
or a descendant has separately stored parts, avoiding incomplete context and tool
totals. Empty tables and unrelated sessions retain the local path. Fixture regressions
cover all four cases without modifying source rows. Usage-report token and cost fields
remain in message envelopes and need no adaptation.

Image generation is now available by default for connected image-capable providers
as `experimental_image_generate`. Image-job notices, media preservation on fork/import,
unattended schedule checks, persistent-terminal working-directory validation, Code Mode,
and provider usage-limit fixes remain server-owned behavior. App/TUI, quote/annotation,
question-dock, timeline-cache, and styling changes are optional parity work.

The 307 focused summary/adapter/transport/form/decision tests, 631
process/server/transport/database tests, and 189 additional v2 adapter/auth tests
pass. The separately stored-part fixtures first reproduced two incomplete local
summaries, then passed with the API fallback.
`npm run fmt`, `npm run typecheck`, `npm run typecheck:suggestions`, and
`npm run build` pass, with zero suggestion diagnostics. Focused lint passes for
the changed summary files. Initial repository-wide `npm run lint` and
`npm run lint:check` reported seven errors in concurrent, unrelated session-cleanup
and usage-report work. A final lint check after that work changed reports only
`eslint(no-unassigned-vars)` for `popup` in
`src/webview/components/chat-input/ChatTextAnnotation.tsx`. These unrelated files
are not changed by this bump. Evidence uses the `artifacts/opencode-2.2.2-` prefix.

The published-server adapter matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. The five
compatibility-summary tests passed afterward. Evidence is
`artifacts/opencode-2.2.2-adapters.log`,
`artifacts/opencode-adapters/run-Kh1PkE/`, and
`artifacts/opencode-2.2.2-summary-tests.log`.

No further compatibility fixes are indicated by these checks. Resolve the
unrelated lint diagnostic before requiring a repository-wide lint pass.

### 2.2.1 compatibility review

The generated client groups experimental methods under `client.experimental`
and retains deprecated aliases. The extension uses HTTP paths directly, so this regrouping
does not affect its requests. The native-decision request type now uses the new
`ExperimentalGenerateDecisionsInput` name instead of its deprecated alias.
Configuration adds schedules, image generation, and a timezone; model variants
no longer override prompt-cache settings.
Provider catalog/authentication, context sizing, throttling, snapshot, and
Code Mode fixes remain server-owned behavior. Direct `@opencode/ai` provider
removals do not affect the extension's client dependency. Goal controls, schedules,
image-generation UI, and app/TUI changes are optional parity work.

The 486 focused adapter/transport/form/decision tests and 603 process/server unit
tests pass. `npm run lint`, `npm run fmt`, `npm run lint:check`,
`npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` pass.
The suggestion check reports zero diagnostics after the type rename. Evidence
uses the `artifacts/opencode-2.2.1-` prefix.

The published-server adapter matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. The five
compatibility-summary tests passed afterward. Evidence is
`artifacts/opencode-2.2.1-adapters.log`,
`artifacts/opencode-adapters/run-aKjjJm/`, and
`artifacts/opencode-2.2.1-summary-tests.log`.

No further compatibility fixes are indicated by these checks.

### Changed-port credential preparation investigation

The follow-up investigation reproduced the v2.0.5 failure deterministically. This
was an OpenCode connection race, not a v2.0.5 contract change or merely a flaky assertion.
After credential-only discovery followed the replacement to a new port, background
`prepareForHealthyExistingServer()` called `refreshStartupRegistration()`. Its
saved-connection probe temporarily assigned the retired record's port to the shared
process manager before rediscovering the replacement. Concurrent SSE admission
could observe the temporary endpoint and throw `ManagedServerConnectionChangedError`.
The server then entered an error state, where `restart()` correctly retried
attachment instead of rejecting a running attach-only restart. This explains the
misleading downstream assertion; it did not demonstrate unauthorized process control.

Changed-port credential preparation now verifies the selected endpoint and private
record directly, without changing ports or claiming ownership. Same-port preparation
retains its existing process-identity recovery. Credential changes still reject
admission. The fix uses the existing bounded verification and in-flight coordination.

`open-code-process.test.ts` gates a credential probe while a fresh SSE-style
verification overlaps preparation. The unchanged-record case failed before the fix
with the endpoint-change error and passes afterward; a changed-password case still
rejects both verifications. `server.test.ts` separately verifies running-state restart
rejection and error-state reattachment, including forced requests, with no stop,
restart-ownership claim, process launch, or promotion to managed ownership. The
published startup scenario now checks healthy SSE before restart rejection and
compares the listener PID before and afterward, so a stream failure is reported at
its actual phase instead of as a restart mismatch.

Evidence uses the `artifacts/opencode-2.0.5-credential-race-` prefix, including
`red.log` for the pre-fix failure and `tests.log` for 813 passing process, server,
transport, admission, monitor, and process-inspection tests. The original failed
matrix and its evidence above remain historical results.

The 152 connection-bootstrap, session-selection, and session-send tests also pass.
`npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` pass. No real-editor visual,
live-model action-parity, or native Windows results are claimed for this investigation.

The full post-fix published-server matrix passed all 151 applicable checks, with
53 family/platform skips and no leaked or recovered processes. Evidence is
`artifacts/opencode-2.0.5-credential-race-adapters.log` and
`artifacts/opencode-adapters/run-3iB9sJ/`.

No further product fixes are indicated by these checks. Keep the selected-endpoint
invariant and the deterministic overlap test when changing credential preparation.

### 2.2.0 compatibility review

The OpenAPI document grows from 124 to 130 paths. It adds optional SSE type
filtering, chat-default model-type filtering, GUI plugin bundles, usage limits,
file watching, image/decision generation, and media-blob retrieval. Text generation
moves to `/api/experimental/generate/text`, retaining the extension's existing path as a
deprecated alias. The removed experimental voice-instructions route is not used
by the extension. Media references require a capability header that the extension does not send;
ordinary message/inbox reads still return inline attachments, including when the
server's opt-in blob storage is enabled.

Server-owned changes include integration-supplied configuration, prompt-cache
settings, catalog updates, compaction accounting, event ordering, and session
operations that no longer initialize inactive locations unnecessarily. CLI
`serve`/upgrade arguments remain compatible. Desktop/TUI and GUI plugin changes
are optional parity work.

The initial published-server matrix passed 148 checks and failed one on v2.2.0:
the unavailable-base-model case threw the new 404 error instead of offering the
helper fallback. It skipped 47 family/platform cases and leaked no processes.
Evidence is `artifacts/opencode-2.2.0-adapters.log` and
`artifacts/opencode-adapters/run-UKFnuB/`. Regression tests cover both released
admission errors and reject generic, mismatched-model, provider-status, and
implicit-model failures. Logs use the `artifacts/opencode-2.2.0-` prefix. The
lockfile also synchronizes the existing manifest edits to the extension's version and
oxfmt/oxlint versions.

After the fallback fix, the full published-server matrix passed all 149 applicable
checks, with 47 family/platform skips and no leaked or recovered processes.
Evidence is `artifacts/opencode-2.2.0-adapters-final.log` and
`artifacts/opencode-adapters/run-TR5aTg/`.

All 845 focused tests and five compatibility-summary tests passed after the fix.
`npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed. Both lint runs reported
eight enum-assignment warnings in unchanged test files with the existing oxlint
update. No further product fixes are indicated by these checks.

### 2.2.0 integration catch-ups

The extension now treats the native chat-model catalog as authoritative on 2.2.0+. Configuration fallback
cannot restore image/decision models, excluded models, unavailable providers, or override the
server's projected model limits. Older V2 keeps its configuration fallback but skips explicit
non-chat model types. Existing configured-provider source labels and explicit provider-deny filters
still apply before skipping configuration model fallback. Text generation prefers the advertised `/api/experimental/generate/text`
route, falling back to the legacy path only during discovery. A failed generation is never retried
through the alias.

Console/Go quota reads use `/api/experimental/usage/limits` with the workspace directory and a 1 MiB
response budget before any credential access. This also works in attach-only mode. Only route 404
allows legacy local adapters; malformed, signed-out, and other error responses do not switch
accounts. Projection keeps Go allowances separate from Console-wide budgets and uses the selected
model's spend for per-model budgets, including zero when the server omits that counter.
A location-specific 404 is an error, not a reason to read local credentials.

The first catch-up matrix found two adapter regressions: skipping configuration model fallback also
skipped configured-provider source labels and deny filtering. Both are fixed without restoring any
omitted models. A third failure was an overly strict test that omitted the signed-out endpoint's
workspace-location envelope. The targeted published v2.2.0 adapter rerun passed all 38 applicable
cases, with three platform/family skips. Evidence is
`artifacts/opencode-2.2.0-catchup-v2-recheck.log`.

The 1,135 focused unit/component regressions pass. `npm run lint`, `npm run fmt`,
`npm run lint:check`, `npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` pass.
Signed-in Console/Go accounts, live decision-model generation, real-editor visuals, and native
Windows behavior are not verified by these automated checks.

The final published-server matrix passed all 151 applicable checks with 53 family/platform skips
and no leaked or recovered processes. The five compatibility-summary tests passed afterward.
Evidence is `artifacts/opencode-2.2.0-catchup-adapters-final.log`,
`artifacts/opencode-adapters/run-7vmyey/`, and the other `artifacts/opencode-2.2.0-catchup-` logs.

No further fixes are indicated by the automated results. Before claiming live-account coverage,
verify signed-in Console/Go limits and actual native reviewer responses in an isolated editor.

A local real-editor check subsequently verified the four catch-ups with the published 2.2.0 backend
and loopback chat, decision, and Console HTTP fixtures. No live account was used. Catalog filtering,
native text success/error behavior, Console/Go displays, native allow/ask/manual rejection/Off, and
the temporary debug visibility gate passed. This does not establish live-account or model-quality
coverage. Evidence and controller recovery details are in
`artifacts/ai-fuzzy/catchup-editor-20261027-a.md`.

### 2.1.4 compatibility review

The complete upstream diff is retained in `artifacts/opencode-2.1.4-upstream.diff`.
The development/CI Node pin remains `24.22.0`; supported Node floors are unchanged.

The published-server adapter matrix passed all 149 applicable checks, with 47
family/platform skips and no leaked or recovered processes. Evidence is
`artifacts/opencode-2.1.4-adapters.log` and
`artifacts/opencode-adapters/run-lva5LK/`.

The full `npm run test` run passed 10,603 tests, skipped 51, and failed one:
`src/extension/macos-tray.test.ts` could not discover a Unix socket created after
the publisher started. It expected one snapshot but received none. The failure
reproduced in isolated file and single-case runs on Node `24.22.1`; all 24 tray
tests passed with the same dependency tree on Node `24.22.0`. Evidence is
`artifacts/opencode-2.1.4-unit-tests.log`,
`artifacts/opencode-2.1.4-macos-tray-recheck.log`,
`artifacts/opencode-2.1.4-macos-tray-node-baseline.log`, and
`artifacts/opencode-2.1.4-macos-tray-volta-target.log`. This is a Node-version-linked
macOS discovery issue, not an OpenCode adapter failure. Next, compare a minimal
`fs.watch` reproduction on both Node versions and check whether the event is lost
or the publisher ignores it. Tray implementation changes are outside this bump.
The Node `24.22.1` pin was reverted to `24.22.0` because of this failure; the
OpenCode version update is retained.

### 2.1.3 compatibility review

V2 adds experimental voice-model discovery and hosted voice instruction updates,
which the extension does not consume. The OpenAPI document also adds the existing optional
`retryAfterMs` error field. Server-owned fixes cover provider `baseURL` precedence,
compaction output limits, title generation, legacy `apply_patch` permission
migration, unsupported agent colors, relative-directory migration, MCP resource
handling, and instruction deltas. The Windows shared-service default port changes
to `28894`; the extension discovers registered endpoints and passes its managed port
explicitly, so it does not depend on the old default. App/TUI highlighting,
scrolling, and styling changes remain optional parity work.

The published-server adapter matrix completed with 147 passed, two failed, and 47
family/platform skips. No processes leaked. V2.1.3 installed and ran as a native
macOS ARM64 binary.

The original matrix exited with code 1. In the `configured` and `desktop-service`
cases, the SSE connection phase failed after inherited attachment, and managed restart then
reported `Cannot verify executable identity for managed OpenCode PID`. Cleanup
subsequently reported an ownership-lease mismatch, masking the earlier error in
the test output. Both cases passed one isolated rerun with no leaked processes.
The original run did not identify the cause; the follow-up below fixes a
deterministically reproduced shutdown race with the same identity error.

Evidence is `artifacts/opencode-2.1.3-adapters.log`,
`artifacts/opencode-adapters/run-YB2lgK/`,
`artifacts/opencode-2.1.3-startup-recheck.log`, and the original isolated fixtures
`artifacts/ai-test-data/startup-qPZmax/` and `startup-mD88xg/`. The original failed
result remains in the retained log and per-version run directory; the generated
`artifacts/opencode-adapters/verified.json` describes the latest matrix.

All 303 focused adapter, transcript, inbox, transport, message, and API-capability
tests passed. The five shared compatibility-summary tests also passed after both
published-server runs completed. `npm run lint`, `npm run fmt`,
`npm run lint:check`, `npm run typecheck`, `npm run typecheck:suggestions`, and
`npm run build` passed. Logs use the `artifacts/opencode-2.1.3-` prefix. Real-editor,
visual streaming, live-model action parity, and provider sign-in checks were not
run for this bump.

#### Follow-up restart fix

Owned shutdown can observe a listener PID just before the signalled process
exits, then fail to read its executable or birth identity. The post-signal wait
now accepts a fresh process-existence check confirming exit instead of reporting
failed identity verification. Pre-signal checks remain unchanged. Missing identity
on a still-live process still rejects cleanup, retains the lease, and never
authorizes escalation. Four regression cases cover both missing identities and
both exited/live outcomes. The exited cases fail before the fix and pass afterward;
evidence is `artifacts/opencode-2.1.3-stop-race-{baseline,fixed}.log`.

Startup-fixture cleanup now preserves the original scenario error alongside
cleanup failures rather than replacing it. Two unit cases cover preserving both
errors, completing later cleanup, and leaving a successfully cleaned-up scenario's
original failure intact.

All 799 focused lifecycle, transport, ownership, process-inspection, and cleanup
tests passed. `npm run lint`, `npm run fmt`, `npm run lint:check`,
`npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` passed.
Follow-up logs use the `artifacts/opencode-2.1.3-fix-` prefix.

Both formerly failing native v2.1.3 startup cases passed three consecutive
isolated repetitions, six checks total, with no recovered or leaked processes.
Evidence is `artifacts/opencode-2.1.3-fix-startup-repeats.json` and the corresponding
`startup-repeat-{1,2,3}.log` files.

The first follow-up matrix passed the v2.1.3 cases but exposed a separate
credential-only reconnection race on v2.0.5. Background ownership preparation
published a new registration object with unchanged credentials while SSE
verification was pending, which incorrectly rejected the connection as changed.
The failing attachment's actual error is retained in
`artifacts/ai-test-data/startup-1T40X3/failure.json`; its run is
`artifacts/opencode-2.1.3-fix-adapters.log`.

Credential publication now preserves registration identity when the endpoint,
record path, source, discovery mode, saved port, password, and effective username
are unchanged. It still revalidates enforced authentication. Changed evidence and
reset still invalidate pending checks, and attachment never gains lifecycle rights.
Two deterministic interleaving tests fail before this fix and pass afterward for
lease and credential-companion recovery; four safety cases reject concurrent
password, username, endpoint, and reset changes. Evidence is
`artifacts/opencode-2.1.3-credential-race-{baseline,fixed}.log`.

The final published-server matrix passed all 149 applicable checks, with 47
family/platform skips and no leaked or recovered processes. All five shared
summary tests passed after it completed. The formerly failing native v2.0.5
credential-only case also passed three consecutive isolated repetitions.

Final evidence is `artifacts/opencode-2.1.3-fix-final-adapters.log`,
`artifacts/opencode-adapters/run-yKOWGj/`,
`artifacts/opencode-2.1.3-fix-credential-repeats.json`, and
`artifacts/opencode-2.1.3-fix-summary-tests.log`. No further product fixes are
indicated by these automated cases. Real-editor, visual streaming, live-model
action parity, and native Windows verification were not run for this follow-up.

### 2.1.2 compatibility review

Reviewed v2.1.1 to v2.1.2, `133b1ebf` through `4b50f5cc`. Consumed local
HTTP routes, SSE names and envelopes, session/message/inbox shapes,
permissions/forms, and managed `serve`/upgrade arguments remain compatible.
Structured errors add optional `retryAfterMs` and the `provider.free-limit`
type. The extension's existing error projection preserves the message and HTTP status;
the new "Free usage limit reached" message matches its existing usage-limit
notice. The projection does not retain `retryAfterMs`, so a server-supplied reset
countdown and prompt recall remain optional UI parity work.

The follow-up review reproduced a model-picker bug against the published 2.1.2
server: configuration fallback restored free OpenCode/Go models omitted by the
native catalog with `OPENCODE_DISABLE_FREE_MODELS=true`. The adapter now treats
that catalog's exclusions as authoritative for `opencode` and `opencode-go` on
2.1.2 and later, using the version from validated transport health. It still
merges overrides into returned models and retains configuration fallback for
older servers and custom providers. The version is cleared on adapter reset.
Unit coverage checks both catalog routes, older/current versions, custom models,
returned-model overrides, and reset. The isolated released-server regression
failed before the fix and passed afterward; logs are
`artifacts/opencode-2.1.2-free-models-baseline.log` and
`artifacts/opencode-2.1.2-free-models-fixed.log`.

Server-owned changes keep locations loaded during active sessions and background
jobs, add `experimental.location_idle_timeout`,
generate titles with lower reasoning variants, restore legacy Console credentials,
and fix Code Mode job ordering. Provider decoding, realtime requests, app/TUI
free-limit dialogs, Electron, Console, and release tooling need no further adaptation.

All 305 focused Go quota, provider-limit, transport, v2 adapter, transcript, and
inbox tests passed. `npm run lint`, `npm run fmt`, `npm run lint:check`,
`npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` passed.
The first combined lint/format command reported an output-parser error; running
lint with retained output and formatting separately succeeded. Evidence is
`artifacts/opencode-2.1.2-focused-tests.log`,
`artifacts/opencode-2.1.2-lint.log`, `artifacts/opencode-2.1.2-lint-check.log`,
and `artifacts/opencode-2.1.2-build.log`.

The initial published-server adapter matrix passed all 148 applicable checks, with 44
family/platform skips and no leaked processes. V2.1.2 installed and ran as a
native macOS ARM64 binary. All five shared compatibility-summary tests passed
after the matrix completed.

Follow-up alignment validation passed 322 focused tests, the 924-test startup
checklist, and all 15 startup/MCP/reload/busy Playwright cases. `npm run lint`,
`npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed. Retained logs use the
`artifacts/opencode-2.1.2-alignment-` prefix. The startup and focused runs overlap
in transport coverage; their counts are not a count of unique tests.

### 2.1.1 compatibility review

#### Optional archive and saved-permission support

On capable servers, native archive state, including an absent timestamp after
restore, takes precedence over an old local archive annotation. Legacy files
remain intact for older servers. Merely reading history never migrates archives
or patches production sessions; explicitly archiving a session publishes its
state to the server. The session list's age-based **Archive** section and the
Recycle Bin keep their existing meanings. The legacy include-archived list query
is not forwarded as native `archived=true`, which means archived-only and would
otherwise omit active sessions from usage reports.

The Permissions screen offers saved-allowance editing only when the server
advertises `PATCH /api/permission/saved/{id}` with action/resource fields.
Edits remain project-checked, apply only to user-managed saved allowances, and
leave session/project rules untouched. Native IDs keep edited scopes visible
across refreshes and edits from other clients. Unsupported servers retain their
existing list/remove behavior, and legacy restart-only allowances cannot be edited.
Conflicts and failed edits preserve the UI draft. No saved-permission event is
assumed; the screen refreshes on opening and after successful mutations.

Focused coverage lives in `opencode-api-capabilities.test.ts`,
`opencode/v2/archive.test.ts`, the REST proxy and permission-panel tests, and the
released-server archive/edit cases in `opencode-v2.integration.test.ts`.

#### Release review

Reviewed v2.0.32 to v2.1.1, `843a6c51` through `133b1ebf`, including the
intentional 2.1 HTTP, event, and generated-client contract changes. Tool lifecycle
events now project `native` replay data into the extension's existing call/result fields,
with the pre-2.1 `state` and `resultState` fallback retained. Regression tests
cover called, successful, and failed tools on both shapes.

Text/reasoning and assistant replay fields also become `native`, but the extension does
not consume those opaque fields. Compaction no longer requires `recent`; the
server owns kept-message references and native replacement windows. Updated typed
fixtures retain the existing compaction divider and status checks. The removed
transitional `session.compacted` event was not consumed by the v2 adapter.

Key credentials drop `configuration` in favor of `metadata`. The extension already sends
typed answers through the unchanged integration connection endpoints, rather than
writing key credentials directly. Session archive filtering, saved-permission
editing, Gemini Live voice, and experimental todos add optional functionality;
this bump does not add those controls. Consumed request paths, SSE envelopes,
inbox operations, permission/form replies, and managed `serve` flags remain
compatible.

Server-owned changes improve compaction context and cache reuse, shell completion
ordering, retry handling, provider stream decoding, skill discovery, filesystem
access failures, and provider reasoning variants. Catalog refreshes and SDK plugin
updates are broadcast globally. Windows persistent terminals and app, desktop,
TUI, Console, documentation, and build-tooling changes need no further adaptation.

All 10,378 unit tests and 270 script tests passed, with 48 and three skips
respectively. The final focused rerun passed all 346 adapter, transcript, inbox,
streaming-tool, and message-rendering tests. `npm run lint`, `npm run fmt`,
`npm run fmt:check`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed. All five shared
compatibility-summary tests passed after the final published-server reruns.

The adapter runner now writes an isolated manifest allowing only the exact CLI
version's install script. npm 12 otherwise leaves the CLI's non-executable
placeholder installed, producing `spawn ENOEXEC` before any contract check.
No global npm trust settings change.

The native matrix could not install `@opencode/cli-darwin-arm64@2.1.1`, which
was absent from npm on October 20, 2026 despite the CLI and client release being
published. A separate exact-version macOS x64 binary ran under Rosetta and
passed all 43 applicable checks, with three family/platform skips. The isolated
VS Code `v2-first-run` scenario also passed against that binary. This verifies
released-server behavior, not native ARM64 installation or execution. Retry the
native matrix once upstream publishes the missing package. The installation
failure stops the runner before it writes a new `verified.json`; use this run's
logs rather than the earlier report.

Across the completed per-version runs, all 145 applicable checks passed, with
39 family/platform skips:

The initial v2.0.5 `credential-port-replacement` check expected an attach-only
restart rejection but received a successful connection URL. The single-case
rerun and the complete 41-check floor rerun passed without a product change.
If it recurs, record the attached server's status and pending preparation at the
restart boundary to distinguish reconnection from lifecycle ownership. Initial
evidence is `artifacts/ai-test-data/startup-ThkEWE/`; rerun logs are
`artifacts/opencode-2.1.1-floor-recovery-rerun.log` and
`artifacts/opencode-2.1.1-floor-adapters-rerun.log`.

Evidence is `artifacts/opencode-2.1.1-all-tests.log`,
`artifacts/opencode-2.1.1-script-tests.log`,
`artifacts/opencode-2.1.1-adapters-final.log`,
`artifacts/opencode-2.1.1-x64-adapters.log`, and
`artifacts/opencode-2.1.1-editor-startup.log`. Full visual streaming and live
provider sign-in checks were not run for this bump.

### 2.0.32 compatibility review

V2 also fixes provider-package reasoning mappings, configured model limits,
Bedrock routing/cache behavior, Gemini incomplete-response retries, unreadable
file substitutions, environment-value escaping, numeric MCP timeouts, cold
web-search provider activation, sanitized compaction exports, and concurrent
Windows snapshot writes. Managed services restore saved environment variables.
These are server-owned behaviors and need no local adaptation. App, desktop,
TUI, theme, Console, CI, and release-distribution changes are optional parity
or upstream tooling work.

Verification resumed after the separate native-form implementation finished.
The published-server fixture now sends keyed, typed native answers using the
original option value. It also verifies that a rejected legacy positional reply
leaves the form pending before a valid reply is acknowledged. No product-code
change was needed for the version bump.

All 10,093 unit tests and 252 script tests passed, with 48 and two skips respectively.
All five native-validator fixtures passed separately. `npm run lint`, `npm run fmt`,
`npm run fmt:check`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed on the completed
workspace. The five shared compatibility-summary tests passed after the Docker
run finished. Evidence is `artifacts/opencode-versions-completed-tests.log` and
`artifacts/opencode-versions-completed-build.log`. Real-editor and visual streaming
checks were not run for this bump.

The final published-server adapter matrix passed all 145 applicable checks,
with 39 family/platform skips and no leaked processes:

Evidence is `artifacts/opencode-adapters/verified.json` and
`artifacts/opencode-2.0.32-adapters-final.log`. The initial current-workspace run
overlapped the native-form work and failed its obsolete positional-answer fixture.
The isolated committed-source baseline and the final completed-workspace rerun
both passed; the fixture update above preserves the new mixed-version safety check.

### 2.0.30 compatibility review

All 495 focused unit tests and five shared compatibility-summary tests passed.
The broader Vitest run also passed all 10,051 tests, with 48 skips. The enclosing
`npm run test` command reached its 120-second controller deadline during the later
Node script-test phase; `npm run test:scripts` then passed all 252 applicable script
tests, with two skips.
`npm run lint`, `npm run fmt`, `npm run fmt:check`, `npm run lint:check`,
`npm run typecheck`, `npm run typecheck:suggestions`, and `npm run build` passed.
Real-editor and visual streaming checks were not run for this bump.

The isolated published-server adapter matrix passed all 145 applicable checks,
with 39 family/platform skips and no leaked processes. The first run's only failure
was the new sharing regression expecting the source error text rather than the
published handler's generic HTTP 500. The corrected test also verifies no link was
stored and local cleanup succeeds. Its focused published-server rerun and the full
matrix rerun passed. No further product fix was needed.

### 2.0.29 compatibility review

Reviewed v2.0.28 to v2.0.29, `c5aabae288` through `34d8ded0c5`.
Consumed HTTP routes, SSE names and envelopes, session/message/inbox shapes,
permissions/forms, and managed `serve` arguments remain compatible. The generated
client adds top-level `policies`; OpenAPI also catches up with the optional provider
request-encoding fields introduced in the previous release.

All 973 focused adapter, configuration, transcript, inbox, generation, process,
transport, state, background-work, and server unit tests passed. `npm run lint`,
`npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed. Real-editor and visual
streaming checks were not run for this bump.

The isolated published-server matrix passed all 138 applicable checks, with 30
family/platform skips and no leaked adapter processes. All five shared compatibility
tests passed after the matrix finished. Evidence is
`artifacts/opencode-adapters/verified.json` and
`artifacts/opencode-2.0.29-adapters-rerun.log`. The initial failure is retained in
`artifacts/opencode-2.0.29-adapters.log`; the focused published-policy rerun also
passed in `artifacts/opencode-2.0.29-policy-rerun.log`.

The broader `npm run test` run passed 9,906 tests, skipped 44, and reported two
failures outside the focused OpenCode checks. The window-theme refresh expectation
at `src/extension/sidebar-provider.editor.test.ts:402` also fails in isolation.
It invokes only the last registered configuration listener, now the editor's remote-image
listener rather than the sidebar theme listener. Dispatching the configuration event to
all fixture listeners would test the intended VS Code behavior.
The development-compatibility test detects the existing Playwright 1.64.1 manifest
change against the CI image still pinned to 1.64.0; align the image with that separate
dependency update. Those files were left unchanged.
Evidence is `artifacts/opencode-2.0.29-unit-tests.log`.

### 2.0.28 compatibility review

Reviewed v2.0.27 to v2.0.28, `03cb9b9946` through `c5aabae288`.
Consumed HTTP routes, SSE names and envelopes, session/message/inbox shapes,
permissions/forms, and managed `serve` arguments are unchanged. Client and OpenAPI
add optional provider compatibility, cache-format, and request-encoding fields.
The extension preserves provider/model settings and does not need new compatibility types.

Promise plugin tool failures retain permission declines and question cancellation;
the edit tool preserves mixed line endings. Credential activation for plugins,
Windows ARM64 installation, WinGet upgrades, release highlights, Figma skills,
app unread state and per-project auto-accept, desktop/TUI rendering, and Console
changes require no OpenCode adaptation for this bump.

All 937 focused adapter, transcript, inbox, generation, process, transport, state,
background-work, authentication, and server unit tests passed. Formatting, both
TypeScript checks, and build passed. `npm run lint` and `npm run lint:check` pass
with an unrelated `consistent-type-imports` warning at
`src/webview/components/ChatInput.test.ts:159`. That file was left unchanged.
Real-editor and visual streaming checks were not run for this dependency-only bump.

The isolated published-server matrix passed all 137 applicable checks, with 27
family/platform skips and no leaked adapter processes. All five shared compatibility
tests passed after the matrix finished. Evidence is
`artifacts/opencode-adapters/verified.json` and `artifacts/opencode-2.0.28-adapters.log`.

### 2.0.27 compatibility review

Reviewed v2.0.26 to v2.0.27, `8059cdcbdf` through `03cb9b9946`.
The release moves its client/protocol/schema packages to Effect 4.0.1. Schema identifiers
and generated references change, but consumed HTTP paths, SSE names and envelopes,
permissions/forms, prompt/inbox operations, and managed `serve` flags remain compatible.
Checked-in OpenAPI regeneration also includes the external-auth route already present
in 2.0.26; it is not a new runtime dependency.

Failed idle messages now persist the native execution error. The extension uses that error
before its live fallback, retaining the diagnostic and authorization status after reload.
Regression tests cover failures before the first assistant and between successful steps,
history and direct-message reads, and precedence over stale live context.

Project archival adds optional `time.archived` and an `archived=true` project-list query.
The extension does not consume the project inventory. Built-in Code Mode worktree tools retain
the generic tool and permission contracts. Provider changes fix Copilot routing and
interleaved reasoning, Vertex credentials and model routes, environment-key discovery,
and ChatGPT context limits. Subagent notifications now survive location eviction;
remote filesystem overrides and well-known configuration propagation are corrected.
Updater detection and timeouts change without changing the extension's upgrade
arguments. Remote pairing consent, embedded SDK plugin seeding, desktop/TUI rendering,
web installation, Console, documentation, and release-branch changes require no adaptation.

Model discovery and one-shot generation now wait for location plugins to activate.
The published-server test initially expected custom-model one-shot generation to return
the older unsupported-model fallback. It now verifies successful generation with exactly
one provider call and no helper session on 2.0.27, retaining the fallback assertions for
older releases. The extension's existing one-shot implementation needs no change.

All 863 focused adapter, transcript, inbox, one-shot, process, transport, state, and
server unit tests passed. The isolated published-2.0.27 custom-model generation
regression passed, and all five shared compatibility tests passed after the initial
matrix finished. Formatting, both TypeScript checks, build, and the isolated VS Code
`v2-first-run` scenario passed. Lint passed before concurrent webview edits; subsequent
`npm run lint` and `npm run lint:check` report an unrelated `no-unknown-parameters`
diagnostic at `src/webview/App.tsx:38`. Scoped lint on the three changed extension files
passes. That webview work was left unchanged.

### Recovery and steering follow-up

The recovery failures above were reproduced and fixed after the version bump.
They were not all missed by tests: the opt-in published-server matrix caught them,
but ordinary unit runs skip those files without `OC_VSCODE_OPENCODE_TEST_BINARY`.

The complete released-server rerun passed all 137 applicable checks:

Evidence: `artifacts/opencode-adapters/run-M0Ymhj/` and
`artifacts/ai-fuzzy/2026-10-12-recovery-19190.md`. Keep the published-server matrix
as a version-bump gate; ordinary mocked unit runs cannot establish native wake
semantics or released CLI compatibility.

### 2.0.26 compatibility review

Reviewed v2.0.25 to v2.0.26, `62e087ff7b` through `8059cdcbdf`.
Public HTTP routes, generated client/protocol/schema declarations, consumed SSE payloads,
session/message records, permissions/forms, and managed `serve` output remain compatible.
No adapter changes are required.

Vertex adds a Google Cloud Application Default Credentials connection method with editable
project and location fields. The extension's existing external-auth flow already supports its typed
form and server-acknowledged completion. Explicit project/location settings now take precedence
over an ambient Vertex API key. Live Google Cloud sign-in is not verified by this bump.

Runtime changes overlap snapshot capture with provider requests while preserving step-start
ordering, recover corrupt indexes, isolate concurrent captures, pack snapshot objects without
pruning them, and batch large restores and untracked-file diffs. These retain the consumed
snapshot and diff contracts. Model catalog updates need no local adaptation. Shared-service
remote access now persists a random subdomain; the extension does not manage that setting. TUI links,
activity disclosure, release tooling, and Console documentation are optional parity work.

All 925 focused adapter, inbox, transcript, provider-dialog, startup/server, state, and transport
unit tests passed, followed by all five shared compatibility tests after the matrix finished.
`npm run lint`, `npm run fmt`, `npm run lint:check`, `npm run typecheck`,
`npm run typecheck:suggestions`, and `npm run build` passed. The isolated VS Code
`v2-first-run` scenario passed against the published 2.0.26 CLI.

`npm run test:compatibility:adapters` passed 120 checks, failed seven, and skipped 25
platform- or family-specific checks. This is not an overall compatibility pass.

Focused comparisons against the previous 2.0.25 CLI reproduced both current-release failure
signatures. Logs are `artifacts/opencode-2.0.25-recovery-steering.log` and
`artifacts/opencode-2.0.26-recovery-steering.log`. The latter also exposed an overly narrow
abort-history assertion: cancelling before step creation can yield the already-supported
`MessageAbortedError` interrupted-idle projection instead of a native assistant's `aborted`
error. The assertion now accepts those two valid forms. The complete 2.0.26 adapter-contract
rerun then passed 26 checks, failed the unchanged queued-prompt assertion, and skipped two;
see `artifacts/opencode-2.0.26-contract-rerun.log`.

Recommended follow-up diagnostics for the evidenced issues:

Complete matrix logs are under `artifacts/opencode-adapters/run-3LLgcz/`.
Live Google Cloud sign-in and full visual streaming performance remain unverified by this bump.

### 2.0.25 compatibility review

Reviewed v2.0.24 to v2.0.25, `bd55d4895f` through `62e087ff7b`.
The release adds external credential references and a `/api/integration/:integrationID/connect/external`
route. Azure CLI authentication moves from OAuth to this method; AWS named profiles use it too.
The extension now exposes external methods, submits their typed form answers, and finishes only after
the server acknowledges the connection. It does not open a browser or request an OAuth callback.
Custom string fields remain editable even when the server supplies suggested values, so newly
created AWS profiles and Azure resources can be entered.

Consumed SSE envelopes, session/message records, permission/form reply routes, and managed
`serve` output remain compatible. Experimental policy actions replace `permission` with
`tool.use` and add `integration.use`; the extension's provider-disable rules still use the unchanged
`provider.use` action. Server-native agent defaults no longer ask about external directories.
The extension continues to project the server's rules without overriding them.

Runtime fixes reject incomplete tool arguments without executing repaired input, preserve
interrupted reasoning safely on follow-up turns, update session timestamps at step boundaries,
refresh AWS SSO credentials, retain remote configuration during refresh failures, and improve
ChatGPT cache-affinity headers. File reads gain streaming and range support, and PTY connections
validate origin and location before upgrading. Client service-ensure decisions are refactored;
the extension only uses service discovery and retains its own managed startup. Remote pairing, plugin
runtime packaging, Office previews, desktop, TUI, and GUI changes need no OpenCode adaptation.

All 851 focused adapter, provider-dialog, credential-store, startup/server, state, and transport
unit tests passed. Lint, lint check, formatting, both TypeScript checks, and the build passed.
The isolated VS Code `v2-first-run` scenario passed against the published 2.0.25 CLI, including
activation, managed ownership, health, and event-stream connection.

The released-server matrix passed 122 checks, failed five, and skipped 25 platform- or
family-specific checks. All 36 applicable checks passed on v2.0.25, with two skips.
The five shared compatibility unit tests passed after the matrix finished.

These are previously documented recovery failure signatures, not new HTTP-contract changes:

Complete matrix logs are under `artifacts/opencode-adapters/run-ZrPK6E/`.
Live Azure/AWS sign-in and full visual streaming performance remain unverified by this bump.

### 2.0.24 compatibility review

Reviewed v2.0.23 to v2.0.24, `9e96aacd64` through `bd55d4895f`.
Public HTTP routes, generated request clients, protocol/schema declarations,
SSE names and payloads, session/message records, permissions, and forms consumed
by the extension are unchanged. The client shares service-probe and startup-attempt
bookkeeping between its Promise and Effect implementations; the extension owns its
transport and managed startup and does not call those helpers. No adapter changes
are required.

Runtime changes harden portable Bash and PowerShell permission scanning, stop
instruction discovery at case-variant Windows project roots, preserve subagent
text-block boundaries, report MCP OAuth token-exchange failures in the callback,
and filter non-text models from the catalog and default selection. Provider
updates add native Vercel AI Gateway routing, GitLab Duo reasoning variants,
Azure completions-shaped routing, and AI SDK v6 provider installation defaults.
ChatGPT subscription discovery temporarily uses a bundled model allowlist instead
of its remote model catalog; legacy OpenAI OAuth methods are relabeled Codex.
These changes need no OpenCode adaptation. ACP, GUI, TUI, and styling changes are
optional parity work.

The complete matrix logs are under `artifacts/opencode-adapters/run-AjZS5C/`.

The isolated VS Code `v2-first-run` startup scenario passed against the published
2.0.24 CLI, including activation, managed ownership, health, and event-stream connection.
All 197 focused adapter/auth/state and compatibility unit tests and 682
startup/server/admission/transport unit tests passed. Formatting, both TypeScript
checks, and the build passed. Lint and lint check passed with an existing `no-shadow`
warning in `e2e/tests/picker-opening.spec.ts`.
The five shared compatibility tests also passed after the adapter matrix finished.

### 2.0.23 compatibility review

Reviewed v2.0.22 to v2.0.23, `d259ae7163` through `9e96aacd64`.
The API adds optional persistent-terminal capabilities to server info, a VCS
initialization route, and structured `LocationNotFoundError` 404 responses for
missing workspace directories. Existing successful HTTP responses, consumed
SSE payloads, session/message records, permissions, and forms remain compatible.
Removed legacy question declarations and the session-event attachment re-export
are not consumed by the extension. No adapter changes are required.

Runtime changes improve shared-service startup/replacement and terminal handoff,
Homebrew update selection, Windows installer shell selection, formatter config
merging, skill invocation controls, and transient MCP connection/catalog retries.
Summary compaction now honors its configured agent model. Native Cohere, Venice,
and Google Interactions providers and refreshed model metadata need no OpenCode
adaptation. ACP and GUI extension changes are optional parity work.

### 2.0.22 compatibility review

Reviewed v2.0.21 to v2.0.22, `dd2af0e5fc` through `d259ae7163`.
Session creation adds an optional native `parentID` and a missing-parent 404.
The extension retains local parent annotations across its supported v2 range; adopting
native child creation is optional parity work. Provider configuration now accepts
partial model capabilities and `headerTimeout`/`chunkTimeout` values of `false`.
Worktree errors add `_tag` while retaining `name` and `data`. The removed
`ide.installed` event was unused. Existing HTTP routes, consumed SSE payloads,
session/message records, permissions, forms, service discovery, and managed
`serve` startup remain compatible. No adapter changes are required.

Runtime updates default provider header and chunk timeouts to five minutes and
cap automatic timeout retries at three. Azure deployment discovery, Alibaba and
DigitalOcean prompt caching, Bedrock tool images, Claude capability defaults,
MCP disconnection diagnostics, and provider rejection details improve without
changing the extension's integration. CLI upgrade locking and periodic TUI update checks,
ACP forms/workspace support, and the GUI extension refactor require no adaptation.

### 2.0.21 compatibility review

The replacement-server startup fixture now probes `/api/status` on v2.0.5;
its previous `/api/info` readiness check could never succeed on that release.
Ordinary production health fallback already supports both endpoints. The rerun
exposed a separate v2.0.5 ownership-recovery failure: the replacement attaches as
`unmanaged` instead of `current-host`. Credential-backed replacement recovery
still probes only `/api/info`; supporting `/api/status` there needs a targeted
follow-up that preserves its identity and authentication checks.

V2.0.5 also failed the stalled-turn steering test because three user messages
entered the transcript instead of two after steering resumed. Diagnose its inbox
admission/resume behavior before changing the adapter. Both cases pass on
v2.0.21. The floor remains unchanged, but this run is not a full v2.0.5
compatibility pass.

### 2.0.20 compatibility review

Reviewed v2.0.19 to v2.0.20, `f02c30eb55` through `8d8a7bc844`.
The API adds credential list/create routes, optional connection authentication
status, and optional provider response bodies on structured errors. Existing
HTTP routes, SSE names, session/message records, forms, and configuration keys
consumed by the extension remain compatible. The extension already reads diagnostic messages
and refreshes catalogs on integration updates. No adapter changes are required.

Runtime changes add ChatGPT token-sharing authentication, improve Console SSO
and expired-credential diagnostics, restrict database file permissions, and
apply rejection feedback to parallel permission requests. Provider updates
cover cache controls, Bedrock thinking signatures, Mistral reasoning streaming,
and Cloudflare Workers AI variants. CLI credential import/export and optional
shared-service disabling do not change the extension's managed `serve` startup.
Dedicated connection-status UI and token-sharing dialogs are optional parity work.

### 2.0.19 compatibility review

Reviewed v2.0.18 to v2.0.19, `39021dfd67` through `f02c30eb55`.
The client, protocol, schema, HTTP routes, and SSE contracts are unchanged.
Session/message records, permissions, forms, and configuration keys consumed by
the extension remain compatible. No adapter changes are required.

Compaction now sizes requests against the model window and retries oversized
requests with shorter history. Native compaction no longer falls back to a local
summary. The default buffer becomes 10% of the window, with a 16,000-token minimum
for windows of at least 32,000 tokens; explicit buffer settings still apply.
Provider updates improve cache affinity for child and forked sessions, Gemini
tool-call replay, Cloudflare configuration, and xAI reasoning variants. Shell
tools receive agent and session environment variables. CLI authentication, TUI,
and AI media changes require no OpenCode adaptation.

### 2.0.18 compatibility review

Reviewed v2.0.16 to v2.0.18, `ac2426e103` through `39021dfd67`.
The client and protocol add pairing endpoints, and shell records gain an optional
`signal` field. Existing Basic authentication remains supported; unauthorized
responses now include a structured error body. The extension checks HTTP status codes and
requires no transport or adapter changes for these additions.

### 2.0.15 compatibility review

Reviewed v2.0.14 to v2.0.15, `8864eb507e` through `a25d304201`.
The API adds optional metadata to session updates, the `session.metadata.updated`
event, and project `time.active`. These additions require no adapter change.
The extension continues to store its metadata overrides locally across the supported v2 range;
adopting native metadata updates is separate compatibility work for older servers.

The Promise client now preserves base URL path prefixes and throws declared API
errors as `Error` instances. The extension uses its own HTTP transport and the unchanged
client service-discovery API. Existing HTTP routes, SSE envelopes, transcript records,
configuration, model catalogs, and permission/form contracts remain compatible.

### 2.0.14 compatibility review

Reviewed v2.0.12 to v2.0.13, `6f655dcbab` through `be4e5a6d06`.
The 2.0.13 API adds `method: "key" | "oauth"` to credential connection
records. The extension reads their type and ID and accepts the additional field. HTTP
routes, SSE envelopes, session/message records, and permission/form contracts
consumed by the extension require no adaptation.

V2 also updates server-side Console policy enforcement, AI SDK HTTP hooks,
subagent prompt-cache affinity, MCP OAuth behavior, and CLI upgrade diagnostics.
The web-shell authentication change retains authentication on API routes.
Desktop pairing, provider sign-in presentation, and TUI tabs
do not require changes to the extension's adapters.

Reviewed v2.0.13 to v2.0.14, `be4e5a6d06` through `8864eb507e`.
Client, protocol, schema, server, and CLI source contracts are unchanged.
The release refreshes model metadata, fixes desktop IPC serialization and the
TUI project list, and adds Console API documentation. No adapter change is required.

### 2.0.12 compatibility review

Reviewed v2.0.11 to v2.0.12, `991b727eb8` through `6f655dcbab`, and the preceding
v2.0.10 to v2.0.11 range to catch up the implementation notes. The client, protocol, schema,
and server packages change only their version numbers across these releases. The HTTP routes,
SSE envelopes, configuration shapes, and session/message, permission, and form contracts
consumed by the extension are unchanged. No adapter change is required.

Upstream restores Anthropic thinking-budget variants, refreshes model metadata, forwards
Promise-tool cancellation, and reports fatal CLI startup causes on stderr. The extension already
preserves the server's variants and reads both startup output streams. The preceding release
also fixes provider WebSocket fallback and error decoding, honors session permissions during
skill and MCP discovery, and adds Vite+ installation support to the CLI updater. These changes
run in OpenCode and use the extension's existing integration.

### 2.0.10 compatibility review

Configured model prices now use the same normalization as native catalog prices, including
single-price objects, tier arrays, and omitted cache rates. Partial configured limits preserve
resolved limits instead of replacing them. The adapter bootstrap check verifies that config-only
providers remain available for model selection; the `connected` list represents integration
connections and is not an availability check. Published-server fixtures also verify configured
model prices and limits.

### 2.0.8 compatibility review

The v2.0.7 to v2.0.8 release diff does not change the HTTP routes, event payloads,
permissions and questions, or session, message, and part contracts consumed by the extension. Its generated
client change expands an experimental configuration policy action, while its other client and core
changes affect upstream UI tool reconciliation and attachment error labels. No OpenCode adapter change is
required.

### 2.0.7 compatibility fixes

- Default-mode sends preserve session-scoped Always approvals. V2 replaces session permission rules,
  so the previous pre-send empty-rule update erased saved allowances. Explicit mode changes still
  apply their rule updates. The released permission engine does honor session rules; the older
  upstream source checkout used at the time did not represent that released behavior.
- V2's `The user declined this tool call` error uses the extension's permission-rejected presentation and
  remains outside compact completed-work groups.
- Step-start events use the 2.0.7 `started` timestamp for provider-request timing, with the event
  timestamp as a fallback for older releases.
- Hidden authentication fields are omitted from interactive prompts and their defaults are submitted
  unless the caller supplies a value. Inactive conditional defaults remain omitted.

The v2.0.6 to v2.0.7 release diff also adds permission policy enforcement, waits for plugin activation
before listing integrations, and removes server-side update polling. These use existing OpenCode APIs.
The new experimental filesystem-write route and ACP/UI changes do not require adapter changes.
