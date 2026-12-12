# Development

Use Node.js 24.x. Run the checks for your change in the [verification matrix](../AGENTS.md#verification-matrix).

```bash
npm install
npm run check
npm test
npm run test:viewer
npm run test:extension
```

Run these tests independently of the normal build and VSIX prepublish path. `test:viewer` opens the bundled PDF.js viewer in Microsoft Edge by default. To use another Chromium browser, set `PLAYWRIGHT_BROWSER_EXECUTABLE` to its executable. If the whole suite times out, save the individual timings and rerun it alone. Report any timeout alongside the rerun result.

`test:extension` launches an isolated VS Code 1.150.0 extension host. It checks that PDFs open in Academic PDF Viewer by default and that the built-in PDF preview can still be selected explicitly. Set `VSCODE_EXECUTABLE` to a local VS Code executable to run against another version. Versions without the built-in preview skip only the explicit preview check.

The extension-host runner pins its VS Code version in `test/extensionHost/run.mjs` and reuses the downloaded installation in `.vscode-test/`. Each run creates separate user-data and extensions directories under `.vscode-test/runs/run-*`, with AI features, Claude/Codex providers, automatic updates, and telemetry disabled. Before removing successful run data, the runner checks for agent SDK download attempts and cached SDK files; either makes the run fail.

The most recent failed run is retained at `.vscode-test/runs/last-failed/`, including its settings and logs. A later failure replaces it; successful runs leave it available for diagnosis. Forced termination can leave a `run-*` directory behind. After the corresponding test instance has exited, obsolete run directories and older VS Code installations can be removed. Keep the installation matching the runner's pinned version to avoid downloading it again. These settings and cleanup rules apply to `npm run test:extension`, not the F5 development host.

## Manual checks

On a fresh checkout, create an empty `manual-tests/` directory in the repository root. The maintainer's fixtures live in a separate local Git repository. You can also open your own folder in the Extension Development Host.

Select **Run Extension** and press <kbd>F5</kbd>. The [launch configuration](../.vscode/launch.json) compiles the extension and enables `customEditorDiffs`. The [development workspace](../.vscode/manual-tests.code-workspace) opens `manual-tests/` with the SyncTeX bridge enabled.

- **Reading.** Open [viewer-smoke.pdf](../test/fixtures/viewer-smoke.pdf) from the extension repository.
- **SyncTeX.** In a trusted workspace, [compile a local TeX document and check both directions](synctex.md#built-in-bridge). Use `synctex/fixture.tex` if available. If you open a different workspace, enable the bridge there.

For PDF comparisons, open a Git folder with a tracked PDF and check both paths. Record the VS Code version and whether you tested a development build or an extracted VSIX.

- **Source Control.** With `git.openDiffOnClick` enabled, check unstaged and staged modifications, added files, and deletions. [Git can open a single revision](user-guide.md#compare-pdf-revisions-in-beta) for additions and deletions.
- **Explicit comparison.** Use `vscode.diff` with two Git URIs, one pointing to a revision where the path is absent. Test each side as the missing revision. Check the missing-file message and full-page highlights on the existing side. A zero-byte file should show a load error.

To check citation hover after an editor switch, open a linked PDF in the built-in **PDF Preview** and choose **Reopen Editor With… → Academic PDF Viewer**. Without clicking the page, try both hovering over a citation before pressing Ctrl and holding Ctrl before moving onto it. Release Ctrl over the citation to dismiss the preview, then repeat and move into the excerpt before releasing Ctrl to select and copy text.

With the PDF still open, set `academicPdfViewer.linkPreview.trigger` to `hover`. Pause over a citation, press Esc to dismiss the preview, then leave and re-enter the link to reopen it. Switch to `shift` and verify that holding Shift over the same link opens the preview.

## Documentation

Write repository documentation and release notes in English. Use the UI's exact command names, setting keys and defaults. Check them against [package.json](../package.json) and the build that exposes them.

- Keep the [README](../README.md) focused on first use, the difference between Stable and Beta, and links to details. It also appears on the Marketplace. Use HTTPS URLs for images, descriptive alt text and GitHub-hosted screenshots.
- Keep settings, shortcuts and troubleshooting in the [user guide](user-guide.md), integration details in the [SyncTeX guide](synctex.md) and measured results with their environment in [reader performance](reader-performance.md).
- Check relative links and heading anchors in the repository. Inspect the packaged README and changelog too. `vsce` rewrites relative Markdown links to GitHub, while `docs/` is excluded from the VSIX.

To check formatting with the repository's [Markdown rules](../.markdownlint.json), run `npx markdownlint-cli2@0.18.1 "AGENTS.md" "README.md" "CHANGELOG.md" "docs/*.md"`.

## Build and release

### Changelog

For a new version, update `package.json`, the top-level and root package versions in `package-lock.json`, and [CHANGELOG.md](../CHANGELOG.md) together. Keep published entries intact.

- Put the newest entry first. Use `## [X.Y.Z] - YYYY-MM-DD` with the date of the entry. The brackets are plain text. A changelog entry can precede publication or ship with a later release.
- Use the applicable third-level headings in this order — **Added**, **Changed**, **Deprecated**, **Removed**, **Fixed**, **Security**. Start each bullet with a verb and describe one user-visible change. Include the setting or command users need.
- Share one entry for the same Stable and Beta version. Start comparison-only bullets with `In Beta,` and identify changes specific to a later Beta by its tag.

### Verify the packages

Run the applicable checks and inspect `npx @vscode/vsce ls --tree` before packaging. Build from the release commit. The first command builds both channels. The other commands build one channel each.

```bash
npm run package:vsix
npm run package:vsix -- stable
npm run package:vsix -- beta
```

The [packaging script](../scripts/packageVsix.mts) stages each channel separately after a clean build and runs `vsce ls --tree` on each stage. Inspect each resulting archive in `dist/`.

| VSIX | `extension/package.json` and webview files | `extension.vsixmanifest` |
| --- | --- | --- |
| `academic-pdf-viewer-X.Y.Z.vsix` | No API proposals, diff contributions or `assets/academic/pdfDiff*` files | No pre-release flag |
| `academic-pdf-viewer-X.Y.Z-beta.vsix` | Includes `customEditorDiffs`, diff contributions and webview modules | Pre-release flag enabled |

Check the extension ID, version, minimum VS Code version and packaged documentation. Extract each VSIX separately and run `npm run test:extension -- <path-to-extracted-extension-directory>` against its `extension/` folder. Record the filename, SHA-256 and source commit for each tag. Later Beta builds of the same version reuse the local filename.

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

1. **Changes** describes specific improvements or fixes in concise bullets. A Beta describes its PDF comparison features and links to the matching stable release for shared reader changes. Include earlier unreleased changes when the release ships them, keeping their version context. For example, [v1.6.0](https://github.com/VeriTas-arch/academic-pdf-viewer/releases/tag/v1.6.0) shipped the changes recorded under 1.5.0.
2. **Installation** names the exact attached VSIX and the **Extensions: Install from VSIX...** command. For Beta, include the command to restart VS Code with Proposed API access. When reporting compatibility, identify the build, platform, VS Code version and workflows tested.
3. **Links** includes the changelog and relevant guides pinned to the release tag. Check that the version entry and linked sections exist there. Compare with the previous published tag in the same channel, omitting the comparison for the first release. Include related issues where useful. Label the Marketplace link as installing the latest stable version.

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
- [Install the latest stable version from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=ovolab-veritas.academic-pdf-viewer)
```

For Beta, start with `Beta release for VS Code <minimum> or later.` Use the Beta tag and filename, link to the matching Stable release, and explain how to [switch builds](user-guide.md#install-the-beta). Ask the reader to fully quit VS Code before running the following command.

```powershell
code --enable-proposed-api ovolab-veritas.academic-pdf-viewer --new-window .
```

When updating historical notes, preserve their recorded features, fixes and compatibility evidence. Check installation requirements against the published VSIX. If a release has only source archives, describe that availability. Keep historical context for preview builds that predate the stable/Beta split.

### Publish and verify

1. Publish the verified Stable VSIX with `npx @vscode/vsce publish --packagePath dist/academic-pdf-viewer-X.Y.Z.vsix`. Attach the same file to its GitHub release. Publish Beta only as a GitHub pre-release.
2. Check the remote tag targets, release titles, Latest and pre-release flags, rendered notes and attachment names. Match the GitHub asset SHA-256 values to the verified files.
3. Download the exact Stable version from the Marketplace and compare its SHA-256 with the Stable VSIX. Check the public listing separately. If the page still displays an older version, report the download result and the displayed version separately.

## PDF.js maintenance

Use the [vendor script](../scripts/pdfjsVendor.mts) separately from ordinary builds. Only the update command changes the bundled files.

| Command | Purpose | Requirements |
| --- | --- | --- |
| `npm run pdfjs:check` | Compare the installed version with the latest official release | GitHub access |
| `npm run pdfjs:verify` | Verify the installed files, versions and reader patch offline | Git |
| `npm run pdfjs:update -- --version x.y.z` | Download, verify and stage the requested distribution | GitHub access, Git and a `tar` executable that can extract ZIP files |

If GitHub omits the archive digest, supply an independently verified SHA-256 with `--sha256 <digest>`. If an update fails during staging, the script prints the retained `assets/pdfviewer/.pdfjs-update-*` path for inspection. After an update, follow the [PDF.js verification checklist](../AGENTS.md#pdfjs-vendoring).

The official release URL, archive digest and asset exclusions are recorded in [`vendor.json`](../assets/pdfviewer/vendor.json). The extension owns `assets/pdfviewer/lib/pdf.css`.

After verifying the archive, the updater applies the [reader patch](../scripts/pdfjs-reader.patch) to the staged distribution with Git. The patch preserves PDF.js text normalization and matching, and changes when pages are searched. Rendered text runs carry horizontal glyph bounds for mouse selection and search highlights when their glyphs map directly to left-to-right text. The full-document search stream only extracts text. The patch also leaves Ctrl+G and Cmd+G to VS Code so jumping to a page cannot advance the search. During idle cleanup, PDF.js retains the font faces listed by mounted selection layers. Closing the document releases those faces. An incompatible patch stops the update before replacing the installed viewer.

## Reader performance

The [desktop benchmarks](reader-performance.md#reproduce) cover opening local PDFs, cross-page jumps, search and repeated link previews. Reports go in the Git-ignored `benchmark/` directory. Generated PDFs and temporary VS Code profiles go in `tmp/reader-performance/`.

### Remote PDF performance

The ordinary reader uses byte ranges for PDFs of at least 1 MiB when the extension runs on a remote workspace host and receives a `file:` URI. Local files, smaller PDFs, direct `vscode-remote:` and other virtual URIs, Git revisions and PDF diffs use buffered reads.

The webview starts with a 64 KiB prefix. The remote extension host serves requests for the open file in binary messages of up to 512 KiB, with up to four reads in flight. Search can read ahead within one 512 KiB window.

Use VS Code 1.134 or later and a real Remote SSH workspace for manual acceptance. Compare first visible page, bytes sent before it renders, jump latency, search, and memory against the previous build on the same connection. The Webview Performance panel shows `Academic PDF Viewer: first page` from the start of processing a document load through its first render. Viewer and extension host errors are logged in their respective developer consoles. Try `main.pdf` and a large image-heavy PDF. Verify that reloading after a rebuild preserves the view and rapid reloads cancel superseded reads. The independent viewer suite exercises partial loading, read-only form values and replacement of a stalled load.

See [AGENTS.md](../AGENTS.md) for repository boundaries, the verification matrix, and PDF.js update requirements.

[Back to README](../README.md)
