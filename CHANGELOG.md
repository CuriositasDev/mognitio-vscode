# Changelog

## 0.3.0 (unreleased)

- Test, run and build a trusted project from the Command Palette with a separately configured Mognitio CLI.
- Review unsaved inputs, pass literal arguments, stop a running operation and confirm output replacement.
- Navigate from verified compiler locations and messages in the result terminal to the exact source range.
- Insert seven Mognitio snippets, including in Restricted Mode. Language server compatibility is unchanged.
- Protect the approved output from confirmation through build completion. Keep input changes detected by the supervisor across launch retries.
- Revoke command approvals for unsafe manifests while preserving editor diagnostics for regular files with extra hard links.
- Keep missing or redirected drafts in the unsaved list, recheck editor aliases before navigating and recognize Auto Save during another save.
- Revoke approvals when a manifest disappears during a read or a different entry follows an incomplete manifest. Keep diagnostic size limits separate from command approval.
- Include project files opened through alternate directory paths. Refuse ambiguous saves and recheck the path before writing.
- Remember the protected paths seen when a workspace folder was added, even if its alias later moves.
- Recognize Auto Save during final validation and preserve input approval across unrelated workspace changes. Stop with a retry message if the source tree keeps changing.
- Stop an approved build if a compiler link detects manifest deletion or a temporary workspace change introduces overlapping sources, even with no editor open.
- Keep an unsaved project entry selected across repeated diagnostic checks. Ignore unrelated manifest changes and recheck protection after folder removal.
- Recheck project and source folder aliases and the full input list before saving. Ask again after external edits and remove auto-saved files from the unsaved list.
- Clear previous arguments and replacement candidates when a project root or entry changes, including changes observed by compiler links or the command supervisor.
- Invalidate approvals and compiler links when a project changes roots, loses its manifest or overlaps another source tree, even if you cancel the picker.
- Account for manifest changes seen during saves, diagnostic checks and input verification, even when the previous entry is restored.
- Verify saved text before accepting a delayed Auto Save notification. Recheck the CLI and output destination before requesting the next save.
- Wait for pending manifest checks before publishing a build. Validate the newly selected output path, report conflicting source folders and keep independent builds running across successive folder removals.
- Recheck compiler links during navigation and reject a replaced source file even when its contents match.
- Keep cancellation responsive during CLI selection and startup. Distinguish confirmed publication from an unknown build result if the supervisor disconnects.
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
