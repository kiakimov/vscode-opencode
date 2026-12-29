# Usage Guide

This guide covers the current OpenCode workflow inside VS Code.

## Open the extension

- Select `OpenCode` in its sidebar to see the session list. Chats open in editor tabs. Run `OpenCode: Focus Chat` to focus the chat you used last, or a new one.
- In VS Code and VSCodium, the extension defaults to the `Secondary Side Bar` so you can keep the editor visible while chatting.
- In Cursor, Windsurf, Devin, Trae, and Trae CN, new installations attempt a one-time move to the `Primary Side Bar` instead. Navigation preserves a working saved location and recovers inaccessible views in the Primary Side Bar.

VS Code forks have limited support. See [VS Code Fork Compatibility](vscode-forks.md) for details.

### Chat without opening a project

The extension also works in an empty VS Code window. It uses a persistent `scratch/` folder
under its [per-user state root](#local-state-files) for commands and relative paths.
No-project chats have their own directory-scoped history. Files in scratch survive
window reloads and are shared by empty windows for the same OS user on the same host.

The agent receives an explicit system instruction that no project is open and that
scratch is not a project root. Other repositories are not automatically in scope.
Normal tool permissions still apply; this mode is not a filesystem sandbox.
Opening a project restores the usual workspace scope. Project AGENTS.md initialization
requires an open project.

## First Run And Connection

The extension connects to an OpenCode V2 server that you run. It never installs, starts, stops, updates, or restarts OpenCode. Install the [OpenCode v2 CLI](https://opencode.ai/v2/docs/) on the machine where the extension runs. With npm, the command is:

```sh
npm install -g --allow-scripts=@opencode/cli @opencode/cli
```

The `--allow-scripts` flag lets OpenCode install its platform binary. npm 12 skips this step by default.

Then start the OpenCode service:

```sh
opencode service start
```

Open the extension. If no verified service is registered, the chat shows **OpenCode is unavailable** with the message `No verified local OpenCode V2 service. Run "opencode service start", then reconnect the extension.` Start the service, then select **Reconnect**. The extension also reattaches automatically when the service is registered again. **Open Settings** opens the OpenCode settings, and **Show Output** opens the connection log.

If OpenCode offers a free model, you can start without signing in. Otherwise, choose a service and follow its sign-in steps. You can also connect from the Models view or log in from a terminal:

```sh
opencode auth login
```

From inside the extension, `/connect` opens the provider connection dialog. Use `opencode auth login` when a provider does not expose a supported embedded method. If you selected a custom executable such as `opencode2`, use that executable in terminal commands too.

The extension does not connect at extension activation time. It connects the first time the chat view needs OpenCode. `opencode.server.mode` selects the server:

- `local` (default) attaches to the OpenCode V2 service on the VS Code extension host. The extension reads the service registration in `$XDG_STATE_HOME/opencode/service.json` (default `~/.local/state/opencode/service.json`). It verifies the loopback URL and the password in the registration. It also verifies that the listening process belongs to your OS user and has the registered PID. The extension uses the registered port, not `opencode.server.port`.
- `remote` attaches to `http://127.0.0.1:<opencode.server.port>`, default port `4096`, such as a Docker port or an SSH tunnel. The extension uses only the server API.

Reload the window after you change the mode. A saved `"managed"` value from an earlier release reads as `"local"`. A legacy `opencode.server.autoStart: false` reads as `"remote"`, and any other `autoStart` value reads as `"local"`.

A verified local service shares this machine's files with the extension. This enables Skill and MCP defaults in **Manage Skills** and **Manage MCPs**, permission and model edits in OpenCode configuration files, global AGENTS.md editing, provider login in a terminal (`opencode auth login`), editor MCP, automatic Recycle Bin cleanup, workspace path aliasing, and observation of OpenCode configuration files. Remote connections do not have these features.

If the connection fails, the extension retries transient failures. Then it shows the error with **Reconnect**, **Open Settings**, and **Show Output**, and continues to check in the background. The extension reattaches automatically when the local service is registered again or the remote port accepts connections again. Background checks use saved credentials but never show a credential prompt or a consent dialog. Consent for a listener whose OS user the extension cannot verify covers one connection, so reattach to it with **Reconnect**. Run `OpenCode: Reconnect to OpenCode` to reconnect at once, also when a connection is running.

For an external connection, see the [attach-only limits](docker-server.md#feature-availability-in-attach-only-mode). Set `opencode.server.mode` to `"remote"` and `opencode.server.port` to the forwarded port. For example, start the external server with:

```sh
opencode serve --port 4096
```

For Docker or a separate remote server, read the [advanced setup guide](docker-server.md), including its limitations, before configuring the connection.

The extension uses the local CLI to show its version in About and the status bar and to open sessions or provider login in a terminal. If the CLI is installed somewhere that is not on `PATH`, set `opencode.server.command` to the executable path.

When `opencode.server.command` is empty, the extension searches `PATH` and common install locations for `opencode2` first, then falls back to `opencode`. Check the selected executable with `--version`; its name does not determine its API version.

On native Windows, download the standalone v2 CLI from the [install page](https://opencode.ai/v2/docs/), which does not currently support Windows package managers. Add the executable to `PATH` or set `opencode.server.command` to its path. Run the service and authentication commands in a Windows terminal. The extension runs on the local Windows extension host and looks for the Windows CLI. Native OpenCode data is under `%USERPROFILE%\.local\share\opencode`.

For WSL, open the project in a VS Code WSL window, then install, authenticate, and start OpenCode inside that distribution. A WSL window runs the extension and OpenCode on the Linux extension host, where data is under `~/.local/share/opencode`. A CLI installed only on Windows is not available to that host, and a CLI installed only in WSL is not available to a native VS Code window.

### Choose and update OpenCode

| Version | Minimum supported | Tested with this release | npm package |
| --- | --- | --- | --- |
| OpenCode V2 | 2.6.5 | 2.6.7 | `@opencode/cli` |

OpenCode v2.0.5 lacks the API the extension uses to reload global configuration. If you're still using it, let active sessions finish and update OpenCode before reconnecting.

The extension does not update OpenCode. `OpenCode: About` shows when a newer tested version is available, with the update command for your installation method. For an npm installation, update with `npm install -g --allow-scripts=@opencode/cli @opencode/cli@latest`. Use the original installer for other installation methods. Standalone installations should use the current download from the install page if the CLI cannot determine its installation method.

An update replaces the executable on disk, but a running service keeps running the old version. Let active work finish in all clients, restart the OpenCode server with its own tools, then run `OpenCode: Reconnect to OpenCode`. Confirm the server version in `OpenCode: About`. If it is still old, run your selected executable with `--version`. An old `opencode2` takes precedence over `opencode` when `opencode.server.command` is empty. If you changed `PATH`, fully close and reopen VS Code so it picks up the new environment.

OpenCode V2 reads native configuration fields such as `agents`, `permissions`, and `mcp.servers`. It also accepts the legacy configuration format, with fields such as `agent`, `permission`, `small_model`, and `prompt`.

### OpenCode V2 limitations

- OpenCode V2 does not expose session sharing or an OpenCode LSP service. VS Code Problems remain available as explicit context.
- V2 cannot patch arbitrary session metadata. The extension keeps session annotations in `opencode-v2/` under its per-user state directory, described below. These annotations are local to the extension and are not synchronized to other OpenCode clients.

See [OpenCode V2 support](opencode-v2-support.md) for adapter details and verification coverage.

## Local state files

The extension uses one per-user state root for files shared across editor windows and distributions:

- macOS: `~/Library/Application Support/OpenCode for VS Code/`
- Windows: `%LOCALAPPDATA%\OpenCode for VS Code\`, defaulting to `~/AppData/Local/OpenCode for VS Code/`
- Linux: `$XDG_STATE_HOME/opencode-vscode/`, defaulting to `~/.local/state/opencode-vscode/`

The root is separate from the state directories of OpenCode itself.

Relative or empty `LOCALAPPDATA` and `XDG_STATE_HOME` values are ignored for new paths.
The root contains `scratch/` for no-project files, `servers/` for editor MCP locks, `opencode-v2/` for
`<sessionID>.json` annotations and session locks, `followups/` for follow-up suggestions and admission records,
and `provider-quota-v2/` for shared quota snapshots and polling locks. Annotation JSON includes `generationTiming`,
the text/reasoning boundaries used with OpenCode's token counts to estimate tok/s.
Quota disk sharing remains disabled on Windows until private ACL handling is supported.

Follow-ups use `followups/cache.json` with atomic replacement and a cross-process lock on all platforms.
Existing workspace caches are merged before the old workspace key is removed. Dismissals win over
older suggestions. Closing a card, accepting its action, or accepting a new prompt clears its text
while retaining admission records so it cannot be generated again. At most 512 turns retain suggestion
text; older turns retain only admission and dismissal metadata. Tests redirect this directory through
`OC_VSCODE_TEST_STATE_ROOT`, with no fallback to the normal state root.

Saved, still-current suggestion results survive reloads and can be restored without another model call.
Once generation is admitted, closing the originating chat editor does not cancel its bounded attempt
while the extension host remains alive. This differs from shutting down the whole host: unfinished
generation is not guaranteed to recover after the extension host exits, even if OpenCode keeps running.
Other windows wait only a bounded time for a saved result and may receive no suggestions.

The extension retains the admission record and does not automatically retry the same turn, even after the
pending-wait grace period expires. The original request may already have consumed tokens or subscription
quota; retrying could charge for the same turn again. A pending admission is not a recoverable job.

State from builds before 3.0.0, under other paths, is not read or migrated.

These paths belong to the machine running the workspace extension host, including
SSH, WSL, and container hosts. OpenCode's database, service registration, provider
credentials, temporary attachments, and VS Code-managed workspace/profile storage
retain their owners' existing locations. Isolated test hosts use
`OC_VSCODE_TEST_STATE_ROOT` for all three state subdirectories and never use legacy
production paths.

## Workspace And Remote Environments

The extension requires a trusted, non-virtual workspace because it starts a process with access to workspace files. VS Code does not enable the extension in Restricted Mode or virtual workspaces such as repositories opened without a local or remote filesystem checkout.

The extension is a workspace extension. In Remote SSH, Dev Containers, and similar setups where VS Code runs workspace extensions remotely, the extension runs on that remote extension host, and the local OpenCode service must run there too. In those environments:

- `127.0.0.1`, port `4096`, and a manually started OpenCode server refer to the remote host or container, not your desktop.
- The OpenCode CLI, provider credentials, and OpenCode configuration must be available on that host. The desktop needs no OpenCode CLI, API address, password, or port forward.
- Set host-specific server settings with **Preferences: Open Remote Settings (JSON)**. `opencode.server.mode` is a machine setting, so a local User value does not apply in a remote window. Local User values of `opencode.server.command` and `opencode.server.port` do apply there, and Remote Settings override them. `opencode.server.port` selects the endpoint only in `remote` mode; `local` mode uses the port of the registered service.
- In the default `local` mode, start the service on the host, for example with `opencode service start` from an SSH session or the integrated terminal. Reload the window after you change the mode.
- Files dragged from the desktop can use the extension's bounded content-upload fallback when their local paths are unavailable to the remote extension host.

VS Code WSL follows the same rule. Check the lower-left remote indicator before troubleshooting `PATH`, configuration, credentials, or session history. A window with a `WSL` indicator uses the distribution's Linux CLI and files; a normal local window uses the native Windows CLI and files.

These environments can use `"local"` for a running service alongside the VS Code extension host. Select `"remote"` for a separately hosted endpoint with [attach-only limits](docker-server.md#feature-availability-in-attach-only-mode).

## Starting a chat

Choose a suggestion to put an editable draft in the composer. Nothing is sent until you send it. **Undo** clears the suggestion until you edit it. Clear the composer to see suggestions again.

Suggestions follow the selected workspace folder. A new folder gets setup ideas, while a window without a folder gets general coding prompts. Select the whole workspace to explore how its folders fit together. With live document context enabled, selected lines take priority over the open file.

The extension picks suggestions locally, without a model request. It uses the editor context, top-level project file names and Git status. For example, a test file gets prompts about coverage, a merge conflict gets resolution steps, and a feature branch gets a comparison with the default branch when Git identifies it.

**Hide suggestions** remembers your preference. Select **Suggestions** to bring them back. **Shortcuts** lists composer shortcuts in either view.

## What OpenCode Sends As Context

The extension can include more than the text in the composer.

- Working directory and, in multi-root workspaces, the open workspace-folder map
- Active file, when live current-document context is enabled
- Current selection, including unsaved selected text, or a bounded window of a dirty editor buffer when there is no selection, when live current-document context is enabled
- Selected terminal text
- Diagnostics from the active file when you explicitly attach current Problems with `/diagnostics`, or workspace problems chosen with `/problems`; both require `opencode.chat.autoAttachProblems`, which defaults to `false`
- Explicitly attached files or folders
- Explicit line ranges attached from the editor selection command
- Pasted image attachments when the selected model supports vision, or path-backed images delegated through a configured `@vision` subagent
- Native PDF attachments when the selected model advertises PDF input support

The current document appears as a chip above the composer. Click it to disable or re-enable live current-document context. The extension saves this preference per project/workspace and keeps it across file changes and chat sessions until you toggle it again.

In a multi-root workspace, session history and search cover every open root. The session-list folder picker filters that workspace-wide catalog without changing where new work runs. A new empty chat follows the active editor's root; use the working-directory picker in the composer toolbar to choose another root. Existing and restored sessions always run in their recorded directory and cannot be moved between roots.

OpenCode still has one working directory per session. The extension tells the agent about sibling workspace roots and can attach or search files from them, but access outside the session's working directory remains subject to OpenCode's `external_directory` permission.

When the active file is also attached explicitly, the extension avoids duplicating overlapping line ranges.

## Open a chat from another VS Code extension

Call `opencode.chat.openSession` with an OpenCode session ID in the VS Code window that has the chat's workspace folder open:

```ts
await vscode.commands.executeCommand<void>('opencode.chat.openSession', { sessionId });
```

The extension looks up the session's recorded working directory. You can also pass `{ sessionId, directory }`, where `directory` is the absolute path of that folder on the extension host. In a multi-root window it can be any open root, even if another root is selected. The command rejects if it cannot resolve the session, the folder is not open in this window, or the supplied path does not match the session.

If the conversation already has an OpenCode editor tab, the command reveals it and navigates to the requested chat, including a child session. Otherwise it opens the chat in a new editor tab. The command cannot find another VS Code window or open a closed project.

## Add Context Manually

Use any of these flows to add more context.

- Right-click a file or folder in Explorer and choose `OpenCode: Add to Context`, or run `OpenCode: Add to Context` from the Command Palette to add the active file.
- With an editor selection, use the editor context menu entry that also appears as `OpenCode: Add to Context`, or press `Cmd+Shift+K` / `Ctrl+Shift+K`.
- Select terminal text and choose `OpenCode: Add to Context` from the terminal context menu, or press `Cmd+Shift+K` / `Ctrl+Shift+K`.
- `OpenCode: Add to Context` adds to the chat you focused last. With the single chat tab, switching the tab to another session also makes that chat the target, before you click into it. If the target is the sidebar session list, the extension opens a new editor chat or reuses an unsent one. The session list marks the editor chat that receives context, and the mark stays when you move to another editor, such as a Flat Review diff.
- Flat Review comments arrive the same way, as `review-comment-*.txt` attachments that you send with your prompt. See [Review comments API](review-comments-api.md).
- Drag files or folders into the composer.

  For reliable drag and drop in VS Code, hold `Shift` before moving the drag into the VS Code window and keep it held until you drop. Drops without Shift can work when they enter the extension directly, but VS Code can intercept them before the extension receives any drag events. Waiting or hovering longer does not reliably release that interception. The attachment button avoids this routing issue.
- Use the attachment button beside the composer.
- Paste an image or PDF into the composer.
- Type `@path/to/file` to search files across all open roots. Multi-root results include their folder label.
- Type `@agent-name` to mention an available agent.
- Type `&` to search recent root sessions and insert a stable `session:<id>` reference. Session references in the composer and rendered responses open the referenced session.

The extension keeps at most five pasted images, with a maximum size of 5 MiB per image. In environments where other dropped items do not expose local paths, content-only drops are limited to 20 files, 10 MiB per file, and 50 MiB in total.

External folder drops without local paths attach a temporary copy, preserving nested files and empty folders. Each copied folder is limited to 20 files and 200 total entries, with the same size limits as content-only file drops. Folders that exceed these limits are rejected rather than partially attached. Use the attachment picker to reference larger folders available to the extension host.

### PDF attachments

Native PDFs can be picked, dropped, or pasted and are limited to 20 MiB in total, with filenames of at most 512 characters. The extension checks the PDF header, base64 encoding, and declared size, not whether the document is readable, encrypted, or structurally valid.

Select a model whose catalog advertises PDF input. Unsupported or unknown capability blocks sending and leaves the draft and attachment intact. There is no automatic file-reference fallback, OCR, text extraction, rasterization, or resend after a provider rejection. Remove the PDF or explicitly convert it yourself if your model cannot read it.

Send PDFs as regular prompts. V2 one-shot generation and configured-command PDF routing are not supported by this verification.

Advertised capability does not prove provider support. Native conversion was verified only with OpenCode 2.0.31, client 2.0.32, and a local OpenAI-compatible fixture receiver on October 16, 2026. No external provider/model combination is certified by that test. Older V2 releases and separately hosted remote profiles remain unverified. See [PDF compatibility](pdf-compatibility.md) for the evidence and the upstream documentation disagreement.

### Add vision to a text-only model

The extension can delegate pasted images from a tool-capable text-only model, such as GLM, to an OpenCode subagent named `vision`. In Models, right-click an image-capable model and choose `Use for vision agent` to configure it globally for every workspace.

Existing project definitions remain overrides. Remove or move a project-local vision definition if you want that project to use the shared global assignment.

You can also add the following V2 agent to `~/.config/opencode/opencode.json`. Replace the example model with an image-capable model available from one of your configured providers:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agents": {
    "vision": {
      "description": "Inspects images for text-only parent agents",
      "mode": "subagent",
      "model": "openai/gpt-6-luna",
      "system": "Analyze every supplied image carefully. Return a concise textual description, including visible text, UI state, diagrams, errors, and details relevant to the parent agent's request.",
      "permissions": [
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "*", "effect": "deny" },
        { "action": "shell", "resource": "*", "effect": "deny" }
      ]
    }
  }
}
```

The `vision` agent must be visible, have subagent or all mode, and have an explicit model that OpenCode reports as supporting image input. If the saved agent does not appear, follow the server restart guidance under [Models, Agents, Reasoning, And MCPs](#models-agents-reasoning-and-mcps). With a tool-capable non-vision parent model, pasted images are enabled automatically when this agent is configured. No `@vision` mention is required. The extension materializes the images as private temporary files and instructs the parent model to call the vision subagent with those files before responding. The parent model must be allowed to invoke the `vision` subagent. Vision-capable parent models receive images directly instead.

## Composer Behavior

- `Enter` sends the message.
- `Shift+Enter` inserts a newline.
- While a session is running, `Enter` and the send button queue a follow-up by default. `Ctrl+Enter` steers the current turn. On macOS, the menu shows `⌃Enter`, and `Cmd+Enter` also works. Set `opencode.chat.busySendMode` to `steer` to reverse these actions.
- Both shortcuts queue when an approval is pending or your selected agent, model, or reasoning level differs from the running turn.
- The send menu offers `Queue`, `Steer`, and `Stop and Send` while a turn is running.
- `ArrowUp` and `ArrowDown` can step through previous user prompts when the composer is empty.
- `Cmd+Z` / `Ctrl+Z` undoes the last composer edit, including pasted text and file, image, or PDF attachment changes. `Cmd+Shift+Z`, `Ctrl+Shift+Z`, or `Ctrl+Y` redoes it.
- `Escape` closes any open composer popup or cancels message editing. In a sub-agent, Ralph iteration, or jumped-to chat, it then returns to that chat's origin without stopping anything. In another chat with work running, pressing it twice within a second stops the work.
- `Tab` accepts the highlighted slash-command, mention, or session completion.
- Slash commands are available directly in the composer.

Unsent composer text and explicit file or folder attachments are restored after webview or window reloads. Images, PDFs, terminal selections, and diagnostic attachments are persisted when they are queued, not as part of an ordinary unsent draft.

### Side questions

With an OpenCode V2 conversation open, type `/btw Why did that test fail?`
or choose **Ask side-question** from the conversation's title menu. `/btw`
without a question opens an empty form.

Before the first question is sent, the dialog shows the independently centered
OpenCode logo with the same hover effects as new chat and one dim caption below it.
The welcome disappears when you submit, but its height remains the dialog's minimum,
subject to the available viewport height.

During active work, the send-options menu also offers **Side question** above
**Stop and Send**. This asks the current draft without needing `/btw`, queueing it,
or interrupting the main task. Existing attachments stay in the main composer.

The temporary dialog uses the chat's message bubbles and rich prompt composer,
without repeated Question/Answer labels. Question bubbles show at most two lines,
with longer text scrolling inside the bubble. Main-chat bubbles are unchanged.
Enter sends; Shift+Enter adds a line, and
the usual undo/redo shortcuts work. Follow-ups include
the earlier side questions and answers as context without adding them to the main
conversation. The thread is kept only while the dialog is open. Each response has
a right-aligned Copy button in the divider row below it, revealed on hover or
keyboard focus. Send/Stop is vertically centered beside the input rather
than in a separate toolbar row.

The side input stays at one-line height and keeps the caret's line vertically
centered while typing or moving between lines. Neighboring lines can peek into
the padding above and below rather than expanding the composer. These edges fade
smoothly, and the scrollbar is hidden without disabling scrolling. Each response's divider
shows elapsed request time, measured from sending the question to receiving the
completed answer. The native endpoint does not return token usage, so token counts
and tokens per second are unavailable for side answers.

Attachments in the main composer go with a `/btw` question and with each
follow-up, because the side history is text only. They also stay attached for your
next regular message:

- Attached files, folders, and line ranges inside the conversation folder: OpenCode
  reads them again for each question, so the server must be able to open the same
  paths. A folder goes as a list of its entries. An unreadable file or an opaque
  binary file fails the side question with OpenCode's error. Files outside the
  conversation folder, also through links, go as references only. OpenCode would
  read them without asking for external-directory permission.
- Images: only with a model that reads images. With another model, the image chips
  show that side questions leave them out.
- PDFs: only with a model that reads PDFs. With another model, `/btw` shows why
  and keeps the draft.

Attachments keep their composer order. A side question takes up to 64 attachments,
and each line range counts as one. With more, `/btw` names the limit and keeps the
draft. `/btw` waits until pasted PDFs finish loading.

The side question runs on the conversation's current model. A model picked in the
composer applies after the next regular message. If the conversation's model cannot
read the attached images or PDFs, the side question shows an error.

**Ask side-question** from the conversation's title menu includes attached files
but not images or PDFs. Pasting an image into the side-question input shows a
warning and does not attach it. If the clipboard also contains plain text, that
text is still pasted.

Text contexts, captured editor/terminal selections, diagnostics, pasted text, and
file/line references use the main chat's attachment formatting and chips. Context
is captured when the dialog opens and retained in its local history. References
that are not attachments, such as file paths typed in the question, do not read
files; contents are available only when captured text or the existing conversation
provides them.

Skills named with `$[skill]` load for the side question. They load again for each
follow-up, because the side history is text only. An unknown skill fails the side
question with OpenCode's error.

Inline subagent directives, commands, and other-conversation directives disable
side-question sending instead of silently dropping prompt content.
The typed question is limited to 8,000 characters. Captured context does not count
toward that limit: the question, its context, and earlier side questions and answers
share a 128,000-character budget. Unsaved text from the current file is captured
automatically and counts toward the budget. If a question does not fit, the extension keeps the
main draft and attachments and names the largest item with a way to remove it, such as
saving the file, clicking its chip to exclude it, or removing the attachment. Context is
captured when the dialog opens, so reopen the dialog after changing attachments.

While the first answer is pending, the dialog shows just the question and animated
Thinking indicator, without an input or Stop button. Close with X to cancel.
After the first answer, the follow-up composer stays available, with request-local
Stop while a follow-up is pending. Native V2 transient generation returns a completed answer,
not token deltas, so side answers do not stream. Stopping the request does not
guarantee that the provider stopped generation or billing.

Side questions use the conversation's current native model and context. They cannot
run tools or edit files. Each question is a normal model request and may incur usage.
Threads are bounded to 12 answers and the 128,000-character budget, which is separate
from the main conversation's context window;
when full, start another side conversation instead of silently losing earlier context.

The menu preserves your composer draft and attachments. The slash action consumes
only its command text, leaving existing attachments in the composer. Closing the
dialog cancels only its request where supported, never the main task. Errors stay
in the dialog with a Retry action. Switching conversation within a chat view, directory, or server
closes the dialog and discards its answer. In Single Chat Tab mode, switching between root chats
keeps their separate views and side questions open.

Side questions work while the main task is running or waiting for input. `/btw`
shows only Send, never Queue, Steer, or Stop and Send. It uses a read-only snapshot
of the current context without pausing the task or resolving its pending requests.
Side questions require native V2 transient generation support. Unsupported servers report
an error rather than sending a normal message or creating a helper conversation.

### Links in agent replies

HTTP and HTTPS links in Markdown replies follow VS Code's `workbench.externalUriOpeners` setting.
To open all such links inside VS Code, add this entry to your user settings:

```json
{
  "workbench.externalUriOpeners": { "*": "workbench.integratedBrowser" }
}
```

Provider sign-in links still open in the system browser.

#### Anchor links

A Markdown link to a fragment, such as `[R2](#r2)`, scrolls the chat to that anchor.
It does not open a browser or an editor. Two kinds of target are supported:

- An HTML anchor: `<a id="r2"></a>` or `<a name="r2"></a>`.
- A heading, by its GitHub-style slug: `## Second issue` matches `#second-issue`.
  Repeated headings in one reply get `-1`, `-2` suffixes.

The extension looks in the reply that contains the link first. It then scrolls up through the
chat until an earlier reply contains the anchor. A later reply matches only if it is
already rendered near the visible area. The search covers loaded history only. If no reply contains the anchor,
the chat returns to where it was. Wheel, keyboard, or touch scrolling stops the search.
Anchors inside code blocks stay as plain text.

### Queued Messages

Queued messages belong to the session where they were created and dispatch from top to bottom when that session is connected and idle, even while another chat is active. A pending permission, question, edit, failed dispatch, or steering request prevents automatic dispatch for that session until it is resolved.

- Drag the handle, or focus it and press `ArrowUp` or `ArrowDown`, to reorder messages within the same session.
- Pause or resume an individual message. `Option`/`Alt`-click applies the same action to every queued message for that session.
- Send a queued message immediately as a steering message, retry a failed send, edit it when the composer is clear, or remove it.
- Text, selected agent, files, diagnostics, terminal selections, pasted images, and native PDFs are persisted in VS Code workspace state across window and webview reloads. Binary attachment data stays in extension-host persistence instead of synchronous webview storage.
- Successfully dispatched and explicitly removed messages leave the queue. Failed messages remain available for retry.

Pending steering messages stay visible above the composer tabs until OpenCode applies them to the current turn. The **Queue** count includes only queued follow-ups.

Commands offered in slash-command completion include:

- `/skills` browses skill commands loaded from OpenCode
- `/problems` attaches all workspace problems or lets you choose individual problems, when `opencode.chat.autoAttachProblems` is enabled
- `/mcp` or `/mcps` selects MCP servers or signs in
- `/connect` opens the provider connection dialog
- `/settings` opens VS Code Settings filtered to the extension
- `/export` opens a JSON export of the current session in the editor
- `/stats` opens a Markdown token and assistant-duration report across all OpenCode projects, with sections for Today, Yesterday (local calendar day), and the last 7 and 30 rolling days; `/stats all` also adds an All time section
- `/thinking` or `/reasoning` toggles thinking block visibility
- `/compact` or `/summarize` compacts conversation context
- `/btw` asks a side question without interrupting the task, with a session open
- `/pause` interrupts the current run and pauses queued messages, with a session open
- `/init` analyzes the workspace and creates or improves `AGENTS.md`
- `/review` asks the agent to review current workspace changes
- `/ralph` starts a Ralph loop from a plan or spec document

Custom OpenCode commands loaded from your local config also appear in the same completion list. Skill-sourced commands are browsed through `/skills` instead of being mixed into the main slash-command list.

`/stats` reads retained OpenCode sessions across projects through the OpenCode API and opens an untitled Markdown report. The extension does not read the OpenCode database. The report groups token use and total completed assistant duration by provider and model. Use `/stats all` to add an All time section. Reports support up to 250 sessions. Above that, the report stops with an error. Deleted history cannot be recovered.

Both report modes abbreviate token counts with up to one decimal place, such as `1.3K`,
`35.1M`, or `1B`. Prompt counts remain exact. Cache rate is
`cache read / (input + cache read + cache write) × 100`; each model and the total row
use summed token counts rather than averaged percentages. A dash means no input-side
tokens were recorded. These columns use the existing usage aggregates without extra
history or timing reads. Generation speed, TTFT, and request logs are not included.

V2 reports also include native usage records for side questions, cache warming,
session titles, and compaction. Side questions and warming share the **Session
generation** row. These rows are **Unattributed** because OpenCode does not record
their provider/model identity. They contribute tokens and cache rates, not user
prompt counts or completed assistant duration. Activity dates come from each usage
event, even when the session's last-update timestamp has not changed.

Default V2 servers do not retain event history. The extension also reconciles cumulative
native session counters against message and retained-event usage. The remainder
appears under **Undated session usage**, not in Today or the rolling windows. It
is included in **All time**. This remainder can include side questions, warming,
titles, compaction, or usage whose history is missing; its date, model, and request
count cannot be recovered.

Reports read finite, byte-bounded session logs as well as message histories.
Missing, oversized, or malformed logs produce an auxiliary-usage warning instead of
a silently complete total. Both report modes inspect all retained sessions without a
last-update date filter, capped at 250 sessions.

Some commands only appear when they apply. `/ralph` appears before a session exists, `/export` appears after one exists, and `/init` appears when the workspace can be initialized.

`/diagnostics`, `/fork`, `/abort`, `/stop`, `/undo`, `/revert`, and `/redo` can be submitted directly when applicable but are intentionally hidden from slash-command completion. `/undo` or `/revert` undoes the last turn, meaning your prompt and all of its responses. Run it again to step back one more turn. `/redo` brings back everything that was undone. These session-level actions are separate from composer undo and redo. `/diagnostics` requires `opencode.chat.autoAttachProblems`; when it is off, the extension reports that Problems context is disabled.

OpenCode only stages a rewind until the next message, whether `/undo` ran in the extension, the OpenCode TUI, or another client. The extension hides the rewound messages and shows a **Rewound** row above the composer. **Restore** brings the messages back, along with any file changes the rewind rolled back. **Apply** removes them immediately. Otherwise, your next message removes them.

Use `OpenCode: Open Global AGENTS.md` to edit OpenCode's global instructions. `OpenCode: Initialize Project AGENTS.md` creates the project file when needed, opens it, and starts a new chat with `/init` ready to send using the current model. The new chat opens in its own editor tab, so an unsent draft in another tab keeps its text and attachments; the selection prompts work the same way.

## Sessions

Sessions from every open workspace root appear in one catalog. Use the folder filter above search to narrow the list; it defaults to `All folders`. Folder labels appear only when multiple roots are open. The default list is split into `Recent`, `Archive`, and `Recycle Bin`. `Archive` is a UI grouping for ordinary sessions not updated for `opencode.chat.sessionArchiveAfterDays` days, two by default; opening it does not alter those sessions in OpenCode. Pinned and active-state sessions remain surfaced.

Rows do not move when a session runs, waits, fails, or finishes. `Recent`, status filters, search results, sub-agent lists, and the groups of **By day** and **By ticket** show pinned sessions first, then the rest. Each part is sorted by the session name, without regard to case, and with numbers compared by value, so `PROJ-9` comes before `PROJ-10`. `Archive` keeps the newest update first, as OpenCode pages history, so loading more sessions adds rows at the end. **By day** lists days newest first; **By ticket** lists ticket keys by name, and `Without ticket` comes last. Use **By day** to see sessions by time.

The sidebar is the session list and never shows a chat. A session row, `Enter`, the new chat button, notification clicks, and the session commands open the chat in an editor tab. In the session list, `Escape` clears the search, then the status or sub-agent filter. In an editor chat of a sub-agent, a Ralph iteration, or a session you jumped to, `Escape` returns to its parent.

If a workspace folder was deleted or renamed, the session list reports an incomplete load rather than
interpreting that folder as empty history. Available roots still load; cached history and queues for
unavailable folders remain. Opening an affected conversation explains how to restore the folder or
reopen its new location. The extension does not recreate folders, relocate conversations, or submit prompts
automatically. Incomplete status and pending-decision snapshots are rejected so existing state is not
cleared by a failed read.

- The new chat button opens a new editor chat, or returns to the unsent editor draft. Right-click it to choose `New Chat Editor` or `New Chat Window`.
- `OpenCode: New Session` opens a new editor chat, or returns to the unsent one.
- Search uses OpenCode's native root-session search across loaded and older history and returns up to 30 results. Matching fields depend on the installed OpenCode version. Run `OpenCode: Search Sessions` to open and focus search directly.
- Filter the list to `Running`, `Needs attention`, `Failed`, and `Completed` sessions with the header badges.
- A session row shows the model and reasoning of its latest response. When that provider has several sign-ins, it also names the account that served the response.
- Open sub-agent sessions with `Show sub-agent sessions` in a parent session's right-click menu, or with the sub-agent counter on its row. The back button returns to all sessions.
- Top-level sessions can be renamed, pinned, or moved to the recycle bin. Pinned sessions sort by name, like other rows. Any session can open in an editor tab, a separate window, or the OpenCode TUI, and its ID can be copied. The session menu's `Open` action does the same as a click on the session row, so it opens an editor tab or reuses an open one. OpenCode has discontinued sharing.
- The session menu can also open the session folder outside VS Code: `Reveal in Finder` (`Reveal in File Explorer` on Windows, `Open Containing Folder` on Linux), `Open in IntelliJ IDEA` (runs `idea <folder>`), and `Open in Sublime Merge` (runs `smerge <folder>`). The two app actions are also in the Explorer context menu for local folders. Install each app's command-line launcher and make sure it is on the `PATH` of the VS Code process. On Windows, the `idea` and `smerge` launchers are batch files that the extension cannot start.
- Deleted session roots move into a recycle bin section where you can restore them or delete them permanently for 24 hours before they expire.
- Stop the active run with `OpenCode: Abort Session`, or press `Escape` twice within a second in the chat. The first press only says that a second one stops. Menus, suggestions, image previews, dialogs, settings panels, and message edits take `Escape` first. In a sub-agent, Ralph iteration, or jumped-to chat, `Escape` keeps returning to its origin.
- Use `/export` to open the current session as JSON in the editor.
- Changed-file rows open the selected session's before/after snapshot in VS Code's native diff editor when OpenCode provides both sides, with the working-tree Git diff as a fallback.
- Use the conversation-turn rail beside the transcript to jump between user prompts. If the target turn is outside the loaded message window, the extension loads older history before navigating to it.

The indicators at the top of the session list summarize session activity. Select one to show the matching sessions. Their colors follow the active VS Code theme, but normally appear as follows:

| Indicator | Meaning |
| --- | --- |
| Number inside a spinner | Sessions that are running. The number is the session count. |
| Pulsing orange dot | Sessions waiting for an answer or permission. |
| Pulsing red dot | Failed sessions you have not opened since the failure. |
| Static green dot | Unread replies from any agent, including Plan. |

The session list uses the same status colors. Hover over any indicator to see its meaning.

Opening a session fetches the newest 200 messages. Scrolling to the top automatically prepends the next 200-message page while preserving the visible position. If an earlier page fails to load, the history boundary changes into a `Retry` action.

If the sidebar is hidden, the extension can show VS Code notifications when a top-level session fails or the agent is blocked on a permission or question. Their **Open Chat** button opens that session in its editor tab. The OpenCode view icon shows a badge with the number of permissions and questions waiting outside the visible chat. It also exposes a status bar item that summarizes waiting or completed top-level sessions, including ordinary completed sessions that do not produce a notification, and alerts in sibling workspaces. Clicking that item opens pending-attention sessions first, otherwise it focuses the extension.

If VS Code reloads while a session was running, the extension reconnects and restores canonical history and pending inputs. OpenCode V2 owns automatic execution recovery; the extension does not send a second restart-continuation prompt. Older V2 versions or standalone services may require an explicit follow-up. Recovery can repeat external effects, and active shells are not preserved as durable processes. See [restart continuity](restart-recovery.md).

## Plans, Reviews, And Ralph

- `/review` sends a review prompt for the current workspace changes. From a blank chat, it creates the review session before sending.
- `/ralph` opens a form where you pick a plan or spec document, set an iteration cap (default `10`), optionally choose a model and reasoning variant, and can override the loop prompt template.
- Ralph manager, iteration, and repair sessions run in `Full access`, independently of the permission mode selected in the composer. Review the plan and prompt before starting the loop.
- A Ralph run creates a manager session with a dedicated dashboard plus one child session per iteration.
- After each iteration settles, the Ralph manager sends a separate verification turn and expects lines like `<name>: PASS`, `<name>: FAIL - <cause>`, or `<name>: SKIPPED - <reason>`.
- Each iteration takes the first actionable incomplete plan item and must update plan progress or report a blocker. Verification runs checks relevant to that iteration and avoids repeating a reported check unless matching files changed.
- If verification fails, Ralph can spawn up to two repair sub-agents for that iteration before the loop moves on.
- Ralph can pause, resume, or stop from the dashboard. It stops early when the plan starts with `DONE` and the latest completed iteration has no failed verification; otherwise it runs to the iteration cap. If the cap is reached with unchecked plan items or failed verification, the run is marked `incomplete` and can be continued with a higher limit. Manual stops and iteration errors terminate the run separately.
- Replies from the `plan` agent appear in the session list as ordinary completed replies.
- The latest plan response can be opened as a saved markdown plan document.
- The latest plan response can also be handed off to the build flow so the extension continues with implementation instead of revising the plan.

## Models, Agents, Reasoning, And MCPs

The extension loads agents, models, and MCP tools from your local OpenCode configuration.

With a verified local service, the extension observes OpenCode's global configuration files. An observed edit only refreshes the provider and model lists in the extension. It does not reload OpenCode. The extension reloads the shared service only after its own configuration changes, such as edits from the Models view. That reload waits while agents are running or questions or permission requests are pending. Because several windows and other clients share one service, observed edits never reload it.

If agents, models, commands, skills, MCP servers, or other settings do not reflect the saved config, let active work finish. Then restart the OpenCode server with its own tools and run `OpenCode: Reconnect to OpenCode`.

- Pick the agent from the composer toolbar.
- Pick the provider/model from the model picker.
- Choose a reasoning variant when the selected model exposes variants. When the provider names its default effort, the menu shows it beside **Default**, such as **Default (Medium)**.
- Open the MCP picker to connect or disconnect session MCPs.
- Turn on `opencode.vscodeMcp.enableIntegration` under **OpenCode > Utilities** to give chats and their subagents read-only access to VS Code diagnostics, symbols, definitions, references, and hover information. This requires a trusted local folder and a verified local OpenCode service. The integration is off by default. This setting controls it for all chats, so it has no entry in the MCP picker or **Manage MCPs**.
- MCP servers that require OAuth open an authorization flow with code entry and saved-credential recovery. Servers that require a pre-registered OAuth client show configuration guidance instead of starting an unsupported flow.
- Open the model picker footer to hide or show providers and individual models.
- Pin frequently used models to a dedicated group in the picker, or assign a local display name from the Models view. These preferences do not change the OpenCode provider/model ID.
- Use the add and disconnect actions in the Models view to connect or disconnect provider credentials. Option/Alt-click either action to use OpenCode's terminal manager instead.
- In the Models view, right-click a model and choose **Use for session titles** (`agents.title.model`). The extension shows one `title` badge even when it reads a legacy `small_model` setting. The same menu offers assignments for available subagents, commit messages, and auto-approval. Title and ordinary agent assignments update the project OpenCode configuration after checking for unsaved or concurrent changes. They keep the configuration format that the project file already uses. The vision-agent assignment writes to global OpenCode configuration and is available across workspaces; its menu entry is available even before the agent is configured. Only image-capable models can be assigned to vision. Commit-message and auto-approve assignments update their VS Code user settings instead. Model tags include inherited global assignments, with project overrides taking precedence. Open Models views refresh their tags when shared configuration changes.

The Models view also shows whether a model exposes tools, variants, vision support, and a known context-window size. A lightning marker identifies GPT model names containing `Fast`; its tooltip notes that fast models can be more expensive.

### Web search

Web search lets the agent look up current information beyond its training data and cite sources. OpenCode supplies the search tool and providers; the extension displays their results and any requests for input.

The extension does not add web search configuration. Search uses your OpenCode configuration and the choices saved through OpenCode's selection prompt. Earlier OpenCode releases supplied a temporary `random` provider default to servers that the extension started; this release does not.

To avoid the provider-selection prompt without preferring a particular provider, set `random` in your OpenCode configuration. In `random` mode, OpenCode selects an available provider and keeps it for that session. After an HTTP 429 rate-limit response, it retries with another available provider. If every provider is cooling down, the search fails.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": {
    "provider": "random",
  },
}
```

Search queries are sent to external search providers. Available providers, credentials, rate limits, and possible charges depend on your OpenCode setup. Selecting `random` does not provision accounts or guarantee free searches. See [OpenCode's web search documentation](https://opencode.ai/docs/websearch) for provider details.

To choose a provider explicitly, add this to your global `~/.config/opencode/opencode.jsonc` or project `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": {
    "provider": "tavily",
  },
}
```

To disable the built-in web search tool instead:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "websearch": false,
}
```

For config edits that do not take effect, let active work finish, restart the OpenCode server with its own tools, then run `OpenCode: Reconnect to OpenCode`. Remote servers must be configured on their host.

### Configure Primary Agents

Define primary agents in OpenCode configuration. The extension lists them in the agent picker and uses the selected agent for the main conversation.

New chats start with the last agent you picked, or Build if there is none. Ask and Plan apply only to the chat where you pick them and are never remembered for new chats. Resending an edited message changes the agent for new chats only if you picked a different agent while editing.

The extension no longer adds a read-only `Ask` agent at runtime, because it never starts OpenCode. OpenCode's service API does not support runtime agent registration. To use Ask, define it in your OpenCode configuration, as in the example below. Agents already configured on the server remain available.

Choose the config scope based on where you want the agent to appear:

- Global: `~/.config/opencode/opencode.json`. The agent is available in every workspace that uses this OpenCode installation.
- Project: `<project>/opencode.json`. The agent is available only when OpenCode runs in that project. Commit this file if the team should share the agent.

OpenCode merges global and project configuration. A project agent with the same name overrides the matching global agent fields. Keep provider credentials and other secrets in the global config, not in a committed project file.

This example uses the legacy configuration format, with the singular `agent` key, which OpenCode V2 accepts. It adds `ask`, a primary agent that can inspect local code and search documentation but cannot edit files, run commands, delegate to subagents, or call unlisted custom and MCP tools:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "agent": {
    "ask": {
      "description": "Answers questions and investigates the codebase without modifying anything",
      "mode": "primary",
      "prompt": "Answer questions about the codebase using read-only investigation. Explain findings directly and cite relevant files and lines. Do not modify files, run shell commands, delegate work, or perform external side effects. If the user asks you to edit or implement something, do not make changes. Suggest switching to the Build agent.",
      "permission": {
        "*": "deny",
        "read": "allow",
        "glob": "allow",
        "grep": "allow",
        "list": "allow",
        "skill": "allow",
        "webfetch": "allow",
        "websearch": "allow",
        "question": "allow"
      }
    }
  }
}
```

The `"*": "deny"` rule is the read-only boundary. The prompt describes expected behavior, but it does not prevent tool calls by itself. Put the catch-all rule before the specific read-oriented allowances because OpenCode uses the last matching permission rule.

Omit `model` to use the configured global model, or add a provider-qualified model such as `"model": "openai/gpt-5.6-sol"` inside the agent. Set `"default_agent": "plan"` at the top level to start new chats in Plan. The extension uses the effective OpenCode configuration for the chat's working directory. An existing chat keeps its selected agent.

### Agent icons

Custom agents use the Iconoir `cube` icon in the agent picker and compact toolbar. Choose another icon by its kebab-case name from [Iconoir](https://iconoir.com), such as `binocular` or `code-brackets`. Solid variants use the `-solid` suffix. Icons come from the Iconoir version bundled with the extension; an unknown name falls back to `cube`.

Set `icon` directly on the agent in `opencode.json` or `opencode.jsonc`. Use the legacy configuration format with the singular `agent` key:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "agent": {
    "reviewer": {
      "description": "Reviews code",
      "mode": "primary",
      "icon": "binocular",
      "prompt": "Review the code for correctness and regressions."
    }
  }
}
```

Keep the singular `agent` key and legacy fields such as `prompt` and `permission` for these definitions. Native V2 `agents` entries do not preserve arbitrary top-level fields such as `icon`.

The extension shows Markdown agents by filename when no `name` is set and reads the top-level `icon` from frontmatter. Save this example as `.opencode/agents/reviewer.md` to create an agent named `reviewer`:

```yaml
---
description: Reviews code
mode: primary
icon: binocular
---

Review the code for correctness and regressions.
```

`name` in frontmatter overrides the filename. For example, replacing the frontmatter above with the following makes the same file appear as `code-reviewer` and sets its icon using the native v2 `request.body.icon` field:

```yaml
---
name: code-reviewer
description: Reviews code
mode: primary
request:
  body:
    icon: binocular
---
```

### Agent picker

The agent picker lists visible agents with `mode` set to `primary` or `all`. Hidden agents and subagents are not listed and do not count toward the layout below.

With 5 or more listed agents, the picker adds:

- A search field that matches agent names, descriptions, folders, and configured providers and models. Use the arrow keys and Enter to choose a result.
- Pin buttons. Pinned agents stay at the top of the list and sync across VS Code windows.
- Folder groups for agents loaded from nested folders, such as `.opencode/agents/review/security.md` (named `review/security`).

With fewer agents, the picker shows a plain list.

An agent with a configured `model` shows its provider icon. Hover the agent to see the provider, model, and reasoning level, along with the full description when the list truncates it.

Build, Ask, and Plan retain their default icons unless an icon is configured. After changing a definition, reload the agent configuration using the server restart guidance above.

### Session selections across editor instances

The extension writes no metadata of its own to OpenCode sessions or messages, and it ignores session metadata on the server. It keeps its session data on this machine, in the `opencode-v2/<sessionID>.json` annotations under the [local state root](#local-state-files). Other OpenCode clients and other machines do not receive this data. It includes:

- explicit model, reasoning variant, agent, and permission mode selections;
- workspace scope, pauses, setup guides, and markers of internal helper sessions;
- how each prompt was sent (steer or queue) and the titles of clicked follow-ups, by message ID.

One thing stays on the server: the VS Code workspace context for the model, such as the workspace folders, the selected agent, and the citation and permission guidance. OpenCode V2 prompts have no system field, so each prompt replaces the session's `opencode.system` instruction entry.

The annotations merge the extension's fields under `metadata.opencode`, preserving unrelated metadata:

```json
{
  "metadata": {
    "opencode": {
      "schemaVersion": 1,
      "workspaceScope": "folder",
      "permissionMode": "auto",
      "model": {
        "provider": "openai",
        "model": "your-model-id",
        "variant": "high"
      },
      "agent": "build"
    }
  }
}
```

### Provider Connections

The Models view reads OpenCode's provider catalog and authentication methods. Depending on the provider plugin, the connection dialog can accept an API key, collect provider-specific fields, or open an OAuth authorization page in your browser. Some OAuth flows finish automatically; others ask you to paste an authorization code back into the extension. OpenCode stores the resulting credential.

Disconnect removes the selected saved credential from OpenCode. Providers without a usable embedded method, providers missing from the dialog, and connection problems can use the terminal fallback instead.

When an assistant response fails because a provider credential expired, was revoked, or is otherwise unauthorized, the response offers `Re-authenticate`. The Models view also marks that provider with `Reconnect`. It does the same when OpenCode reports that the provider needs a new sign-in, shows OpenCode's message, and offers **Sign in** when OpenCode gives a sign-in page. A note from the provider, such as terms that apply, shows in the connection dialog while you sign in. Successful embedded reauthentication refreshes provider data without requiring a server restart when only authentication changed; send a new prompt to continue the failed turn.

The composer can show model and session metadata:

- Provider limit status, when the extension can read quota information from OpenCode metadata or a supported provider endpoint.
- Available OpenAI/Codex and Z.ai usage-limit resets and their expiration times. The extension displays these resets and links to the provider's usage page, but does not redeem them.
- Context usage, based on token totals from assistant messages and the selected model's context window.
- Reported session cost in the context popup, when OpenCode supplies cost data.
- A prompt-cache estimate in the context popup, when the latest completed response read or wrote the provider's prompt cache. It counts down that model's cache lifetime from when the response's request was sent, since providers count from the request, not from the end of a long response, and then shows **Likely expired**. It is an estimate, not a provider timer. See [Prompt cache lifetimes](#prompt-cache-lifetimes). In sessions whose context reaches `opencode.chat.cacheWarningTokens` (300,000 by default; `0` turns it off), a closable warning above the composer also appears once the estimate runs out while the session is idle, showing how many tokens the next message will re-send uncached. Closing it hides it until a later response uses the cache again. The extension does not send keep-alive requests to keep a cache warm.

When an applicable provider quota has 25% or less remaining, a warning above the composer shows the percentage left in each low window and its reset time. The warning becomes critical at 10% remaining. A low weekly or monthly allowance appears even when the 5-hour allowance is healthy. **View usage** opens the provider's usage page in your browser and is hidden when its URL is unknown.

Closing a yellow warning hides each displayed quota until it becomes critical at 10% remaining or resets. Closing a red warning hides critical quotas until they reset. Each window is tracked independently, including when yellow and red quotas appear together. Dismissals persist across session switches and reloads, with a one-hour fallback when the reset time is unknown. A newly low window can still warn independently.

For UI debugging, set `opencode.debug.showQuotaWarning` to `true` to show available quotas regardless of remaining allowance or saved dismissals. The setting updates live. Closing the debug preview does not save a dismissal; toggle the setting off and on to show it again.

If a quota stops a turn, the reset time appears below the last reply. If the time is unknown, the reply shows **Retry** instead.

- **Switch provider** lists models from other providers. **Try again** sends `Continue` immediately.
- While OpenCode retries automatically, the composer shows the next attempt and **Stop retrying**. Choosing another provider stops the retry and continues the turn with that provider.
- **Continue after reset** sends `Continue` once, at the time reported by the provider or its exhausted quota window. A retry delay alone doesn't establish a reset time.
- **Cancel** removes the scheduled send. You can switch chats or reopen the workspace and still cancel. If the host was offline at the reset time, the extension checks the turn when it reconnects.
- The extension skips the scheduled send if the conversation has moved on, the model or agent changed, or the session is busy or waiting for your input. It never redeems a reset credit. A reset time is an estimate: if the provider rejects the scheduled attempt, the extension does not schedule another one. Once the turn starts, use the normal **Stop** control.
- Throttling and provider overload use the warning color; an exhausted quota uses the error color. The extension never switches models on its own.

### Prompt cache lifetimes

The estimate follows each provider's documented behavior for the model that last used the cache. A request that reads the cache renews it, and the lifetime counts from when that request was sent. The model's effective `cache.ttl` setting (model settings over provider settings) applies where the provider accepts it.

- Claude on any host (Anthropic, Bedrock, Vertex, OpenRouter, OpenCode Zen): 5 minutes, or 1 hour with `cache.ttl: "1h"`. Older Bedrock releases that only cache for 5 minutes stay at 5.
- Claude Agent (Claude Code): 1 hour on a Claude subscription and 5 minutes on API billing, told apart by whether Claude Agent prices the model. Claude Code ignores `cache.ttl` and drops to 5 minutes while a subscription runs on extra usage. The lifetime counts from the end of each response, because one OpenCode step runs Claude Code's own request loop.
- OpenAI GPT-5.6 and later (OpenAI, Azure, Bedrock, OpenRouter, OpenCode Zen): at least 30 minutes, or 12 hours with `cache.ttl: "12h"` (Bedrock accepts only 30 minutes). Entries often last longer, so after 30 minutes the popup shows **May be warm**, and it only reports **Likely expired** and shows the warning after about 3 hours.
- OpenAI GPT-5.5 and earlier models with 24-hour retention, such as GPT-5.1 and GPT-4.1: about 30 minutes. Organizations with Zero Data Retention keep the in-memory default of about 5 to 10 minutes on the earlier models.
- Other OpenAI models: 5 minutes, maybe warm up to 10 (in-memory retention).

For providers that cache automatically without promising a lifetime, the countdown follows the shortest lifetime they can count on, and the popup shows **May be warm** until the lifetime the provider describes or independent measurements found:

| Provider | Counted on for | Likely expired after |
| --- | --- | --- |
| Gemini (Google, Vertex, OpenRouter `google/`) | 5 min | 15 min (no fixed lifetime; at most 24 h) |
| DeepSeek | 1 h | 6 h (a disk cache, cleared hours to days after its last use) |
| xAI Grok (also OpenRouter `x-ai/`) | 5 min | 30 min (no published lifetime) |
| Z.ai GLM, including coding plans | 5 min | 1 h (no published lifetime; measured to outlive 1 h) |
| Kimi (Moonshot, Kimi coding plans) | 5 min, or 1 h with `cache.ttl: "1h"` | the same |
| Qwen on Alibaba Model Studio | 5 min, or 1 h with `cache.ttl: "1h"` on Qwen4 | the same |
| Groq | 5 min | 2 h (expires 2 h after its last use) |
| Fireworks | 5 min | 1 h (several minutes to several hours) |
| Meta Muse | 5 min | 15 min, or 1 h with `cache.ttl: "24h"` (only a hint) |
| Amazon Nova on Bedrock | 5 min | 5 min |
| Mistral | 3 min | 5 min (no published lifetime; reportedly a few minutes) |
| Anything else, such as GitHub Copilot or MiniMax | the configured `cache.ttl`, or 5 min | 15 min |

Open-weight models on OpenRouter use the last row, since any host there can serve them with its own cache.

Accounts differ by plan, data retention, and extra usage, so the extension also learns how long your caches actually last. Every request after 5 or more idle minutes on the same model shows whether the cache survived that gap. The extension collects these from live turns and from the history of sessions you open, per model and per provider, and keeps them in VS Code's global state. Once a model has enough evidence:

- The likely lifetime becomes the longest idle gap that still found the cache at least half the time, before the gaps where most requests missed.
- Gaps the cache survived with no misses beyond them only lengthen the estimate.
- Misses can also shorten the lifetime the countdown counts on. Survived gaps never lengthen it, so the countdown never promises a cache that has already expired.
- Recent evidence outweighs old, so a plan change is picked up.
- Gaps after a compaction or a model switch are skipped.
- Learning pauses while OpenCode's own `warming` setting is on, because its keep-alives leave no messages the extension could see.

The popup tooltip says when an estimate comes from your sessions.

Provider and configuration changes are revalidated without interrupting running agents. When applying a refresh must wait, the Models view shows a queued configuration update and applies it after active work finishes. Embedded reauthentication can refresh an authentication-only change immediately.

### Provider-Limit Polling And Credentials

Provider-limit polling is enabled. The extension polls every `120` seconds while visible and idle, and every `30` seconds while any known session uses the selected provider. Active-provider polling continues with the sidebar hidden. A follow-up refresh runs `31` seconds after work finishes so the provider has time to report final usage.

On macOS and Linux, OpenAI/Codex subscriptions, Anthropic OAuth, Claude Code IPC, and OpenRouter share quota snapshots and retry cooldowns between extension hosts using the same OS user and local filesystem. Matching credentials and endpoints share polling across models. Other windows receive shared snapshot updates within about two seconds without extra provider requests. Different accounts or endpoint identities remain separate. Anthropic local statusline/proxy results remain local, and native Windows uses process-local caching.

Successful snapshots are cached for `30` seconds; provider errors and rate limits apply separate retry cooldowns. When a refresh fails, the limits tooltip includes the last successful snapshot's age and a stale-data note. Last-good fallback data expires after `15` minutes. Provider-side reporting delays can still make quota changes appear later than streamed usage.

Z.ai keeps its last known quotas for up to `24` hours, marked with a warning icon before **Limits**, and drops each window once it resets. They apply to the whole account, so they stay visible across model switches, workspaces, and OpenCode restarts while the same credential is in use. Reloading the VS Code window clears them. Retries after rejected credentials or rate limits start at one minute and are never more than five minutes apart, so a restart is not needed to recover.

Adapter coverage currently includes Antigravity, Anthropic, OpenAI/Codex, OpenCode Go, GitHub Copilot, Gemini, OpenRouter, Z.AI, MiniMax, Kimi, Ollama Cloud, and xAI SuperGrok, plus metadata-header probes for compatible OpenAI, GitHub Copilot, and xAI API-key configurations. Availability depends on the provider and credential type; unsupported providers simply do not show quota details.

On OpenCode 2.2.0+, Console-routed providers use the server's workspace-scoped usage endpoint,
including in attach-only mode. The extension shows applicable Console dollar budgets and Go's separate
5-hour, weekly, and monthly allowances. Per-model budgets use the selected model's spend; shared
budgets keep their shared totals. This path never reads local credentials. Only a missing endpoint
permits the older credential-based adapter, which needs a verified local service; signed-out responses and errors do not switch accounts.

To retrieve quota metadata, the extension host can:

- Read the active OpenCode credentials through the OpenCode API (`GET /api/credential`) and provider/model metadata. The extension does not read OpenCode's credential files. With a remote server, the extension uses only its OpenAI credential.
- Read provider-specific local credentials when available: `~/.claude/.credentials.json`, `${CODEX_HOME:-~/.codex}/auth.json` or `CODEX_TOKEN`, `${GEMINI_HOME:-~/.gemini}/oauth_creds.json` or `GEMINI_ACCESS_TOKEN`, and GitHub CLI `hosts.yml` under its configured or default config directory.
- Contact provider quota or metadata endpoints with those credentials, or inspect supported local metadata and proxy endpoints such as Antigravity and Anthropic status data.
- Refresh an expired Anthropic OAuth token sourced from `~/.claude/.credentials.json` after an authentication failure and atomically write the refreshed credentials back to that file. OpenCode-sourced Anthropic credentials are not rewritten.

When neither the corresponding VS Code model setting nor a valid `small_model` is configured and an OpenAI GPT Luna Fast model is available, commit-message generation and the auto-approve judge can also make a one-off OpenAI quota lookup to determine whether that model is eligible.

### Recommended OpenCode Configuration

The extension loads agents, providers, models, and MCP tools from your local OpenCode configuration. The most reliable setup is to treat model selection as an agent-level concern in OpenCode.

Recommended approach:

- Use one strong default primary agent for normal build work.
- Create focused subagents for distinct task types such as exploration, planning, review, or documentation.
- Pin each subagent to the provider/model that best fits that task.
- Let the main agent decide which subagent to invoke for a task instead of manually switching models for every step.
- Keep the visible model list in the extension small and practical so the picker stays useful.

This allows a flow where the main agent orchestrates work across different models:

- the primary agent handles the main conversation
- it invokes a fast read-only subagent for search or codebase exploration
- it invokes a stronger analysis model for review or planning
- it invokes a cheaper documentation-oriented model for docs or summaries

In OpenCode, this is configured by assigning `model` per agent or subagent. If a subagent does not define its own model, it inherits the model of the primary agent that invoked it.

The following example uses the legacy configuration format, which OpenCode V2 accepts. For native V2 configuration, use `agents` instead of `agent`, `agents.title.model` instead of `small_model`, and `request.body.temperature` instead of `temperature`. See the [upstream mapping of legacy fields](https://opencode.ai/v2/docs/migrate-v1/#agents-and-modes).

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "openai/gpt-5.6-sol",
  "small_model": "openai/gpt-5.6-luna",
  "agent": {
    "build": {
      "mode": "primary",
      "model": "openai/gpt-5.6-sol"
    },
    "plan": {
      "mode": "primary",
      "model": "openai/gpt-5.6-terra",
      "temperature": 0.1
    },
    "explore": {
      "mode": "subagent",
      "description": "Fast read-only codebase exploration",
      "model": "openai/gpt-5.6-luna"
    },
    "review": {
      "mode": "subagent",
      "description": "Read-only code review",
      "model": "openai/gpt-5.6-terra",
      "temperature": 0.1
    },
    "general": {
      "mode": "subagent",
      "description": "General multi-step execution",
      "model": "openai/gpt-5.6-terra"
    },
    "vision": {
      "mode": "subagent",
      "description": "Image inspection for text-only parent models",
      "model": "openai/gpt-5.6-luna"
    }
  }
}
```

A practical default setup is:

- `build` and the global default: Sol for primary implementation work
- `general`, `plan`, and `review`: Terra for general-purpose subagent work and analysis
- `vision`, `explore`, `small_model`, and other lightweight helpers: Luna for fast, inexpensive focused tasks

Additional recommendations:

- Set one strong global default `model`.
- Set `small_model` for cheap background or lightweight tasks.
- Explicitly pin important subagents to their own models.
- Use project `opencode.json` or `.opencode/agents/` if you want team-shared routing.
- Keep provider credentials and secrets in your user-level OpenCode config instead of project config.
- Use rules with `action: "subagent"` in native V2 `permissions`, or `permission.task` in the legacy configuration format, to control which subagents a primary agent may invoke.

## Permissions And Questions

OpenCode approval flows stay inside the chat UI.

- Permission requests appear inline and can be answered with `Reject`, `Once`, or `Always`.
- Follow-up questions appear inline with selectable options and optional custom input.
- Each session can run in `Default`, `Auto`, or `Full access` permission mode.
- Use the permission control in the composer toolbar to switch the active session between those modes.

Permissions from child and deeper sub-agent sessions inherit the nearest explicitly selected mode in
their parent session tree. When manual approval is needed, the extension surfaces the child request in the
parent conversation while keeping the request owned by the child session.

`Default` leaves permission decisions to OpenCode. Rules from your OpenCode configuration and selected
agent determine which actions are allowed, denied, or sent to the extension for manual approval. The extension does
not add session-level permission rules in this mode.

OpenCode defaults depend on the agent. The V2 base policy allows most actions and asks for
external-directory access and `.env` reads, with an allowance for `.env.example`.
V2 has no `doom_loop` or `lsp` permission action. Agent rules can further restrict these defaults.

See [V2 permissions](https://opencode.ai/v2/docs/permissions/) for the full list of permission keys
and configuration examples for global and per-agent `allow`, `ask`, and `deny` rules. Rules can match
tools, commands, paths, subagents, skills, URLs, and external directories. When multiple patterns
match, the last matching rule wins.

`Auto` is the first-run mode. Its deterministic rules allow known read-only permissions,
subagent launches, web searches, non-deleting edits whose canonical paths stay inside the
permission-owning session's Git-backed workspace, and strictly parsed inspection commands. Web fetches
and other requests not decided locally fall through to model or manual review. Actions inside a
subagent remain subject to the inherited permission mode. Ambiguous or out-of-workspace paths and
command composition or options that may mutate state also require further review.

Requests not decided by local rules may be sent, with their command, path, metadata, and recent user
permission decisions, including the instructions you gave with a rejection, to the configured model
in a temporary hidden judge session. The judge may allow the exact request once, reject it when it
retries the same action you rejected, or show the normal manual prompt. A different approach that
reaches the same result is reviewed on its own merits: it is allowed only if it would be allowed
anyway, and when it is unclear whether you want it you are asked, never silently rejected. Your
rejection instructions can show what you want instead, but they never approve anything by
themselves. Every reviewer applies this rule whatever `opencode.permissions.onReject` is set
to. Allow and reject verdicts are cached briefly for identical permission context and decisions.
Switching away from `Auto` prevents an unfinished judge request from granting permission.

When automatic review falls back to manual approval, the prompt shows a concise action summary when
available, the full request metadata with copy actions, and the judge's reason under `AI check`.

The chat judge uses `opencode.permissions.approveModel` first, then OpenCode's `small_model`, OpenAI GPT Luna, GitHub Copilot GPT Luna, and the selected OpenCode session model. Right-click a model in the Models view to set the VS Code user setting.

`opencode.permissions.decisionModel` selects one decision reviewer that runs before the chat judge.
Turn on TypeSafe's Jev with its toggle in the Models view after **Add decision model**, or set the
value to `typesafe/jev-latest`; the extension then sends unresolved Auto-mode permission details to
TypeSafe with your API key. There is no separate Jev setting, and the old
`opencode.decisions.jev.autoApprove` value is not read. Any other value selects an OpenCode-hosted
decision model through the server's native decisions API (OpenCode 2.2.0+), which uses the
server's base configuration and credentials, not arbitrary workspace configuration. The
**OpenCode decision model** selector in the Models view is hidden unless
`opencode.debug.showDecisionModels` is on. Selecting a native model replaces Jev, and turning
Jev on replaces a native model. Allow requires probability at least 0.8, confidence at least 0.75,
and destructive-action and approval-steering probabilities below 0.2. Reject requires probability
at least 0.9 and a prior user rejection. Other valid answers show the manual prompt. Errors and
timeouts fall back to the chat judge. External-directory requests remain local-only. Turning Jev
off, disconnecting it, or selecting **Off** in the native selector clears only its own selection.

`Full access` updates the session permission rules and auto-approves pending permission prompts for that session. Select it only when the session can operate without confirmation.

In the Permissions screen, **Server memory** lists saved allowances from approvals
the extension observed. On V2.1+ servers with editing support, use the pencil button to
change an allowance's permission name or resource pattern, then save or cancel.
This does not change project or session rules. Older servers keep their existing
removal controls; legacy allowances marked **Restart to clear** cannot be edited.

## Generate Commit Messages

The extension integrates commit-message generation directly into VS Code Source Control.

1. Stage the exact changes you intend to commit.
2. Use the quick wand icon in the Source Control toolbar, or run `OpenCode: Generate Commit Message` from the Command Palette.
3. Review or edit the generated text in Git's commit input, then commit normally.

The extension uses staged changes when the index is non-empty. If nothing is staged, it uses tracked unstaged changes and untracked files instead. It never mixes the two scopes. The extension rejects unresolved merge changes and reports when neither scope has usable changes.

The wand changes to a Stop action while that repository's generation is active. Select it to cancel,
or run `OpenCode: Cancel Commit Message Generation`.
The Source Control action cancels that repository; the Command Palette action cancels all active commit-message generations.
Cancellation also covers preparation and final validation. Generate again to retry after cancellation or failure;
the extension does not automatically resend model requests, and a cancelled attempt cannot apply a late result.

Set `opencode.commitMessage.rules` for custom style and format instructions, such as `Use Conventional Commits with a scope.`
User settings provide a default. Workspace or folder settings override it for the selected Git repository,
including in multi-root workspaces. These instructions take precedence over inferred commit style, but not
grounding in the diff, output validation, or the prohibition on tools and automatic commits.

See [Custom commit-message prompts](commit-message-prompts.md) for short examples and settings instructions.

The model is selected in this order:

1. The `opencode.commitMessage.model` VS Code user setting
2. OpenCode's repository-scoped `small_model`, when configured
3. OpenAI GPT Luna, preferring Luna Fast when the connected account is confirmed as a Pro plan
4. GitHub Copilot GPT Luna
5. The active OpenCode chat model, using an available low-reasoning variant instead of the selected high or max variant

When no explicit route is available, the helper request omits its model and OpenCode uses its default. Right-click a model in the Models view to update the VS Code user setting.

All paths, up to 60,000 characters of the selected patch (larger patches are sampled across files), and a style profile inferred from the last 50 commits with up to eight example subjects are treated as untrusted input in a temporary tool-disabled session. Untracked file content has separate per-file and total size limits. On native Windows, the extension includes each untracked path with a `content unavailable` marker but omits its contents because Windows does not provide the atomic no-follow file read used to prevent path replacement during generation. Tracked unstaged diffs are unaffected. Split larger changes into smaller commits for the most accurate result. The extension never logs the patch, stages files, or executes the commit. It also rechecks the selected changes and commit input before applying a result, so a slow generation cannot silently overwrite newer work.

## Walk Through Changes

A walkthrough explains a diff briefly and in reading order. It covers only what matters, such as changed behavior, contracts, and risky logic, in a few stops that each build on the last, with one or two sentences per stop. Trivial edits like formatting, imports, renames, and comments stay out of the stops and get one compact summary at the end. Stops the change rests on are marked **Key change**; supporting ones are marked **Context**. A few stops carry a factual note, such as a design decision, a new dependency, or an untested promise. Walkthroughs never review or judge the code.

Nothing runs automatically. To start a walkthrough, run `OpenCode: Walk Through Changes` from the Command Palette. It explains staged or unstaged changes, or asks which when both exist, including all uncommitted changes.

The result opens as a Markdown report in the preview, like `/stats`. Each stop shows the exact diff hunks under one header per file, with the file and each hunk's start line linked so they open in the editor (in VS Code and VS Code Insiders; other forks show plain paths). **Also changed** holds the summary of trivial edits and one line listing the files no stop explains, including generated files such as lockfiles, which are never sent to the model, and binary or omitted content. The explanations are AI-written; regenerate after the code changes.

Walkthroughs need a capable model, so they never use OpenCode's `small_model` or the commit-message model chain:

1. The review model from `opencode.walkthrough.model`, set with **Use for reviews** in a model's context menu in the Models view, where it shows a **review** tag. Add `#variant` to the setting, such as `openai/gpt-6-sol#high`, to pick its reasoning.
2. Otherwise the active chat's selected model and reasoning.

The diff is treated as untrusted input. How much diff a walkthrough sends depends on the model: up to half its context window, at most about 200k tokens, or about 50k when OpenCode does not report the window. The progress notification shows the estimated size. A larger diff first leaves out tests, then docs; the report header says so and lists those files under **Also changed**. If the rest still does not fit, the extension refuses rather than truncating and suggests staging a subset or picking a model with a larger context window.

## Output In The Chat

The extension renders OpenCode output as structured UI instead of plain text only.

- Streaming assistant messages
- Tool call cards with live status
- Expanded shell tool cards stream command output while running, show failed or aborted output inline, and provide a command copy action
- Long tool input or output can open in a read-only editor tab
- Inline permission and question prompts
- Permission-rejected tool calls remain visible with a `rejected` label; when rejection stops the
  turn, its summary says `Permission rejected`
- Todo tracking from `todowrite` or related todo events
- Complete inline file-edit previews when `opencode.chat.showFileDiffs` is enabled; filenames in the previews open the corresponding file
- Session summaries with changed-file counts and line additions/deletions
- Context compaction markers when OpenCode summarizes a session
- Mermaid diagrams from completed `mermaid` code fences, shown whole at the chat width without a height limit, with source fallback, copy, and a control that opens the diagram in a new focused editor tab
- Navigable `session:<id>` references in assistant output
- Usage-limit banners when a run is retrying against provider limits
- A transport banner when the OpenCode event stream is reconnecting and live updates may lag temporarily
- A slow-request banner when an OpenCode request has been waiting for more than 15 seconds
- A jump-to-latest button when you scroll away from the bottom of the chat; clicking it returns to the newest message and re-enables auto-follow
- Completed turn summaries expose `Copy final response` and `Fork chat from here` actions. Copying uses the final assistant text from that turn.
- Right-click your prompt or use its **…** menu to choose **Edit message**, **Fork from here**, or **Undo to here**. **Edit message** appears for prompts that can be edited. You can fork while the agent works. Editing and undo become available when the session is idle.

OpenCode controls automatic compaction through its own configuration and defaults. The extension does not override it. Use the compact action or `/compact` to request compaction on demand.

Hold `Option`/`Alt` to show turn numbers and message timestamps. While the chat has focus on Windows, bare `Alt` does not activate the native menu bar.

Hold `Alt` or `Option` while viewing a sufficiently long final answer to reveal its read-mode action. Read mode opens the rendered answer in a focused dialog; close it with `Escape`, the close button, or a click outside the content.

Editable user messages expose an edit action. Sending the replacement removes that user message and the later conversation history before resending, but it does not restore files changed in the workspace. Use session `/undo` or `/revert` when you need OpenCode's revert workflow instead.

### Shell Edits In Claude Agent Chats

Claude Code (the `claude-agent` provider) often edits files with shell commands, such as Python scripts or `sed`, rather than edit tools. For these steps, the extension shows the files OpenCode recorded as changed during the step below its command, in the same rows as edit-tool changes:

- **Edited rows** list the files a command names, by absolute path or relative to its working folder, including after a simple `cd`. Their line counts and diffs come from OpenCode's snapshots before and after the step, and follow `OpenCode: Show File Diffs` like other edits.
- **N other files changed during this step** groups the remaining recorded files in a closed, muted row. OpenCode records every change in the checkout while a step runs, whoever made it, so these can come from another chat, a background process, or you. A script that builds its paths, rather than naming them, also lands here.

Naming a file is not proof that the command changed it: a command that only reads a file that another chat edited at the same time still lists it as edited. Completed steps fold these rows into `Explored`, which counts named files as edits and leaves the other files out unless they are all the group contains.

Images that a tool returns, such as a screenshot the agent reads, stay visible under the `Explored` summary while it is collapsed. Select an image to open the preview. Replies also keep `<details>`, `<kbd>`, `<sub>`, `<sup>`, and `<mark>` written as HTML; other raw HTML tags, including `<img>`, are removed.

The snapshots must be on this machine. With a remote or attach-only server, the rows show file names without line counts or diffs. Steps from other providers and steps without a shell command are unchanged.

### Changed-Files Panel

Turn on `opencode.chat.showChangedFiles` to list the files a chat changed above the chat input. Each file appears once, however many steps or subagents changed it. The panel chooses its source per chat:

- **Chats without subagents or shell commands** count only the files changed by the chat's own file-edit tools, with line counts. An edit counts once it is applied, so failed, rejected, and waiting edits are left out. OpenCode does not report what a `write` replaced in an existing file, so that file has no line counts and the panel hides its line total.
- **Chats with subagents, or that ran a shell command,** use the files OpenCode recorded as changed during each step of the chat and its subagents. This covers edits made by scripts and by subagents. The extension compares OpenCode's first and last workspace snapshots for those files, so the list shows the net change: added, modified, or deleted, with line counts. Files that were restored, or created and then deleted, are left out, as are scratch files in the system's temporary folder. Edit-tool changes in other folders outside the checkout still count.

If OpenCode recorded no snapshots, for example outside a Git repository or with snapshots turned off, the panel counts only the chat's own file-edit tools.

Click a file to open its current Git diff, or the current file if it has no Git change. The row's counts describe the chat history, so they can differ from the diff you open.

Recorded steps have limits:

- **They can include unrelated changes.** OpenCode compares the workspace before and after each step, not who made each change. Files that you, another chat, or a background process change while a step runs are counted too. Long steps and parallel subagents make this more likely. Line counts also include your own edits to a listed file between steps. Review the Git diff before treating the list as the chat's own work.
- **They can differ from Git's current status.** The comparison starts when the chat started, not at the last commit. Files stay listed after you commit them, and changes made before the chat are not counted. Changes made after the last recorded step do not appear.
- **They skip some files.** OpenCode leaves out files ignored by Git and new files over 2 MB. Subagent and shell changes appear after their step ends.
- **Applying a rewind can hide the totals.** OpenCode can keep a subagent after **Apply** removes the prompt that started it. If the remaining history does not identify that subagent's parent step, the panel leaves its files out and shows **Details omitted**.
- **Status and line counts need local OpenCode snapshots.** With a remote server, files known only from step records show no status or line counts. That includes a file that the chat's own edit tools changed if a subagent, a shell command, or another tool could have changed it too. The panel then hides its line total, and files that were later restored usually stay listed. Remote chats leave a restored file out only when the first and last snapshots that cover it are identical, because that needs no access to the server's files.

## VS Code Commands And Keybindings

- `OpenCode: Focus Chat` - focuses the editor chat you used last, or opens a new one
- `OpenCode: New Session` - opens a new editor chat, or the unsent one
- `OpenCode: New Chat Editor` - each open draft gets its own row in the session list until its first message creates the session. The command returns to the unsent draft, typed text included, instead of opening another one. The draft row also appears under `Active`. Its close button, shown when you hover the row, and `Close session` in its context menu discard the draft.
- `OpenCode: Rename Session`, `OpenCode: Copy Session Name`, `OpenCode: Close Session`, and `OpenCode: Move Session to Recycle Bin` - also in the `...` menu of an editor chat tab. `Rename Session` and `Copy Session Name` are also in the context menu of a chat tab and act on that tab's session, also when the tab is not the active one. If they cannot tell the tab from another chat tab, for example when another editor group has a chat tab at the same position, they ask you to select the tab first. An unsent chat can be renamed, and its name copied, after its first message. `Close Session` and `Move Session to Recycle Bin` act on the tab's root session, also when the tab shows a sub-agent; `Rename Session` renames the session the tab shows. `Close Session` removes the session from `Active` and closes its tab. `Move Session to Recycle Bin` works like the same action in the chat menu: it stops running work in the session, moves the session and its sub-agents to the Recycle Bin, and closes the tab.
- `OpenCode: New Chat Window`
- `OpenCode: New Terminal Editor`
- `OpenCode: Search Sessions`
- `OpenCode: Open Settings`
- `OpenCode: Show File Diffs` or `OpenCode: Hide File Diffs` - also the diff button in the editor chat tab title
- `OpenCode: Use Single Chat Tab in This Window` or `OpenCode: Use Separate Chat Tabs in This Window` - also the pin button in the **OpenCode** view title. The single chat tab reuses one pinned editor tab for this window's chats. Each window keeps its own choice after a reload, and new windows start with separate tabs. The change applies to the next chat you open: tabs that are already open keep their chats until you close them. Switching sessions updates the tab title and keeps each chat's drafts, scroll position, and `/btw` dialog. Closing the tab keeps its conversation chats too: opening one of their conversations again brings its chat back with its draft, files, and images. PDFs, an open `/btw` dialog, and a New Chat that was never sent do not come back, and a message you were editing returns to the draft it replaced. The extension keeps the 20 most recently closed chats in memory until the window reloads. Only the single chat tab brings them back: with separate tabs, the conversation opens without the closed chat's draft, and the extension discards that draft. Closing the tab does not change **Active**, delete history, or stop running agents.
- `OpenCode: Manage Skills`
- `OpenCode: Manage MCPs`
- `OpenCode: Manage Plugins` - lists the external plugins OpenCode loaded for the workspace and updates package plugins. Built-in OpenCode plugins are not listed. **Check for updates** queries the package registry and shows **Update** beside each outdated package plugin. **Update** and **Update all** install the newer package, OpenCode reloads it, and the panel reports the new version or that the plugin was already up to date. Local plugins have no **Update** button.
- `OpenCode: Open Global OpenCode Config`
- `OpenCode: Abort Session`, `OpenCode: Previous Session`, and `OpenCode: Next Session` - act on the editor chat you used last
- `OpenCode: Go Back in Session History` or `OpenCode: Go Forward in Session History`, or `Alt+Left` / `Alt+Right` (`Ctrl+-` / `Ctrl+Shift+-` on macOS) while an editor chat has focus. They move between the sessions that chat showed
- `OpenCode: Reconnect to OpenCode` - connects to OpenCode again, also when a connection is running. Use it after you restart or update the OpenCode server. It does not start, stop, or restart OpenCode
- `OpenCode: Show OpenCode Schedules` opens the **OpenCode Schedules** tab listing OpenCode automations (timers, cron schedules, and MCP event watches) with their next and last runs and last output. It is also **Show Schedules** in the **OpenCode** view's **...** menu, next to **Manage MCPs** and **Manage Plugins**. You can pause or resume a schedule, run an active timer schedule now, and delete a paused or completed schedule after confirming. Pause an active schedule before deleting it. **Current project** limits the list to the chat's folder; turn it off to see schedules from every folder on the server. The composer shows a calendar count when the selected folder has unfinished schedules; select it to open the tab with **Current project** on. The command is hidden with a server without automations
- `OpenCode: About`
- `OpenCode: OpenCode Version History` - opens the OpenCode release notes. It is also **OpenCode version history** in the **OpenCode** view's **...** menu
- `OpenCode: Open GitHub`
- `OpenCode: Show Output`
- `OpenCode: Open Source Control`
- `OpenCode: Generate Commit Message` generates from staged changes, or from the unstaged working tree when the index is empty, using the configured VS Code commit-message model, OpenCode `small_model`, OpenAI GPT Luna, GitHub Copilot GPT Luna, or the active chat model at low reasoning, in that order. It fills the selected Git repository's commit input without committing
- `OpenCode: Cancel Commit Message Generation` stops a running commit-message generation
- `OpenCode: Walk Through Changes` explains staged, unstaged, or all uncommitted changes of the selected Git repository in reading order and opens the result as a Markdown report
- `OpenCode: Open Global AGENTS.md`
- `OpenCode: Initialize Project AGENTS.md`
- `OpenCode: Add to Context` from Explorer, from the Command Palette (adds the active file), or `Cmd+Shift+K` / `Ctrl+Shift+K` when focus is outside the editor and terminal
- `OpenCode: Add to Context` from the editor selection context menu, or `Cmd+Shift+K` / `Ctrl+Shift+K` with an editor selection. Without a selection the key keeps its VS Code default (`Delete Line`)
- `OpenCode: Add to Context` from the terminal context menu, or `Cmd+Shift+K` / `Ctrl+Shift+K` while the terminal is focused and has selected text

VS Code's `focusedView` and `auxiliaryBarFocus` keys do not change while focus is inside a webview, so the extension sets its own context keys for keybinding `when` clauses:

- `opencode:chatFocused` - `true` while the sidebar session list or a chat editor has focus
- `opencode:focusedChatSurface` - `sidebar` for the session list or `editor` for a chat; unset otherwise

For example, one key can focus the chat you used last and, while the session list has focus, maximize the secondary sidebar:

```json
[
  {
    "key": "ctrl+alt+v",
    "command": "opencode.chat.focusInput",
    "when": "opencode:focusedChatSurface != 'sidebar'"
  },
  {
    "key": "ctrl+alt+v",
    "command": "workbench.action.toggleMaximizedAuxiliaryBar",
    "when": "opencode:focusedChatSurface == 'sidebar'"
  }
]
```

## Settings

The Settings editor groups the extension's settings into these categories, in this order. Settings that send data for extra inference, spend tokens, or choose an executable are read from user settings only, so a repository's workspace settings cannot change them. The exception is `opencode.chat.fallbackTitle`, which workspace settings can also enable.

Chat:

- `opencode.chat.autoAttachActiveFile` - attach the active file or editor selection to chat automatically; defaults to `true`
- `opencode.chat.autoAttachProblems` - include VS Code Problems context in chat; defaults to `false`
- `opencode.chat.showFileDiffs` - show line-by-line edits in file-change tool cards; defaults to `false`
- `opencode.chat.expandThinking` - keep each thought in its own row and expand it after two seconds of active reasoning. Expanded thoughts stay open when they finish unless you close them. Like file edits, thoughts stay in place through later prompts and move to `Explored` when you reopen the chat. Defaults to `false`
- `opencode.chat.groupActiveEdits` - treat file edits in the running turn like other tool calls: a running edit or patch shows in the active tool row, then joins `Explored` when it finishes, instead of keeping its own row until you reopen the chat. Several edits from one step, whether parallel calls or one patch that changes many files, share one active tool row, the same height as any other, that says how many files are being edited and, once edits finish, the lines added and removed. Turning it on mid-turn groups finished edits immediately. Defaults to `false`
- `opencode.chat.remoteImages` - `off`, `ask`, or `on` for HTTPS Markdown image previews; user settings only; defaults to `ask`
- `opencode.chat.showChangedFiles` - show the [changed-files panel](#changed-files-panel) above the chat input; defaults to `false`
- `opencode.chat.showContextUsageForActiveSessions` - in the session list, replace the age of active and running sessions with how full the context window is, such as `18%`. It turns yellow at 70% and red at 90%, like the composer's context ring. Hover it for the exact time. Defaults to `true`.
- `opencode.chat.sessionTicketPattern` - override the case-insensitive ticket pattern in User Settings, for example `"\\b(?:RLPR|OPS)-\\d+\\b"`.
- `opencode.chat.sessionArchiveAfterDays` - number of days without updates after which an ordinary session moves to `Archive`, from `1` through `365`. Defaults to `2`.
- `opencode.chat.sessionGroupsPerPage` - number of date or ticket groups to show at a time (default `10`). Use the ellipsis button to show the next batch.

**Active** filters the loaded catalog to the working list. New conversations start active, and sending a message makes a conversation active again. Use **Close session** to remove a conversation from this list, or **Mark active** to bring it back. When you hover a conversation, its age changes to a button: × closes an active conversation, and a blue dot marks another one active. Outside the **Active** filter, the same blue dot as the filter marks active conversations that show no other status. Opening and closing editor tabs does not change the list. Searching still finds conversations outside it. A conversation that you mark active from search, or from another folder, joins the filter even when the loaded catalog does not include it, until the window reloads. A working-list change does not interrupt the agent or modify OpenCode history.
- `opencode.chat.fontSize` - chat text size from `6` through `100`; defaults to `null`, which uses VS Code's `chat.fontSize`. Tool and diff editor content follows `chat.editor.fontSize`

The chat input shows elapsed time during active turns. When three or more panels are visible above the input, the extension groups them into tabs.

Use the scope picker inside the session search field to choose which OpenCode sessions appear. **Folder** shows exact working-directory matches, **Nested** includes folders beneath it in the same OpenCode project, and **Project** shows the entire containing Git project. The extension remembers the choice for each project; non-Git folders offer Folder and Nested independently. Below the divider, choose **Plain**, **By day**, or **By ticket**. The extension remembers grouping independently of the scope.

When one folder is open and **Nested** or **Project** lists sessions from folders beneath it, such as a folder of repositories, a **Folder** picker appears above the search field and above the **Active** list. Its first entry, named after the open folder, shows every session. Each other entry is a direct child folder that holds loaded sessions, and it shows the sessions in that folder and the folders beneath it. A moved conversation belongs to the folder it moved to. The picker filters the list only: new chats still start in the open folder. **Folder** scope hides the picker, and the choice resets when the open folder changes. While a child folder is selected, more sessions load only when you click **Show more sessions**, and the Recycle Bin hides **Empty**, which would also delete other folders' entries. Search reads the first 30 matches in the open folder and then keeps those in the child folder; when none of them is there, the list says so and asks you to refine the search. A window with several workspace folders keeps its workspace **Folder** picker instead.

Permissions:

- `opencode.permissions.defaultMode` - initial permission mode when no saved project or global selection exists; defaults to `auto`. Workspace settings can select a stricter mode than your user setting, never a more permissive one
- `opencode.permissions.approveModel` - chat model that reviews Auto-mode permission requests, as `provider/model`. When a decision model is set, it reviews only the requests the decision model fails to answer. Empty selects a suitable model automatically. User settings only; selected from the extension's Models view
- `opencode.permissions.decisionModel` - decision model that reviews Auto-mode permission requests before the chat model. `typesafe/jev-latest` uses TypeSafe's Jev directly once it is connected with **Add decision model** or `TYPESAFE_API_KEY`; the Jev toggle in the Models view writes this value. Any other `provider/model` selects an OpenCode-hosted decision model (OpenCode 2.2.0 decision generation). There is no separate Jev setting. User settings only; empty by default
- `opencode.permissions.onReject` - rejected-permission guidance added to the session system prompt: `default`, `custom` (uses `opencode.permissions.onRejectCustom`), or `off`. User settings only; defaults to `default`. See [authoritative resolution](permission-lifecycle.md#authoritative-resolution). The auto-approve reviewers always apply the same rule whatever this is set to: a rejection blocks retrying the denied action, while a different approach gets its own review
- `opencode.permissions.onRejectCustom` - custom guidance used when `opencode.permissions.onReject` is `custom`; user settings only
- `opencode.permissions.showAutoApproveDots` - show permission activity dots beside **Auto approve**. Hover over a dot for the request and its status. Defaults to `false`.

Utilities:

- `opencode.followups.enabled` - suggest optional next actions after completed Build responses on OpenCode V2; user settings only; defaults to `true`
- `opencode.followups.model` - optional provider/model override for follow-ups; empty uses the session's model and reasoning; user settings only
- `opencode.commitMessage.model` - provider/model used to generate commit messages; stored in VS Code user settings and selected from the extension's Models view
- `opencode.commitMessage.rules` - style and format instructions, resolved from user, workspace, and folder settings for the selected Git repository
- `opencode.walkthrough.model` - provider/model, optionally `#variant`, used for changes walkthroughs; empty uses the active chat's selected model and reasoning. Stored in VS Code user settings and selected with **Use for reviews** in the extension's Models view
- `opencode.promptTracing.enabled` - add a `OC_VSCODE_TRACE_V1` attribution line to auxiliary inference prompts for compatible proxy hooks; user settings only; defaults to `false`. See [prompt tracing](prompt-tracing.md)

### Desktop notification clicks

- `opencode.notifications.native` - show operating-system notifications for completed replies, plans, permission requests, questions, and background processes that may be stuck when the originating window is not focused; defaults to `false`
- `opencode.notifications.sound` - choose which of those events play a sound; all off by default

Clicking a native notification reveals its chat in the window that sent it. The extension uses the conversation's existing editor tab if it has one, including for a child chat; otherwise it opens a new editor tab. In a multi-root workspace the chat keeps its own working directory even if you have since selected a different folder.

On macOS the notification helper contacts the sending window directly. This avoids a [VS Code routing issue](https://github.com/microsoft/vscode/blob/fd90a6deb021003d28f232fd2199a70348aa3d28/src/vs/platform/url/common/urlIpc.ts#L52-L85) where a link for window 1 can go to window 14. If the sender does not respond, the helper passes the link to VS Code. On all platforms, if a different OpenCode window receives the link, it leaves its current chat alone and asks the sender to take the click.

**If the sender cannot claim the click**, for example after closing or reloading, the extension offers to open the original folder or saved `.code-workspace` in a new window. This reopens the project, not the chat. Unsaved multi-root workspaces can reopen only the recorded folder. Scratch windows have no project to reopen. If VS Code never delivers the callback or the extension is unavailable in the receiving window, there is no automatic recovery.

If VS Code cannot create a window callback when the banner is sent, the extension uses its project-only link for folder and saved-workspace windows. Older project-only notifications still work. Native notifications are unavailable in remote windows; on Linux the `gdbus` fallback displays a banner without a click action.

Usage and Limits:

- `opencode.providerLimits.statusBar` - show pinned provider limits one at a time (`rotating`) or all at once (`all`); defaults to `rotating`
- `opencode.chat.cacheWarningTokens` - warn above the chat input when an idle session's prompt cache has likely expired and its context holds at least this many tokens; `0` turns the warning off; defaults to `300000`. See [prompt cache lifetimes](#prompt-cache-lifetimes)
- `opencode.usageReports.showCacheWrite` - show cache write tokens in a separate usage report column; defaults to `false`

OpenCode CLI and Server:

- `opencode.server.command` - optional path to the OpenCode CLI executable. The extension uses it for version checks and terminal actions, not to start a server. Empty prefers `opencode2`, then `opencode`. Read from user or remote settings only; workspace and folder values are ignored
- `opencode.server.mode` - `"local"` (default) or `"remote"`. `local` attaches to the verified OpenCode V2 service registered on the extension host. `remote` attaches to a server on `127.0.0.1` at `opencode.server.port`. Machine setting; reload the window after changing it. A saved `"managed"` value reads as `"local"`. When no mode is set, a saved legacy `autoStart: false` selects `"remote"`.
- `opencode.server.port` - the forwarded port of a remote server, an integer from 1 through 65535. Empty uses `4096`. `local` mode uses the registered service's port. Workspace settings can also set this value. An existing `"auto"` value reads as empty. Reload the VS Code window after changing it

### Advanced and debug settings

These settings are tagged as advanced, so the Settings editor hides them unless you search for the exact setting ID or turn on **Advanced** in the Settings filter:

- `opencode.promptCompletion.model` (Utilities) - optional provider/model for inline prompt suggestions; empty turns them off. Choose an eligible model with **Use for prompt completion** in the extension's Models view
- `opencode.chat.fallbackTitle` (Utilities) - enabled by default. If a chat goes idle and still has a placeholder title, the extension asks the model to name it. If the opening prompt includes images, the chat model uses the images and caption together. For new chats created without a title, the extension also checks generic titles like `Empty message` and `Check this` once. Renaming the chat in the extension cancels that check. Set this to `false` to rely on OpenCode alone.
- `opencode.debug.simulateNoProviders`, `opencode.debug.showQuotaWarning`, `opencode.debug.resetWarningDays`, and `opencode.debug.showDecisionModels` (Debug) - development and recovery testing only

### Renamed settings

When a local VS Code window starts, the extension moves a value saved under this old key in your user settings to the new key and removes the old one; if both are set, the new key wins and the old value is removed. In remote windows the extension does not move anything and keeps reading the old key while the new key is unset. VS Code marks the old key as deprecated. If Settings Sync shares your settings with an older OpenCode version on another machine, that version no longer sees a moved value.

| Old key | New key |
| --- | --- |
| `opencode.chat.autoApproveModel` | `opencode.permissions.approveModel` |

Other settings were renamed or removed without backward compatibility. The extension no longer reads these keys, so set the new key again if you used one:

- Renamed: `opencode.chat.autoRenameUntitledSessions` (now `opencode.chat.fallbackTitle`), `opencode.chat.promptCacheWarningTokens` (now `opencode.chat.cacheWarningTokens`), `opencode.chat.defaultPermissionMode` (now `opencode.permissions.defaultMode`), `opencode.chat.permissionGuidance` and `opencode.chat.permissionGuidanceText` (now `opencode.permissions.onReject` and `opencode.permissions.onRejectCustom`), `opencode.chat.autoApproveDecisionModel` (now `opencode.permissions.decisionModel`), `opencode.chat.followupsEnabled` and `opencode.chat.followupModel` (now `opencode.followups.enabled` and `opencode.followups.model`), `opencode.chat.promptCompletionModel` (now `opencode.promptCompletion.model`), `opencode.chat.promptTrace` (now `opencode.promptTracing.enabled`), `opencode.providerLimits.statusBarDisplay` (now `opencode.providerLimits.statusBar`), `opencode.review.model` (now `opencode.walkthrough.model`), and `opencode.debug.showNativeDecisionModels` (now `opencode.debug.showDecisionModels`).
- Removed: `opencode.chat.tabbedPanels` (formerly `opencode.chat.groupComposerBlocks`), `opencode.chat.showTurnTimer`, and `opencode.chat.showEmptyStateHistogram`.
- Removed in 2.0: `opencode.chat.sessionsPaneSide` (formerly `opencode.chat.desktopSessionPaneSide`), `opencode.chat.sessionDefaultAction`, `opencode.chat.showSessionListNewMessage`, `opencode.server.autoUpdate`, `opencode.server.autoRestart`, `opencode.server.warnAboutOutdatedServices`, `opencode.debug.simulateMissingCli`, and `opencode.debug.simulateUpgradeFailure`. The extension no longer starts, updates, or restarts OpenCode.
- Also removed: `opencode.decisions.jev.autoApprove` (turn Jev on again with the Models view toggle or by setting `opencode.permissions.decisionModel` to `typesafe/jev-latest`), `opencode.chat.promptCacheWarming`, and `opencode.chat.promptCacheWarmingMinutes`. The extension no longer keeps prompt caches warm.

## Troubleshooting

- `No verified local OpenCode V2 service`: run `opencode service start` on the extension host, then select **Reconnect**. The extension also rejects a registration whose listener belongs to another OS user or whose PID does not match. See [First Run And Connection](#first-run-and-connection).
- `No OpenCode V2 server at http://127.0.0.1:<port>`: in remote mode, start the server or check the forwarded port and `opencode.server.port`.
- OpenCode CLI incompatible: The extension requires OpenCode V2 `2.6.5` or later. This release was tested with `2.6.7`. The extension checks the reported version, including when `opencode.server.command` points to a custom binary such as `opencode2`. Install OpenCode V2 as described in [Choose And Update OpenCode](#choose-and-update-opencode).
- OpenCode V2 authentication: a local service uses the password in its registration. A remote server uses `OPENCODE_SERVER_PASSWORD` and `OPENCODE_SERVER_USERNAME` from the extension host's environment. If the server rejects them, the extension asks for a username and password and saves verified credentials in VS Code secret storage for that server address. The extension redacts credentials from output.
- OpenCode V2 session settings: The extension stores mutable session annotations locally. The V2 API has no session sharing. OpenCode V2 also accepts the legacy configuration format.
- CLI not on `PATH`: set `opencode.server.command` to the executable path.
- Windows host mismatch: install OpenCode in Windows for a native VS Code window, or inside the distribution for a VS Code WSL window. Run `OpenCode: About` and check `Platform` if the active extension host is unclear.
- Windows update reports a locked file: finish active sessions and stop the OpenCode service before you update it. The extension does not stop OpenCode.
- OpenCode is unavailable: the message describes the OpenCode connection, not the extension. The extension reconnects by itself when the local service is registered again or the remote port accepts connections again. If it recovered before you saw a message, find the reason with **Show Output**.
- OpenCode already running on another port: select `"local"` to follow its standard service registration, or set the forwarded port in `"remote"` mode.
- No models available: connect a provider from the Models view, run `/connect`, or run `opencode auth login`, then reload providers or reopen the extension.
- Provider authentication failed: use `Re-authenticate` on the failed response or provider row, complete the API-key or OAuth flow, then send a new prompt. Use terminal setup if the embedded method is unavailable.
- Provider badge missing: quota metadata is only shown when OpenCode or the provider exposes usable limit information.
- Images do not send: select a model with vision support.
- OpenCode configuration changes are not taking effect: wait for any queued refresh to finish. Edits that you make in configuration files only refresh provider lists in the extension. Restart the OpenCode server with its own tools, then run `OpenCode: Reconnect to OpenCode`.
- Live updates are reconnecting: REST requests still work, but session status can lag until the event stream recovers.
- Session export fails: check the connection to OpenCode. Export reads the session through the server API.
- Server needs a clean reconnect: run `OpenCode: Reconnect to OpenCode`. To restart the server itself, use its own tools, such as its terminal or Docker.
