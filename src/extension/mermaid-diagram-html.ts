import { Buffer } from 'node:buffer';

/**
 * A plain hex, rgb(), or hsl() color. The value is written into the page style, so anything
 * that could end the declaration or load a resource is rejected.
 */
const SAFE_CSS_COLOR = /^(#[0-9a-fA-F]{3,8}|(rgb|hsl)a?\([0-9a-z\s.,%/+-]{1,64}\))$/;

export function isSafeCssColor(value: string): boolean {
  return SAFE_CSS_COLOR.test(value);
}

/**
 * Builds a page that fits the diagram to the tab. The SVG is an image source, not page markup,
 * so its text cannot add elements, links, or styles to the tab. `background` is the chat
 * background the diagram colors were rendered against; without it, the editor background is used.
 */
export function renderMermaidDiagramHtml(svg: string, background?: string): string {
  const source = `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
  const pageBackground =
    background && isSafeCssColor(background) ? background : 'var(--vscode-editor-background)';
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Mermaid Diagram</title>
<style>
html, body { margin: 0; height: 100%; background: ${pageBackground}; }
body { box-sizing: border-box; padding: 24px; overflow: hidden; }
img { display: block; width: 100%; height: 100%; object-fit: contain; }
</style>
</head>
<body><img src="${source}" alt="Mermaid diagram"></body>
</html>`;
}
