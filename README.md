# Mognitio for Visual Studio Code

Open-source language support for Mognitio, maintained independently of the
compiler and language server.

## Compatibility

| Extension | Mognitio language server | VS Code | Platform |
|---|---|---|---|
| 0.2.0–0.3.0 | Stable servers declaring editor profile 1, plus the legacy releases below | 1.91.0 or later | Linux amd64 desktop; Ubuntu 24.04 and 26.04 |
| 0.1.2 | 0.15.x formal releases, 1.0.0 and 1.1.0 | 1.91.0 or later | Linux amd64 desktop; Ubuntu 24.04 and 26.04 |

Extension versions and language versions are independent. The connection
policy checks the exact server identity, editor profile declaration and required
UTF-16, full synchronization, save and full semantic-token capabilities before
sending documents. Invalid declarations never fall back to legacy compatibility.
For servers without a declaration, versions 0.2.0 and later accept stable 0.15.x and 1.n.0
releases for n from 0 to 9. If you use 0.1.2 with a newer server, update
the extension to 0.2.0 or later first.
Prereleases and build-metadata variants are rejected by the distributed extension.

The extension requests full semantic tokens only. It declines dynamic feature
registration and unregistration. A future stable server that meets the same
profile can connect without a version-specific extension update.
Bundled lexical highlighting, comments, brackets, quotes and file associations
remain tied to the installed extension and may need a separate update when
language syntax changes.

Remote-SSH, WSL, web, and virtual workspaces are not supported in this version.
The table above describes connection policy.
See release notes for exact tested extension/server/OS combinations and artifacts.

## Features

- Associate .mgn files with Mognitio.
- Lexical highlighting, comments, brackets, and language configuration.
- Semantic highlighting and Problems from the shared Mognitio language server.
- Unsaved source analysis, dependency refresh, and multiple project folders.
- Syntax diagnostics for standalone saved files.

The extension does not bundle or download a compiler. Install a compatible
Mognitio toolchain separately. Make mognitio-lsp available on PATH, or set
mognitio.serverPath to its absolute executable path in User settings.
Workspace settings cannot select an executable.

Install **Mognitio** by the **Mognitio** publisher (`mognitio.mognitio`) from the
[Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=mognitio.mognitio),
or install the exact VSIX from [GitHub Releases](https://github.com/ProjectCuriositas/mognitio-vscode/releases)
with **Extensions: Install from VSIX**.

The GitHub-only preview used the separate ID `ProjectCuriositas.mognitio`.
Uninstall that preview before installing the stable extension; it is not an
in-place Marketplace upgrade. Stable extension versions evolve independently
of compiler versions. Release assets and their checksums are immutable.

Open a project folder containing mognitio.toml and src/. Semantic analysis
requires workspace trust. Restricted Mode retains lexical highlighting and static snippets.
At most four language server sessions run per window, including a shared
standalone-file session. Overlapping source roots are rejected.
The server checks source files without running project entry points or tests.

Use **Mognitio: Restart Language Server** after resolving launch or server
failures. Details appear in the **Mognitio** Output channel.
VS Code's editor.semanticHighlighting.enabled setting controls semantic
highlighting independently of diagnostics.

## Project commands

In 0.3.0, open a **trusted local project folder** with `mognitio.toml` at
its root. Install the official Linux amd64 distribution of **Mognitio 1.9.0,
2.0.0 or 2.0.1**. Set `mognitio.cliPath` in User settings to the absolute path
of `mgn`, or leave it empty to search PATH. The extension skips relative PATH
entries and workspace tools during this search. An invalid explicit path stops
the command. Use the distribution's `bin/mgn` if a wrapper is unrecognized.

Choose one command in the Command Palette and confirm the folder and tools.
Commands work without a language server. If the server and CLI versions differ,
editor diagnostics and CLI results may differ.

| Command | What happens |
|---|---|
| **Mognitio: Test Project** | Runs the project's tests and shows their report and exit code. |
| **Mognitio: Run Project** | Runs the application with one literal argument per entry. Use **Add empty string** for an empty argument. Type input in the result terminal, press Enter to send a line or Ctrl+D to close input. |
| **Mognitio: Build Project** | Creates an executable at a chosen absolute path in an existing directory. Start it separately when ready. |

Before running, review the unsaved manifest and source documents in the selected
project. VS Code saves can include edits made during a save. If the extension
detects a change, it stops before saving more files or running the command and
asks you to review the inputs again. The prompt lists changes separately from
completed saves. A file can appear under both **Saved** and **Modified** if
another edit followed Auto Save. Continuing uses the files on disk after any
remaining saves. Cancelling leaves completed saves in place.

Each operation has its own terminal. Read the output and exit code together,
since an application can return a nonzero exit code itself. Use the progress
notification, Ctrl+C or close the terminal to stop the operation. You can work
in another independent project at the same time.

To inspect a compile error, **Ctrl+click** the location or message under
**Mognitio compiler locations** using the terminal's link modifier. The editor
selects the verified source range. If inputs have changed, run the command
again. Ordinary terminal links still follow your VS Code settings. For some
failed runs the extension checks the diagnostic by compiling a private copy
of the inputs. This never runs the application a second time.

Build protects open projects' source trees and manifests. Choose a new output
name or explicitly approve a single replacement of an unchanged output from
this project. An external writer can still change a replacement target after
the last check. Choose another path when sharing a destination. Previous
arguments and output candidates are held in memory for the current project
entry and cleared on reload.

Commands use the system Python 3 supplied with supported Ubuntu releases.
They need a private user runtime directory and temporary space that allows
execution. For each command the extension verifies a private copy of the
selected toolchain and keeps that version fixed for the operation.

## Snippets

Use **Snippets: Insert Snippet** in a Mognitio file, or type `mgn-main`,
`mgn-fn0`, `mgn-fn1`, `mgn-fn2`, `mgn-product`, `mgn-sum` or `mgn-test`.
Use Tab to move through fields. The function snippets mirror parameter and
return types. Snippets work in Restricted Mode and require no installed tools.

## Development

Run npm ci, npm run check, npm test, and npm run package.

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution, validation, independent
versioning, and release rules. See [CHANGELOG.md](CHANGELOG.md) for extension
changes and [LICENSE](LICENSE) for the MIT license.
