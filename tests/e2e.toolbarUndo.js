// Live end-to-end test: every toolbar editing action is undoable and redoable
// through the textarea's native undo stack.
//
// Run with: node tests/e2e.toolbarUndo.js

const { spawn } = require("child_process");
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
const DEBUG_PORT = 9225;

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

  async pressCtrl(key) {
    const upper = key.toUpperCase();
    const params = {
      key,
      code: `Key${upper}`,
      windowsVirtualKeyCode: upper.charCodeAt(0),
      nativeVirtualKeyCode: upper.charCodeAt(0),
      modifiers: 2,
    };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...params });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...params });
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

const textareaValue = () =>
  `document.querySelector(".block-textarea")?.value ?? null`;

async function resetTextarea(cdp, value, selectionStart, selectionEnd) {
  await cdp.evaluate(`(() => {
    const textarea = document.querySelector(".block-textarea");
    textarea.focus();
    textarea.value = ${JSON.stringify(value)};
    textarea.setSelectionRange(${selectionStart}, ${selectionEnd});
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
}

async function clickButton(cdp, label) {
  await cdp.evaluate(
    `document.querySelector('.block-toolbar button[aria-label="${label}"]').click()`,
  );
}

async function runUndoAction(cdp, action) {
  await resetTextarea(
    cdp,
    action.baseline,
    action.selectionStart ?? 0,
    action.selectionEnd ?? action.baseline.length,
  );

  await action.trigger(cdp);

  await waitFor(
    `${action.label} to change the textarea`,
    () =>
      cdp.evaluate(
        `(() => {
          const value = ${textareaValue()};
          return value !== ${JSON.stringify(action.baseline)} &&
            value !== null &&
            ${action.changed ? `(${action.changed})` : "true"};
        })()`,
      ),
    cdp,
  );
  const afterAction = await cdp.evaluate(textareaValue());

  await cdp.pressCtrl("z");
  await waitFor(
    `${action.label} undo`,
    () =>
      cdp.evaluate(
        `${textareaValue()} === ${JSON.stringify(action.baseline)}`,
      ),
    cdp,
  );

  await cdp.pressCtrl("y");
  await waitFor(
    `${action.label} redo`,
    () =>
      cdp.evaluate(
        `${textareaValue()} === ${JSON.stringify(afterAction)}`,
      ),
    cdp,
  );

  await cdp.pressCtrl("z");
  await waitFor(
    `${action.label} second undo`,
    () =>
      cdp.evaluate(
        `${textareaValue()} === ${JSON.stringify(action.baseline)}`,
      ),
    cdp,
  );

  check(`${action.label} is undoable and redoable`, true);
}

async function main() {
  if (!fsSync.existsSync(ELECTRON)) {
    throw new Error("electron.exe not found; run npm install first");
  }

  const workDir = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "blockedit-e2e-undo-"),
  );
  const docPath = path.join(workDir, "undo.md");
  await fs.writeFile(docPath, "# Title\n\nhello world\n");

  const electron = spawn(
    ELECTRON,
    [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`, docPath],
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
          `document.getElementById("file-name").textContent === "undo.md"`,
        ),
      cdp,
      15000,
    );
    await waitFor(
      "blocks to render",
      () => cdp.evaluate(`document.querySelectorAll(".block").length === 2`),
      cdp,
    );

    await cdp.evaluate(
      `document.querySelectorAll(".block")[1].querySelector(".block-rendered").click()`,
    );
    await waitFor(
      "paragraph block to enter edit mode",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );

    const buttonAction = (label, extra = {}) => ({
      label,
      baseline: extra.baseline ?? "hello",
      selectionStart: extra.selectionStart ?? 0,
      selectionEnd: extra.selectionEnd ?? (extra.baseline ?? "hello").length,
      changed: extra.changed,
      trigger: extra.trigger ?? ((c) => clickButton(c, label)),
    });

    const actions = [
      buttonAction("Bold"),
      buttonAction("Italic"),
      buttonAction("Strikethrough"),
      buttonAction("Inline Code"),
      buttonAction("Unordered List", { selectionEnd: 0 }),
      buttonAction("Checkboxes", { selectionEnd: 0 }),
      buttonAction("Ordered List", { selectionEnd: 0 }),
      buttonAction("Indent", { selectionEnd: 0, changed: `value === "  hello"` }),
      buttonAction("Dedent", {
        baseline: "  hello",
        selectionStart: 2,
        selectionEnd: 2,
        changed: `value === "hello"`,
      }),
      buttonAction("Quote", { selectionEnd: 0 }),
      buttonAction("Code Block"),
      buttonAction("Separator", { selectionEnd: 0 }),
      buttonAction("Header", {
        selectionEnd: 0,
        changed: `value === "# hello"`,
        trigger: async (c) => {
          await clickButton(c, "Header");
          await waitFor(
            "header menu to open",
            () => c.evaluate(`!!document.querySelector(".header-menu-item")`),
            c,
          );
          await c.evaluate(
            `document.querySelector(".header-menu-item").click()`,
          );
        },
      }),
      buttonAction("Link", {
        selectionEnd: 0,
        changed: `value === "[link text](https://example.com)hello"`,
        trigger: async (c) => {
          await clickButton(c, "Link");
          await waitFor(
            "link popover to open",
            () => c.evaluate(`!!document.querySelector(".url-popover-input")`),
            c,
          );
          await c.evaluate(`(() => {
            const input = document.querySelector(".url-popover-input");
            input.value = "https://example.com";
            document.querySelector(".url-popover-confirm").click();
          })()`);
        },
      }),
      buttonAction("Image", {
        selectionEnd: 0,
        changed: `value === "![alt text](https://example.com/a.png)hello"`,
        trigger: async (c) => {
          await clickButton(c, "Image");
          await waitFor(
            "image popover to open",
            () => c.evaluate(`!!document.querySelector(".image-popover-input")`),
            c,
          );
          await c.evaluate(`(() => {
            const input = document.querySelector(".image-popover-input");
            input.value = "https://example.com/a.png";
            document.querySelector(".image-popover-confirm").click();
          })()`);
        },
      }),
      buttonAction("Table", {
        selectionEnd: 0,
        baseline: "hello",
        changed: `value.includes("Header 1") && value.includes("Cell")`,
        trigger: async (c) => {
          await clickButton(c, "Table");
          await waitFor(
            "table grid to open",
            () => c.evaluate(`!!document.querySelector(".table-grid-popup")`),
            c,
          );
          await c.evaluate(
            `document.querySelector('.table-grid-cell[data-row="2"][data-col="2"]').click()`,
          );
        },
      }),
    ];

    for (const action of actions) {
      await runUndoAction(cdp, action);
    }

    await resetTextarea(cdp, "hello", 0, 0);
    const beforeDelete = await cdp.evaluate(
      `document.querySelectorAll(".block").length`,
    );
    await clickButton(cdp, "Delete Block");
    await waitFor(
      "block to be deleted",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block").length === ${beforeDelete - 1}`,
        ),
      cdp,
    );
    await cdp.pressCtrl("z");
    await waitFor(
      "deleted block undo",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block").length === ${beforeDelete}`,
        ),
      cdp,
    );
    await cdp.pressCtrl("y");
    await waitFor(
      "deleted block redo",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block").length === ${beforeDelete - 1}`,
        ),
      cdp,
    );
    check("Delete Block button is undoable and redoable", true);
  } finally {
    try {
      spawn("taskkill", ["/pid", String(electron.pid), "/T", "/F"]);
    } catch {
      // Already gone.
    }
    await sleep(500);
    fsSync.rmSync(workDir, { recursive: true, force: true });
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
