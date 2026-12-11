# Development

Use Node.js 24.x:

```bash
npm install
npm run check
npm test
npm run test:viewer
npm run test:extension
```

Run these tests independently of the normal build and VSIX prepublish path. `test:viewer` opens the bundled PDF.js viewer in Microsoft Edge by default. To use another Chromium browser, set `PLAYWRIGHT_BROWSER_EXECUTABLE` to its executable. `test:extension` launches an isolated VS Code 1.134.0 extension host by default. Set `VSCODE_EXECUTABLE` to a local VS Code executable to run the same checks against another version.

The extension-host runner pins its VS Code version in `test/extensionHost/run.mjs` and reuses the downloaded installation in `.vscode-test/`. Each run creates separate user-data and extensions directories under `.vscode-test/runs/run-*`, with AI features, Claude/Codex providers, automatic updates, and telemetry disabled. Before removing successful run data, the runner checks for agent SDK download attempts and cached SDK files; either makes the run fail.

The most recent failed run is retained at `.vscode-test/runs/last-failed/`, including its settings and logs. A later failure replaces it; successful runs leave it available for diagnosis. Forced termination can leave a `run-*` directory behind. After the corresponding test instance has exited, obsolete run directories and older VS Code installations can be removed. Keep the installation matching the runner's pinned version to avoid downloading it again. These settings and cleanup rules apply to `npm run test:extension`, not the F5 development host.

## Manual checks

From the extension repository, press <kbd>F5</kbd> with **Run Extension** selected. It opens the local `manual-tests/` workspace with `customEditorDiffs` and the built-in SyncTeX bridge enabled. To check forward and inverse search, trust the workspace and compile `synctex/fixture.tex` with SyncTeX data.

The manual fixtures live in a separate local Git repository. On a fresh checkout, open [viewer-smoke.pdf](../test/fixtures/viewer-smoke.pdf) in the Extension Development Host for reading checks. For a Source Control comparison, open a Git folder there with a modified, tracked PDF.

To check citation hover after an editor switch, open a linked PDF in the built-in **PDF Preview** and choose **Reopen Editor With… → Academic PDF Viewer**. Without clicking the page, try both hovering over a citation before pressing Ctrl and holding Ctrl before moving onto it. Release Ctrl over the citation to dismiss the preview, then repeat and move into the excerpt before releasing Ctrl to select and copy text.

With the PDF still open, set `academicPdfViewer.linkPreview.trigger` to `hover`. Pause over a citation, press Esc to dismiss the preview, then leave and re-enter the link to reopen it. Switch to `shift` and verify that holding Shift over the same link opens the preview.

## Build and release

Build both channels from the same checkout, or build either one independently.

```bash
npm run package:vsix
npm run package:vsix -- stable
npm run package:vsix -- beta
```

The command cleans and compiles once, then stages each selected channel and runs `vsce ls --tree` before packaging. It writes `dist/academic-pdf-viewer-<version>.vsix` and `dist/academic-pdf-viewer-<version>-beta.vsix`. The stable package omits the Proposed API declaration, diff contributions and diff webview modules. The Beta keeps the development manifest's diff contributions and sets VSIX pre-release metadata.

For a new release, update the version in `package.json` and `package-lock.json` together with `CHANGELOG.md`. Run the verification checks and package from that commit. To exercise an actual package in the extension-host suite, extract the VSIX and point the runner at its `extension/` directory with `npm run test:extension -- <extracted-extension-directory>`.

Publish the verified stable VSIX to the Marketplace with `npx @vscode/vsce publish --packagePath dist/academic-pdf-viewer-<version>.vsix`. Attach that same file to its GitHub release. Publish the Beta VSIX to a GitHub pre-release.

### Release naming

Use the exact Git tag as the GitHub Release title.

| Channel | Tag and title | Example | GitHub status |
| --- | --- | --- | --- |
| Stable | `vX.Y.Z` | `v1.6.1` | Full release. Mark the newest stable version Latest. |
| Beta | `vX.Y.Z-beta.N` | `v1.6.1-beta.1` | Pre-release. Latest belongs to the newest stable version. |

Use three numeric version components and a lowercase `v` prefix. Start the Beta sequence at `1` for each version and increment it for subsequent Beta releases. Put feature descriptions in the release notes.

Each tag points to the source commit used to build its attached VSIX. Stable and Beta packages built together share that commit. Keep published tags tied to their original commits and use a new tag for a subsequent build. When correcting a title, preserve the release notes, assets, channel and current Latest designation.

### Release notes

Write GitHub Release bodies in English. Begin with the channel and minimum VS Code version supported by the attached package, then use these headings in order.

1. **Changes** contains concise bullets describing the version's changes. A Beta also links to the matching stable release for shared reader changes and describes its PDF comparison features. Include earlier unreleased changes when the release ships them, keeping their version context.
2. **Installation** names the exact attached VSIX and the **Extensions: Install from VSIX...** command. For Beta, include the command to restart VS Code with Proposed API access. Record verified compatibility here when available.
3. **Links** contains the version-specific changelog, comparison with the previous release in the same channel, and applicable guides or related issues. Pin documentation links to the release tag. Label the Marketplace link as installing the latest stable version.

Use this structure for a stable release.

```markdown
Stable release for VS Code <minimum> or later.

## Changes

- Describe a user-visible improvement in this version.

## Installation

Install the attached `academic-pdf-viewer-X.Y.Z.vsix` using **Extensions: Install from VSIX...**.

## Links

- [Changelog](https://github.com/VeriTas-arch/academic-pdf-viewer/blob/vX.Y.Z/CHANGELOG.md)
- [Changes since vA.B.C](https://github.com/VeriTas-arch/academic-pdf-viewer/compare/vA.B.C...vX.Y.Z)
```

For Beta, use the Beta introduction, tag and asset filename, and include this command after instructing the reader to fully quit VS Code.

```powershell
code --enable-proposed-api ovolab-veritas.academic-pdf-viewer --new-window .
```

When updating historical notes, preserve their recorded features, fixes and compatibility evidence. Check installation requirements against the published VSIX. If a release has only source archives, describe that availability. Keep historical context for preview builds that predate the stable/Beta split.

## PDF.js maintenance

PDF.js maintenance is explicit and separate from ordinary builds:

```bash
npm run pdfjs:check
npm run pdfjs:verify
npm run pdfjs:update -- --version x.y.z
```

The official release URL, archive digest and asset exclusions are recorded in [`vendor.json`](../assets/pdfviewer/vendor.json). The extension owns `assets/pdfviewer/lib/pdf.css`.

After verifying the archive, the updater applies the [reader patch](../scripts/pdfjs-reader.patch) to the staged distribution with Git. The patch preserves PDF.js text normalization and matching, and changes when pages are searched. Rendered text runs carry horizontal glyph bounds for mouse selection and search highlights when their glyphs map directly to left-to-right text. The full-document search stream only extracts text. The patch also leaves Ctrl+G and Cmd+G to VS Code so jumping to a page cannot advance the search. During idle cleanup, PDF.js retains the font faces listed by mounted selection layers. Closing the document releases those faces. An incompatible patch stops the update before replacing the installed viewer. `pdfjs:verify` checks the patch offline. Git is a development dependency for these two commands.

## Reader performance

The [desktop benchmarks](reader-performance.md#reproduce) cover opening local PDFs, cross-page jumps, search and repeated link previews. Reports go in the Git-ignored `benchmark/` directory. Generated PDFs and temporary VS Code profiles go in `tmp/reader-performance/`.

### Remote PDF performance

The ordinary reader opens remote disk PDFs of at least 1 MiB using byte ranges. The webview starts with a 64 KiB prefix. The remote extension host serves requests for the open file in binary messages of up to 512 KiB, with up to four reads in flight. Search can read ahead within one 512 KiB window. The local reader, virtual file systems and PDF diffs use the buffered path.

Use VS Code 1.134 or later and a real Remote SSH workspace for manual acceptance. Compare first visible page, bytes sent before it renders, jump latency, search, and memory against the previous build on the same connection. The Webview Performance panel shows `Academic PDF Viewer: first page` from the start of processing a document load through its first render. Viewer and extension host errors are logged in their respective developer consoles. Try `main.pdf` and a large image-heavy PDF. Verify that reloading after a rebuild preserves the view and rapid reloads cancel superseded reads. The independent viewer suite exercises partial loading, read-only form values and replacement of a stalled load.

See [AGENTS.md](../AGENTS.md) for repository boundaries, the verification matrix, and PDF.js update requirements.

[Back to README](../README.md)
