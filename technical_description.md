# BlockEdit - Technical Description

A block-based Markdown editor for Windows and Linux, built with Electron.

## Running and building

| Command | Purpose |
|---|---|
| `npm start` | Run the app in development (opens DevTools) |
| `npm test` | Run the fileWatcher integration tests |
| `node tests/e2e.externalChanges.js` | Live end-to-end test driving the real app (writes screenshots to `tests/screenshots/`) |
| `node tests/e2e.frontmatter.js` | Live end-to-end test for frontmatter and exclusive overlays |
| `node tests/e2e.toolbarUndo.js` | Live end-to-end test for undo/redo on toolbar actions |
| `node tests/e2e.pinning.js` | Live end-to-end test for pinned frontmatter during multi-block drag |
| `npm run pack` | Package without an installer |
| `npm run dist` | Build the Windows NSIS installer |
| `npm run dist:linux` | Build the Linux AppImage |

## Architecture

Electron with a sandboxed renderer. `main.js` (Node) owns all file system
access; the renderer talks to it only through the IPC surface exposed in
`preload.js` as `window.api`. One window per file: `openFileInWindow` focuses
the window that already has the file instead of opening a second one, and a
single-instance lock funnels extra launches into `second-instance`.

Window state lives in `windowStates`, a `Map` keyed by `webContents.id`, so
every IPC handler can resolve which window a request came from.

External-change detection lives in its own module, `fileWatcher.js` (plain
Node, no Electron dependency, testable directly; see `tests/`), which
`main.js` configures with the atomic write function and the file size cap.

## Dependencies

- Runtime: `diff`, `dompurify`, `highlight.js`, `marked`, `prettier` (loaded
  lazily in main for formatting).
- All renderer libraries are loaded from local `node_modules` by
  `renderer/index.html` (no CDN).

## Renderer modules (dependency order in index.html)

| File | Responsibility |
|---|---|
| `utils.js` | Shared helpers, promise queue factory |
| `icons.js` | `IconLoader`: caches and injects local SVG icons |
| `markdownConverter.js` | Markdown to sanitized HTML |
| `frontmatter.js` | Leading YAML frontmatter extraction and plain code block rendering |
| `popup.js` | Generic anchored popup used by toolbar menus; coordinates exclusive overlays |
| `toast.js` | Non-blocking banner (currently the external-change notice) |
| `markdownEditing.js` | Markdown input rules inside block textareas |
| `toolbar.js` | Block formatting toolbar |
| `blockManager.js` | Block lifecycle: create, edit, render, reorder; full document state in memory (`serialize()` / `deserialize()`) |
| `selectionManager.js` | Margin drag selection and its context menu |
| `searchManager.js` | Document search and match navigation |
| `tocManager.js` | Table of contents panel |
| `historyManager.js` | Committed undo/redo history (base snapshot + char diffs), restore guards |
| `fileManager.js` | File open/save/new, dirty state, save-status UI, commit-time persistence queue, external-change handling |
| `app.js` | Entry point: wiring, theme, zoom, shortcuts |

Document events: `editor-document-replaced` (whole document swapped),
`editor-search-clear`, `editor-status` (header status text).

## Persistence model

Every committed block change enters a serialized persistence queue in
`FileManager` and is written to disk automatically (autosave), not only on
Ctrl+S. Writes go through `writeFileAtomically` in main: write to a
`.{name}.{pid}-{time}-{rand}.tmp` sibling, fsync, then rename over the target.
On Windows, which cannot rename-over-existing, the target is renamed to a
`.bak` first and restored if the second rename fails. Files are capped at
64 MB (`MAX_FILE_BYTES`).

## External file-change detection

The watcher lives in `fileWatcher.js`; `main.js` funnels every own read and
write through it:

1. **Target.** `setWatchTarget(state, filePath, content, statInfo)` is called
   after every successful own read (`readFile`) and write (`writeOwnedFile`).
   It records the sha256 of that content as `lastDiskHash` plus the size and
   mtime captured with it (`lastDiskStat`), and watches the file's
   *directory* with `fs.watch`. Directory watching is required: atomic saves
   rename the target (briefly absent on Windows, replaced inode on Linux),
   so a watch on the file itself would go stale. Filenames reported by the
   watcher are compared case-insensitively on Windows.
2. **Event handling.** `handleWatchEvent` filters by basename (drops own
   `.tmp`/`.bak` companions and null filenames) and schedules a single
   debounced check (`WATCH_DEBOUNCE_MS` = 500 ms) per event burst.
3. **Classification.** `evaluateExternalChange` first waits until
   `pendingSelfWrites === 0` (in-flight own writes tracked by
   `writeOwnedFile`), then `classifyWatchedFileChange` runs. A stat equal to
   `lastDiskStat` short-circuits to "unchanged" without re-reading; the file
   is otherwise read and hashed. Hash equal to `lastDiskHash` means the
   write was ours (or a no-op) and nothing is reported; a different hash
   reports an external change and updates the baseline. Files over the size
   cap are reported without hashing (own writes cannot exceed it). A missing
   file is retried once (`EXTERNAL_DELETE_RETRY_DELAY_MS` = 250 ms, because
   atomic saves pass through a transient absent state) and then reported as
   deleted. A `watchGeneration` counter invalidates in-flight checks when
   the watch target changes or the window closes.
4. **Report.** Main pushes `file:changed-externally` `{ filePath, deleted }`
   to the owning window only. After a deletion report, a later check that
   finds the file back with known content sends a `{ restored: true }` hint
   so a stale "deleted" banner is cleared.

Renderer side (`fileManager.js`): `onFileChangedExternally` events show the
`Toast` banner ("Reload" / "Overwrite"; "Restore" for deletions). While the
banner is visible, `suppressPersistence` skips the disk-write phase of
queued autosave steps so the external version is not clobbered while the
user decides — but undo checkpoints keep being recorded, and the pause ends
after `AUTOSAVE_PAUSE_MS` (30 s) so a long editing session is never left
without crash protection.

- **Reload** (`reloadFromDisk`): drains the queue, re-reads the file via
  `openFilePath`, adopts it through the shared `_adoptLoadedFile` path
  (history reset, so the discarded content cannot be undone back).
  Persistence resumes only after the read and a final drain, so no stale
  write can land between them.
- **Overwrite** (`saveFile`): persists the on-screen content, including
  uncommitted block edits; also dismisses the banner. Any explicit save
  (Ctrl+S included) acts as Overwrite this way.
- The banner stays until acted on or dismissed; new events replace it in
  place. Opening or creating another file clears it.

If a document adoption fails after a successful read (a `deserialize`
error), `_restoreWatchState` re-points the watcher at the document actually
on screen via the `file:rewatch` IPC and re-marks the document dirty. Main
accepts `file:rewatch` only for paths the user previously opened or saved in
that window (`approvedPaths`), so the renderer cannot whitelist a new write
target. A file may also only be opened in one window: the `file:open`
dialog handler focuses the window that already has the file instead of
reading it again.

## Security notes

- Renderer is sandboxed with `contextIsolation`, no `nodeIntegration`; all
  privileged operations are validated in main (path approval, link
  protocol and containment checks, file size caps).
- Save approval: the renderer may only write to a path main has approved.
  `file:rewatch` can re-point the watcher at previously approved paths only
  (`approvedPaths`), so it cannot turn an unapproved path into a write
  target.
- Local links are restricted to image extensions inside the document folder
  (`link:open-local`); external links must be HTTPS (`link:open-external`).
- Path comparisons (`pathsMatch`) fold filename case on Windows, where file
  names are case-insensitive.
