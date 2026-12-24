import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { asRecord, isString, type UnknownRecord } from '../shared/type-utils';
import type { ExtensionMessage } from '../shared/protocol';
import { logger } from './logger';
import { containerHtml } from './single-chat-html';

type Frame = {
  panel: vscode.WebviewPanel;
  messages: vscode.EventEmitter<unknown>;
  changes: vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>;
  closed: vscode.EventEmitter<void>;
  /** Makes the chat current; `revealHost` brings the tab itself forward. */
  select(preserveFocus: boolean, revealHost: () => void): void;
};

// Keep the existing endpoint, request generation and ownership lifecycle per chat.
export class SingleChatTab {
  readonly nonce = randomBytes(24).toString('base64');
  private readonly frames = new Map<string, Frame>();
  /** Each chat's webview state; the container keeps the live copy, this one outlives it. */
  private readonly states = new Map<string, UnknownRecord>();
  private current?: Frame;
  /** The current chat was shown without the focus; a reloaded container keeps it that way. */
  private currentKeepsFocus = false;
  private instanceId?: string;
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly host: vscode.WebviewPanel,
    onClose: () => void,
    onRecreate: () => void,
    /** A switch shows another chat before that chat reports any focus. */
    private readonly onShow: (id: string) => void = () => {}
  ) {
    this.subscriptions = [
      host.onDidDispose(() => {
        onClose();
        this.dispose();
      }),
      host.onDidChangeViewState(() => this.notify(this.current)),
      // oxlint-disable-next-line anti-slop/no-unknown-parameters -- Validate the envelope before routing the original untrusted payload.
      host.webview.onDidReceiveMessage((raw: unknown) => {
        const data = asRecord(raw);
        if (
          data?.type === 'container-ready' &&
          isString(data.instanceId) &&
          data.instanceId !== this.instanceId
        ) {
          const recreated = this.instanceId !== undefined;
          this.instanceId = data.instanceId;
          // A draft may have become a session since its original HTML was generated.
          if (recreated) onRecreate();
          for (const [id, frame] of this.frames) {
            if (!recreated) void this.send('render', id, frame.panel.webview.html);
            if (frame === this.current) void this.send('show', id, this.showMode());
          }
        } else if (data?.type === 'frame' && isString(data.id)) {
          this.frames.get(data.id)?.messages.fire(data.message);
        } else if (data?.type === 'frame-state' && isString(data.id) && this.frames.has(data.id)) {
          const state = asRecord(data.state);
          if (state) this.states.set(data.id, state);
        }
      }),
    ];
  }

  private showMode() {
    return this.currentKeepsFocus ? 'keep-focus' : undefined;
  }

  /** The editor group of the tab. */
  get viewColumn() {
    return this.host.viewColumn;
  }

  /** Makes a chat current without bringing the tab forward or taking the focus. */
  showInBackground(id: string) {
    this.frames.get(id)?.select(true, () => {});
  }

  /** Whether the chat lives in this tab; regular chat tabs can be open at the same time. */
  owns(id: string) {
    return this.frames.has(id);
  }

  /** False until the container page reports in; until then no frame can receive a message. */
  get containerReady() {
    return this.instanceId !== undefined;
  }

  private notify(frame?: Frame) {
    if (frame) frame.changes.fire({ webviewPanel: frame.panel });
  }

  /** The last state a chat reported; a closing chat's state stays readable until it closes. */
  frameState(id: string): UnknownRecord | undefined {
    return this.states.get(id);
  }

  private async send(type: string, id: string, value?: string | ExtensionMessage) {
    if (!this.instanceId) return false;
    const state = type === 'render' ? this.states.get(id) : undefined;
    try {
      // oxlint-disable-next-line require-post-message-target-origin
      return await this.host.webview.postMessage({ type, id, value, state, nonce: this.nonce });
    } catch (error) {
      logger.warn(`Single chat tab delivery failed: ${String(error)}`);
      return false;
    }
  }

  /** Whether `panel` is a chat of this tab that the tab does not show, so it has no tab of its own. */
  hides(panel: vscode.WebviewPanel) {
    return (
      this.current?.panel !== panel && [...this.frames.values()].some((f) => f.panel === panel)
    );
  }

  createPanel(
    id: string,
    title: string,
    state?: UnknownRecord,
    keepFocus = false,
    inBackground = false
  ): vscode.WebviewPanel {
    if (state) this.states.set(id, state);
    // oxlint-disable-next-line typescript/no-this-alias -- Panel accessors have their own receiver.
    const tab = this;
    const host = this.host;
    const messages = new vscode.EventEmitter<unknown>();
    const changes = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
    const closed = new vscode.EventEmitter<void>();
    let html = '';
    const select = (preserveFocus: boolean, revealHost: () => void) => {
      const frame = tab.frames.get(id);
      if (!frame) return;
      const previous = tab.current;
      tab.current = frame;
      host.title = title;
      if (previous !== frame) tab.notify(previous);
      revealHost();
      tab.currentKeepsFocus = preserveFocus;
      void tab.send('show', id, tab.showMode());
      tab.notify(frame);
      tab.onShow(id);
    };
    const panel: vscode.WebviewPanel = {
      viewType: host.viewType,
      options: host.options,
      get viewColumn() {
        return host.viewColumn;
      },
      get visible() {
        return tab.current?.panel === panel && host.visible;
      },
      get active() {
        return tab.current?.panel === panel && host.active;
      },
      get title() {
        return title;
      },
      set title(next) {
        title = next;
        if (tab.current?.panel === panel) host.title = title;
      },
      onDidChangeViewState: changes.event,
      onDidDispose: closed.event,
      reveal(column, preserveFocus) {
        select(preserveFocus === true, () => {
          if (!host.active) host.reveal(column, preserveFocus);
        });
      },
      dispose: () => this.remove(id),
      webview: {
        cspSource: host.webview.cspSource,
        asWebviewUri: (uri) => host.webview.asWebviewUri(uri),
        get options() {
          return host.webview.options;
        },
        set options(options) {
          if (!host.webview.html) {
            host.webview.options = options;
            host.webview.html = containerHtml(host.webview.cspSource, tab.nonce);
          }
        },
        get html() {
          return html;
        },
        set html(next) {
          html = next;
          void tab.send('render', id, html);
        },
        onDidReceiveMessage: messages.event,
        postMessage: (message: ExtensionMessage) => tab.send('message', id, message),
      },
    };
    this.frames.set(id, { panel, messages, changes, closed, select });
    // A tab hidden behind the editor the user works in shows the new chat when it comes forward.
    if (inBackground) select(true, () => {});
    else panel.reveal(host.viewColumn, keepFocus);
    return panel;
  }

  private remove(id: string) {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.frames.delete(id);
    const selected = this.current === frame;
    if (selected) this.current = undefined;
    void this.send('remove', id);
    frame.closed.fire();
    this.states.delete(id);
    frame.closed.dispose();
    frame.messages.dispose();
    frame.changes.dispose();
    if (!selected) return;
    const next = this.frames.values().next().value;
    if (next) next.panel.reveal(this.host.viewColumn, true);
    else this.host.dispose();
  }

  dispose() {
    this.instanceId = undefined;
    this.current = undefined;
    for (const subscription of this.subscriptions) subscription.dispose();
    for (const id of this.frames.keys()) this.remove(id);
  }
}
