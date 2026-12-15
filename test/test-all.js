const {
  SDOC_FORMAT_VERSION,
  parseSdoc,
  extractMeta,
  renderFragment,
  renderTextParagraphs,
  renderHtmlBody,
  renderHtmlDocumentFromParsed,
  renderHtmlDocument,
  formatSdoc,
  slugify,
  inferType,
  listSections,
  extractSection,
  extractAbout,
  isAboutEmpty,
  stripAboutScopes,
  getDocumentScope,
  foldRootSiblings,
  SIGNPOST_IDS,
  EXPORT_HIDDEN_SIGNPOST_IDS,
  RESERVED_SCOPE_IDS,
  getSignpost,
  isSignpostEmpty,
  stripSignposts,
  hiddenSignposts,
  extractSignpost,
  extractSignposts,
  extractRelatedResources,
  resourceKind,
  hasUrlScheme,
  extractReadingGuide,
  validateSignposts,
  fixSignpostOrder,
  RESERVED_ORDER,
  extractDataBlocks,
  KNOWN_SCOPE_TYPES,
  parseInline,
  renderKatex,
  collectAllIds,
  collectInlineRefs,
  collectCitationDefinitions,
  validateRefs,
  validateCitations,
  sanitizeSvg,
  readableTextColor
} = require("../src/sdoc.js");
const { buildKnowledgeSkeleton } = require("../src/knowledge-template.js");
const fs = require("fs");
const path = require("path");

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log("  PASS: " + name); }
  catch (e) { fail++; console.log("  FAIL: " + name + " — " + e.message); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

// ============================================================
// An unclosed scope

test("a scope opened with a brace and never closed is an error", () => {
  // It used to end silently at EOF, which is the worst answer available: the
  // scopes after it parse as its children, so the document reports as clean
  // with the wrong tree, and nothing downstream can see it because everything
  // downstream reads the tree.
  const r = parseSdoc("# A @a {\n    # B @b {\n        x\n\n    # C @c {\n        y\n    }\n}\n");
  assert(r.errors.length === 1, "one error, got " + r.errors.length);
  assert(/never closed/.test(r.errors[0].message), r.errors[0].message);
  // The outermost scope is the one that reaches EOF unclosed: @b is closed by
  // the brace meant for @a. Which brace the author forgot cannot be known, so
  // the report names the scope that is demonstrably still open rather than
  // guessing at the one they meant.
  assert(r.errors[0].line === 1, "names the outermost unclosed scope, got line " + r.errors[0].line);
});

test("the error names the line the scope opened on, not the end of the file", () => {
  const r = parseSdoc("# A @a {\n    x\n}\n\n# B @b {\n    y\n");
  assert(r.errors.length === 1, "one error");
  assert(r.errors[0].line === 5, "line 5, got " + r.errors[0].line);
});

test("a well-formed document reports nothing", () => {
  const r = parseSdoc("# A @a {\n    # B @b {\n        x\n    }\n\n    # C @c {\n        y\n    }\n}\n");
  assert(r.errors.length === 0, "no errors: " + JSON.stringify(r.errors));
  assert(r.nodes[0].children.filter((c) => c.type === "scope").length === 2, "@b and @c are siblings");
});

test("a braceless scope still ends at EOF without complaint", () => {
  // A scope that never opened a brace is not missing one. This is the
  // distinction the check turns on, and the reason it is not simply counting.
  assert(parseSdoc("# A @a\n    Some content.\n").errors.length === 0, "braceless scope");
  assert(parseSdoc("# Title\n\nSome prose.\n").errors.length === 0, "implicit root");
  assert(parseSdoc("# A @a {\n    # B @b\n        text\n}\n").errors.length === 0, "braceless inside braced");
});

test("an unclosed scope no longer swallows the ones after it", () => {
  const bad = parseSdoc("# A @a {\n    # B @b {\n        x\n\n    # C @c {\n        y\n    }\n}\n");
  const b = bad.nodes[0].children.find((c) => c.id === "b");
  // The tree is still built so the error can be reported alongside content,
  // but the document is no longer silently accepted.
  assert(b && b.children.some((c) => c.id === "c"), "c nests under b, which is why this must be reported");
});


// ============================================================
console.log("--- Paragraphs ---");

test("single paragraph", () => {
  const r = parseSdoc("# Doc\n{\n  Hello world.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "paragraph");
  assert(r.nodes[0].children[0].text === "Hello world.");
});

test("two paragraphs separated by blank line", () => {
  const r = parseSdoc("# Doc\n{\n  First.\n\n  Second.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 2);
  assert(r.nodes[0].children[0].text === "First.");
  assert(r.nodes[0].children[1].text === "Second.");
});

test("multi-line paragraph joins lines", () => {
  const r = parseSdoc("# Doc\n{\n  Line one\n  line two\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].text === "Line one line two");
});

// ============================================================
console.log("\n--- Scopes ---");

test("basic scope with heading and body", () => {
  const r = parseSdoc("# Title\n{\n  Body.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].type === "scope");
  assert(r.nodes[0].title === "Title");
  assert(r.nodes[0].hasHeading === true);
});

test("scope with @id", () => {
  const r = parseSdoc("# Title @my-id\n{\n  Body.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].id === "my-id");
  assert(r.nodes[0].title === "Title");
});

test("nested scopes", () => {
  const r = parseSdoc("# Outer\n{\n  # Inner\n  {\n    Deep.\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "scope");
  assert(r.nodes[0].children[0].title === "Inner");
});

test("headingless scope", () => {
  const r = parseSdoc("# Doc\n{\n  {\n    Grouped.\n  }\n}");
  assert(r.errors.length === 0);
  const inner = r.nodes[0].children[0];
  assert(inner.type === "scope");
  assert(inner.hasHeading === false);
});

test("inline block", () => {
  const r = parseSdoc("# Name\n{ John Doe }");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].text === "John Doe");
});

test("empty inline block", () => {
  const r = parseSdoc("# Empty\n{ }");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 0);
});

test("an inline block may hold an inline marker or copy span", () => {
  // Their braces are content, not structure. Without this the line became a
  // paragraph that printed its own braces.
  const marker = parseSdoc("# Morale\n{ Holding at {+nominal+} }");
  assert(marker.errors.length === 0);
  assert(marker.nodes[0].children[0].text === "Holding at {+nominal+}",
    "the marker is kept as content: " + JSON.stringify(marker.nodes[0].children[0]));
  const html = renderHtmlBody("# Morale\n{ Holding at {+nominal+} }");
  assert(html.includes('<span class="sdoc-mark sdoc-mark-positive">nominal</span>'), "and renders as a marker");
  assert(!html.includes("{ Holding"), "with no literal braces: " + html);

  const copy = parseSdoc("# Key\n{ {copy}AB-12{/copy} }");
  assert(copy.nodes[0].children[0].text === "{copy}AB-12{/copy}", JSON.stringify(copy.nodes[0].children[0]));

  // Every one of the seven marker characters.
  for (const c of ["+", "=", "^", "?", "!", "-", "~"]) {
    const r = parseSdoc(`# M\n{ a {${c}b${c}} c }`);
    assert(r.nodes[0].children[0].text === `a {${c}b${c}} c`, `marker ${c}: ` + JSON.stringify(r.nodes[0].children[0]));
  }
});

test("an inline block with a stray brace is still not one", () => {
  // Only braces the inline parser would consume are allowed; anything else
  // leaves the line a paragraph, as the specification says.
  const r = parseSdoc("# Bad\n{\n  { a { b }\n}");
  const para = r.nodes[0].children.find((n) => n.type === "paragraph");
  assert(para && para.text === "{ a { b }", JSON.stringify(r.nodes[0].children));
  // An unclosed marker is not a marker, so its brace still counts.
  const open = parseSdoc("# Open\n{\n  { a {+b }\n}");
  const p2 = open.nodes[0].children.find((n) => n.type === "paragraph");
  assert(p2 && p2.text === "{ a {+b }", JSON.stringify(open.nodes[0].children));
});

test("a line that is one marker from end to end is the marker, not an inline block", () => {
  // Its outer braces are the marker's. After a heading, after a list item and
  // as a list continuation, it stays a marked line in the paragraph or item.
  const warn = renderHtmlBody("# Deploy\n{!Never run {copy}x{/copy} on prod!}\nMore text.");
  assert(warn.includes('<span class="sdoc-mark sdoc-mark-warning">Never run '), "the warning mark is kept: " + warn);
  assert(!warn.includes("!Never run"), "and its ! is not printed: " + warn);
  const deploy = parseSdoc("# Deploy\n{!Never run {copy}x{/copy} on prod!}\nMore text.");
  assert(deploy.nodes.length === 1 && deploy.nodes[0].title === "Deploy", "More text. stays in Deploy: " + JSON.stringify(deploy.nodes.map((n) => n.title || n.type)));

  const note = renderHtmlBody("# Status\n{^Note: build is {+green+}^}");
  assert(note.includes('<span class="sdoc-mark sdoc-mark-note">Note: build is '), note);

  const item = renderHtmlBody("{[.]\n    - First item\n    {~see {+this+}~}\n}");
  assert(item.includes("<mark") && !item.includes("~see"), "a continuation keeps its highlight: " + item);

  // With nothing nested, too: this printed `!careful!` before.
  const plain = renderHtmlBody("# H\n{!careful!}");
  assert(plain.includes('<span class="sdoc-mark sdoc-mark-warning">careful</span>') && !plain.includes("!careful!"), plain);

  // Still inline blocks: a span that ends before the line does, and a line
  // whose first character after the brace is a marker character but which
  // never closes as a marker.
  assert(parseSdoc("# H\n{{+a+}}").nodes[0].children[0].text === "{+a+}");
  assert(parseSdoc("# H\n{+5 degrees}").nodes[0].children[0].text === "+5 degrees");
});

test("escapes and a copy span's own braces, beside a marker in an inline block", () => {
  // An escaped brace after a marker is text, so the line is still a block.
  assert(parseSdoc("# H\n{ {+a+} \\} }").nodes[0].children[0].text === "{+a+} \\}");
  // An escaped close does not close the marker, so its brace is stray.
  const open = parseSdoc("# H\n{\n  { {+a\\+} }\n}");
  const para = open.nodes[0].children.find((n) => n.type === "paragraph");
  assert(para, "not an inline block: " + JSON.stringify(open.nodes[0].children));
  // A copy span's text is verbatim, braces and all.
  const copy = renderHtmlBody("# Shell\n{ Run {copy}echo ${HOME}{/copy} }");
  assert(copy.includes('data-copy="echo ${HOME}"') && !copy.includes("{ Run"), copy);
});

// ============================================================
console.log("\n--- K&R Brace Style ---");

test("K&R heading scope", () => {
  const r = parseSdoc("# Title {\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Title");
  assert(r.nodes[0].children[0].text === "Content.");
});

test("K&R with @id", () => {
  const r = parseSdoc("# Title @myid {\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].id === "myid");
});

test("K&R bullet list", () => {
  const r = parseSdoc("# List {[.]\n  - A\n  - B\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "list");
  assert(r.nodes[0].children[0].listType === "bullet");
});

test("K&R numbered list", () => {
  const r = parseSdoc("# Steps {[#]\n  1. First\n  2. Second\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].listType === "number");
});

test("K&R table", () => {
  const r = parseSdoc("# Data {[table]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "table");
});

test("K&R on list item", () => {
  const r = parseSdoc("{[.]\n  - Item {\n    Body.\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].items[0].title === "Item");
  assert(r.nodes[0].items[0].children[0].text === "Body.");
});

test("K&R nested scopes", () => {
  const r = parseSdoc("# Outer {\n  # Inner {\n    Deep.\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].title === "Inner");
});

test("mixed K&R and Allman", () => {
  const r = parseSdoc("# A {\n  Content A.\n}\n# B\n{\n  Content B.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "A");
  assert(r.nodes[1].title === "B");
});

// ============================================================
console.log("\n--- Explicit Lists ---");

test("bullet list", () => {
  const r = parseSdoc("{[.]\n  - Apple\n  - Banana\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].type === "list");
  assert(r.nodes[0].listType === "bullet");
  assert(r.nodes[0].items.length === 2);
  assert(r.nodes[0].items[0].title === "Apple");
});

test("numbered list", () => {
  const r = parseSdoc("{[#]\n  1. First\n  2. Second\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].listType === "number");
  assert(r.nodes[0].items.length === 2);
});

test("list item with body block", () => {
  const r = parseSdoc("{[.]\n  - Item\n  {\n    Details.\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].items[0].title === "Item");
  assert(r.nodes[0].items[0].children[0].text === "Details.");
});

test("anonymous list items", () => {
  const r = parseSdoc("{[.]\n  {\n    Body only.\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].items.length === 1);
  assert(r.nodes[0].items[0].hasHeading === false);
});

test("task list checked", () => {
  const r = parseSdoc("{[.]\n  - [x] Done\n}");
  assert(r.errors.length === 0);
  const item = r.nodes[0].items[0];
  assert(item.task && item.task.checked === true);
  assert(item.title === "Done");
});

test("task list unchecked", () => {
  const r = parseSdoc("{[.]\n  - [ ] Pending\n}");
  assert(r.errors.length === 0);
  const item = r.nodes[0].items[0];
  assert(item.task && item.task.checked === false);
});

test("commas between list items are ignored", () => {
  const r = parseSdoc("{[.]\n  - A\n  ,\n  - B\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].items.length === 2);
});

// ============================================================
console.log("\n--- Implicit Lists ---");

test("implicit bullet list", () => {
  const r = parseSdoc("# Doc\n{\n  - One\n  - Two\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "list");
  assert(r.nodes[0].children[0].listType === "bullet");
});

test("implicit numbered list", () => {
  const r = parseSdoc("# Doc\n{\n  1. First\n  2. Second\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "list");
  assert(r.nodes[0].children[0].listType === "number");
});

test("implicit list item with body", () => {
  const r = parseSdoc("# Doc\n{\n  - Item\n  {\n    Body.\n  }\n}");
  assert(r.errors.length === 0);
  const item = r.nodes[0].children[0].items[0];
  assert(item.title === "Item");
  assert(item.children[0].text === "Body.");
});

// ============================================================
console.log("\n--- Tables ---");

test("basic table", () => {
  const r = parseSdoc("{[table]\n  Name | Age\n  Alice | 30\n  Bob | 25\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].type === "table");
  assert(r.nodes[0].headers.length === 2);
  assert(r.nodes[0].headers[0] === "Name");
  assert(r.nodes[0].headers[1] === "Age");
  assert(r.nodes[0].rows.length === 2);
  assert(r.nodes[0].rows[0][0] === "Alice");
});

test("table cell whitespace is trimmed", () => {
  const r = parseSdoc("{[table]\n  Name  |  Age \n   Alice  |  30 \n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].headers[0] === "Name");
  assert(r.nodes[0].rows[0][0] === "Alice");
  assert(r.nodes[0].rows[0][1] === "30");
});

test("escaped pipe in table cell", () => {
  const r = parseSdoc("{[table]\n  Expression | Result\n  \\|x\\| + \\|y\\| | sum of absolutes\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].headers.length === 2);
  assert(r.nodes[0].rows[0][0] === "|x| + |y|", "escaped pipes should become literal: " + r.nodes[0].rows[0][0]);
  assert(r.nodes[0].rows[0][1] === "sum of absolutes");
});

test("escaped pipe renders in HTML", () => {
  const html = renderHtmlDocument("# Doc {\n    {[table]\n        Expr | Value\n        \\|x\\| | 5\n    }\n}", "Test");
  assert(html.includes("|x|"), "escaped pipe should render as literal pipe");
  assert(html.includes("<td"), "should have table cells");
});

test("mix of escaped and unescaped pipes in table", () => {
  const r = parseSdoc("{[table]\n  A | B | C\n  a\\|b | c | d\n}");
  assert(r.nodes[0].rows[0].length === 3, "should have 3 cells");
  assert(r.nodes[0].rows[0][0] === "a|b", "escaped pipe in first cell: " + r.nodes[0].rows[0][0]);
  assert(r.nodes[0].rows[0][1] === "c");
  assert(r.nodes[0].rows[0][2] === "d");
});

// ============================================================
console.log("\n--- Blockquotes ---");

test("basic blockquote", () => {
  const r = parseSdoc("# Doc\n{\n  > A quote.\n  > Another line.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "blockquote");
  assert(r.nodes[0].children[0].paragraphs.length >= 1);
});

test("blockquote with blank line separating paragraphs", () => {
  const r = parseSdoc("# Doc\n{\n  > First.\n  >\n  > Second.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "blockquote");
  assert(r.nodes[0].children[0].paragraphs.length === 2);
});

// ============================================================
console.log("\n--- Code Blocks ---");

test("basic code block", () => {
  const r = parseSdoc("# Doc\n{\n  ```\n  hello\n  ```\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "code");
  assert(r.nodes[0].children[0].text.includes("hello"));
});

test("code block with language tag", () => {
  const r = parseSdoc("# Doc\n{\n  ```javascript\n  const x = 1;\n  ```\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].lang === "javascript");
});

test("code block preserves raw content", () => {
  const r = parseSdoc("# Doc\n{\n  ```\n  # Not a heading\n  { not a brace }\n  @not-a-ref\n  ```\n}");
  assert(r.errors.length === 0);
  const text = r.nodes[0].children[0].text;
  assert(text.includes("# Not a heading"));
  assert(text.includes("{ not a brace }"));
  assert(text.includes("@not-a-ref"));
});

// ============================================================
console.log("\n--- Horizontal Rules ---");

test("horizontal rule with dashes", () => {
  const r = parseSdoc("# Doc\n{\n  Text.\n  ---\n  More text.\n}");
  assert(r.errors.length === 0);
  const types = r.nodes[0].children.map(c => c.type);
  assert(types.includes("hr"));
});

test("horizontal rule with asterisks", () => {
  const r = parseSdoc("# Doc\n{\n  ***\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "hr");
});

test("horizontal rule with underscores", () => {
  const r = parseSdoc("# Doc\n{\n  ___\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "hr");
});

// ============================================================
console.log("\n--- Inline Formatting ---");

test("emphasis", () => {
  const html = renderHtmlDocument("# Doc\n{\n  This is *emphasized*.\n}", "Test");
  assert(html.includes("<em>emphasized</em>"));
});

test("strong", () => {
  const html = renderHtmlDocument("# Doc\n{\n  This is **strong**.\n}", "Test");
  assert(html.includes("<strong>strong</strong>"));
});

test("strikethrough", () => {
  const html = renderHtmlDocument("# Doc\n{\n  This is ~~struck~~.\n}", "Test");
  assert(html.includes("<del>struck</del>"));
});

test("inline code", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Use `console.log`.\n}", "Test");
  assert(html.includes("console.log</code>"));
});

// ============================================================
console.log("\n--- Links and Images ---");

test("markdown link", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Visit [SDOC](https://example.com).\n}", "Test");
  assert(html.includes('href="https://example.com"'));
  assert(html.includes("SDOC"));
});

test("autolink http", () => {
  const html = renderHtmlDocument("# Doc\n{\n  See <https://example.com>.\n}", "Test");
  assert(html.includes('href="https://example.com"'));
});

test("autolink mailto", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Email <mailto:hello@example.com>.\n}", "Test");
  assert(html.includes('href="mailto:hello@example.com"'));
});

test("bare URL autolink", () => {
  const html = renderHtmlDocument("# Doc\n{\n  See https://example.com for details.\n}", "Test");
  assert(html.includes('href="https://example.com"'), "bare URL should become a link");
  assert(html.includes(">https://example.com</a>"), "link text should be the URL");
});

test("bare URL strips trailing punctuation", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Visit https://example.com.\n}", "Test");
  assert(html.includes('href="https://example.com"'), "trailing period should not be in URL");
});

test("bare URL stops at closing paren", () => {
  const html = renderHtmlDocument("# Doc\n{\n  (see https://example.com)\n}", "Test");
  assert(html.includes('href="https://example.com"'), "closing paren should not be in URL");
});

test("bare http URL autolink", () => {
  const html = renderHtmlDocument("# Doc\n{\n  See http://example.com for info.\n}", "Test");
  assert(html.includes('href="http://example.com"'), "http URLs should also autolink");
});

test("bare URL with path", () => {
  const html = renderHtmlDocument("# Doc\n{\n  See https://example.com/path/to/page?q=1&r=2#anchor.\n}", "Test");
  assert(html.includes('href="https://example.com/path/to/page?q=1&amp;r=2#anchor"'), "URL with path, query, and fragment should work");
});

test("image", () => {
  const html = renderHtmlDocument("# Doc\n{\n  ![Alt text](image.png)\n}", "Test");
  assert(html.includes('src="image.png"'));
  assert(html.includes('alt="Alt text"'));
});

// ============================================================
console.log("\n--- References ---");

test("reference renders as link", () => {
  const html = renderHtmlDocument("# Section @sec\n{\n  Hello.\n}\n# Other\n{\n  See @sec.\n}", "Test");
  assert(html.includes('href="#sec"'));
});

// The text of each reference in rendered HTML, in document order.
function refLabels(html) {
  return [...html.matchAll(/<a class="sdoc-ref[^"]*" href="[^"]*">(.*?)<\/a>(?!<\/a>)/g)].map((m) => m[1]);
}

function assertSame(actual, expected) {
  assert(actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

test("reference shows its target's title, with the href unchanged", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # Platform Model @model {\n        x\n    }\n    See @model.\n}\n");
  assert(html.includes('<a class="sdoc-ref" href="#model">Platform Model</a>'), html);
});

test("reference title keeps its inline formatting", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # The `sdoc` *CLI* @cli {\n        x\n    }\n    See @cli.\n}\n");
  assertSame(refLabels(html)[0], 'The <code class="sdoc-inline-code">sdoc</code> <em>CLI</em>');
});

test("reference title drops a link it holds, so no <a> nests in another", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # Read [the docs](https://example.com) @rd {\n        x\n    }\n    See @rd.\n}\n");
  assertSame(refLabels(html)[0], "Read the docs");
});

test("reference title holding a reference shows that one's title, and a cycle stops", () => {
  const html = renderHtmlBody(
    "# Doc @doc {\n    # Model @model {\n        x\n    }\n    # Notes on @model @notes {\n        x\n    }\n" +
    "    # A, see @b @a {\n        x\n    }\n    # B, see @a @b {\n        x\n    }\n    See @notes and @a.\n}\n"
  );
  const para = html.match(/<p[^>]*>See .*?<\/p>/)[0];
  assert(para.includes('href="#notes">Notes on Model</a>'), para);
  assert(para.includes('href="#a">A, see B, see @a</a>'), para);
});

test("reference to a scope with no title shows the @id", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # @untitled {\n        x\n    }\n    See @untitled.\n}\n");
  assertSame(refLabels(html)[0], "@untitled");
});

test("reference to an svg element id shows the @id", () => {
  const html = renderHtmlBody("# Doc @doc {\n    ```svg\n<svg><circle id=\"dot\" r=\"2\"/></svg>\n    ```\n    See @dot.\n}\n");
  assertSame(refLabels(html)[0], "@dot");
});

test("reference to a list item shows the item's text", () => {
  const html = renderHtmlBody("# Doc @doc {\n    {[.]\n        - First step @step\n    }\n    Do @step.\n}\n");
  assertSame(refLabels(html)[0], "First step");
});

test("reference to a reserved scope stays @id, since validateRefs reports it", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # Reading Guide @reading-guide {\n        x\n    }\n    See @reading-guide.\n}\n", { includeSignposts: true });
  assertSame(refLabels(html)[0], "@reading-guide");
});

test("reference matching only a title slug stays @slug, since it does not resolve", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # Project Areas {\n        x\n    }\n    See @project-areas.\n}\n");
  assertSame(refLabels(html)[0], "@project-areas");
});

test("reference to a duplicated id shows the first scope's title, where the link lands", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # First @dup {\n        x\n    }\n    # Second @dup {\n        x\n    }\n    See @dup.\n}\n");
  assertSame(refLabels(html)[0], "First");
});

test("reference in a heading shows its target's title there too", () => {
  const html = renderHtmlBody("# Doc @doc {\n    # Model @model {\n        x\n    }\n    # About @model @rel {\n        x\n    }\n}\n");
  assert(html.includes('<span class="sdoc-toggle"></span>About <a class="sdoc-ref" href="#model">Model</a></h2>'), html);
});

test("reference in a table cell and in the footer shows its target's title", () => {
  const html = renderHtmlDocument(
    "# Meta @meta {\n    footer: Questions go to @contact\n}\n# Doc @doc {\n    # Contact Us @contact {\n        x\n    }\n" +
    "    {[table]\n        Topic | Where\n        Help | @contact\n    }\n}\n",
    "Test"
  );
  assert(html.includes('<td class="sdoc-table-td"><a class="sdoc-ref" href="#contact">Contact Us</a></td>'), "table cell");
  const footer = html.match(/<footer class="sdoc-page-footer">[\s\S]*?<\/footer>/)[0];
  assert(footer.includes('href="#contact">Contact Us</a>'), footer);
});

test("broken reference in preview still shows the warning and the @id", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # Project Areas\n  {\n    x\n  }\n  See @project-areas.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const brokenRefIds = new Set(validateRefs(metaResult.nodes).map((w) => w.id));
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { renderOptions: { brokenRefIds } }
  );
  assert(
    html.includes('<a class="sdoc-ref sdoc-broken-ref" href="#project-areas"><span class="sdoc-broken-icon">⚠</span>@project-areas</a>'),
    "expected the unchanged broken-reference rendering"
  );
});

test("refLabels: \"id\" keeps every reference as @id", () => {
  const src = "# Doc @doc {\n    # Platform Model @model {\n        x\n    }\n    See @model.\n}\n";
  assertSame(refLabels(renderHtmlBody(src, { refLabels: "id" }))[0], "@model");
  assertSame(refLabels(renderHtmlDocument(src, "Test", { refLabels: "id" }))[0], "@model");
  const parsed = parseSdoc(src);
  const html = renderHtmlDocumentFromParsed({ nodes: extractMeta(parsed.nodes).nodes, errors: [] }, "Test", { refLabels: "id" });
  assertSame(refLabels(html)[0], "@model");
});

test("reference labels do not leak from one render into the next", () => {
  const src = "# Doc @doc {\n    # Platform Model @model {\n        x\n    }\n}\n";
  renderHtmlBody(src);
  assertSame(refLabels(renderFragment(parseSdoc("See @model.").nodes))[0], "@model");
  renderHtmlDocument(src, "Test");
  assertSame(refLabels(renderFragment(parseSdoc("See @model.").nodes))[0], "@model");
});

test("reference reads the same whether or not its target's signpost is exported", () => {
  const src = "# Doc @doc {\n    # Editing Guide @editing-guide {\n        # Style Rules @style {\n            x\n        }\n    }\n    # Body @body {\n        See @style.\n    }\n}\n";
  assertSame(refLabels(renderHtmlBody(src))[0], "Style Rules");
  assertSame(refLabels(renderHtmlBody(src, { includeSignposts: true }))[0], "Style Rules");
});

test("scope gets id attribute", () => {
  const html = renderHtmlDocument("# Section @my-section\n{\n  Content.\n}", "Test");
  assert(html.includes('id="my-section"'));
});

// ============================================================
console.log("\n--- Escaping ---");

test("escaped hash is not a heading", () => {
  const r = parseSdoc("# Doc\n{\n  \\# Not a heading.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "paragraph");
});

test("escaped brace in text", () => {
  const html = renderHtmlDocument("# Doc\n{\n  A \\{ brace.\n}", "Test");
  assert(html.includes("{"));
});

test("escaped at-sign", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Email: user\\@host.\n}", "Test");
  assert(html.includes("@"));
  // Should NOT be treated as a reference link
  assert(!html.includes('class="sdoc-ref"'));
});

test("escaped blockquote", () => {
  const r = parseSdoc("# Doc\n{\n  \\> Not a quote.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "paragraph");
});

// ============================================================
console.log("\n--- Meta Scope Extraction ---");

test("extractMeta returns meta and remaining nodes", () => {
  const r = parseSdoc("# Meta @meta\n{\n  # Style\n  { custom.css }\n}\n# Body\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  const result = extractMeta(r.nodes);
  assert(result.meta !== null);
  assert(result.meta.stylePath === "custom.css");
  // Meta scope should be removed from nodes
  assert(result.nodes.length === 1);
  assert(result.nodes[0].title === "Body");
});

test("extractMeta with styleAppend", () => {
  const r = parseSdoc("# Meta @meta\n{\n  # StyleAppend\n  { overrides.css }\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.styleAppendPath === "overrides.css");
});

test("extractMeta with header and footer", () => {
  const r = parseSdoc("# Meta @meta\n{\n  # Header\n  { My Header }\n  # Footer\n  { My Footer }\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.headerNodes.length > 0);
  assert(result.meta.footerNodes.length > 0);
});

test("extractMeta with no meta scope passes through", () => {
  const r = parseSdoc("# Doc\n{\n  Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.nodes.length === 1);
  assert(result.meta.stylePath === null || result.meta.stylePath === undefined);
});

// ============================================================
console.log("\n--- HTML Rendering ---");

test("renderHtmlDocument produces complete HTML", () => {
  const html = renderHtmlDocument("# Hello\n{\n  World.\n}", "Test Title");
  assert(html.includes("<!DOCTYPE html>") || html.includes("<html"));
  assert(html.includes("Hello"));
  assert(html.includes("World"));
  assert(html.includes("<style>"));
});

test("renderHtmlDocumentFromParsed works", () => {
  const parsed = parseSdoc("# Hello\n{\n  World.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { meta: metaResult.meta }
  );
  assert(html.includes("Hello"));
  assert(html.includes("World"));
});

test("renderFragment produces HTML without wrapper", () => {
  const r = parseSdoc("# Title\n{\n  Body.\n}");
  const html = renderFragment(r.nodes, 2);
  assert(html.includes("Title"));
  assert(html.includes("Body"));
  assert(!html.includes("<!DOCTYPE"));
});

test("renderTextParagraphs renders inline formatting", () => {
  const html = renderTextParagraphs("Hello *world*.");
  assert(html.includes("<em>world</em>"));
});

test("renderTextParagraphs handles multiple paragraphs", () => {
  const html = renderTextParagraphs("First.\n\nSecond.");
  assert(html.includes("First."));
  assert(html.includes("Second."));
});

test("cssOverride replaces default style", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Hi.\n}", "Test", {
    cssOverride: "body { color: red; }"
  });
  assert(html.includes("color: red"));
});

test("cssAppend is added after base style", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Hi.\n}", "Test", {
    cssAppend: ".custom { color: blue; }"
  });
  assert(html.includes("color: blue"));
});

test("config header and footer render", () => {
  const html = renderHtmlDocument("# Doc\n{\n  Hi.\n}", "Test", {
    config: { header: "My Header", footer: "My Footer" }
  });
  assert(html.includes("My Header"));
  assert(html.includes("My Footer"));
});

test("data-line attributes are present", () => {
  const html = renderHtmlDocument("# Title\n{\n  Content.\n}", "Test");
  assert(html.includes('data-line="'));
});

test("table renders as HTML table", () => {
  const html = renderHtmlDocument("# Doc\n{\n  {[table]\n    Name | Age\n    Alice | 30\n  }\n}", "Test");
  assert(html.includes("<table"));
  assert(html.includes("<th"));
  assert(html.includes("Alice"));
});

test("blockquote renders as HTML blockquote", () => {
  const html = renderHtmlDocument("# Doc\n{\n  > A quote.\n}", "Test");
  assert(html.includes("<blockquote"));
  assert(html.includes("A quote."));
});

test("code block renders as pre+code", () => {
  const html = renderHtmlDocument("# Doc\n{\n  ```js\n  const x = 1;\n  ```\n}", "Test");
  assert(html.includes("<pre"));
  assert(html.includes("<code"));
  assert(html.includes("const x = 1;"));
});

test("code block has copy button", () => {
  const html = renderHtmlDocument("# Doc\n{\n  ```js\n  const x = 1;\n  ```\n}", "Test");
  assert(html.includes("sdoc-copy-btn"), "should have copy button");
  assert(html.includes("sdoc-code-wrap"), "should have code wrapper div");
});

test("mermaid block does not have copy button", () => {
  const { nodes } = parseSdoc("# Doc {\n    ```mermaid\n    graph LR\n    ```\n}");
  const html = renderFragment(nodes, 2);
  assert(!html.includes("sdoc-copy-btn"), "mermaid should not have copy button");
});

test("horizontal rule renders as hr", () => {
  const html = renderHtmlDocument("# Doc\n{\n  ---\n}", "Test");
  assert(html.includes("<hr"));
});

test("task list renders checkboxes", () => {
  const html = renderHtmlDocument("# Doc\n{\n  {[.]\n    - [x] Done\n    - [ ] Todo\n  }\n}", "Test");
  assert(html.includes("checked"));
  assert(html.includes("checkbox"));
});

test("scope heading toggle is present", () => {
  const html = renderHtmlDocument("# Doc\n{\n  # Child\n  {\n    Nested.\n  }\n}", "Test");
  assert(html.includes("sdoc-toggle"));
});

// ============================================================
console.log("\n--- @about HTML rendering ---");

test("bare @about renders with sdoc-meta-section class and content (preview-style)", () => {
  // Renderer hides @about by default, so opt in to verify the meta-section emission.
  const html = renderHtmlDocument("# Doc\n{\n  @about\n  {\n    A short summary.\n  }\n  # Body\n  {\n    Content.\n  }\n}", "Test", { includeAbout: true });
  assert(html.includes("sdoc-meta-section"), "should include sdoc-meta-section class");
  assert(html.includes("A short summary."), "about content should be rendered when includeAbout: true");
  // Bare @about now gets a synthetic "About" heading instead of rendering headingless.
  // Check the element itself, not just the class string (which also appears in inlined CSS).
  assert(!/<section [^>]*sdoc-scope-noheading[^>]*>/.test(html), "bare @about should no longer render as a noheading section");
});

test("heading-form @about renders with sdoc-meta-section class and content (preview-style)", () => {
  const html = renderHtmlDocument("# Doc\n{\n  # About @about\n  {\n    Description here.\n  }\n  # Body\n  {\n    Content.\n  }\n}", "Test", { includeAbout: true });
  assert(html.includes("sdoc-meta-section"), "should include sdoc-meta-section class");
  assert(html.includes("Description here."), "about content should be rendered when includeAbout: true");
  assert(/<h\d[^>]*>(?:<span class="sdoc-toggle"[^>]*><\/span>)?About<\/h\d>/.test(html), "About heading should be emitted");
});

test("@About heading-form with mixed-case id still gets meta-section class (preview-style)", () => {
  const html = renderHtmlDocument("# Doc\n{\n  # About @About\n  {\n    Mixed case id.\n  }\n}", "Test", { includeAbout: true });
  assert(html.includes("sdoc-meta-section"), "case-insensitive @About should get meta-section class");
  assert(html.includes("Mixed case id."));
});

// --- @about default heading title ---

const ABOUT_TITLE_HEADING = /<h\d[^>]*\bid="about"[^>]*>(?:<span class="sdoc-toggle"[^>]*><\/span>)?([^<]+)<\/h\d>/;

test("@about with no title defaults to \"About\" heading", () => {
  const html = renderHtmlDocument("# Doc\n{\n  @about\n  {\n    Summary.\n  }\n}", "Test", { includeAbout: true });
  const m = html.match(ABOUT_TITLE_HEADING);
  assert(m, "@about should produce a heading element with id=\"about\"");
  assert(m[1] === "About", "default title should be \"About\", got: " + m[1]);
  assert(html.includes("Summary."), "content should still render");
});

test("@about with explicit \"About\" title renders \"About\" heading", () => {
  const html = renderHtmlDocument("# Doc\n{\n  # About @about\n  {\n    Summary.\n  }\n}", "Test", { includeAbout: true });
  const m = html.match(ABOUT_TITLE_HEADING);
  assert(m, "@about should produce a heading element with id=\"about\"");
  assert(m[1] === "About", "explicit title should render as \"About\", got: " + m[1]);
});

test("@about with custom title preserves the custom title", () => {
  const html = renderHtmlDocument("# Doc\n{\n  # Document Discovery @about\n  {\n    Summary.\n  }\n}", "Test", { includeAbout: true });
  const m = html.match(ABOUT_TITLE_HEADING);
  assert(m, "@about should produce a heading element with id=\"about\"");
  assert(m[1] === "Document Discovery", "custom title should NOT be replaced with default, got: " + m[1]);
});

test("empty bare @about renders nothing (no meta-section)", () => {
  const html = renderHtmlBody("# Doc\n{\n  @about\n  {\n  }\n  # Body\n  {\n    Content.\n  }\n}");
  assert(!html.includes("sdoc-meta-section"), "empty @about should not emit meta-section wrapper");
  assert(html.includes("Body"), "rest of document should still render");
});

test("empty heading-form @about renders nothing", () => {
  const html = renderHtmlBody("# Doc\n{\n  # About @about\n  {\n  }\n  # Body\n  {\n    Content.\n  }\n}");
  assert(!html.includes("sdoc-meta-section"), "empty @about should not emit meta-section wrapper");
  assert(!/<h\d[^>]*>(?:<span class="sdoc-toggle"[^>]*><\/span>)?About<\/h\d>/.test(html), "About heading should not be emitted for empty scope");
  assert(html.includes("Body"));
});

test("whitespace-only @about renders nothing", () => {
  const html = renderHtmlBody("# Doc\n{\n  @about\n  {\n     \n  \t  \n  }\n  # Body\n  {\n    Content.\n  }\n}");
  assert(!html.includes("sdoc-meta-section"), "whitespace-only @about should be treated as empty");
  assert(html.includes("Body"));
});

test("@about with non-blank content renders meta-section when includeAbout: true", () => {
  const html = renderHtmlBody("# Doc\n{\n  @about\n  {\n    Has content.\n  }\n  # Body\n  {\n    More.\n  }\n}", { includeAbout: true });
  assert(html.includes("sdoc-meta-section"));
  assert(html.includes("Has content."));
});

test("isAboutEmpty: no children → empty", () => {
  assert(isAboutEmpty({ children: [] }) === true);
});

test("isAboutEmpty: missing children → empty", () => {
  assert(isAboutEmpty({}) === true);
  assert(isAboutEmpty(null) === true);
});

test("isAboutEmpty: paragraph with content → not empty", () => {
  assert(isAboutEmpty({ children: [{ type: "paragraph", text: "Hi." }] }) === false);
});

test("isAboutEmpty: whitespace-only paragraph → empty", () => {
  assert(isAboutEmpty({ children: [{ type: "paragraph", text: "   \t  " }] }) === true);
});

test("isAboutEmpty: mix of whitespace paragraphs → empty", () => {
  assert(isAboutEmpty({ children: [
    { type: "paragraph", text: " " },
    { type: "paragraph", text: "" }
  ] }) === true);
});

test("isAboutEmpty: non-paragraph child (list) → not empty", () => {
  assert(isAboutEmpty({ children: [{ type: "list", items: [] }] }) === false);
});

// ============================================================
console.log("\n--- includeAbout option (export hides @about) ---");

const ABOUT_SRC = "# Doc\n{\n  @about\n  {\n    Discovery summary text.\n  }\n  # Body\n  {\n    Real content.\n  }\n}";

function hasAboutElement(html) {
  // Match the actual <section> element — the class string also appears in the
  // inlined CSS, so a substring check would give false positives.
  return /<section [^>]*sdoc-meta-section[^>]*>/.test(html);
}

test("renderHtmlDocument default hides @about (export-shape output)", () => {
  const html = renderHtmlDocument(ABOUT_SRC, "Test");
  assert(!hasAboutElement(html), "default should NOT render the meta-section element");
  assert(!html.includes("Discovery summary text."), "@about content should be stripped by default");
  assert(html.includes("Real content."), "rest of the document still renders");
});

test("renderHtmlDocument with explicit includeAbout: false matches default", () => {
  const html = renderHtmlDocument(ABOUT_SRC, "Test", { includeAbout: false });
  assert(!hasAboutElement(html), "no meta-section element should be emitted");
  assert(!html.includes("Discovery summary text."));
  assert(html.includes("Real content."));
});

test("renderHtmlDocument with includeAbout: true keeps @about (preview path)", () => {
  const html = renderHtmlDocument(ABOUT_SRC, "Test", { includeAbout: true });
  assert(hasAboutElement(html));
  assert(html.includes("Discovery summary text."));
});

test("renderHtmlBody respects includeAbout option", () => {
  const bodyDefault = renderHtmlBody(ABOUT_SRC);
  const bodyOptIn = renderHtmlBody(ABOUT_SRC, { includeAbout: true });
  assert(!bodyDefault.includes("sdoc-meta-section"), "default hides about");
  assert(bodyOptIn.includes("sdoc-meta-section"), "opt-in keeps about");
  assert(bodyDefault.includes("Real content."), "rest of doc still renders even when about is hidden");
});

test("stripAboutScopes removes top-level @about", () => {
  const r = parseSdoc(ABOUT_SRC);
  const stripped = stripAboutScopes(r.nodes);
  function hasAbout(nodes) {
    return nodes.some((n) =>
      (n.type === "scope" && n.id && n.id.toLowerCase() === "about")
      || (n.children && hasAbout(n.children))
    );
  }
  assert(!hasAbout(stripped), "no @about scope should remain after stripping");
});

test("stripAboutScopes removes the top-level @about and keeps a nested one, an ordinary scope", () => {
  const r = parseSdoc("# Doc\n{\n  @about\n  {\n    Top.\n  }\n  # Inner\n  {\n    # About @about\n    {\n      Nested.\n    }\n    Body.\n  }\n}");
  const doc = stripAboutScopes(r.nodes)[0];
  assert(!doc.children.some((n) => n.id === "about"), "top-level @about removed");
  const inner = doc.children.find((n) => n.title === "Inner");
  assert(inner.children.some((n) => n.id === "about"), "nested @about kept");
});

test("stripAboutScopes preserves non-about siblings unchanged", () => {
  const r = parseSdoc(ABOUT_SRC);
  const stripped = stripAboutScopes(r.nodes);
  // Top-level Doc scope should still have its non-about child (Body).
  const doc = stripped.find((n) => n.type === "scope" && n.title === "Doc");
  assert(doc, "Doc scope should still be present");
  const body = doc.children.find((n) => n.type === "scope" && n.title === "Body");
  assert(body, "Body scope should still be present after stripping @about");
});

test("stripAboutScopes does not mutate input nodes", () => {
  const r = parseSdoc(ABOUT_SRC);
  const before = JSON.stringify(r.nodes);
  stripAboutScopes(r.nodes);
  assert(JSON.stringify(r.nodes) === before, "input AST should be unchanged");
});

// ============================================================
console.log("\n--- Error Collection ---");

test("unclosed scope parses gracefully (EOF as implicit close)", () => {
  const r = parseSdoc("# Doc\n{");
  // Parser treats EOF as implicit close — no errors, scope is created
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Doc");
});

test("unexpected closing brace handled gracefully", () => {
  const r = parseSdoc("# Doc\n{\n  Content.\n}\n}");
  assert(r.nodes.length >= 1);
});

test("unclosed nested scopes parse gracefully", () => {
  const r = parseSdoc("# A\n{\n# B\n{");
  // Parser treats EOF as implicit close for both
  assert(r.nodes.length >= 1);
});

// ============================================================
console.log("\n--- Edge Cases ---");

test("empty document", () => {
  const r = parseSdoc("");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 0);
});

test("whitespace-only document", () => {
  const r = parseSdoc("   \n  \n   ");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 0);
});

test("multiple top-level scopes", () => {
  const r = parseSdoc("# A\n{\n  One.\n}\n# B\n{\n  Two.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 2);
});

test("deeply nested scopes", () => {
  const r = parseSdoc("# L1\n{\n  # L2\n  {\n    # L3\n    {\n      # L4\n      {\n        Deep.\n      }\n    }\n  }\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].children[0].children[0].children[0].text === "Deep.");
});

test("all project docs parse cleanly", () => {
  const docsDir = path.join(__dirname, "..", "docs");
  const projectDir = path.join(__dirname, "..", "lexica");
  const examplesDir = path.join(__dirname, "..", "examples");
  const dirs = [docsDir, projectDir, examplesDir];
  let fileCount = 0;
  for (const dir of dirs) {
    walkSdocFiles(dir, (fp) => {
      const text = fs.readFileSync(fp, "utf-8");
      const r = parseSdoc(text);
      assert(r.errors.length === 0, fp + " had errors: " + JSON.stringify(r.errors));
      fileCount++;
    });
  }
  assert(fileCount > 0, "no .sdoc files found");
});

function walkSdocFiles(dir, callback) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSdocFiles(full, callback);
    } else if (entry.name.endsWith(".sdoc")) {
      callback(full);
    }
  }
}

// ============================================================
console.log("\n--- Braceless Leaf Scopes ---");

test("braceless scope with paragraph terminated by sibling heading", () => {
  // Inside an explicit parent, braceless children become siblings
  const r = parseSdoc("# Parent\n{\n  # A\n  Paragraph in A.\n\n  # B\n  {\n    Content B.\n  }\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children.length === 2, "Expected 2 children, got " + children.length);
  assert(children[0].title === "A");
  assert(children[0].children[0].type === "paragraph");
  assert(children[0].children[0].text === "Paragraph in A.");
  assert(children[1].title === "B");
  assert(children[1].children[0].text === "Content B.");
});

test("braceless scope with code block", () => {
  const r = parseSdoc("# Parent\n{\n  # Code\n  ```js\n  const x = 1;\n  ```\n  # Next\n  { done }\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children[0].title === "Code");
  assert(children[0].children[0].type === "code");
  assert(children[0].children[0].lang === "js");
  assert(children[1].title === "Next");
});

test("braceless scope with implicit list", () => {
  const r = parseSdoc("# Parent\n{\n  # Items\n  - One\n  - Two\n\n  # Other\n  { text }\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children[0].title === "Items");
  assert(children[0].children[0].type === "list");
  assert(children[0].children[0].items.length === 2);
  assert(children[1].title === "Other");
});

test("braceless scope terminated by } (parent close)", () => {
  const r = parseSdoc("# Outer\n{\n  # Inner\n  Braceless inner content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Outer");
  assert(r.nodes[0].children[0].title === "Inner");
  assert(r.nodes[0].children[0].children[0].type === "paragraph");
  assert(r.nodes[0].children[0].children[0].text === "Braceless inner content.");
});

test("braceless scope terminated by EOF", () => {
  const r = parseSdoc("# Only\nJust some text.");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Only");
  assert(r.nodes[0].children[0].text === "Just some text.");
});

test("multiple braceless siblings inside explicit parent", () => {
  const r = parseSdoc("# Parent\n{\n  # A\n  Content A.\n\n  # B\n  Content B.\n\n  # C\n  Content C.\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children.length === 3, "Expected 3 children, got " + children.length);
  assert(children[0].title === "A");
  assert(children[0].children[0].text === "Content A.");
  assert(children[1].title === "B");
  assert(children[1].children[0].text === "Content B.");
  assert(children[2].title === "C");
  assert(children[2].children[0].text === "Content C.");
});

test("mix of braceless and explicit scopes", () => {
  const r = parseSdoc("# Parent\n{\n  # Braceless\n  Some text.\n\n  # Explicit\n  {\n    With braces.\n  }\n\n  # Another Braceless\n  More text.\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children.length === 3, "Expected 3 children, got " + children.length);
  assert(children[0].title === "Braceless");
  assert(children[0].children[0].text === "Some text.");
  assert(children[1].title === "Explicit");
  assert(children[1].children[0].text === "With braces.");
  assert(children[2].title === "Another Braceless");
  assert(children[2].children[0].text === "More text.");
});

test("multiple braceless siblings at top level (implicit root)", () => {
  // At top level, first braceless heading becomes implicit root, rest are its children
  const r = parseSdoc("# Doc\n\n# A\nContent A.\n\n# B\nContent B.");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Doc");
  const children = r.nodes[0].children;
  assert(children.length === 2, "Expected 2 children, got " + children.length);
  assert(children[0].title === "A");
  assert(children[1].title === "B");
});

test("braceless scope with blockquote", () => {
  const r = parseSdoc("# Quote\n> A quoted line.\n> Another line.\n\n# Next\n{ ok }");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Quote");
  assert(r.nodes[0].children[0].type === "blockquote");
});

test("braceless scope with HR", () => {
  const r = parseSdoc("# Section\nBefore.\n---\nAfter.\n\n# Next\n{ ok }");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Section");
  const types = r.nodes[0].children.map(c => c.type);
  assert(types.includes("hr"));
  assert(types.includes("paragraph"));
});

test("braceless scope with headingless scope inside", () => {
  const r = parseSdoc("# Outer\n{\n  Grouped.\n}\nMore text.\n\n# Next\n{ ok }");
  assert(r.errors.length === 0);
  // This is an explicit scope (has {) — first top-level # Outer sees { so it's explicit
  // Actually: # Outer is followed by {, so it's explicit. Let me adjust.
  // The headingless scope test within braceless should be different:
  const r2 = parseSdoc("# Top\nBefore.\n\n# Next\n{ ok }");
  assert(r2.errors.length === 0);
  assert(r2.nodes[0].title === "Top");
  assert(r2.nodes[0].children[0].text === "Before.");
});

test("braceless scope does not consume child headings", () => {
  // Inside an explicit parent, # Child heading terminates the braceless scope, becoming a sibling
  const r = parseSdoc("# Outer\n{\n  # A\n  A text.\n\n  # B\n  B text.\n}");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children.length === 2, "Expected 2 sibling scopes, got " + children.length);
  assert(children[0].title === "A");
  assert(children[1].title === "B");
});

// ============================================================
console.log("\n--- Implicit Root Scope ---");

test("implicit root with braceless children", () => {
  const r = parseSdoc("# My Document\n\nFirst paragraph.\n\nSecond paragraph.");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "My Document");
  assert(r.nodes[0].children.length === 2);
  assert(r.nodes[0].children[0].text === "First paragraph.");
  assert(r.nodes[0].children[1].text === "Second paragraph.");
});

test("implicit root with child headings as braceless siblings", () => {
  const r = parseSdoc("# Doc Title\n\n# Section A\nContent A.\n\n# Section B\nContent B.");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Doc Title");
  const children = r.nodes[0].children;
  assert(children.length === 2, "Expected 2 child scopes, got " + children.length);
  assert(children[0].title === "Section A");
  assert(children[0].children[0].text === "Content A.");
  assert(children[1].title === "Section B");
  assert(children[1].children[0].text === "Content B.");
});

test("explicit root still works (backward compat)", () => {
  const r = parseSdoc("# Doc\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Doc");
  assert(r.nodes[0].children[0].text === "Content.");
});

test("implicit root with @id", () => {
  const r = parseSdoc("# My Doc @my-doc\n\nContent here.");
  assert(r.errors.length === 0);
  assert(r.nodes[0].id === "my-doc");
  assert(r.nodes[0].title === "My Doc");
  assert(r.nodes[0].children[0].text === "Content here.");
});

test("implicit root with mixed braceless and explicit children", () => {
  const r = parseSdoc("# Root\n\n# Braceless Child\nSome text.\n\n# Explicit Child\n{\n  Braced.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Root");
  // Children should include both child scopes
  const children = r.nodes[0].children;
  const scopes = children.filter(c => c.type === "scope");
  assert(scopes.length === 2, "Expected 2 child scopes, got " + scopes.length);
  assert(scopes[0].title === "Braceless Child");
  assert(scopes[1].title === "Explicit Child");
});

test("first heading with K&R brace is explicit (no implicit root)", () => {
  const r = parseSdoc("# Doc {\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Doc");
  assert(r.nodes[0].children[0].text === "Content.");
});

test("implicit root heading followed by nothing", () => {
  const r = parseSdoc("# Empty Doc");
  assert(r.errors.length === 0);
  assert(r.nodes.length === 1);
  assert(r.nodes[0].title === "Empty Doc");
  assert(r.nodes[0].children.length === 0);
});

test("heading followed by {[citations] is explicit, not implicit root", () => {
  const r = parseSdoc("# Doc\n{[citations]\n    - @a Source A.\n}\n# Other\n{\n    Content.\n}");
  assert(r.errors.length === 0);
  // If implicit root were triggered, Other would be nested under Doc
  assert(r.nodes.length === 2, "expected 2 top-level nodes, got " + r.nodes.length);
});

// ============================================================
console.log("\n--- Key:Value Meta Syntax ---");

test("key:value meta for style", () => {
  const r = parseSdoc("# Meta @meta\n{\n  style: custom.css\n}\n# Body\n{\n  Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.stylePath === "custom.css");
});

test("key:value meta for header and footer", () => {
  const r = parseSdoc("# Meta @meta\n{\n  header: My Header\n\n  footer: My Footer\n}\n# Body\n{\n  Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.headerText === "My Header", "headerText was: " + result.meta.headerText);
  assert(result.meta.footerText === "My Footer", "footerText was: " + result.meta.footerText);
});

test("key:value meta for arbitrary properties", () => {
  const r = parseSdoc("# Meta @meta\n{\n  author: Jane Smith\n\n  date: 2026-02-09\n\n  version: 1.0\n}\n# Body\n{\n  Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.properties.author === "Jane Smith", "author was: " + result.meta.properties.author);
  assert(result.meta.properties.date === "2026-02-09");
  assert(result.meta.properties.version === "1.0");
});

test("key:value meta for styleappend", () => {
  const r = parseSdoc("# Meta @meta\n{\n  styleappend: overrides.css\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.styleAppendPath === "overrides.css");
});

test("key:value mixed with sub-scope (sub-scope wins)", () => {
  const r = parseSdoc("# Meta @meta\n{\n  # Style\n  { from-scope.css }\n  style: from-kv.css\n}\n# Body\n{\n  Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.stylePath === "from-scope.css", "Sub-scope should take precedence, got: " + result.meta.stylePath);
});

test("key:value header renders in HTML", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n  header: My KV Header\n}\n# Body\n{\n  Content.\n}", "Test");
  assert(html.includes("My KV Header"));
});

test("key:value footer renders in HTML", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n  footer: My KV Footer\n}\n# Body\n{\n  Content.\n}", "Test");
  assert(html.includes("My KV Footer"));
});

test("key:value with style-append hyphenated key", () => {
  const r = parseSdoc("# Meta @meta\n{\n  style-append: extra.css\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.styleAppendPath === "extra.css");
});

test("key:value sub-scope header wins over kv header", () => {
  const r = parseSdoc("# Meta @meta\n{\n  # Header\n  { Scope Header }\n  header: KV Header\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.headerNodes !== null, "headerNodes should be set by sub-scope");
  assert(result.meta.headerText === null, "headerText should remain null when sub-scope wins");
});

test("key:value does not match lines without space after colon", () => {
  const r = parseSdoc("# Meta @meta\n{\n  http://example.com\n}\n# Body\n{\n  Hi.\n}");
  const result = extractMeta(r.nodes);
  assert(Object.keys(result.meta.properties).length === 0, "Should not match URL-like lines");
});

// ============================================================
console.log("\n--- Multi-line List Item Shorthand ---");

test("multi-line list item joins continuation lines", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - This is a long item\n      that continues on the next line\n    - Short item\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.type === "list");
  assert(list.items[0].title === "This is a long item that continues on the next line");
  assert(list.items[1].title === "Short item");
});

test("multi-line list item with three continuation lines", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Line one\n      line two\n      line three\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Line one line two line three");
});

test("multi-line list item followed by block", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Long item\n      continued\n    {\n      Body text.\n    }\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Long item continued");
  assert(list.items[0].children.length === 1);
  assert(list.items[0].children[0].text === "Body text.");
});

test("multi-line numbered list item", () => {
  const r = parseSdoc("# Doc\n{\n  {[#]\n    1. First item spans\n       multiple lines\n    2. Second item\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "First item spans multiple lines");
  assert(list.items[1].title === "Second item");
});

test("continuation stops at next list item marker", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Item A\n      continued\n    - Item B\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Item A continued");
  assert(list.items[1].title === "Item B");
});

test("continuation stops at heading", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Item A\n      continued\n    # Nested Scope\n    { Content. }\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Item A continued");
  assert(list.items[1].title === "Nested Scope");
});

test("continuation stops at closing brace", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Item A\n      continued\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Item A continued");
});

test("continuation stops at blank line", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - Item A\n      continued\n\n    - Item B\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].title === "Item A continued");
  assert(list.items[1].title === "Item B");
});

test("implicit list does NOT join continuation lines", () => {
  const r = parseSdoc("# Doc\n{\n  - Item A\n  some other text\n}");
  assert(r.errors.length === 0);
  // Implicit list should NOT treat "some other text" as continuation
  const children = r.nodes[0].children;
  // The implicit list has only Item A, then "some other text" is a separate paragraph
  const list = children[0];
  assert(list.type === "list");
  assert(list.items.length === 1);
  assert(list.items[0].title === "Item A");
  assert(children[1].type === "paragraph");
  assert(children[1].text === "some other text");
});

test("multi-line list item with task checkbox", () => {
  const r = parseSdoc("# Doc\n{\n  {[.]\n    - [ ] This task spans\n          multiple lines\n    - [x] Done task\n  }\n}");
  assert(r.errors.length === 0);
  const list = r.nodes[0].children[0];
  assert(list.items[0].task.checked === false);
  assert(list.items[0].title === "This task spans multiple lines");
  assert(list.items[1].task.checked === true);
});

test("multi-line list item renders correctly in HTML", () => {
  const html = renderHtmlDocument("# Doc\n{\n  {[.]\n    - This is a long item\n      that wraps to the next line\n  }\n}", "Test");
  assert(html.includes("This is a long item that wraps to the next line"));
});

// ============================================================
console.log("\n--- Document Formatter ---");

test("basic indentation with scope", () => {
  const input = "# Title\n{\nBody text.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Title");
  assert(lines[1] === "{");
  assert(lines[2] === "    Body text.");
  assert(lines[3] === "}");
});

test("nested scopes indentation", () => {
  const input = "# Outer\n{\n# Inner\n{\nDeep.\n}\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Outer");
  assert(lines[1] === "{");
  assert(lines[2] === "    # Inner");
  assert(lines[3] === "    {");
  assert(lines[4] === "        Deep.");
  assert(lines[5] === "    }");
  assert(lines[6] === "}");
});

test("K&R style indentation", () => {
  const input = "# Title {\nContent.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Title {");
  assert(lines[1] === "    Content.");
  assert(lines[2] === "}");
});

test("inline blocks stay on one line", () => {
  const input = "# Name\n{ John Doe }";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Name");
  assert(lines[1] === "{ John Doe }");
});

test("code blocks preserved raw", () => {
  const input = "# Doc\n{\n```js\n  const x = 1;\n    nested();\n```\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Doc");
  assert(lines[1] === "{");
  assert(lines[2] === "    ```js");
  assert(lines[3] === "  const x = 1;", "code content should be raw, got: " + lines[3]);
  assert(lines[4] === "    nested();", "code content should be raw, got: " + lines[4]);
  assert(lines[5] === "    ```");
  assert(lines[6] === "}");
});

test("lists indented correctly", () => {
  const input = "# Doc\n{\n{[.]\n- Apple\n- Banana\n}\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    {[.]");
  assert(lines[3] === "        - Apple");
  assert(lines[4] === "        - Banana");
  assert(lines[5] === "    }");
});

test("tables indented correctly", () => {
  const input = "# Doc\n{\n{[table]\nName | Age\nAlice | 30\n}\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    {[table]");
  assert(lines[3] === "        Name | Age");
  assert(lines[4] === "        Alice | 30");
  assert(lines[5] === "    }");
});

test("blank lines preserved", () => {
  const input = "# Doc\n{\nFirst.\n\nSecond.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    First.");
  assert(lines[3] === "");
  assert(lines[4] === "    Second.");
});

test("closing braces at correct depth", () => {
  const input = "# A\n{\n# B\n{\nText.\n}\n}";
  const out = formatSdoc(input, "  ");
  const lines = out.split("\n");
  assert(lines[4] === "    Text.");
  assert(lines[5] === "  }");
  assert(lines[6] === "}");
});

test("mixed K&R and Allman", () => {
  const input = "# A {\nContent A.\n}\n# B\n{\nContent B.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# A {");
  assert(lines[1] === "    Content A.");
  assert(lines[2] === "}");
  assert(lines[3] === "# B");
  assert(lines[4] === "{");
  assert(lines[5] === "    Content B.");
  assert(lines[6] === "}");
});

test("K&R list opener", () => {
  const input = "# Items {[.]\n- One\n- Two\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Items {[.]");
  assert(lines[1] === "    - One");
  assert(lines[2] === "    - Two");
  assert(lines[3] === "}");
});

test("K&R table opener", () => {
  const input = "# Data {[table]\nName | Age\nAlice | 30\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Data {[table]");
  assert(lines[1] === "    Name | Age");
  assert(lines[2] === "    Alice | 30");
  assert(lines[3] === "}");
});

test("tab indentation", () => {
  const input = "# Doc\n{\nBody.\n}";
  const out = formatSdoc(input, "\t");
  const lines = out.split("\n");
  assert(lines[2] === "\tBody.");
});

test("already formatted document unchanged", () => {
  const input = "# Title\n{\n    Body text.\n\n    More text.\n}";
  const out = formatSdoc(input, "    ");
  assert(out === input);
});

test("blockquote indented at depth", () => {
  const input = "# Doc\n{\n> A quote.\n> Another line.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    > A quote.");
  assert(lines[3] === "    > Another line.");
});

test("HR indented at depth", () => {
  const input = "# Doc\n{\nBefore.\n---\nAfter.\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[3] === "    ---");
});

test("list item with K&R opener", () => {
  const input = "# Doc\n{\n{[.]\n- Item {\nBody.\n}\n}\n}";
  const out = formatSdoc(input, "    ");
  const lines = out.split("\n");
  assert(lines[3] === "        - Item {");
  assert(lines[4] === "            Body.");
  assert(lines[5] === "        }");
});

// ============================================================
console.log("\n--- slugify ---");

test("basic slugify", () => {
  assert(slugify("Smart Pointers") === "smart-pointers");
});

test("uppercase to lowercase", () => {
  assert(slugify("RAII Pattern") === "raii-pattern");
});

test("non-alpha chars to hyphens", () => {
  assert(slugify("C++ Memory Mgmt") === "c-memory-mgmt");
});

test("strips formatting markers", () => {
  assert(slugify("**Bold Title**") === "bold-title");
});

test("strips backticks", () => {
  assert(slugify("`code` stuff") === "code-stuff");
});

test("trims leading/trailing hyphens", () => {
  assert(slugify("  Spaces  ") === "spaces");
});

test("empty string", () => {
  assert(slugify("") === "");
});

// ============================================================
console.log("\n--- listSections ---");

test("lists content scopes, excludes meta and about", () => {
  const r = parseSdoc("# Doc\n{\n# Meta @meta\n{\nauthor: Bob\n}\n# About @about\n{\nDesc.\n}\n# First @first\n{\nPara one.\n}\n# Second\n{\nPara two.\n}\n}");
  const sections = listSections(r.nodes);
  assert(sections.length === 2, "expected 2 sections, got " + sections.length);
  assert(sections[0].id === "first");
  assert(sections[0].title === "First");
  assert(sections[0].derivedId === "first");
  assert(sections[1].id === null);
  assert(sections[1].title === "Second");
  assert(sections[1].derivedId === "second");
});

test("preview from first paragraph", () => {
  const r = parseSdoc("# Doc\n{\n# Section\n{\nHello world this is content.\n}\n}");
  const sections = listSections(r.nodes);
  assert(sections[0].preview === "Hello world this is content.");
});

test("preview truncates long paragraphs", () => {
  const longText = "A".repeat(50) + " " + "B".repeat(50) + " " + "C".repeat(50);
  const r = parseSdoc("# Doc\n{\n# Section\n{\n" + longText + "\n}\n}");
  const sections = listSections(r.nodes);
  assert(sections[0].preview.length < longText.length, "preview should be truncated");
  assert(sections[0].preview.endsWith("..."), "preview should end with ...");
});

test("empty scope has empty preview", () => {
  const r = parseSdoc("# Doc\n{\n# Empty\n{\n}\n}");
  const sections = listSections(r.nodes);
  assert(sections[0].preview === "");
});

// ============================================================
console.log("\n--- extractSection ---");

test("match by explicit @id", () => {
  const r = parseSdoc("# Doc\n{\n# Section One @sec1\n{\nContent one.\n}\n# Section Two @sec2\n{\nContent two.\n}\n}");
  const result = extractSection(r.nodes, "sec2");
  assert(result !== null);
  assert(result.title === "Section Two");
  assert(result.content.includes("Content two"));
});

test("match by derived slug", () => {
  const r = parseSdoc("# Doc\n{\n# Smart Pointers\n{\nModern C++ provides.\n}\n}");
  const result = extractSection(r.nodes, "smart-pointers");
  assert(result !== null);
  assert(result.title === "Smart Pointers");
  assert(result.content.includes("Modern C++"));
});

test("derived slug match is case-insensitive", () => {
  const r = parseSdoc("# Doc\n{\n# Smart Pointers\n{\nContent.\n}\n}");
  const result = extractSection(r.nodes, "Smart-Pointers");
  assert(result !== null);
});

test("explicit @id takes priority over derived slug", () => {
  const r = parseSdoc("# Doc\n{\n# Alpha @beta\n{\nFirst.\n}\n# Beta\n{\nSecond.\n}\n}");
  const result = extractSection(r.nodes, "beta");
  assert(result !== null);
  assert(result.title === "Alpha", "should match explicit @id first, got: " + result.title);
});

test("no match returns null", () => {
  const r = parseSdoc("# Doc\n{\n# Section\n{\nContent.\n}\n}");
  const result = extractSection(r.nodes, "nonexistent");
  assert(result === null);
});

test("excludes meta and about from matching", () => {
  const r = parseSdoc("# Doc\n{\n# About @about\n{\nDesc.\n}\n# Content\n{\nReal.\n}\n}");
  const result = extractSection(r.nodes, "about");
  assert(result === null, "should not match @about scope");
});

// ============================================================
console.log("\n--- extractAbout ---");

test("extracts about text", () => {
  const r = parseSdoc("# Doc\n{\n# About @about\n{\nThis is the about section.\n}\n# Content\n{\nStuff.\n}\n}");
  const about = extractAbout(r.nodes);
  assert(about === "This is the about section.");
});

test("joins multiple paragraphs", () => {
  const r = parseSdoc("# Doc\n{\n# About @about\n{\nFirst para.\n\nSecond para.\n}\n}");
  const about = extractAbout(r.nodes);
  assert(about === "First para. Second para.");
});

test("returns null when no about", () => {
  const r = parseSdoc("# Doc\n{\n# Content\n{\nStuff.\n}\n}");
  const about = extractAbout(r.nodes);
  assert(about === null);
});

test("case-insensitive @about matching", () => {
  const r = parseSdoc("# Doc\n{\n# ABOUT @About\n{\nText.\n}\n}");
  const about = extractAbout(r.nodes);
  assert(about === "Text.");
});

// ============================================================
console.log("\n--- extractMeta enhanced ---");

test("extracts uuid from meta", () => {
  const r = parseSdoc("# Meta @meta\n{\nuuid: 550e8400-e29b\n}\n# Body\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.uuid === "550e8400-e29b");
});

test("extracts type from meta", () => {
  const r = parseSdoc("# Meta @meta\n{\ntype: skill\n}\n# Body\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.type === "skill");
});

test("extracts tags as array", () => {
  const r = parseSdoc("# Meta @meta\n{\ntags: cpp, memory, raii\n}\n# Body\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(Array.isArray(result.meta.tags));
  assert(result.meta.tags.length === 3);
  assert(result.meta.tags[0] === "cpp");
  assert(result.meta.tags[1] === "memory");
  assert(result.meta.tags[2] === "raii");
});

test("single tag", () => {
  const r = parseSdoc("# Meta @meta\n{\ntags: solo\n}\n# Body\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.tags.length === 1);
  assert(result.meta.tags[0] === "solo");
});

test("missing uuid/type/tags default to null/null/[]", () => {
  const r = parseSdoc("# Meta @meta\n{\nauthor: Bob\n}\n# Body\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.uuid === null);
  assert(result.meta.type === null);
  assert(result.meta.tags.length === 0);
});

test("no meta scope has empty meta object", () => {
  const r = parseSdoc("# Doc\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(Object.keys(result.meta).length === 0);
});

// ============================================================
console.log("\n--- inferType ---");

test("meta type takes precedence", () => {
  assert(inferType("skill-foo.sdoc", { type: "doc" }) === "doc");
});

test("infers skill from filename prefix", () => {
  assert(inferType("skill-error-handling.sdoc", {}) === "skill");
  assert(inferType("skill-error-handling.sdoc", null) === "skill");
});

test("infers doc from filename prefix", () => {
  assert(inferType("doc-architecture.sdoc", {}) === "doc");
});

test("returns null for unknown prefix", () => {
  assert(inferType("error-handling.sdoc", {}) === null);
  assert(inferType("readme.sdoc", {}) === null);
});

console.log("\n--- nested code fences ---");

test("4-backtick fence contains 3-backtick content", () => {
  const r = parseSdoc("# Doc\n{\n````\n```js\nlet x = 1;\n```\n````\n}");
  assert(r.nodes.length === 1);
  const code = r.nodes[0].children.find((n) => n.type === "code");
  assert(code);
  assert(code.text.includes("```js"));
  assert(code.text.includes("let x = 1;"));
});

test("4-backtick fence not closed by 3 backticks", () => {
  const r = parseSdoc("# Doc\n{\n````\n```\nstill code\n```\n````\n}");
  const code = r.nodes[0].children.find((n) => n.type === "code");
  assert(code);
  assert(code.text.includes("still code"));
  assert(code.text.includes("```"));
});

test("braces inside nested code fence do not affect scope", () => {
  const r = parseSdoc("# Doc\n{\n````\n```\nfunction() {\n}\n```\n````\n    Paragraph after.\n}");
  assert(r.nodes.length === 1);
  const para = r.nodes[0].children.find((n) => n.type === "paragraph" && n.text.includes("Paragraph"));
  assert(para, "paragraph after nested fence should be inside the document scope");
});

test("extractMeta finds @meta inside document scope", () => {
  const r = parseSdoc("# Doc\n{\n    # Meta @meta\n    {\n        type: skill\n    }\n    # Content\n    {\n        text\n    }\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.type === "skill", "should find type inside document scope");
  // @meta should be stripped from output nodes
  const docChildren = result.nodes[0].children;
  const hasMeta = docChildren.some((n) => n.id === "meta");
  assert(!hasMeta, "@meta should be stripped from children");
});

// ============================================================
console.log("\n--- Company and confidential ---");

test("extractMeta promotes company and confidential", () => {
  const r = parseSdoc("# Meta @meta\n{\n    company: Acme Corp\n\n    confidential: true\n}\n# Body\n{\n    text\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.company === "Acme Corp", "should promote company");
  assert(result.meta.confidential === "true", "should promote confidential");
});

test("confidential: true renders notice in doc HTML", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n    confidential: true\n}\n# Body\n{\n    Content.\n}", "Test");
  assert(html.includes("sdoc-confidential-notice"), "should have notice element");
  assert(html.includes("CONFIDENTIAL"), "should contain CONFIDENTIAL text");
});

test("confidential with company renders entity in doc HTML", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n    company: Acme Corp\n\n    confidential: true\n}\n# Body\n{\n    Content.\n}", "Test");
  assert(html.includes("Acme Corp"), "should include company name in notice");
});

test("company renders in footer of doc HTML", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n    company: Acme Corp\n}\n# Body\n{\n    Content.\n}", "Test");
  assert(html.includes("sdoc-company-footer"), "should have company in footer");
  assert(html.includes("Acme Corp"), "should have company name");
  assert(html.includes("sdoc-page-footer"), "should have footer element");
});

test("no company or confidential produces no notice or company footer", () => {
  const html = renderHtmlDocument("# Meta @meta\n{\n    type: doc\n}\n# Body\n{\n    Content.\n}", "Test");
  assert(!html.includes('<div class="sdoc-confidential-notice">'), "no notice element");
  assert(!html.includes('<span class="sdoc-company-footer">'), "no company footer element");
});

// ============================================================
console.log("\n--- Bare @meta and @about ---");

test("bare @meta { } is parsed as a scope with id 'meta'", () => {
  const r = parseSdoc("# Doc {\n    @meta {\n        type: doc\n    }\n    # Body {\n        Content.\n    }\n}");
  assert(r.errors.length === 0, "no parse errors: " + r.errors.map(e => e.message).join(", "));
  const doc = r.nodes[0];
  const metaNode = doc.children.find(n => n.type === "scope" && n.id === "meta");
  assert(metaNode, "should find scope with id 'meta'");
});

test("bare @about { } is parsed as a scope with id 'about'", () => {
  const r = parseSdoc("# Doc {\n    @about {\n        Summary of this document.\n    }\n    # Body {\n        Content.\n    }\n}");
  assert(r.errors.length === 0, "no parse errors");
  const doc = r.nodes[0];
  const aboutNode = doc.children.find(n => n.type === "scope" && n.id === "about");
  assert(aboutNode, "should find scope with id 'about'");
});

test("extractMeta works with bare @meta", () => {
  const r = parseSdoc("# Doc {\n    @meta {\n        type: doc\n\n        company: Acme Corp\n    }\n    # Body {\n        Content.\n    }\n}");
  const result = extractMeta(r.nodes);
  assert(result.meta.type === "doc", "should extract type");
  assert(result.meta.company === "Acme Corp", "should extract company");
});

test("extractAbout works with bare @about", () => {
  const r = parseSdoc("# Doc {\n    @about {\n        This is the summary.\n    }\n    # Body {\n        Content.\n    }\n}");
  const result = extractMeta(r.nodes);
  const about = extractAbout(r.nodes);
  assert(about === "This is the summary.", "should extract about text, got: " + about);
});

test("bare @meta on separate line from brace", () => {
  const r = parseSdoc("# Doc {\n    @meta\n    {\n        type: skill\n    }\n    # Body {\n        Content.\n    }\n}");
  assert(r.errors.length === 0, "no parse errors");
  const result = extractMeta(r.nodes);
  assert(result.meta.type === "skill", "should extract type from bare @meta with brace on next line");
});

test("bare @meta at top level (outside document scope)", () => {
  const r = parseSdoc("@meta {\n    type: doc\n}\n\n# Body {\n    Content.\n}");
  assert(r.errors.length === 0, "no parse errors: " + r.errors.map(e => e.message).join(", "));
  const result = extractMeta(r.nodes);
  assert(result.meta.type === "doc", "should extract type from top-level bare @meta");
});

test("bare @about at top level (outside document scope)", () => {
  const r = parseSdoc("@about {\n    Summary text here.\n}\n\n# Body {\n    Content.\n}");
  assert(r.errors.length === 0, "no parse errors");
  const about = extractAbout(r.nodes);
  assert(about === "Summary text here.", "should extract about text from top level");
});

test("bare directives do not match non-meta/about", () => {
  const r = parseSdoc("# Doc {\n    @random {\n        stuff\n    }\n}");
  // @random is NOT a bare directive — it should be treated as paragraph text
  const doc = r.nodes[0];
  const randomScope = doc.children.find(n => n.type === "scope" && n.id === "random");
  assert(!randomScope, "@random should not create a scope");
});

// ============================================================
console.log("\n--- Signposts: parsing ---");

const NEW_SIGNPOST_IDS = ["not-about", "related-resources", "reading-guide", "editing-guide"];

for (const id of NEW_SIGNPOST_IDS) {
  test(`bare @${id} { on one line parses as a headingless scope`, () => {
    const r = parseSdoc(`# Doc {\n    @${id} {\n        Text.\n    }\n    # Body {\n        Content.\n    }\n}`);
    assert(r.errors.length === 0, "no parse errors");
    const node = r.nodes[0].children.find((n) => n.type === "scope" && n.id === id);
    assert(node, `should find scope with id '${id}'`);
    assert(node.hasHeading === false, "bare form has no heading");
  });

  test(`bare @${id} with the brace on the next line parses as a scope`, () => {
    const r = parseSdoc(`# Doc {\n    @${id}\n    {\n        Text.\n    }\n}`);
    assert(r.errors.length === 0, "no parse errors");
    assert(r.nodes[0].children.some((n) => n.type === "scope" && n.id === id), "scope found");
  });

  test(`braceless bare @${id} at top level parses as a scope`, () => {
    const r = parseSdoc(`@${id}\nText.\n\n# Body {\n    Content.\n}`);
    assert(r.errors.length === 0, "no parse errors");
    const node = r.nodes.find((n) => n.type === "scope" && n.id === id);
    assert(node, "scope found");
    assert(node.children.some((c) => c.type === "paragraph" && c.text === "Text."), "content captured");
  });
}

test("a mid-line reference to a signpost stays a paragraph", () => {
  const r = parseSdoc("# Doc {\n    See @reading-guide for details.\n}");
  const children = r.nodes[0].children;
  assert(children.length === 1 && children[0].type === "paragraph", "one paragraph, no scope");
});

test("@reading-guide followed by text on the same line is not a directive", () => {
  const r = parseSdoc("# Doc {\n    @reading-guide is where to start.\n}");
  assert(!r.nodes[0].children.some((n) => n.type === "scope"), "no scope created");
});

test("a bare signpost ends a braceless scope and becomes its sibling", () => {
  const r = parseSdoc("# Doc {\n    # Intro\n    Text.\n    @editing-guide {\n        Rules.\n    }\n}");
  const children = r.nodes[0].children;
  assert(children.length === 2, "two siblings, got " + children.length);
  assert(children[1].id === "editing-guide", "second sibling is @editing-guide");
});

test("SIGNPOST_IDS lists the five signposts in conventional order", () => {
  assert(JSON.stringify(SIGNPOST_IDS) === JSON.stringify(["about", "not-about", "related-resources", "reading-guide", "editing-guide"]));
});

test("RESERVED_SCOPE_IDS is @meta plus the signposts", () => {
  assert(RESERVED_SCOPE_IDS.size === 6 && RESERVED_SCOPE_IDS.has("meta") && SIGNPOST_IDS.every((id) => RESERVED_SCOPE_IDS.has(id)));
});

test("EXPORT_HIDDEN_SIGNPOST_IDS is every signpost except @reading-guide", () => {
  assert(JSON.stringify(EXPORT_HIDDEN_SIGNPOST_IDS) === JSON.stringify(["about", "not-about", "related-resources", "editing-guide"]));
});

test("getSignpost matches case-insensitively and ignores other scopes", () => {
  assert(getSignpost({ type: "scope", id: "Not-About" }).id === "not-about");
  assert(getSignpost({ type: "scope", id: "overview" }) === null);
  assert(getSignpost({ type: "paragraph" }) === null);
  assert(getSignpost({ type: "scope", id: "meta" }) === null, "@meta is reserved but not a signpost");
});

// ============================================================
console.log("\n--- Signposts: rendering ---");

const SIGNPOST_TITLES = { "not-about": "Not About", "related-resources": "Related Resources", "reading-guide": "Reading Guide", "editing-guide": "Editing Guide" };

for (const id of NEW_SIGNPOST_IDS) {
  test(`bare @${id} renders as a labelled signpost`, () => {
    const html = renderHtmlBody(`# Doc {\n    @${id} {\n        Some text.\n    }\n}`, { includeSignposts: true });
    assert(new RegExp(`<section class="[^"]*sdoc-meta-section sdoc-signpost sdoc-signpost-${id}"`).test(html), "both classes present");
    const m = html.match(new RegExp(`<h\\d[^>]*\\bid="${id}"[^>]*>(?:<span class="sdoc-toggle"[^>]*></span>)?([^<]+)</h\\d>`));
    assert(m, "heading with the section id");
    assert(m[1] === SIGNPOST_TITLES[id], `default title should be "${SIGNPOST_TITLES[id]}", got: ${m[1]}`);
  });

  test(`empty @${id} renders nothing`, () => {
    const html = renderHtmlBody(`# Doc {\n    @${id} {\n    \n    }\n    # Body {\n        Content.\n    }\n}`, { includeSignposts: true });
    assert(!/<section [^>]*sdoc-meta-section/.test(html), "no signpost element");
  });
}

test("@about carries the signpost classes and keeps sdoc-meta-section", () => {
  const html = renderHtmlBody("# Doc {\n    @about {\n        Summary.\n    }\n}", { includeSignposts: true });
  assert(/<section class="[^"]*sdoc-meta-section sdoc-signpost sdoc-signpost-about"/.test(html), "all three classes on @about");
});

test("heading-form signpost keeps its custom title", () => {
  const html = renderHtmlBody("# Doc {\n    # Further Reading @related-resources {\n        {[table]\n            Resource | Relation\n            [A](a.sdoc) | Sibling\n        }\n    }\n}", { includeSignposts: true });
  assert(/>Further Reading<\/h\d>/.test(html), "custom title kept");
  assert(html.includes("sdoc-signpost-related-resources"));
});

test("mixed-case id still gets the canonical per-section class", () => {
  const html = renderHtmlBody("# Doc {\n    # Scope @Not-About {\n        Text.\n    }\n}", { includeSignposts: true });
  assert(html.includes("sdoc-signpost-not-about"));
});

test("the @related-resources table renders as a table inside the signpost", () => {
  const html = renderHtmlBody("# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [Spec](spec.sdoc) | Normative source\n        }\n    }\n}", { includeSignposts: true });
  const section = html.slice(html.indexOf("sdoc-signpost-related-resources"));
  assert(/<table/.test(section), "table rendered");
  assert(section.includes('href="spec.sdoc"'), "link rendered");
});

// ============================================================
console.log("\n--- Signposts: export visibility ---");

const ALL_SIGNPOSTS_SRC = "# Doc {\n    @about {\n        A.\n    }\n    @not-about {\n        - B.\n    }\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [X](x.sdoc) | Sibling\n        }\n    }\n    @reading-guide {\n        Start at the top.\n    }\n    @editing-guide {\n        - Keep it short.\n    }\n    # Body {\n        Real content.\n    }\n}";

function signpostsIn(html) {
  return SIGNPOST_IDS.filter((id) => new RegExp(`<section [^>]*sdoc-signpost-${id}\\b`).test(html));
}

test("export default keeps @reading-guide and drops the other four", () => {
  const html = renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T");
  assert(JSON.stringify(signpostsIn(html)) === JSON.stringify(["reading-guide"]), "got " + signpostsIn(html));
  assert(html.includes("Real content."));
});

test("renderHtmlBody default applies the same rule", () => {
  assert(JSON.stringify(signpostsIn(renderHtmlBody(ALL_SIGNPOSTS_SRC))) === JSON.stringify(["reading-guide"]));
});

test("includeSignposts: true keeps all five", () => {
  assert(signpostsIn(renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { includeSignposts: true })).length === 5);
});

test("includeAbout: true keeps @about on top of the defaults, and nothing more", () => {
  const expected = JSON.stringify(["about", "reading-guide"]);
  assert(JSON.stringify(signpostsIn(renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { includeAbout: true }))) === expected);
  assert(JSON.stringify(signpostsIn(renderHtmlBody(ALL_SIGNPOSTS_SRC, { includeAbout: true }))) === expected);
});

test("signposts keeps a single section on top of the defaults", () => {
  const html = renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { signposts: { "related-resources": true } });
  assert(JSON.stringify(signpostsIn(html)) === JSON.stringify(["related-resources", "reading-guide"]), "got " + signpostsIn(html));
});

test("signposts drops a section shown by default", () => {
  const html = renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { signposts: { "reading-guide": false } });
  assert(signpostsIn(html).length === 0, "got " + signpostsIn(html));
  assert(html.includes("Real content."));
});

test("signposts applies on top of includeSignposts: true", () => {
  const html = renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { includeSignposts: true, signposts: { "editing-guide": false } });
  assert(JSON.stringify(signpostsIn(html)) === JSON.stringify(["about", "not-about", "related-resources", "reading-guide"]));
});

test("signposts applies on top of includeAbout: true", () => {
  const html = renderHtmlBody(ALL_SIGNPOSTS_SRC, { includeAbout: true, signposts: { "editing-guide": true, "reading-guide": false } });
  assert(JSON.stringify(signpostsIn(html)) === JSON.stringify(["about", "editing-guide"]));
});

test("hiddenSignposts resolves the options to the ids a render drops", () => {
  assert(JSON.stringify(hiddenSignposts()) === JSON.stringify(["about", "not-about", "related-resources", "editing-guide"]));
  assert(JSON.stringify(hiddenSignposts({ includeSignposts: true })) === "[]");
  assert(JSON.stringify(hiddenSignposts({ includeAbout: true })) === JSON.stringify(["not-about", "related-resources", "editing-guide"]));
  assert(JSON.stringify(hiddenSignposts({ includeSignposts: false, includeAbout: true })) === JSON.stringify(["about", "not-about", "related-resources", "editing-guide"]));
});

test("hiddenSignposts matches ids case-insensitively and ignores unknown ids and non-booleans", () => {
  const hidden = hiddenSignposts({ signposts: { "Related-Resources": true, "editing-guide": "yes", "body": true, "meta": true } });
  assert(JSON.stringify(hidden) === JSON.stringify(["about", "not-about", "editing-guide"]), "got " + hidden);
});

test("an explicit includeSignposts: false wins over includeAbout: true", () => {
  const html = renderHtmlDocument(ALL_SIGNPOSTS_SRC, "T", { includeSignposts: false, includeAbout: true });
  assert(JSON.stringify(signpostsIn(html)) === JSON.stringify(["reading-guide"]));
});

test("a nested @not-about inside a body section is exported as an ordinary section", () => {
  const html = renderHtmlBody("# Doc {\n    # Body {\n        @not-about {\n            Nested.\n        }\n        Text.\n    }\n}");
  assert(html.includes("Nested."), "content kept");
  assert(!html.includes("sdoc-signpost"), "not styled as a signpost");
});

test("stripSignposts defaults to the export-hidden sections, without mutating", () => {
  const r = parseSdoc(ALL_SIGNPOSTS_SRC);
  const before = JSON.stringify(r.nodes);
  const ids = stripSignposts(r.nodes)[0].children.filter((n) => n.id).map((n) => n.id);
  assert(JSON.stringify(ids) === JSON.stringify(["reading-guide"]), "got " + ids);
  assert(JSON.stringify(r.nodes) === before, "input not mutated");
});

test("stripSignposts takes an explicit id list", () => {
  const r = parseSdoc(ALL_SIGNPOSTS_SRC);
  const ids = stripSignposts(r.nodes, ["reading-guide"])[0].children.filter((n) => n.id).map((n) => n.id);
  assert(!ids.includes("reading-guide") && ids.includes("about"));
});

test("stripAboutScopes still removes only @about", () => {
  const r = parseSdoc(ALL_SIGNPOSTS_SRC);
  const ids = stripAboutScopes(r.nodes)[0].children.filter((n) => n.id).map((n) => n.id);
  assert(!ids.includes("about"), "about removed");
  assert(ids.includes("not-about") && ids.includes("editing-guide"), "other sections untouched");
});

test("isSignpostEmpty is the function isAboutEmpty names", () => {
  assert(isAboutEmpty === isSignpostEmpty);
  assert(isSignpostEmpty({ children: [{ type: "paragraph", text: "  " }] }) === true);
  assert(isSignpostEmpty({ children: [{ type: "table", headers: [], rows: [] }] }) === false);
});

// ============================================================
console.log("\n--- Signposts: extraction ---");

test("extractSignpost joins blocks with a blank line and keeps links", () => {
  const r = parseSdoc("# Doc {\n    @not-about {\n        Not covered here.\n\n        - Slides: see [slide guide](slides.sdoc).\n    }\n}");
  const text = extractSignpost(r.nodes, "not-about");
  assert(text === "Not covered here.\n\nSlides: see [slide guide](slides.sdoc).", "got: " + JSON.stringify(text));
});

test("extractSignpost leaves out a table's header row", () => {
  const r = parseSdoc("@related-resources {\n    {[table]\n        Resource | Relation\n        [X](x.sdoc) | Sibling\n    }\n}\n# Doc {\n    Body.\n}");
  const text = extractSignpost(r.nodes, "related-resources");
  assert(text === "[X](x.sdoc) | Sibling", "got: " + JSON.stringify(text));
});

test("extractSignpost returns null for absent, empty and unknown sections", () => {
  const r = parseSdoc("# Doc {\n    @editing-guide {\n    }\n    # Body {\n        Text.\n    }\n}");
  assert(extractSignpost(r.nodes, "not-about") === null, "absent");
  assert(extractSignpost(r.nodes, "editing-guide") === null, "empty");
  assert(extractSignpost(r.nodes, "body") === null, "not a signpost");
  assert(extractSignpost(r.nodes, "meta") === null, "@meta is not a signpost");
});

test("extractSignpost matches a heading-form id case-insensitively", () => {
  const r = parseSdoc("# Doc {\n    # Rules @Editing-Guide {\n        Keep it short.\n    }\n}");
  assert(extractSignpost(r.nodes, "editing-guide") === "Keep it short.");
});

test("extractSignpost finds a section at top level outside a document scope", () => {
  const r = parseSdoc("@reading-guide {\n    Start here.\n}\n\n# Body {\n    Text.\n}");
  assert(extractSignpost(r.nodes, "reading-guide") === "Start here.");
});

test("extractSignpost finds a section written beside the root scope", () => {
  const r = parseSdoc("@editing-guide {\n    Rules.\n}\n\n# Doc {\n    # Body {\n        Text.\n    }\n}");
  assert(extractSignpost(r.nodes, "editing-guide") === "Rules.");
});

test("extractSignposts returns present non-empty sections keyed by id", () => {
  const r = parseSdoc("# Doc {\n    @about {\n        Summary.\n    }\n    @editing-guide {\n    }\n    # Body {\n        Text.\n    }\n}");
  const all = extractSignposts(r.nodes);
  assert(JSON.stringify(Object.keys(all)) === JSON.stringify(["about"]), "got " + Object.keys(all));
  assert(JSON.stringify(extractSignposts(parseSdoc("# Doc {\n    Text.\n}").nodes)) === "{}");
});

test("extractAbout still joins paragraphs with a space (unchanged)", () => {
  const r = parseSdoc("# Doc {\n    @about {\n        First.\n\n        Second.\n    }\n}");
  assert(extractAbout(r.nodes) === "First. Second.");
});

test("extractRelatedResources returns label, href and relation per row", () => {
  const r = parseSdoc("# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [Spec](spec.sdoc) | Normative source\n            [**Guide**](guide.sdoc#intro) | Prerequisite\n        }\n    }\n}");
  const pages = extractRelatedResources(r.nodes);
  assert(pages.length === 2);
  assert(pages[0].label === "Spec" && pages[0].href === "spec.sdoc" && pages[0].relation === "Normative source");
  assert(pages[1].label === "Guide" && pages[1].href === "guide.sdoc#intro");
});

test("extractRelatedResources and extractReadingGuide skip a row that is not exactly two cells", () => {
  const r = parseSdoc("# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [A](a.sdoc) | Sibling | Extra\n            [B](b.sdoc) | Sibling\n        }\n    }\n    @reading-guide {\n        {[table]\n            Sections | Note\n            @x | One | Extra\n            @x | Two\n        }\n    }\n    # X @x {\n        x\n    }\n}");
  assert(JSON.stringify(extractRelatedResources(r.nodes).map((x) => x.label)) === JSON.stringify(["B"]));
  assert(JSON.stringify(extractReadingGuide(r.nodes).entries.map((x) => x.note)) === JSON.stringify(["Two"]));
});

test("a link with any URL scheme is external to resources and to the broken-link check alike", () => {
  assert(resourceKind("tel:+123") === "external" && resourceKind("ftp://x.y/f") === "external");
  assert(resourceKind("C:\\docs\\x.txt") === "file", "a drive letter is not a scheme");
  const src = "# Doc {\n    Call [us](tel:+123), fetch [it](ftp://x.y/f), see [here](missing.sdoc).\n}";
  const w = validateRefs(parseSdoc(src).nodes, { resolveFilePath: () => false });
  assert(JSON.stringify(w.map((x) => x.href)) === JSON.stringify(["missing.sdoc"]), "only the relative path is checked as a file: " + JSON.stringify(w));
});

test("every validator gives each finding a severity", () => {
  const src = "# Doc {\n    See @missing [@nokey].\n\n    {[citations]\n        - @unused Some source.\n    }\n}";
  const nodes = parseSdoc(src).nodes;
  const all = validateRefs(nodes, { resolveFilePath: () => false }).concat(validateCitations(nodes));
  const bySeverity = Object.fromEntries(all.map((x) => [x.type, x.severity]));
  assert(bySeverity["broken-ref"] === "error" && bySeverity["broken-citation"] === "error" && bySeverity["unused-citation"] === "warning", JSON.stringify(bySeverity));
});

test("extractRelatedResources classifies each resource as sdoc, file or external", () => {
  const r = parseSdoc("# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [Spec](../spec.sdoc#refs) | Source\n            [Logo](img/logo.svg) | Artwork\n            https://github.com/o/r | Repository\n            [Here](#here) | Not a resource\n        }\n    }\n}");
  const got = extractRelatedResources(r.nodes).map((x) => x.label + ":" + x.kind);
  assert(JSON.stringify(got) === JSON.stringify(["Spec:sdoc", "Logo:file", "https://github.com/o/r:external"]), JSON.stringify(got));
});

test("resourceKind: a scheme is external, a .sdoc path is sdoc, anything else is file", () => {
  assert(resourceKind("https://x.y/a.sdoc") === "external" && resourceKind("mailto:a@b.c") === "external");
  assert(resourceKind("a/b.sdoc?x=1#s") === "sdoc" && resourceKind("../c.SDOC") === "sdoc");
  assert(resourceKind("data.json") === "file" && resourceKind("dir/") === "file");
});

test("resourceKind returns null for an href that is not a string", () => {
  assert(resourceKind(undefined) === null && resourceKind(null) === null && resourceKind(42) === null);
});

test("extractRelatedResources skips malformed rows and returns null when absent", () => {
  const r = parseSdoc("# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            Not a link | Sibling\n            [Ok](ok.sdoc) | Sibling\n        }\n    }\n}");
  assert(extractRelatedResources(r.nodes).length === 1);
  assert(extractRelatedResources(parseSdoc("# Doc {\n    Text.\n}").nodes) === null);
});

test("extractReadingGuide returns the free text and the table entries", () => {
  const r = parseSdoc("# Doc {\n    @reading-guide {\n        Skim once.\n\n        {[table]\n            Sections | Note\n            @intro, @usage | Start here\n        }\n    }\n    # Intro @intro {\n        A.\n    }\n    # Usage @usage {\n        B.\n    }\n}");
  const guide = extractReadingGuide(r.nodes);
  assert(guide.text === "Skim once.");
  assert(guide.entries.length === 1);
  assert(JSON.stringify(guide.entries[0].sections) === JSON.stringify(["intro", "usage"]));
  assert(guide.entries[0].note === "Start here");
  assert(extractReadingGuide(parseSdoc("# Doc {\n    Text.\n}").nodes) === null);
});

test("listSections and extractSection exclude every signpost", () => {
  const r = parseSdoc("# Doc {\n    # Not About @not-about {\n        X.\n    }\n    # Guide @reading-guide {\n        Y.\n    }\n    # Rules @editing-guide {\n        Z.\n    }\n    # Pages @related-resources {\n        W.\n    }\n    # Body @body {\n        Real.\n    }\n}");
  const ids = listSections(r.nodes).map((s) => s.id);
  assert(JSON.stringify(ids) === JSON.stringify(["body"]), "got " + ids);
  for (const id of NEW_SIGNPOST_IDS) assert(extractSection(r.nodes, id) === null, id + " should not be extractable");
});

// ============================================================
console.log("\n--- Signposts: validation ---");

const VALID_SIGNPOST_DOC = `# Doc {
    @about {
        What this is.
    }
    @not-about {
        - Slides: they need their own layout rules.
    }
    @related-resources {
        {[table]
            Resource | Relation
            [Spec](spec.sdoc) | Normative source
        }
    }
    @reading-guide {
        Skim once.

        {[.]
            - Then dip in.
        }

        {[table]
            Sections | Note
            @intro, @usage | Start here
        }
    }
    @editing-guide {
        - Keep it short.
          {[.]
            - Nested lists are fine.
          }
    }
    # Intro @intro {
        A.
    }
    # Usage @usage {
        B.
    }
}`;

function signpostFindings(src) {
  const r = parseSdoc(src);
  assert(r.errors.length === 0, "parse errors: " + r.errors.map((e) => e.message).join(", "));
  return validateSignposts(r.nodes);
}
function findingTypes(src) {
  return signpostFindings(src).map((f) => f.type);
}
// A document with one signpost body swapped in, and @intro/@usage to point at.
function withSection(id, body) {
  return `# Doc {\n    @${id} {\n${body}\n    }\n    # Intro @intro {\n        A.\n    }\n    # Usage @usage {\n        B.\n    }\n}`;
}
const TABLE = (header, ...rows) => `        {[table]\n            ${header}\n${rows.map((r) => "            " + r).join("\n")}\n        }`;

test("meta warns when consecutive key-value lines merge into one paragraph", () => {
  const src = withSection("meta", "        type: doc\n        sdoc-version: 0.2\n        company: Acme");
  const f = signpostFindings(src);
  assert(f.length === 1 && f[0].type === "meta-joined-pairs", JSON.stringify(f));
  assert(f[0].severity === "warning" && f[0].lineStart === 3, JSON.stringify(f));
  assert(f[0].message.includes("blank line"), f[0].message);
  assert(extractMeta(parseSdoc(src).nodes).meta.type === "doc sdoc-version: 0.2 company: Acme", "warning must not change metadata parsing");
});

test("meta accepts separated pairs, wrapped prose, URLs and sub-scopes", () => {
  for (const body of [
    "        type: doc\n\n        company: Acme",
    "        description: A long description\n        continued on another line",
    "        source: https://example.com/doc",
    "        title: Part 2: The Return",
    "        description: Two modes of operation: fast and slow",
    "        # Header {\n            Label: value other: prose\n        }",
  ]) {
    const f = signpostFindings(withSection("meta", body));
    assert(f.length === 0, JSON.stringify(f));
  }
  assert(signpostFindings(withSection("about", "        type: doc company: Acme")).length === 0);
});

test("a document using every signpost correctly has no findings", () => {
  const f = signpostFindings(VALID_SIGNPOST_DOC);
  assert(f.length === 0, JSON.stringify(f));
});

test("a document with no signposts has no findings", () => {
  assert(signpostFindings("# Doc {\n    # Body {\n        Text.\n    }\n}").length === 0);
});

test("reserved scopes beside the root scope count as top level", () => {
  assert(signpostFindings("# Meta @meta {\n    sdoc-version: 0.2\n}\n@about {\n    Summary.\n}\n# Doc {\n    @editing-guide {\n        Rules.\n    }\n    Body.\n}").length === 0);
});

test("placement: a signpost below the top level", () => {
  const f = signpostFindings("# Doc {\n    # Body {\n        @about {\n            Nested.\n        }\n    }\n}");
  assert(f.length === 1 && f[0].type === "reserved-scope-placement" && f[0].id === "about", JSON.stringify(f));
  assert(f[0].lineStart === 3, "line of the nested scope, got " + f[0].lineStart);
});

test("placement: a nested @meta is reported too", () => {
  assert(findingTypes("# Doc {\n    # Body {\n        @meta {\n            type: doc\n        }\n    }\n}").includes("reserved-scope-placement"));
});

test("duplicate: the second occurrence is reported", () => {
  const f = signpostFindings("# Doc {\n    @editing-guide {\n        One.\n    }\n    # Rules @editing-guide {\n        Two.\n    }\n}");
  assert(f.length === 1 && f[0].type === "reserved-scope-duplicate" && f[0].lineStart === 5, JSON.stringify(f));
});

test("content: a code block in @about", () => {
  assert(JSON.stringify(findingTypes(withSection("about", "        Text.\n        ```js\n        x();\n        ```"))) === JSON.stringify(["signpost-content"]));
});

test("content: a table in @not-about", () => {
  assert(JSON.stringify(findingTypes(withSection("not-about", TABLE("A | B", "1 | 2")))) === JSON.stringify(["signpost-content"]));
});

test("content: a sub-scope inside a list item of @editing-guide", () => {
  assert(findingTypes(withSection("editing-guide", "        - Item {\n            # Sub {\n                X.\n            }\n          }")).includes("signpost-content"));
});

test("content: a blockquote in @editing-guide", () => {
  assert(findingTypes(withSection("editing-guide", "        > Quoted.")).includes("signpost-content"));
});

test("content: a paragraph in @related-resources", () => {
  const types = findingTypes(withSection("related-resources", "        These go together.\n\n" + TABLE("Resource | Relation", "[A](a.sdoc) | Sibling")));
  assert(JSON.stringify(types) === JSON.stringify(["signpost-content"]), JSON.stringify(types));
});

test("content: a list after the table in @reading-guide", () => {
  const types = findingTypes(withSection("reading-guide", TABLE("Sections | Note", "@intro | Start") + "\n\n        - Afterthought."));
  assert(JSON.stringify(types) === JSON.stringify(["signpost-content"]), JSON.stringify(types));
});

test("content: a code block before the table in @reading-guide", () => {
  const types = findingTypes(withSection("reading-guide", "        ```\n        x\n        ```\n\n" + TABLE("Sections | Note", "@intro | Start")));
  assert(JSON.stringify(types) === JSON.stringify(["signpost-content"]), JSON.stringify(types));
});

test("table: @reading-guide with prose but no table", () => {
  assert(JSON.stringify(findingTypes(withSection("reading-guide", "        Just prose."))) === JSON.stringify(["signpost-table"]));
});

test("content: a table written straight after an implicit list item belongs to that item", () => {
  // The parser attaches a block that follows "- item" to the item, so the
  // table is inside the list and the section has no table of its own.
  const types = findingTypes(withSection("reading-guide", "        - Dip in.\n" + TABLE("Sections | Note", "@intro | Start")));
  assert(types.includes("signpost-content") && types.includes("signpost-table"), JSON.stringify(types));
});

test("table: @related-resources with no table", () => {
  assert(findingTypes(withSection("related-resources", "        - [A](a.sdoc)")).includes("signpost-table"));
});

test("table: @related-resources with two tables", () => {
  const types = findingTypes(withSection("related-resources", TABLE("Resource | Relation", "[A](a.sdoc) | Sibling") + "\n" + TABLE("Resource | Relation", "[B](b.sdoc) | Sibling")));
  assert(JSON.stringify(types) === JSON.stringify(["signpost-table"]), JSON.stringify(types));
});

test("table: wrong header", () => {
  assert(JSON.stringify(findingTypes(withSection("related-resources", TABLE("Document | Why", "[A](a.sdoc) | Sibling")))) === JSON.stringify(["signpost-table"]));
});

test("table: header matches case-insensitively", () => {
  assert(findingTypes(withSection("related-resources", TABLE("resource | RELATION", "[A](a.sdoc) | Sibling"))).length === 0);
});

test("table: a headerless table fails the header rule", () => {
  const src = withSection("related-resources", "        {[table headerless]\n            [A](a.sdoc) | Sibling\n        }");
  assert(JSON.stringify(findingTypes(src)) === JSON.stringify(["signpost-table"]));
});

test("table: a row with three cells", () => {
  assert(JSON.stringify(findingTypes(withSection("related-resources", TABLE("Resource | Relation", "[A](a.sdoc) | Sibling | Extra")))) === JSON.stringify(["signpost-table"]));
});

test("table: an empty Relation cell", () => {
  const f = signpostFindings(withSection("related-resources", TABLE("Resource | Relation", "[A](a.sdoc) | ")));
  assert(f.length === 1 && f[0].type === "signpost-table" && /Relation/.test(f[0].message), JSON.stringify(f));
});

test("table: a Resource cell with two links", () => {
  assert(JSON.stringify(findingTypes(withSection("related-resources", TABLE("Resource | Relation", "[A](a.sdoc) [B](b.sdoc) | Siblings")))) === JSON.stringify(["signpost-table"]));
});

test("table: a Resource cell with plain text", () => {
  assert(JSON.stringify(findingTypes(withSection("related-resources", TABLE("Resource | Relation", "the spec | Sibling")))) === JSON.stringify(["signpost-table"]));
});

test("table: a Resource may be another SDOC document, any project file, or an external URL", () => {
  const rows = [
    "[Spec](spec.sdoc#grammar) | Normative source",
    "[Theme](../themes/default/theme.css) | Stylesheet the examples use",
    "https://github.com/entropicwarrior/sdoc | Upstream repository",
    "<https://example.com/docs> | Product documentation",
    "[Owner](mailto:docs@example.com) | Who to ask",
  ];
  const f = signpostFindings(withSection("related-resources", TABLE("Resource | Relation", ...rows)));
  assert(f.length === 0, JSON.stringify(f));
});

test("table: a Resource pointing into this document is rejected", () => {
  const f = signpostFindings(withSection("related-resources", TABLE("Resource | Relation", "[Intro](#intro) | Start here")));
  assert(f.length === 1 && f[0].type === "signpost-table" && /@reading-guide/.test(f[0].message), JSON.stringify(f));
});

test("table: a Resource given by an absolute path or a file: URL is rejected", () => {
  for (const row of ["[Hosts](/etc/hosts) | Absolute", "[Tmp](file:///tmp/x) | File URL", "[Win](C:\\docs\\x.sdoc) | Drive path"]) {
    const f = signpostFindings(withSection("related-resources", TABLE("Resource | Relation", row)));
    assert(f.length === 1 && /relative/.test(f[0].message), row + ": " + JSON.stringify(f));
  }
});

test("content: a link in @not-about is rejected, in a paragraph or a list item at any depth", () => {
  const cases = [
    "        Slides are covered in [Slide Authoring](slides.sdoc).",
    "        - Slides: see [Slide Authoring](slides.sdoc).",
    "        - Styling\n          {[.]\n            - Themes: https://example.com/themes\n          }",
  ];
  for (const body of cases) {
    const f = signpostFindings(withSection("not-about", body));
    assert(f.length === 1 && f[0].type === "signpost-content" && /holds no links/.test(f[0].message), body + ": " + JSON.stringify(f));
  }
});

test("content: @not-about giving reasons, with no links, is valid", () => {
  assert(signpostFindings(withSection("not-about", "        - Slides: they need their own layout rules.\n        - Theming: nobody has written it yet.")).length === 0);
});

test("content: links stay allowed in @about and @editing-guide", () => {
  assert(signpostFindings(withSection("about", "        See [the spec](spec.sdoc).")).length === 0);
  assert(signpostFindings(withSection("editing-guide", "        - Follow [the style guide](style.sdoc).")).length === 0);
});

test("content: a section reference in @about is an error, in a paragraph or a list item at any depth", () => {
  const cases = [
    "        Start with @intro.",
    "        - Covers usage, see @usage.",
    "        - Topics\n          {[.]\n            - Basics: read @intro first\n          }",
  ];
  for (const body of cases) {
    const f = signpostFindings(withSection("about", body));
    assert(f.length === 1 && f[0].type === "signpost-content" && f[0].severity === "error" && /no section references/.test(f[0].message), body + ": " + JSON.stringify(f));
  }
});

test("content: @about may mention an @id as code, escaped, or in an email address", () => {
  assert(signpostFindings(withSection("about", "        Defines the `@intro` scope and the \\@usage id. Mail docs@example.com.")).length === 0);
});

test("content: section references stay allowed in @editing-guide", () => {
  assert(signpostFindings(withSection("editing-guide", "        - Keep @intro and @usage in step.")).length === 0);
});

test("table: a Sections cell with a bare word", () => {
  assert(JSON.stringify(findingTypes(withSection("reading-guide", TABLE("Sections | Note", "@intro, usage | Start")))) === JSON.stringify(["signpost-table"]));
});

test("ref: a Sections reference that does not resolve is reported once, by validateRefs", () => {
  const src = withSection("reading-guide", TABLE("Sections | Note", "@intro, @nope | Start"));
  assert(signpostFindings(src).length === 0, JSON.stringify(signpostFindings(src)));
  const w = validateRefs(parseSdoc(src).nodes);
  assert(w.length === 1 && w[0].type === "broken-ref" && w[0].id === "nope", JSON.stringify(w));
});

test("ref: a Sections reference resolves by explicit @id", () => {
  assert(signpostFindings(withSection("reading-guide", TABLE("Sections | Note", "@intro, @usage | Start"))).length === 0);
});

test("ref: a Sections reference matching only a title slug is broken, and names the heading", () => {
  const src = "# Doc {\n    @reading-guide {\n        {[table]\n            Sections | Note\n            @intro | Start\n        }\n    }\n    # Intro {\n        A.\n    }\n}";
  assert(signpostFindings(src).length === 0, JSON.stringify(signpostFindings(src)));
  const w = validateRefs(parseSdoc(src).nodes);
  assert(w.length === 1 && w[0].type === "broken-ref" && w[0].id === "intro", JSON.stringify(w));
  assert(w[0].message.includes('matches the heading "Intro", which has no @id: add @intro to it'), w[0].message);
});

test("ref: a Sections reference to a reserved scope is reported once, by validateRefs", () => {
  const src = withSection("reading-guide", TABLE("Sections | Note", "@reading-guide | Start"));
  assert(findingTypes(src).length === 0, "no signpost finding: " + JSON.stringify(findingTypes(src)));
  const w = validateRefs(parseSdoc(src).nodes);
  assert(w.length === 1 && w[0].type === "broken-ref" && w[0].id === "reading-guide" && /reserved scope/.test(w[0].message), JSON.stringify(w));
});

test("ref: a reference to a reserved scope in body text is a broken reference", () => {
  for (const id of ["about", "meta", "editing-guide", "Reading-Guide"]) {
    const w = validateRefs(parseSdoc(`# Doc {\n    @about {\n        Summary.\n    }\n    # Body {\n        See @${id} for more.\n    }\n}`).nodes);
    assert(w.length === 1 && w[0].type === "broken-ref" && w[0].severity === "error" && /not a reference target/.test(w[0].message), id + ": " + JSON.stringify(w));
  }
});

test("placement: a reserved scope nested inside a correctly placed signpost or @meta is reported", () => {
  const inSignpost = signpostFindings("# Doc {\n    @about {\n        Summary.\n\n        @editing-guide {\n            - Rule.\n        }\n    }\n}");
  assert(inSignpost.some((f) => f.type === "reserved-scope-placement" && f.id === "editing-guide" && f.lineStart === 5), JSON.stringify(inSignpost));
  const inMeta = signpostFindings("# Doc {\n    @meta {\n        type: doc\n\n        @about {\n            Summary.\n        }\n    }\n}");
  assert(inMeta.some((f) => f.type === "reserved-scope-placement" && f.id === "about"), JSON.stringify(inMeta));
});

test("an empty table-model section is not reported", () => {
  assert(signpostFindings(withSection("related-resources", "")).length === 0);
});

// ============================================================
console.log("\n--- Signposts: order ---");

function orderFindings(src) {
  return validateSignposts(parseSdoc(src).nodes).filter((f) => f.type === "signpost-order");
}

test("RESERVED_ORDER is @meta then the signposts", () => {
  assert(JSON.stringify(RESERVED_ORDER) === JSON.stringify(["meta", "about", "not-about", "related-resources", "reading-guide", "editing-guide"]));
});

test("order: the conventional order has no warning", () => {
  assert(orderFindings("# Meta @meta {\n    type: doc\n}\n# Doc {\n    @about {\n        A.\n    }\n    @editing-guide {\n        - E.\n    }\n    # Body {\n        B.\n    }\n}").length === 0);
});

test("order: a signpost ranked below one before it is a warning on the later one", () => {
  const f = orderFindings("# Doc {\n    @editing-guide {\n        - E.\n    }\n    @about {\n        A.\n    }\n}");
  assert(f.length === 1 && f[0].id === "about" && f[0].lineStart === 5 && f[0].severity === "warning", JSON.stringify(f));
  assert(/should come before @editing-guide/.test(f[0].message));
});

test("order: a signpost after the body is a warning", () => {
  const f = orderFindings("# Doc {\n    # Body {\n        B.\n    }\n    @reading-guide {\n        Start.\n    }\n}");
  assert(f.length === 1 && f[0].id === "reading-guide" && /before the body/.test(f[0].message), JSON.stringify(f));
});

test("order: a paragraph before the signposts starts the body", () => {
  assert(orderFindings("# Doc {\n    Intro.\n\n    @about {\n        A.\n    }\n}").length === 1);
});

test("order: a :comment scope is neither body nor reserved", () => {
  assert(orderFindings("# Doc {\n    # Draft :comment {\n        Note.\n    }\n    @about {\n        A.\n    }\n    # Body {\n        B.\n    }\n}").length === 0);
});

test("order: @meta after a signpost is a warning on @meta", () => {
  const f = orderFindings("# Doc {\n    @about {\n        A.\n    }\n    @meta {\n        type: doc\n    }\n}");
  assert(f.length === 1 && f[0].id === "meta", JSON.stringify(f));
});

test("order: reserved scopes beside the root count in source order", () => {
  assert(orderFindings("@about {\n    A.\n}\n# Doc {\n    @editing-guide {\n        - E.\n    }\n    # Body {\n        B.\n    }\n}").length === 0);
  assert(orderFindings("@editing-guide {\n    - E.\n}\n# Doc {\n    @about {\n        A.\n    }\n}").length === 1);
});

test("order: a nested reserved id is an ordinary section, not out of order", () => {
  const f = validateSignposts(parseSdoc("# Doc {\n    # Body {\n        @about {\n            A.\n        }\n    }\n}").nodes);
  assert(JSON.stringify(f.map((x) => x.type)) === JSON.stringify(["reserved-scope-placement"]), JSON.stringify(f));
});

test("order: every other finding is an error", () => {
  const f = validateSignposts(parseSdoc("# Doc {\n    # Body {\n        @about {\n            A.\n        }\n    }\n    @not-about {\n        {[table]\n            A | B\n            1 | 2\n        }\n    }\n}").nodes);
  assert(f.length >= 2 && f.filter((x) => x.type !== "signpost-order").every((x) => x.severity === "error"), JSON.stringify(f));
});

// ============================================================
console.log("\n--- Signposts: fixSignpostOrder ---");

function expectFixed(src, expected) {
  const r = fixSignpostOrder(src);
  assert(r.changed === true, "should change; reason: " + r.reason);
  if (expected !== undefined) assert(r.text === expected, "got:\n" + r.text);
  assert(orderFindings(r.text).length === 0, "no order warning left");
  assert(fixSignpostOrder(r.text).changed === false, "fixing again changes nothing");
  return r.text;
}

test("fix: reorders, moves a signpost from after the body, and keeps a comment with its scope", () => {
  const src = "# Meta @meta {\n    sdoc-version: 0.2\n}\n# Doc {\n    @editing-guide {\n        - Keep it short.\n    }\n\n    // why this summary exists\n    @about {\n        Summary.\n    }\n    # Body @body {\n        Text.\n    }\n\n    # Start Here @reading-guide {\n        Start.\n    }\n}\n";
  const out = "# Meta @meta {\n    sdoc-version: 0.2\n}\n# Doc {\n    // why this summary exists\n    @about {\n        Summary.\n    }\n\n    # Start Here @reading-guide {\n        Start.\n    }\n\n    @editing-guide {\n        - Keep it short.\n    }\n\n    # Body @body {\n        Text.\n    }\n}\n";
  expectFixed(src, out);
});

test("fix: a signpost beside the root that must follow one inside moves into the root", () => {
  const out = expectFixed("@editing-guide {\n    - Rules.\n}\n\n# Doc {\n    @about {\n        Summary.\n    }\n    # Body {\n        Text.\n    }\n}\n");
  assert(out.startsWith("# Doc {\n    @about {"), "root first, @about inside it:\n" + out);
  assert(out.includes("    @editing-guide {\n        - Rules.\n    }"), "re-indented into the root:\n" + out);
});

test("fix: a signpost after the root moves into it, re-indented", () => {
  const out = expectFixed("# Doc {\n    @about {\n        Summary.\n    }\n    # Body {\n        Text.\n    }\n}\n\n@editing-guide {\n    - Rules.\n}\n");
  assert(out === "# Doc {\n    @about {\n        Summary.\n    }\n\n    @editing-guide {\n        - Rules.\n    }\n\n    # Body {\n        Text.\n    }\n}\n", "got:\n" + out);
});

test("fix: paragraphs either side of a moved signpost stay separate", () => {
  const out = expectFixed("# Doc {\n    Intro.\n    @about {\n        A.\n    }\n    More.\n}\n");
  const paragraphs = parseSdoc(out).nodes[0].children.filter((n) => n.type === "paragraph").map((n) => n.text);
  assert(JSON.stringify(paragraphs) === JSON.stringify(["Intro.", "More."]), JSON.stringify(paragraphs));
});

test("fix: refuses, with a reason, when moving text would change the structure", () => {
  const src = "# Doc {\n    Intro.\n\n    @about\n    Summary.\n}\n";
  const r = fixSignpostOrder(src);
  assert(r.changed === false && r.text === src && /structure/.test(r.reason), JSON.stringify(r));
});

test("fix: a document already in order is returned as it is", () => {
  const src = "# Doc {\n    @about {\n        A.\n    }\n    # Body {\n        B.\n    }\n}\n";
  const r = fixSignpostOrder(src);
  assert(r.changed === false && r.reason === null && r.text === src);
});

test("fix: keeps CRLF line endings and the trailing newline", () => {
  const out = expectFixed("# Doc {\r\n    # Body {\r\n        B.\r\n    }\r\n    @about {\r\n        A.\r\n    }\r\n}\r\n");
  assert(!/[^\r]\n/.test(out) && out.endsWith("}\r\n"), JSON.stringify(out));
});

test("fix: works on a document without a single root scope", () => {
  const out = expectFixed("# A {\n    a\n}\n@about {\n    Summary.\n}\n# B {\n    b\n}\n");
  assert(out.startsWith("@about {"), "got:\n" + out);
});

test("every .sdoc file in the repo passes validateSignposts", () => {
  const root = path.join(__dirname, "..");
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".sdoc")) files.push(full);
    }
  }
  for (const sub of ["lexica", "docs", "examples"]) walk(path.join(root, sub));
  assert(files.length > 10, "found the corpus");
  for (const file of files) {
    const r = parseSdoc(fs.readFileSync(file, "utf8"));
    const f = validateSignposts(r.nodes);
    assert(f.length === 0, path.relative(root, file) + ": " + f.map((x) => x.lineStart + " " + x.message).join("; "));
  }
});

// The packaged knowledge files have their relative links pointed at GitHub
// (tools/pack-links.js); the repo keeps the relative ones.
const { rewriteLinks, blobBaseUrl, headCommit, committedFiles, restoreFiles } = require("../tools/pack-links.js");
const PACK_BASE = "https://github.com/o/r/blob/0123456789ab/";

test("pack-links: a link to a repo file becomes a commit URL, fragment kept", () => {
  const src = "# D {\n    See [Spec](../../lexica/spec.sdoc#grammar).\n\n    {[table]\n        Resource | Relation\n        [CLI](cli.sdoc) | Tools\n    }\n}\n";
  const exists = (p) => p === "lexica/spec.sdoc" || p === "docs/reference/cli.sdoc";
  const r = rewriteLinks(src, "docs/reference/guide.sdoc", PACK_BASE, exists);
  assert(r.errors.length === 0, r.errors.join("; "));
  assert(r.text.includes("](" + PACK_BASE + "lexica/spec.sdoc#grammar)"), r.text);
  assert(r.text.includes("](" + PACK_BASE + "docs/reference/cli.sdoc)"), r.text);
});

test("pack-links: anchors, URLs, missing files and code are left alone", () => {
  const src = "# D {\n    [Here](#here), [Web](https://x.org), [Gone](gone.sdoc) and `[Code](a.sdoc)`.\n\n    ```\n    [Fenced](a.sdoc)\n    ```\n}\n";
  const r = rewriteLinks(src, "d.sdoc", PACK_BASE, (p) => p === "a.sdoc");
  assert(r.errors.length === 0 && r.text === src, r.text);
});

test("pack-links: a link it cannot place is an error, not a guess", () => {
  // The same target as a link and as code on one line: the counts disagree.
  const src = "# D {\n    [A](a.sdoc) and `[A](a.sdoc)`\n}\n";
  const r = rewriteLinks(src, "d.sdoc", PACK_BASE, () => true);
  assert(r.errors.length === 1 && r.text === src, JSON.stringify(r));
});

test("pack-links: an image to a link's target, on the link's line, is left alone", () => {
  // The parser reports links only, so `](a.sdoc)` closing the image once made
  // the counts disagree and stopped the release.
  const src = "# D {\n    See [A](a.sdoc) and ![logo](a.sdoc)\n\n    ![logo](a.sdoc) then [A](a.sdoc)\n}\n";
  const r = rewriteLinks(src, "d.sdoc", PACK_BASE, (p) => p === "a.sdoc");
  assert(r.errors.length === 0, r.errors.join("; "));
  const lines = r.text.split("\n");
  assert(lines[1] === "    See [A](" + PACK_BASE + "a.sdoc) and ![logo](a.sdoc)", lines[1]);
  assert(lines[3] === "    ![logo](a.sdoc) then [A](" + PACK_BASE + "a.sdoc)", lines[3]);
});

test("pack-links: an absolute path is never resolved from the document's folder", () => {
  // `/lexica/spec.sdoc` once joined onto docs/reference/ and silently missed.
  // Naming a repo file from the root, it is reported; otherwise, like a drive
  // path (a path to --check, not a URL), it names no repo file and is left.
  const src = "# D {\n    [Spec](/lexica/spec.sdoc), [Gone](/nowhere.sdoc) and [Drive](C:/lexica/spec.sdoc)\n}\n";
  const exists = (p) => p === "lexica/spec.sdoc" || p === "docs/reference/lexica/spec.sdoc";
  const r = rewriteLinks(src, "docs/reference/d.sdoc", PACK_BASE, exists);
  assert(r.errors.length === 1 && r.errors[0].includes("/lexica/spec.sdoc is a path from the repo root"), r.errors.join("; "));
  assert(r.text === src, r.text);
});

test("pack-links: blobBaseUrl reads the repository from package.json", () => {
  const url = blobBaseUrl({ repository: { url: "git+https://github.com/entropicwarrior/sdoc.git" } }, "300ac73bfe11");
  assert(url === "https://github.com/entropicwarrior/sdoc/blob/300ac73bfe11/", url);
  assert(blobBaseUrl({ repository: "https://github.com/o/r" }, "abc") === "https://github.com/o/r/blob/abc/", "a string repository");
});

test("pack-links: the links pin HEAD's commit, at twelve characters whatever git would pick", () => {
  // A published link cannot be changed, so the hash keeps a margin against a
  // later commit sharing its prefix rather than git's shortest unique one.
  const root = path.join(__dirname, "..");
  const commit = headCommit(root);
  const full = require("child_process").execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  assert(/^[0-9a-f]{12}$/.test(commit) && full.startsWith(commit), commit + " for " + full);
});

test("pack-links: only committed files count as in the repo", () => {
  const root = path.join(__dirname, "..");
  const committed = committedFiles(root);
  assert(committed.has("lexica/specification.sdoc") && committed.has("tools/pack-links.js"), "the knowledge files are listed");
  const stray = [...committed].filter((p) => /^(node_modules|dist)\//.test(p));
  assert(stray.length === 0, "build outputs are not: " + stray.slice(0, 3).join(", "));
});

test("pack-links: restore keeps an edit made meanwhile, and one failure stops no other file", () => {
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "pack-links-"));
  try {
    const file = (name, content) => {
      const f = path.join(dir, name);
      fs.writeFileSync(f, content);
      return { file: f, original: name + " relative", text: name + " rewritten" };
    };
    // A directory where a file was: reading it fails, as a locked file would.
    const broken = { file: path.join(dir, "gone"), original: "o", text: "t" };
    fs.mkdirSync(broken.file);
    const plain = file("plain", "plain rewritten");
    const edited = file("edited", "plain rewritten, then edited");
    const back = file("back", "back relative");
    const r = restoreFiles([broken, plain, edited, back]);
    assert(fs.readFileSync(plain.file, "utf8") === "plain relative", "the untouched file is restored");
    assert(fs.readFileSync(edited.file, "utf8") === "plain rewritten, then edited", "the edit survives");
    assert(fs.readFileSync(back.file, "utf8") === "back relative", "a file already back is left");
    assert(r.changed.length === 1 && r.changed[0].file === edited.file, JSON.stringify(r.changed));
    assert(r.failed.length === 1 && r.failed[0].file === broken.file && r.failed[0].message, JSON.stringify(r.failed));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("pack-links: every knowledge file rewrites cleanly, and only its links change", () => {
  const root = path.join(__dirname, "..");
  const exists = (p) => fs.existsSync(path.join(root, p));
  for (const { path: file } of require("../knowledge.js").knowledgeFiles) {
    const docPath = path.relative(root, file).split(path.sep).join("/");
    const original = fs.readFileSync(file, "utf8");
    const r = rewriteLinks(original, docPath, PACK_BASE, exists);
    assert(r.errors.length === 0, r.errors.join("; "));
    // No link left that resolves in the repo but not in a package.
    const left = collectInlineRefs(parseSdoc(r.text).nodes).links
      .filter((l) => !l.href.startsWith("#") && !hasUrlScheme(l.href))
      .filter((l) => exists(path.posix.join(path.posix.dirname(docPath), l.href.split("#")[0])));
    assert(left.length === 0, docPath + ": " + left.map((l) => l.href).join(", "));
    // Putting each href back on its own lines gives the original bytes.
    const lines = r.text.split("\n");
    for (const w of r.rewritten) {
      for (let i = w.lineStart - 1; i < w.lineEnd; i += 1) {
        lines[i] = lines[i].split("](" + w.url + ")").join("](" + w.href + ")");
      }
    }
    assert(lines.join("\n") === original, docPath + ": something other than a link target changed");
  }
});

// A run stopped by a signal sent to pack-links alone, as a cancelled CI job
// sends SIGTERM. A driver process starts runCommand on a command that prints
// "started" and then waits five seconds, signals the runner once the command
// is up, and reports how the runner ended and how long it took. Driven from a
// child so this suite stays synchronous; the command's own timeout keeps a
// failure from leaving it running.
const { spawnSync } = require("child_process");
function stopPackLinksRun(commandSource, signals) {
  const packLinks = path.join(__dirname, "..", "tools", "pack-links.js");
  const runner = `require(${JSON.stringify(packLinks)}).runCommand([process.execPath, "-e", ${JSON.stringify(commandSource)}])` +
    ".then((status) => process.exit(status));";
  const driver = `
    const { spawn } = require("child_process");
    const run = spawn(process.execPath, ["-e", ${JSON.stringify(runner)}], { stdio: ["ignore", "pipe", "ignore"] });
    let start = 0;
    run.stdout.once("data", () => {
      start = Date.now();
      ${JSON.stringify(signals)}.forEach((s, i) => setTimeout(() => run.kill(s), i * 300));
    });
    run.on("exit", (code) => console.log(JSON.stringify({ code, ms: Date.now() - start })));
  `;
  const r = spawnSync(process.execPath, ["-e", driver], { encoding: "utf8", timeout: 15000 });
  return JSON.parse(r.stdout || "null");
}
const WAITING = "process.stdout.write('started\\n'); setTimeout(() => {}, 5000);";

if (process.platform !== "win32") {
  test("pack-links: a SIGTERM sent to pack-links alone stops the command, and the run fails", () => {
    const r = stopPackLinksRun(WAITING, ["SIGTERM"]);
    assert(r && r.code === 143, "exit status " + JSON.stringify(r));
    assert(r.ms < 3000, "the command ran to its end instead of stopping: " + r.ms + "ms");
  });

  test("pack-links: a second signal kills a command that ignores the first", () => {
    const r = stopPackLinksRun("process.on('SIGTERM', () => {}); " + WAITING, ["SIGTERM", "SIGTERM"]);
    assert(r && r.code === 143, "exit status " + JSON.stringify(r));
    assert(r.ms < 3000, "the command was not killed: " + r.ms + "ms");
  });
}

// runCommand on a command, with a teardown that reports it could not undo
// setup; its status, as the process exits with it.
function packLinksRunWithFailedTeardown(commandSource) {
  const packLinks = path.join(__dirname, "..", "tools", "pack-links.js");
  const runner = `require(${JSON.stringify(packLinks)}).runCommand([process.execPath, "-e", ${JSON.stringify(commandSource)}], ` +
    "() => {}, () => false).then((status) => process.exit(status));";
  return spawnSync(process.execPath, ["-e", runner], { encoding: "utf8", timeout: 15000 }).status;
}

test("pack-links: a restore that fails fails the run, even after the command succeeded", () => {
  const ok = packLinksRunWithFailedTeardown("");
  assert(ok === 1, "status " + ok);
  const failing = packLinksRunWithFailedTeardown("process.exit(3)");
  assert(failing === 3, "the command's own failure is kept: " + failing);
});

// The "New Knowledge File" command writes this skeleton, and nothing else ever
// parses it: it once wrote its @meta as one paragraph, losing every key after
// the first, and gave two scopes the same id.
test("knowledge skeleton: every @meta key is read, at the current format version", () => {
  const r = parseSdoc(buildKnowledgeSkeleton("Error Handling Conventions", "Skill", "u-1", "2026-10-15"));
  assert(r.errors.length === 0, r.errors.map((e) => e.message).join("; "));
  const { meta, warnings } = extractMeta(r.nodes);
  assert(meta.uuid === "u-1" && meta.type === "skill", JSON.stringify(meta.properties));
  assert(meta.properties.date === "2026-10-15", JSON.stringify(meta.properties));
  assert(meta.properties["sdoc-version"] === SDOC_FORMAT_VERSION, JSON.stringify(meta.properties));
  assert(warnings.length === 0, warnings.join("; "));
});

test("knowledge skeleton: passes validateSignposts and has no duplicate id", () => {
  const src = buildKnowledgeSkeleton("Error Handling Conventions", "Skill", "u-1", "2026-10-15");
  const f = validateSignposts(parseSdoc(src).nodes);
  assert(f.length === 0, f.map((x) => x.message).join("; "));
  const ids = [...renderHtmlDocument(src, "t").matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((id, i) => ids.indexOf(id) !== i);
  assert(dupes.length === 0, "duplicate ids: " + dupes.join(", "));
});

// ============================================================
console.log("\n--- Root scope with scopes beside it ---");

// The class lists of the scope sections, in document order.
function sectionClasses(html) {
  return [...html.matchAll(/<section class="([^"]*)"/g)].map((m) => m[1]);
}

test("getDocumentScope: reserved and :comment scopes beside the root are set aside", () => {
  const nodes = parseSdoc("# Notes :comment {\n    Draft.\n}\n@about {\n    Summary.\n}\n# Doc {\n    Body.\n}\n@editing-guide {\n    Rules.\n}").nodes;
  const doc = getDocumentScope(nodes);
  assert(doc && doc.title === "Doc", "root found, got " + (doc && doc.title));
});

test("getDocumentScope: a paragraph or a second ordinary scope means no single root", () => {
  assert(getDocumentScope(parseSdoc("Intro.\n\n# Doc {\n    Body.\n}").nodes) === null, "paragraph beside");
  assert(getDocumentScope(parseSdoc("# A {\n    a\n}\n# B {\n    b\n}").nodes) === null, "two scopes");
  assert(getDocumentScope(parseSdoc("# Notes :comment {\n    Draft.\n}").nodes) === null, "a lone :comment is not a root");
});

test("foldRootSiblings: scopes before the root go first, scopes after it go last", () => {
  const nodes = parseSdoc("@about {\n    Summary.\n}\n# Doc {\n    # Intro {\n        A.\n    }\n}\n@editing-guide {\n    Rules.\n}").nodes;
  const folded = foldRootSiblings(nodes);
  assert(folded.length === 1 && folded[0].title === "Doc", "one root");
  const order = folded[0].children.map((n) => n.id || n.title);
  assert(JSON.stringify(order) === JSON.stringify(["about", "Intro", "editing-guide"]), JSON.stringify(order));
  assert(nodes[1].children.length === 1, "the parsed root is not changed");
});

test("foldRootSiblings: without a single root, or with nothing beside it, nodes come back as they are", () => {
  const twoScopes = parseSdoc("@about {\n    Summary.\n}\n# A {\n    a\n}\n# B {\n    b\n}").nodes;
  assert(foldRootSiblings(twoScopes) === twoScopes, "no single root");
  const alone = parseSdoc("# Doc {\n    Body.\n}").nodes;
  assert(foldRootSiblings(alone) === alone, "nothing beside");
});

test("HTML: @reading-guide beside the root renders inside it, not as the title", () => {
  const html = renderHtmlBody("@reading-guide {\n    Start with the intro.\n}\n# My Doc {\n    # Intro {\n        Hello.\n    }\n}");
  const classes = sectionClasses(html);
  assert(classes[0] === "sdoc-scope sdoc-root", "root first: " + JSON.stringify(classes));
  assert(classes.filter((c) => c.includes("sdoc-root")).length === 1, "one root: " + JSON.stringify(classes));
  assert(/sdoc-signpost-reading-guide"[^>]*>\s*<h2/.test(html), "the guide is a child of the root");
  assert(html.indexOf("Start with the intro") < html.indexOf("Hello."), "the guide keeps its place before the body");
});

test("HTML: a :comment scope beside the root leaves the root styling alone", () => {
  const html = renderHtmlBody("# Notes :comment {\n    Draft.\n}\n# My Doc {\n    Body.\n}");
  assert(sectionClasses(html)[0] === "sdoc-scope sdoc-root", JSON.stringify(sectionClasses(html)));
  assert(!html.includes("Draft."), "the comment is not rendered");
});

test("HTML: without a single root, a leading signpost does not take the title styling", () => {
  const html = renderHtmlBody("@reading-guide {\n    Guide.\n}\n# A {\n    a\n}\n# B {\n    b\n}");
  const classes = sectionClasses(html);
  assert(!classes.some((c) => c.includes("sdoc-root") && c.includes("sdoc-meta-section")), JSON.stringify(classes));
  assert(classes.filter((c) => c.includes("sdoc-root")).length === 1, "A is the title: " + JSON.stringify(classes));
});

test("extractMeta: @meta and a signpost beside the root leave a single root", () => {
  const r = extractMeta(parseSdoc("# Meta @meta {\n    sdoc-version: 0.2\n}\n@about {\n    Summary.\n}\n# Doc {\n    Body.\n}").nodes);
  assert(r.meta.properties["sdoc-version"] === "0.2", "meta read");
  assert(r.nodes.length === 1 && r.nodes[0].title === "Doc", "one root");
  assert(r.nodes[0].children[0].id === "about", "@about folded in first");
});

test("extractAbout: @meta beside the root does not hide an @about inside it", () => {
  const nodes = parseSdoc("# Meta @meta {\n    sdoc-version: 0.2\n}\n# Doc {\n    @about {\n        Summary.\n    }\n    Body.\n}").nodes;
  assert(extractAbout(nodes) === "Summary.", "got " + extractAbout(nodes));
});

test("validation: a :comment scope beside the root does not make signposts misplaced", () => {
  const src = "# Notes :comment {\n    Draft.\n}\n# Doc {\n    @about {\n        Summary.\n    }\n    Body.\n}";
  assert(signpostFindings(src).length === 0, JSON.stringify(signpostFindings(src)));
  assert(extractSignpost(parseSdoc(src).nodes, "about") !== null, "extracted");
});

test("validation: with @about beside the root and inside it, the later one is the duplicate", () => {
  const f = signpostFindings("@about {\n    One.\n}\n# Doc {\n    @about {\n        Two.\n    }\n}");
  assert(f.length === 1 && f[0].type === "reserved-scope-duplicate" && f[0].lineStart === 5, JSON.stringify(f));
});

// ============================================================
console.log("\n--- A reserved id below the top level is an ordinary scope ---");

const NESTED_RESERVED_SRC = "# Doc {\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [Spec](spec.sdoc) | Source\n        }\n    }\n    # Body {\n        # Related Resources @related-resources {\n            - [A](a.sdoc)\n        }\n        Text.\n    }\n}";

test("stripSignposts drops the top-level signpost and keeps the nested one", () => {
  const doc = stripSignposts(parseSdoc(NESTED_RESERVED_SRC).nodes)[0];
  assert(!doc.children.some((n) => n.id === "related-resources"), "top-level @related-resources dropped");
  const body = doc.children.find((n) => n.title === "Body");
  assert(body.children.some((n) => n.id === "related-resources"), "nested one kept");
});

test("stripSignposts drops a signpost written beside the root", () => {
  const nodes = parseSdoc("@editing-guide {\n    Rules.\n}\n# Doc {\n    Body.\n}").nodes;
  const stripped = stripSignposts(nodes);
  assert(stripped.length === 1 && stripped[0].title === "Doc", JSON.stringify(stripped.map((n) => n.id || n.title)));
});

test("HTML export: the nested scope keeps its content and is not styled as a signpost", () => {
  const html = renderHtmlBody(NESTED_RESERVED_SRC);
  assert(!html.includes("spec.sdoc"), "the top-level @related-resources is hidden in exports");
  assert(html.includes("a.sdoc"), "the nested section is exported");
  assert((html.match(/sdoc-signpost/g) || []).length === 0, "no signpost styling");
});

test("HTML preview: only the top-level scope is styled as a signpost", () => {
  const html = renderHtmlBody(NESTED_RESERVED_SRC, { includeSignposts: true });
  assert((html.match(/sdoc-signpost-related-resources/g) || []).length === 1, "one signpost box");
  assert(html.includes("spec.sdoc") && html.includes("a.sdoc"), "both rendered");
});

test("listSections and extractSection find the nested scope", () => {
  const nodes = parseSdoc(NESTED_RESERVED_SRC).nodes;
  const titles = listSections(nodes).map((s) => s.title);
  assert(JSON.stringify(titles) === JSON.stringify(["Body", "Related Resources"]), JSON.stringify(titles));
  const section = extractSection(nodes, "related-resources");
  assert(section && section.content.includes("a.sdoc"), JSON.stringify(section));
});

test("listSections does not list what a top-level @meta contains", () => {
  const nodes = parseSdoc("# Doc {\n    # Meta @meta {\n        # Header {\n            Acme\n        }\n    }\n    # Body {\n        x\n    }\n}").nodes;
  const titles = listSections(nodes).map((s) => s.title);
  assert(JSON.stringify(titles) === JSON.stringify(["Body"]), JSON.stringify(titles));
});

test("validation: the placement finding says the scope is ordinary, and its content is checked", () => {
  const f = signpostFindings("# Doc {\n    # Body {\n        @about {\n            # Inner {\n                @editing-guide {\n                    Rules.\n                }\n            }\n        }\n    }\n}");
  assert(f.length === 2 && f.every((x) => x.type === "reserved-scope-placement"), JSON.stringify(f));
  assert(f[0].message.includes("an ordinary section, not a signpost"), f[0].message);
  assert(f[1].id === "editing-guide", "the scope inside the misplaced one is reported too");
});

test("validation: a misplaced @meta is ordinary, not configuration", () => {
  const f = signpostFindings("# Doc {\n    # Body {\n        @meta {\n            type: doc\n        }\n    }\n}");
  assert(f[0].message.includes("not configuration"), f[0].message);
});

test("validation: a reserved scope inside a :comment scope is not reported", () => {
  const f = signpostFindings("# Doc {\n    # Old draft :comment {\n        @about {\n            Earlier wording.\n        }\n    }\n    Body.\n}");
  assert(f.length === 0, JSON.stringify(f));
});

// ============================================================
console.log("\n--- A document whose only scope is a signpost ---");

test("validation: a lone signpost is reported as signpost-root", () => {
  const f = signpostFindings("# Editing Guide @editing-guide {\n    # Style @style {\n        Use short sentences.\n    }\n}");
  const root = f.filter((x) => x.type === "signpost-root");
  assert(root.length === 1 && root[0].severity === "error" && root[0].id === "editing-guide", JSON.stringify(f));
  assert(root[0].message.includes("give the root another id"), root[0].message);
});

test("validation: @meta and :comment scopes beside a lone signpost do not hide it", () => {
  const f = signpostFindings("@meta {\n    type: doc\n}\n# Note :comment {\n    x\n}\n@about {\n    Text.\n}");
  assert(f.some((x) => x.type === "signpost-root" && x.id === "about"), JSON.stringify(f));
});

test("validation: no signpost-root with a real root, or with several signposts", () => {
  assert(!signpostFindings("@about {\n    A.\n}\n# Doc {\n    Body.\n}").some((x) => x.type === "signpost-root"), "a root beside it");
  assert(!signpostFindings("@about {\n    A.\n}\n@editing-guide {\n    B.\n}").some((x) => x.type === "signpost-root"), "two signposts");
  assert(!signpostFindings("@about {\n    A.\n}\nStray paragraph.").some((x) => x.type === "signpost-root"), "other content");
});

test("renderFragment styles a top-level signpost, as the full render does", () => {
  const html = renderFragment(parseSdoc("@about {\n    Hi.\n}\n# Doc {\n    Body.\n}").nodes);
  assert(html.includes("sdoc-signpost-about"), html);
});

// ============================================================
console.log("\n--- Mermaid diagrams ---");

test("mermaid code block renders as pre.mermaid", () => {
  const html = renderHtmlDocument("# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}", "Test");
  assert(html.includes('class="mermaid"'), "should have pre.mermaid");
  assert(html.includes("graph LR"), "should have diagram content");
  assert(!html.includes('language-mermaid'), "should not have language-mermaid code block");
});

test("mermaid blocks trigger CDN script injection", () => {
  const html = renderHtmlDocument("# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}", "Test");
  assert(html.includes("mermaid"), "should have mermaid script");
  assert(html.includes("cdn.jsdelivr.net"), "should include CDN URL");
});

test("no mermaid blocks means no mermaid script", () => {
  const html = renderHtmlDocument("# Doc {\n    ```javascript\n    const x = 1;\n    ```\n}", "Test");
  assert(!html.includes("mermaid.min.js"), "should not include mermaid script");
});

test("regular code blocks still render normally", () => {
  const html = renderHtmlDocument("# Doc {\n    ```javascript\n    const x = 1;\n    ```\n}", "Test");
  assert(html.includes('class="language-javascript"'), "should have language class");
  assert(html.includes("<code"), "should have code element");
});

test("mermaid theme follows the colour scheme unless one is named", () => {
  const text = "# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}";
  const render = (options) => renderHtmlDocument(text, "Test", options);
  assert(render({}).includes('theme:isDark?"dark":"neutral"'), "auto by default");
  assert(render({ colorScheme: "light" }).includes('theme:"neutral"'), "neutral when forced light");
  assert(render({ colorScheme: "dark" }).includes('theme:"dark"'), "dark when forced dark");
  assert(render({ colorScheme: "dark", mermaidTheme: "forest" }).includes('theme:"forest"'), "a named theme wins");
});

test("mermaid theme dark produces theme:dark", () => {
  const text = "# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}";
  const parsed = parseSdoc(text);
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { meta: metaResult.meta, mermaidTheme: "dark" }
  );
  assert(html.includes('theme:"dark"'), "should use dark theme");
  assert(!html.includes("isDark"), "should not have auto detection");
});

test("mermaid theme auto reads data-sdoc-theme, as the page's own palette does", () => {
  const text = "# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}";
  const parsed = parseSdoc(text);
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { meta: metaResult.meta, mermaidTheme: "auto" }
  );
  assert(html.includes('var isDark=document.documentElement.getAttribute("data-sdoc-theme")==="dark"'), "should read the attribute");
  assert(html.includes('theme:isDark?"dark":"neutral"'), "should pick dark or neutral from it");
});

test("mermaid theme option has no effect without mermaid blocks", () => {
  const text = "# Doc {\n    Hello world\n}";
  const parsed = parseSdoc(text);
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { meta: metaResult.meta, mermaidTheme: "dark" }
  );
  assert(!html.includes("mermaid.initialize"), "should not have mermaid init without mermaid blocks");
  assert(!html.includes("cdn.jsdelivr.net"), "should not include CDN URL");
});

// ============================================================
console.log("\n--- SVG diagrams ---");

test("svg code block renders as sdoc-svg-block", () => {
  const { nodes } = parseSdoc('# Doc {\n    ```svg\n    <svg viewBox="0 0 100 50"><rect width="100" height="50" fill="blue"/></svg>\n    ```\n}');
  const html = renderFragment(nodes, 2);
  assert(html.includes('class="sdoc-svg-block"'), "should have sdoc-svg-block wrapper");
  assert(html.includes('<svg viewBox="0 0 100 50">'), "should contain raw SVG");
  assert(!html.includes('language-svg'), "should not have language-svg code block");
  assert(!html.includes('sdoc-copy-btn'), "should not have copy button");
});

test("svg block strips script tags", () => {
  const { nodes } = parseSdoc('# Doc {\n    ```svg\n    <svg><script>alert("xss")</script><rect width="10" height="10"/></svg>\n    ```\n}');
  const html = renderFragment(nodes, 2);
  assert(!html.includes("<script"), "should strip script tags");
  assert(html.includes("<rect"), "should keep safe elements");
});

test("svg block strips foreignObject tags", () => {
  const html = renderHtmlDocument('# Doc {\n    ```svg\n    <svg><foreignObject><div>hack</div></foreignObject><circle r="5"/></svg>\n    ```\n}', "Test");
  assert(!html.includes("foreignObject"), "should strip foreignObject tags");
  assert(!html.includes("hack"), "should strip foreignObject content");
  assert(html.includes("<circle"), "should keep safe elements");
});

test("svg block does not trigger highlight.js", () => {
  const html = renderHtmlDocument('# Doc {\n    ```svg\n    <svg><rect width="10" height="10"/></svg>\n    ```\n}', "Test");
  assert(!html.includes("highlight.min.js"), "should not include highlight.js for svg");
});

test("sanitizeSvg strips multiline script", () => {
  const input = '<svg><script type="text/javascript">\nalert("xss");\n</script><rect/></svg>';
  const result = sanitizeSvg(input);
  assert(!result.includes("script"), "should strip multiline script");
  assert(result.includes("<rect/>"), "should keep safe elements");
});

test("sanitizeSvg strips self-closing script", () => {
  const result = sanitizeSvg('<svg><script /><rect/></svg>');
  assert(!result.includes("script"), "should strip self-closing script");
});

test("sanitizeSvg strips self-closing foreignObject", () => {
  const result = sanitizeSvg('<svg><foreignObject /><rect/></svg>');
  assert(!result.includes("foreignObject"), "should strip self-closing foreignObject");
});

test("sanitizeSvg is case-insensitive", () => {
  const result = sanitizeSvg('<svg><SCRIPT>alert(1)</SCRIPT><ForeignObject><div/></ForeignObject><rect/></svg>');
  assert(!result.includes("SCRIPT"), "should strip uppercase SCRIPT");
  assert(!result.includes("ForeignObject"), "should strip mixed-case foreignObject");
});

test("sanitizeSvg preserves safe SVG content", () => {
  const input = '<svg viewBox="0 0 200 100"><rect x="10" y="10" width="80" height="40" fill="#4a90d9" rx="5"/><text x="50" y="35" text-anchor="middle" fill="white">Hello</text><line x1="90" y1="30" x2="120" y2="30" stroke="#333"/></svg>';
  const result = sanitizeSvg(input);
  assert(result === input, "safe SVG should pass through unchanged");
});

test("sanitizeSvg strips onload attribute", () => {
  const result = sanitizeSvg('<svg onload="alert(1)"><rect/></svg>');
  assert(!result.includes("onload"), "should strip onload");
  assert(!result.includes("alert"), "should strip handler value");
  assert(result.includes("<rect/>"), "should keep safe elements");
});

test("sanitizeSvg strips onclick attribute", () => {
  const result = sanitizeSvg('<svg><rect onclick="alert(1)"/></svg>');
  assert(!result.includes("onclick"), "should strip onclick");
});

test("sanitizeSvg strips event handlers with single quotes", () => {
  const result = sanitizeSvg("<svg><rect onmouseover='alert(1)'/></svg>");
  assert(!result.includes("onmouseover"), "should strip single-quoted handler");
});

test("sanitizeSvg neutralizes javascript: href", () => {
  const result = sanitizeSvg('<svg><a href="javascript:alert(1)"><text>click</text></a></svg>');
  assert(!result.includes("javascript:"), "should neutralize javascript: URL");
  assert(result.includes("<text>click</text>"), "should keep child content");
});

test("sanitizeSvg neutralizes javascript: xlink:href", () => {
  const result = sanitizeSvg('<svg><a xlink:href="javascript:alert(1)"><text>click</text></a></svg>');
  assert(!result.includes("javascript:"), "should neutralize javascript: in xlink:href");
});

test("sanitizeSvg preserves safe href values", () => {
  const result = sanitizeSvg('<svg><a href="https://example.com"><text>link</text></a></svg>');
  assert(result.includes('href="https://example.com"'), "should preserve safe href");
});

test("sanitizeSvg enforces svg root", () => {
  const result = sanitizeSvg('<div>before</div><svg><rect/></svg><div>after</div>');
  assert(result.startsWith("<svg>"), "should start with svg");
  assert(result.endsWith("</svg>"), "should end with svg");
  assert(!result.includes("before"), "should discard content before svg");
  assert(!result.includes("after"), "should discard content after svg");
});

test("sanitizeSvg returns empty string for non-svg input", () => {
  assert(sanitizeSvg("<div>not svg</div>") === "", "should return empty for non-svg");
  assert(sanitizeSvg("") === "", "should return empty for empty string");
  assert(sanitizeSvg(null) === "", "should return empty for null");
});

// ============================================================
console.log("\n--- Colour scheme ---");

const SCHEME_DOC = "# Doc {\n    Text.\n}";

// The <style> element's text with every `@media screen { ... }` block removed,
// braces balanced, so what is left applies in print too.
function styleOutsideScreenMedia(html) {
  let css = html.match(/<style>([\s\S]*?)<\/style>/)[1];
  for (let at = css.indexOf("@media screen"); at >= 0; at = css.indexOf("@media screen")) {
    let i = css.indexOf("{", at);
    let depth = 0;
    for (; i < css.length; i++) {
      if (css[i] === "{") depth++;
      else if (css[i] === "}" && --depth === 0) break;
    }
    css = css.slice(0, at) + css.slice(i + 1);
  }
  return css;
}

test("auto, the default, starts light and follows the system setting from a head script", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test");
  assert(html.includes('<html lang="en" data-sdoc-theme="light">'), "starts light, so a page without scripts is light throughout");
  const head = html.slice(0, html.indexOf("<style>"));
  assert(head.includes('window.matchMedia("(prefers-color-scheme: dark)")'), "reads the system setting before the body paints");
  assert(head.includes('addEventListener("change",set)'), "and follows it when it changes");
  assert(html.includes(':root[data-sdoc-theme="dark"] {'), "the dark palette is there to switch to");
});

test("colorScheme light forces light: no dark palette and no script", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test", { colorScheme: "light" });
  assert(html.includes('data-sdoc-theme="light"'), "light attribute");
  assert(!html.includes('data-sdoc-theme="dark"'), "no dark rules");
  assert(!html.includes("prefers-color-scheme") && !html.includes("beforeprint"), "no script");
});

test("colorScheme dark forces dark, without consulting the system", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test", { colorScheme: "dark" });
  assert(html.includes('<html lang="en" data-sdoc-theme="dark">'), "dark attribute");
  assert(html.includes(':root[data-sdoc-theme="dark"] {'), "dark palette");
  assert(!html.includes("prefers-color-scheme"), "the system setting is not read");
});

test("an unknown colorScheme is auto, and renderHtmlDocumentFromParsed takes the option too", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test", { colorScheme: "purple" });
  assert(html.includes('data-sdoc-theme="light"') && html.includes("prefers-color-scheme: dark"), "auto");
  const parsed = parseSdoc(SCHEME_DOC);
  const forced = renderHtmlDocumentFromParsed({ nodes: extractMeta(parsed.nodes).nodes, errors: [] }, "Test", { colorScheme: "dark" });
  assert(forced.includes('<html lang="en" data-sdoc-theme="dark">'), "fromParsed");
});

test("the attribute turns light while printing, in auto and forced dark alike", () => {
  for (const colorScheme of ["auto", "dark"]) {
    const html = renderHtmlDocument(SCHEME_DOC, "Test", { colorScheme });
    assert(html.includes('window.addEventListener("beforeprint",function(){r.setAttribute("data-sdoc-theme","light");});'), colorScheme + ": light for print");
    assert(html.includes('window.addEventListener("afterprint",set);'), colorScheme + ": restored after");
  }
});

test("every dark rule is screen-only, so print is light whatever the attribute says", () => {
  const src = "# Doc {\n    ```js\n    const a = 1;\n    ```\n}";
  for (const colorScheme of ["auto", "dark"]) {
    const html = renderHtmlDocument(src, "Test", { colorScheme });
    assert(html.includes('[data-sdoc-theme="dark"] .hljs-keyword'), colorScheme + ": highlight.js dark colours are present");
    assert(!styleOutsideScreenMedia(html).includes('data-sdoc-theme="dark"'), colorScheme + ": a dark rule outside @media screen");
  }
});

test("the dark palette is the documented hook: :root for the variables, an ancestor for the elements", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test");
  const palette = html.match(/:root\[data-sdoc-theme="dark"\] \{([^}]*)\}/)[1];
  for (const decl of ["color-scheme: dark", "--sdoc-bg: #1e1e1e", "--sdoc-fg: #d4d4d4", "--sdoc-accent: #e0934a", "--sdoc-border: rgba(255, 255, 255, 0.12)"]) {
    assert(palette.includes(decl), "palette declares " + decl);
  }
  assert(html.includes('[data-sdoc-theme="dark"] .sdoc-table-th {'), "element rules sit under the attribute");
});

test("the dark rules come after the base stylesheet and before the appended ones", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test", { cssAppend: "/* COMPANY */" });
  const base = html.indexOf(".sdoc-heading {");
  const dark = html.indexOf(':root[data-sdoc-theme="dark"] {');
  const appended = html.indexOf("/* COMPANY */");
  assert(base > 0 && base < dark && dark < appended, `base ${base}, dark ${dark}, appended ${appended}`);
});

test("a custom base stylesheet still gets the dark rules, as the preview always has", () => {
  const html = renderHtmlDocument(SCHEME_DOC, "Test", { cssOverride: ":root { --sdoc-bg: #fff; }" });
  assert(html.includes(':root[data-sdoc-theme="dark"] {'), "dark palette alongside cssOverride");
});

// ============================================================
console.log("\n--- Syntax highlighting ---");

test("language-tagged code block injects highlight.js CDN script", () => {
  const html = renderHtmlDocument("# Doc {\n    ```javascript\n    const x = 1;\n    ```\n}", "Test");
  assert(html.includes("highlight.min.js"), "should include highlight.js script");
  assert(html.includes("highlightElement"), "should have highlightElement call");
});

test("highlight.js CSS is inlined in the style block", () => {
  const html = renderHtmlDocument("# Doc {\n    ```python\n    print('hi')\n    ```\n}", "Test");
  assert(html.includes(".hljs{"), "should include highlight.js CSS");
  assert(/\[data-sdoc-theme="dark"\] \.hljs-keyword[,{]/.test(html), "should include dark mode CSS, keyed on the attribute");
  assert(!/<style>[\s\S]*prefers-color-scheme[\s\S]*<\/style>/.test(html), "no media query decides the colours: the attribute does");
});

test("highlight.js dark colours are left out when the page is forced light", () => {
  const html = renderHtmlDocument("# Doc {\n    ```python\n    print('hi')\n    ```\n}", "Test", { colorScheme: "light" });
  assert(html.includes(".hljs{") && !html.includes('data-sdoc-theme="dark"'), "light colours only");
});

test("code block without language tag does not trigger highlight.js", () => {
  const html = renderHtmlDocument("# Doc {\n    ```\n    plain code\n    ```\n}", "Test");
  assert(!html.includes("highlight.min.js"), "should not include highlight.js script");
  assert(!html.includes(".hljs{"), "should not include highlight.js CSS");
});

test("mermaid blocks do not trigger highlight.js", () => {
  const html = renderHtmlDocument("# Doc {\n    ```mermaid\n    graph LR\n      A --> B\n    ```\n}", "Test");
  assert(!html.includes("highlight.min.js"), "should not include highlight.js for mermaid");
});

test("math blocks do not trigger highlight.js", () => {
  const html = renderHtmlDocument("# Doc {\n    ```math\n    x^2\n    ```\n}", "Test");
  assert(!html.includes("highlight.min.js"), "should not include highlight.js for math");
});

test("document with no code blocks has no highlight.js", () => {
  const html = renderHtmlDocument("# Doc {\n    Hello world.\n}", "Test");
  assert(!html.includes("highlight.min.js"), "should not include highlight.js");
  assert(!html.includes(".hljs{"), "should not include highlight.js CSS");
});

test("highlight.js uses sdoc-code integration CSS override", () => {
  const html = renderHtmlDocument("# Doc {\n    ```javascript\n    const x = 1;\n    ```\n}", "Test");
  assert(html.includes(".sdoc-code code.hljs"), "should have sdoc-code hljs integration CSS");
});

test("image with percentage width", () => {
  const r = parseSdoc("# Doc {\n    ![photo](pic.png =50%)\n}");
  assert(r.errors.length === 0);
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =50%)\n}", "Test");
  assert(html.includes('style="width:50%"'), "should have width style");
  assert(html.includes('src="pic.png"'), "should have correct src");
  assert(html.includes('alt="photo"'), "should have correct alt");
});

test("image with pixel width", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =200px)\n}", "Test");
  assert(html.includes('style="width:200px"'), "should have pixel width");
});

test("image without width has no style", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png)\n}", "Test");
  assert(!html.includes('style="width:'), "should not have width style");
});

test("image centered", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =50% center)\n}", "Test");
  assert(html.includes("width:50%"), "should have width");
  assert(html.includes("display:block"), "should be block");
  assert(html.includes("margin-left:auto"), "should be centered");
  assert(html.includes("margin-right:auto"), "should be centered");
});

test("image left aligned", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =40% left)\n}", "Test");
  assert(html.includes("float:left"), "should float left");
});

test("image right aligned", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =40% right)\n}", "Test");
  assert(html.includes("float:right"), "should float right");
});

test("image width without alignment stays inline", () => {
  const html = renderHtmlDocument("# Doc {\n    ![photo](pic.png =50%)\n}", "Test");
  assert(!html.includes("display:block"), "should not be block");
  assert(!html.includes("float:"), "should not float");
});

test("two images side by side", () => {
  const html = renderHtmlDocument("# Doc {\n    ![a](a.png =48%) ![b](b.png =48%)\n}", "Test");
  assert(html.includes('style="width:48%"'), "should have width");
  // Both images should render
  assert(html.includes('src="a.png"'), "first image");
  assert(html.includes('src="b.png"'), "second image");
});

// ============================================================
console.log("\n--- Table row lines ---");

test("a table records the source line of each row, skipping blank lines", () => {
  const table = parseSdoc("{[table]\n    H | V\n    a | 1\n\n    b | 2\n}").nodes[0];
  assert(JSON.stringify(table.rowLines) === "[3,5]", JSON.stringify(table.rowLines));
});

test("rowLines leaves out the header and a column directive row, and keeps a headerless first row", () => {
  const withDirective = parseSdoc("{[table]\n    H | V\n    < | >\n    a | 1\n}").nodes[0];
  assert(withDirective.rows.length === 1 && JSON.stringify(withDirective.rowLines) === "[4]", JSON.stringify(withDirective));
  const headerless = parseSdoc("{[table headerless]\n    a | 1\n    b | 2\n}").nodes[0];
  assert(JSON.stringify(headerless.rowLines) === "[2,3]", JSON.stringify(headerless.rowLines));
});

const ROW_LINES_SRC = "# Doc {\n    @reading-guide {\n        {[table]\n            Sections | Note\n            @a | one\n\n            @b, @reading-guide | two\n            bad |\n        }\n    }\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [A](a.sdoc) | Sibling\n            [B](b.sdoc) | Other\n        }\n    }\n    # A @a {\n        x\n    }\n    # B @b {\n        y\n    }\n}";

test("extractReadingGuide and extractRelatedResources give each row its own line", () => {
  const nodes = parseSdoc(ROW_LINES_SRC).nodes;
  assert(JSON.stringify(extractReadingGuide(nodes).entries.map((e) => e.lineStart)) === "[5,7]");
  assert(JSON.stringify(extractRelatedResources(nodes).map((e) => e.lineStart)) === "[14,15]");
});

test("validation: a finding about a row points at that row", () => {
  const f = validateSignposts(parseSdoc(ROW_LINES_SRC).nodes).filter((x) => x.type !== "signpost-order");
  const at = f.map((x) => [x.type, x.lineStart, x.lineEnd]);
  assert(JSON.stringify(at) === JSON.stringify([["signpost-table", 8, 8]]), JSON.stringify(at));
  const refs = validateRefs(parseSdoc(ROW_LINES_SRC).nodes).map((x) => [x.id, x.lineStart, x.lineEnd]);
  assert(JSON.stringify(refs) === JSON.stringify([["reading-guide", 7, 7]]), "the reserved entry is reported at its row: " + JSON.stringify(refs));
});

test("validateRefs: a broken reference in a table cell points at its row", () => {
  const w = validateRefs(parseSdoc("# Doc {\n    # A @a {\n        x\n    }\n    {[table]\n        H | V\n        @a | ok\n        @missing | bad\n    }\n}").nodes);
  assert(w.length === 1 && w[0].lineStart === 8 && w[0].lineEnd === 8, JSON.stringify(w));
});

test("fixSignpostOrder moves a signpost holding a table", () => {
  const r = fixSignpostOrder("# Doc {\n    # Body {\n        B.\n    }\n    @related-resources {\n        {[table]\n            Resource | Relation\n            [A](a.sdoc) | Sibling\n        }\n    }\n}\n");
  assert(r.changed === true, JSON.stringify(r));
  assert(r.text.indexOf("@related-resources") < r.text.indexOf("# Body"), r.text);
});

// ============================================================
console.log("\n--- Table options ---");

test("borderless table", () => {
  const r = parseSdoc("{[table borderless]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].type === "table");
  assert(r.nodes[0].options && r.nodes[0].options.borderless === true);
  const html = renderHtmlDocument("# Doc {\n    {[table borderless]\n        Name | Age\n        Alice | 30\n    }\n}", "Test");
  assert(html.includes("sdoc-table-borderless"), "should have borderless class");
});

test("headerless table", () => {
  const r = parseSdoc("{[table headerless]\n  A | B\n  C | D\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].type === "table");
  assert(r.nodes[0].headers.length === 0, "headerless table should have no headers");
  assert(r.nodes[0].rows.length === 2, "all rows should be data rows");
  assert(r.nodes[0].rows[0][0] === "A");
});

test("borderless headerless table", () => {
  const r = parseSdoc("{[table borderless headerless]\n  A | B\n  C | D\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].headers.length === 0);
  assert(r.nodes[0].options.borderless === true);
  assert(r.nodes[0].options.headerless === true);
  const html = renderHtmlDocument("# Doc {\n    {[table borderless headerless]\n        A | B\n        C | D\n    }\n}", "Test");
  assert(html.includes("sdoc-table-borderless"), "borderless class");
  assert(html.includes("sdoc-table-headerless"), "headerless class");
  assert(!html.includes("<thead"), "no thead for headerless");
});

test("plain table still works", () => {
  const r = parseSdoc("{[table]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].headers[0] === "Name");
  assert(r.nodes[0].rows[0][0] === "Alice");
});

test("K&R table with options", () => {
  const r = parseSdoc("# Data {[table borderless]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "table");
  assert(r.nodes[0].children[0].options.borderless === true);
});

// --- Table width and alignment ---

test("table with auto width", () => {
  const r = parseSdoc("{[table auto]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "auto");
});

test("table with percentage width", () => {
  const r = parseSdoc("{[table 60%]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "60%");
});

test("table with decimal percentage width", () => {
  const r = parseSdoc("{[table 33.3%]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "33.3%");
});

test("table with pixel width", () => {
  const r = parseSdoc("{[table 400px]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "400px");
});

test("table with center alignment", () => {
  const r = parseSdoc("{[table center]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.align === "center");
});

test("table with right alignment", () => {
  const r = parseSdoc("{[table right]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.align === "right");
});

test("table with width and alignment combined", () => {
  const r = parseSdoc("{[table 60% center]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "60%");
  assert(r.nodes[0].options.align === "center");
});

test("table with auto width and right alignment and borderless", () => {
  const r = parseSdoc("{[table auto right borderless]\n  A | B\n  C | D\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].options.width === "auto");
  assert(r.nodes[0].options.align === "right");
  assert(r.nodes[0].options.borderless === true);
});

test("render table with width style", () => {
  const html = renderHtmlDocument("# Doc {\n    {[table 60%]\n        Name | Age\n        Alice | 30\n    }\n}", "Test");
  assert(html.includes("width:60%"), "should have width style");
  assert(html.includes("table-layout:fixed"), "explicit width should use fixed layout");
});

test("render table with center alignment", () => {
  const html = renderHtmlDocument("# Doc {\n    {[table auto center]\n        Name | Age\n        Alice | 30\n    }\n}", "Test");
  assert(html.includes("width:auto"), "should have auto width");
  assert(!html.includes("table-layout:fixed"), "auto width should not use fixed layout");
  assert(html.includes("margin-left:auto"), "should have margin-left:auto");
  assert(html.includes("margin-right:auto"), "should have margin-right:auto");
});

test("render table with right alignment", () => {
  const html = renderHtmlDocument("# Doc {\n    {[table 400px right]\n        Name | Age\n        Alice | 30\n    }\n}", "Test");
  assert(html.includes("width:400px"), "should have pixel width");
  assert(html.includes("table-layout:fixed"), "pixel width should use fixed layout");
  assert(html.includes("margin-left:auto"), "should have margin-left:auto");
  assert(html.includes("margin-right:0"), "should have margin-right:0");
});

test("plain table has no inline style", () => {
  const html = renderHtmlDocument("# Doc {\n    {[table]\n        Name | Age\n        Alice | 30\n    }\n}", "Test");
  assert(!html.includes('style='), "plain table should have no inline style");
});

test("K&R table with width and alignment", () => {
  const r = parseSdoc("# Data {[table 60% center]\n  Name | Age\n  Alice | 30\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].type === "table");
  assert(r.nodes[0].children[0].options.width === "60%");
  assert(r.nodes[0].children[0].options.align === "center");
});

// --- renderHtmlBody ---

test("renderHtmlBody returns fragment without DOCTYPE", () => {
  const html = renderHtmlBody("# Hello {\n    World\n}");
  assert(!html.includes("<!DOCTYPE"), "should not contain DOCTYPE");
  assert(!html.includes("<html"), "should not contain <html>");
  assert(!html.includes("<head"), "should not contain <head>");
  assert(!html.includes("<body"), "should not contain <body>");
});

test("renderHtmlBody produces structural HTML", () => {
  const html = renderHtmlBody("# Doc {\n    A paragraph.\n\n    - Item one\n    - Item two\n}");
  assert(html.includes("<h1"), "should contain heading");
  assert(html.includes("<p"), "should contain paragraph");
  assert(html.includes("<li"), "should contain list items");
});

test("renderHtmlBody strips meta scope", () => {
  const html = renderHtmlBody("@meta {\n    sdoc-version: 0.2\n}\n# Doc {\n    Content\n}");
  assert(!html.includes("sdoc-version"), "meta content should not appear in body");
  assert(html.includes("Content"), "body content should appear");
});

// ============================================================
console.log("\n--- Code block include syntax ---");

test("code block with src attribute", () => {
  const r = parseSdoc("# Doc {\n    ```json src:./data.json\n    ignored body\n    ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.type === "code");
  assert(code.lang === "json");
  assert(code.src === "./data.json");
});

test("code block with src and lines", () => {
  const r = parseSdoc("# Doc {\n    ```json src:./data.json lines:10-20\n    body\n    ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.src === "./data.json");
  assert(code.lines.start === 10);
  assert(code.lines.end === 20);
});

test("code block with src only (no lang)", () => {
  const r = parseSdoc("# Doc {\n    ```src:./file.txt\n    body\n    ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.src === "./file.txt");
  assert(code.lang === undefined);
});

test("code block with URL src", () => {
  const r = parseSdoc("# Doc {\n    ```json src:https://example.com/schema.json\n    body\n    ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.src === "https://example.com/schema.json");
  assert(code.lang === "json");
});

test("code block without src has no src field", () => {
  const r = parseSdoc("# Doc {\n    ```javascript\n    const x = 1;\n    ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.src === undefined, "plain code block should not have src");
  assert(code.lang === "javascript");
});

// ============================================================
console.log("\n--- sdoc-version warnings ---");

test("warning when @meta exists but sdoc-version is missing", () => {
  const r = parseSdoc("# Meta @meta\n{\n    type: doc\n}\n# Body\n{\n    Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.warnings.length === 1, "expected 1 warning, got " + result.warnings.length);
  assert(result.warnings[0].includes("Missing sdoc-version"), "warning should mention sdoc-version");
});

test("no warning when sdoc-version is present", () => {
  const r = parseSdoc("# Meta @meta\n{\n    type: doc\n\n    sdoc-version: 0.1\n}\n# Body\n{\n    Content.\n}");
  const result = extractMeta(r.nodes);
  assert(result.warnings.length === 0, "expected no warnings, got " + result.warnings.length);
});

test("no warning when there is no @meta scope", () => {
  const r = parseSdoc("# Doc\n{\nContent.\n}");
  const result = extractMeta(r.nodes);
  assert(result.warnings.length === 0, "expected no warnings, got " + result.warnings.length);
});

test("SDOC_FORMAT_VERSION is exported and equals 0.2", () => {
  assert(SDOC_FORMAT_VERSION === "0.2", "expected 0.2, got " + SDOC_FORMAT_VERSION);
});

// ============================================================
console.log("\n--- Math / KaTeX ---");

test("inline math parsing", () => {
  const nodes = parseInline("The formula $x^2$ is simple.");
  const mathNode = nodes.find(n => n.type === "math_inline");
  assert(mathNode, "should have math_inline node");
  assert(mathNode.value === "x^2", "value should be x^2, got: " + mathNode.value);
});

test("display math parsing", () => {
  const nodes = parseInline("See $$E = mc^2$$ here.");
  const mathNode = nodes.find(n => n.type === "math_display");
  assert(mathNode, "should have math_display node");
  assert(mathNode.value === "E = mc^2", "value should be E = mc^2");
});

test("lone $ is not math ($100)", () => {
  const nodes = parseInline("It costs $100.");
  const mathNode = nodes.find(n => n.type === "math_inline");
  assert(!mathNode, "$100 should not trigger math");
});

test("whitespace after opening $ prevents math", () => {
  const nodes = parseInline("$ x$ is not math.");
  const mathNode = nodes.find(n => n.type === "math_inline");
  assert(!mathNode, "$ x$ should not trigger math");
});

test("whitespace before closing $ prevents math", () => {
  const nodes = parseInline("$x $ is not math.");
  const mathNode = nodes.find(n => n.type === "math_inline");
  assert(!mathNode, "$x $ should not trigger math");
});

test("escaped dollar is literal", () => {
  const html = renderHtmlDocument("# Doc {\n    Price is \\$100.\n}", "Test");
  assert(html.includes("$100"), "should contain literal $100");
  assert(!html.includes("sdoc-math"), "should not have math class");
});

test("inline math renders with sdoc-math-inline class", () => {
  const html = renderHtmlDocument("# Doc {\n    The formula $x^2$ works.\n}", "Test");
  assert(html.includes("sdoc-math-inline"), "should have sdoc-math-inline class");
});

test("display math renders with sdoc-math-display class", () => {
  const html = renderHtmlDocument("# Doc {\n    Here: $$E = mc^2$$\n}", "Test");
  assert(html.includes("sdoc-math-display"), "should have sdoc-math-display class");
});

test("math code block renders as sdoc-math-block", () => {
  const html = renderHtmlDocument("# Doc {\n    ```math\n    \\int_0^1 x^2 dx\n    ```\n}", "Test");
  assert(html.includes("sdoc-math-block"), "should have sdoc-math-block class");
  assert(!html.includes('<button class="sdoc-copy-btn"'), "math block should not have copy button element");
});

test("KaTeX CSS injected when math present", () => {
  const html = renderHtmlDocument("# Doc {\n    Formula: $x^2$\n}", "Test");
  assert(html.includes("katex"), "should reference katex CSS");
  assert(html.includes("cdn.jsdelivr.net"), "should include CDN URL");
});

test("KaTeX CSS not injected when no math", () => {
  const html = renderHtmlDocument("# Doc {\n    No math here.\n}", "Test");
  assert(!html.includes("katex.min.css"), "should not include katex CSS");
});

test("renderKatex fallback when KaTeX unavailable", () => {
  // We can't easily test the fallback without unloading KaTeX,
  // but we can verify renderKatex produces valid output
  const output = renderKatex("x^2", false);
  assert(output.includes("katex") || output.includes("sdoc-math-fallback"), "should produce katex or fallback output");
});

test("adjacent dollar signs $$ start display math, not inline", () => {
  const nodes = parseInline("$$x$$");
  const displayNode = nodes.find(n => n.type === "math_display");
  const inlineNode = nodes.find(n => n.type === "math_inline");
  assert(displayNode, "should parse as display math");
  assert(!inlineNode, "should not parse as inline math");
});

// ============================================================
// Semantic Markers
// ============================================================

test("positive marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nResult: {+passed+}\n}", "Test");
  assert(html.includes("sdoc-mark-positive") && html.includes(">passed</span>"), "should render positive marker");
});

test("neutral marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nStatus: {=info=}\n}", "Test");
  assert(html.includes("sdoc-mark-neutral") && html.includes(">info</span>"), "should render neutral marker");
});

test("note marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nNote: {^note^}\n}", "Test");
  assert(html.includes("sdoc-mark-note") && html.includes(">note</span>"), "should render note marker");
});

test("caution marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nCaution: {?caution?}\n}", "Test");
  assert(html.includes("sdoc-mark-caution") && html.includes(">caution</span>"), "should render caution marker");
});

test("warning marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nAlert: {!warning!}\n}", "Test");
  assert(html.includes("sdoc-mark-warning") && html.includes(">warning</span>"), "should render warning marker");
});

test("negative marker renders with correct class", () => {
  const html = renderHtmlDocument("# T\n{\nResult: {-failed-}\n}", "Test");
  assert(html.includes("sdoc-mark-negative") && html.includes(">failed</span>"), "should render negative marker");
});

test("nested bold inside marker", () => {
  const html = renderHtmlDocument("# T\n{\nResult: {+**bold** text+}\n}", "Test");
  assert(html.includes("<strong>bold</strong> text</span>"), "should render bold inside marker");
});

test("nested emphasis inside marker", () => {
  const html = renderHtmlDocument("# T\n{\nResult: {+*em* text+}\n}", "Test");
  assert(html.includes("<em>em</em> text</span>"), "should render emphasis inside marker");
});

test("unclosed marker falls through as plain text", () => {
  const nodes = parseInline("{+unclosed");
  assert(nodes.length === 1 && nodes[0].type === "text", "should be plain text");
  assert(nodes[0].value === "{+unclosed", "should preserve original text");
});

test("escaped marker delimiter prevents marker", () => {
  const nodes = parseInline("\\{+text+}");
  const hasMarker = nodes.some(n => n.type === "mark_positive");
  assert(!hasMarker, "should not create marker when escaped");
});

test("marker uses <mark> element", () => {
  const html = renderHtmlDocument("# T\n{\nResult: {+ok+}\n}", "Test");
  assert(html.includes("sdoc-mark"), "should use sdoc-mark class");
});

test("multiple markers on one line", () => {
  const html = renderHtmlDocument("# T\n{\nResults: {+pass+} and {^careful^} and {?caution?} and {-fail-}\n}", "Test");
  assert(html.includes("sdoc-mark-positive"), "should have positive marker");
  assert(html.includes("sdoc-mark-note"), "should have note marker");
  assert(html.includes("sdoc-mark-caution"), "should have caution marker");
  assert(html.includes("sdoc-mark-negative"), "should have negative marker");
});

test("highlight marker renders with <mark> element", () => {
  const html = renderHtmlDocument("# T\n{\nNote: {~important~}\n}", "Test");
  assert(html.includes("sdoc-mark-highlight") && html.includes(">important</mark>"), "should render highlight with <mark>");
});

test("parseInline produces correct node types for markers", () => {
  const types = [
    ["{+text+}", "mark_positive"],
    ["{=text=}", "mark_neutral"],
    ["{^text^}", "mark_note"],
    ["{?text?}", "mark_caution"],
    ["{!text!}", "mark_warning"],
    ["{-text-}", "mark_negative"],
    ["{~text~}", "mark_highlight"],
  ];
  for (const [input, expected] of types) {
    const nodes = parseInline(input);
    assert(nodes.length === 1, `should parse ${input} as single node`);
    assert(nodes[0].type === expected, `${input} should produce ${expected}, got ${nodes[0].type}`);
  }
});

// ============================================================
console.log("\n--- Scope Types ---");

test(":type after @id", () => {
  const r = parseSdoc("# Auth @auth :requirement\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Auth");
  assert(r.nodes[0].id === "auth");
  assert(r.nodes[0].scopeType === "requirement");
});

test(":type without @id", () => {
  const r = parseSdoc("# Schema :schema\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Schema");
  assert(r.nodes[0].id === undefined);
  assert(r.nodes[0].scopeType === "schema");
});

test("@id without :type", () => {
  const r = parseSdoc("# Section @sec\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Section");
  assert(r.nodes[0].id === "sec");
  assert(r.nodes[0].scopeType === undefined);
});

test(":type before @id", () => {
  const r = parseSdoc("# Endpoint :api @ep\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Endpoint");
  assert(r.nodes[0].id === "ep");
  assert(r.nodes[0].scopeType === "api");
});

test("colon in title is NOT a type (no whitespace before colon)", () => {
  const r = parseSdoc("# Note: Important\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Note: Important");
  assert(r.nodes[0].scopeType === undefined);
});

test("unknown scope types preserved", () => {
  const r = parseSdoc("# Custom :foobar\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].scopeType === "foobar");
});

test("well-known types work", () => {
  for (const t of ["schema", "example", "requirement", "deprecated", "comment"]) {
    const r = parseSdoc(`# Section :${t}\n{\n  Content.\n}`);
    assert(r.errors.length === 0, `errors for :${t}`);
    assert(r.nodes[0].scopeType === t, `type for :${t}`);
  }
});

test("KNOWN_SCOPE_TYPES exported", () => {
  assert(Array.isArray(KNOWN_SCOPE_TYPES));
  assert(KNOWN_SCOPE_TYPES.includes("schema"));
  assert(KNOWN_SCOPE_TYPES.includes("comment"));
});

test("scope type with K&R brace style", () => {
  const r = parseSdoc("# Auth @auth :requirement {\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Auth");
  assert(r.nodes[0].id === "auth");
  assert(r.nodes[0].scopeType === "requirement");
});

test("scope type in braceless scope", () => {
  const r = parseSdoc("# Title :note\n\nSome content.");
  assert(r.errors.length === 0);
  assert(r.nodes[0].scopeType === "note");
  assert(r.nodes[0].title === "Title");
});

test("scope type in implicit root", () => {
  const r = parseSdoc("# Doc :specification\n\n# Sub\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].scopeType === "specification");
});

test("listSections returns scopeType", () => {
  const r = parseSdoc("# Doc\n{\n  # Sub :schema\n  {\n    Content.\n  }\n}");
  const sections = listSections(r.nodes);
  const sub = sections.find(s => s.title === "Sub");
  assert(sub, "Sub section exists");
  assert(sub.scopeType === "schema", "scopeType is schema");
});

test("listSections returns null scopeType when absent", () => {
  const r = parseSdoc("# Doc\n{\n  # Sub\n  {\n    Content.\n  }\n}");
  const sections = listSections(r.nodes);
  const sub = sections.find(s => s.title === "Sub");
  assert(sub.scopeType === null);
});

test("colon without space before is not a type (Title:type)", () => {
  const r = parseSdoc("# Title:type\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Title:type");
  assert(r.nodes[0].scopeType === undefined);
});

test("multiple :type annotations — last one wins", () => {
  const r = parseSdoc("# Title :type1 :type2\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].scopeType === "type2", "last :type wins");
  assert(r.nodes[0].title === "Title :type1", "earlier :type remains in title");
});

test("bare colon at end of title is not a type", () => {
  const r = parseSdoc("# Title :\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].title === "Title :");
  assert(r.nodes[0].scopeType === undefined);
});

test("escaped colon is not a scope type", () => {
  const r = parseSdoc("# Title \\:type\n{\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].scopeType === undefined, "escaped colon should not produce scopeType");
  assert(r.nodes[0].title.includes(":type"), "colon should remain in title");
});

// ============================================================
console.log("\n--- Line Comments ---");

test("// line skipped in braced scope", () => {
  const r = parseSdoc("# Doc\n{\n  // This is a comment\n  Visible text.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 1);
  assert(r.nodes[0].children[0].text === "Visible text.");
});

test("// line skipped in braceless scope", () => {
  const r = parseSdoc("# Doc\n\n// invisible\nVisible text.");
  assert(r.errors.length === 0);
  const children = r.nodes[0].children;
  assert(children.length === 1, "should have 1 child, got " + children.length);
  assert(children[0].text === "Visible text.");
});

test("// in code block preserved as raw text", () => {
  const r = parseSdoc("# Doc\n{\n  ```\n  // code comment\n  ```\n}");
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.type === "code");
  assert(code.text.includes("// code comment"));
});

test("// mid-line is paragraph text (not a comment)", () => {
  const r = parseSdoc("# Doc\n{\n  See https://example.com for details.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children[0].text.includes("https://example.com"));
});

test("// with leading whitespace is still a comment", () => {
  const r = parseSdoc("# Doc\n{\n    // indented comment\n  Content.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 1);
  assert(r.nodes[0].children[0].text === "Content.");
});

test("multiple // lines all skipped", () => {
  const r = parseSdoc("# Doc\n{\n  // line 1\n  // line 2\n  Visible.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 1);
  assert(r.nodes[0].children[0].text === "Visible.");
});

test("// as only content produces empty scope", () => {
  const r = parseSdoc("# Doc\n{\n  //\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 0, "comment-only scope should have no children");
});

test("bare // with no trailing text is a comment", () => {
  const r = parseSdoc("# Doc\n{\n  //\n  Visible.\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 1);
  assert(r.nodes[0].children[0].text === "Visible.");
});

test("// between paragraph lines joins them", () => {
  const r = parseSdoc("# Doc\n{\n  Line one\n  // comment\n  line two\n}");
  assert(r.errors.length === 0);
  assert(r.nodes[0].children.length === 1);
  assert(r.nodes[0].children[0].text === "Line one line two");
});

// ============================================================
console.log("\n--- Data Blocks ---");

test(":data flag parsed from fence metadata", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  {"key": "value"}\n  ```\n}');
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.type === "code");
  assert(code.dataFlag === true);
  assert(code.lang === "json");
});

test("valid JSON parsed into data field", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  {"key": "value"}\n  ```\n}');
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.data !== undefined, "data should be present");
  assert(code.data.key === "value");
});

test("invalid JSON produces error", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  {invalid json}\n  ```\n}');
  assert(r.errors.length === 1, "expected 1 error, got " + r.errors.length);
  assert(r.errors[0].message.includes("Invalid JSON"));
  const code = r.nodes[0].children[0];
  assert(code.dataFlag === true);
  assert(code.data === undefined);
});

test("data field absent without :data flag", () => {
  const r = parseSdoc('# Doc\n{\n  ```json\n  {"key": "value"}\n  ```\n}');
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.dataFlag === undefined);
  assert(code.data === undefined);
});

test(":data on non-json language does not parse", () => {
  const r = parseSdoc('# Doc\n{\n  ```yaml :data\n  key: value\n  ```\n}');
  assert(r.errors.length === 0);
  const code = r.nodes[0].children[0];
  assert(code.dataFlag === true);
  assert(code.data === undefined);
});

test("extractSection returns data array for sections with :data blocks", () => {
  const r = parseSdoc('# Doc\n{\n  # Schema @schema :schema\n  {\n    ```json :data\n    {"type": "object"}\n    ```\n  }\n}');
  const section = extractSection(r.nodes, "schema");
  assert(section !== null);
  assert(Array.isArray(section.data), "data should be array");
  assert(section.data.length === 1);
  assert(section.data[0].type === "object");
});

test("extractSection omits data key when no :data blocks", () => {
  const r = parseSdoc("# Doc\n{\n  # Sub @sub\n  {\n    Plain text.\n  }\n}");
  const section = extractSection(r.nodes, "sub");
  assert(section !== null);
  assert(section.data === undefined, "data should be undefined when no :data blocks");
});

test("extractDataBlocks returns all data blocks with scope context", () => {
  const r = parseSdoc('# Doc\n{\n  # Schema @input :schema\n  {\n    ```json :data\n    {"type": "object"}\n    ```\n  }\n  # Config @cfg :config\n  {\n    ```json :data\n    {"debug": true}\n    ```\n  }\n}');
  const blocks = extractDataBlocks(r.nodes);
  assert(blocks.length === 2, "expected 2 data blocks, got " + blocks.length);
  assert(blocks[0].scopeId === "input");
  assert(blocks[0].scopeType === "schema");
  assert(blocks[0].data.type === "object");
  assert(blocks[1].scopeId === "cfg");
  assert(blocks[1].scopeType === "config");
  assert(blocks[1].data.debug === true);
});

test("extractDataBlocks returns empty array when no data blocks", () => {
  const r = parseSdoc("# Doc\n{\n  Content.\n}");
  const blocks = extractDataBlocks(r.nodes);
  assert(Array.isArray(blocks));
  assert(blocks.length === 0);
});

test(":data with empty fence content produces error", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  ```\n}');
  assert(r.errors.length === 1, "expected 1 error, got " + r.errors.length);
  assert(r.errors[0].message.includes("Invalid JSON"));
  assert(r.nodes[0].children[0].dataFlag === true);
  assert(r.nodes[0].children[0].data === undefined);
});

test(":data with deeply nested JSON", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  {"a": {"b": {"c": [1, 2, 3]}}}\n  ```\n}');
  assert(r.errors.length === 0);
  const data = r.nodes[0].children[0].data;
  assert(data.a.b.c[0] === 1);
  assert(data.a.b.c.length === 3);
});

test(":data with src: does not attempt JSON parse at parse time", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data src:schema.json\n  ```\n}');
  assert(r.errors.length === 0, "should not emit error for :data + src:");
  const code = r.nodes[0].children[0];
  assert(code.dataFlag === true);
  assert(code.src === "schema.json");
  assert(code.data === undefined, "data not populated until resolveIncludes");
});

test("extractDataBlocks finds data blocks in deeply nested scopes", () => {
  const r = parseSdoc('# Doc\n{\n  # Outer @outer\n  {\n    # Inner @inner :config\n    {\n      ```json :data\n      {"nested": true}\n      ```\n    }\n  }\n}');
  const blocks = extractDataBlocks(r.nodes);
  assert(blocks.length === 1);
  assert(blocks[0].scopeId === "inner");
  assert(blocks[0].scopeType === "config");
  assert(blocks[0].data.nested === true);
});

test("extractDataBlocks includes data from :comment scopes", () => {
  const r = parseSdoc('# Doc\n{\n  # Notes :comment\n  {\n    ```json :data\n    {"hidden": true}\n    ```\n  }\n}');
  const blocks = extractDataBlocks(r.nodes);
  assert(blocks.length === 1, "data blocks in comment scopes should be extracted");
  assert(blocks[0].scopeType === "comment");
  assert(blocks[0].data.hidden === true);
});

// ============================================================
console.log("\n--- Comment Scopes ---");

test(":comment scope in AST", () => {
  const r = parseSdoc("# Doc\n{\n  # Notes :comment\n  {\n    Agent notes.\n  }\n}");
  assert(r.errors.length === 0);
  const notes = r.nodes[0].children.find(c => c.scopeType === "comment");
  assert(notes !== undefined, "comment scope should be in AST");
  assert(notes.title === "Notes");
});

test(":comment scope not rendered in HTML", () => {
  const r = parseSdoc("# Doc\n{\n  # Notes :comment\n  {\n    Agent notes.\n  }\n  # Visible\n  {\n    Content.\n  }\n}");
  const html = renderFragment(r.nodes);
  assert(!html.includes("Agent notes"), "comment content should not render");
  assert(html.includes("Content."), "visible content should render");
});

test(":comment scope still extractable via extractSection", () => {
  const r = parseSdoc("# Doc\n{\n  # Notes @notes :comment\n  {\n    Agent notes.\n  }\n}");
  const section = extractSection(r.nodes, "notes");
  assert(section !== null);
  assert(section.content.includes("Agent notes"));
});

test(":comment scope visible in listSections", () => {
  const r = parseSdoc("# Doc\n{\n  # Notes :comment\n  {\n    Agent notes.\n  }\n}");
  const sections = listSections(r.nodes);
  const notes = sections.find(s => s.scopeType === "comment");
  assert(notes !== undefined, "comment scope should appear in listSections");
});

// ============================================================
console.log("\n--- HTML Rendering with Scope Types ---");

test("scope type adds data-scope-type attribute", () => {
  const r = parseSdoc("# Requirements :requirement\n{\n  Content.\n}");
  const html = renderFragment(r.nodes);
  assert(html.includes('data-scope-type="requirement"'), "should have data-scope-type attr");
});

test("scope type adds CSS class", () => {
  const r = parseSdoc("# Schema :schema\n{\n  Content.\n}");
  const html = renderFragment(r.nodes);
  assert(html.includes("sdoc-scope-type-schema"), "should have scope type CSS class");
});

test("data block renders with data label", () => {
  const r = parseSdoc('# Doc\n{\n  ```json :data\n  {"key": "value"}\n  ```\n}');
  const html = renderFragment(r.nodes);
  assert(html.includes("sdoc-data-label"), "should have data label");
  assert(html.includes(">data<"), "label should say 'data'");
});

test("regular code block has no data label", () => {
  const r = parseSdoc('# Doc\n{\n  ```json\n  {"key": "value"}\n  ```\n}');
  const html = renderFragment(r.nodes);
  assert(!html.includes("sdoc-data-label"), "should not have data label");
});

// ============================================================
console.log("\n--- Document Formatter — v0.2 features ---");

test("formatSdoc preserves scope type annotation", () => {
  const out = formatSdoc("# Title :schema\n{\nContent.\n}", "    ");
  const lines = out.split("\n");
  assert(lines[0] === "# Title :schema", "scope type should be preserved, got: " + lines[0]);
});

test("formatSdoc preserves comment lines", () => {
  const out = formatSdoc("# Doc\n{\n// a comment\nContent.\n}", "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    // a comment", "comment should be indented, got: " + lines[2]);
});

test("formatSdoc preserves :comment scope structure", () => {
  const out = formatSdoc("# Doc\n{\n# Notes :comment\n{\nAgent notes.\n}\n}", "    ");
  const lines = out.split("\n");
  assert(lines[2] === "    # Notes :comment", "got: " + lines[2]);
  assert(lines[3] === "    {");
  assert(lines[4] === "        Agent notes.");
  assert(lines[5] === "    }");
});

// ============================================================
console.log("\n--- Reference & Link Validation ---");

test("broken @ref detected", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See @nonexistent for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes);
  assert(warnings.length === 1, "expected 1 warning, got " + warnings.length);
  assert(warnings[0].type === "broken-ref");
  assert(warnings[0].id === "nonexistent");
});

test("valid @ref not flagged (explicit @id)", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # Section @my-section\n  {\n    Content.\n  }\n  See @my-section for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes);
  assert(warnings.length === 0, "expected 0 warnings, got " + warnings.length);
});

test("a @ref matching only a title slug is broken, and names the heading to give the @id", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # My Section\n  {\n    Content.\n  }\n  See @my-section for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes);
  assert(warnings.length === 1 && warnings[0].type === "broken-ref" && warnings[0].id === "my-section", JSON.stringify(warnings));
  assert(warnings[0].message.includes('matches the heading "My Section", which has no @id: add @my-section to it'), warnings[0].message);
});

test("a @ref matching the title slug of a heading with another @id names that @id", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # Table Formulas @formulas\n  {\n    Content.\n  }\n  See @table-formulas for details.\n}");
  const warnings = validateRefs(extractMeta(parsed.nodes).nodes);
  assert(warnings.length === 1 && warnings[0].message.includes("whose @id is @formulas"), JSON.stringify(warnings));
});

test("a @ref that matches nothing has no hint", () => {
  const warnings = validateRefs(parseSdoc("# Doc @doc\n{\n  See @nowhere.\n}").nodes);
  assert(warnings.length === 1 && warnings[0].message === "Broken reference: @nowhere does not match any scope @id", JSON.stringify(warnings));
});

test("absolute URLs skipped", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  Visit [Google](https://google.com) for search.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, { resolveFilePath: () => false });
  assert(warnings.length === 0, "expected 0 warnings for absolute URL, got " + warnings.length);
});

test("broken relative link detected", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See [guide](./missing-file.sdoc) for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, { resolveFilePath: () => false });
  assert(warnings.length === 1, "expected 1 warning, got " + warnings.length);
  assert(warnings[0].type === "broken-link");
  assert(warnings[0].href === "./missing-file.sdoc");
});

test("valid relative link not flagged", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See [guide](./existing-file.sdoc) for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, { resolveFilePath: () => true });
  assert(warnings.length === 0, "expected 0 warnings, got " + warnings.length);
});

test("mailto and #anchor links skipped", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  Email [us](mailto:hi@test.com) or jump to [top](#doc).\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, { resolveFilePath: () => false });
  assert(warnings.length === 0, "expected 0 warnings for mailto/anchor, got " + warnings.length);
});

test("broken ref in preview gets sdoc-broken-ref CSS class", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See @bogus for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { renderOptions: { brokenRefIds: new Set(["bogus"]) } }
  );
  assert(html.includes("sdoc-broken-ref"), "expected sdoc-broken-ref class in output");
  assert(html.includes("sdoc-broken-icon"), "expected warning icon in output");
});

test("broken link in preview gets sdoc-broken-link CSS class", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See [guide](./missing.sdoc) for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const html = renderHtmlDocumentFromParsed(
    { nodes: metaResult.nodes, errors: parsed.errors },
    "Test",
    { renderOptions: { brokenLinkHrefs: new Set(["./missing.sdoc"]) } }
  );
  assert(html.includes("sdoc-broken-link"), "expected sdoc-broken-link class in output");
  assert(html.includes("sdoc-broken-icon"), "expected warning icon in output");
});

test("collectAllIds includes explicit IDs and derived slugs", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # My Section @explicit\n  {\n    Content.\n  }\n  # Another Title\n  {\n    More.\n  }\n}");
  const ids = collectAllIds(parsed.nodes);
  assert(ids.has("doc"), "should have 'doc'");
  assert(ids.has("explicit"), "should have 'explicit'");
  assert(ids.has("my-section"), "should have derived slug 'my-section'");
  assert(ids.has("another-title"), "should have derived slug 'another-title'");
});

test("broken ref inside list item detected", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  {[.]\n    - See @nonexistent for details\n  }\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes);
  assert(warnings.length === 1, "expected 1 warning for ref in list item, got " + warnings.length);
  assert(warnings[0].id === "nonexistent");
});

test("valid ref inside list item not flagged", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  # Setup @setup\n  { Content. }\n  {[.]\n    - See @setup for details\n  }\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes);
  assert(warnings.length === 0, "expected 0 warnings, got " + warnings.length);
});

test("collectAllIds finds IDs nested inside list item children", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  {[.]\n    - Item\n    {\n      # Nested @nested-id\n      { Content. }\n    }\n  }\n}");
  const ids = collectAllIds(parsed.nodes);
  assert(ids.has("nested-id"), "should have 'nested-id' from inside list item");
});

test("relative link with fragment does not false-positive", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See [guide](./exists.sdoc#section) for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, {
    resolveFilePath: (p) => p === "./exists.sdoc"
  });
  assert(warnings.length === 0, "expected 0 warnings for link with fragment, got " + warnings.length);
});

test("relative link with query string strips query for resolution", () => {
  const parsed = parseSdoc("# Doc @doc\n{\n  See [api](./api.sdoc?v=2) for details.\n}");
  const metaResult = extractMeta(parsed.nodes);
  const warnings = validateRefs(metaResult.nodes, {
    resolveFilePath: (p) => p === "./api.sdoc"
  });
  assert(warnings.length === 0, "expected 0 warnings for link with query, got " + warnings.length);
});

test("hrefPathExists tries the href as written, then percent-decoded", () => {
  const { hrefPathExists } = require("../src/href-path.js");
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "sdoc-href-"));
  try {
    fs.writeFileSync(path.join(dir, "report%20v2.sdoc"), "");
    fs.writeFileSync(path.join(dir, "space name.sdoc"), "");
    fs.writeFileSync(path.join(dir, "100%.sdoc"), "");
    assert(hrefPathExists("report%20v2.sdoc", dir), "a literal percent sequence in the file name");
    assert(hrefPathExists("space%20name.sdoc", dir), "an encoded space");
    assert(hrefPathExists("100%.sdoc", dir), "a malformed sequence is tried as written");
    assert(!hrefPathExists("missing.sdoc", dir), "a missing file");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================
console.log("\n--- Table Formulas ---");

test("SUM of a column", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | 20\nz | 30\nTotal | =SUM(B1:B3)\n}");
  assert(html.includes(">60<"), "expected 60, got: " + html);
  assert(html.includes("sdoc-formula-cell"), "expected formula-cell class");
  assert(html.includes('title="=SUM(B1:B3)"'), "expected title with formula");
});

test("SUM of percentages displays as percentage", () => {
  const html = renderHtmlBody("# T {[table]\nName | Share\nA | 25%\nB | 50%\nC | 25%\nTotal | =SUM(B1:B3)\n}");
  assert(html.includes(">100%<"), "expected 100%, got: " + html);
});

test("AVG function", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | 20\nz | 30\nAvg | =AVG(B1:B3)\n}");
  assert(html.includes(">20<"), "expected 20");
});

test("COUNT function", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | 20\nz | 30\nN | =COUNT(B1:B3)\n}");
  assert(html.includes(">3<"), "expected 3");
});

test("basic arithmetic: addition", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | 20\nSum | =B1+B2\n}");
  assert(html.includes(">30<"), "expected 30");
});

test("basic arithmetic: multiplication", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 5\ny | =B1*3\n}");
  assert(html.includes(">15<"), "expected 15");
});

test("basic arithmetic: division", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 100\ny | =B1/4\n}");
  assert(html.includes(">25<"), "expected 25");
});

test("division by zero gives #DIV/0!", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | =B1/0\n}");
  assert(html.includes("#DIV/0!"), "expected #DIV/0!");
  assert(html.includes("sdoc-formula-error"), "expected error class");
});

test("out-of-bounds reference gives #VALUE!", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | =Z99\n}");
  assert(html.includes("sdoc-formula-error"), "expected error class");
});

test("unary minus", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | =-B1\n}");
  assert(html.includes(">-10<"), "expected -10");
});

test("escaped equals is not a formula", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | \\=SUM(B1:B1)\n}");
  assert(!html.includes("sdoc-formula-cell"), "should not be a formula cell");
});

test("formula referencing another formula", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | =B1*2\nz | =B1+B2\n}");
  assert(html.includes(">20<"), "expected 20 for B1*2");
  assert(html.includes(">30<"), "expected 30 for B1+B2");
});

test("numbers with commas parsed correctly", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 1,000,000\ny | 500,000\nTotal | =SUM(B1:B2)\n}");
  assert(html.includes("1,500,000"), "expected 1,500,000");
});

test("headerless table formulas work", () => {
  const html = renderHtmlBody("# T {[table headerless]\n10 | 20\n30 | =SUM(A1:A2)\n}");
  assert(html.includes(">40<"), "expected 40");
});

test("cap table example", () => {
  const doc = `# Cap Table {[table]
    Investor | Shares | Ownership
    Seed Fund | 500,000 | 25%
    Founder A | 1,000,000 | 50%
    Founder B | 500,000 | 25%
    **Total** | =SUM(B1:B3) | =SUM(C1:C3)
}`;
  const html = renderHtmlBody(doc);
  assert(html.includes("2,000,000"), "expected 2,000,000 total shares");
  assert(html.includes("100%"), "expected 100% total ownership");
});

test("circular reference gives #CIRCULAR!", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n=B1 | =A1\n}");
  assert(html.includes("#CIRCULAR!"), "expected #CIRCULAR! for circular refs");
  assert(html.includes("sdoc-formula-error"), "expected error class");
});

test("operator precedence: multiplication before addition", () => {
  const html = renderHtmlBody("# T {[table]\nA\n=2+3*4\n}");
  assert(html.includes(">14<"), "expected 14 (not 20), got: " + html);
});

test("parentheses override precedence", () => {
  const html = renderHtmlBody("# T {[table]\nA\n=(2+3)*4\n}");
  assert(html.includes(">20<"), "expected 20");
});

test("malformed decimal gives #SYNTAX!", () => {
  const html = renderHtmlBody("# T {[table]\nA\n=1.2.3\n}");
  assert(html.includes("sdoc-formula-error"), "expected error for malformed decimal");
});

test("mixed percentage and number arithmetic", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n100 | 50%\nR | =A1*B1\n}");
  assert(html.includes(">50<"), "expected 50 (100 * 0.5)");
});

test("lowercase function name gives error", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\nx | 10\ny | =sum(B1:B1)\n}");
  assert(html.includes("sdoc-formula-error"), "expected error for lowercase function");
});

// ============================================================
console.log("\n--- Column Directives: Alignment ---");

test("alignment row parsed for normal table", () => {
  const r = parseSdoc("{[table]\n  Name | Amount\n  < | >\n  Alice | 100\n}");
  assert(r.errors.length === 0, "no errors");
  const t = r.nodes[0];
  assert(t.type === "table");
  assert(t.headers.length === 2, "two headers");
  assert(t.rows.length === 1, "directive row consumed, one data row");
  assert(t.columnAlign[0] === "left", "first col left");
  assert(t.columnAlign[1] === "right", "second col right");
});

test("center alignment with =", () => {
  const r = parseSdoc("{[table]\n  A | B | C\n  < | = | >\n  x | y | z\n}");
  const t = r.nodes[0];
  assert(t.columnAlign[1] === "center", "center col");
  assert(t.rows.length === 1, "one data row");
});

test("alignment row renders text-align styles", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n< | >\nx | 10\n}");
  assert(html.includes('style="text-align:right"'), "expected right align style");
  assert(!html.includes('style="text-align:left"'), "left is default, no explicit style");
});

test("alignment applies to header cells too", () => {
  const html = renderHtmlBody("# T {[table]\nName | Amount\n< | >\nAlice | 100\n}");
  assert(html.includes('<th class="sdoc-table-th" style="text-align:right"'), "header gets right align");
});

test("no directive row means no columnAlign", () => {
  const r = parseSdoc("{[table]\n  A | B\n  x | y\n}");
  const t = r.nodes[0];
  assert(!t.columnAlign, "no columnAlign");
  assert(!t.columnFormat, "no columnFormat");
});

test("headerless table with directive row", () => {
  const r = parseSdoc("{[table headerless]\n  < | >\n  Alice | 100\n  Bob | 200\n}");
  const t = r.nodes[0];
  assert(t.headers.length === 0, "no headers");
  assert(t.rows.length === 2, "two data rows, directive consumed");
  assert(t.columnAlign[0] === "left");
  assert(t.columnAlign[1] === "right");
});

test("headerless alignment renders correctly", () => {
  const html = renderHtmlBody("# T {[table headerless]\n< | >\nAlice | 100\nBob | 200\n}");
  assert(html.includes('style="text-align:right"'), "right align in headerless");
  assert(!html.includes("<thead"), "no thead for headerless");
});

test("data row that looks like directives is NOT consumed", () => {
  // A row with content beyond alignment chars should not be treated as directives
  const r = parseSdoc("{[table]\n  A | B\n  left | right\n  x | y\n}");
  const t = r.nodes[0];
  assert(!t.columnAlign, "no columnAlign for text data");
  assert(t.rows.length === 2, "both data rows preserved");
});

test("partial directive row — empty cells fill with null", () => {
  const r = parseSdoc("{[table]\n  A | B | C\n  > | | =\n  x | y | z\n}");
  const t = r.nodes[0];
  assert(t.columnAlign[0] === "right");
  assert(t.columnAlign[1] === null, "empty cell → null");
  assert(t.columnAlign[2] === "center");
});

// ============================================================
console.log("\n--- Column Directives: Formatting ---");

test("currency format on column", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Amount\n< | > $\nWidget | 1000000\n}");
  assert(html.includes("$1,000,000"), "expected formatted currency");
});

test("currency format with decimals", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Price\n< | $.2\nWidget | 1234.5\n}");
  assert(html.includes("$1,234.50"), "expected $1,234.50");
});

test("thousands separator format", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Count\n< | ,\nWidget | 1234567\n}");
  assert(html.includes("1,234,567"), "expected thousands separated");
});

test("thousands with decimals", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Value\n< | ,.2\nWidget | 1234567.891\n}");
  assert(html.includes("1,234,567.89"), "expected ,.2 format");
});

test("fixed decimals format", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Score\n< | .3\nA | 3.14159\n}");
  assert(html.includes("3.142"), "expected 3 decimal places");
});

test("percentage format", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Rate\n< | %\nA | 0.452\n}");
  assert(html.includes("45.2%"), "expected 45.2%");
});

test("percentage format with fixed decimals", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Rate\n< | %.1\nA | 0.4567\n}");
  assert(html.includes("45.7%"), "expected 45.7% (1 decimal)");
});

test("format applies to formula results", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Amount\n< | > $\nA | 1000000\nB | 2000000\nTotal | =SUM(B1:B2)\n}");
  assert(html.includes("$3,000,000"), "expected formatted formula result");
  assert(html.includes("$1,000,000"), "expected formatted data cell");
});

test("format does not affect text cells", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Amount\n< | $\n**Total** | 1000\n}");
  assert(html.includes("<strong>Total</strong>"), "text cell still renders inline");
  assert(html.includes("$1,000"), "numeric cell gets formatted");
});

test("format does not affect formula errors", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n< | $\nx | =Z99\n}");
  assert(html.includes("sdoc-formula-error"), "error still shown");
});

test("format on headerless table", () => {
  const html = renderHtmlBody("# T {[table headerless]\n> $\n1000000\n2000000\n}");
  assert(html.includes("$1,000,000"), "formatted in headerless");
  assert(html.includes("$2,000,000"), "both rows formatted");
});

test("alignment + format combined in directive cell", () => {
  const r = parseSdoc("{[table]\n  A | B\n  < | > $\n  x | 100\n}");
  const t = r.nodes[0];
  assert(t.columnAlign[1] === "right", "right aligned");
  assert(t.columnFormat[1].prefix === "$", "currency format");
  assert(t.columnFormat[1].thousands === true, "thousands separator");
});

test("formula with format preserves tooltip", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n< | $\nx | 1000\nTotal | =SUM(B1:B1)\n}");
  assert(html.includes('title="=SUM(B1:B1)"'), "tooltip preserved");
  assert(html.includes("$1,000"), "formatted result");
});

test("K&R table with directives", () => {
  const r = parseSdoc("# Data {[table]\nA | B\n< | >\nx | 10\n}");
  const t = r.nodes[0].children[0];
  assert(t.columnAlign[0] === "left");
  assert(t.columnAlign[1] === "right");
  assert(t.rows.length === 1);
});

test("directive row with only format, no alignment", () => {
  const r = parseSdoc("{[table]\n  A | B\n  | $\n  x | 1000\n}");
  const t = r.nodes[0];
  assert(!t.columnAlign, "no alignment directives");
  assert(t.columnFormat[1].prefix === "$", "format parsed");
});

test("numbers with commas still parsed for formatting", () => {
  const html = renderHtmlBody("# T {[table]\nItem | Amount\n< | $.2\nA | 1,000,000\n}");
  assert(html.includes("$1,000,000.00"), "comma-number reformatted with spec");
});

test("negative numbers formatted correctly", () => {
  const html = renderHtmlBody("# T {[table]\nA | B\n< | $\nx | 1000\ny | -500\n}");
  assert(html.includes("$1,000"), "positive formatted");
  assert(html.includes("-$500"), "negative with prefix");
});

test("bare email auto-detection", () => {
  const html = renderHtmlBody("# T {\n    Contact us at hello@example.com for help.\n}");
  assert(html.includes('href="mailto:hello@example.com"'), "expected mailto link");
  assert(html.includes(">hello@example.com<"), "expected email text");
});

// ============================================================
console.log("\n--- Citations: Parsing ---");

test("citations block parses entries", () => {
  const r = parseSdoc("# T {\n    {[citations]\n        - @smith Smith, 2020.\n        - @jones Jones, 2021.\n    }\n}");
  assert(r.errors.length === 0, "no errors");
  const cite = r.nodes[0].children[0];
  assert(cite.type === "citations", "type is citations");
  assert(cite.entries.length === 2, "two entries");
  assert(cite.entries[0].key === "smith", "first key");
  assert(cite.entries[0].text === "Smith, 2020.", "first text");
  assert(cite.entries[1].key === "jones", "second key");
});

test("citations block with multi-line entry text", () => {
  const r = parseSdoc("# T {\n    {[citations]\n        - @report Author, \"A Very Long Title\n          That Continues on the Next Line,\" 2025.\n    }\n}");
  assert(r.errors.length === 0, "no errors");
  const cite = r.nodes[0].children[0];
  assert(cite.entries.length === 1, "one entry");
  assert(cite.entries[0].text.includes("That Continues"), "multi-line text joined");
});

test("citations block invalid entry produces error", () => {
  const r = parseSdoc("# T {\n    {[citations]\n        Not a valid citation.\n    }\n}");
  assert(r.errors.length === 1, "one error");
  assert(r.errors[0].message.includes("Invalid citation entry"), "error message");
});

test("citations block empty is valid", () => {
  const r = parseSdoc("# T {\n    {[citations]\n    }\n}");
  assert(r.errors.length === 0, "no errors");
  const cite = r.nodes[0].children[0];
  assert(cite.type === "citations", "type is citations");
  assert(cite.entries.length === 0, "empty");
});

console.log("\n--- Citations: Inline References ---");

test("[@key] parsed as citation_ref", () => {
  const nodes = parseInline("See [@smith2020] for details.");
  assert(nodes.length === 3, "three nodes");
  assert(nodes[1].type === "citation_ref", "citation ref type");
  assert(nodes[1].keys[0] === "smith2020", "key");
});

test("[@key1, @key2] parsed as multi-key citation_ref", () => {
  const nodes = parseInline("See [@a, @b, @c].");
  assert(nodes[1].type === "citation_ref", "citation ref type");
  assert(nodes[1].keys.length === 3, "three keys");
  assert(nodes[1].keys[0] === "a", "first key");
  assert(nodes[1].keys[2] === "c", "third key");
});

test("[@key1,@key2] without spaces also works", () => {
  const nodes = parseInline("[@a,@b]");
  assert(nodes[0].type === "citation_ref", "citation ref type");
  assert(nodes[0].keys.length === 2, "two keys");
});

test("[text](url) is still a link, not a citation", () => {
  const nodes = parseInline("[click](http://example.com)");
  assert(nodes[0].type === "link", "link type");
});

test("[@bad key] is not a valid citation (space in key)", () => {
  const nodes = parseInline("[@bad key]");
  // Should not parse as citation_ref since "bad key" is not a valid key
  assert(nodes[0].type !== "citation_ref", "not a citation ref");
});

test("escaped \\[@key] is not a citation ref", () => {
  const nodes = parseInline("\\[@smith]");
  // The \[ produces a literal [, so [@smith] is not matched
  assert(!nodes.some(n => n.type === "citation_ref"), "no citation ref");
});

console.log("\n--- Citations: Rendering ---");

test("citation ref renders as numbered superscript link", () => {
  const html = renderHtmlBody("# T {\n    See [@smith].\n    {[citations]\n        - @smith Smith, 2020.\n    }\n}");
  assert(html.includes('class="sdoc-citation-group"'), "has citation group");
  assert(html.includes('href="#cite-smith"'), "links to citation");
  assert(html.includes(">1<"), "number 1");
});

test("same citation key renders same number", () => {
  const html = renderHtmlBody("# T {\n    First [@smith]. Second [@smith].\n    {[citations]\n        - @smith Smith, 2020.\n    }\n}");
  // Both should show number 1
  const matches = html.match(/href="#cite-smith">1<\/a>/g);
  assert(matches && matches.length === 2, "two references both numbered 1");
});

test("numbering follows order of first appearance", () => {
  const html = renderHtmlBody("# T {\n    First [@b]. Then [@a]. Then [@c].\n    {[citations]\n        - @a A, 2020.\n        - @b B, 2020.\n        - @c C, 2020.\n    }\n}");
  // @b first mentioned → 1, @a second → 2, @c third → 3
  assert(html.includes('href="#cite-b">1</a>'), "b is 1");
  assert(html.includes('href="#cite-a">2</a>'), "a is 2");
  assert(html.includes('href="#cite-c">3</a>'), "c is 3");
});

test("multiple citations in one bracket render individually linked", () => {
  const html = renderHtmlBody("# T {\n    Studies [@a, @b] show.\n    {[citations]\n        - @a A, 2020.\n        - @b B, 2020.\n    }\n}");
  assert(html.includes('href="#cite-a">1</a>'), "a linked");
  assert(html.includes('href="#cite-b">2</a>'), "b linked");
  assert(html.includes("["), "bracket open");
});

test("citation list renders with back-links", () => {
  const html = renderHtmlBody("# T {\n    See [@smith].\n    {[citations]\n        - @smith Smith, 2020.\n    }\n}");
  assert(html.includes('class="sdoc-citation-backlink"'), "has backlink");
  assert(html.includes('href="#citeref-smith"'), "backlink points to ref");
  assert(html.includes("\u21A9"), "has return arrow");
});

test("first citation ref gets id attribute, second does not", () => {
  const html = renderHtmlBody("# T {\n    First [@smith]. Second [@smith].\n    {[citations]\n        - @smith Smith, 2020.\n    }\n}");
  const idMatches = html.match(/id="citeref-smith"/g);
  assert(idMatches && idMatches.length === 1, "exactly one id attribute");
});

test("citation entries sorted by citation number in rendered output", () => {
  const html = renderHtmlBody("# T {\n    Text [@b] then [@a].\n    {[citations]\n        - @a A, 2020.\n        - @b B, 2020.\n    }\n}");
  // @b is cited first → number 1, @a is cited second → number 2
  // In rendered list, @b entry (value=1) should come before @a entry (value=2)
  const bPos = html.indexOf('id="cite-b"');
  const aPos = html.indexOf('id="cite-a"');
  assert(bPos < aPos, "b appears before a in citation list");
});

test("citation text supports inline formatting", () => {
  const html = renderHtmlBody("# T {\n    See [@s].\n    {[citations]\n        - @s Smith, *Title*, **Bold**, 2020.\n    }\n}");
  assert(html.includes("<em>Title</em>"), "italic in citation text");
  assert(html.includes("<strong>Bold</strong>"), "bold in citation text");
});

test("citation text supports links", () => {
  const html = renderHtmlBody("# T {\n    See [@s].\n    {[citations]\n        - @s Smith, 2020. [example.com](https://example.com)\n    }\n}");
  assert(html.includes('href="https://example.com"'), "link in citation text");
});

test("undefined citation renders with broken style", () => {
  const html = renderHtmlBody("# T {\n    See [@missing].\n}");
  assert(html.includes("sdoc-broken-ref"), "broken ref class");
  assert(html.includes("\u26A0"), "warning icon");
});

test("unreferenced citation definition renders with reduced opacity class", () => {
  const html = renderHtmlBody("# T {\n    {[citations]\n        - @unused Smith, 2020.\n    }\n}");
  assert(html.includes("sdoc-citation-unreferenced"), "unreferenced class");
});

test("K&R style citations block", () => {
  const html = renderHtmlBody("# T {\n    See [@s].\n    # References {[citations]\n        - @s Smith, 2020.\n    }\n}");
  assert(html.includes('href="#cite-s"'), "citation link");
  assert(html.includes("sdoc-citations"), "citations list rendered");
});

test("multiple citations blocks unified numbering", () => {
  const html = renderHtmlBody("# T {\n    See [@a].\n    {[citations]\n        - @a A, 2020.\n    }\n    See [@b].\n    {[citations]\n        - @b B, 2020.\n    }\n}");
  assert(html.includes('href="#cite-a">1</a>'), "a is 1");
  assert(html.includes('href="#cite-b">2</a>'), "b is 2");
});

console.log("\n--- Citations: Validation ---");

test("broken citation reference produces warning", () => {
  const r = parseSdoc("# T {\n    See [@missing].\n}");
  const warnings = validateCitations(r.nodes);
  assert(warnings.length === 1, "one warning");
  assert(warnings[0].type === "broken-citation", "broken-citation type");
  assert(warnings[0].key === "missing", "key is missing");
});

test("unused citation definition produces warning", () => {
  const r = parseSdoc("# T {\n    {[citations]\n        - @unused Unused, 2020.\n    }\n}");
  const warnings = validateCitations(r.nodes);
  assert(warnings.length === 1, "one warning");
  assert(warnings[0].type === "unused-citation", "unused-citation type");
  assert(warnings[0].key === "unused", "key is unused");
});

test("all citations matched produces no warnings", () => {
  const r = parseSdoc("# T {\n    See [@a] and [@b].\n    {[citations]\n        - @a A, 2020.\n        - @b B, 2020.\n    }\n}");
  const warnings = validateCitations(r.nodes);
  assert(warnings.length === 0, "no warnings");
});

test("duplicate citation definitions not flagged twice", () => {
  const r = parseSdoc("# T {\n    {[citations]\n        - @a A, 2020.\n        - @a A, 2021.\n    }\n}");
  const warnings = validateCitations(r.nodes);
  // Both are unused, but only unique keys should produce one warning
  assert(warnings.some(w => w.type === "unused-citation" && w.key === "a"), "unused warning");
});

test("collectCitationDefinitions finds entries in nested scopes", () => {
  const r = parseSdoc("# T {\n    # Inner {\n        {[citations]\n            - @deep Deep, 2020.\n        }\n    }\n}");
  const defs = collectCitationDefinitions(r.nodes);
  assert(defs.length === 1, "one definition");
  assert(defs[0].key === "deep", "key is deep");
});

console.log("\n--- Citations: Formatter ---");

test("formatter handles {[citations] block", () => {
  const input = "{[citations]\n- @smith Smith, 2020.\n- @jones Jones, 2021.\n}";
  const formatted = formatSdoc(input);
  assert(formatted.includes("    - @smith"), "citation item indented");
  assert(formatted.startsWith("{[citations]"), "opener at depth 0");
});

test("formatter handles K&R citations", () => {
  const input = "# Refs {[citations]\n- @smith Smith, 2020.\n}";
  const formatted = formatSdoc(input);
  assert(formatted.includes("    - @smith"), "citation item indented under K&R");
});

console.log("\n--- Hex Color Swatches ---");

test("6-digit hex renders as swatch with background color", () => {
  const html = renderHtmlBody("The color is #9aa0a8 here.");
  assert(html.includes('class="sdoc-color-swatch"'), "has swatch class");
  assert(html.includes("background-color:#9aa0a8"), "has background color");
  assert(html.includes(">#9aa0a8</span>"), "labels with hex code");
});

test("3-digit hex renders as swatch", () => {
  const html = renderHtmlBody("Use #fff for white.");
  assert(html.includes("background-color:#fff"), "has 3-digit background");
  assert(html.includes(">#fff</span>"), "labels with 3-digit hex");
});

test("4-digit (rgba) and 8-digit (rrggbbaa) hex render as swatches", () => {
  const html4 = renderHtmlBody("alpha #f00a done");
  assert(html4.includes("background-color:#f00a"), "4-digit swatch");
  const html8 = renderHtmlBody("alpha #9aa0a880 done");
  assert(html8.includes("background-color:#9aa0a880"), "8-digit swatch");
});

test("dark background gets white text, light gets black", () => {
  const dark = renderHtmlBody("bg #000000 here");
  assert(dark.includes("color:#ffffff"), "black bg -> white text");
  const light = renderHtmlBody("bg #ffffff here");
  assert(light.includes("color:#000000"), "white bg -> black text");
});

test("readableTextColor picks legible foreground", () => {
  assert(readableTextColor("#000000") === "#ffffff", "black -> white");
  assert(readableTextColor("#ffffff") === "#000000", "white -> black");
  assert(readableTextColor("#9aa0a8") === "#000000", "mid-light grey -> black");
  assert(readableTextColor("#1a1a2e") === "#ffffff", "dark navy -> white");
  // alpha is ignored when choosing contrast
  assert(readableTextColor("#000000ff") === "#ffffff", "8-digit ignores alpha");
  assert(readableTextColor("#000f") === "#ffffff", "4-digit ignores alpha");
});

test("invalid hex lengths are left as plain text", () => {
  const html5 = renderHtmlBody("not a color #12345 ok");
  assert(!html5.includes("sdoc-color-swatch"), "5 digits -> no swatch");
  assert(html5.includes("#12345"), "5-digit text preserved");
  const html7 = renderHtmlBody("not a color #1234567 ok");
  assert(!html7.includes("sdoc-color-swatch"), "7 digits -> no swatch");
});

test("hex inside a word is not a swatch", () => {
  const html = renderHtmlBody("issue123#fff reference");
  assert(!html.includes("sdoc-color-swatch"), "no swatch when preceded by word char");
});

test("hex followed by letters is not a swatch", () => {
  const html = renderHtmlBody("the tag #fffghi is not a color");
  assert(!html.includes("sdoc-color-swatch"), "trailing letters block the match");
});

test("escaped \\# is not a swatch", () => {
  const html = renderHtmlBody("literal \\#fff stays");
  assert(!html.includes("sdoc-color-swatch"), "escaped hash -> no swatch");
  assert(html.includes("#fff"), "literal hash text preserved");
});

test("hex inside inline code stays literal", () => {
  const html = renderHtmlBody("the value `#9aa0a8` literal");
  assert(html.includes("<code"), "renders as code");
  assert(!html.includes("sdoc-color-swatch"), "code span not turned into swatch");
});

test("swatch detected at start of inline context (list item)", () => {
  const html = renderHtmlBody("- #9aa0a8\n- #ffffff");
  const count = (html.match(/sdoc-color-swatch/g) || []).length;
  assert(count === 2, "both list items become swatches, got " + count);
});

test("bare #hex at line start is a heading, not a swatch (SDOC rule)", () => {
  const html = renderHtmlBody("#9aa0a8 leads the line");
  assert(!html.includes("sdoc-color-swatch"), "line-start hash is a heading");
  assert(/<h1[^>]*>/.test(html), "renders as a heading");
});

test("swatch print color is preserved", () => {
  const html = renderHtmlBody("swatch #9aa0a8 here");
  assert(html.includes("print-color-adjust:exact"), "print color retained");
});

test("all swatches share the same soft neutral outline (consistent, visible on any bg)", () => {
  const border = "border:1px solid rgba(128,128,128,0.5)";
  ["bg #ffffff x", "bg #000000 x", "bg #9aa0a8 x", "bg #1a73e8 x"].forEach((src) => {
    assert(renderHtmlBody(src).includes(border), "neutral outline present for: " + src);
  });
});

test("swatch style attribute is well-formed (no double quotes inside)", () => {
  const html = renderHtmlBody("swatch #9aa0a8 here");
  const m = html.match(/<span class="sdoc-color-swatch" style="([^"]*)"/);
  assert(m, "style attribute parses without an embedded double quote");
  assert(m[1].includes("font-family:'JetBrains Mono'"), "font names use single quotes");
});

console.log("\n--- Copyable Text ({copy}...{/copy}) ---");

test("inline {copy} parses as a copyable node", () => {
  const nodes = parseInline("seq {copy}ACGT{/copy} end");
  const cp = nodes.find((n) => n.type === "copyable");
  assert(cp, "copyable node produced");
  assert(cp.value === "ACGT", "value is the literal inner text");
});

test("inline {copy} renders with data-copy and a copy button", () => {
  const html = renderHtmlBody("seq {copy}ACGTGGCA{/copy} end");
  assert(html.includes('class="sdoc-copyable"'), "wrapper class present");
  assert(html.includes('data-copy="ACGTGGCA"'), "data-copy carries the text");
  assert(html.includes('class="sdoc-copy-btn sdoc-copy-inline"'), "copy button present");
  assert(html.includes(">ACGTGGCA</code>"), "text shown in monospace");
});

test("inner {copy} text is verbatim (no nested formatting)", () => {
  const html = renderHtmlBody("val {copy}a*b*c{/copy} end");
  assert(html.includes('data-copy="a*b*c"'), "asterisks copied literally");
  assert(!html.includes("<em>"), "no emphasis parsed inside copyable");
});

test("data-copy escapes quotes so the attribute stays well-formed", () => {
  const html = renderHtmlBody('x {copy}a"b{/copy} y');
  assert(html.includes('data-copy="a&quot;b"'), "double quote escaped in attribute");
});

test("escaped \\{copy} is not a copyable", () => {
  const html = renderHtmlBody("literal \\{copy}x{/copy} stays");
  assert(!html.includes("sdoc-copyable"), "escaped brace -> no copyable");
});

test("unclosed {copy} falls through as literal text", () => {
  const html = renderHtmlBody("oops {copy}ACGT with no close");
  assert(!html.includes("sdoc-copyable"), "no copyable node without {/copy}");
  assert(html.includes("{copy}ACGT"), "literal text preserved");
});

test("table copy column adds copy buttons only to that column", () => {
  const html = renderHtmlBody("{[table]\n  Gene | Sequence\n       | copy\n  BRCA1 | ACGTGGCA\n}");
  assert(html.includes('data-copy="ACGTGGCA"'), "sequence cell is copyable");
  const geneCell = html.match(/<td class="sdoc-table-td">BRCA1<\/td>/);
  assert(geneCell, "gene cell has no copy button");
});

test("copy directive row is consumed (not rendered as a data row)", () => {
  const html = renderHtmlBody("{[table]\n  Gene | Sequence\n       | copy\n  BRCA1 | ACGTGGCA\n}");
  assert(!html.includes(">copy</td>"), "directive row not rendered as data");
  const bodyRows = (html.match(/<tr>/g) || []).length;
  assert(bodyRows === 2, "one header row + one body row, got " + bodyRows);
});

test("copy directive combines with alignment/format in the same row", () => {
  const html = renderHtmlBody("{[table]\n  Item | Price | Sequence\n       | $ | copy\n  A | 1000 | ACGT\n}");
  assert(html.includes("$1,000"), "format still applied");
  assert(html.includes('data-copy="ACGT"'), "copy still applied");
});

test("headerless table supports a copy directive row", () => {
  const html = renderHtmlBody("{[table headerless]\n   | copy\n  Gene | ACGTGGCA\n}");
  assert(html.includes('data-copy="ACGTGGCA"'), "copy applied in headerless table");
});

test("an empty cell in a copy column gets no copy button", () => {
  // A totals row leaves the copy column empty; a button there copied nothing.
  const html = renderHtmlBody("{[table]\n  Gene | Sequence\n       | copy\n  BRCA1 | ACGTGGCA\n  **All** | \n}");
  assert(html.includes('data-copy="ACGTGGCA"'), "the filled cell keeps its button");
  assert(!html.includes('data-copy=""'), "the empty cell has none: " + html);
  assert((html.match(/sdoc-copy-btn/g) || []).length === 1, "exactly one button");
});

// ============================================================
console.log("\n--- Preview scroll sync ---");
{
  const { lineAtOffset, offsetForLine, PREVIEW_SYNC_SCRIPT } = require("../src/preview-sync.js");
  // Three blocks: a one-line heading, a paragraph over lines 3-5, a line 8.
  // Line 2 and lines 6-7 are the gaps between them.
  const E = [
    { line: 1, end: 1, top: 0, bottom: 20 },
    { line: 3, end: 5, top: 40, bottom: 100 },
    { line: 8, end: 8, top: 120, bottom: 140 },
  ];

  test("a block spreads its own lines over its height", () => {
    assert(lineAtOffset(E, 40) === 3, "top of the paragraph is its first line: " + lineAtOffset(E, 40));
    assert(lineAtOffset(E, 70) === 4.5, "halfway down three lines is line 4.5: " + lineAtOffset(E, 70));
  });

  test("a margin between two blocks belongs to the one below it", () => {
    // Lines 6 and 7 render as nothing — a comment, a brace — and take up no
    // room: with the top of the preview anywhere in the margin above line
    // 8's block, that block is the first thing in it.
    assert(lineAtOffset(E, 30) === 3, "between line 1's block and line 3's: " + lineAtOffset(E, 30));
    assert(lineAtOffset(E, 101) === 8 && lineAtOffset(E, 119) === 8, "anywhere between line 5's end and line 8: " + lineAtOffset(E, 101) + " " + lineAtOffset(E, 119));
    assert(offsetForLine(E, 6) === 120 && offsetForLine(E, 7.5) === 120 && offsetForLine(E, 2) === 40,
      "and a line that renders as nothing is shown as the block after it: " + offsetForLine(E, 6) + " " + offsetForLine(E, 2));
  });

  test("a tall space between two blocks spreads the lines between them over it", () => {
    // Something unmarked, a picture or a diagram, 400 pixels of it, written
    // on lines 2 to 9.
    const T = [{ line: 1, end: 1, top: 0, bottom: 20 }, { line: 10, end: 10, top: 420, bottom: 440 }];
    assert(lineAtOffset(T, 220) === 6, "halfway down it is halfway through its lines: " + lineAtOffset(T, 220));
    assert(offsetForLine(T, 6) === 220, "and back: " + offsetForLine(T, 6));
    const M = [{ line: 1, end: 1, top: 0, bottom: 20 }, { line: 10, end: 10, top: 116, bottom: 136 }];
    assert(lineAtOffset(M, 60) === 10 && offsetForLine(M, 5) === 116, "96 pixels is still a margin");
  });

  test("above the first block and below the last stay in the document", () => {
    assert(lineAtOffset(E, -50) === 1, "above everything is the first block's line");
    assert(lineAtOffset(E, 500) === 9, "below everything is the line after the last block");
    assert(lineAtOffset([], 10) === 1 && offsetForLine([], 10) === 0, "no blocks at all");
  });

  test("a line and its offset are each other's inverse", () => {
    // What makes the two directions agree: the editor sends a line, the
    // preview scrolls there, and reading the top back gives the same line.
    // Inside a block exactly; in a margin, at the block below, and that
    // answer is stable: asked again it does not move.
    const inBlock = (y) => E.some((e) => y >= e.top && y < e.bottom);
    for (let y = 0; y < 140; y += 2.5) {
      const back = offsetForLine(E, lineAtOffset(E, y));
      if (inBlock(y)) assert(Math.abs(back - y) < 1e-9, "offset " + y + " came back as " + back);
      else assert(back >= y && inBlock(back), "offset " + y + " in a margin came back as " + back);
      assert(offsetForLine(E, lineAtOffset(E, back)) === back, "and " + back + " stays put");
    }
    assert(offsetForLine(E, 4.5) === 70, "the spot value");
  });

  test("the sync script still compiles once out of its template literal", () => {
    new Function(PREVIEW_SYNC_SCRIPT);
    assert(PREVIEW_SYNC_SCRIPT.includes("window.sdocLineAtOffset = function lineAtOffset"),
      "the tested function is the one the preview runs");
  });

  test("the extension runs the sync in its preview, and offers both settings", () => {
    // extension.js needs the vscode module and cannot be loaded here, so this
    // reads what it says rather than what it does.
    const ext = fs.readFileSync(path.join(__dirname, "..", "src", "extension.js"), "utf8");
    assert(ext.includes('require("./preview-sync")'), "the extension loads the sync");
    assert(ext.includes("window.sdocPreviewSync(vscodeApi,"), "and its preview script calls it");
    assert(ext.includes('case "revealLine":') && ext.includes("onDidChangeTextEditorVisibleRanges"), "both directions are wired");
    assert(ext.includes('case "setFold":') && ext.includes("foldChanges("), "and so is folding, both ways");
    const props = require("../package.json").contributes.configuration.properties;
    for (const key of ["sdoc.preview.scrollEditorWithPreview", "sdoc.preview.scrollPreviewWithEditor", "sdoc.preview.syncFolding"]) {
      assert(props[key] && props[key].default === true, key + " is declared and on by default");
    }
  });

  const { revealAhead, revealOutcome } = require("../src/preview-sync.js");
  test("the preview's line is made first in the editor by revealing one further on", () => {
    assert(revealAhead(349, null, 5, 2000) === 354, "five rows kept for pinned headings, nothing learned yet: five lines on");
    assert(revealAhead(349, null, 0, 2000) === 349, "sticky scroll off: the line itself");
    assert(revealAhead(349, 2, 5, 2000) === 351, "where the last reveal found five rows were two lines: two lines on");
    assert(revealAhead(349, 9, 5, 2000) === 354 && revealAhead(349, -1, 5, 2000) === 349, "never more lines than rows, never back");
    assert(revealAhead(1998, null, 5, 2000) === 1999, "and never past the end of the file");
  });

  test("where a reveal landed says how many lines the rows were, and how far off it is", () => {
    // Line 354 revealed, wanting 349 first.
    assert(JSON.stringify(revealOutcome(349, 354, 349, 5, 2000)) === '{"ahead":5,"off":0}', "a line a row: landed where wanted");
    assert(JSON.stringify(revealOutcome(349, 354, 352, 5, 2000)) === '{"ahead":2,"off":3}',
      "wrapped lines above: five rows were two lines, and the window is three lines late");
    // Corrected with what was learned: 351 revealed, and the window starts at 349.
    assert(revealAhead(349, 2, 5, 2000) === 351 && revealOutcome(349, 351, 349, 5, 2000).off === 0, "the next reveal lands");
    assert(JSON.stringify(revealOutcome(1998, 1999, 1990, 5, 2000)) === '{"ahead":null,"off":0}',
      "at the end of the file the editor cannot go further: nothing learned, nothing to correct");
  });

  // An editor's visible ranges, 0-based and inclusive, as VS Code reports
  // them: a break between two ranges is a fold, and the line before the
  // break is the one it starts on.
  const { foldChanges } = require("../src/preview-sync.js");
  const show = (c) => JSON.stringify([c.folded, c.unfolded, c.known]);

  test("a break in the editor's visible ranges is a fold on the line before it", () => {
    assert(show(foldChanges([], [[0, 30]])) === "[[],[],[]]", "one range, nothing folded: " + show(foldChanges([], [[0, 30]])));
    const c = foldChanges([], [[0, 10], [20, 40]]);
    assert(show(c) === "[[11],[],[11]]", "lines 12-20 hidden: the section on line 11 is folded: " + show(c));
    assert(show(foldChanges(c.known, [[0, 10], [20, 40]])) === "[[],[],[11]]", "the same ranges again change nothing");
    const two = foldChanges(c.known, [[0, 10], [20, 25], [50, 60]]);
    assert(show(two) === "[[26],[],[11,26]]", "a second fold is the only news: " + show(two));
  });

  test("a fold is unfolded only when its line is on screen with no break after it", () => {
    assert(show(foldChanges([11, 26], [[0, 10], [20, 60]])) === "[[],[26],[11]]", "one of two opened: " + show(foldChanges([11, 26], [[0, 10], [20, 60]])));
    assert(show(foldChanges([11], [[40, 70]])) === "[[],[],[11]]", "scrolled out of view, it is still folded for all anyone can tell");
    assert(show(foldChanges([31], [[0, 30]])) === "[[],[],[31]]", "on the last visible line its hidden lines are below the window, so no break shows and nothing is concluded");
    assert(show(foldChanges([11], [[0, 31]])) === "[[],[11],[]]", "a line further up and it is plainly open");
    assert(show(foldChanges([11], [])) === "[[],[],[11]]", "no ranges, no news");
  });
}

// ============================================================
console.log("\n--- Slide ink (presenter pen geometry) ---");
{
  const ink = require("../src/slide-ink.js");
  const { INK_JS } = ink;

  // The outline is a polygon whose vertices sit exactly at the stroke's
  // half-width from the centre, so its extent over a stretch of a horizontal
  // stroke is the stroke's width there.
  function widthAt(outline, x0, x1) {
    const ys = outline.filter((p) => p[0] >= x0 && p[0] <= x1).map((p) => p[1]);
    assert(ys.length > 0, "the outline has points between x=" + x0 + " and x=" + x1);
    return Math.max(...ys) - Math.min(...ys);
  }
  function bbox(outline) {
    const xs = outline.map((p) => p[0]), ys = outline.map((p) => p[1]);
    return { w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  function pathNumbers(d) { return (d.match(/-?[\d.]+(e-?\d+)?|NaN|-?Infinity/g) || []); }
  function allFinite(d) { return pathNumbers(d).every((n) => isFinite(Number(n))) && !/NaN|Infinity/.test(d); }
  // The nonzero rule: the number of times the outline winds round a point.
  function winding(poly, x, y) {
    let w = 0;
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      const side = (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1]);
      if (a[1] <= y) { if (b[1] > y && side > 0) w++; }
      else if (b[1] <= y && side < 0) w--;
    }
    return w;
  }
  function segDist(x, y, a, b) {
    const dx = b[0] - a[0], dy = b[1] - a[1], l = dx * dx + dy * dy;
    const t = l ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l)) : 0;
    return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy);
  }
  function line(x0, x1, step, y, pressure) {
    const pts = [];
    for (let x = x0; x <= x1; x += step) pts.push(pressure === undefined ? [x, y] : [x, y, pressure]);
    return pts;
  }
  let seed = 7;
  function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647; }

  test("a tap is a closed round dot of the nominal size", () => {
    const d = ink.stroke([[100, 200]], { size: 6 });
    assert(d.startsWith("M") && d.endsWith("Z"), "a closed path: " + d.slice(0, 20));
    const box = bbox(ink.outline([[100, 200]], { size: 6 }));
    assert(Math.abs(box.w - 6) < 0.1 && Math.abs(box.h - 6) < 0.1, "6 x 6, got " + box.w + " x " + box.h);
    const nums = pathNumbers(d).map(Number);
    const xs = nums.filter((_, i) => i % 2 === 0), ys = nums.filter((_, i) => i % 2 === 1);
    assert(Math.abs((Math.max(...xs) + Math.min(...xs)) / 2 - 100) < 0.05 &&
      Math.abs((Math.max(...ys) + Math.min(...ys)) / 2 - 200) < 0.05, "centred on the tap");
    const def = bbox(ink.outline([[0, 0]]));
    assert(Math.abs(def.w - ink.DEFAULTS.size) < 0.1, "the default size is the default dot");
  });

  test("two points make a capped segment", () => {
    const o = ink.outline([[0, 0], [40, 0]], { size: 4, streamline: 0, simulatePressure: false });
    const box = bbox(o);
    assert(Math.abs(box.w - 44) < 0.1, "length plus a round cap at each end, got " + box.w);
    assert(Math.abs(box.h - 4) < 0.1, "the nominal width, got " + box.h);
    assert(ink.stroke([[0, 0], [40, 0]]).endsWith("Z"), "a closed path");
    const lagged = bbox(ink.outline([[0, 0], [10, 0], [20, 0], [40, 0]], { size: 4, streamline: 0.9, simulatePressure: false }));
    assert(Math.abs(lagged.w - 44) < 0.1, "streamline lags, but the stroke still ends where the pen lifted: " + lagged.w);
  });

  test("a straight stroke of constant pressure is size wide along its length", () => {
    const o = ink.outline(line(0, 400, 4, 300, 0.5), { size: 6, thinning: 0.8 });
    for (const x of [60, 200, 340]) {
      const w = widthAt(o, x - 10, x + 10);
      assert(Math.abs(w - 6) < 0.06, "width " + w + " at x=" + x);
    }
    const mouse = ink.outline(line(0, 400, 4, 300), { size: 6, simulatePressure: false });
    assert(Math.abs(widthAt(mouse, 190, 210) - 6) < 0.06, "no pressure and no simulation: size");
  });

  test("thinning: harder pressure draws a wider line", () => {
    const pts = [];
    for (let i = 0; i <= 100; i++) pts.push([i * 4, 300, 0.1 + 0.9 * i / 100]);
    const o = ink.outline(pts, { size: 6, thinning: 0.7 });
    const light = widthAt(o, 30, 50), hard = widthAt(o, 350, 370);
    assert(hard > light * 2, "hard " + hard + " against light " + light);
    const flat = ink.outline(pts, { size: 6, thinning: 0 });
    assert(Math.abs(widthAt(flat, 30, 50) - widthAt(flat, 350, 370)) < 0.01, "thinning 0 ignores pressure");
  });

  test("without pressure, speed stands in for it: a slow stretch is wider than a fast one", () => {
    const pts = line(0, 150, 1, 300).concat(line(165, 600, 15, 300));
    const o = ink.outline(pts, { size: 6, thinning: 0.6 });
    const slow = widthAt(o, 60, 90), fast = widthAt(o, 420, 520);
    assert(slow > fast * 1.4, "slow " + slow + " against fast " + fast);
    const off = ink.outline(pts, { size: 6, thinning: 0.6, simulatePressure: false });
    assert(Math.abs(widthAt(off, 60, 90) - widthAt(off, 420, 520)) < 0.01, "simulatePressure false: constant");
  });

  test("taper narrows both ends; a dash shorter than the tapers stays visible", () => {
    const pts = line(0, 300, 5, 300);
    const opts = { size: 8, simulatePressure: false, taperStart: 60, taperEnd: 60 };
    const o = ink.outline(pts, opts);
    const start = widthAt(o, 0, 8), mid = widthAt(o, 140, 160), end = widthAt(o, 292, 300);
    assert(Math.abs(mid - 8) < 0.06, "the middle is untouched, got " + mid);
    assert(start < mid * 0.5 && end < mid * 0.5, "ends " + start + " and " + end + " against " + mid);
    const plain = ink.outline(pts, { size: 8, simulatePressure: false });
    assert(widthAt(plain, 0, 8) > 7.9, "no taper, no narrowing");
    const dash = bbox(ink.outline([[0, 0], [3, 0], [6, 0]], opts));
    assert(dash.h > 4, "a 6px dash with 60px tapers is still " + dash.h + " tall");
  });

  test("streamline irons out jitter", () => {
    // A zig-zag of amplitude 6 about y=300. Measured away from the ends, since
    // the last raw sample is kept so the stroke ends where the pen lifted.
    const zig = [];
    for (let i = 0; i < 60; i++) zig.push([i * 8, 300 + (i % 2 ? 6 : -6)]);
    const opts = { size: 4, thinning: 0, smoothing: 0 };
    const deviation = (o) => Math.max(...o.filter((p) => p[0] > 80 && p[0] < 400).map((p) => Math.abs(p[1] - 300))) - 2;
    const raw = deviation(ink.outline(zig, Object.assign({ streamline: 0 }, opts)));
    const smooth = deviation(ink.outline(zig, opts));
    assert(raw > 5.5, "with streamline 0 the outline follows the input, deviation " + raw);
    assert(smooth < 3, "with the default streamline it deviates " + smooth + " of 6");
    assert(deviation(ink.outline(zig, Object.assign({ streamline: 0.9 }, opts))) < smooth, "more streamline, less jitter");
  });

  test("streamline() keeps every valid point, and can run one sample at a time", () => {
    const pts = [];
    for (let i = 0; i < 50; i++) pts.push([i * 3 + rnd() * 4, 100 + rnd() * 4, rnd()]);
    const all = ink.streamline(pts, 0.6);
    assert(all.length === 50, "one out per point in");
    const same = ink.streamline(pts, 0);
    assert(same.every((q, i) => q.every((v, j) => Math.abs(v - pts[i][j]) < 1e-9)), "amount 0 is the input");
    const live = [ink.streamline([pts[0]], 0.6)[0]];
    for (let i = 1; i < pts.length; i++) live.push(ink.streamline([live[live.length - 1], pts[i]], 0.6)[1]);
    assert(JSON.stringify(live) === JSON.stringify(all), "smoothing incrementally gives the same points");
    assert(ink.streamline([[0, 0], [NaN, 1], [2, 2]], 0).length === 2, "a non-finite point is dropped");
    assert(ink.streamline([[0, 0], [4, 0]], 0.5)[1].length === 2, "no pressure in, none out");
  });

  test("the outline is solid under the nonzero rule: hairpins, scribbles, self-crossings", () => {
    const shapes = [
      { name: "hairpin", size: 8, pts: [[0, 0], [20, 0], [40, 0], [20, 2], [0, 2]] },
      { name: "highlighter scribble", size: 24, pts: Array.from({ length: 30 }, (_, i) => [(i % 2 ? 40 : 0) + i * 0.5, i * 3]) }
    ];
    for (let k = 0; k < 3; k++) {
      const pts = [[50, 50]];
      for (let i = 0; i < 25; i++) { const l = pts[pts.length - 1]; pts.push([l[0] + (rnd() - 0.5) * 30, l[1] + (rnd() - 0.5) * 30]); }
      shapes.push({ name: "random walk " + k, size: 10, pts });
    }
    // smoothing 0, so the drawn centre line is exactly the streamlined one; a
    // larger value drops close points and may trim a reversal's tip by that gap.
    for (const s of shapes) {
      const opts = { size: s.size, thinning: 0, smoothing: 0 };
      const o = ink.outline(s.pts, opts);
      const centre = ink.streamline(s.pts).concat([s.pts[s.pts.length - 1]]);
      const xs = o.map((p) => p[0]), ys = o.map((p) => p[1]);
      let inside = 0, holes = 0;
      for (let x = Math.min(...xs); x <= Math.max(...xs); x += 0.5) {
        for (let y = Math.min(...ys); y <= Math.max(...ys); y += 0.5) {
          let near = Infinity;
          for (let i = 1; i < centre.length; i++) near = Math.min(near, segDist(x, y, centre[i - 1], centre[i]));
          if (near < s.size / 4) { inside++; if (winding(o, x, y) === 0) holes++; }
        }
      }
      assert(inside > 100 && holes === 0, s.name + ": " + holes + " holes in " + inside + " samples");
    }
    const ring = [];
    for (let a = 0; a <= 2.2 * Math.PI; a += 0.2) ring.push([100 + 40 * Math.cos(a), 100 + 40 * Math.sin(a)]);
    assert(winding(ink.outline(ring, { size: 6 }), 100, 100) === 0, "the middle of an O is not filled");
  });

  test("degenerate input: no NaN, no Infinity, no throw", () => {
    assert(ink.stroke([]) === "" && ink.outline([]).length === 0, "empty gives nothing");
    assert(ink.stroke(null) === "" && ink.stroke(undefined) === "", "missing gives nothing");
    assert(ink.stroke([[NaN, 1], [2, Infinity]]) === "", "no valid point gives nothing");
    assert(ink.toPath([]) === "" && ink.toPath(null) === "", "toPath of nothing");
    const cases = [
      [[5, 5], [5, 5]],
      [[5, 5], [5, 5], [5, 5], [5, 5]],
      [[0, 0], [0, 0], [10, 0], [10, 0], [10, 0], [0, 0]],
      [[0, 0], [10, 0], [0, 0], [10, 0], [0, 0]],
      [[0, 0, 0], [10, 0, 0], [20, 0, 0]],
      [[0, 0], [1e-9, 0], [2e-9, 1e-9]],
      [[0, 0], [NaN, 5], [10, 10], [undefined, 3], [20, 0]],
      [[1, 1, 0.5], [1, 1, 0.5], [2, 1, 0.5]]
    ];
    const optionSets = [{}, { size: 0 }, { size: -3 }, { thinning: 1, taperStart: 50, taperEnd: 50 },
      { streamline: 1, smoothing: 1 }, { size: "big", thinning: NaN }];
    for (const pts of cases) {
      for (const opts of optionSets) {
        const d = ink.stroke(pts, opts);
        assert(d.endsWith("Z") && allFinite(d), JSON.stringify(pts) + " " + JSON.stringify(opts) + " gave " + d.slice(0, 60));
        assert(ink.outline(pts, opts).every((p) => isFinite(p[0]) && isFinite(p[1])), "finite outline");
      }
    }
    const twin = bbox(ink.outline([[5, 5], [5, 5]], { size: 6 }));
    assert(Math.abs(twin.w - 6) < 0.1 && Math.abs(twin.h - 6) < 0.1, "two identical points are a tap");
  });

  test("the path is deterministic, rounded to 2 decimals, and leaves the input alone", () => {
    const pts = [];
    for (let i = 0; i < 200; i++) pts.push([i * 1.234567, 100 + Math.sin(i / 7) * 33.3333, 0.5 + 0.4 * Math.sin(i / 11)]);
    const before = JSON.stringify(pts);
    const a = ink.stroke(pts, { taperEnd: 20 }), b = ink.stroke(pts, { taperEnd: 20 });
    assert(a === b, "same input, same path");
    assert(JSON.stringify(pts) === before, "the points were not changed");
    assert(pathNumbers(a).every((n) => !/\.\d{3}/.test(n)), "no more than 2 decimals");
    assert(/^M[-\d.]+,[-\d.]+Q/.test(a), "starts with a move and quadratic curves: " + a.slice(0, 30));
  });

  test("a 2000-point stroke is quick", () => {
    const pts = [];
    for (let i = 0; i < 2000; i++) pts.push([i * 0.6, 300 + Math.sin(i / 30) * 80, 0.3 + 0.4 * Math.sin(i / 50)]);
    for (let i = 0; i < 3; i++) ink.stroke(pts);
    const times = [];
    for (let i = 0; i < 9; i++) {
      const t0 = process.hrtime.bigint();
      ink.stroke(pts, { taperStart: 30, taperEnd: 30 });
      times.push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
    times.sort((x, y) => x - y);
    // Well under a millisecond here; the bound is for a slow, shared machine,
    // and is still within a few frames.
    assert(times[4] < 100, "median " + times[4].toFixed(2) + " ms");
  });

  test("INK_JS defines window.sdocInk on its own and draws the same strokes", () => {
    assert(!/<\//.test(INK_JS), "nothing in the serialised code could close the script element it sits in");
    const fakeWindow = {};
    new Function("window", INK_JS)(fakeWindow);
    const web = fakeWindow.sdocInk;
    assert(web, "window.sdocInk is defined");
    for (const name of ["stroke", "outline", "toPath", "streamline"]) {
      assert(typeof web[name] === "function", name + " is a function");
    }
    assert(JSON.stringify(web.DEFAULTS) === JSON.stringify(ink.DEFAULTS), "the same defaults");
    const pts = [];
    for (let i = 0; i < 80; i++) pts.push([i * 5 + rnd() * 3, 200 + rnd() * 3, rnd()]);
    const inputs = [[[3, 4]], [[0, 0], [9, 9]], pts, pts.map((p) => [p[0], p[1]])];
    for (const p of inputs) {
      for (const opts of [{}, { size: 24, thinning: 0 }, { taperStart: 20, taperEnd: 40 }]) {
        assert(web.stroke(p, opts) === ink.stroke(p, opts), "the page's stroke matches the module's");
      }
    }
  });
}

// ============================================================
console.log("\n--- Slide snap (presenter annotations onto the slide) ---");
{
  const snap = require("../src/slide-snap.js");
  const { SNAP_JS } = snap;
  const PAD = snap.DEFAULTS.pad;

  // A slide's measured boxes in design pixels. Words are laid out left to
  // right with an 8px space, and every line names itself.
  function lineOf(id, x0, y, widths, level, h) {
    const out = [];
    let x = x0;
    for (const w of widths) { out.push({ x, y, w, h: h || 22, kind: "word", level, line: id }); x += w + 8; }
    return out;
  }
  const fx = [];
  // A paragraph of two lines: words 100-450 on the first (The 100-140,
  // quick 148-208, brown 216-276, fox 284-324, jumps 332-392, over 400-450),
  // 100-334 on the second; the lines are 105-127 and 137-159.
  const para = { x: 100, y: 100, w: 360, h: 64, kind: "block", level: 1 };
  fx.push(para, ...lineOf("p1a", 100, 105, [40, 60, 60, 40, 60, 50], 2), ...lineOf("p1b", 100, 137, [50, 70, 30, 60], 2));
  // One line, 205-227, with an inline code span round its 2nd and 3rd words.
  const span = { x: 154, y: 203, w: 96, h: 26, kind: "inline", level: 2 };
  fx.push({ x: 100, y: 200, w: 360, h: 32, kind: "block", level: 1 }, span);
  fx.push(...lineOf("p2a", 100, 205, [50], 2), ...lineOf("p2a", 158, 205, [40, 40], 3), ...lineOf("p2a", 258, 205, [40, 60], 2));
  // A table of 3 columns by 4 rows of 150 x 40 at (600, 100), as a block, its
  // columns, its rows and its cells, with a word or two in every cell.
  const column = (c) => ({ x: 600 + 150 * c, y: 100, w: 150, h: 160, kind: "column", level: 2 });
  const cell = (r, c) => ({ x: 600 + 150 * c, y: 100 + 40 * r, w: 150, h: 40, kind: "cell", level: 3 });
  fx.push({ x: 600, y: 100, w: 450, h: 160, kind: "block", level: 1 });
  for (let c = 0; c < 3; c++) fx.push(column(c));
  for (let r = 0; r < 4; r++) fx.push({ x: 600, y: 100 + 40 * r, w: 450, h: 40, kind: "row", level: 2 });
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 3; c++) fx.push(cell(r, c), ...lineOf("t" + r + c, 610 + 150 * c, 110 + 40 * r, (r + c) % 2 ? [40, 50] : [70], 4, 20));
  }
  // A list of three items.
  const list = { x: 100, y: 300, w: 360, h: 120, kind: "block", level: 1 };
  fx.push(list);
  for (let i = 0; i < 3; i++) {
    fx.push({ x: 120, y: 300 + 40 * i, w: 340, h: 40, kind: "block", level: 2 }, ...lineOf("li" + i, 120, 309 + 40 * i, [60, 40, 80], 3));
  }

  function grow(b) { return { x: b.x - PAD, y: b.y - PAD, w: b.w + 2 * PAD, h: b.h + 2 * PAD }; }
  function same(a, b) { return !!a && !!b && ["x", "y", "w", "h"].every((k) => Math.abs(a[k] - b[k]) < 1e-6); }
  // The centre line of a stroke from x0 to x1 at y, with a pixel of jitter.
  function along(x0, x1, y, step) {
    const pts = [];
    for (let x = x0, i = 0; x < x1; x += step, i++) pts.push([x, y + ((i % 3) - 1) * 1.5]);
    pts.push([x1, y]);
    return pts;
  }
  function from(a, b, steps) {
    const pts = [];
    for (let i = 0; i <= steps; i++) pts.push([a[0] + (b[0] - a[0]) * i / steps, a[1] + (b[1] - a[1]) * i / steps]);
    return pts;
  }
  function rects(r) { return r.snapped ? r.rects : null; }
  function expectRects(r, want, what) {
    const got = rects(r);
    assert(got && got.length === want.length && want.every((w, i) => same(got[i], grow(w))),
      what + ": want " + JSON.stringify(want.map(grow)) + ", got " + JSON.stringify(r));
  }
  function finite(v) { return JSON.stringify(v, (k, x) => (typeof x === "number" && !isFinite(x) ? "BAD" : x)).indexOf("BAD") < 0; }

  const strokes = {
    threeWords: along(150, 322, 116, 6),
    grazing: along(136, 336, 116, 5),
    span: along(160, 244, 216, 4),
    spanAndNext: along(160, 296, 216, 4),
    wholeLine: along(102, 364, 216, 6),
    twoLines: along(104, 446, 116, 6).concat([[400, 124], [300, 132], [200, 140], [104, 148]], along(110, 222, 148, 6)),
    cellWords: along(762, 856, 120, 4)
  };

  test("a highlight along one line over three words is one rect spanning exactly those words", () => {
    expectRects(snap.snapHighlight(strokes.threeWords, fx), [{ x: 148, y: 105, w: 176, h: 22 }], "quick brown fox");
  });

  test("a word the stroke only grazes at either end is left out", () => {
    // It starts 4px before the end of The and stops 4px into jumps.
    expectRects(snap.snapHighlight(strokes.grazing, fx), [{ x: 148, y: 105, w: 176, h: 22 }], "still quick brown fox");
  });

  test("over all of an inline span, the span's own box; with a word beside it, one rect for the line", () => {
    expectRects(snap.snapHighlight(strokes.span, fx), [span], "the code span");
    expectRects(snap.snapHighlight(strokes.spanAndNext, fx), [{ x: 154, y: 203, w: 144, h: 26 }], "span and the next word");
  });

  test("a whole line of a wide paragraph hugs its words, not the paragraph's box", () => {
    expectRects(snap.snapHighlight(strokes.wholeLine, fx), [{ x: 100, y: 203, w: 266, h: 26 }], "the words of the line");
  });

  test("a stroke along one line, back, and along the next gives a rect per line", () => {
    expectRects(snap.snapHighlight(strokes.twoLines, fx),
      [{ x: 100, y: 105, w: 350, h: 22 }, { x: 100, y: 137, w: 128, h: 22 }], "two lines");
    expectRects(snap.snapHighlight(strokes.cellWords, fx), [{ x: 760, y: 110, w: 98, h: 20 }], "the words in a cell");
    const back = strokes.threeWords.slice().reverse();
    expectRects(snap.snapHighlight(back, fx), [{ x: 148, y: 105, w: 176, h: 22 }], "drawn right to left");
  });

  test("not obviously over text: scribbles, vertical, diagonal, ticks, empty space, between lines", () => {
    const zigzag = [];
    for (let i = 0; i <= 20; i++) zigzag.push([i % 2 ? 300 : 150, 105 + i * 2.7]);
    const loops = [];
    for (let a = 0; a <= 6 * Math.PI; a += 0.3) loops.push([220 + 60 * Math.cos(a), 130 + 20 * Math.sin(a)]);
    const vertical = [];
    for (let y = 100, i = 0; y <= 165; y += 4, i++) vertical.push([200 + (i % 2 ? 1 : -1), y]);
    const cases = {
      zigzag, loops, vertical,
      steepDiagonal: from([100, 100], [300, 165], 30),
      gentleDiagonal: from([100, 110], [330, 150], 40),
      tick: [[150, 110], [158, 118], [165, 127], [180, 113], [200, 100]],
      emptySpace: along(380, 600, 116, 6),
      betweenLines: along(150, 322, 132, 6),
      tap: [[200, 116]],
      twitch: [[200, 116], [204, 116]]
    };
    for (const name in cases) {
      const r = snap.snapHighlight(cases[name], fx);
      assert(r.snapped === false && !r.rects, name + " should not snap: " + JSON.stringify(r));
    }
  });

  test("a rubber band over a table column, a little bigger or smaller, is the column", () => {
    for (const band of [{ x: 745, y: 95, w: 160, h: 170 }, { x: 755, y: 105, w: 140, h: 150 }]) {
      const r = snap.snapRect(band, fx);
      assert(r.snapped && same(r.rect, grow(column(1))) && r.target.kind === "column" && r.target.count === 1,
        JSON.stringify(band) + " gave " + JSON.stringify(r));
    }
    const two = snap.snapRect({ x: 745, y: 95, w: 310, h: 170 }, fx);
    assert(two.snapped && same(two.rect, grow({ x: 750, y: 100, w: 300, h: 160 })) && two.target.kind === "column" && two.target.count === 2,
      "two of the three columns are those two, not the table: " + JSON.stringify(two));
  });

  test("a band over part of a word is the word; over a cell, the cell", () => {
    const word = snap.snapRect({ x: 230, y: 108, w: 20, h: 15 }, fx);
    assert(word.snapped && same(word.rect, grow({ x: 216, y: 105, w: 60, h: 22 })) && word.target.kind === "word", "brown: " + JSON.stringify(word));
    const cellText = snap.snapRect({ x: 765, y: 192, w: 80, h: 10 }, fx);
    assert(cellText.snapped && same(cellText.rect, grow({ x: 760, y: 190, w: 98, h: 20 })) && cellText.target.count === 2,
      "part of a cell's two words is those words, not the table: " + JSON.stringify(cellText));
    for (const band of [{ x: 752, y: 182, w: 146, h: 36 }, { x: 746, y: 176, w: 158, h: 48 }]) {
      const r = snap.snapRect(band, fx);
      assert(r.snapped && same(r.rect, grow(cell(2, 1))) && r.target.kind === "cell", JSON.stringify(band) + " gave " + JSON.stringify(r));
    }
  });

  test("a band over two words is their union, leaving out a word it only grazes", () => {
    const r = snap.snapRect({ x: 144, y: 102, w: 143, h: 28 }, fx);
    assert(r.snapped && same(r.rect, grow({ x: 148, y: 105, w: 128, h: 22 })) && r.target.kind === "word" && r.target.count === 2,
      "quick brown, not fox: " + JSON.stringify(r));
  });

  test("a band over a whole list is the list, not every item; over empty space it is left alone", () => {
    const r = snap.snapRect({ x: 95, y: 295, w: 370, h: 130 }, fx);
    assert(r.snapped && same(r.rect, grow(list)) && r.target.kind === "block" && r.target.level === 1 && r.target.count === 1,
      "the list: " + JSON.stringify(r));
    // Hugging the items' left edge matches their union a little better than
    // the list's box, but not by refineGain: the coarser answer stands.
    const hug = snap.snapRect({ x: 118, y: 300, w: 344, h: 120 }, fx);
    assert(hug.snapped && same(hug.rect, grow(list)) && hug.target.count === 1, "still the list: " + JSON.stringify(hug));
    for (const band of [{ x: 500, y: 400, w: 100, h: 100 }, { x: 380, y: 202, w: 70, h: 26 }, { x: 120, y: 360, w: 900, h: 300 }]) {
      const e = snap.snapRect(band, fx);
      assert(!e.snapped && same(e.rect, band) && !e.target, JSON.stringify(band) + " should be unchanged: " + JSON.stringify(e));
    }
    const up = snap.snapRect({ x: 600, y: 600, w: -100, h: -100 }, fx);
    assert(!up.snapped && same(up.rect, { x: 500, y: 500, w: 100, h: 100 }), "a band dragged up and left is normalised");
  });

  test("snapping: degenerate input gives no NaN and no throw", () => {
    const bad = [null, undefined, [], [null], [{}], [{ x: NaN, y: 0, w: 5, h: 5, kind: "word" }],
      [{ x: 0, y: 0, w: 0, h: 0, kind: "word", line: 1 }, { x: 0, y: 0, w: -5, h: 5, kind: "block" }],
      [{ x: 1, y: 1, w: 10, h: 10 }], fx];
    const strokesIn = [null, undefined, [], [[5, 5]], [[5, 5], [5, 5]], [[NaN, 1], [2, Infinity]], [[0, 0], [null, 3], [40, 0]],
      strokes.threeWords];
    const bands = [null, undefined, {}, { x: 5, y: 5, w: 0, h: 0 }, { x: NaN, y: 1, w: 3, h: Infinity }, { x: 0, y: 0, w: 1280, h: 720 },
      { x: 230, y: 108, w: 20, h: 15 }];
    const opts = [undefined, {}, { width: 0, pad: NaN, cover: 7 }, { wordCover: -1, minLength: "far" }];
    for (const c of bad) {
      for (const o of opts) {
        for (const p of strokesIn) {
          const r = snap.snapHighlight(p, c, o);
          assert(typeof r.snapped === "boolean" && finite(r), "highlight " + JSON.stringify([p, o]) + " gave " + JSON.stringify(r));
        }
        for (const b of bands) {
          const r = snap.snapRect(b, c, o);
          assert(typeof r.snapped === "boolean" && finite(r) && r.rect && finite(r.rect), "rect " + JSON.stringify([b, o]) + " gave " + JSON.stringify(r));
        }
      }
    }
    assert(snap.snapRect({ x: 0, y: 0, w: 0, h: 0 }, fx).snapped === false, "a band of no size snaps to nothing");
    assert(snap.snapHighlight([[5, 5]], fx).snapped === false, "a single point is not a highlight");
  });

  test("snapping is deterministic, leaves its input alone, and does not depend on candidate order", () => {
    const before = JSON.stringify(fx), reversed = fx.slice().reverse();
    for (const name in strokes) {
      const a = snap.snapHighlight(strokes[name], fx);
      assert(JSON.stringify(a) === JSON.stringify(snap.snapHighlight(strokes[name], fx)), name + ": same twice");
      assert(JSON.stringify(a) === JSON.stringify(snap.snapHighlight(strokes[name], reversed)), name + ": same reversed");
    }
    for (const band of [{ x: 745, y: 95, w: 160, h: 170 }, { x: 230, y: 108, w: 20, h: 15 }, { x: 95, y: 295, w: 370, h: 130 }]) {
      const a = snap.snapRect(band, fx);
      assert(JSON.stringify(a) === JSON.stringify(snap.snapRect(band, reversed)), JSON.stringify(band) + ": same reversed");
    }
    assert(JSON.stringify(fx) === before, "the candidates were not changed");
  });

  test("snapping among 500 candidates is quick", () => {
    const many = fx.slice();
    for (let l = 0; l < 28; l++) {
      many.push({ x: 40, y: 450 + l * 9, w: 1200, h: 9, kind: "block", level: 1 });
      many.push(...lineOf("big" + l, 40, 450.5 + l * 9, Array.from({ length: 16 }, (_, i) => 40 + (i * 7) % 30), 2, 8));
    }
    assert(many.length >= 500, many.length + " candidates");
    const stroke = along(42, 1000, 454.5, 3);
    const whole = { x: 0, y: 0, w: 1280, h: 720 };
    const time = (fn) => {
      for (let i = 0; i < 3; i++) fn();
      const t = [];
      for (let i = 0; i < 9; i++) { const t0 = process.hrtime.bigint(); fn(); t.push(Number(process.hrtime.bigint() - t0) / 1e6); }
      return t.sort((a, b) => a - b)[4];
    };
    const h = time(() => snap.snapHighlight(stroke, many)), r = time(() => snap.snapRect(whole, many));
    assert(snap.snapHighlight(stroke, many).snapped, "the long stroke does snap");
    // A few tenths of a millisecond here; the bound is for a slow, shared
    // machine, and is still far below what a pause would feel like.
    assert(h < 40 && r < 40, "median highlight " + h.toFixed(2) + " ms, band " + r.toFixed(2) + " ms");
  });

  test("SNAP_JS defines window.sdocSnap on its own and snaps the same", () => {
    assert(!/<\//.test(SNAP_JS), "nothing in the serialised code could close the script element it sits in");
    const fakeWindow = {};
    new Function("window", SNAP_JS)(fakeWindow);
    const web = fakeWindow.sdocSnap;
    assert(web && typeof web.snapHighlight === "function" && typeof web.snapRect === "function", "window.sdocSnap is defined");
    assert(JSON.stringify(web.DEFAULTS) === JSON.stringify(snap.DEFAULTS), "the same defaults");
    for (const name in strokes) {
      assert(JSON.stringify(web.snapHighlight(strokes[name], fx)) === JSON.stringify(snap.snapHighlight(strokes[name], fx)), name);
    }
    for (const band of [{ x: 745, y: 95, w: 160, h: 170 }, { x: 230, y: 108, w: 20, h: 15 }, { x: 500, y: 400, w: 100, h: 100 }]) {
      assert(JSON.stringify(web.snapRect(band, fx)) === JSON.stringify(snap.snapRect(band, fx)), JSON.stringify(band));
    }
  });
}

// ============================================================
console.log("\n--- Slide ink (what a stroke covers, what the eraser touches) ---");
{
  const ink = require("../src/slide-ink.js");
  const pen = (id, points, more) => ({ id, tool: "pen", size: 8, points, rects: null, ...more });
  const ids = (list) => list.join();

  test("a band is the box between two corners, whichever way it was dragged", () => {
    const want = JSON.stringify({ x: 10, y: 20, w: 30, h: 40 });
    assert(JSON.stringify(ink.band([10, 20], [40, 60])) === want, "down and right");
    assert(JSON.stringify(ink.band([40, 60], [10, 20])) === want, "up and left");
    assert(JSON.stringify(ink.band([5, 5], [5, 5])) === JSON.stringify({ x: 5, y: 5, w: 0, h: 0 }), "a click is a box of no size");
  });

  test("a stroke is drawn as its rects, a dragged rectangle as its band, and freehand as neither", () => {
    const rects = [{ x: 1, y: 2, w: 3, h: 4 }];
    assert(ink.boxesOf({ tool: "highlighter", points: [[0, 0], [9, 9]], rects }) === rects, "a snapped highlight is its boxes");
    assert(JSON.stringify(ink.boxesOf({ tool: "rect", points: [[10, 10], [4, 30], [60, 50]], rects: null })) ===
      JSON.stringify([{ x: 10, y: 10, w: 50, h: 40 }]), "a rectangle being dragged runs from its first point to its last");
    assert(ink.boxesOf({ tool: "rect", points: [], rects: null }) === null, "one with no points yet is nothing");
    assert(ink.boxesOf(pen("a", [[0, 0], [9, 9]])) === null && ink.boxesOf({ tool: "highlighter", points: [[0, 0]], rects: null }) === null,
      "a freehand stroke has no boxes");
  });

  test("the eraser takes a freehand stroke it comes within reach of, anywhere along it", () => {
    const line = pen("a", [[100, 100], [200, 100], [300, 100]]);
    // Reach is the eraser's radius and three quarters of the pen's size.
    assert(ids(ink.hit([line], [250, 115], [250, 115], 10)) === "a", "15 px off the middle of a segment, within 10 + 6");
    assert(ids(ink.hit([line], [250, 117], [250, 117], 10)) === "", "17 px off is out of reach");
    assert(ids(ink.hit([line], [316, 100], [316, 100], 10)) === "a" && ids(ink.hit([line], [317, 100], [317, 100], 10)) === "",
      "and the same past its end");
    assert(ids(ink.hit([line], [150, 60], [150, 140], 1)) === "a", "a sweep that crosses it touches it, however thin the eraser");
    assert(ids(ink.hit([line], [150, 60], [150, 80], 1)) === "", "a sweep that stops short does not");
    const dot = pen("d", [[50, 50]]);
    assert(ids(ink.hit([dot], [40, 50], [60, 50], 1)) === "d" && ids(ink.hit([dot], [40, 70], [60, 70], 1)) === "", "a tap is a point");
    const wide = { id: "h", tool: "highlighter", size: 24, points: [[100, 300], [300, 300]], rects: null };
    assert(ids(ink.hit([wide], [200, 321], [200, 321], 10)) === "h" && ids(ink.hit([wide], [200, 323], [200, 323], 10)) === "",
      "a highlighter's reach is half its width, which does not vary");
  });

  test("the eraser takes a box anywhere on it, but a rectangle only on its outline", () => {
    const box = { x: 100, y: 100, w: 200, h: 100 };
    const highlight = { id: "h", tool: "highlighter", size: 24, points: [], rects: [box, { x: 100, y: 220, w: 80, h: 30 }] };
    const callout = { id: "c", tool: "callout", size: 3, points: [[100, 100]], rects: [box] };
    const rect = { id: "r", tool: "rect", size: 4, points: [[100, 100], [300, 200]], rects: [box] };
    const all = [highlight, callout, rect];
    assert(ids(ink.hit(all, [200, 150], [200, 150], 5)) === "h,c", "inside: the highlight and the callout, not the rectangle");
    assert(ids(ink.hit(all, [200, 150], [220, 160], 5)) === "h,c", "nor when the eraser moves about inside it");
    assert(ids(ink.hit(all, [200, 150], [200, 250], 5)) === "h,c,r", "a sweep out through its edge takes it too");
    assert(ids(ink.hit(all, [306, 150], [306, 150], 5)) === "r", "just outside: the outline within the eraser and half the line's width");
    assert(ids(ink.hit(all, [309, 150], [309, 150], 5)) === "", "further out, nothing");
    assert(ids(ink.hit(all, [140, 235], [140, 235], 5)) === "h", "a highlight is touched on any of its boxes");
    const dragging = { id: "d", tool: "rect", size: 4, points: [[100, 100], [300, 200]], rects: null, live: true };
    assert(ids(ink.hit([dragging], [100, 150], [100, 150], 5)) === "", "a stroke still being drawn is never taken");
    assert(ids(ink.hit([{ ...dragging, live: false }], [100, 150], [100, 150], 5)) === "d", "once it ends, its band is its outline");
  });

  test("hit answers in the order drawn and leaves its input alone", () => {
    const list = [pen("b", [[0, 0], [100, 0]]), pen("a", [[0, 5], [100, 5]]), pen("c", [[0, 400], [100, 400]]), pen("e", [])];
    const before = JSON.stringify(list);
    assert(ids(ink.hit(list, [50, -20], [50, 20], 2)) === "b,a", "both crossed, as drawn");
    assert(JSON.stringify(list) === before, "the strokes were not changed");
    assert(ink.hit(null, [0, 0], [1, 1], 5).length === 0 && ink.hit([], [0, 0], [1, 1], 5).length === 0, "no strokes, no hits");
  });
}

// ============================================================
console.log("\n--- Slide callouts (where a callout goes) ---");
{
  const place = require("../src/slide-callout.js");
  const { createCalloutPlacement, CALLOUT_JS } = place;
  const snap = require("../src/slide-snap.js");
  const D = { w: 1280, h: 720 };
  const word = (x, y, w) => ({ x, y, w: w || 60, h: 24, kind: "word", level: 3 });
  const size = { w: 200, h: 60 };

  test("a callout sits a leader's length from its target, centred on it at the sides", () => {
    const T = { x: 500, y: 300, w: 100, h: 40 };
    const r = place.beside("right", T, size, D, 1), l = place.beside("left", T, size, D, 1);
    const b = place.beside("below", T, size, D, 1), a = place.beside("above", T, size, D, 1);
    assert(r.x === 600 + place.GAP && r.y + r.h / 2 === 320, "right: " + JSON.stringify(r));
    assert(l.x + l.w === 500 - place.GAP && l.y + l.h / 2 === 320, "left: " + JSON.stringify(l));
    assert(b.x === 500 && b.y === 340 + place.GAP, "below, from the target's left edge: " + JSON.stringify(b));
    assert(a.x === 500 && a.y + a.h === 300 - place.GAP, "above: " + JSON.stringify(a));
    for (const box of [r, l, b, a]) assert(box.w === 200 && box.h === 60, "the size asked for");
  });

  test("it is pushed back inside the slide, a margin from the edge", () => {
    const M = place.MARGIN;
    const corner = place.beside("right", { x: 1200, y: 700, w: 60, h: 20 }, size, D, 1);
    assert(corner.x === 1280 - M - 200 && corner.y === 720 - M - 60, "kept in at the bottom right: " + JSON.stringify(corner));
    const top = place.beside("above", { x: 2, y: 10, w: 60, h: 20 }, size, D, 1);
    assert(top.x === M && top.y === M, "and at the top left: " + JSON.stringify(top));
    assert(JSON.stringify(place.at([1270, 5], size, D, 1)) === JSON.stringify({ x: 1280 - M - 200, y: M }), "a callout put at a point is kept in the same way");
    assert(JSON.stringify(place.at([300, 200], size, D, 1)) === JSON.stringify({ x: 300, y: 200 }), "and left where it was put when it fits");
    const huge = place.at([500, 500], { w: 2000, h: 900 }, D, 1);
    assert(huge.x === M && huge.y === M, "one too big for the slide starts at the margin: " + JSON.stringify(huge));
  });

  test("the margins scale with the design box", () => {
    const D2 = { w: 2560, h: 1440 };
    const r = place.beside("right", { x: 1000, y: 600, w: 200, h: 80 }, { w: 400, h: 120 }, D2, 2);
    assert(r.x === 1200 + 2 * place.GAP, "the leader is twice as long on a slide twice as wide: " + r.x);
    assert(place.width(D) === 448 && place.width(D2) === 896, "and the text runs about a third of the slide: " + place.width(D) + ", " + place.width(D2));
    assert(place.draggedWidth({ x: 100, y: 100, w: 300, h: 50 }, D, 1) === 300, "a dragged box wraps at its own width");
    assert(place.draggedWidth({ x: 1100, y: 100, w: 300, h: 50 }, D, 1) === 1280 - place.MARGIN - 1100, "within the slide");
    assert(place.draggedWidth({ x: 100, y: 100, w: 20, h: 50 }, D, 1) === 120 && place.draggedWidth({ x: 100, y: 100, w: 20, h: 50 }, D2, 2) === 240,
      "and no narrower than a callout can usefully be");
  });

  test("a callout goes to the right when nothing is in the way", () => {
    const T = { x: 300, y: 300, w: 100, h: 30 };
    const s = place.sideFor(T, D, 1, [], []);
    assert(s.side === "right" && s.maxW === place.width(D), JSON.stringify(s));
    assert(place.sideFor(T, D, 1, null, null).side === "right", "with nothing measured either");
  });

  test("it goes to the side where it hides the fewest words", () => {
    const T = { x: 560, y: 340, w: 100, h: 30 };
    const right = [word(720, 330), word(800, 330), word(880, 345)];
    assert(place.sideFor(T, D, 1, right, []).side === "left", "words to the right: it goes left");
    const both = right.concat([word(100, 330), word(200, 345)]);
    assert(place.sideFor(T, D, 1, both, []).side === "below", "words on both sides: below");
    const three = both.concat([word(580, 420), word(660, 440)]);
    assert(place.sideFor(T, D, 1, three, []).side === "above", "and below as well: above");
    const fewest = three.concat([word(580, 250), word(660, 260), word(740, 250)]);
    assert(place.sideFor(T, D, 1, fewest, []).side === "left", "words everywhere: the side with the fewest, the left's two");
  });

  test("words inside the target do not count, another callout counts for five words", () => {
    const small = { x: 560, y: 340, w: 100, h: 30 };
    // A long word that runs out past the target's right edge, where the
    // callout would go. Centred on the target it is what the callout is
    // about; centred beyond it, it is something the callout would hide.
    assert(place.sideFor(small, D, 1, [word(500, 343, 220)], []).side === "right", "a word that is the target's own is not in the way");
    assert(place.sideFor(small, D, 1, [word(640, 343, 220)], []).side === "left", "the same word further along is");
    const left = [word(100, 330), word(200, 345), word(300, 330), word(400, 345)];
    const callouts = [{ x: 700, y: 320, w: 300, h: 60 }, { x: 560, y: 410, w: 200, h: 40 }, { x: 560, y: 250, w: 200, h: 40 }];
    assert(place.sideFor(small, D, 1, left, callouts).side === "left", "four words are less to hide than a callout on each other side");
    assert(place.sideFor(small, D, 1, left.concat([word(120, 345), word(220, 330)]), callouts).side === "right",
      "six words are more: a callout is hidden instead, the one on the right first");
    assert(place.sideFor(small, D, 1, left, callouts.slice(0, 2)).side === "above", "and a side with nothing on it beats both");
  });

  test("a side with no room is not chosen, and the text wraps in the room there is", () => {
    const nearRight = { x: 1100, y: 300, w: 120, h: 30 };
    const s = place.sideFor(nearRight, D, 1, [], []);
    assert(s.side === "left" && s.maxW === place.width(D), "no room to the right of a thing at the right edge: " + JSON.stringify(s));
    // 300 px to the right: enough for most of the width, so it stays right
    // and wraps narrower.
    const some = place.sideFor({ x: 800, y: 300, w: 128, h: 30 }, D, 1, [], []);
    assert(some.side === "right" && some.maxW === 1280 - 16 - (928 + 36), "the room there is: " + JSON.stringify(some));
    // A target as wide as the slide, at the very bottom: only above is tall
    // enough for two lines.
    const wide = place.sideFor({ x: 20, y: 650, w: 1240, h: 60 }, D, 1, [], []);
    assert(wide.side === "above", "a full-width target at the bottom: " + JSON.stringify(wide));
    const everywhere = place.sideFor({ x: 0, y: 0, w: 1280, h: 720 }, D, 1, [], []);
    assert(everywhere.side === "right" && everywhere.maxW === 120, "a target that is the whole slide still gets an answer, at the narrowest: " + JSON.stringify(everywhere));
  });

  test("CALLOUT_JS defines window.sdocCallout from the page's snapping, and decides the same", () => {
    const page = {};
    new Function("window", snap.SNAP_JS)(page);
    new Function("window", CALLOUT_JS)(page);
    const web = page.sdocCallout;
    assert(web && typeof web.sideFor === "function" && typeof web.beside === "function", "window.sdocCallout is defined");
    const T = { x: 560, y: 340, w: 100, h: 30 };
    const words = [word(720, 330), word(800, 330), word(100, 330)];
    assert(JSON.stringify(web.sideFor(T, D, 1, words, [])) === JSON.stringify(place.sideFor(T, D, 1, words, [])), "the same side");
    assert(JSON.stringify(web.beside("left", T, size, D, 1)) === JSON.stringify(place.beside("left", T, size, D, 1)), "the same box");
    let asked = 0;
    const counting = createCalloutPlacement((a, b) => { asked++; return snap.overlap(a, b); });
    counting.sideFor(T, D, 1, words, []);
    assert(asked > 0, "overlap is the one it was handed, not one of its own");
  });
}

// ============================================================
console.log("\n--- Slide strokes (what has been drawn, and its messages) ---");
{
  const { createStrokes, STROKES_JS } = require("../src/slide-strokes.js");
  const make = (unit) => createStrokes({ unit: () => unit || 1, pen: "#ef3434", highlight: "#ffd60a" });
  const stroke = (id, slide, more) => ({ id, slide, tool: "pen", color: "#2b7cf6", size: 8, points: [[0, 0], [10, 10]], ...more });
  const idsOn = (s, slide) => s.strokes(slide).map((x) => x.id).join();

  test("strokes are kept per slide, in the order drawn", () => {
    const s = make();
    s.add(stroke("a", "1"));
    s.add(stroke("b", "2.1"));
    s.add(stroke("c", "1"));
    assert(idsOn(s, "1") === "a,c" && idsOn(s, "2.1") === "b" && idsOn(s, "3") === "", "each on its own slide");
    assert(s.count("1") === 2 && s.count() === 3 && s.count("3") === 0, "counted on a slide and in all");
    assert(s.labels().sort().join() === "1,2.1", "the slides with ink: " + s.labels());
    assert(s.get("b").slide === "2.1" && s.get("zz") === null, "found by id");
    assert(idsOn(s, 1) === "a,c", "a slide given as a number is the same slide");
    s.strokes("1").pop();
    assert(s.count("1") === 2, "the list handed out is a copy");
  });

  test("a stroke from outside keeps only what a stroke should hold", () => {
    const s = make();
    const t = s.add({ id: 7, slide: 3, tool: "spray", color: "red; background: url(x)", size: -4,
      points: [[1, 2], [NaN, 3], null, [4, 5, 0.5], ["6", 7], [8, 9, "x"]], rects: [{ x: 1, y: 2, w: -3, h: 4 }], onclick: "x", live: 1 });
    assert(t.id === "7" && t.slide === "3", "its id and slide are strings");
    assert(t.tool === "pen" && t.color === "#ef3434" && t.size === 5, "an unknown tool is a pen, a bad colour the pen's, a bad size the default");
    assert(JSON.stringify(t.points) === "[[1,2],[4,5,0.5],[8,9]]", "points with a number missing are dropped: " + JSON.stringify(t.points));
    assert(t.rects === null && t.live === true && t.rev === 0 && !("onclick" in t), "no bad boxes, nothing unknown");
    assert(s.add(stroke("7", "1")) === null && s.count() === 1, "an id already held is not added again");
    assert(s.add(null) === null && s.add({ slide: "1" }) === null && s.add({ id: "x" }) === null, "nor a stroke with no id or no slide");
    assert(s.add({ id: "h", slide: "1", tool: "highlighter" }).color === "#ffd60a", "a highlighter that names no colour is the highlighter's");
    assert(make(2).add({ id: "s", slide: "1" }).size === 10, "the default size is in the deck's design pixels");
    const many = [];
    for (let i = 0; i < 300; i++) many.push({ x: i, y: 0, w: 1, h: 1 });
    assert(s.add(stroke("m", "1", { rects: many })).rects.length === 200, "no more than 200 boxes");
    assert(s.isColour("#abc") && s.isColour("#A1B2C3"), "a colour is #rgb or #rrggbb");
    for (const bad of ["blue", "#12", "#abcd", "#abcde", "#abcdef0", "#A1B2C3d4", "#ggg", "rgb(1,2,3)", null, undefined]) {
      assert(!s.isColour(bad), "and nothing else: " + bad);
    }
  });

  test("a slide or a stroke may be named anything", () => {
    const s = make();
    for (const name of ["__proto__", "constructor", "toString", "hasOwnProperty"]) {
      const t = s.add(stroke(name, name));
      assert(t && s.get(name) === t && idsOn(s, name) === name, name + " is kept like any other");
    }
    assert(s.count() === 4 && s.labels().length === 4, "all four, on four slides");
    assert(s.get("valueOf") === null && s.count("valueOf") === 0, "and a name not added is not found");
    assert(s.apply({ op: "remove", ids: ["__proto__", "constructor"] }).sort().join() === "__proto__,constructor" && s.count() === 2, "they go like any other");
    assert(s.apply({ op: "clear" }).length === 2 && s.count() === 0, "and clear");
  });

  test("a callout holds its text, its width and what it points at", () => {
    const s = make(2);
    const c = s.add({ id: "c", slide: "1", tool: "callout", text: "x".repeat(3000), font: 30, maxW: 400, width: 250,
      target: { x: 1, y: 2, w: 3, h: 4, extra: 1 }, side: "left", rects: [{ x: 5, y: 6, w: 7, h: 8 }] });
    assert(c.text.length === 2000 && c.font === 30 && c.maxW === 400 && c.width === 250 && c.side === "left", "kept, the text cut at 2000");
    assert(JSON.stringify(c.target) === JSON.stringify({ x: 1, y: 2, w: 3, h: 4 }), "the target is a box and nothing more");
    const bare = s.add({ id: "d", slide: "1", tool: "callout", text: 5, side: "sideways", target: { x: "a" } });
    assert(bare.text === "" && bare.font === 44 && bare.maxW === 1040 && bare.width === null && bare.target === null && bare.side === null,
      "and one that says nothing gets the defaults, in design pixels: " + JSON.stringify(bare));
    assert(!("text" in s.add(stroke("p", "1"))), "a pen has none of it");
  });

  test("wire is a copy that says everything, and adding it elsewhere gives the same stroke", () => {
    const a = make(), b = make();
    const c = a.add({ id: "c", slide: "2", tool: "callout", color: "#16a34a", size: 3, text: "hello", font: 22, maxW: 448, width: 300,
      target: { x: 1, y: 2, w: 3, h: 4 }, side: "below", points: [[9, 9]], rects: [{ x: 5, y: 6, w: 7, h: 8 }] });
    const w = a.wire(c);
    assert(!("live" in w) && !("rev" in w), "nothing of this window's own goes");
    w.points.push([1, 1]);
    w.rects[0].x = 99;
    w.target.x = 99;
    assert(c.points.length === 1 && c.rects[0].x === 5 && c.target.x === 1, "the message can change without the stroke changing");
    const again = b.add(a.wire(c));
    assert(JSON.stringify(b.wire(again)) === JSON.stringify(a.wire(c)), "the other window holds the same");
    const p = a.add(stroke("p", "1", { live: true }));
    assert(a.wire(p).live === true && !("text" in a.wire(p)) && !("rects" in a.wire(p)), "a live pen stroke says so, and no more than it has");
  });

  test("the messages of a stroke: begin, add, end, replace", () => {
    const s = make();
    assert(s.apply({ op: "begin", stroke: stroke("a", "1") }).join() === "1" && s.get("a").live === true, "it begins live");
    assert(s.apply({ op: "add", id: "a", points: [[20, 20], [null, 1], [30, 30]] }).join() === "1" && s.get("a").points.length === 4, "more points, the bad ones dropped");
    assert(s.apply({ op: "end", id: "a", points: [[40, 40]] }).join() === "1" && s.get("a").live === false && s.get("a").points.length === 5, "it ends, with its last points");
    assert(s.apply({ op: "add", id: "nobody", points: [[1, 1]] }).length === 0, "points for a stroke not held change nothing");
    assert(s.apply({ op: "begin", stroke: stroke("a", "1") }).length === 0 && s.count() === 1, "nor does a stroke begun twice");
    const touched = s.apply({ op: "replace", stroke: { id: "a", tool: "rect", color: "#000000", slide: "9", points: [[1, 1], [5, 5]], rects: [{ x: 1, y: 1, w: 4, h: 4 }] } });
    const a = s.get("a");
    assert(touched.join() === "1" && a.rev === 1 && a.points.length === 2 && a.rects.length === 1, "its final shape, and a new revision");
    assert(a.tool === "pen" && a.color === "#2b7cf6" && a.slide === "1" && idsOn(s, "1") === "a", "only the shape changes: not its tool, colour or slide");
    assert(s.apply({ op: "replace", stroke: { id: "nobody" } }).length === 0 && s.replace(null) === null, "a shape for a stroke not held is nothing");
  });

  test("the messages of a slide: remove, clear, and all of its ink at once", () => {
    const s = make();
    ["a", "b", "c"].forEach((id) => s.add(stroke(id, "1")));
    s.add(stroke("d", "2"));
    assert(s.apply({ op: "remove", ids: ["a", "d", "nobody"] }).sort().join() === "1,2" && idsOn(s, "1") === "b,c" && s.get("a") === null, "strokes go by id, across slides");
    assert(s.labels().join() === "1", "a slide left empty is not a slide with ink");
    assert(s.apply({ op: "slide", slide: "2", strokes: [stroke("x", "2"), stroke("y", "2")] }).join() === "2" && idsOn(s, "2") === "x,y", "a slide's ink, whole");
    assert(s.apply({ op: "slide", slide: "2", strokes: [stroke("z", "2")] }).join() === "2" && idsOn(s, "2") === "z" && s.get("x") === null, "replaces what was held for it");
    assert(s.apply({ op: "slide", slide: "2" }).join() === "2" && s.count("2") === 0, "with no strokes it empties the slide");
    s.apply({ op: "slide", slide: "2", strokes: [stroke("m", "2"), stroke("n", "3")] });
    assert(idsOn(s, "2") === "m" && s.get("n") === null && s.count("3") === 0, "a stroke in it that names another slide is not kept");
    s.apply({ op: "slide", slide: "2" });
    assert(s.apply({ op: "clear", slide: "1" }).join() === "1" && s.count("1") === 0 && s.get("b") === null, "clear takes one slide");
    s.add(stroke("p", "3"));
    s.add(stroke("q", "4"));
    assert(s.apply({ op: "clear" }).sort().join() === "3,4" && s.count() === 0 && s.get("p") === null, "or with no slide, every one");
    assert(s.apply({ op: "dance" }).length === 0 && s.apply(null).length === 0 && s.apply({ op: "begin" }).length === 0, "an unknown or empty message changes nothing");
  });

  test("two stores that exchange their messages end up the same", () => {
    const here = make(), there = make();
    const send = (m) => there.apply(JSON.parse(JSON.stringify(m)));
    const a = here.add(stroke("p1", "1", { points: [[0, 0]] }));
    a.live = true;
    send({ op: "begin", stroke: here.wire(a) });
    here.extend("p1", [[5, 5], [9, 9]]);
    send({ op: "add", id: "p1", points: a.points.slice(1) });
    a.live = false;
    send({ op: "end", id: "p1" });
    here.replace({ id: "p1", points: [], rects: [{ x: 0, y: 0, w: 9, h: 9 }] });
    send({ op: "replace", stroke: here.wire(a) });
    here.add(stroke("p2", "2"));
    send({ op: "begin", stroke: here.wire(here.get("p2")) });
    send({ op: "end", id: "p2" });
    const dump = (s) => JSON.stringify(s.labels().sort().map((l) => s.strokes(l).map(s.wire)));
    assert(dump(here) === dump(there), "after a stroke and its final shape: " + dump(there));
    // A window that missed everything is sent the lot.
    const late = make();
    late.add(stroke("stale", "1"));
    late.apply({ op: "clear" });
    here.labels().forEach((l) => late.apply({ op: "slide", slide: l, strokes: here.strokes(l).map(here.wire) }));
    assert(dump(late) === dump(here), "and after a clear and each slide's ink");
  });

  test("STROKES_JS defines the factory for the page, and it keeps the same", () => {
    const page = {};
    new Function("window", STROKES_JS)(page);
    assert(typeof page.sdocStrokes === "function", "window.sdocStrokes is the factory");
    const web = page.sdocStrokes({ unit: () => 1, pen: "#ef3434", highlight: "#ffd60a" }), mine = make();
    const msgs = [{ op: "begin", stroke: stroke("a", "1") }, { op: "add", id: "a", points: [[3, 3]] }, { op: "end", id: "a" },
      { op: "begin", stroke: { id: "c", slide: "1", tool: "callout", text: "hi" } }, { op: "remove", ids: ["a"] }];
    for (const m of msgs) assert(JSON.stringify(web.apply(JSON.parse(JSON.stringify(m)))) === JSON.stringify(mine.apply(m)), m.op);
    assert(JSON.stringify(web.strokes("1").map(web.wire)) === JSON.stringify(mine.strokes("1").map(mine.wire)), "the same strokes");
  });
}

// ============================================================
console.log("\n--- The deck runtimes, serialised ---");
{
  const modules = {
    "slide-deck-kit.js": ["DECK_KIT_JS", "createDeckKit"],
    "slide-ink.js": ["INK_JS", "createInk"],
    "slide-snap.js": ["SNAP_JS", "createSnap"],
    "slide-callout.js": ["CALLOUT_JS", "createCalloutPlacement"],
    "slide-strokes.js": ["STROKES_JS", "createStrokes"],
    "slide-annotate.js": ["ANNOTATE_JS", "createAnnotate"],
    "slide-presenter.js": ["PRESENTER_JS", "createPresenter"],
  };

  // These read source text, which the rest of this suite avoids, because
  // what they guard is a property of the text: each module reaches the page
  // as the source of one function inside a script element. A function that
  // was not the one tested here, or text that ended the element early,
  // would break every deck and no call in Node would show it.
  test("each is one function, serialised whole, and safe inside a script element", () => {
    for (const file in modules) {
      const mod = require("../src/" + file), [name, factory] = modules[file];
      const js = mod[name];
      assert(typeof js === "string" && js.includes(mod[factory].toString()), file + ": " + name + " carries " + factory + " as written");
      // The page's parser ends a script at the first closing tag it sees,
      // wherever in the JavaScript that is.
      assert(!/<\/script|<!--/i.test(js), file + ": nothing in it closes or comments out the script element");
      try { new Function(js); } catch (e) { throw new Error(file + " does not compile on its own: " + e.message); }
    }
  });

  test("the drawing tools come up in a page from the serialised modules alone", () => {
    // Each script run in order against one stand-in window, as the deck runs
    // them: a module that reached for something it was not handed would
    // throw here, or leave its name undefined for the next.
    const page = { sdocDeckKit: { designBox: () => ({ w: 1280, h: 720 }) } };
    for (const file of ["slide-ink.js", "slide-snap.js", "slide-callout.js", "slide-strokes.js", "slide-annotate.js"]) {
      new Function("window", require("../src/" + file)[modules[file][0]])(page);
    }
    assert(page.sdocInk && page.sdocSnap && page.sdocCallout && typeof page.sdocStrokes === "function", "the four pure modules");
    const tools = page.sdocAnnotate;
    assert(tools && typeof tools.inkBook === "function" && typeof tools.inkTools === "function", "and the tools made of them");
    // The book keeps strokes with the page's own store and hits them with
    // the page's own ink: no drawing is asked for, so no document is needed.
    const book = tools.inkBook(false);
    book.add({ id: "a", slide: "1", tool: "pen", size: 8, points: [[0, 0], [100, 0]] });
    assert(book.count("1") === 1 && book.get("a").color === "#ef3434", "a stroke is kept, in the first pen's colour");
    assert(book.hit("1", [50, -20], [50, 20], 2).join() === "a" && book.hit("1", [50, 40], [50, 60], 2).length === 0, "and found by the eraser");
  });
}

// ============================================================
// Build provenance (src/provenance.js, src/pdf-info.js)

{
  console.log("\n--- Build provenance ---");
  const os = require("os");
  const crypto = require("crypto");
  const { execFileSync } = require("child_process");
  const { tempDir } = require("./tempdir.js");
  const { addPdfInfo, readPdfInfo, pdfString, decodePdfString } = require("../src/pdf-info.js");
  const {
    collectProvenance, stampHtml, readHtmlProvenance, formatProvenance, encodeProvenance, decodeProvenance, treeDigest,
  } = require("../src/provenance.js");
  const { chromeBuild } = require("../src/slide-pdf.js");
  const { buildPptx } = require("../src/slide-pptx.js");
  const { readProvenance, readZipEntry } = require("../tools/provenance.js");
  const cli = path.join(__dirname, "..", "tools", "build-slides.js");
  const sha = (data) => crypto.createHash("sha256").update(data).digest("hex");

  // A PDF as Chrome writes one: a classic cross-reference table, an
  // information dictionary, and a trailer naming both.
  function miniPdf({ info = true, title = "Deck" } = {}) {
    const objs = [
      "<</Type /Catalog /Pages 2 0 R>>",
      "<</Type /Pages /Kids [] /Count 0>>",
    ];
    if (info) objs.push(`<</Title ${pdfString(title)}\n/Producer (Skia/PDF m158)>>`);
    let body = "%PDF-1.4\n%\xd3\xeb\xe9\xe1\n";
    const offsets = [];
    objs.forEach((o, i) => { offsets.push(body.length); body += `${i + 1} 0 obj\n${o}\nendobj\n`; });
    const xrefAt = body.length;
    body += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` +
      offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("") +
      `trailer\n<</Size ${objs.length + 1}\n/Root 1 0 R${info ? "\n/Info 3 0 R" : ""}>>\nstartxref\n${xrefAt}\n%%EOF\n`;
    return Buffer.from(body, "latin1");
  }

  test("a PDF's information gains an entry by appending, and keeps what Chrome wrote", () => {
    const original = miniPdf({ title: "Q3 (draft) \\ review" });
    const value = JSON.stringify({ path: "decks/a (b).sdoc", note: "back\\slash" });
    const out = addPdfInfo(original, { SdocProvenance: value });
    assert(out.subarray(0, original.length).equals(original), "the original bytes are untouched, the update appended");
    const info = readPdfInfo(out);
    assert(info.SdocProvenance === value, "the value reads back exactly: " + info.SdocProvenance);
    assert(info.Title === "Q3 (draft) \\ review", "the title is kept: " + info.Title);
    assert(info.Producer === "Skia/PDF m158", "and the producer");
    assert(/\/Prev \d+/.test(out.toString("latin1").slice(original.length)), "the new trailer points back at the old table");
  });

  test("updating a PDF twice replaces the entry rather than repeating it", () => {
    const once = addPdfInfo(miniPdf(), { SdocProvenance: "first" });
    const twice = addPdfInfo(once, { SdocProvenance: "second" });
    const info = readPdfInfo(twice);
    assert(info.SdocProvenance === "second", "the newest value wins: " + info.SdocProvenance);
    const tail = twice.toString("latin1").slice(once.length);
    assert((tail.match(/SdocProvenance/g) || []).length === 1, "one entry in the newest dictionary");
    assert(info.Title === "Deck", "the title survives both updates");
  });

  test("a PDF with no information dictionary gets one, as a new object", () => {
    const out = addPdfInfo(miniPdf({ info: false }), { SdocProvenance: "x" });
    assert(readPdfInfo(out).SdocProvenance === "x", "readable");
    assert(/\/Size 4\b/.test(out.toString("latin1").slice(-200)), "the size grows by the new object");
  });

  test("text outside ASCII goes into a PDF as UTF-16 and comes back", () => {
    assert(pdfString("plain (x)") === "(plain \\(x\\))", "ASCII stays a readable literal");
    const s = pdfString("Irréversible ✓ 𝑥");
    assert(/^<FEFF[0-9A-F]+>$/.test(s), "anything else is UTF-16BE with a byte-order mark: " + s);
    assert(decodePdfString(s) === "Irréversible ✓ 𝑥", "and decodes to the same text");
  });

  test("a PDF this cannot update safely is refused, not altered", () => {
    const xrefStream = Buffer.from("%PDF-1.5\n1 0 obj\n<</Type /XRef>>\nendobj\nstartxref\n9\n%%EOF\n", "latin1");
    let message = "";
    try { addPdfInfo(xrefStream, { A: "b" }); } catch (e) { message = e.message; }
    assert(/cross-reference stream/.test(message), "a cross-reference stream is named: " + message);
    const encrypted = Buffer.from(miniPdf().toString("latin1").replace("/Root 1 0 R", "/Root 1 0 R\n/Encrypt 9 0 R"), "latin1");
    message = "";
    try { addPdfInfo(encrypted, { A: "b" }); } catch (e) { message = e.message; }
    assert(/encrypted/.test(message), "an encrypted PDF is refused: " + message);
  });

  test("the HTML carries the record in a meta element, replaced rather than repeated", () => {
    const html = "<!DOCTYPE html>\n<html><head><title>T</title>\n</head><body></body></html>";
    const record = { sdocProvenance: 1, deck: { path: "décks/\"q\" <a>.sdoc" } };
    const once = stampHtml(html, record);
    assert(readHtmlProvenance(once).deck.path === record.deck.path, "the record reads back, quotes and accents included");
    const tag = once.match(/<meta name="sdoc-provenance"[^>]*>/)[0];
    assert(/^<meta name="sdoc-provenance" content="[A-Za-z0-9+\/=]+">$/.test(tag), "the attribute is base64: " + tag);
    assert(!tag.includes("sdoc\"") && !tag.includes("path"), "so the paths are not legible in the page source");
    assert(Buffer.from(tag.match(/content="([^"]*)"/)[1], "base64").toString("utf-8") === JSON.stringify(record),
      "and one base64 decode gives the record's JSON");
    const twice = stampHtml(once, { sdocProvenance: 1, deck: { path: "b.sdoc" } });
    assert((twice.match(/sdoc-provenance/g) || []).length === 1, "one meta element after a second stamp");
    assert(readHtmlProvenance(twice).deck.path === "b.sdoc", "holding the second record");
    assert(twice.indexOf("sdoc-provenance") < twice.indexOf("</head>"), "in the head");
  });

  test("a PowerPoint file carries the record as a custom document property", () => {
    const geometry = { box: { w: 1920, h: 1080 }, slides: [] };
    const json = encodeProvenance({ sdocProvenance: 1, deck: { path: "a & <b>.sdoc" } });
    const { buffer } = buildPptx(geometry, { title: "T", provenance: json });
    const custom = readZipEntry(buffer, "docProps/custom.xml");
    assert(custom && custom.includes('name="SdocProvenance"'), "the custom properties part is there");
    assert(/custom-properties\+xml/.test(readZipEntry(buffer, "[Content_Types].xml")), "with its content type");
    assert(/relationships\/custom-properties" Target="docProps\/custom.xml"/.test(readZipEntry(buffer, "_rels/.rels")), "and its relationship");
    const plain = buildPptx(geometry, { title: "T" }).buffer;
    assert(readZipEntry(plain, "docProps/custom.xml") === null, "no part when there is no record");
    assert(!/custom/.test(readZipEntry(plain, "[Content_Types].xml")), "and no content type for one");
  });

  test("the browser's build is read from where each platform keeps it", () => {
    const dir = tempDir("sdoc-chrome-");
    const mac = path.join(dir, "Google Chrome.app", "Contents");
    fs.mkdirSync(path.join(mac, "MacOS"), { recursive: true });
    fs.writeFileSync(path.join(mac, "MacOS", "Google Chrome"), "");
    fs.writeFileSync(path.join(mac, "Info.plist"),
      "<plist><dict><key>CFBundleName</key><string>Chrome</string>\n" +
      "<key>CFBundleShortVersionString</key>\n\t<string>158.0.8127.108</string></dict></plist>");
    assert(chromeBuild(path.join(mac, "MacOS", "Google Chrome")) === "Google Chrome 158.0.8127.108",
      "macOS: the bundle's version, under the bundle's name");
    const win = path.join(dir, "Application");
    fs.mkdirSync(path.join(win, "158.0.812.999"), { recursive: true });
    fs.writeFileSync(path.join(win, "chrome.exe"), "");
    assert(chromeBuild(path.join(win, "chrome.exe")) === "chrome 158.0.812.999", "Windows: the version folder");
    // A staged update leaves a second folder, and the folders cannot say
    // which of the two chrome.exe runs.
    fs.mkdirSync(path.join(win, "158.0.8127.108"));
    assert(chromeBuild(path.join(win, "chrome.exe")) === "chrome 158.0.8127.108 or 158.0.812.999 (an update is staged)",
      "both named, newest first: " + chromeBuild(path.join(win, "chrome.exe")));
    if (process.platform !== "win32") {
      const script = path.join(dir, "chromium");
      fs.writeFileSync(script, "#!/bin/sh\necho 'Chromium 158.0.8127.108 built on Debian'\n", { mode: 0o755 });
      assert(chromeBuild(script) === "Chromium 158.0.8127.108 built on Debian", "elsewhere: what --version prints");
    }
  });

  // Repositories made for the test: a deck repository and a separate theme
  // repository, as when a deck builds with a theme from another checkout.
  const gitIn = (cwd, ...args) => execFileSync("git", [
    "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false",
    "-c", "core.hooksPath=" + os.devNull, ...args,
  ], { cwd, stdio: ["ignore", "pipe", "ignore"], encoding: "utf-8" }).trim();
  const PNG = Buffer.from(
    "89504e470d0a1a0a0000000d4948445200000001000000010806000000" +
    "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

  function fixture() {
    const root = fs.realpathSync(tempDir("sdoc-prov-"));
    const decks = path.join(root, "decks-repo");
    const themes = path.join(root, "theme-repo");
    fs.mkdirSync(path.join(decks, "talks"), { recursive: true });
    fs.mkdirSync(path.join(themes, "brand", "fonts"), { recursive: true });
    fs.writeFileSync(path.join(decks, "talks", "deck.sdoc"),
      "# Talk {\n    @meta {\n        type: slides\n\n        style-append: series.css\n    }\n\n" +
      "    # One {\n        ![a dot](dot.png)\n    }\n}\n");
    fs.writeFileSync(path.join(decks, "talks", "series.css"), ".kicker { color: red; }\n");
    fs.writeFileSync(path.join(decks, "README"), "decks\n");
    fs.writeFileSync(path.join(themes, "brand", "theme.css"), "body { color: #111; }\n");
    fs.writeFileSync(path.join(themes, "brand", "fonts", "Face.woff2"), "not really a font");
    gitIn(decks, "init", "-q");
    gitIn(decks, "add", ".");
    gitIn(decks, "commit", "-qm", "decks");
    gitIn(themes, "init", "-q");
    gitIn(themes, "add", ".");
    gitIn(themes, "commit", "-qm", "theme");
    // Neither committed: an image and a stylesheet added on the command line.
    fs.writeFileSync(path.join(decks, "talks", "dot.png"), PNG);
    fs.writeFileSync(path.join(decks, "talks", "local.css"), ".x { color: blue; }\n");
    // Machine state in a theme folder is not part of the theme.
    fs.writeFileSync(path.join(themes, "brand", ".DS_Store"), "finder");
    return { root, decks, themes, deck: path.join(decks, "talks", "deck.sdoc"), out: path.join(root, "out") };
  }
  // Every string in a record that could be a path, checked for being one that
  // says where the build ran.
  const absolutePaths = (record, ...roots) => {
    const found = [];
    const visit = (v, key) => {
      if (typeof v === "string") {
        for (const s of [key, v]) {
          if (typeof s !== "string") continue;
          if (/^(\/|~|[A-Za-z]:[\\/])/.test(s) || roots.some((r) => s.includes(r))) found.push(s);
        }
      } else if (v && typeof v === "object") {
        for (const [k, w] of Object.entries(v)) visit(w, k);
      }
    };
    visit(record);
    return found;
  };
  const spawnSyncNode = (args, env) => {
    const r = require("child_process").spawnSync(process.execPath, args, { encoding: "utf-8", env });
    return { stdout: r.stdout || "", stderr: r.stderr || "", status: r.status };
  };
  const build = (f, ...extra) => {
    const html = path.join(f.out, "deck.html");
    const stdout = execFileSync(process.execPath, [cli, f.deck, "-o", html, ...extra], {
      encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { html: fs.readFileSync(html, "utf-8"), stdout, record: readHtmlProvenance(fs.readFileSync(html, "utf-8")) };
  };

  test("a build records its deck, repository, engine, theme and stylesheets", () => {
    const f = fixture();
    const { record, stdout, html } = build(f, "--theme", path.join(f.themes, "brand"),
      "--css", path.join(f.decks, "talks", "local.css"), "--no-notes", "--fit", "cover");
    assert(record && record.sdocProvenance === 1, "the HTML carries a record");
    assert(record.deck.path === "talks/deck.sdoc", "the deck, relative to its repository: " + record.deck.path);
    assert(record.deck.sha256 === sha(fs.readFileSync(f.deck)), "with the hash of its text");
    assert(record.repository.commit === gitIn(f.decks, "rev-parse", "HEAD"), "the deck repository's commit");
    assert(record.repository.dirty === true, "dirty: two of the inputs are not committed");
    assert(record.repository.uncommitted.join() === "talks/dot.png,talks/local.css",
      "naming exactly those two: " + record.repository.uncommitted.join());
    assert(record.sdoc.version === require("../package.json").version, "the engine's version");
    assert(record.theme.path === "theme-repo:brand", "the theme, in its own repository: " + record.theme.path);
    const themeRepo = record.repositories["theme-repo"];
    assert(themeRepo && themeRepo.commit === gitIn(f.themes, "rev-parse", "HEAD"), "whose commit is recorded");
    assert(themeRepo.dirty === false, "and which is clean: the dot-file is no input");
    assert(Object.keys(record.theme.files).join() === "fonts/Face.woff2,theme.css",
      "every theme file but the dot-file: " + Object.keys(record.theme.files).join());
    assert(record.theme.files["theme.css"] === sha("body { color: #111; }\n"), "each with its sha256");
    const lines = Object.keys(record.theme.files).map((k) => `${record.theme.files[k]}  ${k}\n`).join("");
    assert(record.theme.digest === sha(lines) && treeDigest(record.theme.files) === sha(lines), "one digest, as sha256sum lists them");
    assert(record.stylesheets.map((s) => `${s.path}|${s.from}`).join() ===
      "talks/series.css|@meta style-append:,talks/local.css|--css", "the stylesheets in the order they apply");
    assert(record.stylesheets[0].sha256 === sha(".kicker { color: red; }\n"), "each hashed");
    assert(Object.keys(record.assets.files).join() === "talks/dot.png", "the image is an input: " + Object.keys(record.assets.files));
    assert(record.assets.files["talks/dot.png"] === sha(PNG), "hashed, so a change to it shows");
    assert(record.chrome === null, "no browser takes part in an HTML build");
    assert(record.flags.join(" ") === "--fit cover --no-notes", "the flags that shape it: " + record.flags.join(" "));
    // A file that leaves the machine says nothing about where it was built.
    assert(absolutePaths(record, f.root, os.homedir()).length === 0, "no absolute path: " + absolutePaths(record, f.root, os.homedir()));
    assert(!html.includes(f.root), "anywhere in the page");
    assert(/^Provenance \(recorded in the output\):/m.test(stdout), "the build prints it");
    assert(/not committed: talks\/dot\.png, talks\/local\.css/.test(stdout), "including what is not committed");
  });

  test("a deck built from a clean commit records it as clean, and an unrelated edit as dirty", () => {
    const f = fixture();
    gitIn(f.decks, "add", ".");
    gitIn(f.decks, "commit", "-qm", "the rest");
    let r = build(f).record;
    assert(r.repository.dirty === false && r.repository.uncommitted.length === 0, "clean: " + JSON.stringify(r.repository));
    assert(r.theme.path === "sdoc:themes/default", "the built-in theme is named inside the engine: " + r.theme.path);
    fs.appendFileSync(path.join(f.decks, "README"), "edited\n");
    r = build(f).record;
    assert(r.repository.dirty === true && r.repository.uncommitted.length === 0,
      "a tracked change anywhere is dirty, though no input changed: " + JSON.stringify(r.repository));
    assert(/uncommitted changes elsewhere, none in this build's inputs/.test(formatProvenance(r)), "and is printed as such");
  });

  test("an input the repository keeps out of git is named, and does not make the build dirty", () => {
    // An image library cached in a gitignored folder: no commit can hold it,
    // so counting it as dirty would make every deck that draws on it dirty.
    const f = fixture();
    fs.mkdirSync(path.join(f.decks, "talks", "cache"));
    fs.renameSync(path.join(f.decks, "talks", "dot.png"), path.join(f.decks, "talks", "cache", "dot.png"));
    fs.writeFileSync(f.deck, fs.readFileSync(f.deck, "utf-8").replace("(dot.png)", "(cache/dot.png)"));
    fs.writeFileSync(path.join(f.decks, ".gitignore"), "cache/\n");
    gitIn(f.decks, "add", ".");
    gitIn(f.decks, "commit", "-qm", "library images are cached, not committed");
    const { record, stdout } = build(f);
    assert(record.repository.dirty === false, "clean: " + JSON.stringify(record.repository));
    assert(record.repository.ignored.join() === "talks/cache/dot.png", "the image is named: " + record.repository.ignored);
    assert(record.repository.uncommitted.length === 0, "and is not counted as uncommitted");
    assert(/ignored by git: talks\/cache\/dot\.png/.test(stdout), "the build says so");
  });

  test("a missing stylesheet is recorded as missing, and the build's own output is no input", () => {
    const f = fixture();
    fs.writeFileSync(f.deck, fs.readFileSync(f.deck, "utf-8").replace("series.css", "gone.css"));
    gitIn(f.decks, "add", ".");
    gitIn(f.decks, "commit", "-qm", "point at a stylesheet that is not there");
    f.out = path.join(f.decks, "talks", "build");
    const first = build(f);
    const sheet = first.record.stylesheets[0];
    assert(sheet.path === "talks/gone.css" && sheet.sha256 === null, "recorded, with no hash: " + JSON.stringify(sheet));
    assert(/talks\/gone\.css {2}NOT FOUND, not applied/.test(first.stdout), "and printed as not applied");
    // The first build's HTML is now an untracked file beside the deck.
    const second = build(f);
    assert(second.record.repository.dirty === false, "an untracked output does not make the next build dirty");
    assert(second.html === first.html, "and an HTML build is byte-for-byte reproducible");
  });

  test("a deck outside any repository is recorded by its name alone", () => {
    const dir = fs.realpathSync(tempDir("sdoc-prov-loose-"));
    const deck = path.join(dir, "loose.sdoc");
    fs.writeFileSync(deck, "# Loose {\n    # One {\n        x\n    }\n}\n");
    // git stops looking at the ceiling, so the case holds even where the
    // temp folder sits inside a repository.
    const out = path.join(dir, "loose.html");
    execFileSync(process.execPath, [cli, deck, "-o", out], {
      stdio: "ignore", env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(dir) },
    });
    const r = readHtmlProvenance(fs.readFileSync(out, "utf-8"));
    assert(r.deck.path === "loose.sdoc" && r.repository === null, JSON.stringify(r.deck) + " " + JSON.stringify(r.repository));
    assert(/repository +none/.test(formatProvenance(r)), "printed as having none");
  });

  test("tools/provenance.js reads the record back from each kind of output", () => {
    const dir = tempDir("sdoc-prov-read-");
    const record = { sdocProvenance: 1, deck: { path: "d.sdoc", sha256: "a".repeat(64) }, repository: null,
      sdoc: { version: "0.0.0", commit: null, dirty: null }, theme: { path: "t", files: {}, digest: "b".repeat(64) },
      stylesheets: [], chrome: "Chrome 1.2.3.4", flags: ["--pdf"] };
    const json = encodeProvenance(record);
    const files = {
      "d.html": stampHtml("<html><head></head><body></body></html>", record),
      "d.pdf": addPdfInfo(miniPdf(), { SdocProvenance: json }),
      "d.pptx": buildPptx({ box: { w: 1920, h: 1080 }, slides: [] }, { provenance: json }).buffer,
    };
    fs.mkdirSync(path.join(dir, "d.artifact"));
    files[path.join("d.artifact", "sdoc-artifact.json")] = JSON.stringify({ provenance: record });
    for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), data);
    for (const name of ["d.html", "d.pdf", "d.pptx", "d.artifact"]) {
      const got = readProvenance(path.join(dir, name));
      assert(got && got.chrome === "Chrome 1.2.3.4" && got.deck.path === "d.sdoc", name + ": " + JSON.stringify(got));
    }
    fs.writeFileSync(path.join(dir, "bare.pdf"), miniPdf());
    assert(readProvenance(path.join(dir, "bare.pdf")) === null, "a PDF without one reads as none");
  });
  // Each of these is a way the record once said "clean", "none" or a wrong
  // commit when that was not so, found by a review that went looking for them.

  test("an uncommitted file in a theme from another repository makes that repository dirty", () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.themes, "brand", "theme.js"), "// new, never committed\n");
    const r = build(f, "--theme", path.join(f.themes, "brand")).record.repositories["theme-repo"];
    assert(r.dirty === true, "dirty: " + JSON.stringify(r));
    assert(r.uncommitted.join() === "theme-repo:brand/theme.js", "naming the file: " + r.uncommitted);
  });

  test("an uncommitted theme inside the engine's checkout makes the engine dirty", () => {
    // A copy of the engine as a checkout of its own, since the real one is
    // not ours to add files to.
    const root = fs.realpathSync(tempDir("sdoc-prov-engine-"));
    const engine = path.join(root, "engine");
    for (const part of ["src", "tools", "themes", "package.json"]) {
      fs.cpSync(path.join(__dirname, "..", part), path.join(engine, part), { recursive: true });
    }
    gitIn(engine, "init", "-q");
    gitIn(engine, "add", ".");
    gitIn(engine, "commit", "-qm", "engine");
    fs.mkdirSync(path.join(engine, "themes", "mine"));
    fs.writeFileSync(path.join(engine, "themes", "mine", "theme.css"), "body { color: green; }\n");
    const deck = path.join(root, "deck.sdoc");
    fs.writeFileSync(deck, "# D {\n    # One {\n        x\n    }\n}\n");
    const out = path.join(root, "deck.html");
    execFileSync(process.execPath, [path.join(engine, "tools", "build-slides.js"), deck, "-o", out,
      "--theme", path.join(engine, "themes", "mine")], { stdio: "ignore", env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });
    const r = readHtmlProvenance(fs.readFileSync(out, "utf-8"));
    assert(r.theme.path === "sdoc:themes/mine", r.theme.path);
    assert(r.sdoc.commit === gitIn(engine, "rev-parse", "HEAD"), "the copy's commit");
    assert(r.sdoc.dirty === true && r.sdoc.uncommitted.join() === "sdoc:themes/mine/theme.css",
      "the commit does not hold the theme: " + JSON.stringify(r.sdoc));
  });

  test("fonts and pictures a stylesheet embeds are inputs, hashed and checked", () => {
    const f = fixture();
    fs.mkdirSync(path.join(f.decks, "talks", "fonts"));
    fs.writeFileSync(path.join(f.decks, "talks", "series.css"),
      "@font-face { font-family: B; src: url(fonts/brand.woff2); }\n");
    gitIn(f.decks, "add", "talks/series.css");
    gitIn(f.decks, "commit", "-qm", "a font the stylesheet refers to");
    fs.writeFileSync(path.join(f.decks, "talks", "fonts", "brand.woff2"), "font bytes");
    const r = build(f).record;
    assert(r.assets.files["talks/fonts/brand.woff2"] === sha("font bytes"), "hashed: " + JSON.stringify(r.assets.files));
    assert(r.repository.uncommitted.includes("talks/fonts/brand.woff2"), "and not committed: " + r.repository.uncommitted);
  });

  test("an image named in a different case from the file is held to the file git knows (case-insensitive volumes)", () => {
    const f = fixture();
    // Only a volume that ignores case finds Dot.png for dot.png at all. On one
    // that does not, the image is missing and there is nothing to test.
    if (!fs.existsSync(path.join(f.decks, "talks", "DOT.png"))) return;
    fs.writeFileSync(f.deck, fs.readFileSync(f.deck, "utf-8").replace("(dot.png)", "(Dot.png)"));
    gitIn(f.decks, "add", "talks/deck.sdoc");
    gitIn(f.decks, "commit", "-qm", "the image in another case");
    const r = build(f).record;
    assert(r.repository.uncommitted.includes("talks/dot.png"), "the untracked image is found: " + JSON.stringify(r.repository));
    assert(r.repository.dirty === true, "so the build is dirty");
  });

  test("an input inside a submodule is checked against the submodule", () => {
    const f = fixture();
    const lib = path.join(f.root, "lib-src");
    fs.mkdirSync(path.join(lib, "img"), { recursive: true });
    fs.writeFileSync(path.join(lib, "img", "old.png"), PNG);
    gitIn(lib, "init", "-q");
    gitIn(lib, "add", ".");
    gitIn(lib, "commit", "-qm", "lib");
    gitIn(f.decks, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    fs.writeFileSync(f.deck, fs.readFileSync(f.deck, "utf-8").replace("(dot.png)", "(../lib/img/new.png)"));
    gitIn(f.decks, "add", ".");
    gitIn(f.decks, "commit", "-qm", "an image from the submodule");
    fs.writeFileSync(path.join(f.decks, "lib", "img", "new.png"), PNG);
    const r = build(f).record;
    const sub = r.repositories.lib;
    assert(sub && sub.dirty === true && sub.uncommitted.join() === "lib/img/new.png",
      "the submodule is dirty, naming the image: " + JSON.stringify(r.repositories));
    assert(sub.commit === gitIn(path.join(f.decks, "lib"), "rev-parse", "HEAD"), "at the submodule's commit");
    assert("lib/img/new.png" in r.assets.files, "and the image is hashed under the path the deck sees");
  });

  test("when git cannot answer, the record says unknown rather than no repository", () => {
    const f = fixture();
    const html = path.join(f.out, "deck.html");
    const run = spawnSyncNode([cli, f.deck, "-o", html], { ...process.env, PATH: "" });
    const r = readHtmlProvenance(fs.readFileSync(html, "utf-8"));
    assert(r.repository && r.repository.unknown === "git not found", "the deck's repository: " + JSON.stringify(r.repository));
    assert(r.sdoc.unknown === "git not found", "the engine's checkout: " + JSON.stringify(r.sdoc));
    assert(/repository +unknown \(git not found\)/.test(run.stdout), "printed as unknown: " + run.stdout);
    assert(/git could not say/.test(run.stderr), "with a warning");
  });

  test("a git location inherited from a hook does not change what is recorded", () => {
    const f = fixture();
    const html = path.join(f.out, "deck.html");
    spawnSyncNode([cli, f.deck, "-o", html], { ...process.env, GIT_DIR: path.join(f.decks, ".git"), GIT_WORK_TREE: f.decks });
    const r = readHtmlProvenance(fs.readFileSync(html, "utf-8"));
    const engineHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: path.join(__dirname, ".."), encoding: "utf-8" }).trim();
    assert(r.sdoc.commit === engineHead, `the engine's own commit ${engineHead}, not the deck's: ${r.sdoc.commit}`);
  });

  test("no path in the record is absolute: a theme outside any repository, a missing stylesheet reached through a link", () => {
    const f = fixture();
    const loose = path.join(f.root, "loose-theme");
    fs.mkdirSync(loose);
    fs.writeFileSync(path.join(loose, "theme.css"), "body {}\n");
    fs.symlinkSync(f.decks, path.join(f.root, "decks-link"), "dir");
    const html = path.join(f.out, "deck.html");
    spawnSyncNode([cli, f.deck, "-o", html, "--theme", loose,
      "--css", path.join(f.root, "decks-link", "talks", "gone.css")], { ...process.env, GIT_CEILING_DIRECTORIES: f.root });
    const r = readHtmlProvenance(fs.readFileSync(html, "utf-8"));
    assert(r.theme.path === "local:loose-theme", "a folder in no repository, by name: " + r.theme.path);
    assert(!("found" in r.theme), "and found");
    assert(r.stylesheets[1].path === "talks/gone.css" && r.stylesheets[1].sha256 === null,
      "the missing sheet, in the deck's repository: " + JSON.stringify(r.stylesheets[1]));
    const found = absolutePaths(r, f.root, os.homedir());
    assert(found.length === 0, "nothing absolute: " + found.join(", "));
  });

  test("a theme folder that is not there is recorded as not found", () => {
    const f = fixture();
    const { record, stdout } = build(f, "--theme", path.join(f.themes, "moved-away"));
    assert(record.theme.found === false && record.theme.path === "theme-repo:moved-away", JSON.stringify(record.theme));
    assert(/theme +theme-repo:moved-away {2}NOT FOUND/.test(stdout), "and printed so: " + stdout);
  });

  test("the same build typed in a different order records the same flags", () => {
    const f = fixture();
    const a = build(f, "--no-notes", "--fit", "cover", "--no-optional", "--with-optional").html;
    const b = build(f, "--with-optional", "--fit", "cover", "--no-notes").html;
    assert(a === b, "the same page");
    assert(readHtmlProvenance(a).flags.join(" ") === "--fit cover --with-optional --no-notes", readHtmlProvenance(a).flags.join(" "));
  });

  test("a PDF title with the word endobj in it does not stop the record going in", () => {
    const out = addPdfInfo(miniPdf({ title: "How endobj ends an object" }), { SdocProvenance: "x" });
    const info = readPdfInfo(out);
    assert(info.SdocProvenance === "x" && info.Title === "How endobj ends an object", JSON.stringify(info));
  });

  test("a theme's machine files and a link back up its tree are left out", () => {
    const dir = tempDir("sdoc-prov-tree-");
    fs.writeFileSync(path.join(dir, "theme.css"), "a");
    for (const junk of ["Thumbs.db", "desktop.ini", "theme.css~", ".DS_Store"]) fs.writeFileSync(path.join(dir, junk), "x");
    fs.mkdirSync(path.join(dir, "fonts"));
    fs.writeFileSync(path.join(dir, "fonts", "a.woff2"), "b");
    fs.symlinkSync(dir, path.join(dir, "fonts", "up"), "dir");
    const files = require("../src/provenance.js").hashTree(dir);
    assert(Object.keys(files).join() === "fonts/a.woff2,theme.css", Object.keys(files).join());
  });

  test("a page with no head is an error, not a page built without its record", () => {
    let message = "";
    try { stampHtml("<html><body></body></html>", { sdocProvenance: 1 }); } catch (e) { message = e.message; }
    assert(/no <head>/.test(message), message);
  });

  test("tools/provenance.js reads a .pptx whose properties another program laid out", () => {
    const { zip } = require("../src/zip.js");
    const dir = tempDir("sdoc-prov-pptx-");
    const value = encodeProvenance({ sdocProvenance: 1, deck: { path: "d.sdoc" } });
    const xml = `<?xml version="1.0"?>\n<Properties xmlns="x" xmlns:vt="y">\n  <property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="SdocProvenance">\n    <vt:lpwstr>${value}</vt:lpwstr>\n  </property>\n</Properties>`;
    fs.writeFileSync(path.join(dir, "d.pptx"), zip([{ name: "docProps/custom.xml", data: xml }]));
    assert(readProvenance(path.join(dir, "d.pptx")).deck.path === "d.sdoc", "read");
  });

}

console.log("\n--- Results: " + pass + " passed, " + fail + " failed ---");
if (fail > 0) process.exit(1);
