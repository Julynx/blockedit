// Live end-to-end test: the pinned frontmatter block survives multi-block
// selection and drag-reorder without moving or disappearing.
//
// Run with: node tests/e2e.pinning.js

const { spawn, spawnSync } = require("child_process");
const fsSync = require("fs");
const fs = require("fs").promises;
const http = require("http");
const path = require("path");
const os = require("os");

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = path.join(
  APP_DIR,
  "node_modules",
  "electron",
  "dist",
  "electron.exe",
);
const DEBUG_PORT = 9226;

let passed = 0;
let failed = 0;
const failures = [];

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

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (response) => {
        let body = "";
        response.on("data", (chunk) => (body += chunk));
        response.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on("error", reject);
  });
}

class Cdp {
  constructor(webSocket) {
    this.webSocket = webSocket;
    this.nextId = 1;
    this.pending = new Map();
    webSocket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.webSocket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description || "evaluate failed",
      );
    }
    return result.result.value;
  }
}

async function waitFor(description, evaluate, cdp, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate()) return;
    await sleep(100);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

async function main() {
  if (!fsSync.existsSync(ELECTRON)) {
    throw new Error("electron.exe not found; run npm install first");
  }

  const workDir = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "blockedit-e2e-pinning-"),
  );
  const profileDir = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "blockedit-e2e-profile-"),
  );
  const docPath = path.join(workDir, "pinning.md");
  const originalDocument = [
    "---",
    "name: pinned",
    "description: Must stay at the top.",
    "---",
    "",
    "Alpha paragraph.",
    "",
    "Beta paragraph.",
    "",
    "Gamma paragraph.",
    "",
  ].join("\n");
  await fs.writeFile(docPath, originalDocument);

  const electron = spawn(
    ELECTRON,
    [
      APP_DIR,
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${DEBUG_PORT}`,
      docPath,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let cdp = null;

  try {
    let target = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !target) {
      try {
        const targets = await fetchJson(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`,
        );
        target = targets.find(
          (item) => item.type === "page" && item.url.includes("index.html"),
        );
      } catch {
        // Debug endpoint is not ready yet.
      }
      if (!target) await sleep(300);
    }
    if (!target) throw new Error("App page target not found");

    const webSocket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      webSocket.addEventListener("open", resolve);
      webSocket.addEventListener("error", reject);
    });
    cdp = new Cdp(webSocket);
    await cdp.send("Runtime.enable");
    await cdp.send("Page.enable");

    await waitFor(
      "editor to load the test file",
      () =>
        cdp.evaluate(
          `document.getElementById("file-name").textContent === "pinning.md"`,
        ),
      cdp,
      15000,
    );
    await waitFor(
      "frontmatter and body blocks to render",
      () => cdp.evaluate(`document.querySelectorAll(".block").length === 4`),
      cdp,
    );

    const selectedKinds = await cdp.evaluate(`(async () => {
      const blocks = [...document.querySelectorAll(".block")];
      const rects = blocks.map((block) => block.getBoundingClientRect());
      const startX = 4;
      const endX = Math.max(...rects.map((rect) => rect.right)) + 20;
      const startY = rects[0].top + 4;
      const endY = rects[2].bottom - 4;
      document.body.dispatchEvent(
        new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          clientX: startX,
          clientY: startY,
          button: 0,
          buttons: 1,
        }),
      );
      document.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          cancelable: true,
          clientX: endX,
          clientY: endY,
          button: 0,
          buttons: 1,
        }),
      );
      await new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
      document.dispatchEvent(
        new MouseEvent("mouseup", {
          bubbles: true,
          cancelable: true,
          clientX: endX,
          clientY: endY,
          button: 0,
        }),
      );
      return [...document.querySelectorAll(".block.selected")].map(
        (block) => block.dataset.blockKind,
      );
    })()`);
    check(
      "margin drag selects frontmatter and the two blocks below it",
      JSON.stringify(selectedKinds) ===
        JSON.stringify(["frontmatter", "markdown", "markdown"]),
      JSON.stringify(selectedKinds),
    );

    const dragState = await cdp.evaluate(`(() => {
      const blocks = [...document.querySelectorAll(".block")];
      const source = blocks[1];
      const target = blocks[3];
      const dataTransfer = new DataTransfer();
      const sourceRect = source.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      source.dispatchEvent(
        new DragEvent("dragstart", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientY: sourceRect.top + 5,
        }),
      );
      const state = {
        frontmatterDragging: blocks[0].classList.contains("dragging"),
        sourceDragging: source.classList.contains("dragging"),
        selectedSourceDragging: source.classList.contains("dragging"),
      };
      const dropY = targetRect.bottom - 2;
      target.dispatchEvent(
        new DragEvent("dragover", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientY: dropY,
        }),
      );
      target.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientY: dropY,
        }),
      );
      source.dispatchEvent(
        new DragEvent("dragend", {
          bubbles: true,
          cancelable: true,
          dataTransfer,
          clientY: sourceRect.top + 5,
        }),
      );
      return state;
    })()`);

    check(
      "frontmatter does not enter the dragged state",
      !dragState.frontmatterDragging && dragState.sourceDragging,
      JSON.stringify(dragState),
    );

    await waitFor(
      "selected blocks to move after the unselected block",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block")[1]?.textContent.includes("Gamma paragraph.") === true`,
        ),
      cdp,
    );

    const afterDrop = await cdp.evaluate(`(() => {
      const blocks = [...document.querySelectorAll(".block")];
      return {
        count: blocks.length,
        kinds: blocks.map((block) => block.dataset.blockKind),
        texts: blocks.map((block) => block.textContent.trim()),
      };
    })()`);

    check(
      "frontmatter survives and remains the first block",
      afterDrop.count === 4 &&
        afterDrop.kinds[0] === "frontmatter" &&
        afterDrop.texts[0].includes("name: pinned"),
      JSON.stringify(afterDrop),
    );
    check(
      "only the movable selected blocks moved",
      afterDrop.texts[1].includes("Gamma paragraph.") &&
        afterDrop.texts[2].includes("Alpha paragraph.") &&
        afterDrop.texts[3].includes("Beta paragraph."),
      JSON.stringify(afterDrop),
    );

    await sleep(1000);
    const savedDocument = await fs.readFile(docPath, "utf-8");
    check(
      "autosave keeps frontmatter intact at the top",
      savedDocument.startsWith("---\nname: pinned\n") &&
        savedDocument.indexOf("Gamma paragraph.") <
          savedDocument.indexOf("Alpha paragraph."),
      savedDocument,
    );
  } finally {
    spawnSync("taskkill", ["/pid", String(electron.pid), "/T", "/F"], {
      stdio: "ignore",
    });
    await sleep(500);
    fsSync.rmSync(workDir, { recursive: true, force: true });
    fsSync.rmSync(profileDir, { recursive: true, force: true });
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error(`Failures: ${failures.join("; ")}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
