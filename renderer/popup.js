// popup.js - Generic Anchored Popup
// One shared implementation of the popup lifecycle used by the toolbar's
// menus and popovers: position under an anchor element, ignore clicks
// inside, close on the next outside click, and clean up listeners.
//
// Every popup carries the "anchored-popup" marker class. Popups are
// attached to document.body (outside the block that owns them), so other
// components must treat clicks and presses inside an ".anchored-popup" as
// inside-the-app interactions, not as outside-the-block ones.

class Popup {
  constructor() {
    this.activeElement = null;
    this._onCancel = null;
    this._onClose = null;
    this._cancelled = true;
    this._boundOutsideClick = null;
    this._outsideClickTimer = null;
    this._boundReposition = null;
  }

  /**
   * Positions a popup below its anchor, centered or left-aligned, while
   * keeping it inside the viewport horizontally.
   *
   * @param {HTMLElement} element - Popup element
   * @param {HTMLElement} anchorEl - Anchor element
   * @param {string} align - "left" or "center"
   */
  _position(element, anchorEl, align) {
    const margin = 8;
    const anchorRect = anchorEl.getBoundingClientRect();
    const viewportWidth =
      document.documentElement.clientWidth || window.innerWidth;
    element.style.maxWidth = `${Math.max(0, viewportWidth - margin * 2)}px`;
    const popupRect = element.getBoundingClientRect();
    const maxLeft = Math.max(margin, viewportWidth - margin - popupRect.width);
    let left =
      align === "center"
        ? anchorRect.left + anchorRect.width / 2 - popupRect.width / 2
        : anchorRect.left;

    left = Math.min(Math.max(left, margin), maxLeft);
    element.style.left = `${left}px`;
    element.style.top = `${anchorRect.bottom + 8}px`;
  }

  /**
   * Opens a popup anchored below anchorEl, closing any previous one. A
   * popup replaced this way counts as cancelled (its onCancel runs).
   *
   * @param {HTMLElement} anchorEl - Element the popup is positioned under
   * @param {function(HTMLElement): (HTMLElement|undefined)} buildContent -
   *   Fills the popup element; may return an element to focus once attached
   * @param {Object} options - onCancel: called when closed without confirm();
   *   onClose: called whenever an open popup closes; align: "left" (default)
   *   or "center" relative to the anchor
   * @returns {HTMLElement} The popup element (already attached to the DOM)
   */
  open(
    anchorEl,
    buildContent,
    { onCancel = null, onClose = null, align = "left" } = {},
  ) {
    this.close();

    const element = document.createElement("div");
    // Clicks inside the popup must not count as outside clicks (they would
    // close the popup and look like clicks outside the edited block).
    element.addEventListener("click", (event) => event.stopPropagation());

    const focusTarget = buildContent(element);
    // Marker class for "floating UI owned by the app" (added after
    // buildContent because the builders overwrite className). Lets the
    // margin-press handler exclude popups from outside-the-block presses.
    element.classList.add("anchored-popup");
    document.body.appendChild(element);
    this.activeElement = element;
    this._position(element, anchorEl, align);
    this._boundReposition = () => this._position(element, anchorEl, align);
    window.addEventListener("resize", this._boundReposition);
    this._onCancel = onCancel;
    this._onClose = onClose;
    this._cancelled = true;

    // Defer the outside-click listener so the click that opened the popup
    // does not immediately close it. The timer is tracked so a popup closed
    // before the next task cannot leave a stale listener behind.
    this._outsideClickTimer = setTimeout(() => {
      this._outsideClickTimer = null;
      if (this.activeElement !== element) return;
      this._boundOutsideClick = () => this.close();
      document.addEventListener("click", this._boundOutsideClick, {
        once: true,
      });
    }, 0);

    focusTarget?.focus();
    return element;
  }

  /**
   * Closes the popup as a confirmation: onCancel is NOT called.
   */
  confirm() {
    this._cancelled = false;
    this.close();
  }

  /**
   * Closes the popup if open. A popup closed without confirm() first is
   * treated as cancelled and its onCancel callback runs.
   */
  close() {
    if (this._outsideClickTimer !== null) {
      clearTimeout(this._outsideClickTimer);
      this._outsideClickTimer = null;
    }
    if (this.activeElement) {
      this.activeElement.remove();
      this.activeElement = null;
      if (this._cancelled && this._onCancel) this._onCancel();
      this._onCancel = null;
      if (this._onClose) this._onClose();
      this._onClose = null;
      this._cancelled = true;
    }
    if (this._boundOutsideClick) {
      document.removeEventListener("click", this._boundOutsideClick);
      this._boundOutsideClick = null;
    }
    if (this._boundReposition) {
      window.removeEventListener("resize", this._boundReposition);
      this._boundReposition = null;
    }
  }

  /**
   * Whether this popup is currently attached to the document.
   *
   * @returns {boolean}
   */
  isOpen() {
    return Boolean(this.activeElement);
  }
}

Popup.OVERLAY_OPEN_EVENT = "editor-overlay-open";

/**
 * Broadcasts that an application overlay is opening. Other overlays listen
 * through Popup.onOtherOpen and close themselves.
 *
 * @param {Object} source - Owner instance that is opening
 */
Popup.announceOpen = (source) => {
  document.dispatchEvent(
    new CustomEvent(Popup.OVERLAY_OPEN_EVENT, { detail: { source } }),
  );
};

/**
 * Runs callback whenever an overlay owned by another source opens.
 *
 * @param {Object} source - Owner instance to ignore
 * @param {function(): void} callback
 * @returns {function(): void} Unsubscribe function
 */
Popup.onOtherOpen = (source, callback) => {
  const listener = (event) => {
    if (event.detail?.source !== source) callback();
  };
  document.addEventListener(Popup.OVERLAY_OPEN_EVENT, listener);
  return () => document.removeEventListener(Popup.OVERLAY_OPEN_EVENT, listener);
};

// Export for use in other modules
window.Popup = Popup;
