// toast.js - External File Change Banner
// One non-blocking banner, shown at the top of the editor when the open file
// is modified or deleted by another program. It offers the caller's actions
// (Reload / Overwrite), stays visible until the user acts on it or dismisses
// it, and is replaced in place when a new event arrives.

class Toast {
  constructor() {
    this.element = null;
  }

  /**
   * Shows the banner, replacing any visible one.
   * @param {string} message - Text shown in the banner
   * @param {Array<{label: string, onClick: function}>} actions - Buttons in
   *   display order; clicking one dismisses the banner first
   */
  show(message, actions) {
    this.dismiss();

    const element = document.createElement("div");
    element.className = "external-change-banner";
    element.setAttribute("role", "alert");

    const text = document.createElement("span");
    text.className = "external-change-message";
    text.textContent = message;
    element.appendChild(text);

    const buttonGroup = document.createElement("div");
    buttonGroup.className = "external-change-actions";
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "external-change-btn";
      button.textContent = action.label;
      button.addEventListener("click", () => {
        this.dismiss();
        action.onClick();
      });
      buttonGroup.appendChild(button);
    }
    element.appendChild(buttonGroup);

    const dismissButton = document.createElement("button");
    dismissButton.type = "button";
    dismissButton.className = "external-change-dismiss";
    dismissButton.title = "Dismiss";
    dismissButton.setAttribute("aria-label", "Dismiss notification");
    dismissButton.addEventListener("click", () => this.dismiss());
    IconLoader.load("icons/close.svg", dismissButton);
    element.appendChild(dismissButton);

    document.body.appendChild(element);
    this.element = element;
  }

  /**
   * Removes the banner if one is visible.
   */
  dismiss() {
    this.element?.remove();
    this.element = null;
  }
}

// Export for use in other modules
window.Toast = Toast;
