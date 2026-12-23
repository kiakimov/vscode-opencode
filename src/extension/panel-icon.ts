import * as vscode from 'vscode';

/** Editor tab icon that follows the theme: a black mark in light themes, a white one in dark. */
export function panelIconPath(extensionUri: vscode.Uri) {
  return {
    light: vscode.Uri.joinPath(extensionUri, 'assets', 'icon.png'),
    dark: vscode.Uri.joinPath(extensionUri, 'assets', 'icon-dark.png'),
  };
}
