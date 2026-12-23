# VS Code Fork Compatibility

VS Code and VSCodium are the target containers for the extension.

Other VS Code forks are technically compatible when they preserve the VS Code extension APIs and user-interface behavior that the extension relies on. Compatibility with forks is limited and may change as those products evolve.

## Cursor, Windsurf, Devin, and Trae

Cursor, Windsurf, Devin, Trae, and Trae CN have limited support. These AI-focused forks may reserve chat surfaces for their own agents or hide third-party chat-agent extensions. On a new installation, the extension attempts a one-time move to their Primary Side Bar. Existing working placements are preserved. If the saved view cannot be revealed, the extension's navigation commands attempt to recover it in the Primary Side Bar, even after an earlier migration. Full integration is not guaranteed.

VS Code and VSCodium register the extension directly in the Secondary Side Bar. Opening or focusing the extension follows its saved location rather than moving it back to the default.

### Registration and Explorer fallback repair

The manifest declares the `opencode` container in `secondarySidebar` first, then declares
the same container ID in `activitybar` as a fallback. Keep this property order. The
editor's `ViewsExtensionHandler.registerCustomViewContainer` reuses an already
registered container, so the first accepted declaration determines its location.
VS Code accepts Secondary; Cursor rejects Secondary and accepts the Primary fallback.
The separate `opencode-primary` container remains available for existing saved placements
and navigation recovery. Cursor can still log its Secondary rejection, but should no
longer report that `opencode` is missing or that its views will be added to Explorer.

This also repairs upgrades from a rejected Secondary registration without forcing a
view move. The editor previously registered the chat in Explorer because `opencode` did
not exist. That automatic default has no saved view-location override. Once `opencode`
exists, registration restores its default, while the editor retains explicit saved
placements in Explorer, the panel, another container, or a relocated OpenCode container.
Visibility and the extension's old migration markers cannot distinguish these cases and must
not be used to force an Explorer repair. No layout storage is read or rewritten by the extension.

Editor containers and the chat view use `assets/workbench-icon.svg`, a square monochrome
OpenCode mark for 16px and 24px masks: a frame with a translucent lower block.
An SVG media query selects a compact drawing on a whole-pixel 16px grid at the
smallest size, while retaining the regular drawing at 24px.
The editor colors the mask, so separate theme-colored SVGs are unnecessary.
Cursor's horizontal activity bar uses 16px; its vertical bar uses 24px.
Editor tabs use `assets/icon.png`, a black mark, in light themes and `assets/icon-dark.png`,
a white mark, in dark themes. Webview logos use the black mark and invert it in dark themes.
Surfaces without a theme, such as the extension listing, macOS notifications, and the tray app,
use `assets/app-icon.png`: a white mark on a black rounded tile. No icon uses a brand color.

If the host does not expose the required view-moving command or the migration fails:

1. Open the Command Palette with `Cmd+Shift+P` on macOS or `Ctrl+Shift+P` on Windows and Linux, enter `OpenCode: New Session`, and press `Enter`.
2. Once the extension is visible, move it to the Primary Side Bar so it remains accessible.
