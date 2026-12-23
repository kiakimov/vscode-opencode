# Architecture Guide

This document maps the current OpenCode codebase to the runtime behavior of the extension.

## High-Level Flow

1. VS Code activates the extension from `src/extension/extension.ts`.
2. Activation constructs `OpenCodeServer`, `ContextProvider`, and the `SidebarProvider` composition root, then registers commands. It does not connect to OpenCode yet.
3. `WebviewSession` resolves the view, shows a static loading document, restores host recovery state, and asks `SidebarProviderBridge` to render the final HTML with inline initial state and separate CSS/JS asset URIs.
4. `src/webview/index.tsx` mounts `AppRoot`; the runtime installs bridge listeners and sends `ready` to the extension host.
5. The host replays current context, config, status, recovery, and Ralph state, then lazily attaches to the local OpenCode service or the remote server. The extension never starts OpenCode.
6. Once the server is running, the webview loads sessions, agents, providers, MCP status, questions, and session statuses through the request bridge.
7. `RestProxy` handles allowed OpenCode and local `/opencode/*` requests, while `ServerEventBridge` forwards workspace-scoped SSE events.
8. The webview stores transport data and derives higher-level running, attention-needed, failed, and completed UI states.
9. Interrupted sessions can resume after reload, while Ralph loops continue independently in the extension host.

Server startup is deferred: activation only constructs `OpenCodeServer`; `SidebarProviderRuntime.ensureServerStarted()` issues the actual start when the UI first needs it.

## Dependency rules

Run `npm run check:architecture` when moving modules or adding imports. CI runs the same check.
`src/extension` and `src/webview` can each import `src/shared`, but cannot import each other.
Node and VS Code APIs belong in the host, and Solid belongs in the webview. Production modules
cannot import test code. Within the webview, `lib` cannot depend on `components`. For example,
`src/webview/lib/user-message-content.ts` parses messages for both rendering and search.

The check rejects static runtime cycles and reports cycles that require type-only imports
separately. Lazy imports still have to respect the runtime boundaries.

## Main Runtime Pieces

### Extension Host

#### `src/extension/extension.ts`

- Reads extension configuration from `opencode.*`
- Instantiates `OpenCodeServer`, `ContextProvider`, and `SidebarProvider`
- Registers the webview view provider and VS Code commands
- Sets the `opencode:activated` context key
- Does not start the OpenCode server directly; startup is deferred until the webview first needs it
- Moves released user-level values of renamed settings to their current keys through `migrateRenamedSettings()` in `renamed-settings.ts` before any setting is read; remote windows skip the move, and workspace values are read through fallbacks
- Registers a webview panel serializer for the `opencode.editor` view type so editor-tab chats are restored after reload

#### `src/extension/commands.ts`

Registers the VS Code command surface that surrounds the chat UI.

- `opencode.chat.focusInput` focuses the composer of the editor chat focused last, or opens a new editor chat; VS Code owns the generated `opencode.chat.focus` view command
- `SidebarProvider` mirrors webview focus into the `opencode:chatFocused` and `opencode:focusedChatSurface` context keys for keybindings
- `opencode.chat.statusBarClick`
- `opencode.chat.newSession`, `opencode.chat.newEditor`, `opencode.chat.newWindow`, and `opencode.chat.newTerminalEditor`
- `opencode.chat.searchSessions`
- `opencode.chat.abort`, `opencode.chat.previousSession`, `opencode.chat.nextSession`, `opencode.chat.navigateBack`, and `opencode.chat.navigateForward` act on the editor chat focused last, else the active chat tab. Focusing the session list keeps that target. `SidebarProvider.syncCommandContext()` mirrors its command state into `opencode:canAbortSession`, `opencode:canSwitchSessions`, `opencode:canNavigateBack`, and `opencode:canNavigateForward`
- `opencode.chat.navigateBack` and `opencode.chat.navigateForward` step through the browser-style history of sessions that editor chat showed
- `opencode.chat.openSettings`, `opencode.chat.openSkillSettings`, `opencode.chat.openMcpSettings`, `opencode.chat.openPluginSettings`, and `opencode.chat.openOpenCodeConfig`
- `opencode.chat.showFileDiffs` and `opencode.chat.hideFileDiffs`
- `opencode.chat.enableSingleChatTab` and `opencode.chat.disableSingleChatTab` store the window's mode in `workspaceState` and mirror it into the `opencode:singleChatTab` context key
- `opencode.server.restart` (**OpenCode: Reconnect to OpenCode**) reconnects, also when a connection is running
- `opencode.about`, `opencode.openGitHub`, and `opencode.openOpenCodeChangelog` (the OpenCode V2 release notes at `https://opencode.ai/changelog`)
- `opencode.showOutput`
- `opencode.openSourceControl`
- `opencode.generateCommitMessage`, `opencode.cancelCommitMessage`, and `opencode.walkThroughChanges`
- `opencode.agents.openGlobal`
- `opencode.agents.initializeProject`
- `opencode.chat.addToContext`
- `opencode.chat.addSelectionToContext`
- `opencode.chat.addTerminalSelectionToContext`
- `opencode.chat.addProblemsToContext`, also offered as a quick fix when problems context is enabled
- `opencode.chat.copyLinkText`, `opencode.chat.copyLink`, and `opencode.chat.copyPath` for webview context menus
- `opencode.chat.explainSelection`, `opencode.chat.reviewSelection`, and `opencode.chat.improveSelection`, which are registered but not contributed to menus

Chat and context commands route through `SidebarProvider` and `ContextProvider`; server, output, Source Control, About, and `AGENTS.md` actions use their corresponding extension-host services. `extension.ts` also registers `opencode.test.openPath`, only for the `file-link-open` sandbox scenario.

#### `src/extension/server.ts`

- Attaches to an OpenCode server that runs independently of the editor: the user's local service (`local`) or a loopback port (`remote`). The extension never starts, stops, updates, or restarts OpenCode
- Verifies the local service registration, credentials, listener account, health, and supported version before it publishes a running connection
- Connects to the OpenCode event stream at `/api/event` and routes detailed events to directory owners while projecting safe session catalog events across open workspace roots
- Emits `status` and `event` to the rest of the extension

The following modules in `src/extension` share the connection lifecycle:

- `open-code-process.ts` selects the endpoint. In `local` mode it reads `$XDG_STATE_HOME/opencode/service.json` and verifies the loopback URL, the password, and that the listener belongs to the same OS user and has the registered PID. It also resolves the local CLI for version checks and terminal actions.
- `server-connection-admission.ts` and `server-connection-monitor.ts` admit the listener's OS account before protected requests and monitor a confirmed connection in the background.
- `server-lifecycle.ts` tracks generations and cancellation for connection attempts and disposal.
- `server-recovery.ts` shares one connection result across waiting callers. It retries transient failures, then reports the error and reattaches when the local service is registered again or the remote port accepts connections again.
- `server-compatibility.ts` checks the version floor. `open-code-transport.ts` owns REST and SSE.

`hasSharedLocalAccess` is true only for a verified local service. `isAttachOnly` is its negation. File and configuration features, provider login in a terminal, editor MCP, automatic Recycle Bin cleanup, workspace path aliasing, and provider file observation require shared local access.

See [Windows startup](windows-startup.md) before changing these paths.

The transport delegates to `OpenCodeV2Adapter` in `opencode/v2/adapter.ts`, which maps the extension's existing request paths onto V2 routes. `opencode/v2/events.ts` translates v2 events into the extension's event vocabulary, `opencode/v2/projection.ts` maps v2 sessions, permissions, agents, models, and messages into shared contracts, `opencode/v2/session-state.ts` keeps OpenCode metadata and fallback state for servers without native archive support, and `opencode/v2/background-work.ts` tracks background tools and jobs. `opencode-api-capabilities.ts` reads the server's OpenAPI document for optional features such as session archiving and saved-permission editing. See [OpenCode V2 support](opencode-v2-support.md).

Important behavior:

- Workspace-sensitive requests carry an authoritative directory through both the request bridge and OpenCode transport. `RestProxy` resolves the persisted session-history preference, aggregates lists and statuses using exact-directory, project, or cross-project catalogs, and filters cross-project catalogs to the selected directory for Nested scope. This includes sessions from nested Git projects without exposing sibling directories. It filters hidden and recycled sessions before global sorting and pagination, then authorizes direct session operations from the validated catalog. Permissions, questions, messages, tools, and diffs remain directory-owned.
- On macOS and Linux, `OpenCodeTransport` sends a verified local service the physical (symlink-resolved) workspace directory, matching a terminal-launched OpenCode TUI, and restores the editor's symlinked spelling in single-line path values from responses and events. The rest of the extension keeps comparing VS Code paths. Windows and attach-only servers receive exact editor paths.
- If the SSE stream drops while the server is running, the extension retries with exponential backoff.
- If the event stream drops but REST still works, the extension marks the event stream as degraded so the UI can show a reconnecting banner.
- If the connection fails, the extension retries transient failures a bounded number of times. Then the chat shows the error with Reconnect, Open Settings, and Show Output, and recovery continues in the background without prompts.

#### `src/extension/context-provider.ts`

- Watches editor focus, selection changes, diagnostics, and workspace folder changes
- Maintains the current `EditorContext`
- Captures terminal selection by temporarily invoking the VS Code terminal copy command
- Reads and opens files requested by the webview

Clipboard-sensitive terminal capture is implemented here: The extension reads the terminal selection, then restores the previous clipboard contents when possible.

#### `src/extension/sidebar-provider.ts`

This is the main extension-side coordinator.

- Composes `WebviewSession`, `SidebarProviderBridge`, `MessageRouter`, `RestProxy`, `ServerEventBridge`, and `RalphHost`
- Connects focused services for context files, dropped files, search, provider limits, provider-file observation and revalidation, exports, usage reports, commit messages, diff and tool-output documents, queued messages, title fallback, pins, hidden sessions, and the recycle bin
- Uses `SessionStateManager` to drive failure, permission, question, and completion notifications and the status bar
- Keeps routing and lifecycle ownership in the focused components rather than implementing those concerns directly

Supporting host components define the main boundaries:

- `src/extension/webview-session.ts`: webview resolution, recovery snapshots, initial state, ready/visibility handling, and queued commands
- `src/extension/sidebar-provider-bridge.ts` and `webview-html.ts`: resource URIs, CSP, HTML, and extension/webview posting
- `src/extension/webview-host/message-decoder.ts`: validates inbound messages against the message inventory. Sibling modules handle API and external URL policy, body limits, queued messages and Ralph input.
- `src/extension/message-router.ts` and `sidebar-provider-actions.ts`: validated webview command dispatch
- `src/extension/rest-proxy.ts`: ordered dispatch, authorization, cancellation, queue leases and cleanup. `src/extension/rest-proxy/request-context.ts` carries request scope into `handlers/`. `session-catalog.ts` selects authorized sessions and `session-details.ts` loads scoped details.
- `src/extension/provider-limits/`: provider adapters, quota polling, shared coordination and status bar integration
- `src/extension/thumbnails/`: thumbnail requests, shared service, worker and their protocol
- `src/extension/hidden-session-manager.ts`: internal helper-session identification, user-visible
  filtering, and stale permission-judge cleanup
- `src/extension/server-event-bridge.ts`: server status and event normalization; `SidebarProvider` keeps detailed events directory-scoped and broadcasts sequence-free lifecycle/status summaries across open roots
- `src/extension/ralph-host.ts`: persisted Ralph execution independent of webview lifetime
- `src/extension/commit-message-service.ts` and `usage-report-service.ts`: repository-aware commit generation and retained-history usage reports
- `src/extension/queued-message-store.ts`: authoritative workspace-state persistence for queued prompts and attachment data
- `src/extension/provider-file-refresh-controller.ts`: OpenCode config file observation for a verified local service. Observed edits only refresh provider lists. The extension's own configuration changes reload the shared service (`/global/dispose` or `/instance/dispose`) when no session is busy
- `src/extension/session-diff-document-provider.ts` and `tool-output-document-provider.ts`: read-only editor documents opened from the webview
- `src/extension/session-transfer-catalog.ts`: persisted links to sessions that moved to another directory, so the origin workspace keeps listing them until the link is hidden
- Permission review: `auto-approve-judge.ts` evaluates eligible automatic decisions behind `/opencode/permission/judge`, using the chat-model judge, direct TypeSafe Jev (`jev-decisions.ts`), or an OpenCode-hosted v2 decision model (`native-decisions.ts`). `decision-providers.ts` owns the TypeSafe credential and the `opencode.permissions.decisionModel` selection, `permission-review-policy.ts` holds the prior-decision wording every reviewer shares, `native-permission-rules.ts` evaluates native permission rules and appends non-redundant allow rules, and `server-memory-permission-store.ts` persists server-memory permission rules per server. See [Permission Lifecycle And Safety](permission-lifecycle.md).
- Helper generation: `one-shot-generation.ts` provides v2 stateless generation for title fallback, commit messages, follow-up suggestions (`followup-service.ts`), change walkthroughs (`walkthrough-service.ts`), and background-process classification. Title fallback and commit messages fall back to helper sessions when it is unavailable; walkthroughs require it. `prompt-completion-service.ts` serves inline prompt suggestions without an agent run or utility session. See [Stateless helper generation](helper-generation.md).

It also exposes the OpenCode extension-host API namespace, `/opencode/*`. `OC_VSCODE_API_ENDPOINTS` and `OpenCodeSessionEndpointAction` in `src/shared/protocol.ts` are the canonical inventory; representative routes include:

- `GET /opencode/provider-limit`
- `POST /opencode/plan/open`
- `GET /opencode/opencode-config`
- `POST /opencode/opencode-config/model-routing`
- `GET /opencode/workspace-file`
- `GET /opencode/workspace-file/pick`
- `GET /opencode/workspace-path/resolve`
- `POST /opencode/permission/judge`
- `GET /opencode/permission/judge/model`
- `GET /opencode/session/:sessionID/diff-summary`
- `GET /opencode/session/:sessionID/step-files`
- `POST /opencode/session/:sessionID/pin`
- `POST /opencode/session/:sessionID/rename-if-untitled`
- `POST /opencode/session/:sessionID/activate`
- `DELETE /opencode/session/:sessionID/delete`
- `GET /opencode/session-trash`
- `POST /opencode/session-trash/:rootID/restore`
- `DELETE /opencode/session-trash/:rootID/delete`
- `DELETE /opencode/session-trash`

Other endpoint groups cover local and remote images, prompt completion, model pricing, startup diagnostics, OpenCode config permissions, global permissions, and provider disabling, MCP defaults and config, permission allow scopes and server-memory rules, decision providers, citation paths and symbols, copied-selection matching, workspace problems, session-history scope, and hiding transferred sessions. Session actions also include location, reference, follow-up usage, permission mode, pin reordering, and todos.

Those paths share the same `api/request` bridge as OpenCode REST calls, but the extension host resolves them locally instead of forwarding them to OpenCode.

Commit-message generation is invoked by a VS Code command. Usage reports, opening a session in the OpenCode TUI, and read-only tool-output documents use dedicated webview messages rather than `/opencode/*` routes.

Drag and drop has two paths here.

- Path-based drops are normalized and attached directly.
- Content-only drops are written into a temporary `opencode-drops` directory before being attached.

Besides the sidebar view, `SidebarProvider` hosts chats in editor tabs (`opencode.chat.newEditor`) and in compact auxiliary windows (`opencode.chat.newWindow`, which moves a new editor chat into its own window). Each editor panel gets its own `WebviewSession` endpoint.

Host extension context providers, the syntax highlighting worker, and the thumbnail runtime are covered in [Host extensions](host-extensions.md), [Syntax highlighting worker](highlight-worker.md), and [Thumbnail runtime and distribution](thumbnail-distribution.md).

#### `src/extension/session-state-manager.ts`

Tracks extension-side session attention and completion state independently from the webview.

- Records pending permissions and questions
- Tracks completed background sessions
- Persists state that needs to survive webview reloads
- Drives the status bar item and notification behavior

### Shared Layer

#### `src/shared/protocol.ts`

Defines:

- `EditorContext`
- `DroppedFile`
- `ServerStatus`
- extension-to-webview messages
- webview-to-extension messages

The protocol is intentionally transport-oriented. Shared OpenCode domain and event types such as `Session`, `Message`, and `Part` live in `src/shared/opencode-types.ts`. `src/webview/types/index.ts` re-exports those contracts for webview consumers.

Next to the `/opencode/*` namespace, the architectural choice is explicit: The extension treats the extension host as the authorization and routing boundary. It forwards raw detailed events only to the endpoint that owns their execution directory, projects safe session lifecycle/status summaries across open roots, and serves local `/opencode/*` requests. The webview derives UI facts like pending attention and recycle-bin views from those transport primitives plus targeted REST reloads.

#### `src/shared/context-files.ts`

Handles attachment semantics.

- Normalizes and merges line ranges
- Avoids duplicate context entries for the same path
- Formats selection references such as `[Selection from path lines 12-20]`
- Lets the composer subtract already-attached ranges from the live editor selection

### Webview

#### Boot

`WebviewSession` builds `InitialWebviewState`, and `SidebarProviderBridge` passes it to `webview-html.ts` for safe inline serialization. The document installs a minimal pre-bundle failure fallback before loading `dist/webview/webview.mjs` and `webview.css` as separate webview resources.

That initial state includes:

- theme
- server status
- editor context
- terminal selection
- dropped files
- config such as the session list options and the default permission mode
- whether the extension host is remote
- interrupted session IDs
- pending permission and question snapshots
- recycle-bin entries, pinned session IDs, and queued-message snapshots

`src/webview/index.tsx` mounts `AppRoot` and preserves a generic reload fallback for bootstrap failures. `src/webview/App.tsx` then shows:

- `WorkspaceLoading` while a running connection restores its initial data
- `Chat` when the server is running and providers are available
- `ServerStatus` otherwise

#### State

`src/webview/lib/app-state.ts` owns the central Solid state. `src/webview/lib/state.ts` is its compatibility barrel, and focused facades under `src/webview/lib/stores/` group app, session, composer, routing, permissions, UI, and Ralph operations for the runtime.

It stores:

- sessions and session status
- messages and streaming state
- todos, permissions, questions, and diffs
- selected agent/model/variant
- selected MCPs per session
- hidden providers and models
- pinned models and local model display names
- provider authentication methods and reconnect state
- permission modes
- current-document context toggles
- explicit files, pasted images, native PDFs, terminal selections, and attached diagnostics
- failed-session and usage-limit state
- skipped plan-session markers
- queued follow-up messages
- the unsent composer text draft

Browser preferences, composer text, and explicit file or folder draft attachments are persisted through `BrowserPersistence`, which reads VS Code webview state first and mirrors values to `localStorage`. Model visibility, additions, pins, display names, and remembered variants are UI preferences that do not modify OpenCode model IDs; the extension host persists and broadcasts their shared snapshot so sidebar and editor webviews stay consistent. The authoritative queued-message snapshot, including image, PDF, terminal, diagnostic, and file attachment data, is also stored in extension-host workspace state.

Ralph loop state is owned by the extension host (`src/extension/ralph-host.ts`, persisted in the workspace Memento). `src/webview/lib/stores/ralph-store.ts` is a render mirror fed by `ralph/state` broadcasts, with optimistic local updates for immediate dashboard feedback.

#### OpenCode integration

`src/webview/hooks/useOpenCode.ts` is the stable public export surface. Runtime composition lives in `src/webview/hooks/runtime/open-code-runtime-instance.ts`, with focused operations and effects under `src/webview/hooks/session/`.

Responsibilities:

- react to extension messages such as `server/status` and `context/update`
- subscribe to OpenCode events forwarded from the extension host
- fetch initial data from OpenCode REST endpoints
- send prompts, undo, abort, compact, fork, plan handoff, and permission/question responses
- derive todo state from message tool parts, with `todo.updated` acting only as a resync trigger
- synchronize per-session MCP selections with OpenCode
- recover interrupted sessions after reload when the previous run still looks incomplete

The runtime keeps a workspace-wide session catalog separate from the active execution directory, atomically activates a session's recorded directory before loading it, and handles stale loading recovery and model/provider limit refreshes. A session-history scope change invalidates extension-host catalogs and asks every webview runtime to reload session and recycle-bin state.

#### UI composition

Key components:

- `src/webview/App.tsx`: runtime installation and top-level loading, server-status, and chat selection
- `src/webview/components/Chat.tsx`: session filtering, navigation, and transport banners. The sidebar surface shows only the session list; an editor surface shows one chat
- `src/webview/components/chat/ChatWorkspace.tsx`: the session list of the sidebar, the active-chat shell of an editor tab, composer placement, and Ralph dashboard selection
- `src/webview/components/chat/ChatHeader.tsx` and `SessionListView.tsx`: headers, status filters, search, and session trees
- `src/webview/components/ChatInput.tsx`: owns composer DOM and wires up `chat-input/` modules for input, history, completions, attachments, model selection, editing, queueing and send modes
- `src/webview/components/MessageList.tsx`: owns transcript scrolling and coordinates measurement, navigation and user input. Under `message-list/`, `transcript-segments.ts` projects history and the live tail, `row-metrics.ts` maintains the height cache, and `virtual-range.ts` selects mounted rows. `anchor-capture.ts` reads geometry and `history-loading.ts` coordinates each prepend with the active scroll owner.
- `src/webview/components/message-list/MessageRows.tsx` and `VirtualizedContent.tsx`: row rendering and virtualization
- `src/webview/components/message-list/MessageListChrome.tsx`: sticky prompt chrome and conversation-turn navigation
- `src/webview/components/Message.tsx` and `MessagePart.tsx`: assistant/user message and tool-part rendering
- `src/webview/components/MarkdownRenderer.tsx`: sanitized Markdown, file and session links, syntax highlighting, and Mermaid rendering
- `src/webview/components/PermissionPrompt.tsx`: inline approval UI
- `src/webview/components/ToolCall.tsx`, `src/webview/lib/assistant-activity.ts`, and
  `src/webview/components/message-list/assistant-dialog.ts`: tool-state presentation, activity
  compaction, and turn summaries, including explicit permission-rejection evidence
- `src/webview/components/QuestionPrompt.tsx`: inline question UI
- `src/webview/components/TodoList.tsx`: task progress surface
- `src/webview/components/DiffView.tsx`: file change summaries
- `src/webview/components/ModelsPanel.tsx`: model visibility, model routing, and provider connection management
- `src/webview/components/ProviderConnectionDialog.tsx` and `ProviderDisconnectionDialog.tsx`: OpenCode-backed API-key/OAuth connection, credential removal, and terminal fallbacks
- `src/webview/components/ralph/RalphForm.tsx`: Ralph loop setup form for plan path, iteration cap, model selection, and prompt-template overrides
- `src/webview/components/ralph/RalphDashboard.tsx` and `RalphIterationCard.tsx`: manager-session dashboard, controls, stop reasons, and per-iteration summaries

`MessageList` has coupled identity, height, pagination, visible-anchor, and scroll-ownership
requirements. Read [Message List Virtualization](message-list-virtualization.md) before changing that
area.

## Ralph Loop Flow

Ralph is a plan-driven orchestration layer that runs on the extension host, so in-flight loops keep executing while the sidebar is hidden and resume after a window reload without waiting for the webview.

- `src/shared/ralph.ts` defines Ralph run, iteration, model-selection, token-summary, and stop-reason types.
- `src/shared/ralph-runner-core.ts` contains the host-agnostic loop; all environment access (OpenCode requests, idle events, plan reads, run store) goes through injected ports so the same loop runs on the extension host, in the e2e harness, and against fakes in unit tests.
- `src/extension/ralph-host.ts` instantiates the loop over `OpenCodeServer`, persists runs in the workspace Memento, reattaches persisted running loops on activation, and broadcasts `ralph/state` snapshots to the webview.
- `/ralph` opens `RalphForm`, which creates a manager session, sends an anchor message with the loop config, and starts the runner. `src/webview/components/ralph/ralph-runner.ts` is a thin proxy that forwards start/stop/pause/resume to the host via `ralph/*` messages and applies optimistic mirror updates.
- The loop creates one child session per iteration under the manager session, builds the iteration prompt from the plan document plus the previous iteration summary, and waits for the child to go idle.
- Verification is intentionally split into a second turn. After the main work settles, the manager sends a dedicated verification prompt and parses `<name>: PASS|FAIL|SKIPPED` lines back out of the final assistant report.
- If verification fails, the runner can spawn up to two repair child sessions for that iteration. Repair sessions stay under the same manager session so their history does not pollute the original iteration session.
- Stop conditions come from plan content and runner state: an explicit `DONE` marker with no failure in the latest completed verification, a manual stop, an iteration error, or the iteration limit. Passing iterations do not stop the loop without `DONE`. Reaching the limit while the plan still has unchecked items or failed verification marks the run as `incomplete` (not `done`, and not the harder `failed` reserved for true iteration errors).
- `Chat.tsx` and `ChatWorkspace.tsx` treat Ralph manager sessions specially: manager sessions render the Ralph dashboard, Ralph roots are tagged in the session list, and navigating back from an iteration child session returns to the owning Ralph dashboard.

## Request And Event Flow

The lists below show representative traffic rather than every protocol variant. The `ExtensionMessage` and `WebviewMessage` unions in `src/shared/protocol.ts` are the canonical inventory.

### Webview to extension

The webview sends:

- `api/request` for OpenCode REST calls
- `workspace/select`, `commands/state`, and `queued-messages/update` for workspace, command, and queue synchronization
- `files/search`, `files/pick`, `files/drop`, `files/drop-content`, `files/remove`, and `files/clear` for context management
- `vscode/open`, `vscode/open-text`, `vscode/open-external`, and `vscode/open-settings` for editor integration
- `session/export` and `session/open-in-opencode` to export or hand a session to the OpenCode TUI
- `usage/report` to open recent or retained all-time usage accounting in a Markdown document
- `terminal/run` to launch setup commands such as `opencode auth login`
- `providers/watch`, `providers/refresh`, `providers/auth-changed`, `config/update`, and `webview/focus` for provider, preference, and focus synchronization
- `ralph/*` for host-owned Ralph lifecycle and state synchronization

### Extension to webview

The extension sends:

- `server/status`
- `server/event`
- `providers/refresh` and `providers/status` for provider invalidation and pending-refresh state
- `context/update`
- `terminal-selection/update`
- `files/dropped` and `files/removed`
- `config/update` and `api/response`
- `theme/update`
- `command/*` messages for session navigation and actions
- `ralph/state`

### Prompt construction

When the user sends a message, the send operations in `src/webview/hooks/session/session-send.ts` build prompt parts from current UI state.

Typical part sequence:

1. user text
2. skill references named in the text
3. host-extension contexts; see [Host extensions](host-extensions.md)
4. database context, unsaved editor text, or the active file or active selection marker, if current-document context is enabled for the session and no host-extension context replaces the document
5. automatic editor problems, when problems context is enabled
6. terminal selection block
7. explicitly attached diagnostics and inline problem references, when problems context is enabled
8. explicit context files and folders, pasted images, and native PDFs in attachment order; images require vision support, while unsupported or unknown PDF input blocks sending without a path-reference fallback. V2 also checks the native model catalog before PDF admission. See [PDF compatibility](pdf-compatibility.md).

This is where the extension turns live VS Code context into OpenCode-compatible prompt parts.

### OpenCode API namespace

`/opencode/*` is a documented extension-host namespace on top of the shared webview `api/request` transport. The routes below are representative; `OC_VSCODE_API_ENDPOINTS` in `src/shared/protocol.ts` lists them all.

- `/opencode/provider-limit` returns best-effort provider quota metadata for the current provider and model.
- `/opencode/plan/open` normalizes a plan response, saves it into the local OpenCode plans directory, and opens the file in VS Code.
- `/opencode/opencode-config` and `/opencode/opencode-config/model-routing` read and update OpenCode-managed OpenCode model routing.
- `/opencode/workspace-file`, `/opencode/workspace-file/pick`, and `/opencode/workspace-path/resolve` provide workspace-scoped file selection and path resolution.
- `/opencode/permission/judge` evaluates eligible automatic permission decisions in the extension host, while `/opencode/permission/judge/model` reports the model the extension resolves for that judge.
- `/opencode/session/:sessionID/*` handles diff summaries, pinning, conditional renaming, activation, and deletion, among the other session actions in `OpenCodeSessionEndpointAction`.
- `/opencode/session-trash` and its child paths expose the recycle-bin workflow managed by the extension host.

## Session And Attention Model

The extension distinguishes several session states in the UI:

- running
- attention needed
- failed
- completed

The extension host derives attention from server events such as:

- `permission.asked`
- `question.asked`
- `session.idle`

That information drives both:

- sidebar notifications
- the status bar item shown when the sidebar is hidden

The webview independently derives its attention and recycle-bin UI from transport data.

- `attention needed` is computed from raw `permission.*` and `question.*` events plus the initial pending snapshots embedded into the HTML payload.
- recycle-bin state is loaded through `/opencode/session-trash` instead of being mirrored through a second extension push channel.

The webview adds more derived states on top of that data.

- `failed` also includes usage-limit failures surfaced from message or status data.
- `completed` compares the latest reply marker with the read marker for every agent, including Plan.
- Parent sessions track sub-agent counts so the session menu and an open parent chat's header can branch into child work.

## Notable implementation details

- The webview JavaScript and CSS are bundled as separate local webview resources; only initial state and the small host bridge bootstrap are inline under a CSP nonce.
- File search uses `vscode.workspace.findFiles()` with a short-lived cache and ranking heuristic. In Git workspaces it filters the results to paths reported by `git ls-files --cached --others --exclude-standard`, so ignored files stay out of search.
- Session lists aggregate exact open workspace roots. Unrelated OpenCode history is rejected, and an optional webview filter narrows the catalog without changing execution scope.
- Queued follow-up prompts are persisted in extension-host workspace state and auto-dispatched once their owning session is connected and idle, including background sessions. The browser-side mirror excludes image-bearing entries from synchronous local storage.
- Message loads are windowed: opening a session fetches the newest 200 messages, reaching the top automatically prepends the next 200-message page while preserving the visible anchor, and the boundary banner becomes a `Retry` action only after a page request fails.
- Finder or browser drops that do not expose file paths fall back to temporary file writes in `opencode-drops`.
- The event stream can be degraded while REST remains healthy, so the UI treats live updates and request availability separately.
- Provider limits are best-effort metadata; they are not guaranteed for every provider or model.
- Provider connection management calls OpenCode's `/provider`, `/provider/auth`, provider OAuth, and `/auth/:providerID` endpoints through the existing request bridge. The extension host never receives API keys or authorization codes as dedicated protocol messages.
- Authentication failures are projected into provider reconnect state. The failed assistant response and Models view can open a provider-locked reauthentication dialog; after success, `providers/auth-changed` clears cached provider limits and refreshes provider state. OpenCode V2 reloads provider credentials itself.
- Ralph runs persist in the extension host's workspace Memento and reattach on activation, independent of webview lifetime; runs persisted by older builds in webview localStorage are migrated to the host through `ralph/sync`.
- Server startup is lazy and workspace-scoped, which keeps activation lightweight and helps multi-project use against a shared OpenCode instance.
