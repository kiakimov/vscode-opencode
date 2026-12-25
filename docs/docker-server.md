# Docker and remote OpenCode servers

For Docker Sandboxes with the extension running inside a VS Code Remote SSH workspace, use the [Docker Sandboxes guide](docker-sandboxes.md). That setup runs the extension and OpenCode together inside the sandbox; this page covers attaching to a separate server, such as a Docker container, from another extension host.

> [!IMPORTANT]
> This is an advanced, reduced-functionality setup. We do not recommend Docker or a separate remote OpenCode server for general use. Use this mode only if you have a specific requirement and understand how to manage the server's networking, authentication, workspace paths, tools, storage, and updates yourself. Read the unsupported and limited features below before following the setup instructions.

## Recommended setup: install OpenCode on the machine

Docker is usually unnecessary. Install OpenCode V2 on the VS Code extension host, start it with `opencode service start`, and use the default local mode. See the [usage guide](usage.md).

A direct installation can use your existing project tools, dependencies, credentials, and workspace files without port forwarding or matching container mounts. A verified local service also supports opening sessions in a terminal, terminal provider login, and file-based configuration editing. A separate Docker server uses attach-only mode, which limits these integrations as described in [Feature availability in attach-only mode](#feature-availability-in-attach-only-mode).

Consider Docker only when a containerized toolchain, isolation, or an existing container-hosted OpenCode service is a requirement. If you do not have such a requirement, use the direct installation.

With WSL, Remote SSH, or Dev Containers, the recommended setup is still to install OpenCode alongside the extension's extension host and run its service there in local mode. A remote VS Code workspace does not itself require attach-only mode. The restrictions below apply when you select remote mode and connect to a separate server.

## Feature availability in attach-only mode

Use `opencode.server.mode: "remote"` for a forwarded OpenCode V2 server. A loopback address alone does not establish that the service runs on the extension host, so remote mode uses only the server API. Use `"local"` for the host's verified OpenCode service. The extension refuses a local registration that it cannot verify and shows a connection error.

Chat, tools, session history, and embedded provider connection use the connected server's API. Workspace paths, tools, dependencies, and provider credentials must be valid on that server. Session permission rules, pending approvals, and server-memory approvals remain available through the API.

The following functionality is unsupported or limited in this mode:

| Feature | Limitation and required action |
| --- | --- |
| Server startup, restart, and updates | The extension does not start, restart, or update any OpenCode server. Manage its lifecycle yourself. **Reconnect** attaches to the existing server again. |
| Terminal provider login/logout and local installation commands | Unavailable through the extension's local CLI integration. Run the commands on the server host or inside the container. |
| Open session in Terminal | Unsupported. Use OpenCode on the server host or inside the container. The extension will not launch an unrelated local CLI. Session export uses the server API and stays available. |
| Edit global AGENTS.md | Unsupported through the extension in this mode. Perform these operations on the server host. Project AGENTS.md remains available through the shared workspace. |
| File-based model routing and provider disabling | The extension can read model routing from the API, but cannot edit the server's configuration files. Edit those files on the server host. |
| Project permission configuration and `Allow always > For this project` | Unsupported because these operations write configuration files. Edit the server's project configuration directly, or use Allow once, session-scoped approval, or approval until server restart. An unsupported project approval leaves the request pending and displays an explanation. |
| Provider quota checks | Limited to the server's active OpenAI account and quota data that the server reports itself. The extension reads no other server credentials. Session token and cost information reported by OpenCode remains available. |
| Usage report | Uses the server API, as in local mode. Reports support up to 250 sessions; larger reports show an explanatory error. |
| Configuration file watching | Local configuration files are not watched. Refresh providers after server-side changes and restart the server externally when needed. |
| Skill and MCP default edits, automatic Recycle Bin cleanup, and editor MCP | Unavailable because they need the server's files or a verified local service. Change skill and MCP settings on the server host. |
| Custom server hostname, URL, or HTTPS endpoint | No direct setting is available. Forward the server to `http://127.0.0.1:<port>` as seen by the VS Code extension host. |
| Workspace path translation and file synchronization | Unsupported. Both environments need the same files at identical absolute paths. A port forward does not synchronize files, and native Windows paths do not map to Linux container paths. |
| Provider authentication that needs a server-side browser callback | May require additional forwarding or login inside the container. Host provider credentials are not automatically shared. |

File opening, diffs, and project context still use the VS Code workspace. Files created only on the server outside shared mounts are not available in the editor. You are responsible for keeping the editor and server workspaces consistent and for supplying the server's build tools and dependencies.

## Docker setup overview

The extension can attach to a separate OpenCode V2 server through `http://127.0.0.1:<port>` in remote mode. The extension never launches a server.

The sample runs OpenCode V2 in Docker and publishes the server on the host loopback interface.

## Connection requirements

- The extension supports a configurable port, but no custom server hostname, URL, or HTTPS setting. Set `opencode.server.port` to Docker's published host port; when it is empty, the extension uses port `4096`. Only user and remote settings apply, so a repository cannot choose where the extension sends credentials.
- The address is relative to the **VS Code extension host**. With Remote SSH, WSL, or Dev Containers, this can be a different machine or container from the desktop running VS Code.
- OpenCode must listen on `0.0.0.0` inside the container for Docker port forwarding to reach it.
- The workspace must be available at the same absolute path in VS Code and the OpenCode container. The extension sends the workspace path to the API and has no host-to-container path mapping setting.
- Provider credentials, project tools, and dependencies used by OpenCode must be available inside the container.

For example, a workspace opened as `/Users/alex/projects/app` must also be mounted at `/Users/alex/projects/app` inside the container. Mounting it only at `/workspace` will not match the directory the extension sends.

## Build a server image

Choose one API family. Complete samples are included in the repository:

| Family | Package and example version | Dockerfile | Compose sample | Health endpoint |
| --- | --- | --- | --- | --- |
| v2 | `@opencode/cli@2.6.7` | [Dockerfile.v2](../examples/docker/Dockerfile.v2) | [compose.v2.yaml](../examples/docker/compose.v2.yaml) | `/api/info` |

From the OpenCode repository root, build the selected image:

```sh
# v2
docker build -f examples/docker/Dockerfile.v2 -t opencode-opencode:v2 examples/docker
```

The sample uses this Dockerfile:

```dockerfile
FROM node:24-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git ripgrep \
    && rm -rf /var/lib/apt/lists/*

ARG OPENCODE_VERSION=2.6.7
RUN npm install --global --allow-scripts=@opencode/cli "@opencode/cli@${OPENCODE_VERSION}"

EXPOSE 4096
CMD ["opencode", "serve", "--hostname", "0.0.0.0", "--port", "4096"]
```

The examples pin versions tested with the extension. See the [supported versions](usage.md#choose-and-update-opencode) before selecting another version with `--build-arg OPENCODE_VERSION=...`. Keep the version in the selected package's API family. Add any tools your project needs to the image.

## Start the container

In a terminal, change to the workspace directory you will open in VS Code. Generate a password and keep this terminal open for the later steps:

```sh
export OPENCODE_SERVER_USERNAME=opencode
export OPENCODE_SERVER_PASSWORD="$(openssl rand -hex 24)"
export OC_VSCODE_WORKSPACE="$(pwd -P)"

docker run -d \
  --name opencode-opencode \
  --publish 127.0.0.1:4096:4096 \
  --env OPENCODE_SERVER_USERNAME \
  --env OPENCODE_SERVER_PASSWORD \
  --mount "type=bind,source=$OC_VSCODE_WORKSPACE,target=$OC_VSCODE_WORKSPACE" \
  --mount "type=volume,source=opencode-opencode-v2-config,target=/root/.config/opencode" \
  --mount "type=volume,source=opencode-opencode-v2-data,target=/root/.local/share/opencode" \
  --workdir "$OC_VSCODE_WORKSPACE" \
  "opencode-opencode:v2"
```


The bind mount lets OpenCode work on the same files as VS Code. The named volumes retain configuration, provider authentication, and session data when you replace the container. For a multi-root workspace, mount every folder at its matching absolute path.

The image runs as root by default. On Linux, files it creates in the workspace may be root-owned. If your workflow requires matching host ownership, configure a container user and writable configuration/data volumes for that user.

Configure a provider inside the container:

```sh
docker exec -it opencode-opencode opencode auth login
```

Alternatively, connect a provider from the extension after completing the connection setup.

### Docker Compose alternative

Instead of `docker run`, export the same workspace and credential variables, then select the sample with an absolute path:

```sh
export COMPOSE_FILE=/absolute/path/to/opencode/examples/docker/compose.v2.yaml
docker compose up --build -d
docker compose exec opencode opencode auth login
```

Set `OC_VSCODE_SERVER_PORT` before starting Compose to publish a different host port.

## Configure VS Code

Add these settings to VS Code:

```json
{
  "opencode.server.mode": "remote",
  "opencode.server.port": 4096
}
```

In remote mode, the extension uses attach-only mode and does not assume the server shares its CLI, database, or global configuration. Changing the mode or the port requires a window reload. `opencode.server.command` selects a local executable; it does not set an API address or Docker command.

The extension reads server authentication from `OPENCODE_SERVER_PASSWORD` and optional `OPENCODE_SERVER_USERNAME` in the extension host's environment. These must match the container. They are separate from model-provider API keys. If the server rejects these credentials, or none are set, the extension asks for a username and password. It saves verified credentials in VS Code secret storage for this server address.

For local VS Code, fully quit existing VS Code processes, then launch it from the terminal where you exported the credentials:

```sh
code "$OC_VSCODE_WORKSPACE"
```

Opening another window in an already-running VS Code process may reuse its old environment. Setting variables only in VS Code's integrated terminal does not update the running extension host. For remote workspaces, supply the variables to the remote extension host through that environment's startup configuration.

Open the extension to attach to the running server.

### Use a different port

If host port `4096` is occupied, publish another host port when creating the container:

```sh
--publish 127.0.0.1:4097:4096
```

Set `opencode.server.port` to `4097` and reload VS Code. OpenCode still listens on port `4096` inside the container. Use the host port in connection checks.

## Verify the connection

From the same environment where the extension host runs, check the published endpoint:

```sh
curl --fail --show-error \
  --user "$OPENCODE_SERVER_USERNAME:$OPENCODE_SERVER_PASSWORD" \
  http://127.0.0.1:4096/api/info
```

The response should contain the server version.

Check the container and workspace mount:

```sh
docker logs opencode-opencode
docker exec opencode-opencode pwd
docker exec opencode-opencode ls -ld "$OC_VSCODE_WORKSPACE"
```

After connecting, create a session in the extension and ask it to read a known file in the workspace. A successful API probe alone does not verify the workspace mount or provider setup.

## Remote hosts and Dev Containers

For Remote SSH, publish the Docker port on the SSH host where the extension runs, and use that host's workspace path for the bind mount.

If VS Code runs locally but OpenCode runs on another machine, forward its port to the extension host:

```sh
ssh -N -L 127.0.0.1:4096:127.0.0.1:4096 user@server-host
```

Use attach-only mode and the remote server's credentials. A tunnel forwards HTTP only; it does not synchronize files. The remote workspace must contain the same files at the same absolute path. A Remote SSH workspace usually avoids this mismatch.

For Dev Containers, `127.0.0.1` refers to the development container. Publishing OpenCode's port on the Docker host or running it in a sibling container does not make it available at the development container's loopback address. Run OpenCode in the development container, or arrange forwarding so the configured port is reachable at `127.0.0.1` from that container.

Native Windows workspace paths do not map directly to Linux container paths. Use a VS Code WSL or Dev Container workspace with matching Linux paths for this setup.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `No OpenCode V2 server at http://127.0.0.1:...` | Confirm the container is running, OpenCode listens on `0.0.0.0`, and the published host port matches `opencode.server.port`. Run the API check from the extension host's environment. |
| Authentication failed or HTTP 401/403 | Check that the extension host inherited the same server credentials as Docker. Fully restart local VS Code after changing its environment. |
| API check succeeds, but sessions fail to open or files are missing | Check that the exact workspace path exists inside the container and contains the expected files. |
| Provider is missing or requests fail | Configure the provider inside the container or through the extension. Host-side provider credentials are not automatically shared. |
| The extension connects to an unexpected server | Check for an existing local OpenCode process on the configured port. Use a free published port and reload VS Code after updating the setting. |
| Server version is unsupported | Compare `docker exec opencode-opencode opencode --version` with the extension's [supported versions](usage.md#choose-and-update-opencode). |

If the connection still fails, include your extension and OpenCode versions, Docker command or Compose configuration, extension-host location, and relevant **Output > OpenCode** logs in an issue. Remove credentials before sharing them.

## Manage the server

Docker owns this server's lifecycle. Use `docker stop opencode-opencode`, `docker start opencode-opencode`, or `docker restart opencode-opencode` to manage it. The extension reattaches automatically when the port accepts connections again. Run `OpenCode: Reconnect to OpenCode` to reconnect at once.

To update OpenCode, rebuild the image with a supported version and recreate the container with the same mounts and credentials. The extension does not update the OpenCode installation inside this container. Configure automatic compaction in OpenCode; the extension's on-demand compaction action remains available.
