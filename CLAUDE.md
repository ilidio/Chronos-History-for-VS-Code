# CLAUDE.md

Instructions for Claude when working in this repository.

## Project

**Chronos History** — a VS Code extension (`chronos-history`, v4.4.0) that provides a comprehensive local + Git history tracking system, enhanced with Google Gemini AI. Snapshots of file changes are captured automatically and browsed through a JetBrains-inspired table UI, graph, heatmap, and timeline views.

- **Language:** TypeScript only.
- **Entry point (runtime):** `./dist/extension.js` (bundled). Source entry: `src/extension.ts`.
- **VS Code engine:** `^1.95.0`.
- **Platform:** Developed on macOS ARM (Apple Silicon).

## Build & Run

| Task | Command |
|------|---------|
| Type-check / compile to `out/` | `npm run compile` |
| Watch compile | `npm run watch` |
| Bundle to `dist/` (esbuild, minified) | `npm run bundle` |
| Watch bundle | `npm run bundle-watch` |
| Package `.vsix` | `npm run bundle` then `vsce package` (or `./package.sh`) |

`vscode:prepublish` runs `npm run bundle`. Always bundle with esbuild for releases — `external:vscode`, CJS, node platform.

## Testing

Two layers, with different reach.

**1. Mock-based suites — the default.** Plain Node scripts against
`test/mock_vscode.js`, no Jest. This is where logic changes are covered.

- **Full suite:** `./test.sh` (compiles first, then runs every suite).
- **Individual suites:** `node test/run_tests.js`, `node test/git_parser_tests.js`,
  `node test/content_anchor_tests.js`, etc.
- **Real git:** `test/git_integration_tests.js` builds a throwaway repository in
  `os.tmpdir()` and mocks only `vscode`, so `git diff`/`git log -L` run for real.
  It is in `./test.sh`.
- **AI tests:** `node test/comprehensive_ai_tests.js` (requires `.gemini.test.json`
  with a real key — do not commit keys).

**2. Real VS Code — `npm run test:integration`.** Launches an actual VS Code via
`@vscode/test-electron` (mocha, inside the extension host) against the workspace in
`test/integration/fixture/`. This is the only place the real API is exercised: what
a language extension's symbol provider really returns, and whether `vscode.diff`
positions the editor when handed a selection. **Not in `./test.sh`** — it needs a
display, so on Linux/CI it must run under `xvfb-run`. VS Code is downloaded on first
run into `.vscode-test/`.

**Rule:** every logic change must come with a test update or a new case in `test/`,
using the existing mocks. Run `./test.sh` before considering a change done. When a
change rests on how the VS Code API behaves rather than on our own logic, add a case
to the integration suite too — a mock written by hand cannot disagree with the
assumption it encodes.

## Architecture

```
src/
  extension.ts          Main entry: activation, command registration, wiring
  historyManager.ts     Central orchestration of snapshot capture
  storage.ts            Read/write snapshots to disk (must stay atomic + error-safe)
  backup.ts             Backup / archive logic (adm-zip)
  timeTravel.ts         Restore / time-travel across snapshots
  types.ts              Shared types
  ai/aiService.ts       All Gemini interactions — centralize AI logic here
  git/gitService.ts     Git command execution (spawns the git CLI)
  git/gitIgnoreService.ts  .gitignore-aware filtering
  historyFilter.ts      Snapshot filtering for a line range (content-anchored)
  utils/rangeMapper.ts  Pure diff/line-range maths shared by the above
  utils/contextResolver.ts  Resolves the enclosing function/class around the cursor
  utils/fileSafety.ts   Path and file-write guards shared by storage and restore
  ai/promptSafety.ts    Diff compaction and secret withholding before any prompt
  trackedBlock.ts       Follows a selected block through edits; restores only it
  experiment.ts         Experiment sessions (start, keep, discard all changes)
  historyActions.ts     What the history views' buttons do, without any view code
  views/                Webview + tree-data providers (graph, heatmap, activity,
                        divergence, deleted files). The history panel and the
                        editor tab share historyHost.ts and one page
resources/webview/      The page scripts and styles the webviews load under CSP
```

Keep separation of concerns: webview/view logic stays decoupled from core extension logic. Snapshot writes in `storage.ts` must be atomic and degrade gracefully on disk errors.

### Git line ranges

`git log -L` resolves line numbers against HEAD, so a range taken from the editor
has to be mapped back first. "Since HEAD" includes edits that were never saved:
`getUncommittedHunks()` diffs the file **on disk**, which is blind to a dirty
buffer, so `mapRangeToHead()` uses `getUncommittedHunksForText()` with
`document.getText()` whenever `document.isDirty`. Getting this wrong is silent —
the user gets a plausible commit list about the wrong lines. Real-git cases are
in `test/git_integration_tests.js` (Tests 8-9 saved, 12-14 unsaved) and the
real-editor case in `test/integration/suite/context_availability.test.js`.

### Lines an older version does not have

When a diff only added the whole range (`isRangeNew()`), the older version has
nothing to map it to, and the nearest lines there belong to something else. The
trail ends there: Git says the lines are not committed yet, and the local walk
marks the newer snapshot as the origin (with an anchor, only if the signature is
not found elsewhere). This also protects Restore Selection, which writes a
version's `relevantRange` back into the file: a wrong range there is not a
misleading row but the wrong code in the user's file. `rangeApproximate` marks
ranges whose height is a guess, and restoring one asks first.

The list does not block the editor, so `TrackedBlock` (`src/trackedBlock.ts`)
follows the selected lines through document changes. If an edit crosses an edge
of the block, or the file comes back different after being closed, the block is
lost and nothing is written. Real-editor cases are in
`test/integration/suite/selection_restore.test.js`.

### What `git log -L` cannot do

`test/git_hard_history_tests.js` builds a history shaped like a real one
(branches, a real merge, a squash merge, a rename, a function extracted into
another file, a cherry-pick, a reindent) and pins three limitations that are
git's, not ours, so that changing them has to be deliberate:

- **`-L` stops where a block changed position.** A move inside the file reads as
  a deletion plus an insertion, so the walk treats the lines as created there
  and everything older is unreachable.
- **Whitespace-only commits count as changes**, and `-w` does not drop them.
- **A block extracted into another file loses its past.** `-L` on the new file
  starts at the commit that created it.

The last one is the part we can do something about, and `getHistoryForSelection`
now does: when the oldest commit it reached shows the range as a pure insertion,
it reports a `truncation`, with the reason distinguishing the two cases.
`block-moved` means the file has older commits, so the block's history cannot
begin there — stated outright. `new-file` means the trail ends with the file
itself, so anything older lived under another path: the command searches by name
**across the repository** (`getHistoryBySymbolAnywhere`), appends what it finds
and says it came from a name search, and stays silent when nothing corroborates
a gap, because a genuinely new file looks exactly the same. A name search cannot
see edits to a block's body, so the message says that too.

Notifications about a result are told, never awaited: the panel is already on
screen, and awaiting one keeps the command pending until someone dismisses a
message they may never look at.

### Storage integrity

The index and the snapshot blobs are separate on disk and can come apart. Three
rules hold:

- **Nothing destructive without a confirmation.** `removeOrphanedEntries()` only
  drops entries whose blob is missing, re-checks each one against disk first, and
  acts only on the reports its caller passes in. The count and the file list go
  to the user before the modal confirmation (`cleanOrphanedHistory` in
  `extension.ts`); diagnostics report the same numbers read-only.
- **"Could not read it" is not "it did not change".** A missing blob makes
  `git diff --no-index` resolve to *no output*, which the range walk would read
  as "this block never changed here". `filterHistoryForRange()` sets those
  versions aside before the walk and returns them as `unreadable`, and the
  command says so instead of claiming the block has no history. Covered in
  `test/integration/suite/context_availability.test.js`, because the premise is
  real git's behaviour, not ours.
- **Missing content is a read-time judgement, never a record.** `getHistoryForFile`
  annotates entries with a transient `contentMissing`; it is never written to
  `index.json`, because the content may be a remount away.
- **Write the index before deleting content, and never swallow a failed index
  write.** `saveIndex()` reports the failure to the user and rethrows; `prune()`
  writes the pruned index first and deletes blobs only once it has landed, so a
  failed write leaves unreferenced blobs (cheap) rather than entries pointing at
  content that is gone (lost history). The write queue must not be left rejected,
  or every later save fails on an error already handled.
- **Changing the storage root copies, it never moves.** `migrateStorage()` verifies
  every file it writes, skips files already at the destination, and leaves the
  source untouched. Both entry points must warn: the `chronos.useSharedStorage`
  command and the `onDidChangeConfiguration` handler for a path edited by hand.

- **Chronos's own files are not history.** The diff commands write throwaway
  files to `<tmpdir>/chronos_diff/` — real `file:` documents, so a scheme check
  does not see them, and outside the workspace, so `isExcluded()` (which matches
  workspace-relative paths) does not either. The folder name lives in
  `src/tempFiles.ts` and nowhere else; `HistoryManager.isTrackable()` rejects
  both non-`file:` schemes and anything under that folder, and
  `saveSnapshot()` refuses a Chronos-internal path independently — such a file
  has no workspace folder, so `getStorageForFile()` would drop its snapshot in
  the root of the shared store, belonging to no project. `findOrphanedEntries()`
  reports those entries with `reason: 'chronos-internal'` even though their
  content is present, judged by path only: a storage folder whose name looks
  like a UUID says nothing about what a snapshot records.

- **Restore never deletes.** A file with no snapshot at the chosen time is left
  alone (baselines are taken on first open and old snapshots expire, so
  "no history then" is not "did not exist then"), and whatever is about to be
  overwritten goes through `preserveContent()` first.
- **An imported index is untrusted input.** `storagePath` must pass
  `isSafeBlobName()` wherever it is used to read or delete, and imported file
  paths must stay inside the workspace.
- **Index mutations and cache reloads run through `exclusive()`, and index
  writes are atomic** (temp file plus rename, safe across windows). It is not
  re-entrant. Imports merge through `mergeSnapshots()`, never by writing
  `index.json` directly.
- **Project views see only their own indices plus the unowned root one**
  (`getVisibleIndexKeys()`), never another project's in a shared store.

Regressions for all of this live in `test/data_loss_tests.js` and
`test/restore_import_tests.js`.

## Dependencies

Check `package.json` before adding libraries. Prefer the existing ones:

- `adm-zip` — archives/backups
- `@google/genai` — Gemini
- `minimatch` — path matching
- `uuid`, `vis-network` — IDs and graph rendering

Use only the public VS Code Extension API — no internal/private APIs.

## AI Integration

All AI logic lives in `src/ai/aiService.ts`. Respect the user's `chronos.ai.*` settings (`apiKey`, `model` default `models/gemini-3-flash-preview`, `language`, and per-feature toggles). Never send API keys or secrets to the model. Diffs go through `compactDiff()` (`src/ai/promptSafety.ts`), which keeps the changed hunks within 4000–10000 chars and withholds credential files. See `agents.md` for the user-facing AI features (summarizer, explainer, commit architect, changelog writer, etc.).

## Conventions

- Follow Conventional Commits for commit messages.
- Don't commit secrets (`.gemini.test.json`, `test_secrets.json`, keys).
- `out/` and `dist/` are build artifacts — don't hand-edit them.

## File Map for Agents

- `README.md` — end-user feature documentation.
- `agents.md` — the *internal* AI features exposed to the end user.
- `GEMINI.md` — instructions for the Gemini CLI agent.
- `CLAUDE.md` — this file, instructions for Claude.
- `CONTRIBUTING.md` / `devel_readme.md` — contributor + dev setup notes.
