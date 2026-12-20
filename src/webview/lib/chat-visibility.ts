// CSS visibility does not affect the Page Visibility API in a retained iframe.
export function isHiddenChatFrame() {
  return window.frameElement?.hasAttribute('inert') === true;
}

export function isChatDocumentVisible() {
  return document.visibilityState === 'visible' && !isHiddenChatFrame();
}
