# Silent provider streams and cancellation reconciliation

The October 1, 2026 investigation found a saved OpenCode 2.0.20 execution with
about 26 minutes between its last completed tool and cancellation. No running
tool explained that interval. Cancellation was persisted as `interrupted`, but
the open transcript did not show it until reopening. Existing logs do not prove
the exact provider/network wait responsible for that production stall.

## Backend mitigation

The released source at `8d8a7bc844` has a 30-minute WebSocket no-data default:

- [`model-transport.ts`](https://github.com/anomalyco/opencode/blob/8d8a7bc844/packages/core/src/session/model-transport.ts)
  applies `Stream.timeoutOrElse` to received frames and closes failed sockets.
- [`model-resolver.ts`](https://github.com/anomalyco/opencode/blob/8d8a7bc844/packages/core/src/model-resolver.ts)
  and [`model-request.ts`](https://github.com/anomalyco/opencode/blob/8d8a7bc844/packages/core/src/session/model-request.ts)
  pass `providers.<id>.settings.chunkTimeout` to that transport.

Earlier OpenCode releases injected a five-minute OpenAI `chunkTimeout` into OpenCode V2
servers that the extension started. Since 2.0.0, the extension never starts OpenCode and does not inject
runtime configuration. To bound one silent WebSocket exchange, set the timeout in your
OpenCode configuration, for example:

```jsonc
{
  "providers": {
    "openai": {
      "settings": {
        "chunkTimeout": 300000,
      },
    },
  },
}
```

This bounds one silent exchange, not the whole execution or the backend's retry policy.
Frames reset the bound; legitimate reasoning with no frames for that period can also
time out. A configuration change takes effect after OpenCode reloads its configuration.
An already-running provider exchange cannot acquire a new timeout; stop it explicitly
first. Do not restart or modify production sessions to test this behavior.

## Transcript correction

- Preserve native execution interruption as `MessageAbortedError` before idle,
  with only one durable sequence advance.
- Pending inbox rows do not hide the preceding assistant from error handling.
  Delivered user rows remain boundaries, and child-session rows are never changed
  by their parent's interruption.
- Idle reconciliation refreshes pending delivery and cancellation even when
  native todo handoff succeeded.
- After each abort acknowledgement, refresh authoritative messages independently
  of SSE. A failed refresh is logged without undoing a successful stop.

Steering still waits for a safe provider-turn boundary. Cancellation neither
consumes nor removes pending input and does not automatically resume it. Parked
steering now exposes **Resume steering** when the session is idle and no approval
blocks it. The host checks authoritative status/attention and normal prompt
admission, then confirms the inbox still holds a pending steering message before
calling the native `interrupt?resume=true` wake. It does not re-admit the
prompt. The existing content and attachments are retained, and no new user
message is added. The wake rings a doorbell that also runs queued prompts in
order after the steering finishes. OpenCode has no steering-only wake, so the
extension accepts this. Failed resumes leave the prompt available for retry.

## Regression verification

Unit coverage lives in `opencode/v2/adapter.test.ts`, `rest-proxy/handlers/prompts.test.ts`, `ChatInput.test.ts`,
`session-controls.test.ts`, and `session-event-handlers.test.ts`.
`opencode-v2.integration.test.ts` uses a separate database and local providers:
one accepts a WebSocket then sends no frames, exercising a 200 ms test policy
applied by reloading a backend that started without that timeout;
another holds a provider request while steering is enqueued and cancellation
preserves both interruption history and the pending prompt, then resumes that
same prompt without duplicating it or consuming parked queued input. These are backend
and reconciliation checks, not a real-editor visual verdict.
