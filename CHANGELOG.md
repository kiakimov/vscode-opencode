# Changelog

## 3.4.0 - December 2026

### Changes

- Session rows no longer move when a session runs, waits, fails, finishes, or gets a new message. **Recent**, the status filters, search results, sub-agent lists, and the **By day** and **By ticket** groups show pinned sessions first, then the rest, each sorted by name. Numbers in names compare by value, so `PROJ-9` comes before `PROJ-10`. **Archive** keeps the newest update first, so **Show more** adds rows at the end. **By ticket** lists tickets by key instead of by their latest activity; use **By day** to see sessions by time.
- Pinned sessions can no longer be reordered by dragging or with the arrow keys, because they sort by name.

## 3.3.4 - December 2026

### Fixes

- **Move to Archive** now also removes the session from **Active**, like **Close session**, and closes its chat. **Move out of Archive** does not add it back; its next prompt does. The chat closes even if the **Active** list cannot be saved, and the session list keeps an Archive change that a prompt made meanwhile.

## 3.3.3 - December 2026

### Fixes

- After an interrupted or failed turn that named no model, opening the session restores its own model, and the composer and the sub-agent footer show the session's or the default model. Before, the composer could show **Model**, the footer lost the model name, and the session could restore an empty model.

## 3.3.2 - December 2026

### Fixes

- A click on a session in the session list opens it again when its last turn was interrupted or failed. After a window reload, such a session sent an empty model with the open request, and the extension silently dropped the whole request, so no tab opened.

## 3.3.1 - December 2026

### Fixes

- **Move to Archive** now closes the session's chat, like **Close session** and **Move to Recycle Bin**, both in a regular chat tab and in the single chat tab. The **Active** list stays as it was, because tabs do not change it.
- The OpenCode log names the type of a rejected webview message, and says when opening a session reveals a chat that is already open instead of opening a new tab.

## 3.3.0 - December 2026

### Features

- Right-click a recent, unpinned session in the session list and choose **Move to Archive** to move it to **Archive** right away, without waiting for the archive period. The next prompt in that session brings it back. **Move out of Archive** returns it by hand.

## 3.2.9 - December 2026

### Fixes

- A chat that works in a subfolder of the open folder loads again. In 3.2.8 it failed with **Failed to load OpenCode startup data: Cannot reconcile pending requests: the session folder is unavailable** when that subfolder was not registered with **New Chat Here**. A question from such a chat also stays on screen when the session list shows only the open folder's own sessions.

## 3.2.8 - December 2026

### Fixes

- **Auto approve** and **Full access** answer permission requests again in a chat that works in a **New Chat Here** folder no session list covers. Since 3.2.6, those requests waited for a manual answer.
- A question from a **New Chat Here** folder that was deleted or moved stays on screen instead of disappearing as if answered.
- Pending question checks no longer read the session folder list from disk for every session in a registered folder.

## 3.2.7 - December 2026

### Fixes

- The OpenCode view loads again in a window with a registered session folder. In 3.2.6 it failed with **Failed to load OpenCode startup data: Cannot read properties of undefined (reading 'readSessionFolders')**.

## 3.2.6 - December 2026

### Fixes

- A question from a conversation in a subfolder that **New Chat Here** registered stays answerable. Before, it appeared and a few seconds later turned into the raw tool input while the chat kept waiting, until a chat was started in that folder. Automatic permission handling for such a conversation also stays with the open folder's view.

## 3.2.5 - December 2026

### Fixes

- The **Folder** picker for nested folders now appears when the session list opens with the **Active** filter. Before, it appeared there only after you first opened the full session list.

## 3.2.4 - December 2026

### Features

- With one folder open, such as a folder of repositories, and **Nested** or **Project** session history, a **Folder** picker above the session search narrows the list to one child folder that has sessions. The first entry, named after the open folder, shows them all. New chats still start in the open folder.

## 3.2.3 - December 2026

### Fixes

- After a conversation moves to a folder that this window can open, such as a subfolder of the open folder, sending no longer fails with **404 Session not found**. The chat says that the conversation moved and switches to its new folder, so **Retry** sends there.

## 3.2.2 - December 2026

### Fixes

- In a window with several folders, with **Folder: Workspace** in the session list, a session from a folder other than the current one now shows **Needs attention** while it waits for your answer to a question or permission request, and the header counts it under **Needs attention**, not **Running**. Before, its row kept the running spinner.

## 3.2.1 - December 2026

### Fixes

- A fork appears in the session list under **Active** as soon as it is created. Before, it appeared only after its first message, so you had to search for it.

## 3.2.0 - December 2026

### Features

- A background task that reports progress, such as video generation, shows its percent done, step, and time left beside the waiting row.
- A background process that the model marks as persistent with OpenCode's `subagent_join` flag is a service. The chat does not wait for it, **Stop** leaves it running, and the background judge does not review it. **Wait for completion** in the process dialog still wins.
- The reasoning menu names the provider's default effort beside **Default**, such as **Default (Medium)**.
- A session row names the account that served its latest response when the provider has several sign-ins.
- Press `Escape` twice within a second to stop the running turn, as **Stop** does. The first press says that a second one stops. In a sub-agent chat, `Escape` keeps returning to the parent.
- The Models view marks a provider **Reconnect** when OpenCode reports that it needs a new sign-in, with OpenCode's message and a **Sign in** link when available. The connection dialog shows the provider's note while you sign in.

### Changes

- The Schedules tab no longer checks for OpenCode releases before 2.6.5. A missing automation route shows as a refresh error.

## 3.1.1 - December 2026

### Changes

- **Show Schedules** is in the **...** menu of the **OpenCode** view, next to **Manage MCPs** and **Manage Plugins**. The calendar count in the composer and the Command Palette command stay.

## 3.1.0 - December 2026

### Features

- `/btw` side questions can use skills named with `$[skill]`. A skill from an earlier side question loads again for each follow-up. Before, `/btw` refused skills.
- A prompt that an agent in another conversation sent with OpenCode's cross-session tools shows **From conversation** with a link to that conversation. Before, it looked like your own message.

### Fixes

- **Stop** on a conversation that waits for background jobs no longer starts another model turn. OpenCode 2.6.4 and later sent a cancellation notice that woke the conversation before the stop landed.
- The transcript labels OpenCode's automatic continuations after an empty response or after the output token limit, instead of "Added automatic context".
- When the model returns no visible response or hits the output token limit three times in a row, the error says what to do next instead of OpenCode's retry count.

### Changes

- Models from configuration files are no longer added to the model catalog. Supported OpenCode releases already list them.
- **Redo** after a rewind in a forked conversation only clears the rewind. OpenCode 2.6.5 and later keep the fork notice waiting for your next prompt.

## 3.0.10 - December 2026

### Features

- **Copy Session Name** is below **Rename Session** in the context menu of a chat tab and in its `...` menu. It copies the name of the clicked tab's session, also when the tab is not the active one.

## 3.0.9 - December 2026

### Features

- `/btw` side questions include the attachments in the main composer, with the first question and each follow-up. OpenCode reads attached files, folders, and line ranges inside the conversation folder; files outside it go as references only. Images need a model that reads images, and PDFs need a model that reads PDFs, checked against the conversation's current model. The attachments stay attached for your next regular message. Before, `/btw` sent only file references, left images out, and refused PDFs.

### Changes

- The extension requires OpenCode 2.6.5 or later. It was tested with OpenCode 2.6.7.
- **Resume steering** also runs queued prompts after the steering, because OpenCode 2.6.5 no longer offers a steering-only wake.

## 3.0.8 - December 2026

### Fixes

- The row under the pointer or the keyboard in the MCP picker is visible in every theme. Before, light themes such as Solarized Light made it nearly invisible. The row now uses the same highlight as the model picker.

## 3.0.7 - December 2026

### Fixes

- The panel above slash-command suggestions follows the highlighted command. It shows the full description of a server command or of any command whose description the row truncates. Before, every server command showed the same note.
- Up and Down stop at the first and last suggestions instead of jumping to the other end of the list.
- Themes with a transparent focus border, such as Flexoki, use their button color for accent tints, borders, and highlights. Before, these were invisible in such themes.
- High-contrast themes mark the selected question answer with a frame.
- Text that streams inside a `<details>` block stays folded until the block closes. Before, it showed below an empty disclosure and then folded away, so the text above moved down.

## 3.0.6 - December 2026

### Fixes

- The highlighted item in slash-command and mention suggestions uses the selection colors of your theme, like the editor suggestion list. Before, some themes made it nearly invisible, so Up, Down, and Enter seemed not to work. High-contrast themes mark the item with a frame.
- Question prompts and answered-question summaries use the size, font, and color of message text. Before, the question text was smaller and gray, and summaries used 11.5px text. Option descriptions stay a little smaller.
- Question answers no longer have an outline. Hover and selection show only through the background.
- The checkbox next to a custom answer in a multiple-choice question is centered on the text line at every chat font size, like the radio button.

## 3.0.5 - December 2026

### Fixes

- A chat opened from search in a nested folder or a worktree of an open folder no longer turns into an empty New Session after 20-30 seconds. Before, the next session list update closed it, added a New session row, and moved the focus to it.

## 3.0.4 - December 2026

### Fixes

- A session that you mark active from search or another list shows in the Active filter, even when it is in another folder or older than the loaded pages.
- An open chat from search or another folder stays open when the session list reloads. Before, typing in it could leave an empty New Session tab.
- A chat tab whose session fails to open stays on that session instead of becoming an empty New session draft. Opening the session again retries in the same tab, so failed attempts no longer add drafts to the session list.

## 3.0.3 - December 2026

### Features

- `Rename Session` is in the context menu of a chat tab. It renames the session of the tab you right-clicked, not only the active one.

### Fixes

- A new, unsent chat in the session list has the same close button on hover as an active session.

## 3.0.2 - December 2026

### Fixes

- The frame of a small single image is as tall as the image, with a small margin, instead of reserving a 16:9 area around it. Image carousels keep their 16:9 frame. An image that loads above the visible part of the chat keeps the larger frame, so the text you read does not move.
- Whether an image keeps its own size no longer depends on earlier window widths.

### Branding

- The icons are no longer orange. Editor tabs show a black OpenCode mark in light themes and a white one in dark themes, like the session list. The empty-chat logo, the loading screen, and About follow the theme the same way. The extension icon, macOS notifications, and the tray app use a white mark on a black tile, because they have no theme.

## 3.0.1 - December 2026

### Fixes

- Small images in chats, such as icons that a tool reads, keep their own size instead of being stretched across the chat width. Larger images and history thumbnails of larger originals still fill the image frame. The frame keeps its size, so rows do not move when an image loads.

## 3.0.0 - December 2026

The extension is now **OpenCode for VS Code**, with its own extension ID, and keeps its session data on this machine.

### Breaking changes

- The extension ID is `kiakimov.opencode`. Commands, settings, context keys, and views use the `opencode` prefix instead of the old one. VS Code treats this as a new extension: settings, the Active list, the Recycle Bin, pinned sessions, read markers, and per-session selections start empty. OpenCode sessions are not affected.
- Local state moves to `~/Library/Application Support/OpenCode for VS Code/` on macOS, `%LOCALAPPDATA%\OpenCode for VS Code\` on Windows, and `~/.local/state/opencode-vscode/` on Linux. The root is separate from the state directories of OpenCode itself. Files from earlier builds are not migrated.
- Test and diagnostic environment variables use the `OC_VSCODE_` prefix.
- The macOS notification helper has the bundle identifier `com.kiakimov.opencode.notifications`. Allow it again in System Settings > Notifications. The optional tray app is `OpenCodeTray.app`.

### OpenCode sessions

- The extension writes no metadata of its own to OpenCode sessions or messages. Creation metadata (workspace scope, setup guides, helper-session markers), prompt delivery, and follow-up titles are saved in the local session annotations, by session and message ID. Other machines and other OpenCode clients do not receive them.
- The VS Code workspace context for the model stays in the session's `opencode.system` instruction entry, because OpenCode V2 prompts have no system field. When you prompt in a session, an entry that an earlier build saved under another `*.system` key with the same citation guidance is removed once, so a stale copy cannot contradict the current context.
- Server metadata of a session no longer selects a permission mode or marks a session as an internal helper.

### Branding

- The icons use the OpenCode mark: orange for the extension and editor tabs, monochrome for the activity bar.
- About no longer links to Marketplace or Open VSX listings.

## 2.0.0 - December 2026

The extension 2.0 works only with OpenCode V2 and connects to an OpenCode server that you run. It talks to OpenCode only through its HTTP API. The session list gets a working list, grouping, and draft rows, and status dots now show which chats wait for you.

### Breaking changes

- The extension requires OpenCode V2, version 2.0.6 or later. Support for OpenCode V1 is removed: V1 connections, V1 history import and cleanup, V1 share links, the LSP picker, and the V1 Docker samples. The extension does not delete existing OpenCode databases or sessions.
- The extension no longer starts, stops, updates, or restarts OpenCode. `opencode.server.mode` replaces `opencode.server.autoStart` and has two values:
  - `local` (default) attaches to your OpenCode V2 service. Start it with `opencode service start`. The extension verifies the service registration, its password, and that the listening process belongs to your OS user.
  - `remote` attaches to a server forwarded to `127.0.0.1` on `opencode.server.port` (default `4096`). The extension uses only the server API.
- A saved `managed` mode reads as `local`. A saved `autoStart: false` reads as `remote`, and any other `autoStart` value reads as `local`. Reload the window after you change the mode.
- These settings are removed: `opencode.server.autoUpdate`, `opencode.server.autoRestart`, `opencode.server.warnAboutOutdatedServices`, `opencode.debug.simulateMissingCli`, and `opencode.debug.simulateUpgradeFailure`. `opencode.server.port` applies only to remote mode, and only user and remote settings apply, so a repository cannot choose where the extension sends credentials.
- Also removed: the OpenCode install wizard, CLI updates from the extension, the outdated-service warning, and the startup screens for a missing CLI, a failed update, a crash, and a blocked restart. If no local service is registered, the chat tells you to run `opencode service start`.
- The extension no longer adds runtime configuration to OpenCode: the read-only Ask agent, the five-minute OpenAI stream timeout, and the `random` web search default. Configure them in OpenCode if you need them.
- The extension no longer reads the OpenCode database. These commands are removed: **OpenCode: Compact OpenCode Database**, **OpenCode: Export All-Time Usage to CSV**, and **OpenCode: Delete Old OpenCode Sessions**. The extension no longer writes or reads its `opencode-stats.db` and `opencode-transcripts.db` archives. Existing files stay on disk.
- `/stats` reads sessions through the OpenCode API and supports up to 250 sessions. Above that, it reports an error.
- About shows a **Connection** row (**Local OpenCode service** or **Remote server**) instead of the ownership, automatic update, other servers, and database rows.
- The sidebar container and chat view are named **OpenCode**.

### Connection

- **OpenCode: Restart Server** is now **OpenCode: Reconnect to OpenCode**. It reconnects also when a connection is running, for example after you restart the service.
- The extension retries transient connection failures. Then it shows an error with **Reconnect**, **Open Settings**, and **Show Output**. It reattaches automatically when the local service is registered again or the remote port accepts connections again.
- A verified local connection enables the features that need OpenCode files: Skills and MCP defaults, permission and model edits in OpenCode configuration files, global AGENTS.md, provider login in a terminal, editor MCP, and automatic Recycle Bin cleanup.
- The extension refreshes providers and quota limits when OpenCode loads or updates a plugin.
- Edits in OpenCode configuration files only refresh the provider lists. The extension reloads the shared service only after its own configuration changes, when no session is busy, so several windows do not reload it again and again.

### Sessions

- Use **Active** as a working list. New chats start active. **Close session** removes a chat from the list, and **Mark active** returns it. Hover a chat to close it with the × that replaces its age, or to mark it active with a blue dot. Outside the Active filter, a blue dot marks active chats that show no other status. The list does not change OpenCode history.
- Group the session list **By day** or **By ticket** from the scope picker. Set the ticket pattern with `opencode.chat.sessionTicketPattern` and the group batch size with `opencode.chat.sessionGroupsPerPage`.
- The **OpenCode** sidebar is the session list and never shows a chat. A session row, **Enter**, the new chat button, notification clicks, **OpenCode: Open Session**, **OpenCode: New Session**, **OpenCode: New Chat Here**, **OpenCode: Initialize Project AGENTS.md**, and the selection prompts open the chat in an editor tab. **OpenCode: Focus Chat**, **Abort Session**, **Previous Session**, **Next Session**, and session history navigation act on the editor chat you used last. The new-message area below the list, the chat header of the sidebar, and the wide-screen session pane are removed, with `opencode.chat.sessionDefaultAction`, `opencode.chat.showSessionListNewMessage`, and `opencode.chat.sessionsPaneSide`. Header badges filter the list. `Escape` in the list clears the search or filter; in an editor chat of a sub-agent it returns to the parent.
- Queued messages of a chat whose tab is hidden still send when the session becomes idle. **Start setup chat** in **Manage MCPs** and **Manage Skills**, **OpenCode: Initialize Project AGENTS.md**, and the selection prompts open their own editor tab and keep unsent drafts in other tabs. **Previous Session**, **Next Session**, history navigation, and `Escape` go to the tab that already shows the session instead of closing one of the two tabs. **Open Chat** in VS Code notifications opens the session they are about. Walkthroughs and commit messages without a configured model use the model of the editor chat that receives context.
- Ordinary sessions move to **Archive** after two days without updates, however many sessions there are. Change the period with `opencode.chat.sessionArchiveAfterDays`.
- Turn on the pin button in the **OpenCode** view title to keep this window's editor chats in one pinned tab. Each window keeps its own choice, and new windows start with separate tabs. The change applies to the next chat you open. Each chat keeps its draft, scroll position, and `/btw` dialog when you switch.
- The file diffs button moves from the **OpenCode** view title to the editor chat tab title.
- **OpenCode: Open Settings** moves from a gear button in the **OpenCode** view title to its **...** menu. **View on GitHub** and **About OpenCode** now close that menu, after a separator.
- **OpenCode version history** in the **OpenCode** view's **...** menu opens the OpenCode release notes.
- **OpenCode: Manage Plugins** in the **OpenCode** view's **...** menu lists external OpenCode plugins with their source, version, and load failures, checks for updates, and updates package plugins. **Update** appears only beside plugins with a newer version, and after an update the panel shows the new version or says the plugin was already up to date.
- The **OpenCode: Usage Stats** command is removed. Run `/stats` in the chat for the same report.
- Each open **New Chat Editor** draft has its own row in the session list. Select the row to return to the draft. The first message creates the session and replaces the row. **New Chat Editor** returns to the unsent draft, typed text included, instead of opening another one. The draft also appears under **Active**, and **Close session** in its row menu discards it.
- Start a chat for a folder with **OpenCode: New Chat Here** in the Explorer context menu. Rename an editor chat with **OpenCode: Rename Session**.
- The `...` menu of an editor chat tab has **Close Session** and **Move Session to Recycle Bin**. Both close the tab. When a tab shows a sub-agent, they act on its root session.
- A session moved to the Recycle Bin from an editor tab leaves the sidebar list at once.
- The session list marks the editor chat that receives Add to Context and Flat Review comments. The mark stays when you move to another editor, such as a diff, and follows the next chat you focus.
- Active and running sessions show how full their context window is, such as `18%`, in place of their age. Turn it off with `opencode.chat.showContextUsageForActiveSessions`.
- A renamed chat shows its new title in the session list right away.

### Status indicators

- An orange dot marks chats with a pending question or permission request. The dot appears even when the question form has not reached the view yet, and it clears after OpenCode accepts your answer.
- A static green dot marks an unread reply from any agent, including Plan. The separate **Plan ready** indicator, filter, header badge, notification, and macOS tray status are removed, and session rows no longer show a **Plan** badge.

### Chat

- Switch agents with Shift+Tab, or with **OpenCode: Next Agent** and **OpenCode: Previous Agent**.
- Right-click your prompt to **Edit message**, **Fork from here**, or **Undo to here**. Forking works while the agent runs. Prompts no longer show a **Plan** agent label.
- Links in replies follow the VS Code `workbench.externalUriOpeners` setting, so you can open them in the integrated browser.
- Anchor links such as `[R1](#r1)` and `[Back to top](#top)` scroll the chat to the anchor in the same reply or an earlier one. See [anchor links](docs/usage.md#anchor-links).
- Math rendering loads on the first formula. The initial chat bundle is about 12% smaller.
- Flat Review attaches its line and whole-file review comments to the chat draft as `review-comment-*.txt` attachments. The extension never sends them by itself, shows the chat without taking the focus or changing the editor layout, and tells Flat Review when a comment is sent or removed. See [Review comments API](docs/review-comments-api.md).

### Fixes and reliability

- The note field of **Annotate** shows its text caret, and the selected-text menu and note buttons show keyboard focus, also in themes with a transparent focus border, such as Flexoki. The menu takes the focus when it opens, so arrow keys and Enter work at once. The composer caret stays visible while a prompt completion loads.
- Opening a session that the server no longer has from the session list shows **Conversation unavailable** and removes the row. Before, nothing happened. A chat tab that finds its session missing also removes it from the list.
- The session list counts queued messages of every chat tab, not only the queues the list held itself.
- Returning to a session with **Previous Session**, **Next Session**, or history navigation no longer replays the entrance animation of replies you already saw.
- After a reconnect, a chat tab stays on the session it shows instead of returning to the session it first opened.
- A named anchor in a reply, such as `<a id="r1">R1</a>`, shows as normal text. Before, it had the link color and a hover underline, although clicking it did nothing. Links to the anchor still go to it.
- Marking many sessions as read writes the shared state once, and the macOS tray reads it only after it changes.
- Model preferences, such as pins and hidden models, survive a failed save and a restart.
- Provider lists refresh after OpenCode V2 sign-in. The extension no longer watches the OpenCode `auth.json` file.
- Replies keep collapsible `<details>` sections and `<kbd>`, `<sub>`, `<sup>`, and `<mark>` written as HTML. Raw `<img>` tags stay removed; Markdown images follow `opencode.chat.remoteImages`.
- Images that tools return, such as a screenshot the agent reads, show in the reply as in OpenCode's own timeline: under the **Explored** summary, even when it is collapsed, or under the tool card. They appear as soon as the tool finishes. Before, they were not shown at all.
- A session that the server no longer has leaves the session list when you open or close it, or on the next connection, instead of failing with **404 Session not found**.
- The Active filter no longer shows the more button when every active session is already listed. The extension removes deleted sessions from the Active list, including sessions deleted while VS Code was closed.
- Chats start in a multi-root workspace again. A new chat for the whole workspace loads its agents from the workspace root instead of failing with **Failed to load OpenCode startup data**.

## 1.x - December 2026

These changes followed 1.0.0 and are included in 2.0.0.

### New features

- Let chats and subagents look up VS Code diagnostics, symbols, definitions, references, and hover information through an opt-in, read-only bridge. It needs a trusted local workspace and OpenCode-managed OpenCode 2.5.1 or later.
- Inspect a session's context usage, with a token breakdown and previews of each prompt part.
- Get help installing OpenCode for your host, choose its executable, and connect a free model or your own account on first run.
- Start a blank chat from suggested tasks based on your selection, files, diagnostics, and Git changes. Suggestions only fill an editable draft. They do not read source files or call a model.
- The empty-chat logo animates when a chat opens and while you type. Reduced motion turns the animation off.
- Show auto-approve activity dots with `opencode.permissions.showAutoApproveDots`, off by default. The turn-timer and tabbed-panel settings are removed; the timer and grouped composer panels remain.
- Auto mode honors scoped OpenCode V2 rules for MCP and custom tools. Grants that cover every action or every shell command still go to review.
- Questions render Markdown, including links and formatting.
- Untitled chats can take their title from the first images and their captions.
- Diagrams use Mermaid 13 and still load only when a chat shows one.

### Fixes and reliability

- Long transcripts keep your reading position through streaming, resizing, layout changes, history loading, fast scrollbar jumps, and touch scrolling. Sessions open faster with bounded rendering work.
- Rejected tool calls stay in place until they finish. Grouped permission prompts keep a stable layout as requests resolve. Long permission commands are folded to three lines.
- Unanswered questions and permissions stay visible when a worktree or session folder becomes unavailable.
- Session menus open above the click near the bottom of the view. The side question and terminal actions are separate.
- Pending steers stay visible above composer tabs, follow-up suggestions retry after a cold model catalog, and the model picker stays next to its button near quota warnings.
- Notifications reach the right window, and clicks missed by macOS are recovered. macOS and Linux redraw transcripts correctly during scrolling.
- A session that still makes progress is no longer marked idle. Setup waits for an npm install of OpenCode to finish and supports remote OpenCode setup.

## 1.0.0 - December 2026

The extension has reached 1.0! Thank you to everyone who has used the extension, reported issues, and helped shape how OpenCode works in VS Code.

This release makes it easier to get started, keep your place in long conversations, and pick up where you left off after a reconnect.

## 0.39.x - December 2026

- Use **Continue after reset** to resume a chat once your provider quota resets. Manage OpenCode v2 schedules and check the results of past runs.
- Choose whether Enter queues the next prompt or steers the current task.
- Find and open files from a chat without scrolling through the conversation. Review edits made by shell commands alongside other file changes.
- Set up MCP servers and skills with step-by-step help in chat.

## 0.38.x - November to December 2026

- Find settings by task, pin frequently used agents, and choose whether the extension restarts OpenCode after a crash.
- Projects can tighten your permission defaults but can no longer relax them or choose which OpenCode executable runs.

**Upgrading from 0.37.x or earlier?** Review [renamed and removed settings](docs/usage.md#renamed-settings). Most renamed settings need to be set again. Move `opencode.server.command` to user or remote settings. If you enabled cache warming for all sessions, remove `warming` from your global OpenCode config to stop it.

## Earlier releases

### November 2026

- **0.37.x**: Walk through uncommitted changes in a suggested reading order, rewind a conversation, or reject an action with instructions for a different approach.
- **0.36.x**: Navigate back and forward between chats, track nested agents, and see usage per session. OpenCode v2 now requires 2.0.6 or newer.
- **0.35.x**: Track a session goal and pause or resume it from the chat.
- **0.34.x**: Choose which MCP servers start for each project and track provider quotas in the status bar.

### October 2026

- **0.33.x**: Clean up old sessions without losing usage totals, export daily usage to CSV, and dictate prompts with Handy or Hex.
- **0.32.x**: Get desktop alerts when work finishes or needs approval. Send images to a vision agent while keeping your text model.
- **0.31.x**: Start a chat without opening a project and keep drafts and attachments through provider outages.

### September 2026

- **0.30.x**: Pause a session and its queue without counting idle time in usage reports.
- **0.29.x**: Added OpenCode V2 support and combined usage totals.
- **0.28.x**: Attach VS Code Problems to a prompt and see which subagent needs approval.

### August 2026

- **0.27.x**: Work across folders in one workspace and use the read-only Ask agent to explore code.
- **0.26.x**: Open chats side by side in editor tabs with synchronized queues and permissions.
- **0.25.x**: Draft commit messages from unstaged changes and retry interrupted sessions automatically.
- **0.24.x**: Attach PDFs, view Mermaid diagrams, and connect providers without leaving VS Code.

### July 2026

- **0.23.x**: Search archived sessions, keep unsent drafts, and generate commit messages from staged changes.
- **0.22.x**: Review edits inline or open the full diff for each changed file.
- **0.21.x**: Remove individual messages and use automatic permission handling by default.
- **0.20.x**: Pin important chats and reorder queued prompts as priorities change.

### June 2026

- **0.19.x**: Fork a conversation to try another approach and follow work delegated to subagents.
- **0.18.x**: See all changed files in one place and jump to the relevant lines.
- **0.17.x**: Reuse earlier prompts and choose which actions require approval.

### May 2026

- **0.16.x**: Mention files directly in prompts and save reasoning preferences by model.
- **0.15.x**: Answer questions and approve actions beside the tool that requested them.
- **0.14.x**: Resume interrupted Ralph runs and check provider quotas.
- **0.12.x**: Run a plan over multiple iterations with Ralph and track progress across reloads.

### April 2026

- **0.11.x**: Browse long conversations more smoothly while replies stream.
- **0.10.x**: Edit OpenCode settings in VS Code and compact long conversations automatically.
- **0.9.x**: Find pending approvals in the status bar and restore deleted sessions.
- **0.8.x**: Manage MCP servers directly in the extension.
- **0.7.x**: Retry failed replies and choose whether to show model reasoning.
- **0.6.x**: Find nested sessions more reliably in the session list.
- **0.5.x**: The extension checks that the selected session is still available before sending a prompt.
- **0.4.x**: See when a provider limit caused a request to fail.
- **0.3.x**: Review a proposed plan and choose which project files to include.
- **0.2.x**: Check provider quotas and paste images into chat.
- **0.1.x**: Run parallel OpenCode chats in VS Code with editor selections, files, and terminal output as context.
