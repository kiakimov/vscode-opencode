/** Marks the container's persisted state; the container has no route of its own to restore. */
export const SINGLE_CHAT_CONTAINER_STATE = 'opencode.singleChatContainer';

// Only the container acquires the VS Code API.
export function containerHtml(source: string, nonce: string) {
  return `<!doctype html><html><head>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'self'; script-src 'nonce-${nonce}' ${source}; img-src ${source} data:; worker-src blob:; connect-src ${source}; style-src 'unsafe-inline' ${source}; font-src ${source} data:">
<style>body { margin:0; padding:0 } iframe { position:fixed; inset:0; width:100%; height:100%; border:0 } iframe[inert] { visibility:hidden }</style>
</head><body><script nonce="${nonce}">
const vscode = acquireVsCodeApi();
vscode.setState({ ${JSON.stringify(SINGLE_CHAT_CONTAINER_STATE)}: true });
const frames = new Map();
let selected;
function setHidden(frame, hidden) {
  if (frame.inert === hidden) return;
  frame.inert = hidden;
  frame.contentWindow.dispatchEvent(new Event('opencode-frame-visibility'));
}
function theme(frame) {
  const doc = frame.contentDocument;
  if (!doc?.body) return;
  const target = doc.documentElement.style;
  for (const name of [...target]) if (name.startsWith('--vscode-')) target.removeProperty(name);
  const source = document.documentElement.style;
  for (const name of source) if (name.startsWith('--vscode-')) target.setProperty(name, source.getPropertyValue(name));
  for (const name of [...doc.body.classList]) if (name.startsWith('vscode-')) doc.body.classList.remove(name);
  doc.body.classList.add(...document.body.classList);
  for (const key of Object.keys(document.body.dataset)) doc.body.dataset[key] = document.body.dataset[key];
}
const observer = new MutationObserver(() => frames.forEach(theme));
observer.observe(document.documentElement, { attributes:true });
observer.observe(document.body, { attributes:true });
window.addEventListener('message', event => {
  if (event.data?.nonce !== '${nonce}') return;
  const {type, id, value, state: savedState} = event.data || {};
  if (typeof id !== 'string') return;
  const old = frames.get(id);
  if (type === 'show') {
    const previous = frames.get(selected);
    if (previous && previous !== old) setHidden(previous, true);
    selected = id;
    if (old) {
      setHidden(old, false);
      // A chat shown next to the editor the user works in leaves the focus there.
      if (value !== 'keep-focus') old.contentWindow.focus();
    }
  } else if (type === 'render') {
    const frame = document.createElement('iframe');
    frame.title = 'OpenCode chat';
    frame.inert = selected !== id;
    // A chat that slept or a recreated container starts from the copy the extension kept.
    let state = old?.openCodeApi.getState() ?? savedState;
    frame.openCodeApi = {
      initialize: () => {
        theme(frame);
        const styles = document.getElementById('_defaultStyles');
        if (styles) frame.contentDocument.head.prepend(styles.cloneNode(true));
        for (const type of ['keydown', 'keyup']) {
          frame.contentWindow.addEventListener(type, key => {
            if (selected !== id || key.defaultPrevented) return;
            if (key.metaKey || key.ctrlKey) {
              if (['c','v','x','z','y'].includes(key.key.toLowerCase())) return;
            }
            if (!window.dispatchEvent(new KeyboardEvent(type, key))) key.preventDefault();
          });
        }
      },
      getState: () => state,
      setState: next => {
        state = next;
        if (frames.get(id) !== frame) return;
        // Queued messages have their own store in the extension and can carry large images.
        const { 'opencode.queuedMessages': _queued, ...kept } = next ?? {};
        vscode.postMessage({type:'frame-state', id, state: kept});
      },
      postMessage: message => {
        if (frames.get(id) === frame) vscode.postMessage({type:'frame', id, message});
      }
    };
    frames.set(id, frame);
    old?.remove();
    // Use the same blank resource document as VS Code, not its outer index page.
    // The webview service worker needs the owning id to serve extension assets.
    frame.onload = () => {
      frame.onload = null;
      if (frames.get(id) !== frame) return;
      const doc = frame.contentDocument;
      if (!doc) {
        frame.replaceWith('The extension could not load the chat document.');
        return;
      }
      doc.open();
      doc.write(value);
      doc.close();
    };
    const blank = new URL('./fake.html', location.href);
    blank.searchParams.set('id', new URL(location.href).searchParams.get('id'));
    if (window.crossOriginIsolated) blank.searchParams.set('vscode-coi', '3');
    frame.src = blank.href;
    document.body.append(frame);
  } else if (type === 'remove') {
    frames.delete(id);
    old?.remove();
  } else if (type === 'message') {
    old?.contentWindow.postMessage(value, window.origin);
  }
});
vscode.postMessage({type:'container-ready', instanceId: crypto.randomUUID()});
</script></body></html>`;
}
