export function getLinkContext(text: string, target?: { url: string } | { path: string }): string {
  return JSON.stringify({
    preventDefaultContextMenuItems: true,
    openCodeLinkText: text,
    ...(target && 'url' in target
      ? { webviewSection: 'openCodeExternalLink', openCodeLinkUrl: target.url }
      : target && 'path' in target
        ? { webviewSection: 'openCodeFileLink', openCodeFilePath: target.path }
        : { webviewSection: 'openCodeLink' }),
  });
}

/** Native webview menu context for a rendered Markdown blockquote. Default items stay visible. */
export function getQuoteContext(text: string): string {
  return JSON.stringify({ openCodeQuoteText: text });
}
