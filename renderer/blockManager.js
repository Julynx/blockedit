// blockManager.js - Block Lifecycle Management
// Handles creating, editing, rendering, and organizing BlockEdit blocks.
// Each block is a self-contained unit with edit and render modes.

// Matches a URL protocol ("https:", "file:", ...). Used to tell absolute
// references apart from relative, document-local ones.
const URL_PROTOCOL_PATTERN = /^[a-z][a-z0-9+.-]*:/i;

class BlockManager {
  /**
   * @param {HTMLElement} container - The DOM element that will hold all blocks
   */
  constructor(container) {
    this.container = container;
    this.blocks = []; // Array of block data objects
    this.toolbar = new Toolbar();
    this.activeEditBlock = null; // Reference to the block currently in edit mode
    this.selectedBlockIds = new Set(); // Blocks selected via margin drag
    this.selectionStartedInsideBlock = false;
    this.draggedBlockId = null; // Anchor block that started the drag
    this.draggedBlockIds = []; // All blocks moved by the current drag
    this.suppressNextRenderClick = false;
    // Block drag auto-scroll state. The pointer position comes from
    // document-level dragover events: mousemove does not fire during a
    // native HTML5 drag, but dragover bubbles up from whatever element is
    // under the cursor and carries clientY.
    this.dragScrollAnimationId = null;
    this.dragScrollAccumulator = 0;
    this.lastDragClientY = 0;
    this._mutationQueue = EditorUtils.createPromiseQueue((error) =>
      console.error("Block mutation failed:", error),
    );
    this.documentGeneration = 0;
    this._changeCallbacks = [];
    this._domChangeCallbacks = [];
    // True when edits were notified since the last commit. Lets a render
    // commit fire even when the net text change is zero, so autosave runs
    // and the dirty flag clears instead of getting stuck.
    this._editSinceLastCommit = false;
    // Folder of the opened document, set by FileManager. Relative image
    // sources are resolved against it at render time; null for unsaved docs.
    this.documentDirectory = null;

    // Listen for clicks outside any block to switch back to render mode
    document.addEventListener("mousedown", (event) => {
      const activeElement = this.activeEditBlock?.element;
      this.selectionStartedInsideBlock = Boolean(
        activeElement && activeElement.contains(event.target),
      );
    });
    document.addEventListener("click", (e) => this._handleDocumentClick(e));
    document.addEventListener("dragover", (event) => {
      if (this.draggedBlockId) this.lastDragClientY = event.clientY;
    });
  }

  /**
   * Adds a new block at the specified index.
   * @param {number} index - Position to insert at (defaults to end)
   * @param {string} content - Initial markdown content
   * @param {boolean} autoEdit - Whether to immediately enter edit mode
   * @returns {Promise<Object>} The created block data after the mutation queue
   * completes
   */
  addBlock(index = this.blocks.length, content = "", autoEdit = true) {
    return this._enqueueMutation(() =>
      this._addBlock(index, content, autoEdit),
    );
  }

  addBlockRelative(blockId, offset, content = "", autoEdit = true) {
    return this._enqueueMutation(() => {
      const index = this.blocks.findIndex((block) => block.id === blockId);
      if (index === -1) return null;
      return this._addBlock(index + offset, content, autoEdit);
    });
  }

  async _addBlock(index, content, autoEdit) {
    // Commit the active editor before inserting the new block. Its text is
    // still held by the textarea until rendering copies it into block.content.
    if (this.activeEditBlock) {
      await this._renderBlockAndNotify(this.activeEditBlock.id);
    }

    const blockData = {
      id: this._generateId(),
      kind: "markdown",
      content: content,
      mode: "render", // 'edit' or 'render'
      element: null, // Will hold the DOM element
      textarea: null, // Reference to textarea in edit mode
      renderedDiv: null, // Reference to rendered div
    };

    this.blocks.splice(this._clampInsertIndex(index), 0, blockData);
    await this._renderBlock(blockData);
    this._notifyChange("commit", "create-block", null, {
      blockId: blockData.id,
    });

    if (autoEdit) {
      await this._editBlock(blockData.id);
    }

    return blockData;
  }

  /**
   * Clamps an insertion index so a frontmatter block stays first.
   *
   * @param {number} index - Requested insertion index
   * @returns {number} Valid insertion index
   */
  _clampInsertIndex(index) {
    const minimumIndex = this.blocks[0]?.kind === "frontmatter" ? 1 : 0;
    return Math.max(minimumIndex, Math.min(index, this.blocks.length));
  }

  /**
   * Removes a block by ID.
   * @param {string} id
   */
  removeBlock(id) {
    return this._enqueueMutation(() => this._removeBlock(id));
  }

  async _removeBlock(id) {
    const index = this.blocks.findIndex((b) => b.id === id);
    if (index === -1) return;

    let previousContent = null;
    const removedBlock = this.blocks[index];
    if (this.activeEditBlock && this.activeEditBlock.id === id) {
      // Preserve uncommitted text so Undo can restore exactly what was deleted.
      removedBlock.content =
        removedBlock.textarea?.value ?? removedBlock.content;
      previousContent = this.serialize();
    }

    // If we're removing the block being edited, clear that reference
    if (this.activeEditBlock && this.activeEditBlock.id === id) {
      this.activeEditBlock = null;
    }

    this.blocks.splice(index, 1);
    this.selectedBlockIds.delete(id);

    // A document always contains at least one block. If the last block was
    // deleted, replace it with a new empty block and put that block in edit
    // mode so the user can immediately continue writing.
    const createdReplacement = this.blocks.length === 0;
    if (createdReplacement) {
      this.blocks.push(this._createBlockData(""));
    }

    await this._renderAllBlocks();
    this._notifyChange("commit", "delete-block", previousContent, {
      blockId: id,
      deletedBlockId: id,
    });

    if (createdReplacement) {
      await this._editBlock(this.blocks[0].id);
    }
  }

  /**
   * Removes several blocks in a single mutation (single undo checkpoint).
   * @param {Iterable<string>} ids
   */
  removeBlocks(ids) {
    return this._enqueueMutation(() => this._removeBlocks(ids));
  }

  async _removeBlocks(ids) {
    const idSet = new Set(ids);
    if (idSet.size === 0) return;

    // Preserve uncommitted text so Undo restores exactly what was deleted.
    if (this.activeEditBlock && idSet.has(this.activeEditBlock.id)) {
      this.activeEditBlock.content =
        this.activeEditBlock.textarea?.value ?? this.activeEditBlock.content;
      this.activeEditBlock = null;
    }
    const previousContent = this.serialize();

    this.blocks = this.blocks.filter((block) => !idSet.has(block.id));
    idSet.forEach((id) => this.selectedBlockIds.delete(id));

    // A document always contains at least one block.
    const createdReplacement = this.blocks.length === 0;
    if (createdReplacement) {
      this.blocks.push(this._createBlockData(""));
    }

    await this._renderAllBlocks();
    this._notifyChange("commit", "delete-blocks", previousContent);

    if (createdReplacement) {
      await this._editBlock(this.blocks[0].id);
    }
  }

  /**
   * Selection accessors used by SelectionManager. The selected state lives
   * here because block elements are recreated on every render; the visual
   * class is reapplied from this set in _renderBlock.
   */
  selectBlocks(ids) {
    const next = new Set(ids);
    // Skip DOM churn when the hit test produced the same set (the common
    // case while dragging: most frames change nothing).
    if (
      next.size === this.selectedBlockIds.size &&
      [...next].every((id) => this.selectedBlockIds.has(id))
    ) {
      return;
    }
    this.selectedBlockIds = next;
    this._applySelectionClasses();
  }

  clearSelection() {
    if (this.selectedBlockIds.size === 0) return;
    this.selectedBlockIds.clear();
    this._applySelectionClasses();
  }

  getSelectedIds() {
    // Document order, so Copy concatenates blocks as they appear on the page.
    return this.blocks
      .filter((block) => this.selectedBlockIds.has(block.id))
      .map((block) => block.id);
  }

  /**
   * Filters block IDs to blocks that can be moved. The pinned frontmatter
   * block is never movable.
   *
   * @param {Iterable<string>} ids
   * @returns {string[]} Movable block IDs in document order
   */
  _getMovableIds(ids) {
    const idSet = new Set(ids);
    return this.blocks
      .filter((block) => idSet.has(block.id) && block.kind !== "frontmatter")
      .map((block) => block.id);
  }

  _applySelectionClasses() {
    for (const block of this.blocks) {
      block.element?.classList.toggle(
        "selected",
        this.selectedBlockIds.has(block.id),
      );
    }
  }

  /**
   * Serializes the given blocks, joined by blank lines like serialize().
   * @param {Iterable<string>} ids
   * @returns {string}
   */
  serializeBlocks(ids) {
    const idSet = new Set(ids);
    return this.blocks
      .filter((block) => idSet.has(block.id))
      .map((block) =>
        block === this.activeEditBlock && block.textarea
          ? block.textarea.value
          : block.content,
      )
      .join("\n\n");
  }

  /**
   * Switches a block to edit mode.
   * @param {string} id
   */
  editBlock(id) {
    return this._enqueueMutation(() => this._editBlock(id));
  }

  async _editBlock(id) {
    const block = this.blocks.find((b) => b.id === id);
    if (!block || block.mode === "edit") return;

    // First, render the currently edited block (if any)
    if (this.activeEditBlock) {
      await this._renderBlockAndNotify(this.activeEditBlock.id);
    }

    // Entering edit mode drops any block selection: the block being edited
    // is the only target now, and a lingering selection would suggest the
    // multi-block actions still apply.
    this.clearSelection();

    block.mode = "edit";
    this.activeEditBlock = block;
    await this._renderBlock(block);

    // Focus the textarea and auto-resize it
    if (block.textarea) {
      block.textarea.focus({ preventScroll: true });
      this._autoResizeTextarea(block.textarea);
    }
  }

  /**
   * Switches a block to render mode (compiles markdown to HTML).
   * @param {string} id
   */
  renderBlock(id) {
    return this._enqueueMutation(() => this._renderBlockAndNotify(id));
  }

  flushActiveEdit() {
    if (!this.activeEditBlock) return Promise.resolve();
    return this.renderBlock(this.activeEditBlock.id);
  }

  async _renderBlockAndNotify(id) {
    const generation = this.documentGeneration;
    const rendered = await this._renderBlockContent(id);
    if (
      (rendered || this._editSinceLastCommit) &&
      generation === this.documentGeneration
    ) {
      this._notifyChange("commit", "render", null, { blockId: id });
    }
    return rendered;
  }

  async _renderBlockContent(id) {
    const block = this.blocks.find((b) => b.id === id);
    if (!block || block.mode === "render") return;

    if (block.textarea) {
      if (block.textarea.value === block.content) {
        block.mode = "render";
        if (this.activeEditBlock && this.activeEditBlock.id === id) {
          this.activeEditBlock = null;
        }
        await this._renderBlock(block);
        return false;
      }

      const blockIndex = this.blocks.indexOf(block);
      const rawContent = block.textarea.value;
      const frontmatter =
        blockIndex === 0 ? Frontmatter.extract(rawContent) : null;
      const replacementContents = frontmatter
        ? await this._buildFrontmatterReplacementContents(frontmatter)
        : await this._buildMarkdownReplacementContents(rawContent);

      const replacementBlocks = replacementContents.map((entry, index) =>
        this._createBlockData(
          entry.content,
          index === 0 ? block.id : undefined,
          entry.kind,
        ),
      );
      this.blocks.splice(blockIndex, 1, ...replacementBlocks);
      this.activeEditBlock = null;

      if (replacementBlocks.length === 1) {
        block.element?.remove();
        await this._renderBlock(replacementBlocks[0]);
      } else {
        await this._renderAllBlocks();
      }
      return true;
    }

    block.mode = "render";
    if (this.activeEditBlock && this.activeEditBlock.id === id) {
      this.activeEditBlock = null;
    }

    await this._renderBlock(block);
    return true;
  }

  /**
   * Formats markdown source and splits it into block entries.
   *
   * @param {string} markdown
   * @returns {Promise<Array<{content: string, kind: string}>>}
   */
  async _buildMarkdownReplacementContents(markdown) {
    const formatted = await this.toolbar.formatMarkdownSource(markdown);
    const content = formatted === null ? markdown : formatted;
    const shardBlocks = this._splitPlainMarkdownIntoBlocks(content);
    const contents = shardBlocks.length > 0 ? shardBlocks : [""];
    return contents.map((entry) => ({ content: entry, kind: "markdown" }));
  }

  /**
   * Keeps the raw frontmatter region unchanged and returns it with the
   * formatted Markdown body blocks.
   *
   * @param {{raw: string, inner: string, body: string}} frontmatter
   * @returns {Promise<Array<{content: string, kind: string}>>}
   */
  async _buildFrontmatterReplacementContents(frontmatter) {
    const formattedBody = frontmatter.body.trim()
      ? await this.toolbar.formatMarkdownSource(frontmatter.body)
      : "";
    const bodySource =
      formattedBody === null ? frontmatter.body : formattedBody;
    const bodyBlocks = this._splitPlainMarkdownIntoBlocks(bodySource);
    return [
      { content: frontmatter.raw, kind: "frontmatter" },
      ...bodyBlocks.map((content) => ({ content, kind: "markdown" })),
    ];
  }

  /**
   * Serializes all blocks into a single markdown string.
   * Blocks are serialized as Markdown separated by blank lines.
   * @returns {string}
   */
  serialize() {
    return this.blocks
      .map((block) => {
        const content =
          block === this.activeEditBlock && block.textarea
            ? block.textarea.value
            : block.content;
        return content;
      })
      .join("\n\n");
  }

  /**
   * Loads blocks from a markdown string.
   * Splits Markdown on blank lines while keeping fenced code together.
   * @param {string} markdown
   */
  deserialize(markdown) {
    return this._enqueueMutation(() => this._deserialize(markdown));
  }

  async _deserialize(markdown) {
    const generation = ++this.documentGeneration;
    this.blocks = [];
    this.activeEditBlock = null;
    this.selectedBlockIds.clear();
    this._editSinceLastCommit = false;

    // Normalize line endings first (Windows \r\n -> \n)
    const normalized = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");

    // Leading YAML frontmatter is a single block regardless of blank lines
    // inside the YAML. The remainder splits as plain Markdown.
    const frontmatter = Frontmatter.extract(normalized);
    let body = normalized;
    if (frontmatter) {
      this.blocks.push(
        this._createBlockData(frontmatter.raw, undefined, "frontmatter"),
      );
      body = frontmatter.body;
    }

    // Plain Markdown: blank lines split blocks unless they are inside a
    // fenced code block. Keep fenced code together even when it contains
    // multiple blank lines.
    const rawBlocks = this._splitPlainMarkdownIntoBlocks(body);
    rawBlocks.forEach((content) => {
      if (content) {
        this.blocks.push(this._createBlockData(content));
      }
    });
    // If no blocks were parsed, create one empty block
    if (this.blocks.length === 0) {
      this.blocks.push(this._createBlockData(""));
    }

    await this._renderAllBlocks(generation);
  }

  _splitPlainMarkdownIntoBlocks(markdown) {
    const blocks = [];
    const lines = markdown.split("\n");
    let insideFencedCode = false;
    let currentBlock = [];

    const finishBlock = () => {
      const content = currentBlock.join("\n").trim();
      if (content) blocks.push(content);
      currentBlock = [];
    };

    for (const line of lines) {
      const isFenceMarker = /^\s*```/.test(line);
      const isEmptyLine = /^\s*$/.test(line);

      if (isFenceMarker) {
        currentBlock.push(line);
        insideFencedCode = !insideFencedCode;
        continue;
      }

      if (isEmptyLine && !insideFencedCode) {
        finishBlock();
        continue;
      }

      currentBlock.push(line);
    }

    finishBlock();
    return blocks;
  }

  _createBlockData(content, id = this._generateId(), kind = "markdown") {
    return {
      id,
      kind,
      content,
      mode: "render",
      element: null,
      textarea: null,
      renderedDiv: null,
    };
  }

  whenIdle() {
    return this._mutationQueue.whenIdle();
  }

  /**
   * Registers a callback for edit and committed document changes.
   */
  onChange(callback) {
    this._changeCallbacks.push(callback);
  }

  /**
   * Registers a callback for block DOM changes that are not content edits:
   * a block re-rendered, its textarea scrolled, or line wrap toggled.
   * SearchManager uses it to keep its highlight layer aligned.
   */
  onBlockDomChange(callback) {
    this._domChangeCallbacks.push(callback);
  }

  _notifyBlockDomChange(blockId) {
    this._domChangeCallbacks.forEach((callback) => callback(blockId));
  }

  // ===== Private Methods =====

  _enqueueMutation(operation) {
    return this._mutationQueue.enqueue(operation);
  }

  /**
   * Generates a unique ID for a block.
   * Prefers the built-in crypto.randomUUID(); falls back to a
   * timestamp+random string for older runtimes.
   */
  _generateId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return "block-" + window.crypto.randomUUID();
    }
    return (
      "block-" + Date.now() + "-" + Math.random().toString(36).substring(2, 11)
    );
  }

  /**
   * Re-renders all blocks in the container.
   */
  async _renderAllBlocks(generation = this.documentGeneration) {
    // A full re-render rebuilds every block's DOM, including the block in
    // edit mode. Its textarea is recreated from block.content, so sync the
    // uncommitted text first; otherwise deleting or moving another block
    // discards text the user just typed or pasted.
    if (this.activeEditBlock?.textarea) {
      this.activeEditBlock.content = this.activeEditBlock.textarea.value;
    }
    this.container.innerHTML = "";
    for (const block of this.blocks) {
      if (generation !== this.documentGeneration) return;
      await this._renderBlock(block);
    }
  }

  /**
   * Renders a single block (creates its DOM element).
   */
  async _renderBlock(block) {
    const generation = this.documentGeneration;
    const renderToken = (block.renderToken || 0) + 1;
    block.renderToken = renderToken;

    // Remove old element if it exists
    if (block.element && block.element.parentNode) {
      block.element.remove();
    }

    // Create the block container
    const blockEl = document.createElement("div");
    blockEl.className = "block";
    blockEl.dataset.blockId = block.id;
    blockEl.dataset.blockKind = block.kind || "markdown";
    blockEl.classList.toggle("frontmatter-block", block.kind === "frontmatter");
    blockEl.classList.toggle("selected", this.selectedBlockIds.has(block.id));

    if (block.mode === "edit") {
      blockEl.classList.add("editing");
      this._buildEditMode(blockEl, block);
    } else {
      await this._buildRenderMode(blockEl, block);
    }

    // A newer render may have started while markdown was being converted.
    // Do not let this stale render replace the block's current DOM reference.
    if (
      generation !== this.documentGeneration ||
      block.renderToken !== renderToken
    ) {
      return;
    }

    // Add plus buttons (visible on hover via CSS)
    this._addPlusButtons(blockEl, block.id);

    block.element = blockEl;
    this._notifyBlockDomChange(block.id);
    this._insertBlockElement(blockEl, block);
  }

  /**
   * Inserts the element at the block's correct position in the list.
   * (appendChild would dump it at the end, making blocks "jump" to the
   * bottom whenever they switch between edit and render mode.)
   */
  _insertBlockElement(blockEl, block) {
    const nextBlock = this.blocks[this.blocks.indexOf(block) + 1];
    if (
      nextBlock &&
      nextBlock.element &&
      nextBlock.element.parentNode === this.container
    ) {
      this.container.insertBefore(blockEl, nextBlock.element);
    } else {
      this.container.appendChild(blockEl);
    }
  }

  /**
   * Builds the edit mode UI: textarea, toolbar, tick button.
   */
  _buildEditMode(blockEl, block) {
    const editorSurface = document.createElement("div");
    editorSurface.className = "block-editor-surface";

    // Textarea for editing markdown
    const textarea = document.createElement("textarea");
    textarea.className = "block-textarea";
    textarea.value = block.content;
    textarea.placeholder =
      block.kind === "frontmatter"
        ? "---\nkey: value\n---"
        : "Start typing markdown...";
    textarea.spellcheck = false;

    // Auto-resize as user types
    textarea.addEventListener("input", () => {
      this._autoResizeTextarea(textarea);
      this._notifyChange("edit", "input", null, {
        blockId: block.id,
        blockContent: textarea.value,
      });
    });
    textarea.addEventListener("scroll", () =>
      this._notifyBlockDomChange(block.id),
    );

    // Keyboard handling inside the editor:
    //   Enter       -> normal newline (default textarea behavior, no handler needed)
    //   Shift+Enter -> render the block and insert a new block below it
    textarea.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && e.shiftKey) {
        e.preventDefault();
        this.renderBlock(block.id).then(() => {
          this.addBlockRelative(block.id, 1, "", true);
        });
      }
    });

    editorSurface.appendChild(textarea);
    blockEl.appendChild(editorSurface);
    block.textarea = textarea;

    // Apply the persisted line-wrap preference.
    this._applyLineWrap(
      block,
      EditorSettings.get(EditorSettings.LINE_WRAP, true),
    );

    // Toolbar for formatting
    const toolbarEl = this.toolbar.createToolbar(
      textarea,
      () => this.removeBlock(block.id),
      {
        onToggleLineWrap: (enabled) => this._applyLineWrap(block, enabled),
        kind: block.kind,
      },
    );
    blockEl.appendChild(toolbarEl);

    // Tick button to confirm/render
    const tickBtn = document.createElement("button");
    tickBtn.className = "block-tick";
    tickBtn.type = "button";
    tickBtn.title = "Render (Shift+Enter)";
    tickBtn.setAttribute("aria-label", "Render (Shift+Enter)");
    IconLoader.load("icons/check.svg", tickBtn);
    tickBtn.addEventListener("click", () => this.renderBlock(block.id));
    blockEl.appendChild(tickBtn);

    // Defer the initial auto-resize until the textarea has been laid out.
    // Focusing here is intentionally omitted: it caused unexpected scroll
    // behavior.
    setTimeout(() => this._autoResizeTextarea(textarea), 0);
  }

  /**
   * Applies the line-wrap preference to a block being edited. When off, the
   * textarea stops soft-wrapping and shows a horizontal scrollbar instead.
   */
  _applyLineWrap(block, wrapOn) {
    if (!block?.textarea) return;
    block.textarea.wrap = wrapOn ? "soft" : "off";
    block.textarea
      .closest(".block-editor-surface")
      ?.classList.toggle("nowrap", !wrapOn);
    // Wrapping changes the content height, so recompute the textarea size
    // and re-align the search highlight layer with the new layout.
    this._autoResizeTextarea(block.textarea);
    this._notifyBlockDomChange(block.id);
  }

  /**
   * Re-reads the persisted editor preferences and applies them to the block
   * currently in edit mode. Called when another window changes a setting
   * (localStorage "storage" event), mirroring the theme sync.
   */
  applyEditorPreferences() {
    const block = this.activeEditBlock;
    if (!block?.textarea) return;
    this._applyLineWrap(
      block,
      EditorSettings.get(EditorSettings.LINE_WRAP, true),
    );
  }

  /**
   * Builds the render mode UI: compiled HTML.
   * Empty (or whitespace-only) blocks show a grey placeholder instead,
   * so the user can see the block exists and knows to click it.
   */
  async _buildRenderMode(blockEl, block) {
    if (block.kind !== "frontmatter") {
      this._attachDragAndDrop(blockEl, block);
    }

    const renderedDiv = document.createElement("div");
    renderedDiv.className = "block-rendered";
    await this._renderBlockHtml(renderedDiv, block);
    this._resolveImageUrls(renderedDiv);
    this._attachRenderedClickHandler(renderedDiv, block);

    blockEl.appendChild(renderedDiv);
    block.renderedDiv = renderedDiv;

    // Render-mode delete action, revealed when the block is hovered.
    const deleteBtn = document.createElement("button");
    deleteBtn.className = "render-delete-btn";
    deleteBtn.type = "button";
    deleteBtn.title = "Delete Block";
    deleteBtn.setAttribute("aria-label", "Delete Block");
    IconLoader.load("icons/trash.svg", deleteBtn);
    deleteBtn.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.removeBlock(block.id);
    });
    blockEl.appendChild(deleteBtn);
  }

  /**
   * Makes a rendered block draggable. Dropping onto another block reorders
   * the document; the midpoint of the target decides before/after. When the
   * dragged block belongs to a multi-block selection, the whole selection
   * moves together as one contiguous group.
   */
  _attachDragAndDrop(blockEl, block) {
    blockEl.draggable = true;
    blockEl.addEventListener("dragstart", (event) => {
      this.draggedBlockIds = this.selectedBlockIds.has(block.id)
        ? this._getMovableIds(this.selectedBlockIds)
        : [block.id];
      this.draggedBlockId = block.id;
      this.suppressNextRenderClick = true;

      const draggedSet = new Set(this.draggedBlockIds);
      for (const draggedBlock of this.blocks) {
        if (draggedSet.has(draggedBlock.id)) {
          draggedBlock.element?.classList.add("dragging");
        }
      }

      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", block.id);
      this.lastDragClientY = event.clientY;
      this._startDragScroll();
    });
    blockEl.addEventListener("dragover", (event) => {
      if (
        this.draggedBlockIds.length === 0 ||
        this.draggedBlockIds.includes(block.id)
      ) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      const midpoint =
        blockEl.getBoundingClientRect().top + blockEl.offsetHeight / 2;
      blockEl.classList.toggle("drag-over-top", event.clientY < midpoint);
      blockEl.classList.toggle("drag-over-bottom", event.clientY >= midpoint);
    });
    blockEl.addEventListener("dragleave", (event) => {
      if (!blockEl.contains(event.relatedTarget)) {
        blockEl.classList.remove("drag-over-top", "drag-over-bottom");
      }
    });
    blockEl.addEventListener("drop", (event) => {
      event.preventDefault();
      if (
        this.draggedBlockIds.length === 0 ||
        this.draggedBlockIds.includes(block.id)
      ) {
        return;
      }
      const midpoint =
        blockEl.getBoundingClientRect().top + blockEl.offsetHeight / 2;
      const targetIndex = this.blocks.findIndex((item) => item.id === block.id);
      this._moveBlocks(
        this.draggedBlockIds,
        event.clientY < midpoint ? targetIndex : targetIndex + 1,
      );
      this._clearDragState();
    });
    blockEl.addEventListener("dragend", () => {
      this._clearDragState();
      setTimeout(() => {
        this.suppressNextRenderClick = false;
      }, 0);
    });
  }

  /**
   * Fills the rendered div with the block's compiled HTML, or with a grey
   * placeholder when the block is empty. The content-keyed cache avoids
   * reconverting unchanged blocks on mode toggles and full-document
   * re-renders.
   */
  async _renderBlockHtml(renderedDiv, block) {
    if (block.kind === "frontmatter") {
      renderedDiv.appendChild(Frontmatter.createCodeBlock(block.content));
      return;
    }

    if (block.content.trim() === "") {
      // Placeholder for empty blocks
      const placeholder = document.createElement("span");
      placeholder.className = "block-placeholder";
      placeholder.textContent = "Click here and start typing ...";
      renderedDiv.appendChild(placeholder);
      return;
    }

    // Convert markdown to HTML using our modular converter.
    try {
      if (block.renderCache?.content === block.content) {
        renderedDiv.innerHTML = block.renderCache.html;
      } else {
        const html = await window.markdownConverter.convert(block.content);
        renderedDiv.innerHTML = html;
        block.renderCache = { content: block.content, html };
      }
    } catch (error) {
      console.error("Failed to render markdown:", error);
      EditorUtils.dispatchEditorStatus("Rendering failed", true);
      renderedDiv.textContent = block.content;
    }
  }

  /**
   * Links should be opened by the operating system's default browser, not
   * navigated inside this Electron window. Other clicks still edit the block.
   */
  _attachRenderedClickHandler(renderedDiv, block) {
    renderedDiv.addEventListener("click", (event) => {
      const clickedElement =
        event.target instanceof Element
          ? event.target
          : event.target.parentElement;
      const link = clickedElement && clickedElement.closest("a");

      if (link && renderedDiv.contains(link)) {
        event.preventDefault();
        event.stopPropagation();

        // The href attribute preserves the Markdown author's raw reference.
        // Relative links are resolved and validated in the main process,
        // against the opened document's folder.
        const rawHref = link.getAttribute("href") || "";
        if (this._isRelativeReference(rawHref)) {
          window.api
            .openLocalLink(rawHref)
            .then((result) => {
              if (!result?.success) {
                console.warn("Local link was not opened:", result?.error);
              }
            })
            .catch((error) => {
              console.warn("Local link was not opened:", error);
            });
          return;
        }

        window.api
          .openExternalLink(link.href)
          .then((result) => {
            if (!result.success) {
              console.warn("Link was not opened:", result.error);
              EditorUtils.dispatchEditorStatus(
                "Link could not be opened",
                true,
              );
            }
          })
          .catch(() => {
            EditorUtils.dispatchEditorStatus("Link could not be opened", true);
          });
        return;
      }

      if (this.suppressNextRenderClick) {
        this.suppressNextRenderClick = false;
        return;
      }
      this.editBlock(block.id);
    });
  }

  /**
   * Whether an href is a relative reference to a local file (no protocol,
   * no fragment-only anchor). Such links are opened via the main process,
   * which resolves them against the document folder and whitelists images.
   */
  _isRelativeReference(href) {
    return (
      Boolean(href) && !href.startsWith("#") && !URL_PROTOCOL_PATTERN.test(href)
    );
  }

  /**
   * Resolves relative image sources against the opened document's folder.
   * The Markdown content is never modified. Sources that would escape the
   * document folder (for example via "../") are left unresolved.
   */
  _resolveImageUrls(renderedDiv) {
    if (!this.documentDirectory || !renderedDiv) return;

    const baseUrl =
      "file:///" + this.documentDirectory.replace(/\\/g, "/") + "/";

    renderedDiv.querySelectorAll("img").forEach((img) => {
      const src = img.getAttribute("src");
      if (!src || src.startsWith("#")) return;

      if (URL_PROTOCOL_PATTERN.test(src)) {
        // Windows-absolute paths (C:\...) look like a protocol but are local
        // files; convert them to file URLs the same way the toolbar does.
        if (/^[A-Za-z]:[\\/]/.test(src)) {
          img.src = "file:///" + encodeURI(src.replace(/\\/g, "/"));
        }
        return;
      }

      const resolved = new URL(src, baseUrl).href;
      if (resolved.startsWith(baseUrl)) {
        img.src = resolved;
      }
    });
  }

  /**
   * Re-resolves image sources in every rendered block. Used when a
   * previously unsaved document gains its first file path, so relative
   * images repair themselves right after the first save.
   */
  refreshImageUrls() {
    for (const block of this.blocks) {
      if (block.renderedDiv) this._resolveImageUrls(block.renderedDiv);
    }
  }

  _moveBlock(id, insertIndex) {
    return this._moveBlocks([id], insertIndex);
  }

  /**
   * Moves several blocks as one contiguous group. Their relative order is
   * preserved, unselected gaps collapse, and the whole move produces a
   * single render and undo checkpoint.
   * @param {Iterable<string>} ids - Block IDs in any order
   * @param {number} insertIndex - Index in the pre-move block list
   */
  _moveBlocks(ids, insertIndex) {
    return this._enqueueMutation(() => this._moveBlocksNow(ids, insertIndex));
  }

  async _moveBlocksNow(ids, insertIndex) {
    const movingIds = new Set(ids);
    if (movingIds.size === 0) return;

    // Filter this.blocks rather than the incoming IDs so the moving group is
    // always in document order and silently skips stale IDs.
    const movingBlocks = this.blocks.filter(
      (block) => movingIds.has(block.id) && block.kind !== "frontmatter",
    );
    if (movingBlocks.length === 0) return;

    const actualMovingIds = new Set(movingBlocks.map((block) => block.id));
    const requestedIndex = Math.max(
      0,
      Math.min(insertIndex, this.blocks.length),
    );
    const removedBeforeInsertIndex = this.blocks
      .slice(0, requestedIndex)
      .filter((block) => actualMovingIds.has(block.id)).length;
    const remainingBlocks = this.blocks.filter(
      (block) => !actualMovingIds.has(block.id),
    );
    const minimumIndex = remainingBlocks[0]?.kind === "frontmatter" ? 1 : 0;
    const adjustedIndex = Math.max(
      minimumIndex,
      Math.min(
        requestedIndex - removedBeforeInsertIndex,
        remainingBlocks.length,
      ),
    );

    remainingBlocks.splice(adjustedIndex, 0, ...movingBlocks);
    const orderUnchanged = remainingBlocks.every(
      (block, index) => block === this.blocks[index],
    );
    if (orderUnchanged) return;

    this.blocks = remainingBlocks;
    await this._renderAllBlocks();
    this._notifyChange(
      "commit",
      movingBlocks.length === 1 ? "move-block" : "move-blocks",
    );
  }

  _clearDragState() {
    this.draggedBlockId = null;
    this.draggedBlockIds = [];
    this._stopDragScroll();
    this.container
      .querySelectorAll(".dragging, .drag-over-top, .drag-over-bottom")
      .forEach((element) =>
        element.classList.remove(
          "dragging",
          "drag-over-top",
          "drag-over-bottom",
        ),
      );
  }

  /**
   * Runs the edge auto-scroll loop for the duration of a block drag. One
   * scroll update per animation frame, like the margin-drag selection, so
   * the speed ramp stays smooth and consistent between both features.
   */
  _startDragScroll() {
    this._stopDragScroll();
    this.dragScrollAccumulator = 0;
    const frameStep = () => {
      if (!this.draggedBlockId) {
        this.dragScrollAnimationId = null;
        return;
      }
      this._applyDragEdgeScroll();
      this.dragScrollAnimationId = requestAnimationFrame(frameStep);
    };
    this.dragScrollAnimationId = requestAnimationFrame(frameStep);
  }

  _stopDragScroll() {
    if (this.dragScrollAnimationId !== null) {
      cancelAnimationFrame(this.dragScrollAnimationId);
      this.dragScrollAnimationId = null;
    }
  }

  /**
   * Scrolls when the drag pointer rests near the top/bottom viewport edge.
   * Uses behavior:"instant" to override the global smooth-scroll CSS (see
   * SelectionManager._applyEdgeScroll) and a fractional accumulator so the
   * speed ramps smoothly instead of jumping between integer steps.
   */
  _applyDragEdgeScroll() {
    const velocity = EditorUtils.edgeScrollVelocity(this.lastDragClientY);
    if (velocity === 0) {
      this.dragScrollAccumulator = 0;
      return;
    }
    this.dragScrollAccumulator += velocity;
    const step = Math.trunc(this.dragScrollAccumulator);
    this.dragScrollAccumulator -= step;
    if (step !== 0) {
      window.scrollBy({ top: step, behavior: "instant" });
    }
  }

  /**
   * Adds plus buttons above and below the block for inserting new blocks.
   */
  _addPlusButtons(blockEl, blockId) {
    const block = this.blocks.find((item) => item.id === blockId);
    if (block?.kind !== "frontmatter") {
      // Plus button above
      const plusTop = document.createElement("button");
      plusTop.className = "block-plus block-plus-top";
      plusTop.title = "Insert block above";
      plusTop.setAttribute("aria-label", "Insert block above");
      IconLoader.load("icons/plus.svg", plusTop);
      plusTop.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.addBlockRelative(blockId, 0, "", true);
      });
      blockEl.appendChild(plusTop);
    }

    // Plus button below
    const plusBottom = document.createElement("button");
    plusBottom.className = "block-plus block-plus-bottom";
    plusBottom.title = "Insert block below";
    plusBottom.setAttribute("aria-label", "Insert block below");
    IconLoader.load("icons/plus.svg", plusBottom);
    plusBottom.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.addBlockRelative(blockId, 1, "", true);
    });
    blockEl.appendChild(plusBottom);
  }

  /**
   * Auto-resizes a textarea to fit its content.
   * No scrollbars, no width changes — just smooth vertical growth.
   */
  _autoResizeTextarea(textarea) {
    // Resetting to "auto" momentarily collapses the textarea. For blocks
    // taller than the window that shrinks the document, so the browser
    // clamps window.scrollY and the view jumps toward the top of the block
    // on every keypress. The collapsed state is never painted (it happens
    // and is undone within one JS task), but the scroll clamp persists.
    // Restore the scroll position after the final height is applied.
    // behavior: "instant" overrides the global `scroll-behavior: smooth`
    // on <html> (styles.css), which would otherwise animate the restore.
    // The browser's caret-reveal runs after input handlers, so the caret
    // still scrolls into view when it genuinely leaves the viewport.
    const scrollX = window.scrollX;
    const scrollY = window.scrollY;
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
    // With line wrap off, a visible horizontal scrollbar eats into the
    // content box; grow the textarea by its thickness so the last line is
    // not clipped (overflow-y stays hidden).
    if (
      textarea.closest(".block-editor-surface")?.classList.contains("nowrap")
    ) {
      const hScrollbar = textarea.offsetHeight - textarea.clientHeight;
      if (hScrollbar > 0) {
        textarea.style.height = textarea.scrollHeight + hScrollbar + "px";
      }
    }
    if (window.scrollX !== scrollX || window.scrollY !== scrollY) {
      window.scrollTo({ left: scrollX, top: scrollY, behavior: "instant" });
    }
  }

  /**
   * Handles clicks outside any block to switch back to render mode.
   */
  _handleDocumentClick(event) {
    if (!this.activeEditBlock) return;

    const target = event.target instanceof Element ? event.target : null;
    if (
      target?.closest("#search-control, #search-btn, #toc-control, #toc-panel")
    ) {
      return;
    }

    // A drag selection can start inside the textarea and finish outside the
    // block. It still produces a click event, but it is not an outside click
    // in the editing sense, so leave the block in edit mode.
    if (this.selectionStartedInsideBlock) {
      this.selectionStartedInsideBlock = false;
      return;
    }

    const clickedBlock = event.target.closest(".block");
    if (
      !clickedBlock ||
      clickedBlock.dataset.blockId !== this.activeEditBlock.id
    ) {
      this.renderBlock(this.activeEditBlock.id);
    }
  }

  /**
   * Notifies the change callback with a captured committed document snapshot.
   */
  _notifyChange(
    type = "edit",
    reason = type,
    previousContent = null,
    metadata = {},
  ) {
    if (type === "edit") {
      this._editSinceLastCommit = true;
    } else if (type === "commit") {
      this._editSinceLastCommit = false;
    }
    const change = {
      type,
      reason,
      content:
        type === "commit" ? this.serialize() : (metadata.blockContent ?? null),
      previousContent,
      ...metadata,
    };
    this._changeCallbacks.forEach((callback) => callback(change));
  }
}

// Export for use in other modules
window.BlockManager = BlockManager;
