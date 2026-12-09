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
  · <a href="#reading-tools">Reading tools</a>
  · <a href="#documentation">Docs</a>
</p>

## Preview internal references

Hold <kbd>Ctrl</kbd> and hover over an internal link to preview its destination. Select the text you need or use **Copy excerpt** for the whole passage. You can also [change the preview key or use hover alone](./docs/user-guide.md#reference-previews).

<p align="center">
  <a href="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/snapshot.png">
    <img src="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/snapshot.png" alt="Hovering over Fig. 1 shows the training diagram, its caption, and the copy button below the link" width="760">
  </a>
</p>

## Install and start reading

- **Stable** includes the reader and reference previews. [Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ovolab-veritas.academic-pdf-viewer).
- **Beta** adds side-by-side comparison of PDF revisions in Git. [Install the Beta](./docs/user-guide.md#install-the-beta).

Open a PDF in VS Code. If it opens in another viewer, right-click its tab and choose **Reopen Editor With...** → **Academic PDF Viewer**.

## Reading tools

The reader displays existing annotations and filled forms in read-only mode.

| Tool | In the reader |
| --- | --- |
| **Navigation** | Search from the current page, jump to a section, or return to the passage that cited a figure. |
| **Paragraph copy** | <kbd>Ctrl</kbd>+<kbd>C</kbd> (<kbd>Cmd</kbd>+<kbd>C</kbd> on macOS) joins wrapped lines and removes recognizable margin line numbers. |
| **Dark paper** | Choose **More → Dark paper** for warm text on charcoal pages. Photos and recognized heatmaps retain their tonal scale. |
| **SyncTeX** | Jump between a [TeX source line and its position in the PDF](./docs/synctex.md). |

## Review PDF revisions <sup>Beta</sup>

Open a changed or staged PDF from Source Control. The two revisions scroll together as you move between highlighted changes. [Guide to reviewing PDF changes](./docs/user-guide.md#compare-pdf-revisions-in-beta)

<p align="center">
  <a href="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png">
    <img src="https://raw.githubusercontent.com/VeriTas-arch/academic-pdf-viewer/main/image/git_diff.png" alt="PDF comparison showing latency changing from 42 ms in the Index to 36 ms in the Working Tree" width="100%">
  </a>
</p>

## Documentation

**Reader** &nbsp; [User guide](./docs/user-guide.md) · [Keyboard shortcuts](./docs/user-guide.md#shortcuts-and-commands) · [Settings](./docs/user-guide.md#settings)

**Project** &nbsp; [Development guide](./docs/development.md) · [Release notes](./CHANGELOG.md) · [GitHub Releases](https://github.com/VeriTas-arch/academic-pdf-viewer/releases)
