# Review comments API

Flat Review (`kiakimov.flat-review`) attaches review comments to the OpenCode composer. The extension never sends them by itself: you finish the prompt and send it. The types live in [`src/shared/review-comments.ts`](../src/shared/review-comments.ts); copy them into the other extension.

## Commands

Both commands are hidden from the Command Palette.

| Command | Argument | Result |
|---|---|---|
| `opencode.chat.addReviewComments` | `ReviewCommentInput[]` | `Promise<AddReviewCommentsResult>` |
| `opencode.chat.removeReviewComments` | `string[]` (comment IDs, at most 100) | `Promise<void>` |

```ts
interface ReviewCommentInput {
  id: string; // unique within one VS Code window, at most 256 characters, one line
  repository: string; // absolute repository root
  path: string; // absolute file path in the working tree
  relativePath: string; // path shown to the agent
  side: 'old' | 'new';
  source: 'unstaged' | 'staged';
  lineRanges: Array<{ startLine: number; endLine: number }>; // 1-based, inclusive, 0 to 100 ranges
  excerpt: string; // commented diff lines with +, - or space markers; may be empty
  comment: string; // must not be blank
}

interface AddReviewCommentsResult {
  accepted: string[];
  rejected: Array<{ id: string; reason: string }>;
}
```

`addReviewComments` validates each item. An invalid item goes to `rejected` with a reason, and the other items are still accepted. A call accepts at most 100 items. Each formatted comment is limited to 64 KB, and the text attachments of one draft to 256 KB; comments over the draft limit are rejected. If the extension is shutting down, every item is rejected.

- A comment that is already in a chat draft is replaced in that draft, also in a chat that is loading, hidden, or closed with the single chat tab. The draft never holds two attachments with the same `id`.
- During an inline message edit, a comment in the draft the edit put aside is replaced or removed there.
- New comments go to the chat that receives new context, the same target as `OpenCode: Add to Context`. The extension shows that chat without taking the focus, so you can keep reviewing. When the session list had the focus last, a new editor chat receives the comments. The extension never changes the editor layout for a comment. An editor chat tab in another group comes to the front of that group. A chat tab hidden behind the editor you work in stays there and takes the comment into its draft; you see it when you switch to the tab. A new editor chat opens as a tab of the active group, without the focus. If a restricted VS Code fork hides the sidebar view and the extension moves it to the Primary Sidebar, the extension then returns the focus to the active editor group. Replacing a comment does not reveal its chat again.
- The command works before the OpenCode server is connected; the chat receives the comments when it loads.

`removeReviewComments` removes the comments from every chat draft that holds them. A chat that is loading, hidden, or closed with the single chat tab applies the removal when it loads. Queued and sent messages keep the comments.

## Events

`activate()` returns the API:

```ts
interface OpenCodeApi {
  readonly apiVersion: 1;
  readonly onDidChangeReviewComments: vscode.Event<{ ids: string[]; state: 'sent' | 'removed' }>;
}

const opencode = vscode.extensions.getExtension<OpenCodeApi>('kiakimov.opencode');
const api = await opencode?.activate();
api?.onDidChangeReviewComments(({ ids, state }) => {});
```

- `sent`: OpenCode accepted a prompt or command that carried the comments. Queuing a message in the extension is not sending it; the event comes when the queued message is sent, or when the extension finds a queued message in the session history after it lost the response to the send.
- `removed`: the comments left every chat draft and the OpenCode queue without a send. This includes removal through `removeReviewComments`, closing an editor chat that does not keep its draft, and deleting a queued message. The extension waits one second before it decides, so a send or queue move in progress does not count.

The extension reports only comments it saw in a draft or queue since the extension activated. A comment that is in the draft of a chat view that has not loaded yet produces no event until that view loads.

## What the agent receives

Each comment is a text attachment named `review-comment-<8 hex digits>.txt`. The name changes with the comment text. When an older version is sent while a newer one is still in a draft or the queue, the extension reports nothing for it; the events follow the newest version. It uses the same lifecycle as pasted text and chat annotations: drafts, reload restore, queueing, sending, and compaction.

```text
Review comment

File: api/src/Order.java
Path: /work/api/src/Order.java
Diff: unstaged, new side, lines 40-41

> - if (x) {
> + if (x != null) {

Comment:
Why check null here and not in apply()?
```

## Comments on the whole file

An empty `lineRanges` attaches a comment to the whole file, for example a binary file or a submodule. Pass `excerpt: ''`; the extension quotes no lines for such a comment even when `excerpt` has text. Use `side: 'old'` for a deleted file.

```text
Review comment

File: api/src/Order.java
Path: /work/api/src/Order.java
Diff: unstaged, new side, whole file

Comment:
Split this class: it mixes parsing and persistence.
```

OpenCode versions before this change reject a comment with an empty `lineRanges` and give the reason in `rejected`.

## Limits

- Text you edit in the composer next to the attachment does not change the comment in Flat Review.
- The extension identifies a comment in a sent prompt by its attachment name. Editing and resending an old message produces no events unless the same version is still in a draft or the queue.
