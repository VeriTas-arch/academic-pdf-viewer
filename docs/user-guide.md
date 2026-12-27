# Academic PDF Viewer user guide

## Reading and navigation

Open a PDF up to 512 MiB in VS Code. To switch from another viewer, right-click the editor tab and choose **Reopen Editor With… → Academic PDF Viewer**. For first-time setup or switching builds, see [Installation](#installation).

- **Move around a paper.** Enter a page number or label, pick a thumbnail, or search the document outline by section title. After following a link, use **PDF: Navigate Back** to return to the position you were reading. A narrow sidebar closes when you choose a thumbnail or section.
- **Adjust the view.** Choose **More → Page Width** to fit the page, or click the zoom percentage in the status bar for more choices. A centered page stays centered when you use the zoom controls, resize the editor, or toggle the sidebar. If you pan to one column, the reader keeps that view. Wheel zoom follows the pointer while the page is wider than the reading area.
- **Recenter the page.** Click **PDF: Center Horizontally** next to the zoom buttons in the editor title bar, press **Alt+Home** (**Option+Home** on macOS), or choose **More → Center Horizontally**. Your zoom level, vertical position, and navigation history stay the same.
- **Read on dark paper.** Choose **More → Dark paper** in a regular PDF tab. Chart backgrounds and labels take on the paper colors. Photos, color bars, and recognized heatmap grids are dimmed to preserve their tonal scale. Choose the same item again to restore the original colors.
- **Resume reading.** Switching tabs preserves the search, current match, sidebar, and navigation history. Reopening a PDF restores its zoom, scrolling mode, and spread layout. After recompiling a paper, use **PDF: Reload** to refresh it, or enable automatic reload in [Settings](#settings).
- **Print.** Choose **More → Print**. The reader displays existing annotations and filled form values in read-only mode. PDF JavaScript is disabled.

## Reference previews

Previews work on citations, figures, equations, and sections that link to a destination in the same PDF. The available excerpt depends on the text near that destination.

- **With the mouse.** Hold **Ctrl** (**Control** on macOS) and hover over a link. If the pointer is already on the link, just hold **Ctrl**.
- **With the keyboard.** Press **Tab** until the link has focus, then hold **Ctrl** to preview it. Release **Ctrl** and press **Enter** to follow the link.
- **Without a modifier.** Set `academicPdfViewer.linkPreview.trigger` to `hover`. Pause over a link or focus it with **Tab**. If you dismiss the preview with **Esc**, move off the link and back to reopen it.

Move the pointer into the preview before releasing the modifier to keep it open. Scroll the excerpt below the image to read a long caption. Use **Copy excerpt** to copy all of it, or select and copy just the words you need. Press **Esc** or click outside to dismiss the preview. If Find is also open, press **Esc** again to close it.

To use a different key, set `academicPdfViewer.linkPreview.trigger` to `alt` (Option on macOS), `shift`, or `meta` (Command on macOS). Changes apply to open PDF tabs. Use **PDF: Toggle Link Preview** to turn previews on or off.

## Search and copy

Select a word or phrase before opening Find to search for that selection. Search starts on the reading page and wraps through the document. In a narrow editor, expand **Find options** to change how matches are found.

With the cursor in the search field, **Enter** moves to the next match and **Shift+Enter** moves to the previous one. After closing Find, you can still use **PDF: Find Next** and **PDF: Find Previous**. If there is no search term, either command opens Find.

Copying a passage joins wrapped lines and removes recognizable margin line numbers by default. Choose `original` in the copy settings to preserve the PDF's line breaks. You can still right-click a selection and choose **PDF: Copy as Paragraph** for a single passage.

## Shortcuts and commands

These defaults apply when the PDF editor has focus. Open the Command Palette with **Ctrl+Shift+P** (**Cmd+Shift+P** on macOS) and type **PDF:** to find commands, including **PDF: Reload** and **PDF: Select Zoom**.

| Action or command | Windows / Linux | macOS |
| --- | --- | --- |
| [Preview an internal link](#reference-previews) | Ctrl + hover | Control + hover |
| Preview with the keyboard | Tab to the link, then hold Ctrl | Tab to the link, then hold Control |
| Dismiss a preview | Esc | Esc |
| PDF: Navigate Back | Alt+← | Option+← |
| PDF: Navigate Forward | Alt+→ | Option+→ |
| PDF: Go to Page | Ctrl+G | Control+G |
| PDF: Go to Section | Ctrl+Shift+O | Cmd+Shift+O |
| Find in the PDF | Ctrl+F | Cmd+F |
| PDF: Find Next | F3 | Cmd+G |
| PDF: Find Previous | Shift+F3 | Cmd+Shift+G |
| Zoom the PDF in / out | Ctrl+= / Ctrl+- | Cmd+= / Cmd+- |
| Zoom around the pointer | Ctrl + wheel | Cmd + wheel |
| PDF: Center Horizontally | Alt+Home | Option+Home |
| Copy selected text | Ctrl+C | Cmd+C |
| PDF: Toggle Diff Highlights (Beta) | Ctrl+Alt+D | Cmd+Option+D |

**Page and section jumps.** Enter a page number or label in **PDF: Go to Page**. In **PDF: Go to Section**, type part of an outline entry and press **Enter** for the first match, or press **↓** to browse the results.

**Navigation history.** After following a link, use **PDF: Navigate Back** to return to the passage you were reading. The mouse's Back and Forward buttons also work while the pointer is over the document.

**Custom shortcuts.** In VS Code's **Keyboard Shortcuts** editor, search for a command by name and assign a key. To free both default history shortcuts, turn off `academicPdfViewer.navigation.defaultAltShortcuts`. To change the [preview key](#reference-previews), use `academicPdfViewer.linkPreview.trigger`.

## Settings

In VS Code Settings, search for `@ext:ovolab-veritas.academic-pdf-viewer`. When editing `settings.json`, prefix the names below with `academicPdfViewer.`.

| Setting | Default | What it controls |
| --- | --- | --- |
| `linkPreview.enabled` | `true` | Show previews for internal links. **PDF: Toggle Link Preview** updates the workspace override if present, or your user setting otherwise. |
| `linkPreview.trigger` | `ctrl` | Choose `hover` to preview without a key, or hold `ctrl`, `alt`, `shift`, or `meta` while pointing at a link. |
| `linkPreview.resolutionScale` | `0` | Adapt to the screen's pixel density, starting at 2 image pixels per CSS pixel. Values from 1 to 4 select a fixed density. Higher values use more memory and rendering time at the same popup size. |
| `copy.mode` | `paragraph` | Use `paragraph` to join wrapped lines or `original` to preserve line breaks. Changes apply to open PDFs. |
| `experimental.autoReload` | `false` | Keep the current page and zoom while a PDF is rewritten. The reader checks for the end-of-file marker before refreshing. Use **PDF: Reload** for comparisons or if an update is skipped. |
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

Both builds require VS Code 1.134 or later. Beta also requires a compatible version of the `customEditorDiffs` Proposed API.

### Install the stable release

Install Academic PDF Viewer from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ovolab-veritas.academic-pdf-viewer). To install it manually, download the VSIX from the [latest stable release](https://github.com/VeriTas-arch/academic-pdf-viewer/releases/latest) and run **Extensions: Install from VSIX...**.

### Install the Beta

1. Find the newest entry marked **Pre-release** on [GitHub Releases](https://github.com/VeriTas-arch/academic-pdf-viewer/releases). Under **Assets**, download the file ending in `-beta.vsix`.
2. In VS Code, run **Extensions: Install from VSIX...** and choose the downloaded file.
3. Fully quit VS Code, then launch it from an external terminal with the proposal enabled.

   ```powershell
   code --enable-proposed-api ovolab-veritas.academic-pdf-viewer --new-window .
   ```

To enable the proposal on every launch, run **Preferences: Configure Runtime Arguments** and add `ovolab-veritas.academic-pdf-viewer` to the `enable-proposed-api` array in `argv.json`.

Stable and Beta share the extension ID and version. To switch between their VSIX packages, run `code --install-extension <path-to-vsix> --force` and restart VS Code.

## Compare PDF revisions in Beta

After [setting up the Beta](#install-the-beta), open a modified PDF in Source Control. Under **Changes**, Git compares the index with the working tree. Under **Staged Changes**, it compares `HEAD` with the index. The two PDFs can total up to 512 MiB.

In VS Code 1.150.0, clicking a newly added or deleted PDF in Source Control opens the available revision in a single reader. The [built-in Git extension](https://github.com/microsoft/vscode/blob/1.150.0/extensions/git/src/repository.ts#L440-L532) requests a comparison only when it supplies both sides.

Highlights are off when the comparison opens. You can click **PDF Diff: Show Highlights** in the editor title bar without first clicking either page. Changes appear in red on the original and green on the modified side.

![Side-by-side PDF comparison of the Index and Working Tree with changed regions highlighted](https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png)

Scroll vertically to keep the two revisions aligned. Zooming, panning horizontally, or using **PDF: Center Horizontally** moves only the side you are reading.

Use the title-bar arrows or **PDF Diff: Previous Change** and **PDF Diff: Next Change** to move between changes. With highlights enabled, the viewer compares all pages of short PDFs and prioritizes visible and nearby pages in longer PDFs. After a file or Git revision changes, **PDF: Reload** refreshes both sides.

If a **modified** PDF opens in one pane, choose **Open Changes** or enable `git.openDiffOnClick`. If comparison still fails, check that Git is available, confirm the Beta is installed, and [restart VS Code with the proposal enabled](#install-the-beta). Check the [release notes for your Beta](https://github.com/VeriTas-arch/academic-pdf-viewer/releases) for tested VS Code versions.

[Back to README](../README.md)
