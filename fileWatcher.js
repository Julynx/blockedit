// fileWatcher.js - External File Change Detection
// Watches the directory of a window's open file to detect external changes
// while the document is on screen. Directory-level watching is required
// because saves are atomic renames: the watched file is briefly absent on
// Windows and replaced wholesale on Linux, so a watch on the file itself
// would go stale.
//
// Every own read and write funnels through setWatchTarget, which records the
// sha256 of that content (plus its size and mtime) as the last known disk
// state. Watcher events are debounced, classified against that state, and
// reported to the owning window's renderer.
//
// The module depends only on Node built-ins so it can be exercised by plain
// Node tests. main.js injects the atomic write function and the file size
// cap at startup. Window state objects are duck-typed:
// { watcher, watchedFilePath, watchGeneration, lastDiskHash, lastDiskStat,
//   reportedDeleted, pendingSelfWrites, selfWritesSettled, resolveSelfWrites,
//   externalChangeTimer, window: { isDestroyed(), webContents.send() } }.

const path = require("path");
const crypto = require("crypto");
const fsSync = require("fs");
const fs = require("fs").promises;

// Watcher events are debounced because atomic saves arrive as rename bursts,
// and a report is only retried once before a missing file counts as deleted.
const WATCH_DEBOUNCE_MS = 500;
const EXTERNAL_DELETE_RETRY_DELAY_MS = 250;

// Set once by main.js at startup.
let maxFileBytes = Infinity;
let writeOwnedContent = (targetPath, content) =>
  fs.writeFile(targetPath, content, "utf-8");

/**
 * Classifies the watched file against the last known disk hash. Returns a
 * reportable outcome ({ deleted }) or null when nothing to report.
 */
async function classifyWatchedFileChange(state, generation) {
  // A transient ENOENT happens while atomic saves rename the target through
  // a backup file, so a missing file is retried once before reporting it
  // as deleted.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (generation !== state.watchGeneration) return null;
    if (attempt > 0) {
      await delay(EXTERNAL_DELETE_RETRY_DELAY_MS);
      if (generation !== state.watchGeneration) return null;
    }

    try {
      const fileInfo = await fs.stat(state.watchedFilePath);
      // A stat identical to the one captured with the last hashed content
      // proves the file is unchanged, without re-reading and re-hashing it.
      if (
        state.lastDiskStat &&
        fileInfo.size === state.lastDiskStat.size &&
        fileInfo.mtimeMs === state.lastDiskStat.mtimeMs
      ) {
        return null;
      }
      // Own writes are capped at maxFileBytes, so a larger file can only be
      // external. Its content is reported without being hashed.
      if (fileInfo.size > maxFileBytes) return { deleted: false };

      const content = await fs.readFile(state.watchedFilePath, "utf-8");
      const hash = contentHash(content);
      if (hash === state.lastDiskHash) return null;
      if (generation !== state.watchGeneration) return null;
      state.lastDiskHash = hash;
      // fileInfo may be marginally older than the read content: pairing
      // them only ever causes extra full checks, never a wrong skip.
      state.lastDiskStat = fileInfo;
      return { deleted: false };
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.error("Could not inspect the watched file:", error);
        return null;
      }
    }
  }
  return { deleted: true };
}

/**
 * Evaluates a debounced watcher event: waits for in-flight own writes, then
 * classifies the file and pushes a report to the window that owns it.
 */
async function evaluateExternalChange(state) {
  const generation = state.watchGeneration;
  if (!state.watchedFilePath) return;

  while (state.pendingSelfWrites > 0) {
    await waitForSelfWrites(state);
    if (generation !== state.watchGeneration) return;
  }

  const outcome = await classifyWatchedFileChange(state, generation);
  if (!outcome) {
    // The file exists again with known content after a deletion report:
    // tell the renderer so a stale "deleted" banner can be cleared.
    if (state.reportedDeleted && state.watchedFilePath) {
      state.reportedDeleted = false;
      if (state.window.isDestroyed()) return;
      state.window.webContents.send("file:changed-externally", {
        filePath: state.watchedFilePath,
        deleted: false,
        restored: true,
      });
    }
    return;
  }

  state.reportedDeleted = outcome.deleted;
  if (state.window.isDestroyed()) return;
  state.window.webContents.send("file:changed-externally", {
    filePath: state.watchedFilePath,
    deleted: outcome.deleted,
  });
}

/**
 * Resolves a promise after the given number of milliseconds.
 */
function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Configures the module for its host process. Called once by main.js.
 * @param {Object} config
 * @param {number} config.maxFileBytes - Size cap of own writes; larger
 *   files are external by definition
 * @param {function(string, string): Promise} config.write - The atomic
 *   write function used by writeOwnedFile
 */
function configure({ maxFileBytes: newMaxFileBytes, write }) {
  maxFileBytes = newMaxFileBytes;
  writeOwnedContent = write;
}

/**
 * Hashes file content. Comparing hashes instead of modification dates keeps
 * the detection correct regardless of filesystem timestamp granularity.
 */
function contentHash(content) {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * Compares a watcher-reported filename with the watched file's name the
 * same way the platform compares file names.
 */
function fileNamesMatch(left, right) {
  if (!left || !right) return false;
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

/**
 * Waits until every in-flight write started by this window has finished, so
 * an external-change check never races one of BlockEdit's own saves.
 */
function waitForSelfWrites(state) {
  if (state.pendingSelfWrites === 0) return Promise.resolve();
  if (!state.selfWritesSettled) {
    state.selfWritesSettled = new Promise((resolve) => {
      state.resolveSelfWrites = resolve;
    });
  }
  return state.selfWritesSettled;
}

function resolveSelfWriteWaiters(state) {
  if (state.pendingSelfWrites > 0) return;
  if (state.resolveSelfWrites) {
    state.resolveSelfWrites();
    state.resolveSelfWrites = null;
    state.selfWritesSettled = null;
  }
}

/**
 * Writes the file as BlockEdit's own and tracks the write, so external-change
 * checks can wait for it instead of racing its rename events. Registers the
 * written content as the watch baseline before waiters are resolved, so a
 * parked check never sees the file without its matching baseline. Returns
 * the file's stat right after the write.
 */
async function writeOwnedFile(state, targetPath, content) {
  state.pendingSelfWrites += 1;
  try {
    await writeOwnedContent(targetPath, content);
    const statInfo = await fs.stat(targetPath);
    await setWatchTarget(state, targetPath, content, statInfo);
    return statInfo;
  } finally {
    state.pendingSelfWrites -= 1;
    if (state.pendingSelfWrites === 0) resolveSelfWriteWaiters(state);
  }
}

/**
 * Stops watching and invalidates any in-flight change check for the window.
 */
function stopWatching(state) {
  state.watchGeneration += 1;
  if (state.externalChangeTimer) {
    clearTimeout(state.externalChangeTimer);
    state.externalChangeTimer = null;
  }
  if (state.watcher) {
    state.watcher.close();
    state.watcher = null;
  }
  state.watchedFilePath = null;
  state.lastDiskHash = null;
  state.lastDiskStat = null;
  state.reportedDeleted = false;
}

/**
 * Points the window's watcher at filePath, with the given content recorded
 * as the last content BlockEdit placed on disk or read from it. statInfo,
 * when provided, must have been captured together with that content so a
 * matching later stat proves nothing changed. Every own read and write
 * funnels through here so watcher events can be compared against a known
 * state.
 */
async function setWatchTarget(state, filePath, content, statInfo = null) {
  stopWatching(state);
  if (!filePath) return;

  state.watchedFilePath = filePath;
  state.lastDiskHash = contentHash(content);
  state.lastDiskStat = statInfo;
  try {
    state.watcher = fsSync.watch(
      path.dirname(filePath),
      (_eventType, fileName) => handleWatchEvent(state, fileName),
    );
    state.watcher.on("error", (error) => {
      console.error("File watcher failed:", error);
      stopWatching(state);
    });
  } catch (error) {
    console.error("Could not watch for external file changes:", error);
    stopWatching(state);
  }
}

/**
 * Debounces a watcher event. Only the final file state after the event burst
 * matters, so the first event schedules a single check and the rest are
 * absorbed until it runs.
 */
function handleWatchEvent(state, fileName) {
  if (!state.watchedFilePath) return;
  // Own save helpers (.tmp/.bak) and null filenames are filtered out; events
  // without a name are kept because they may refer to the watched file.
  if (
    fileName &&
    !fileNamesMatch(fileName, path.basename(state.watchedFilePath))
  ) {
    return;
  }
  if (state.externalChangeTimer) return;

  state.externalChangeTimer = setTimeout(() => {
    state.externalChangeTimer = null;
    evaluateExternalChange(state).catch((error) =>
      console.error("External change check failed:", error),
    );
  }, WATCH_DEBOUNCE_MS);
}

module.exports = {
  configure,
  contentHash,
  fileNamesMatch,
  writeOwnedFile,
  stopWatching,
  setWatchTarget,
  WATCH_DEBOUNCE_MS,
};
