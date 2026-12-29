<img src="assets/app-icon.png" alt="OpenCode" width="64" />

# OpenCode for VS Code

[![License: MIT](https://img.shields.io/badge/license-MIT-2ea44f.svg)](LICENSE)

The extension runs [OpenCode](https://opencode.ai) inside VS Code. It adds project-aware chat, parallel sessions, plan and change review, model and permission controls, commit-message generation, and usage reports.

**Requires OpenCode V2.** By default, the extension connects to the existing local OpenCode service.

OpenCode remains responsible for agents, providers, models, commands, skills, MCP servers, and their configuration. The extension reads that configuration and provides a VS Code interface for it.

![The OpenCode workbench in VS Code](assets/demo.gif)

## Quick start

1. Build and install the VSIX: `npm install && npm run vscode:install`. The extension is not published to a marketplace.
2. Open a folder and select `OpenCode` in the Secondary Side Bar, or run `OpenCode: Focus Chat` from the Command Palette.
3. If the chat shows **OpenCode is unavailable**, start the [OpenCode V2](https://opencode.ai/v2/docs/) service with `opencode service start`, then select **Reconnect**.
4. Start with a free model if one is available, or connect your own account. You can use `/connect` later to add a provider.

Install OpenCode where the extension runs: the Windows CLI for native Windows, or inside WSL for a WSL window. The extension does not install, start, stop, or update OpenCode. Add the CLI to `PATH` or set `opencode.server.command` to its executable path, so that About can show its version and terminal actions can use it.

VS Code and VSCodium are supported. [Other forks have limited support](docs/vscode-forks.md).

## Why this extension

The extension puts a simple, straightforward UI first, with continuous attention to usability. It integrates deeply with VS Code and supported forks through editor tabs, commands, themes, diagnostics, and Source Control.

- Keep your OpenCode setup: the same models, agents, skills, and MCP servers in VS Code and the TUI.
- Run sessions side by side. Queue the next task or steer one already running.
- Send editor context without copy-paste: selections, diagnostics, terminal output, and references to other sessions.
- See failures and approvals without expanding routine tool chatter. Child-session requests appear in the parent chat.
- Choose permissions per session, review plans and diffs, and draft commit messages without auto-committing.
- Track tokens, provider quotas, and cross-project usage with `/stats`.
- Get desktop notifications for permissions, questions, and completed replies.

A mobile companion PWA is coming. It is currently experimental and available by invitation only.

## OpenCode feature coverage

The extension provides UI for sessions, chat, tools, queues, permissions, models, MCP connections, plans, and todos. Agents, commands, skills, compaction, and tool execution use OpenCode configuration. You can also continue sessions in the OpenCode TUI.

OpenCode V2 has no LSP service. VS Code Problems can still be attached as context, and the extension stores session annotations locally.

## Sessions

Browse workspace sessions in `Recent`, `Archive`, and `Recycle Bin`. Ordinary sessions move to `Archive` after two days without updates; change this with `opencode.chat.sessionArchiveAfterDays`. Right-click a recent, unpinned session and choose `Move to Archive` to move it there now, remove it from `Active`, and close its chat tab. `Move out of Archive` returns it to `Recent`; its next prompt returns it to `Recent` and `Active`. Rows show pinned sessions first, then the rest, each by name, so they do not move while sessions run; `Archive` keeps the newest update first. Search history, filter by status, and open sessions in editor tabs or OpenCode TUI. Rows show activity, changes, token use, and duration; child sessions stay linked to their parent.

Use **Active** as a working list: new chats start active, and **Close session** or **Mark active** changes the list without touching OpenCode history. Group the list **By day** or **By ticket** from the scope picker in the search field. Each open **New Chat Editor** draft has its own row until you send its first message. **New Chat Editor** returns to the unsent draft, typed text included, instead of opening another one. **Close session** in the draft row menu discards it. Rows open in an editor tab, and the pin button in the **OpenCode** view title keeps the current window's editor chats in one pinned tab.

An orange dot marks a chat with a pending question or permission request, and a green dot marks an unread completed reply. Chat indicators and the status bar link to running sessions, requests needing attention, and completed work. When the extension is hidden, VS Code notifications report failures, permissions, and questions. See the [sessions guide](docs/usage.md#sessions).

![Workspace sessions with status, token, and change summaries](assets/sessions.png)

### Desktop notifications

Enable banners with `opencode.notifications.native` and sounds with `opencode.notifications.sound`. Both are off by default. Click a banner to open the chat that requested attention in its originating VS Code window. If that window has closed, [project reopening depends on where VS Code delivers the click](docs/usage.md#desktop-notification-clicks). Alerts use the originating window's focus on every platform, including macOS.

Requires a local desktop host, not SSH, WSL, or containers. On macOS 11+, allow the bundled [OpenCode helper](native/macos-notifications/README.md) in System Settings > Notifications. Linux needs `notify-send` for banners and `paplay`, `aplay`, or `canberra-gtk-play` for sound. OS notification settings apply.

### Experimental macOS menu-bar app

The optional [companion app](native/macos-tray/README.md) shows active sessions, pending requests, and unread completions across local VS Code windows. Clicking a row opens its project window. Requires macOS 13+; run `make build` and `make install` in `native/macos-tray/`.

## Chat and context

The composer includes the active file and selection by default; use its context chip to disable this for the project. Add context with `OpenCode: Add to Context`, `Cmd+Shift+K` / `Ctrl+Shift+K`, drag-and-drop, or pasted images. Type `@` for files and agents, or `&` for recent root sessions. Unsent drafts and explicit file or folder attachments survive reloads.

PDF attachments require advertised PDF input support and are limited to 20 MiB in total. The extension does not silently substitute file references or convert pages. Provider delivery is not universally verified; see [PDF compatibility and tested versions](docs/pdf-compatibility.md).

Remote images default to `ask`, with **Load image** and **Load all** controls. Load all applies to the current response. Set `opencode.chat.remoteImages` to `on` in user settings to load nearby images automatically, or `off` to show only alt text. Downloads accept bounded public HTTPS raster images and send no cookies or authorization headers, but disclose the requested URL and extension host's IP to the image server. Workspace settings cannot enable automatic loading.

Queue follow-ups, steer a run, or stop it and send a replacement. Switch agents with Shift+Tab. Queued prompts can be reordered, paused, edited, retried, or removed. The transcript keeps failures, questions, approvals, edits, and final responses visible while grouping routine work into expandable summaries.

![Chat output, attached context, file changes, and inline questions](assets/chat.png)

Use slash commands for reviews, compaction, exports, stats, skills, diagnostics, forks, and Ralph loops. Ralph uses `Full access`.

`/pause` interrupts the run and pauses its queue in the current view. Resume from the transcript divider or send a message. It preserves the conversation, not an in-flight operation for exact resumption. Paused time does not count toward work duration or usage statistics.

### Dictation with Handy or Hex

Install and configure [Handy](https://github.com/cjpais/Handy) or [Hex](https://github.com/anomalyco/hex) to enable the microphone button. Start the app yourself, then click the mic to start or finish dictation; right-click to cancel. The app inserts the text into the focused composer. The extension never launches either app or changes its settings.

The extension automatically uses the running app, preferring Hex when both are running. Both apps are detected in standard installation locations and on `PATH`. Handy needs CLI remote-control support; Hex needs `hex status --json` and `hex dictation start|stop|cancel --json`. Disable Handy's Auto Submit to review text before sending. Both integrations require a local desktop extension host, not SSH, WSL, or containers.

## Permissions

Answer requests with `Reject`, `Once`, or `Always`. Choose a permission mode per session:

- `Default` follows OpenCode and agent permission rules.
- `Auto` uses local rules and an optional model, leaving undecided requests for manual approval.
- `Full access` allows the session to act without confirmation.

The extension starts in `Auto` unless overridden by `opencode.permissions.defaultMode` or a saved selection. Child sessions inherit the nearest selected mode; their manual requests appear in the parent chat. See the [permissions guide](docs/permissions.md) for rules and automatic review.

![Per-session permission modes in the extension](assets/permissions.png)

## Models, providers, and MCP

Connect or reauthenticate supported API-key and OAuth providers in the Models view. The picker shows known model capabilities and lets you pin, hide, or rename models locally. MCP servers come from OpenCode configuration and can be toggled per session.

Web search uses your OpenCode configuration. Search queries go to external providers. See [web search settings](docs/usage.md#web-search) and [OpenCode's web search guide](https://opencode.ai/docs/websearch).

Select **Manage** at the top of the MCP picker to open MCP settings. Use the **Global** and **This project** tabs to choose which servers connect automatically; unchecked servers stay available on demand. These settings update OpenCode configuration, including the startup connection setting. A project setting takes priority over Global, and **Use global** removes it. Choosing the global value writes no project entry, and a project entry with its own connection settings is kept until you edit it in the config file. Project-only servers must be added to global OpenCode configuration before their global setting can be changed. Defaults are editable at any time when file-based configuration is available. The extension applies a change after active sessions finish. Attached servers must be configured on their host.

Use **Manage Skills** in the view's `...` menu to see the skills OpenCode discovered and turn them on or off with the same **Global** and **This project** tabs. Turning a skill off adds a `skill` deny rule to OpenCode permission configuration, and **Use global** removes the project rule. **Open** shows a local skill's `SKILL.md`.

Use **Manage Plugins** in the same menu to see the external plugins OpenCode loaded for the workspace, with their source, installed version, and load failures. **Check for updates** asks the package registry for newer versions and shows **Update** beside each outdated plugin. **Update** or **Update all** installs them, OpenCode reloads the plugins, and the panel reports the new versions or that a plugin was already up to date. Local plugins cannot update from the extension.

The MCP picker keeps its own session selection without changing defaults. On-demand servers stay visible and connect when selected. Connections are shared, so a server needed by a running session or child task remains connected until that work finishes. Selection is not per-session tool isolation.

Follow-ups are enabled by default using the session's model and reasoning. Override with **Use for follow-ups** in a model's context menu or `opencode.followups.model`; opt out with `opencode.followups.enabled: false`. Sends the current request and answer for extra inference that may consume tokens or subscription quota. Hover to preview prompts; click to send, preserving your agent, permissions, draft, and attachments. When two or more suggestions are compatible, an **All** button (also **Send all follow-ups** in an action's context menu) sends them as one combined request. No history backfill or helper chats.

For proxy accounting, opt in to `opencode.promptTracing.enabled` in user settings to add purpose and source attribution to auxiliary inference prompts. A compatible proxy hook must extract and strip the marker. See [prompt tracing and gateway integration](docs/prompt-tracing.md) for covered routes, metadata, and limitations.

Inline prompt completion is off by default and requires a supported direct API-key connection. Right-click an eligible model and choose **Use for prompt completion**, or set `opencode.promptCompletion.model`. After a typing pause, the extension sends the draft, up to ten recent user prompts, and the latest agent reply from that chat directly to the model. Credentials stay in the extension host. Tab accepts a suggestion; Escape dismisses it; Enter sends only typed or accepted text. Choose **Don't use for prompt completion** to disable it. **Test prompt completion** makes a sample API call that may consume usage but sends no conversation history.

For image analysis with a text-only model, configure an image-capable `vision` agent and mention `@vision`. For read-only investigation, configure an `ask` agent with read and search permissions. See [vision setup](docs/usage.md#add-vision-to-a-text-only-model) and [primary agents](docs/usage.md#configure-primary-agents).

![Provider and model selection in the extension](assets/providers.png)

## Usage and limits

The composer shows context-window fill; its popup breaks down tokens and reported cost. Run `/stats` for cross-project token and duration reports covering today, yesterday, 7 days, and 30 days. Use `/stats all` to add an all-time section. Reports read sessions through the OpenCode API and support up to 250 sessions.

The context popup estimates when an idle session's prompt cache expires, and a warning above the chat input says when a large context will be re-sent uncached. See [prompt cache lifetimes](docs/usage.md#prompt-cache-lifetimes).

![Context window and session token breakdown](assets/context.png)

Supported providers expose quota windows and reset times. After a limit error, the banner shows when the limit resets; stop retries or switch models. The `opencode-claude` plugin also supplies Claude Code limits through an authenticated local endpoint without the extension reading Claude credentials; this is unavailable in attach-only mode.

![Provider quota limits and reset windows](assets/limits.png)

## Commit messages

Select the Source Control wand or run `OpenCode: Generate Commit Message`. The extension drafts from staged changes, or unstaged changes if nothing is staged, and fills the commit input for review. It never stages or commits files and asks before replacing a draft. On native Windows, untracked files contribute paths only, not contents.

Run `OpenCode: Walk Through Changes` from the Command Palette to get an AI-guided reading order through your uncommitted changes as a Markdown report. Nothing runs automatically. See [walkthroughs](docs/usage.md#walk-through-changes).

## Server and updates

This fork requires OpenCode V2. The extension connects to an OpenCode server that you run. It never starts, stops, updates, or restarts OpenCode. Set `opencode.server.mode` in VS Code User or Remote settings:

| Mode | Connection |
| --- | --- |
| `local` (default) | Attach to your OpenCode V2 service on the extension host. Start it with `opencode service start`. The extension verifies the service registration, its password, and that the listening process belongs to your OS user. |
| `remote` | Attach to a server forwarded to `127.0.0.1` on `opencode.server.port` (default `4096`), such as a Docker port or an SSH tunnel. The extension uses only the server API. |

Reload VS Code after you change the mode. A saved `managed` value reads as `local`.

A verified local service also enables the features that need its files: Skills and MCP defaults, permission and model edits in OpenCode configuration files, global AGENTS.md, provider login in a terminal, and editor MCP. Remote connections are [attach-only](docs/docker-server.md#feature-availability-in-attach-only-mode).

A remote listener that belongs to another OS user, or whose owner is unknown, requires confirmation before the extension loads sessions. This prevents accidental attachment, not unauthorized access to an unauthenticated server.

If the connection fails, the extension retries transient failures. Then it shows an error with **Reconnect**, **Open Settings**, and **Show Output**. It reattaches automatically when the local service is registered again or the remote port accepts connections again. Run `OpenCode: Reconnect to OpenCode` after you restart or update the server.

The status bar shows the connected version. About shows when an OpenCode update is available. Restart the OpenCode server after the update, then reconnect the extension.

The extension reloads OpenCode after its own configuration changes, when no session is busy. Edits that you make in OpenCode configuration files only refresh the provider lists in the extension. If project changes do not take effect, restart the OpenCode server with its own tools, then reconnect the extension.

## Requirements

- [VS Code](https://code.visualstudio.com/) or [VSCodium](https://vscodium.com/) 1.107 or newer
- [Node.js](https://nodejs.org/) 22.22.2+ on Node 22, or Node 24.15.0+
- [OpenCode V2 CLI](https://opencode.ai/docs/) 2.6.5 or newer, on `PATH` or configured through `opencode.server.command`.
- A trusted, non-virtual workspace. Remote workspaces run the extension and OpenCode on the remote extension host

## Documentation

- [Usage guide](docs/usage.md)
- [Docker Sandboxes with Remote SSH](docs/docker-sandboxes.md): suggested step-by-step setup for running the extension and OpenCode inside a sandbox
- [Docker and remote servers](docs/docker-server.md): advanced setup with reduced functionality, not recommended for general use
- [Permissions guide](docs/permissions.md)
- [Configure primary agents](docs/usage.md#configure-primary-agents)
- [VS Code fork compatibility](docs/vscode-forks.md)
- [Development guide](docs/development.md)
- [Architecture overview](docs/architecture.md)
- [Issues and feature requests](https://github.com/kiakimov/vscode-opencode/issues)

## Origin

This extension is based on [Varro](https://github.com/koltyakov/varro) by Andrew Koltyakov. It has since diverged and is maintained separately, under its own name and extension ID, so both can be installed side by side.

### Port changes from Varro

Port features by hand, per file or per commit, not by rebase. Varro uses the old names, so rename a Varro patch before you apply it:

```sh
git -C ../varro format-patch -1 <commit> --stdout > change.patch
perl -pi -e 's/com\.koltyakov\.varro\./com.kiakimov.opencode./g; s/koltyakov\.varro/kiakimov.opencode/g; s/VARRO_/OC_VSCODE_/g; s/VARRO/OPENCODE/g; s/Varro(?=\w)/OpenCode/g; s/varro(?=[A-Z])/openCode/g; s/varro/opencode/g' change.patch
git apply -3 change.patch
```

The substitutions match the original rename: extension ID, environment variables, identifiers, and `varro.*` command, setting, context-key, and CSS names. Rewrite prose that names the product by hand.

This extension keeps its session data on this machine and writes no metadata to OpenCode sessions or messages. Adapt Varro features that store data in `metadata.varro` accordingly.

## License

[MIT](LICENSE)
