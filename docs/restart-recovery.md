# Restart continuity

Connection recovery and execution recovery are different. The extension reattaches to a verified service and reloads canonical history, status, pending permissions, questions, and native inputs. An event subscription starts before connection readiness. Native events are live-only, so reconnect snapshots remain necessary even if no events appear missing.

## Who continues work

- OpenCode V2 owns durable execution recovery. The extension does not submit an automatic restart-continuation prompt, even if the active-session snapshot is empty. That snapshot describes process-local execution, not all durable claims waiting for recovery. A pending native input is not evidence that its session needs another prompt.
- Explicit user sends and native Stop/Resume controls are unchanged. On older V2 versions or servers without native recovery, inspect the restored conversation and explicitly send the next instruction if needed. The extension does not infer recovery support from the installed client package.

The OpenCode service (`opencode serve --service`) recovers interrupted durable claims. A standalone server need not perform the same recovery sweep. The extension never restarts OpenCode. It only reattaches after the service or server runs again. Reconnecting successfully does not prove an execution resumed or that an external operation happened only once.

## What survives

Native recovery is at-least-once. A process can die after an external effect but before recording its result, so recovery may repeat that effect. Use idempotent operations where possible and check actual results.

An active shell is not a durable OS process. Native recovery reports a lost background shell as cancelled because the server restarted. The extension also displays this native cancellation notice while it is still in the inbox, without waking an idle owner to deliver it. Its activity label says `Background command cancelled`, not `finished`. The notice keeps its native identity when delivery later moves it into history. A prior tool result saying that the shell started does not establish that it is still running. Long-lived services, awaited jobs, and child executions remain separate states.

Pending approval or a question still blocks work until the server acknowledges a reply. Child requests retain their child's session identity when displayed in the parent conversation. Native recovery can terminate after exhausting its retry budget. An idle status alone is not a successful outcome.

### Follow-up suggestions

Follow-up suggestion generation is a separate one-shot request, not a durable session execution.
Completed suggestion results saved to the shared cache survive reloads and can be restored while their
source remains current. Closing the originating chat editor does not cancel an admitted, bounded
generation attempt while its extension host stays alive. Unfinished generation is not guaranteed to
recover after the whole host shuts down, even if the OpenCode backend remains available.

Other windows wait only a bounded time for the result and may receive no suggestions. The admission
record survives shutdown and expiry of the pending-wait grace period. The extension does not automatically
retry the same turn because the original request may already have consumed tokens or subscription
quota. See [local state files](usage.md#local-state-files) for cache retention and dismissal behavior.

## Diagnostics and testing

The recovery entry points remain separate:

| Responsibility | Implementation |
| --- | --- |
| Endpoint selection, local service registration, credentials | `src/extension/open-code-process.ts`, `docs/windows-startup.md` |
| Outage tracking, shared retry budgets, reattachment, and explicit reconnect | `src/extension/server-recovery.ts` |
| Stream attachment and generation-bound request admission | `src/extension/open-code-transport.ts`, `src/extension/server-connection-admission.ts` |
| Reconnect snapshots and missed terminal-event reconciliation | `src/webview/hooks/session/session-event-handlers.ts`, `src/webview/hooks/session/session-watchdog.ts` |
| Essential startup readiness and legacy continuation | `src/webview/hooks/connection-bootstrap.ts` |
| Webview recovery-owner election and acknowledgment | `src/extension/sidebar-provider.ts` |
| Host continuation admission and native-ownership guard | `src/extension/rest-proxy.ts`, `src/extension/rest-proxy/handlers/prompts.ts` |
| Native inbox, shell, failure, and child projections | `src/extension/opencode/v2/adapter.ts`, `src/extension/opencode/v2/events.ts` |

The public V2 active-session snapshot does not expose suspended durable claims. The test fixture inspects only its own database read-only to retain claim and retry observations; production the extension does not read or change native claims to make recovery decisions.

Diagnostic exports include connection and stream transitions, startup timings, and bounded `interrupted-recovery` decisions.

Run the isolated service fixture with an explicit V2 executable:

```sh
OC_VSCODE_OPENCODE_TEST_BINARY=/absolute/path/to/opencode node --test scripts/restart-recovery.integration.test.mjs
```

Build first, then add `OC_VSCODE_AI_TEST_EDITOR=1` for real VS Code verification. On Windows, point `OC_VSCODE_OPENCODE_TEST_BINARY` at the native executable that owns the listener. A package-manager shim that spawns a separate process fails the identity check.

The fixture uses a deterministic local provider, a separate database under `artifacts/ai-test-data/`, private service registration, and the existing isolated editor launcher. It verifies the listener and database owner before signalling only its own process. Graceful termination, abrupt death, native pending input, missed terminal events, lost shells, actual native child approvals, and the unchanged native retry budget have separate checks.

The editor attaches to the fixture's port in remote mode. If it reports that exact listener closed during retry exhaustion, the fixture verifies the replacement and reloads the window once. `reattachedAfterListenerLoss` distinguishes this path from automatic reconnect. Counts use the exact user prompt so a follow-up suggestion quoting it does not count as a retry. Provider requests and canonical histories are retained as fixture evidence. These checks do not establish live subscription-model or cross-platform parity.

Rollback of the OpenCode checks changes no native claims or pending input. No extra recovery loop or durable recovery state is introduced.
