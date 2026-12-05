// Live end-to-end test: launches the real Electron app on a test file,
// drives it over the Chrome DevTools Protocol, and verifies the
// external-change banner behavior against real files on disk.
//
// Run with: node tests/e2e.externalChanges.js
// Screenshots are written to tests/screenshots/.

const { spawn } = require("child_process");
const fsSync = require("fs");
const fs = require("fs").promises;
const http = require("http");
const path = require("path");
const os = require("os");

const APP_DIR = path.resolve(__dirname, "..");
const ELECTRON = path.join(APP_DIR, "node_modules", "electron", "dist", "electron.exe");
const DEBUG_PORT = 9223;
const SCREENSHOT_DIR = path.join(__dirname, "screenshots");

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

  async clickAt(x, y) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await this.send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        clickCount: 1,
      });
    }
  }

  async screenshot(filePath) {
    const result = await this.send("Page.captureScreenshot", {
      format: "png",
    });
    fsSync.writeFileSync(filePath, Buffer.from(result.data, "base64"));
  }
}

async function waitFor(description, evaluate, cdp, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate()) return;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

const bannerText = () =>
  `(document.querySelector(".external-change-banner")?.textContent ?? null)`;
const bannerVisible = () => `!!document.querySelector(".external-change-banner")`;
const bannerButtons = () => `[...document.querySelectorAll(".external-change-btn")]`;

async function clickBannerButton(cdp, index) {
  await cdp.evaluate(`${bannerButtons()}[${index}].click()`);
}

async function main() {
  if (!fsSync.existsSync(ELECTRON)) {
    throw new Error("electron.exe not found; run npm install first");
  }
  fsSync.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const workDir = fsSync.mkdtempSync(path.join(os.tmpdir(), "blockedit-e2e-"));
  const docPath = path.join(workDir, "doc.md");
  const readDoc = () => fs.readFile(docPath, "utf-8");

  await fs.writeFile(docPath, "# Original\n\nFirst paragraph here.\n");
  const electron = spawn(
    ELECTRON,
    [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`, docPath],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  electron.stdout.on("data", (chunk) =>
    process.stdout.write(`[app] ${chunk}`),
  );
  electron.stderr.on("data", (chunk) =>
    process.stdout.write(`[app:err] ${chunk}`),
  );
  let cdp = null;

  try {
    // Locate the page target once the renderer is up.
    let target = null;
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline && !target) {
      try {
        const targets = await fetchJson(
          `http://127.0.0.1:${DEBUG_PORT}/json/list`,
        );
        target = targets.find((t) => t.type === "page" && t.url.includes("index.html"));
      } catch {
        // debugger endpoint not up yet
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
      () => cdp.evaluate(`document.getElementById("file-name").textContent === "doc.md"`),
      cdp,
      15000,
    );
    check("app opened the test file", true);

    check(
      "no banner on a clean open",
      !(await cdp.evaluate(bannerVisible())),
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "01-clean.png"));

    // Our own explicit save must not raise the banner.
    await cdp.evaluate(`document.getElementById("btn-save").click()`);
    await sleep(1800);
    check(
      "own save produces no banner",
      !(await cdp.evaluate(bannerVisible())),
    );

    // Another program modifies the file while the window is open.
    await fs.writeFile(
      docPath,
      "# External change\n\nHello from outside program.\n",
    );
    await waitFor(
      "banner to appear",
      () => cdp.evaluate(bannerVisible()),
      cdp,
      8000,
    );
    const text = await cdp.evaluate(bannerText());
    check(
      "banner announces the external modification",
      text.includes("Another program modified this file while it was open"),
      text,
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "02-banner-visible.png"));

    // While the banner is up, typing must not clobber the external file.
    // The banner floats over the first block, so scroll the second block to
    // the vertical center first.
    await cdp.evaluate(
      `document.querySelectorAll(".block")[1].scrollIntoView({ block: "center" })`,
    );
    const blockRect = await cdp.evaluate(
      `(() => {
        const rect = document.querySelectorAll(".block")[1].getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
      })()`,
    );
    await cdp.clickAt(blockRect.x, blockRect.y);
    await waitFor(
      "block to enter edit mode",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );
    await cdp.send("Input.insertText", { text: "LOCAL EDIT " });
    await cdp.evaluate(`document.querySelector(".block-tick")?.click()`);
    await waitFor(
      "block to leave edit mode",
      () => cdp.evaluate(`!document.querySelector(".block-textarea")`),
      cdp,
    );
    await sleep(1200);
    const diskDuringSuppression = await readDoc();
    check(
      "autosave stayed paused while the banner was up",
      diskDuringSuppression.includes("Hello from outside program") &&
        !diskDuringSuppression.includes("LOCAL EDIT"),
      diskDuringSuppression,
    );
    check(
      "banner still visible after editing",
      await cdp.evaluate(bannerVisible()),
    );

    // Overwrite keeps the on-screen content.
    const buttonTexts = await cdp.evaluate(
      `${bannerButtons()}.map((button) => button.textContent)`,
    );
    check("banner offers Reload and Overwrite", JSON.stringify(buttonTexts) ===
      JSON.stringify(["Reload", "Overwrite"]), JSON.stringify(buttonTexts));
    await clickBannerButton(cdp, 1);
    await waitFor(
      "banner to close after Overwrite",
      () => cdp.evaluate(`!document.querySelector(".external-change-banner")`),
      cdp,
      5000,
    );
    await sleep(800);
    const saveStatus = await cdp.evaluate(
      `({
        status: document.getElementById("save-status").textContent,
        dirty: document.getElementById("dirty-indicator").classList.contains("visible"),
        file: document.getElementById("file-name").textContent,
      })`,
    );
    check(
      "save status reports success",
      saveStatus.file === "doc.md" && !saveStatus.dirty,
      JSON.stringify(saveStatus),
    );
    const diskAfterOverwrite = await readDoc();
    check(
      "Overwrite wrote the on-screen content",
      diskAfterOverwrite.includes("LOCAL EDIT") &&
        !diskAfterOverwrite.includes("Hello from outside program"),
      diskAfterOverwrite,
    );

    // A second external change; this time reload from disk.
    await fs.writeFile(
      docPath,
      "# Second external change\n\nReload me now.\n",
    );
    await waitFor(
      "banner to appear again",
      () => cdp.evaluate(bannerVisible()),
      cdp,
      8000,
    );
    await clickBannerButton(cdp, 0);
    await waitFor(
      "editor to show the reloaded content",
      () => cdp.evaluate(`document.body.textContent.includes("Reload me now.")`),
      cdp,
      8000,
    );
    await waitFor(
      "banner to close after Reload",
      () => cdp.evaluate(`!document.querySelector(".external-change-banner")`),
      cdp,
      5000,
    );
    check(
      "disk still holds the external content after Reload",
      (await readDoc()).includes("Reload me now."),
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "03-reloaded.png"));

    // External deletion offers Restore.
    await fs.rm(docPath);
    await waitFor(
      "deleted-file banner",
      () =>
        cdp.evaluate(
          `(document.querySelector(".external-change-banner")?.textContent ?? "")
            .includes("This file was deleted on disk.")`,
        ),
      cdp,
      10000,
    );
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "04-deleted-banner.png"));
    await clickBannerButton(cdp, 0);
    await waitFor("file restored on disk", async () => {
      try {
        return (await readDoc()).includes("Reload me now.");
      } catch {
        return false;
      }
    }, cdp, 8000);
    check("Restore recreated the file", true);
  } finally {
    if (cdp) {
      try {
        await cdp.screenshot(path.join(SCREENSHOT_DIR, "05-final.png"));
      } catch {
        // window may already be gone
      }
    }
    try {
      spawn("taskkill", ["/pid", String(electron.pid), "/T", "/F"]);
    } catch {
      // already gone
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
