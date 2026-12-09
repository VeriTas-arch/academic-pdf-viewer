# Academic PDF Viewer user guide

## Reading and navigation

Open a PDF in VS Code. To switch from another viewer, right-click the editor tab and choose **Reopen Editor With… → Academic PDF Viewer**. For first-time setup or switching builds, see [Installation](#installation).

- **Move around a paper.** Enter a page number or label, pick a thumbnail, or search the document outline by section title. After following a link, use **PDF: Navigate Back** to return to the position you were reading. A narrow sidebar closes when you choose a thumbnail or section.
- **Fit the page.** Choose **More → Page Width**, or click the zoom percentage in the status bar for more choices. The editor title has zoom buttons. Wheel zoom follows the pointer while the page can scroll horizontally and keeps narrower pages centered.
- **Read on dark paper.** Choose **More → Dark paper** in a regular PDF tab. Chart backgrounds and labels take on the paper colors. Photos, color bars, and recognized heatmap grids are dimmed to preserve their tonal scale. Choose the same item again to restore the original colors.
- **Resume reading.** Switching tabs preserves the search, current match, sidebar, and navigation history. Reopening a PDF restores its zoom, scrolling mode, and spread layout. After recompiling a paper, use **PDF: Reload** to refresh it, or enable automatic reload in [Settings](#settings).
- **Print.** Choose **More → Print**. The reader displays existing annotations and filled form values in read-only mode. PDF JavaScript is disabled.

## Reference previews

By default, hold **Ctrl** and hover over a linked citation, figure, equation, or section. You can also focus an internal link with **Tab** and then hold **Ctrl**. The PDF must contain an internal link with a destination. The available excerpt depends on the text near that destination.

To preview without holding a key, set `academicPdfViewer.linkPreview.trigger` to `hover`. A preview opens after a short pause over a link or when focusing it with **Tab**. To use another modifier, choose `alt`, `shift`, or `meta` (Command on macOS). Changes apply to open PDF tabs.

Move the pointer into the preview before releasing the modifier to keep it open. Scroll the excerpt below the image to read a long caption. Use the **Copy excerpt** button beside the text to copy all of it, or select and copy just the words you need. Press **Esc** or click outside to dismiss the preview. Use **PDF: Toggle Link Preview** to turn previews on or off.

## Search and copy

Select a word or phrase before opening Find to search for that selection. Search starts on the reading page and wraps through the document. In a narrow editor, expand **Find options** to change how matches are found.

With the cursor in the search field, **Enter** moves to the next match and **Shift+Enter** moves to the previous one. After closing Find, you can still move between matches using the shortcuts below.

Copying a passage joins wrapped lines and removes recognizable margin line numbers by default. Choose `original` in the copy settings to preserve the PDF's line breaks. You can still right-click a selection and choose **PDF: Copy as Paragraph** for a single passage.

## Shortcuts and commands

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Find in the PDF | Ctrl+F | Cmd+F |
| Next / previous search match, including after Find closes | F3 / Shift+F3 | Cmd+G / Cmd+Shift+G |
| Go to a page by number or label | Ctrl+G | Ctrl+G |
| Find a section in the outline | Ctrl+Shift+O | Cmd+Shift+O |
| Navigate back / forward | Alt+← / Alt+→ | Option+← / Option+→ |
| Zoom around the pointer | Ctrl+wheel | Cmd+wheel |
| Preview a hovered or keyboard-focused link (default) | Hold Ctrl | Hold Control |
| Copy selected text | Ctrl+C | Cmd+C |
| Toggle diff highlights (Beta) | Ctrl+Alt+D | Cmd+Option+D |

Mouse Back and Forward also navigate PDF history while the pointer is over the document. In the Command Palette, search for **PDF:** to find commands such as **PDF: Reload**, **PDF: Go to Section**, and **PDF: Select Zoom**. Assign custom command shortcuts in VS Code's Keyboard Shortcuts editor.

## Settings

In VS Code Settings, search for `@ext:ovolab-veritas.academic-pdf-viewer`. When editing `settings.json`, prefix the names below with `academicPdfViewer.`.

| Setting | Default | What it controls |
| --- | --- | --- |
| `linkPreview.enabled` | `true` | Show previews for internal links. **PDF: Toggle Link Preview** updates the workspace override if present, or your user setting otherwise. |
| `linkPreview.trigger` | `ctrl` | Choose `hover` to preview without a key, or hold `ctrl`, `alt`, `shift`, or `meta` while pointing at a link. |
| `linkPreview.resolutionScale` | `0` | Adapt to the screen's pixel density, starting at 2 image pixels per CSS pixel. Values from 1 to 4 select a fixed density. Higher values use more memory and rendering time at the same popup size. |
| `copy.mode` | `paragraph` | Use `paragraph` to join wrapped lines or `original` to preserve line breaks. Changes apply to open PDFs. |
| `experimental.autoReload` | `false` | Refresh ordinary PDF readers when a file changes on disk, preserving position and zoom. Use **PDF: Reload** in a diff. |
| `navigation.defaultAltShortcuts` | `true` | Enable the default Alt+Left / Alt+Right history shortcuts. You can assign your own bindings to **PDF: Navigate Back** and **PDF: Navigate Forward**. |
| `navigation.mouseButtons` | `true` | Navigate history with the mouse's Back and Forward buttons. |
| `navigation.mouseButtonMapping` | `standard` | Choose `swapped` to reverse the two side buttons. |
| `navigation.defaultSidebar` | `pages` | Start the sidebar at `pages`, `outline`, `attachments`, or `layers`. If the chosen view is unavailable, the reader shows page thumbnails. |
| `tex.synctex` | `doubleclick` | Trigger inverse SyncTeX by double-clicking. Choose `rightclick` for a context-menu action or `off` to disable it. |
| `tex.bridge.enabled` | `false` | Enable the local SyncTeX bridge in a trusted workspace. |
| `tex.bridge.executable` | `synctex` | Name or path of an executable that supports the MiKTeX SyncTeX `view` and `edit` commands. |
| `tex.bridge.pdfPath` | `""` | An empty value uses the PDF beside the active `.tex` file with the same base name. Specify an absolute path or one relative to the workspace folder for other build layouts. |

With the local bridge enabled and a matching `.synctex` or `.synctex.gz` file available, run **TeX: SyncTeX Forward Search** from a TeX editor to jump to the corresponding PDF location. Setup, inverse search, and the API for TeX extensions are covered in the [SyncTeX guide](./synctex.md).

## Installation

### Install the stable release

Install Academic PDF Viewer from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ovolab-veritas.academic-pdf-viewer). To install it manually, download the VSIX from the [latest stable release](https://github.com/VeriTas-arch/academic-pdf-viewer/releases/latest) and run **Extensions: Install from VSIX...**.

### Install the Beta

The Beta build uses VS Code's `customEditorDiffs` Proposed API to compare PDF revisions from Git.

1. Find the newest entry marked **Pre-release** on [GitHub Releases](https://github.com/VeriTas-arch/academic-pdf-viewer/releases). Under **Assets**, download the file ending in `-beta.vsix`.
2. In VS Code, run **Extensions: Install from VSIX...** and choose the downloaded file.
3. Fully quit VS Code, then launch it from an external terminal with the proposal enabled.

   ```powershell
   code --enable-proposed-api ovolab-veritas.academic-pdf-viewer --new-window .
   ```

To enable the proposal on every launch, run **Preferences: Configure Runtime Arguments** and add `ovolab-veritas.academic-pdf-viewer` to the `enable-proposed-api` array in `argv.json`.

Stable and Beta share the extension ID and version. To switch between their VSIX packages, run `code --install-extension <path-to-vsix> --force` and restart VS Code.

## Compare PDF revisions in Beta

After [setting up the Beta](#install-the-beta), open a changed or staged PDF from Source Control. The pane labels identify `HEAD`, `Index`, or `Working Tree` when available. Highlights are off when the comparison opens. Choose **PDF Diff: Show Highlights** in the editor title bar to see changes in red on the original and green on the modified side.

![Side-by-side PDF comparison of the Index and Working Tree with changed regions highlighted](https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png)

Use the title-bar arrows or **PDF Diff: Previous Change** and **PDF Diff: Next Change** to move between changes. Scrolling is synchronized and each side has its own zoom. Pages are compared on demand. After a file or Git revision changes, **PDF: Reload** refreshes both sides.

If a diff stops opening after a VS Code update, check that the Beta is installed and the proposal is enabled, then fully restart VS Code. The Beta has been tested on VS Code 1.134.0 and 1.148.0. Source Control comparisons and highlights were also verified with the 1.6.0 Beta on VS Code 1.149.1 for Windows.

[Back to README](../README.md)
