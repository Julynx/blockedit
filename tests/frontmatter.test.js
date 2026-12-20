// Unit tests for renderer/frontmatter.js.
// Run with: node tests/frontmatter.test.js

const assert = require("assert");

const Frontmatter = require("../renderer/frontmatter");

let passed = 0;
let failed = 0;
const failures = [];

function check(name, callback) {
  try {
    callback();
    passed++;
    console.log(`  ok - ${name}`);
  } catch (error) {
    failed++;
    failures.push(name);
    console.error(`  FAIL - ${name} (${error.message})`);
  }
}

const sampleFrontmatter = [
  "---",
  "name: boceto",
  "description: Render a single card image from structured data.",
  "---",
  "",
  "# boceto guide",
  "",
  "Body text.",
].join("\n");

console.log("frontmatter tests");

check("extracts leading frontmatter and body", () => {
  const extracted = Frontmatter.extract(sampleFrontmatter);
  assert.ok(extracted);
  assert.strictEqual(
    extracted.raw,
    [
      "---",
      "name: boceto",
      "description: Render a single card image from structured data.",
      "---",
    ].join("\n"),
  );
  assert.strictEqual(
    extracted.inner,
    [
      "name: boceto",
      "description: Render a single card image from structured data.",
    ].join("\n"),
  );
  assert.strictEqual(extracted.body, "\n# boceto guide\n\nBody text.");
});

check("returns null without leading frontmatter", () => {
  assert.strictEqual(Frontmatter.extract("# Title\n\nBody"), null);
});

check("returns null when closing fence is missing", () => {
  assert.strictEqual(Frontmatter.extract("---\nname: x\n# Title"), null);
});

check("does not treat a later horizontal rule as frontmatter", () => {
  assert.strictEqual(Frontmatter.extract("Text\n\n---\nname: x\n---"), null);
});

check("handles CRLF and BOM line endings", () => {
  const extracted = Frontmatter.extract(
    "\uFEFF---\r\nname: x\r\n---\r\n# Heading",
  );
  assert.ok(extracted);
  assert.strictEqual(extracted.raw, "---\nname: x\n---");
  assert.strictEqual(extracted.body, "# Heading");
});

check("keeps blank lines inside the YAML region", () => {
  const extracted = Frontmatter.extract(
    ["---", "name: x", "", "nested:", "  key: value", "---", "Body"].join(
      "\n",
    ),
  );
  assert.ok(extracted);
  assert.ok(extracted.inner.includes("\n\nnested:"));
  assert.strictEqual(extracted.body, "Body");
});

check("accepts dots as the closing fence", () => {
  const extracted = Frontmatter.extract("---\nname: x\n...\nBody");
  assert.ok(extracted);
  assert.strictEqual(extracted.raw, "---\nname: x\n...");
  assert.strictEqual(extracted.body, "Body");
});

check("supports an empty frontmatter region", () => {
  const extracted = Frontmatter.extract("---\n---\nBody");
  assert.ok(extracted);
  assert.strictEqual(extracted.inner, "");
  assert.strictEqual(extracted.raw, "---\n---");
});

check("preserves malformed YAML verbatim", () => {
  const extracted = Frontmatter.extract("---\nname: [unclosed\n---\nBody");
  assert.ok(extracted);
  assert.strictEqual(extracted.raw, "---\nname: [unclosed\n---");
  assert.strictEqual(extracted.inner, "name: [unclosed");
  assert.strictEqual(extracted.body, "Body");
});

if (failed > 0) {
  console.error(`\n${failed} failed, ${passed} passed: ${failures.join(", ")}`);
  process.exitCode = 1;
} else {
  console.log(`\n${passed} passed`);
}
