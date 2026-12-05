// Integration tests for fileWatcher.js against the real filesystem.
// Run with: node tests/fileWatcher.test.js
// Own saves are driven through the same atomic write dance the app uses
// (write temp, rename target away, rename temp over target, remove backup)
// so the tests exercise the exact event bursts the app produces.

const fsSync = require("fs");
const fs = require("fs").promises;
const path = require("path");
const os = require("os");

const fileWatcher = require("../fileWatcher");

const WATCH_DEBOUNCE_MS = fileWatcher.WATCH_DEBOUNCE_MS;
const SETTLE_MS = WATCH_DEBOUNCE_MS + 400;

let passed = 0;
let failed = 0;
const failures = [];
const activeStates = [];

function check(name, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ok - ${name}`);
  } else {
    failed++;
    failures.push(name);
    console.error(`  FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Creates a duck-typed watcher state whose reports are collected instead of
 * being sent to an Electron window.
 */
function createState() {
  const reports = [];
  const state = {
    reports,
    window: {
      isDestroyed: () => false,
      webContents: {
        send: (_channel, payload) => reports.push(payload),
      },
    },
    watcher: null,
    watchedFilePath: null,
    watchGeneration: 0,
    lastDiskHash: null,
    lastDiskStat: null,
    reportedDeleted: false,
    pendingSelfWrites: 0,
    selfWritesSettled: null,
    resolveSelfWrites: null,
    externalChangeTimer: null,
  };
  activeStates.push(state);
  return state;
}

/**
 * Injects a write function shaped like the app's writeFileAtomically on
 * Windows: atomic rename with the backup dance when rename-over fails.
 */
function useAtomicWrite() {
  fileWatcher.configure({
    maxFileBytes: 64 * 1024 * 1024,
    write: (targetPath, content) =>
      Promise.resolve().then(async () => {
        const directory = path.dirname(targetPath);
        const fileName = path.basename(targetPath);
        const temporaryPath = path.join(directory, `.${fileName}.test.tmp`);
        const backupPath = path.join(directory, `.${fileName}.test.bak`);
        await fs.writeFile(temporaryPath, content, "utf-8");
        try {
          await fs.rename(temporaryPath, targetPath);
        } catch {
          await fs.rename(targetPath, backupPath);
          await fs.rename(temporaryPath, targetPath);
          await fs.rm(backupPath, { force: true });
        }
      }),
  });
}

/**
 * Performs an own save exactly the way main.js does: writeOwnedFile writes,
 * registers the baseline, and resolves any parked checks afterwards.
 */
async function ownSave(state, filePath, content) {
  await fileWatcher.writeOwnedFile(state, filePath, content);
}

async function testOwnSavesAreSilent(dir) {
  console.log("own saves produce no report");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  useAtomicWrite();
  await fs.writeFile(filePath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, filePath, "v1");

  await ownSave(state, filePath, "v2");
  await sleep(SETTLE_MS);
  check("no report after own atomic save", state.reports.length === 0);
  check(
    "baseline registered the new content",
    state.lastDiskHash === fileWatcher.contentHash("v2"),
  );

  await ownSave(state, filePath, "v2");
  await sleep(SETTLE_MS);
  check("no report after repeat own save", state.reports.length === 0);
}

async function testExternalChangeIsReported(dir) {
  console.log("external change is reported");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  await fs.writeFile(filePath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, filePath, "v1");

  await fs.writeFile(filePath, "external version", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "one report for external change",
    state.reports.length === 1,
    JSON.stringify(state.reports),
  );
  check("report says not deleted", state.reports[0]?.deleted === false);
  check(
    "report carries the file path",
    state.reports[0]?.filePath === filePath,
  );
}

async function testWrongCasingStillDetects(dir) {
  console.log("casing mismatch still detects external changes (win32)");
  if (process.platform !== "win32") return;
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  await fs.writeFile(filePath, "v1", "utf-8");
  // Watch under different casing than the on-disk name, as happens when a
  // user opens the file via a differently-cased command line path.
  const upperCased = path.join(dir, "DOC.MD");
  await fileWatcher.setWatchTarget(state, upperCased, "v1");

  await fs.writeFile(filePath, "external version", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "external change reported despite casing mismatch",
    state.reports.length === 1,
    JSON.stringify(state.reports),
  );
}

async function testDeletionAndRestore(dir) {
  console.log("deletion reports deleted, recreation reports restored");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  await fs.writeFile(filePath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, filePath, "v1");

  await fs.rm(filePath);
  await sleep(SETTLE_MS);
  check(
    "deletion reported",
    state.reports.length === 1 && state.reports[0].deleted === true,
    JSON.stringify(state.reports),
  );

  // Recreate with the same content: the module sends a restored hint and
  // nothing else.
  await fs.writeFile(filePath, "v1", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "restore hint sent",
    state.reports.length === 2 &&
      state.reports[1].restored === true &&
      state.reports[1].deleted === false,
    JSON.stringify(state.reports),
  );

  // Recreate with different content instead: reported as an external change.
  await fs.writeFile(filePath, "v1", "utf-8");
  await sleep(SETTLE_MS);
  await fs.writeFile(filePath, "recreated differently", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "different content reported as external change",
    state.reports.length === 3 && state.reports[2].deleted === false,
    JSON.stringify(state.reports),
  );
}

async function testStatShortCircuit(dir) {
  console.log("identical stat short-circuits without a report");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  const original = "0123456789";
  await fs.writeFile(filePath, original, "utf-8");
  // Whole-millisecond timestamps so utimes can reproduce the exact value.
  const recordedMs = Math.floor((await fs.stat(filePath)).mtimeMs);
  const statInfo = { size: Buffer.byteLength(original), mtimeMs: recordedMs };
  await fileWatcher.setWatchTarget(state, filePath, original, statInfo);

  // Same size, mtime forced back to the recorded value, different content:
  // only the stat-primed check may ignore this.
  await fs.writeFile(filePath, "012345678a", "utf-8");
  await fs.utimes(filePath, new Date(recordedMs), new Date(recordedMs));
  await sleep(SETTLE_MS);
  check("matching stat skips the check", state.reports.length === 0);

  // A real change (different mtime) is still reported.
  await fs.writeFile(filePath, "external version", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "real change after a skip is still reported",
    state.reports.length === 1 && state.reports[0].deleted === false,
    JSON.stringify(state.reports),
  );
}

async function testInFlightWriteDeferral(dir) {
  console.log("checks wait for in-flight own writes");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  useAtomicWrite();
  await fs.writeFile(filePath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, filePath, "v1");

  // Pretend an own write is in flight while an external write lands, so the
  // check must wait instead of hashing the half-written state.
  state.pendingSelfWrites = 1;
  await fs.writeFile(filePath, "external version", "utf-8");
  await sleep(SETTLE_MS);
  check("no report while an own write is pending", state.reports.length === 0);
  check("check is parked waiting", Boolean(state.resolveSelfWrites));

  // A real own save runs while the fake write is still counted in flight;
  // writeOwnedFile registers the new baseline before releasing waiters,
  // exactly as main.js relies on.
  await ownSave(state, filePath, "own finished version");

  // The fake in-flight write "completes": the counter drops to zero and any
  // parked checks are released.
  state.pendingSelfWrites = 0;
  if (state.resolveSelfWrites) {
    state.resolveSelfWrites();
    state.resolveSelfWrites = null;
    state.selfWritesSettled = null;
  }

  await sleep(SETTLE_MS);
  check(
    "no false report once the own write finished",
    state.reports.length === 0,
    JSON.stringify(state.reports),
  );

  // A subsequent external change is still detected normally.
  await fs.writeFile(filePath, "external again", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "later external change reported",
    state.reports.length === 1 && state.reports[0].deleted === false,
    JSON.stringify(state.reports),
  );
}

async function testStopInvalidatesInFlightChecks(dir) {
  console.log("retargeting invalidates in-flight checks");
  const firstPath = path.join(dir, "first.md");
  const secondPath = path.join(dir, "second.md");
  const state = createState();
  await fs.writeFile(firstPath, "v1", "utf-8");
  await fs.writeFile(secondPath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, firstPath, "v1");

  // Park a check, then retarget; the parked check must never report.
  state.pendingSelfWrites = 1;
  await fs.writeFile(firstPath, "external version", "utf-8");
  await sleep(WATCH_DEBOUNCE_MS); // let the debounce fire and park the check
  await fileWatcher.setWatchTarget(state, secondPath, "v1");
  state.pendingSelfWrites = 0;
  await sleep(SETTLE_MS);
  check(
    "parked check produced no report after retarget",
    state.reports.length === 0,
    JSON.stringify(state.reports),
  );

  // The new target watches its own file normally.
  await fs.writeFile(secondPath, "external version", "utf-8");
  await sleep(SETTLE_MS);
  check(
    "new target reports external changes",
    state.reports.length === 1 && state.reports[0].filePath === secondPath,
    JSON.stringify(state.reports),
  );
}

async function testTempFilesAreIgnored(dir) {
  console.log("own temp and backup files are ignored");
  const filePath = path.join(dir, "doc.md");
  const state = createState();
  await fs.writeFile(filePath, "v1", "utf-8");
  await fileWatcher.setWatchTarget(state, filePath, "v1");

  await fs.writeFile(path.join(dir, ".doc.md.1.tmp"), "temp", "utf-8");
  await fs.writeFile(path.join(dir, ".doc.md.1.bak"), "bak", "utf-8");
  await fs.rm(path.join(dir, ".doc.md.1.tmp"), { force: true });
  await fs.rm(path.join(dir, ".doc.md.1.bak"), { force: true });
  await sleep(SETTLE_MS);
  check(
    "temp/bak churn produces no report",
    state.reports.length === 0,
    JSON.stringify(state.reports),
  );
}

async function main() {
  const parent = fsSync.mkdtempSync(path.join(os.tmpdir(), "blockedit-watch-"));
  const tests = [
    testOwnSavesAreSilent,
    testExternalChangeIsReported,
    testWrongCasingStillDetects,
    testDeletionAndRestore,
    testStatShortCircuit,
    testInFlightWriteDeferral,
    testStopInvalidatesInFlightChecks,
    testTempFilesAreIgnored,
  ];
  try {
    for (const test of tests) {
      const dir = fsSync.mkdtempSync(path.join(parent, "case-"));
      try {
        await test(dir);
      } finally {
        fsSync.rmSync(dir, { recursive: true, force: true });
      }
    }
  } finally {
    for (const state of activeStates) fileWatcher.stopWatching(state);
    fsSync.rmSync(parent, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`Failures: ${failures.join("; ")}`);
    process.exit(1);
  }
  process.exit(0);
}

main();
