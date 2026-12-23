/* oxlint-disable anti-slop/no-module-mocking -- These tests replace the VS Code webview host at the module boundary. */
import { Buffer } from 'node:buffer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The webview panel fields that the diagram tab sets. */
interface FakePanel {
  iconPath?: { fsPath: string };
  webview: { html: string };
}

const mocks = vi.hoisted(() => {
  const panel: FakePanel = { webview: { html: '' } };
  return {
    panel,
    createWebviewPanel: vi.fn(() => panel),
  };
});

vi.mock('vscode', () => ({
  window: { createWebviewPanel: mocks.createWebviewPanel },
  ViewColumn: { Active: -1 },
  Uri: {
    joinPath: vi.fn((base: { fsPath: string }, ...parts: string[]) => ({
      fsPath: [base.fsPath, ...parts].join('/'),
    })),
  },
}));

import { renderMermaidDiagramHtml } from './mermaid-diagram-html';
import { openMermaidDiagramPanel } from './mermaid-diagram-panel';

describe('openMermaidDiagramPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('opens a focused editor tab that runs no scripts and loads no resources', () => {
    const svg = '<svg viewBox="0 0 10 10"><path d="M0 0h10v10z"></path></svg>';

    // SAFETY: The function passes the URI only to the mocked Uri.joinPath, which reads fsPath.
    openMermaidDiagramPanel(svg, '#1e1e1e', { fsPath: '/extension' } as never);

    expect(mocks.createWebviewPanel).toHaveBeenCalledWith(
      'opencode.mermaidDiagram',
      'Mermaid Diagram',
      { viewColumn: -1, preserveFocus: false },
      { enableScripts: false, localResourceRoots: [] }
    );
    expect(mocks.panel.iconPath).toEqual({
      light: { fsPath: '/extension/assets/icon.png' },
      dark: { fsPath: '/extension/assets/icon-dark.png' },
    });
    expect(mocks.panel.webview.html).toContain('<img src="data:image/svg+xml;base64,');
    expect(mocks.panel.webview.html).toContain('background: #1e1e1e;');
  });

  it('uses the editor background unless the chat background is a plain color', () => {
    expect(renderMermaidDiagramHtml('<svg/>', 'rgb(30, 30, 30)')).toContain(
      'background: rgb(30, 30, 30);'
    );
    for (const background of [undefined, 'red; } img { display: none', 'url(x)']) {
      const html = renderMermaidDiagramHtml('<svg/>', background);
      expect(html).toContain('background: var(--vscode-editor-background);');
      expect(html).not.toContain('display: none');
      expect(html).not.toContain('url(');
    }
  });

  it('blocks scripts and network access in the diagram page', () => {
    const html = renderMermaidDiagramHtml('<svg></svg>');
    const policy = html.match(/Content-Security-Policy" content="([^"]+)"/)?.[1];

    expect(policy).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:");
  });

  it('shows the SVG only as an image, so its text cannot add markup to the page', () => {
    const svg = `<svg></svg><a href="https://example.com">phish</a><style>body{display:none}</style>"><b>`;

    const html = renderMermaidDiagramHtml(svg);
    const source = html.match(/<img src="data:image\/svg\+xml;base64,([^"]+)"/)?.[1];

    expect(Buffer.from(source ?? '', 'base64').toString('utf8')).toBe(svg);
    expect(html).not.toContain('<a href');
    expect(html).not.toContain('phish');
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html.match(/<img /g)).toHaveLength(1);
  });
});
