# Changelog

## 0.3.0 (unreleased)

- Use Test, Run and Build from the Command Palette in a trusted project. Select the CLI separately from the language server, pass literal arguments and stop an operation during setup or execution.
- Review unsaved inputs before running a command. Recognize Auto Save, keep missing drafts visible and reject ambiguous or redirected saves, including edits opened through directory aliases.
- Reuse file checks between consecutive saves. Verify the CLI, destination and current inputs before each save request. Ask again after edits, even across retries, and stop if the source tree keeps changing.
- Review added, changed and removed inputs separately from completed saves. Retain changes already seen when a file disappears or a directory moves and the scan must restart.
- Cancelling before launch keeps completed saves. Stop publication after a detected disk change during compilation, even if the original contents return. After an input change or repeated scan interruptions, an unchanged previous build remains eligible for fresh approval.
- Clear argument and replacement history when the project root or entry changes. Invalidate affected operations and links if the manifest becomes unsafe or source folders overlap, even with no editor open.
- Keep the unsaved entry selected during diagnostic checks. Preserve approvals and independent builds across unrelated workspace changes.
- Confirm output replacement for each Build. Remember conflicts with workspace inputs through publication, including temporary moves. Report a late conflict and exclude the published file from future replacement.
- Distinguish confirmed publication from an unknown build result if the command supervisor disconnects.
- Navigate from verified compiler messages in the result terminal to the exact source range. Recheck paths and file identities when following a link.
- Discard stale manifest diagnostics when a save overtakes a report. Continue to support diagnostics for hard-linked manifests while refusing them as command inputs.
- Insert seven Mognitio snippets, including in Restricted Mode. Language server compatibility is unchanged.
- Update minimatch to 11.0.31 in the bundled language client and VSIX packaging tools. Preserve the license notices for its bundled dependencies.

## 0.2.2

- Update the bundled semver library to 7.8.6 for version range parsing.
- Update parse5 to 8.1.1 in the packaging tools. VS Code and language server compatibility remain unchanged.

## 0.2.1

- Update the bundled language client to 12.0.0 and use patched minimatch versions in the extension and packaging tools.
- Keep the minimum VS Code version and supported language server versions unchanged.

## 0.2.0

- Validate formal server identities, editor profile 1 and mandatory capabilities before synchronization or feature registration.
- Preserve migration support for undeclared 0.15.x and 1.0.0 through 1.9.0 minor initial releases. Production builds continue to reject prereleases.
- Advertise and register only protected full semantic tokens, rejecting dynamic capability registration and unregistration without altering active providers.
- Apply the same synchronization, save notifications, ownership, freshness and cancellation guards to project and standalone files.
- Report the connection basis in Output and retain lexical highlighting after a rejected connection.

## 0.1.2

- Send watched-file notifications in session FIFO order while invalidating tokens immediately; coalesce only adjacent duplicate changes still waiting to start.

- Defer semantic token refresh until pending document and watched-file changes are synchronized; suppress requests during disk observation and stop on notification failure.
- Identify conflicting source roots and their overlap reason without repeating unchanged warnings.
- Offer installation documentation and server-path settings from launch failure messages.

- Keep the standalone language server running as documents are added or removed, with exact per-document routing and stale-result rejection during workspace transfers.
- Name sessions omitted by the window budget and explain unsupported environments in the Output channel without repeated warnings.
- Log the verified server version after connection and recover lexical highlighting at the end of an unterminated string's line.

- Accept the formal Mognitio 1.1.0 language server while retaining 0.15.x and 1.0.0 support.
- Continue rejecting unverified versions, prereleases and build-metadata variants in production.
- Reject malformed legacy server versions with a trailing line terminator.
- Preserve exact development-identity checks, editor capabilities and platform requirements.

## 0.1.1

- Accept the formal Mognitio 1.0.0 language server while retaining 0.15.x support.
- Keep exact development-identity checks and reject unverified future versions,
  prereleases and build-metadata variants in production.
- No change to editor capabilities, minimum VS Code, publisher or platform scope.

## 0.1.0

First stable release under the Mognitio publisher (`mognitio.mognitio`).
The GitHub-only preview used `ProjectCuriositas.mognitio`; uninstall that preview
before installing this release so only one language client runs. Future extension
releases use a new extension version independently of the compiler.

Initial Mognitio language support: file association, lexical and semantic
highlighting, diagnostics, and explicit language server restart.

- Compatible language server: formal Mognitio 0.15.x.
- Minimum VS Code: 1.91.0.
- Supported platform: Linux amd64 desktop (Ubuntu 24.04 and 26.04).
- Extension versioning and releases are independent of the language toolchain.

- Reject diagnostics from an older open-document version before conversion and
  immediately before display, retaining the latest receive order per URI.

- Keep manifest diagnostics hidden after a disk-changing save until a new publish;
  restore cached positions only after disk-unchanged discard.

- Order manifest diagnostic conversion against disk observations at receipt,
  preventing a conversion started before save from restoring old positions.

- Preserve in-flight manifest diagnostics across edits that leave disk unchanged,
  while waiting for pending disk observations and rejecting changed generations.

- Establish each manifest notification's first-hash baseline from observations
  after receipt, retaining new saved-content diagnostics while disk state catches up.
