// frontmatter.js - Frontmatter Region Detection and Code Block Rendering
// Keeps a leading fenced YAML region as one raw block without parsing it.

const Frontmatter = (() => {
  const OPENING_FENCE = /^---[ \t]*$/;
  const CLOSING_FENCE = /^(?:---|\.\.\.)[ \t]*$/;

  /**
   * Splits a leading fenced frontmatter region from the Markdown body.
   * Returns null when the text does not begin with a closed frontmatter
   * region.
   *
   * @param {string} markdown - Document or block source
   * @returns {{raw: string, inner: string, body: string} | null}
   */
  function extract(markdown) {
    if (typeof markdown !== "string") return null;

    const source = markdown.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
    const lines = source.split("\n");

    if (lines.length < 2 || !OPENING_FENCE.test(lines[0])) return null;

    let closingIndex = -1;
    for (let index = 1; index < lines.length; index += 1) {
      if (CLOSING_FENCE.test(lines[index])) {
        closingIndex = index;
        break;
      }
    }
    if (closingIndex === -1) return null;

    return {
      raw: lines.slice(0, closingIndex + 1).join("\n"),
      inner: lines.slice(1, closingIndex).join("\n"),
      body: lines.slice(closingIndex + 1).join("\n"),
    };
  }

  /**
   * Builds a plain code block showing the raw frontmatter source.
   *
   * @param {string} raw - Fenced frontmatter source
   * @returns {HTMLElement}
   */
  function createCodeBlock(raw) {
    const pre = document.createElement("pre");
    pre.className = "frontmatter-code";
    const code = document.createElement("code");
    code.textContent = raw;
    pre.appendChild(code);
    return pre;
  }

  return { extract, createCodeBlock };
})();

if (typeof window !== "undefined") {
  window.Frontmatter = Frontmatter;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = Frontmatter;
}
