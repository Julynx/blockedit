// main.js - Electron Main Process
// This is the entry point of the app. It runs in Node.js (not the browser).
// Its job is to create the app window, handle system menus, and provide
// secure file system access to the renderer via IPC.

const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  dialog,
  shell,
} = require("electron");
const path = require("path");
const fs = require("fs").promises; // Use promises for async/await syntax
const fileWatcher = require("./fileWatcher");

// Prettier is required lazily on first use: it costs ~0.4s to load and is
// only needed when a block is formatted.
let prettier = null;

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2;
const ZOOM_STEP = 0.1;
const MAX_FILE_BYTES = 64 * 1024 * 1024;

// The app runs as a single process that manages multiple windows. Each
// window's state is keyed by its webContents id so IPC handlers can resolve
// which window a request came from.
// { window, approvedFilePath, closeRequestPending, isClosing, initialFilePath }
const windowStates = new Map();
const initialFilePath = filePathFromArguments(
  process.defaultApp ? process.argv.slice(2) : process.argv.slice(1),
);
// macOS can deliver a file via "open-file" before the app is ready; it
// becomes the first window's file.
let pendingOpenFilePath = null;

function filePathFromArguments(args) {
  return args.find(
    (argument) =>
      !argument.startsWith("-") && /\.(md|markdown)$/i.test(argument),
  );
}

function stateFromEvent(event) {
  return windowStates.get(event.sender.id) || null;
}

function focusWindowWithFile(filePath) {
  for (const state of windowStates.values()) {
    if (state.window.isDestroyed()) continue;
    if (pathsMatch(state.approvedFilePath, filePath)) {
      if (state.window.isMinimized()) state.window.restore();
      state.window.focus();
      return true;
    }
  }
  return false;
}

// Opens a file by focusing the window that already has it, or creating a new
// window for it. Without a file, always creates a new empty window.
function openFileInWindow(filePath) {
  if (filePath && focusWindowWithFile(filePath)) return;
  createWindow(filePath || null);
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", (_event, commandLine) => {
    openFileInWindow(filePathFromArguments(commandLine));
  });
}

function pathsMatch(left, right) {
  if (!left || !right) return false;
  // Windows filenames are case-insensitive: paths that differ only in
  // casing are the same file.
  const normalize = (value) =>
    process.platform === "win32"
      ? path.resolve(value).toLowerCase()
      : path.resolve(value);
  return normalize(left) === normalize(right);
}

/**
 * Clamps a zoom factor to the allowed range. Non-finite input falls back
 * to the default zoom (1 = 100%).
 */
function clampZoom(requestedZoom) {
  const zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Number(requestedZoom)));
  return Number.isFinite(zoom) ? zoom : 1;
}

async function writeFileAtomically(targetPath, content) {
  const directory = path.dirname(targetPath);
  const fileName = path.basename(targetPath);
  const suffix = `${process.pid}-${Date.now()}-${Math.random()
    .toString(36)
    .slice(2)}`;
  const temporaryPath = path.join(directory, `.${fileName}.${suffix}.tmp`);
  const backupPath = path.join(directory, `.${fileName}.${suffix}.bak`);
  let handle;

  try {
    handle = await fs.open(temporaryPath, "w");
    await handle.writeFile(content, "utf-8");
    await handle.sync();
  } catch (error) {
    await fs.rm(temporaryPath, { force: true });
    throw error;
  } finally {
    await handle?.close();
  }

  try {
    // This is atomic on platforms that allow rename-overwrite.
    await fs.rename(temporaryPath, targetPath);
  } catch (error) {
    if (!["EEXIST", "EPERM", "ENOTEMPTY"].includes(error.code)) {
      await fs.rm(temporaryPath, { force: true });
      throw error;
    }

    // Windows does not replace an existing file with rename(). Keep a backup
    // while replacing it so a failed second rename can restore the original.
    let originalMoved = false;
    try {
      await fs.rename(targetPath, backupPath);
      originalMoved = true;
      await fs.rename(temporaryPath, targetPath);
      await fs.rm(backupPath, { force: true });
    } catch (replacementError) {
      await fs.rm(temporaryPath, { force: true });
      if (originalMoved) {
        try {
          await fs.rename(backupPath, targetPath);
        } catch (restoreError) {
          replacementError.message += ` Original file could not be restored: ${restoreError.message}`;
        }
      }
      throw replacementError;
    }
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
}

// ===== File watching =====
// The watcher lives in fileWatcher.js so it can be tested with plain Node.
// Main injects the atomic write function and the file size cap, and funnels
// every own read and write through its target and tracking functions.
fileWatcher.configure({
  maxFileBytes: MAX_FILE_BYTES,
  write: writeFileAtomically,
});

/**
 * Creates an application window and loads the renderer HTML.
 * @param {string|null} filePath - File the window should open at startup.
 */
function createWindow(filePath = null) {
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      // preload.js runs before the page loads and can safely expose APIs
      preload: path.join(__dirname, "preload.js"),
      // These settings are security best practices:
      contextIsolation: true, // Isolates preload from page scripts
      nodeIntegration: false, // Prevents renderer from accessing Node directly
      sandbox: true, // Sandboxes the renderer process
    },
    icon: path.join(__dirname, "assets", "app-icon.ico"),
  });

  // Capture the id now: webContents is already destroyed when "closed" fires.
  const webContentsId = window.webContents.id;
  const state = {
    window,
    approvedFilePath: null,
    closeRequestPending: false,
    isClosing: false,
    initialFilePath: filePath,
    // External change detection. watcher watches the file's directory;
    // lastDiskHash records the content BlockEdit last read or wrote, so
    // watcher events can be told apart from its own saves. See the
    // "File watching" section below.
    watcher: null,
    watchedFilePath: null,
    watchGeneration: 0,
    lastDiskHash: null,
    // Size and mtime captured together with the last hashed content, so a
    // watcher check can skip the re-read when nothing has changed since.
    lastDiskStat: null,
    // True while the window has been told its file was deleted, so the
    // renderer can be told when the file is back to a known state.
    reportedDeleted: false,
    // Every path the user has opened or saved in this window. file:rewatch
    // is limited to these so the renderer cannot whitelist new targets.
    approvedPaths: new Set(),
    pendingSelfWrites: 0,
    selfWritesSettled: null,
    resolveSelfWrites: null,
    externalChangeTimer: null,
  };
  windowStates.set(webContentsId, state);

  // Load the HTML file that contains our UI
  window.loadFile(path.join(__dirname, "renderer", "index.html"));

  // Keep DevTools available during development without opening them in builds.
  if (!app.isPackaged) {
    window.webContents.openDevTools();
  }

  // Remove the default menu bar (we're making our own simple UI)
  Menu.setApplicationMenu(null);

  // Clean up when window is closed
  window.on("closed", () => {
    fileWatcher.stopWatching(state);
    windowStates.delete(webContentsId);
  });

  window.on("close", (event) => {
    if (state.isClosing) return;

    event.preventDefault();
    if (state.closeRequestPending) return;

    state.closeRequestPending = true;
    window.webContents.send("app:close-requested");
  });
}

// This method is called when Electron has finished initialization
app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  createWindow(initialFilePath || pendingOpenFilePath || null);
  pendingOpenFilePath = null;

  // On macOS, re-create a window when the dock icon is clicked and no windows are open
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("open-file", (event, filePath) => {
  event.preventDefault();
  if (app.isReady()) {
    openFileInWindow(filePath);
  } else {
    pendingOpenFilePath = filePath;
  }
});

// Quit when all windows are closed (except on macOS, where apps stay active)
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

// ===== IPC Handlers =====
// These listen for messages from the renderer process (the web page)
// and perform privileged operations like reading/writing files.

/**
 * Reads a Markdown file from disk after checking its size.
 * Returns the file path and contents, or an error result.
 */
async function readFile(state, filePath) {
  try {
    const fileInfo = await fs.stat(filePath);
    if (fileInfo.size > MAX_FILE_BYTES) {
      return { filePath, content: null, error: "File is too large" };
    }
    const content = await fs.readFile(filePath, "utf-8");
    state.approvedFilePath = filePath;
    state.approvedPaths.add(filePath);
    // fileInfo predates the read, so pairing it with the read content can
    // only cause extra full checks, never a wrong skip.
    await fileWatcher.setWatchTarget(state, filePath, content, fileInfo);
    return { filePath, content };
  } catch (error) {
    console.error("Failed to read file:", error);
    return { filePath, content: null, error: error.message };
  }
}

// --- Application & window state ---

ipcMain.handle("app:initial-file-path", (event) => {
  return stateFromEvent(event)?.initialFilePath || null;
});

ipcMain.handle("app:close-response", (event, decision) => {
  const state = stateFromEvent(event);
  if (!state || !state.closeRequestPending) return false;
  if (!["close", "cancel"].includes(decision)) return false;

  state.closeRequestPending = false;
  if (decision === "close") {
    state.isClosing = true;
    state.window.close();
  }
  return true;
});

// --- File operations ---

/**
 * Opens a file dialog to let the user pick a .md file.
 * Returns the file path and contents, or null if cancelled.
 */
ipcMain.handle("file:open", async (event) => {
  const state = stateFromEvent(event);
  if (!state) return null;

  const result = await dialog.showOpenDialog(state.window, {
    properties: ["openFile"],
    filters: [{ name: "Markdown", extensions: ["md", "markdown", "txt"] }],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  // A file may only be edited by one window: opening it again would make
  // two autosaving editors fight over it. Focus the existing one instead.
  const filePath = result.filePaths[0];
  if (focusWindowWithFile(filePath)) return null;

  return readFile(state, filePath);
});

ipcMain.handle("file:open-path", async (event, filePath) => {
  const state = stateFromEvent(event);
  if (!state || typeof filePath !== "string") return null;
  return readFile(state, filePath);
});

/**
 * Opens an image file picker and returns the selected local path.
 * The renderer receives only the chosen path, not direct dialog or file-system
 * access.
 */
ipcMain.handle("file:choose-image", async (event) => {
  const state = stateFromEvent(event);
  if (!state) return null;

  const result = await dialog.showOpenDialog(state.window, {
    properties: ["openFile"],
    filters: [
      {
        name: "Images",
        extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp"],
      },
    ],
  });

  if (result.canceled || result.filePaths.length === 0) {
    return null;
  }

  return { filePath: result.filePaths[0] };
});

// --- Page zoom ---

// Keep zoom changes in the main process so they use Electron's page zoom.
ipcMain.handle("zoom:get", (event) => event.sender.getZoomFactor());

ipcMain.handle("zoom:set", (event, requestedZoom) => {
  const nextZoom = clampZoom(requestedZoom);
  event.sender.setZoomFactor(nextZoom);
  return nextZoom;
});

ipcMain.handle("zoom:change", (event, direction) => {
  const currentZoom = event.sender.getZoomFactor();
  const nextZoom = clampZoom(
    currentZoom + (direction === "in" ? ZOOM_STEP : -ZOOM_STEP),
  );
  event.sender.setZoomFactor(nextZoom);
  return nextZoom;
});

/**
 * Saves content to the given file path.
 * If no path is provided, shows a save dialog.
 */
ipcMain.handle("file:save", async (event, data) => {
  const state = stateFromEvent(event);
  if (!state) {
    return { success: false, error: "Unauthorized save request" };
  }
  if (!data || typeof data.content !== "string") {
    return { success: false, error: "File content must be a string" };
  }
  if (Buffer.byteLength(data.content, "utf8") > MAX_FILE_BYTES) {
    return { success: false, error: "File content is too large" };
  }
  if (
    data.filePath !== undefined &&
    data.filePath !== null &&
    typeof data.filePath !== "string"
  ) {
    return { success: false, error: "File path must be a string" };
  }

  const { filePath, content } = data;

  let targetPath = filePath;

  if (targetPath && !pathsMatch(targetPath, state.approvedFilePath)) {
    return { success: false, error: "The requested file is not approved" };
  }

  // If no path is known, ask the user where to save
  if (!targetPath) {
    const result = await dialog.showSaveDialog(state.window, {
      defaultPath: "untitled.md",
      filters: [{ name: "Markdown", extensions: ["md"] }],
    });

    if (result.canceled || !result.filePath) {
      return { success: false, canceled: true };
    }
    targetPath = result.filePath;
  }

  try {
    await fileWatcher.writeOwnedFile(state, targetPath, content);
    state.approvedFilePath = targetPath;
    state.approvedPaths.add(targetPath);
    return { success: true, filePath: targetPath };
  } catch (error) {
    console.error("Failed to save file:", error);
    return { success: false, error: error.message };
  }
});

ipcMain.handle("file:clear-current-path", (event) => {
  const state = stateFromEvent(event);
  if (!state) return false;
  state.approvedFilePath = null;
  fileWatcher.stopWatching(state);
  return true;
});

/**
 * Re-points the window's watcher at one of its previously approved files
 * with the content currently shown in the editor. Used after a failed
 * document adoption left the watcher and the editor pointing at different
 * files. Limited to approved paths so the renderer cannot whitelist a new
 * write target.
 */
ipcMain.handle("file:rewatch", async (event, data) => {
  const state = stateFromEvent(event);
  if (
    !state ||
    !data ||
    typeof data.filePath !== "string" ||
    typeof data.content !== "string"
  ) {
    return false;
  }
  const isApproved = [...state.approvedPaths].some((approvedPath) =>
    pathsMatch(approvedPath, data.filePath),
  );
  if (!isApproved) return false;

  state.approvedFilePath = data.filePath;
  await fileWatcher.setWatchTarget(state, data.filePath, data.content);
  return true;
});

// --- Links ---

/**
 * Opens a web link using the operating system's default browser.
 *
 * The URL is validated here in the main process as well as in the renderer's
 * normal click flow. Renderer input must never be trusted just because it
 * came from our own UI.
 */
ipcMain.handle("link:open-external", async (_event, targetUrl) => {
  if (typeof targetUrl !== "string" || targetUrl.length > 2048) {
    return { success: false, error: "Invalid link" };
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(targetUrl);
  } catch (_error) {
    return { success: false, error: "Invalid link" };
  }

  // Only allow secure web links. This prevents markdown from asking the OS
  // to open file:, javascript:, or other privileged protocols. Local files
  // go through the whitelisted "link:open-local" handler instead.
  if (parsedUrl.protocol !== "https:") {
    return { success: false, error: "Only HTTPS links can be opened" };
  }

  try {
    await shell.openExternal(parsedUrl.toString());
    return { success: true };
  } catch (error) {
    console.error("Failed to open external link:", error);
    return { success: false, error: error.message };
  }
});

// Local link targets are limited to images inside the opened document's
// folder. Anything else (executables, scripts, other documents) is rejected.
const LOCAL_LINK_WHITELIST = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".ico",
  ".avif",
]);

/**
 * Opens a relative link from a rendered block with the OS default app.
 * The renderer supplies only the raw relative href; resolution happens here
 * against the window's approved file path, so the renderer cannot escalate
 * to absolute paths, other protocols, or files outside the document folder.
 */
ipcMain.handle("link:open-local", async (event, relativePath) => {
  const fail = (error) => ({ success: false, error });

  if (typeof relativePath !== "string" || relativePath.length > 2048) {
    return fail("Invalid link");
  }

  const withoutFragment = relativePath.split("#", 1)[0];
  if (!withoutFragment || withoutFragment.startsWith("//")) {
    return fail("Invalid link");
  }

  // hrefs arrive URL-encoded; decode before touching the filesystem.
  let decoded;
  try {
    decoded = decodeURIComponent(withoutFragment);
  } catch (_error) {
    return fail("Invalid link");
  }

  // No protocols, drive letters, or UNC paths: relative references only.
  if (/^[a-z][a-z0-9+.-]*:/i.test(decoded)) {
    return fail("Only relative links can be opened");
  }
  if (decoded.startsWith("\\\\")) {
    return fail("Only relative links can be opened");
  }

  const state = stateFromEvent(event);
  if (!state || !state.approvedFilePath) {
    return fail("No document folder");
  }

  const documentDirectory = path.dirname(state.approvedFilePath);
  const resolved = path.resolve(documentDirectory, decoded);

  // Containment: the target must stay inside the document folder subtree.
  if (
    resolved !== documentDirectory &&
    !resolved.startsWith(documentDirectory + path.sep)
  ) {
    return fail("Link is outside the document folder");
  }

  const extension = path.extname(resolved).toLowerCase();
  if (!LOCAL_LINK_WHITELIST.has(extension)) {
    return fail("Only image links can be opened");
  }

  try {
    const openError = await shell.openPath(resolved);
    if (openError) return fail(openError);
    return { success: true };
  } catch (error) {
    console.error("Failed to open local link:", error);
    return fail(error.message);
  }
});

// --- Dialogs ---

/**
 * Shows a confirmation dialog for unsaved changes.
 * Returns 'save', 'dontsave', or 'cancel'.
 */
ipcMain.handle("dialog:unsaved-changes", async (event) => {
  const state = stateFromEvent(event);
  if (!state) return "cancel";

  const result = await dialog.showMessageBox(state.window, {
    type: "warning",
    title: "Unsaved Changes",
    message: "You have unsaved changes. Do you want to save them?",
    buttons: ["Save", "Don't Save", "Cancel"],
    defaultId: 0,
    cancelId: 2,
  });

  const responses = ["save", "dontsave", "cancel"];
  return responses[result.response];
});

// --- Markdown ---

/**
 * Formats one block of Markdown using Prettier.
 * Prettier 3 returns a Promise, so this handler is asynchronous.
 */
ipcMain.handle("markdown:format", async (_event, markdown) => {
  if (typeof markdown !== "string") {
    return {
      success: false,
      error: "Markdown content must be a string",
    };
  }

  try {
    if (!prettier) prettier = require("prettier");
    const formattedMarkdown = await prettier.format(markdown, {
      parser: "markdown",
    });

    return {
      success: true,
      content: formattedMarkdown,
    };
  } catch (error) {
    console.error("Markdown formatting failed:", error);

    return {
      success: false,
      error: error.message,
    };
  }
});
