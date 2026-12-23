import * as vscode from 'vscode';
import { renderMermaidDiagramHtml } from './mermaid-diagram-html';
import { panelIconPath } from './panel-icon';

/** Webview type of the editor tab that shows one rendered Mermaid diagram. */
const MERMAID_DIAGRAM_VIEW_TYPE = 'opencode.mermaidDiagram';

/**
 * Opens a rendered Mermaid diagram in a new focused editor tab. The tab runs no scripts and
 * loads nothing, so the SVG markup from the chat cannot execute code or reach the network.
 */
export function openMermaidDiagramPanel(
  svg: string,
  background: string | undefined,
  extensionUri: vscode.Uri
): void {
  const panel = vscode.window.createWebviewPanel(
    MERMAID_DIAGRAM_VIEW_TYPE,
    'Mermaid Diagram',
    { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
    { enableScripts: false, localResourceRoots: [] }
  );
  panel.iconPath = panelIconPath(extensionUri);
  panel.webview.html = renderMermaidDiagramHtml(svg, background);
}
