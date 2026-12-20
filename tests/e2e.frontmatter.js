// Live end-to-end test for frontmatter rendering/editing and exclusive
// overlay behavior. Launches the real Electron app and drives it over CDP.
//
// Run with: node tests/e2e.frontmatter.js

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
const DEBUG_PORT = 9224;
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

  async screenshot(filePath) {
    const result = await this.send("Page.captureScreenshot", {
      format: "png",
    });
    fsSync.writeFileSync(filePath, Buffer.from(result.data, "base64"));
  }
}

async function waitFor(description, evaluate, cdp, timeoutMs = 7000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate()) return;
    await sleep(150);
  }
  throw new Error(`Timed out waiting for: ${description}`);
}

const openPopupClasses = () =>
  `[...document.querySelectorAll(".anchored-popup")].map((element) => element.className).sort()`;

const pressedButtons = () =>
  `[...document.querySelectorAll(".block-toolbar button.pressed")].map((button) => button.getAttribute("aria-label"))`;

async function clickToolbarButton(cdp, label) {
  await cdp.evaluate(
    `document.querySelector('.block-toolbar button[aria-label="${label}"]').click()`,
  );
}

async function popupPosition(cdp, popupSelector, buttonLabel) {
  return cdp.evaluate(`(() => {
    const popup = document.querySelector(${JSON.stringify(popupSelector)});
    const button = document.querySelector('.block-toolbar button[aria-label="${buttonLabel}"]');
    const popupRect = popup.getBoundingClientRect();
    const buttonRect = button.getBoundingClientRect();
    const viewportWidth = document.documentElement.clientWidth;
    const maxLeft = Math.max(8, viewportWidth - 8 - popupRect.width);
    const expectedLeft = Math.min(
      Math.max(buttonRect.left + buttonRect.width / 2 - popupRect.width / 2, 8),
      maxLeft,
    );
    return {
      left: popupRect.left,
      right: popupRect.right,
      width: popupRect.width,
      viewportWidth,
      expectedLeft,
      centered: Math.abs(popupRect.left - expectedLeft) <= 1.5,
      inside:
        popupRect.left >= 8 - 0.5 &&
        popupRect.right <= viewportWidth - 8 + 0.5,
    };
  })()`);
}

async function main() {
  if (!fsSync.existsSync(ELECTRON)) {
    throw new Error("electron.exe not found; run npm install first");
  }
  fsSync.mkdirSync(SCREENSHOT_DIR, { recursive: true });

  const workDir = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "blockedit-e2e-frontmatter-"),
  );
  const profileDir = fsSync.mkdtempSync(
    path.join(os.tmpdir(), "blockedit-e2e-profile-"),
  );
  const docPath = path.join(workDir, "doc.md");
  const readDoc = () => fs.readFile(docPath, "utf-8");

  const initialLines = [
    "---",
    "name: boceto",
    "# yaml comment",
    "description: Render a single card image from structured data.",
    "tags:",
    "  - card",
    "  - badge",
    "---",
    "",
    "# boceto guide",
    "",
    "Body paragraph.",
    "",
  ];
  const initialRaw = initialLines.slice(0, 8).join("\n");
  const initialDocument = initialLines.join("\n");
  await fs.writeFile(docPath, initialDocument);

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
  electron.stdout.on("data", (chunk) =>
    process.stdout.write(`[app] ${chunk}`),
  );
  electron.stderr.on("data", (chunk) =>
    process.stdout.write(`[app:err] ${chunk}`),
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
          `document.getElementById("file-name").textContent === "doc.md"`,
        ),
      cdp,
      15000,
    );
    await waitFor(
      "frontmatter code block to render",
      () => cdp.evaluate(`!!document.querySelector(".frontmatter-code")`),
      cdp,
    );

    const initialView = await cdp.evaluate(`(() => {
      const blocks = [...document.querySelectorAll(".block")];
      const first = blocks[0];
      const tocText = [...document.querySelectorAll(".toc-item")]
        .map((item) => item.textContent);
      return {
        blockCount: blocks.length,
        firstKind: first.dataset.blockKind,
        codeText: first.querySelector(".frontmatter-code code")?.textContent ?? null,
        hasCard: !!first.querySelector(".frontmatter-card"),
        firstHasHeading: !!first.querySelector("h1, h2"),
        bodyHeading: blocks[1]?.querySelector("h1")?.textContent ?? null,
        tocText,
        frontmatterHasDrag: first.draggable,
        firstHasTopPlus: !!first.querySelector(".block-plus-top"),
      };
    })()`);

    check("document split into frontmatter and body blocks", initialView.blockCount === 3, JSON.stringify(initialView));
    check("first block is frontmatter", initialView.firstKind === "frontmatter");
    check("frontmatter renders raw source as a plain code block", initialView.codeText === initialRaw && !initialView.hasCard, JSON.stringify(initialView.codeText));
    check("frontmatter is not rendered as markdown heading", !initialView.firstHasHeading);
    check("body heading renders normally", initialView.bodyHeading === "boceto guide");
    check("YAML comment does not appear in the TOC", !initialView.tocText.includes("yaml comment"), JSON.stringify(initialView.tocText));
    check("frontmatter block is not draggable", !initialView.frontmatterHasDrag);
    check("frontmatter block has no top insert button", !initialView.firstHasTopPlus);
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "frontmatter-01-code.png"));

    await cdp.evaluate(`document.querySelectorAll(".block")[1].querySelector(".block-rendered").click()`);
    await waitFor(
      "body block to enter edit mode",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );

    await clickToolbarButton(cdp, "Image");
    await waitFor(
      "image popover to open",
      () => cdp.evaluate(`!!document.querySelector(".image-popover")`),
      cdp,
    );
    check("image popover opens alone", (await cdp.evaluate(openPopupClasses())).length === 1);
    const imagePosition = await popupPosition(cdp, ".image-popover", "Image");
    check("image popover is centered on its button and inside the viewport", imagePosition.centered && imagePosition.inside, JSON.stringify(imagePosition));
    check("image button is pressed while its popover is open", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Image"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Table");
    await waitFor(
      "table grid to open",
      () => cdp.evaluate(`!!document.querySelector(".table-grid-popup")`),
      cdp,
    );
    const afterTable = await cdp.evaluate(openPopupClasses());
    check("opening table grid closes the image popover", afterTable.length === 1 && afterTable[0].includes("table-grid-popup"), JSON.stringify(afterTable));
    const tablePosition = await popupPosition(cdp, ".table-grid-popup", "Table");
    check("table grid is centered on its button and inside the viewport", tablePosition.centered && tablePosition.inside, JSON.stringify(tablePosition));
    check("table button is pressed while its grid is open", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Table"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Options");
    await waitFor(
      "options menu to open",
      () => cdp.evaluate(`!!document.querySelector(".options-menu")`),
      cdp,
    );
    const afterOptions = await cdp.evaluate(openPopupClasses());
    check("opening options menu closes the table grid", afterOptions.length === 1 && afterOptions[0].includes("options-menu"), JSON.stringify(afterOptions));
    check("options button is pressed while its menu is open", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Options"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Header");
    const afterHeader = await cdp.evaluate(openPopupClasses());
    check("opening header menu closes the options menu", afterHeader.length === 1 && afterHeader[0].includes("header-menu"), JSON.stringify(afterHeader));
    check("header button is pressed while its menu is open", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Header"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Link");
    const afterLink = await cdp.evaluate(openPopupClasses());
    check("opening link popover closes the header menu", afterLink.length === 1 && afterLink[0].includes("url-popover"), JSON.stringify(afterLink));
    const linkPosition = await popupPosition(cdp, ".url-popover", "Link");
    check("link popover is centered on its button and inside the viewport", linkPosition.centered && linkPosition.inside, JSON.stringify(linkPosition));
    check("link button is pressed while its popover is open", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Link"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Image");
    const afterImage = await cdp.evaluate(openPopupClasses());
    check("opening image popover closes the link popover", afterImage.length === 1 && afterImage[0].includes("image-popover"), JSON.stringify(afterImage));
    check("pressed state moves to the image button", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Image"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Table");
    await cdp.evaluate(`document.getElementById("toc-btn").click()`);
    const afterToc = await cdp.evaluate(`({
      open: document.getElementById("toc-panel").classList.contains("open"),
      popups: ${openPopupClasses()},
    })`);
    check("opening the TOC closes toolbar popups", afterToc.open && afterToc.popups.length === 0, JSON.stringify(afterToc));
    check("closing toolbar popups clears their pressed state", (await cdp.evaluate(pressedButtons())).length === 0, JSON.stringify(await cdp.evaluate(pressedButtons())));

    await clickToolbarButton(cdp, "Table");
    const afterTocPopup = await cdp.evaluate(`({
      tocOpen: document.getElementById("toc-panel").classList.contains("open"),
      popups: ${openPopupClasses()},
    })`);
    check("opening a toolbar popup closes the TOC", !afterTocPopup.tocOpen && afterTocPopup.popups.length === 1 && afterTocPopup.popups[0].includes("table-grid-popup"), JSON.stringify(afterTocPopup));
    check("table button is pressed again after reopening its grid", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Table"]), JSON.stringify(await cdp.evaluate(pressedButtons())));

    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 360,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evaluate(`window.dispatchEvent(new Event("resize"))`);
    await sleep(150);
    const narrowTable = await popupPosition(cdp, ".table-grid-popup", "Table");
    check("table grid stays inside a narrow viewport", narrowTable.inside && narrowTable.centered, JSON.stringify(narrowTable));
    await clickToolbarButton(cdp, "Image");
    await waitFor(
      "image popover to open in narrow viewport",
      () => cdp.evaluate(`!!document.querySelector(".image-popover")`),
      cdp,
    );
    const narrowImage = await popupPosition(cdp, ".image-popover", "Image");
    check("image popover fits and stays inside a narrow viewport", narrowImage.inside && narrowImage.centered && narrowImage.width <= narrowImage.viewportWidth - 16, JSON.stringify(narrowImage));
    check("image button is pressed in the narrow viewport", JSON.stringify(await cdp.evaluate(pressedButtons())) === JSON.stringify(["Image"]), JSON.stringify(await cdp.evaluate(pressedButtons())));
    await cdp.evaluate(
      `document.querySelector(".image-popover-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))`,
    );
    check("closing a popup with Escape clears the pressed state", (await cdp.evaluate(pressedButtons())).length === 0, JSON.stringify(await cdp.evaluate(pressedButtons())));
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await sleep(150);

    await cdp.evaluate(`document.querySelector(".table-grid-popup")?.remove()`);
    await cdp.evaluate(`document.querySelectorAll(".anchor-popup, .anchored-popup").forEach((element) => element.remove())`);
    await cdp.evaluate(`document.body.click()`);
    await waitFor(
      "body block to return to render mode",
      () => cdp.evaluate(`!document.querySelector(".block-textarea")`),
      cdp,
    );

    await cdp.evaluate(`document.querySelector(".frontmatter-code").click()`);
    await waitFor(
      "frontmatter code block to enter edit mode",
      () => cdp.evaluate(
        `document.querySelector(".block-textarea")?.value.startsWith("---") === true`,
      ),
      cdp,
    );
    const frontmatterToolbar = await cdp.evaluate(
      `[...document.querySelectorAll(".block-toolbar button")].map((button) => button.getAttribute("aria-label"))`,
    );
    check(
      "frontmatter edit toolbar omits markdown formatting buttons",
      frontmatterToolbar.includes("Options") &&
        frontmatterToolbar.includes("Delete Block") &&
        !frontmatterToolbar.includes("Bold"),
      JSON.stringify(frontmatterToolbar),
    );

    const updatedFrontmatter = [
      "---",
      "name: boceto",
      "description:    Updated description.",
      "tags:",
      "  - card",
      "---",
    ].join("\n");
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".block-textarea");
      textarea.value = ${JSON.stringify(updatedFrontmatter)};
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".block-tick").click();
    })()`);
    await waitFor(
      "updated frontmatter code block to render",
      () => cdp.evaluate(
        `document.querySelector(".frontmatter-code code")?.textContent === ${JSON.stringify(updatedFrontmatter)}`,
      ),
      cdp,
    );
    await sleep(1200);
    const afterEdit = await readDoc();
    check("frontmatter raw source is saved without reformatting", afterEdit.startsWith(updatedFrontmatter + "\n\n"), afterEdit);
    check("body remains separate blocks after frontmatter edit", (await cdp.evaluate(`document.querySelectorAll(".block").length`)) === 3);

    await cdp.evaluate(`document.querySelector(".frontmatter-code").click()`);
    await waitFor(
      "frontmatter code block to enter edit mode again",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );
    const invalidFrontmatter = "---\nname: [unclosed\n---";
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".block-textarea");
      textarea.value = ${JSON.stringify(invalidFrontmatter)};
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".block-tick").click();
    })()`);
    await waitFor(
      "invalid frontmatter to render as plain code",
      () => cdp.evaluate(
        `document.querySelector(".frontmatter-code code")?.textContent === ${JSON.stringify(invalidFrontmatter)}`,
      ),
      cdp,
    );
    const fallback = await cdp.evaluate(`({
      codeText: document.querySelector(".frontmatter-code code")?.textContent ?? "",
      hasError: !!document.querySelector(".frontmatter-error"),
      blocks: document.querySelectorAll(".block").length,
      firstKind: document.querySelectorAll(".block")[0]?.dataset.blockKind,
    })`);
    check("malformed YAML is shown as a plain code block without parsing", fallback.codeText === invalidFrontmatter && !fallback.hasError && fallback.blocks === 3 && fallback.firstKind === "frontmatter", JSON.stringify(fallback));
    await cdp.screenshot(path.join(SCREENSHOT_DIR, "frontmatter-02-plain.png"));

    await cdp.evaluate(`document.querySelector(".frontmatter-code").click()`);
    await waitFor(
      "invalid frontmatter to enter edit mode",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".block-textarea");
      textarea.value = ${JSON.stringify(updatedFrontmatter)};
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".block-tick").click();
    })()`);
    await waitFor(
      "valid frontmatter restored",
      () => cdp.evaluate(
        `document.querySelector(".frontmatter-code code")?.textContent === ${JSON.stringify(updatedFrontmatter)}`,
      ),
      cdp,
    );

    await cdp.evaluate(`document.querySelectorAll(".block")[1].querySelector(".block-rendered").click()`);
    await waitFor(
      "body block to enter edit mode for markdown test",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".block-textarea");
      textarea.value = ${JSON.stringify("---\nname: boceto\n---\n\n# Body\n\nText")};
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".block-tick").click();
    })()`);
    await waitFor(
      "body block leaves edit mode",
      () => cdp.evaluate(`!document.querySelector(".block-textarea")`),
      cdp,
    );
    await sleep(300);
    const afterNonFirst = await cdp.evaluate(`({
      blocks: [...document.querySelectorAll(".block")].map((block) => block.dataset.blockKind),
      codeCount: document.querySelectorAll(".frontmatter-code").length,
      headingCount: document.querySelectorAll(".block h1").length,
    })`);
    check(
      "frontmatter fences outside the first block remain markdown",
      afterNonFirst.codeCount === 1 &&
        afterNonFirst.headingCount === 1 &&
        afterNonFirst.blocks[1] === "markdown",
      JSON.stringify(afterNonFirst),
    );

    await cdp.evaluate(
      `document.querySelectorAll(".block")[0].querySelector(".render-delete-btn").click()`,
    );
    await waitFor(
      "frontmatter block to be deleted",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block")[0]?.dataset.blockKind === "markdown"`,
        ),
      cdp,
    );

    await cdp.evaluate(
      `document.querySelectorAll(".block")[0].querySelector(".block-rendered").click()`,
    );
    await waitFor(
      "first markdown block to enter edit mode",
      () => cdp.evaluate(`!!document.querySelector(".block-textarea")`),
      cdp,
    );
    const typedFrontmatter = [
      "---",
      "name: typed",
      "description: Typed into the first block.",
      "---",
      "",
      "# After typing",
      "",
      "More body text.",
    ].join("\n");
    await cdp.evaluate(`(() => {
      const textarea = document.querySelector(".block-textarea");
      textarea.value = ${JSON.stringify(typedFrontmatter)};
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      document.querySelector(".block-tick").click();
    })()`);
    const typedRaw = [
      "---",
      "name: typed",
      "description: Typed into the first block.",
      "---",
    ].join("\n");
    await waitFor(
      "typed frontmatter to become a code block",
      () =>
        cdp.evaluate(
          `document.querySelectorAll(".block")[0]?.dataset.blockKind === "frontmatter" &&
           document.querySelector(".frontmatter-code code")?.textContent === ${JSON.stringify(typedRaw)}`,
        ),
      cdp,
    );
    const afterTyping = await cdp.evaluate(`({
      firstKind: document.querySelectorAll(".block")[0]?.dataset.blockKind,
      secondKind: document.querySelectorAll(".block")[1]?.dataset.blockKind,
      secondText: document.querySelectorAll(".block")[1]?.textContent ?? "",
      blockCount: document.querySelectorAll(".block").length,
    })`);
    check(
      "typing frontmatter into the first block creates a plain code block",
      afterTyping.firstKind === "frontmatter" &&
        afterTyping.secondKind === "markdown" &&
        afterTyping.secondText.includes("After typing"),
      JSON.stringify(afterTyping),
    );
  } finally {
    if (cdp) {
      try {
        await cdp.screenshot(path.join(SCREENSHOT_DIR, "frontmatter-03-final.png"));
      } catch {
        // Window may already be gone.
      }
    }
    try {
      spawn("taskkill", ["/pid", String(electron.pid), "/T", "/F"]);
    } catch {
      // Already gone.
    }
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
