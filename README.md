<p align="center">
  <a href="https://github.com/VeriTas-arch/academic-pdf-viewer"><img src="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/icon.png" alt="Academic PDF Viewer icon" width="80"></a>
</p>

<h1 align="center">Academic PDF Viewer</h1>

<p align="center">
  <em>Preview linked figures, equations, and citations as you read a paper in VS Code.</em>
</p>

<p align="center">
  <a href="https://github.com/VeriTas-arch/academic-pdf-viewer/releases/latest"><img alt="Latest stable release" src="https://img.shields.io/github/v/release/VeriTas-arch/academic-pdf-viewer?label=stable&amp;color=2563eb&amp;style=flat-square"></a>
  <img alt="VS Code 1.134 or later" src="https://img.shields.io/badge/VS%20Code-1.134%2B-007ACC?logo=visualstudiocode&amp;logoColor=white&amp;style=flat-square">
  <a href="https://github.com/VeriTas-arch/academic-pdf-viewer/blob/main/LICENSE"><img alt="MIT License" src="https://img.shields.io/github/license/VeriTas-arch/academic-pdf-viewer?color=2563eb&amp;style=flat-square"></a>
</p>

<p align="center">
  <strong><a href="#install-and-start-reading">Install extension</a></strong>
  · <a href="#features">Features</a>
  · <a href="#keyboard-shortcuts">Keyboard shortcuts</a>
  · <a href="#documentation">Docs</a>
</p>

## Preview internal references

Hold <kbd>Ctrl</kbd> and hover over an internal link to preview its destination. Move the pointer into the preview before releasing <kbd>Ctrl</kbd>. Select the text you need or use **Copy excerpt** for the whole passage.

<p align="center">
  <a href="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/snapshot.png">
    <img src="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/snapshot.png" alt="Hovering over Fig. 1 shows the training diagram, its caption, and the copy button below the link" width="760">
  </a>
</p>

## Install and start reading

- **Stable** includes the reader and reference previews for VS Code 1.134 or later. [Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ovolab-veritas.academic-pdf-viewer).
- **Beta** adds side-by-side Git comparisons. [Install the GitHub Beta and restart VS Code with Proposed API access](./docs/user-guide.md#install-the-beta).

Open a PDF in VS Code. If it opens in another viewer, right-click its tab and choose **Reopen Editor With… → Academic PDF Viewer**.

## Features

The reader displays existing annotations and filled forms in read-only mode.

| Feature | Description |
| --- | --- |
| **Hover previews** | Check a linked figure, equation, or citation without losing your place. [Change the preview key or use hover alone](./docs/user-guide.md#reference-previews). |
| **Navigation** | Search from the current page, jump to a section, or return to the passage that cited a figure. |
| **Paragraph copy** | Copying selected text joins wrapped lines and removes recognizable margin line numbers by default. |
| **Dark paper** | Choose **More → Dark paper** for warm text on charcoal pages. Photos and recognized heatmaps retain their tonal scale. |
| **SyncTeX** | Jump between a [TeX source line and its position in the PDF](./docs/synctex.md). |

## Keyboard shortcuts

| Action | Windows / Linux | macOS |
| --- | --- | --- |
| Preview an internal link | <kbd>Ctrl</kbd> + hover | <kbd>Control</kbd> + hover |
| Go back / forward | <kbd>Alt+←</kbd> / <kbd>Alt+→</kbd> | <kbd>Option+←</kbd> / <kbd>Option+→</kbd> |
| Go to a page | <kbd>Ctrl+G</kbd> | <kbd>Control+G</kbd> |
| Find a section | <kbd>Ctrl+Shift+O</kbd> | <kbd>Cmd+Shift+O</kbd> |
| Find text | <kbd>Ctrl+F</kbd> | <kbd>Cmd+F</kbd> |
| Next / previous match | <kbd>F3</kbd> / <kbd>Shift+F3</kbd> | <kbd>Cmd+G</kbd> / <kbd>Cmd+Shift+G</kbd> |
| Zoom the PDF in / out | <kbd>Ctrl+=</kbd> / <kbd>Ctrl+-</kbd> | <kbd>Cmd+=</kbd> / <kbd>Cmd+-</kbd> |
| Zoom at the pointer | <kbd>Ctrl</kbd> + wheel | <kbd>Cmd</kbd> + wheel |
| Center the page horizontally | <kbd>Alt+Home</kbd> | <kbd>Option+Home</kbd> |
| Copy selected text | <kbd>Ctrl+C</kbd> | <kbd>Cmd+C</kbd> |

See [Shortcuts and commands](./docs/user-guide.md#shortcuts-and-commands) for keyboard-only previews, custom bindings, and the Beta diff shortcut.

## Review PDF revisions <sup>Beta</sup>

Open a modified PDF under **Changes** or **Staged Changes** in Source Control. The two revisions scroll together vertically. You can zoom and pan horizontally on either side independently. Choose **PDF Diff: Show Highlights** to see what changed. [Learn how Git opens modified, added, and deleted PDFs](./docs/user-guide.md#compare-pdf-revisions-in-beta).

<p align="center">
  <a href="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png">
    <img src="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png" alt="PDF comparison showing latency changing from 42 ms in the Index to 36 ms in the Working Tree" width="100%">
  </a>
</p>

## Documentation

| Reader | Project |
| :--- | :--- |
| [User guide](./docs/user-guide.md) — Navigate a PDF and preview references. | [Development guide](./docs/development.md) — Build, test, and package the extension. |
| [Settings](./docs/user-guide.md#settings) — Change the preview key and copy mode. | [Changelog](./CHANGELOG.md) — Browse features and fixes by version. |
| [SyncTeX guide](./docs/synctex.md) — Jump between TeX source and the PDF. | [GitHub Releases](https://github.com/VeriTas-arch/academic-pdf-viewer/releases) — Download Stable and Beta VSIX files. |
