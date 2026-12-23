# Use the extension with Docker Sandboxes

Run OpenCode V2 inside a Docker Sandbox and connect VS Code through Remote SSH.

This is a suggested setup based on Docker's documented SSH support and the extension's remote-workspace support. It has not yet been verified end to end with Docker Sandboxes.

## Before you start

You need:

- VS Code with the **Remote - SSH** extension from Microsoft.
- Docker Sandboxes and a Docker account.
- A local project folder.
- A model-provider account or API key for OpenCode.

Docker Desktop is not required. Docker currently supports Apple silicon Macs running macOS 14 or later, Windows 11 with Windows Hypervisor Platform, and Ubuntu 24.04 or later with KVM. See [Docker's installation requirements](https://docs.docker.com/ai/sandboxes/install/).

The examples below use macOS paths. Replace `/Users/alex/projects/my-app` with your project's absolute path.

## 1. Install Docker Sandboxes

On macOS, run these commands in your host terminal:

```sh
brew trust docker/tap
brew install docker/tap/sbx
```

On Windows, use PowerShell:

```powershell
winget install -h Docker.sbx
```

For Ubuntu, follow [Docker's installation instructions](https://docs.docker.com/ai/sandboxes/install/).

Sign in and configure SSH access from your host terminal:

```sh
sbx login
sbx setup ssh
```

Complete the Docker sign-in in your browser. SSH setup is normally needed only once.

## 2. Create a sandbox for your project

Run on the host:

```sh
sbx create --name my-app-dev opencode /Users/alex/projects/my-app
```

This creates a named sandbox using Docker's OpenCode template and shares your project folder with it. Use a different name for each project environment.

The default direct workspace mode shares edits with your host checkout immediately. Files in the shared project are writable by the agent.

Check that the sandbox exists:

```sh
sbx ls
```

It may show as stopped after creation. Connecting through SSH starts a stopped sandbox automatically.

## 3. Open the sandbox in VS Code

1. Open the Command Palette.
2. Run **Remote-SSH: Connect to Host...**.
3. Enter `my-app-dev.sbx` manually.
4. If asked for the remote platform, choose **Linux**.
5. Wait for VS Code to install its remote server.
6. Use **File > Open Folder...** to open your mounted project.

For the macOS example, select:

```text
/Users/alex/projects/my-app
```

Docker documents that mounted workspaces appear at their original absolute paths inside the sandbox. On Windows, use the Linux-side project path shown by the remote folder picker rather than typing a Windows drive path into it.

Confirm that VS Code's remote indicator shows `my-app-dev.sbx` and the Explorer contains your project. The initial remote folder may be `/home/agent`; select the project explicitly.

## 4. Install the extension in the remote window

In that VS Code window:

1. Open Extensions.
2. Find **OpenCode** (`kiakimov.opencode`).
3. Install it in **SSH: my-app-dev.sbx**. If it is already installed locally, use the remote installation action.

The extension must run in the sandbox's extension host. Installing it only in the local VS Code environment is not enough.

## 5. Check OpenCode inside the sandbox

Open a new integrated terminal in the remote VS Code window and run:

```sh
pwd
opencode --version
```

Verify the project directory and check that `opencode --version` reports a supported V2 release.

Install your project's build tools and dependencies inside the sandbox too. The sandbox runs Linux, so host-installed native dependencies may not work there.

## 6. Start the server and connect the extension

The extension never starts OpenCode. Start the server in a dedicated integrated terminal of the remote VS Code window and keep that terminal open:

```sh
opencode serve --hostname 127.0.0.1 --port 4096
```

Run **Preferences: Open Remote Settings (JSON)** in the Command Palette and merge these settings into the existing file. Remote Settings override local User settings, and the extension ignores workspace values for the mode.

```json
{
  "opencode.server.mode": "remote",
  "opencode.server.port": 4096,
  "opencode.server.command": ""
}
```

Run **Developer: Reload Window** so the new mode takes effect. Open the extension. It attaches to the server inside the sandbox. Confirm the connected version in the extension's status bar.

You do not need to publish a Docker port or create an SSH port forward for this setup. The extension and OpenCode share the sandbox's localhost network. Remote mode is [attach-only](docker-server.md#feature-availability-in-attach-only-mode): The extension uses only the server API.

Alternatively, keep the default `local` mode and run `opencode service start` in the remote terminal. A verified local service also enables the features that need OpenCode files, such as configuration editing and terminal provider login. This guide does not verify the OpenCode service inside a Docker sandbox.

If the server stops, start it again. The extension reattaches when the port accepts connections again, or run **OpenCode: Reconnect to OpenCode**. If `opencode.server.command` selects another installation, run `command -v opencode` in the remote terminal and put the resulting absolute path in `opencode.server.command`. The extension uses this executable for version checks and terminal actions.

## 7. Connect a provider and send a first message

Use the extension's provider connection flow to sign in or supply an API key, then choose an available model. Host OpenCode credentials and user-level configuration are not automatically available inside the sandbox.

If you prefer Docker's provider-secret integration, configure it using the [Docker OpenCode guide](https://docs.docker.com/ai/sandboxes/agents/opencode/). For a first setup, choose one authentication method and complete it before testing chat.

Create a session in the project folder and send:

```text
Tell me the current working directory and summarize the top-level project files.
Do not modify any files.
```

Check that the response refers to the project you opened and that the extension shows a connected server. This confirms folder context and a working provider request.

## Daily use

- Reconnect with **Remote-SSH: Connect to Host... > my-app-dev.sbx** and reopen your project.
- Keep using the same named sandbox to retain its installed tools, configuration, and OpenCode history.
- Finish active work and close the remote VS Code window before stopping it from a host terminal:

  ```sh
  sbx stop my-app-dev
  ```

- Reconnecting through SSH starts it again.

Stopping preserves sandbox data. Removing the sandbox with `sbx rm my-app-dev` deletes its internal files, including session history and configuration stored there. Export anything you want to retain first. Files in the directly mounted host project remain on the host.

## Multiple project folders

Supply the folders when creating the sandbox:

```sh
sbx create --name workspace-dev opencode \
  /Users/alex/projects/my-app \
  /Users/alex/projects/shared-library
```

Connect to `workspace-dev.sbx`, open the first folder, and use **File > Add Folder to Workspace...** for the second. Select the intended folder in the extension when creating a session. The extension sends that folder as OpenCode's session context.

## Use V2 instead

To use OpenCode V2, complete the sandbox and Remote SSH setup above, then install V2 separately from the template's bundled CLI. Run these commands in the **remote VS Code terminal**:

```sh
node --version
npm --version
npm install -g --prefix "$HOME/.local/opencode-v2" --allow-scripts=@opencode/cli @opencode/cli
"$HOME/.local/opencode-v2/bin/opencode" --version
printf '%s\n' "$HOME/.local/opencode-v2/bin/opencode"
```

If Node.js or npm is unavailable, install a supported Node.js release inside the sandbox first. See the [OpenCode installation guide](usage.md#choose-and-update-opencode).

The OpenCode version must start with `2.`. Run **Preferences: Open Remote Settings (JSON)** and set `opencode.server.command` to the absolute path printed by the last command, normally:

```json
{
  "opencode.server.mode": "remote",
  "opencode.server.port": 4096,
  "opencode.server.command": "/home/agent/.local/opencode-v2/bin/opencode"
}
```

Use an explicit path if the sandbox default executable is incompatible.

Finish active work. Stop the running server with `Ctrl+C` in its terminal, then start it with the V2 executable:

```sh
"$HOME/.local/opencode-v2/bin/opencode" serve --hostname 127.0.0.1 --port 4096
```

Run **OpenCode: Reconnect to OpenCode**. Verify that the status bar shows OpenCode `2.x`.

## Troubleshooting

| Problem | What to check |
| --- | --- |
| Sandbox is missing from the SSH picker | Enter `my-app-dev.sbx` manually. The wildcard SSH configuration does not list individual sandboxes. |
| SSH cannot connect | Run `sbx ls`, then try `ssh my-app-dev.sbx` from the host terminal. Confirm Docker sign-in and rerun `sbx setup ssh` if needed. |
| VS Code repeatedly reconnects on macOS | Set `"remote.SSH.useLocalServer": false` in local VS Code user settings, as recommended by Docker. |
| The extension cannot connect to OpenCode | Check that `opencode serve` still runs in its terminal and listens on the port in `opencode.server.port`. Check `opencode --version` and `command -v opencode` in the remote terminal and set the absolute executable path if needed. |
| The extension opens the wrong project | Check the remote Explorer and selected session folder. Open the mounted project rather than `/home/agent`. |
| Provider or model is unavailable | Configure authentication inside the sandbox. Check sandbox network rules if provider requests fail. |
| A build fails despite working on the host | Install the required Linux toolchain and dependencies inside the sandbox. |

## Why this setup fits the extension

VS Code runs the OpenCode extension inside the sandbox, alongside OpenCode. Both see the same project files at the same paths, so the extension can pass the selected remote folder to the OpenCode API without port forwarding or path mapping. Your desktop displays the UI through VS Code's SSH connection.

Keeping the extension on the host and forwarding only the OpenCode server adds a port forward and needs matching workspace paths. See [Docker and remote servers](docker-server.md) if you specifically need that setup.

## References

- [Docker Sandboxes installation](https://docs.docker.com/ai/sandboxes/install/)
- [Docker's VS Code connection guide](https://docs.docker.com/ai/sandboxes/integrations/vscode/)
- [Docker workspace and lifecycle commands](https://docs.docker.com/ai/sandboxes/usage/)
- [OpenCode in Docker Sandboxes](https://docs.docker.com/ai/sandboxes/agents/opencode/)
- [OpenCode usage guide](usage.md)
