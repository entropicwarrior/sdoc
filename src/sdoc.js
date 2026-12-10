const SDOC_FORMAT_VERSION = "0.2";

const KNOWN_SCOPE_TYPES = [
  "schema", "example", "requirement", "specification", "definition",
  "note", "warning", "test", "task", "api", "config", "deprecated", "comment"
];

const COMMAND_HEADING = "#";
const COMMAND_SCOPE_OPEN = "{";
const COMMAND_SCOPE_CLOSE = "}";
const COMMAND_LIST_BULLET = "{[.]";
const COMMAND_LIST_NUMBER = "{[#]";
const COMMAND_TABLE = "{[table]";
const COMMAND_CITATIONS = "{[citations]";
const COMMAND_CODE_FENCE = "```";

const ESCAPABLE = new Set(["\\", "{", "}", "@", "[", "]", "(", ")", "*", "`", "#", "!", "~", "<", ">", "$", "+", "=", "-", "^", "?", "|"]);

let _katex = null;
let _katexLoaded = false;

function getKatex() {
  if (!_katexLoaded) {
    _katexLoaded = true;
    try {
      _katex = require(require("path").join(__dirname, "..", "vendor", "katex.min.js"));
    } catch { _katex = null; }
  }
  return _katex;
}

function renderKatex(latex, displayMode) {
  const katex = getKatex();
  if (katex) {
    return katex.renderToString(latex, { displayMode, throwOnError: false });
  }
  const cls = displayMode ? "sdoc-math-fallback sdoc-math-display-fallback" : "sdoc-math-fallback";
  return `<code class="${cls}">${escapeHtml(latex)}</code>`;
}

function isTableCommand(text) {
  return /^\{\[table(?:\s+[^\]]*?)?\]$/.test(text);
}

function isCitationsCommand(text) {
  return text === COMMAND_CITATIONS;
}

function parseTableOptions(text) {
  const match = text.match(/^\{\[table(?:\s+(.*))?\]$/);
  if (!match) return {};
  const flagStr = (match[1] || "").trim();
  const flags = flagStr ? flagStr.split(/\s+/) : [];
  const options = { borderless: false, headerless: false };
  for (const flag of flags) {
    if (flag === "borderless") options.borderless = true;
    else if (flag === "headerless") options.headerless = true;
    else if (flag === "auto") options.width = "auto";
    else if (/^\d+(?:\.\d+)?%$/.test(flag)) options.width = flag;
    else if (/^\d+px$/.test(flag)) options.width = flag;
    else if (flag === "center" || flag === "left" || flag === "right") options.align = flag;
  }
  return options;
}

// ── Column directive row (alignment + format) ──────────────────────────

function isDirectiveRow(cells) {
  if (cells.length === 0) return false;
  const pattern = /^([<>=])?\s*(\$(?:\.\d+)?|,(?:\.\d+)?|\.\d+|%(?:\.\d+)?)?$/;
  let hasDirective = false;
  for (const cell of cells) {
    const trimmed = cell.trim();
    if (trimmed === "") continue;
    if (trimmed.toLowerCase() === "copy") { hasDirective = true; continue; }
    if (!pattern.test(trimmed)) return false;
    hasDirective = true;
  }
  return hasDirective;
}

function parseFormatSpec(spec) {
  if (!spec) return null;
  if (spec.startsWith("$")) {
    const decimals = spec.includes(".") ? parseInt(spec.slice(spec.indexOf(".") + 1), 10) : 0;
    return { prefix: "$", thousands: true, decimals, percent: false };
  }
  if (spec.startsWith("%")) {
    const decimals = spec.includes(".") ? parseInt(spec.slice(spec.indexOf(".") + 1), 10) : -1;
    return { prefix: "", thousands: false, decimals, percent: true };
  }
  if (spec.startsWith(",")) {
    const decimals = spec.includes(".") ? parseInt(spec.slice(spec.indexOf(".") + 1), 10) : 0;
    return { prefix: "", thousands: true, decimals, percent: false };
  }
  if (spec.startsWith(".")) {
    const decimals = parseInt(spec.slice(1), 10);
    return { prefix: "", thousands: false, decimals, percent: false };
  }
  return null;
}

function parseDirectiveRow(cells) {
  const align = [];
  const format = [];
  const copy = [];
  let hasAlign = false;
  let hasFormat = false;
  let hasCopy = false;
  const fmtPattern = /(\$(?:\.\d+)?|,(?:\.\d+)?|\.\d+|%(?:\.\d+)?)$/;

  for (const cell of cells) {
    const trimmed = cell.trim();

    if (trimmed.toLowerCase() === "copy") {
      align.push(null);
      format.push(null);
      copy.push(true);
      hasCopy = true;
      continue;
    }

    const alignMatch = trimmed.match(/^([<>=])/);
    const fmtMatch = trimmed.match(fmtPattern);

    let a = null;
    if (alignMatch) {
      a = alignMatch[1] === "<" ? "left" : alignMatch[1] === ">" ? "right" : "center";
      hasAlign = true;
    }
    align.push(a);

    let f = null;
    if (fmtMatch) {
      f = parseFormatSpec(fmtMatch[1]);
      hasFormat = true;
    }
    format.push(f);
    copy.push(false);
  }

  return {
    align: hasAlign ? align : null,
    format: hasFormat ? format : null,
    copy: hasCopy ? copy : null,
  };
}

function formatNumber(value, spec) {
  if (spec.percent) {
    const pct = value * 100;
    if (spec.decimals < 0) {
      return (Number.isInteger(pct) ? pct.toString() : pct.toFixed(2).replace(/\.?0+$/, "")) + "%";
    }
    return pct.toFixed(spec.decimals) + "%";
  }

  const negative = value < 0;
  const absVal = Math.abs(value);
  let result;

  if (spec.decimals > 0) {
    result = absVal.toFixed(spec.decimals);
  } else {
    result = Math.round(absVal).toString();
  }

  if (spec.thousands) {
    const parts = result.split(".");
    parts[0] = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    result = parts.join(".");
  }

  return (negative ? "-" : "") + spec.prefix + result;
}

// ── End column directive row ────────────────────────────────────────────

class LineCursor {
  constructor(lines) {
    this.lines = lines;
    this.index = 0;
    this.errors = [];
  }

  eof() {
    return this.index >= this.lines.length;
  }

  current() {
    return this.lines[this.index] ?? "";
  }

  next() {
    this.index += 1;
  }

  error(message) {
    this.errors.push({ message, line: this.index + 1 });
  }
}

function parseSdoc(text) {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const cursor = new LineCursor(normalized.split("\n"));

  // Check for implicit root: first non-blank line is a heading, next non-blank is NOT a block opener
  const implicitRoot = detectImplicitRoot(cursor);
  if (implicitRoot) {
    const scopeStartLine = cursor.index + 1;
    const parsedHeading = parseHeading(cursor.current());
    cursor.next();
    const children = parseBlock(cursor, "normal");
    const rootNode = makeScopeNode(parsedHeading, children, true, scopeStartLine, cursor.index);
    return { nodes: [rootNode], errors: cursor.errors };
  }

  const nodes = parseBlock(cursor, "normal");
  return { nodes, errors: cursor.errors };
}

function detectImplicitRoot(cursor) {
  const saved = cursor.index;
  // Find first non-blank line
  while (!cursor.eof()) {
    const trimmed = cursor.current().trim();
    if (trimmed !== "") break;
    cursor.next();
  }
  if (cursor.eof()) { cursor.index = saved; return false; }

  const firstLine = cursor.current();
  const trimmedLeft = firstLine.replace(/^\s+/, "");
  if (!isHeadingLine(trimmedLeft)) { cursor.index = saved; return false; }

  // Check if heading has trailing opener (K&R style) — if so, it's explicit
  const stripped = stripHeadingToken(trimmedLeft);
  const trailing = extractTrailingOpener(stripped);
  if (trailing) { cursor.index = saved; return false; }

  // Peek at the next non-blank line after the heading
  const headingIndex = cursor.index;
  cursor.index = headingIndex + 1;
  while (!cursor.eof()) {
    const trimmed = cursor.current().trim();
    if (trimmed !== "") break;
    cursor.next();
  }

  let isImplicit = false;
  if (cursor.eof()) {
    // Heading followed by nothing — implicit root with no content
    isImplicit = true;
  } else {
    const nextTrimmed = cursor.current().replace(/^\s+/, "").trim();
    // If next non-blank is a block opener, it's explicit
    if (nextTrimmed === COMMAND_SCOPE_OPEN ||
        nextTrimmed === COMMAND_LIST_BULLET ||
        nextTrimmed === COMMAND_LIST_NUMBER ||
        isTableCommand(nextTrimmed) ||
        isCitationsCommand(nextTrimmed)) {
      isImplicit = false;
    } else if (tryParseInlineBlock(nextTrimmed) !== null) {
      isImplicit = false;
    } else {
      isImplicit = true;
    }
  }

  // Restore cursor to first non-blank (the heading line)
  cursor.index = headingIndex;
  if (!isImplicit) {
    cursor.index = saved;
  }
  return isImplicit;
}

// Signposts: reserved top-level scopes that describe the document itself
// rather than its subject. Each answers one question for one audience, and
// has a content model the validator enforces (validateSignposts):
//   "prose"       — paragraphs and lists only
//   "table"       — exactly one table with the given header, nothing else
//   "prose-table" — paragraphs and lists, then exactly one table, nothing after
// exportVisible says whether HTML/PDF export keeps the section by default.
// @about, @not-about, @related-resources and @editing-guide serve someone deciding
// whether to read or someone editing the file, so an exported copy sent to a
// reader drops them; @reading-guide serves exactly that reader, so it stays.
const SIGNPOSTS = {
  "about":         { id: "about",         title: "About",         exportVisible: false, model: "prose" },
  "not-about":     { id: "not-about",     title: "Not About",     exportVisible: false, model: "prose" },
  "related-resources": { id: "related-resources", title: "Related Resources", exportVisible: false, model: "table",       table: ["Resource", "Relation"] },
  "reading-guide": { id: "reading-guide", title: "Reading Guide", exportVisible: true,  model: "prose-table", table: ["Sections", "Note"] },
  "editing-guide": { id: "editing-guide", title: "Editing Guide", exportVisible: false, model: "prose" }
};
const SIGNPOST_IDS = Object.keys(SIGNPOSTS);
const EXPORT_HIDDEN_SIGNPOST_IDS = SIGNPOST_IDS.filter((id) => !SIGNPOSTS[id].exportVisible);
// Every reserved scope id: @meta (configuration, never rendered) plus the
// signposts. Each may be written in the bare form `@id { ... }`.
const RESERVED_SCOPE_IDS = new Set(["meta", ...SIGNPOST_IDS]);
const BARE_DIRECTIVES = RESERVED_SCOPE_IDS;
// The conventional order of the reserved level: @meta, then the signposts in
// SIGNPOSTS order, then the body. validateSignposts warns when it is not
// followed, and fixSignpostOrder restores it.
const RESERVED_ORDER = ["meta", ...SIGNPOST_IDS];

// The SIGNPOSTS entry for a scope, matched case-insensitively, or null.
function getSignpost(scope) {
  if (!scope || scope.type !== "scope" || !scope.id) return null;
  return SIGNPOSTS[scope.id.toLowerCase()] || null;
}

function parseBareDirective(trimmed) {
  // Match a reserved bare directive: @meta, @about, @meta {, @about {, ...
  if (!trimmed.startsWith("@")) return null;
  const withoutAt = trimmed.slice(1);
  // Check for "@directive {" (K&R style)
  const spaceIdx = withoutAt.indexOf(" ");
  if (spaceIdx === -1) {
    // Bare "@directive" with no trailing brace — only valid if next line is "{"
    return BARE_DIRECTIVES.has(withoutAt) ? { id: withoutAt, hasOpenBrace: false } : null;
  }
  const name = withoutAt.slice(0, spaceIdx);
  const rest = withoutAt.slice(spaceIdx).trim();
  if (!BARE_DIRECTIVES.has(name)) return null;
  if (rest === COMMAND_SCOPE_OPEN) return { id: name, hasOpenBrace: true };
  return null;
}

function parseBareScope(cursor, directive) {
  const scopeStartLine = cursor.index + 1;
  cursor.next();

  if (directive.hasOpenBrace) {
    // Brace was on the same line — parse contents until closing }
    const children = parseBlock(cursor, "normal", scopeStartLine);
    return { type: "scope", title: "", id: directive.id, children, hasHeading: false, lineStart: scopeStartLine, lineEnd: cursor.index };
  }

  // Brace should be on the next non-blank line
  const saved = cursor.index;
  while (!cursor.eof() && cursor.current().trim() === "") {
    cursor.next();
  }
  if (!cursor.eof() && cursor.current().trim() === COMMAND_SCOPE_OPEN) {
    cursor.next();
    const children = parseBlock(cursor, "normal", scopeStartLine);
    return { type: "scope", title: "", id: directive.id, children, hasHeading: false, lineStart: scopeStartLine, lineEnd: cursor.index };
  }

  // No opening brace found — treat as braceless scope (content until next heading, }, or EOF)
  cursor.index = saved;
  const children = parseBracelessBlock(cursor);
  return { type: "scope", title: "", id: directive.id, children, hasHeading: false, lineStart: scopeStartLine, lineEnd: cursor.index };
}

// `openLine` is the line the opening brace sat on, for a block a brace opened;
// null for the document itself, which ends at EOF by definition.
//
// A block that opened with a brace and reached EOF without its closing one
// used to end silently, and silence is the worst answer available here: the
// scopes that follow are parsed as children of the unclosed one, so the
// document still reports as clean while its tree is wrong. That is the failure
// R1 exists to prevent — structure inferred rather than stated — and no check
// downstream can see it, because every check reads the tree.
function parseBlock(cursor, kind, openLine = null) {
  const nodes = [];
  let paragraphLines = [];
  let paragraphStartLine = 0;
  let closed = false;

  const flushParagraph = () => {
    if (!paragraphLines.length) {
      return;
    }
    const text = paragraphLines.join(" ").trim();
    if (text) {
      nodes.push({ type: "paragraph", text, lineStart: paragraphStartLine, lineEnd: cursor.index });
    }
    paragraphLines = [];
  };

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmedLeft = line.replace(/^\s+/, "");
    const trimmed = trimmedLeft.trim();

    if (trimmed === "") {
      flushParagraph();
      cursor.next();
      continue;
    }

    // Line comments — skip, don't flush paragraph (invisible to AST)
    if (trimmedLeft.startsWith("//")) {
      cursor.next();
      continue;
    }

    if (trimmed === COMMAND_SCOPE_CLOSE) {
      flushParagraph();
      cursor.next();
      closed = true;
      break;
    }

    if (trimmed === ",") {
      flushParagraph();
      cursor.next();
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushParagraph();
      const hrLine = cursor.index + 1;
      nodes.push({ type: "hr", lineStart: hrLine, lineEnd: hrLine });
      cursor.next();
      continue;
    }

    if (isBlockquoteLine(trimmedLeft)) {
      flushParagraph();
      nodes.push(parseBlockquote(cursor));
      continue;
    }

    if (isFenceStart(trimmedLeft)) {
      flushParagraph();
      nodes.push(parseCodeBlock(cursor));
      continue;
    }

    const implicitListInfo = getListItemInfo(trimmedLeft);
    if (implicitListInfo && kind === "normal") {
      flushParagraph();
      nodes.push(parseImplicitListBlock(cursor, implicitListInfo.type));
      continue;
    }

    const bareDirective = parseBareDirective(trimmed);
    if (bareDirective) {
      flushParagraph();
      nodes.push(parseBareScope(cursor, bareDirective));
      continue;
    }

    if (isHeadingLine(trimmedLeft)) {
      flushParagraph();
      nodes.push(parseScope(cursor));
      continue;
    }

    if (trimmed === COMMAND_LIST_BULLET || trimmed === COMMAND_LIST_NUMBER) {
      flushParagraph();
      nodes.push(parseListBlock(cursor, trimmed === COMMAND_LIST_BULLET ? "bullet" : "number"));
      continue;
    }

    if (isTableCommand(trimmed)) {
      flushParagraph();
      nodes.push(parseTableBlock(cursor));
      continue;
    }

    if (isCitationsCommand(trimmed)) {
      flushParagraph();
      nodes.push(parseCitationsBlock(cursor));
      continue;
    }

    if (trimmed === COMMAND_SCOPE_OPEN) {
      flushParagraph();
      const scopeStartLine = cursor.index + 1;
      cursor.next();
      const children = parseBlock(cursor, "normal", scopeStartLine);
      nodes.push({ type: "scope", title: "", id: undefined, children, hasHeading: false, lineStart: scopeStartLine, lineEnd: cursor.index });
      continue;
    }

    if (kind === "list") {
      flushParagraph();
      cursor.error("Only scoped list items are allowed inside list blocks.");
      cursor.next();
      continue;
    }

    if (!paragraphLines.length) {
      paragraphStartLine = cursor.index + 1;
    }
    paragraphLines.push(trimmedLeft.trim());
    cursor.next();
  }

  flushParagraph();
  if (openLine !== null && !closed) {
    cursor.errors.push({
      message: `scope opened at line ${openLine} is never closed; add the matching "}"`,
      line: openLine,
    });
  }
  return nodes;
}

function extractTrailingOpener(text) {
  const trimmed = text.trimEnd();
  // Don't match if the line also ends with } (inline block like "{ content }")
  if (trimmed.endsWith(COMMAND_SCOPE_CLOSE)) {
    return null;
  }
  // Check for table command with optional flags: {[table ...]}
  const tableMatch = trimmed.match(/\{\[table(?:\s+[^\]]*?)?\]$/);
  if (tableMatch) {
    const pos = tableMatch.index;
    if (!(pos > 0 && trimmed[pos - 1] === "\\")) {
      return { text: trimmed.slice(0, pos).trimEnd(), opener: tableMatch[0] };
    }
  }
  // Check for citations command: {[citations]
  if (trimmed.endsWith(COMMAND_CITATIONS)) {
    const pos = trimmed.length - COMMAND_CITATIONS.length;
    if (!(pos > 0 && trimmed[pos - 1] === "\\")) {
      return { text: trimmed.slice(0, pos).trimEnd(), opener: COMMAND_CITATIONS };
    }
  }
  // Check other openers
  const openers = [COMMAND_LIST_NUMBER, COMMAND_LIST_BULLET, COMMAND_SCOPE_OPEN];
  for (const opener of openers) {
    if (trimmed.endsWith(opener)) {
      const pos = trimmed.length - opener.length;
      // Don't match escaped braces
      if (pos > 0 && trimmed[pos - 1] === "\\") {
        continue;
      }
      return { text: trimmed.slice(0, pos).trimEnd(), opener };
    }
  }
  return null;
}

function makeScopeNode(parsedHeading, children, hasHeading, lineStart, lineEnd, extra) {
  const node = {
    type: "scope",
    title: parsedHeading.title,
    id: parsedHeading.id,
    children,
    hasHeading,
    lineStart,
    lineEnd
  };
  if (parsedHeading.scopeType) node.scopeType = parsedHeading.scopeType;
  if (extra) Object.assign(node, extra);
  return node;
}

function parseScope(cursor) {
  const scopeStartLine = cursor.index + 1;
  const headingLine = cursor.current();
  cursor.next();

  const trimmedLeft = headingLine.replace(/^\s+/, "");
  const stripped = stripHeadingToken(trimmedLeft);
  const trailing = extractTrailingOpener(stripped);

  if (trailing) {
    const parsedHeading = parseHeadingText(trailing.text);
    let children;
    if (trailing.opener === COMMAND_LIST_BULLET || trailing.opener === COMMAND_LIST_NUMBER) {
      const listBody = parseListBody(cursor, trailing.opener === COMMAND_LIST_BULLET ? "bullet" : "number");
      children = [listBody];
    } else if (isTableCommand(trailing.opener)) {
      const tableOpts = parseTableOptions(trailing.opener);
      children = [parseTableBody(cursor, scopeStartLine, tableOpts)];
    } else if (isCitationsCommand(trailing.opener)) {
      children = [parseCitationsBody(cursor, scopeStartLine)];
    } else {
      children = parseBlock(cursor, "normal", scopeStartLine);
    }
    return makeScopeNode(parsedHeading, children, true, scopeStartLine, cursor.index);
  }

  const parsedHeading = parseHeading(headingLine);
  const blockResult = parseScopeBlock(cursor);

  if (blockResult.blockType === "braceless") {
    const children = parseBracelessBlock(cursor);
    return makeScopeNode(parsedHeading, children, true, scopeStartLine, cursor.index);
  }

  if (blockResult.blockType === "list") {
    return makeScopeNode(parsedHeading, [blockResult.children], true, scopeStartLine, cursor.index);
  }

  return makeScopeNode(parsedHeading, blockResult.children, true, scopeStartLine, cursor.index);
}

// The marker characters of the inline braces: {+positive+}, {=neutral=},
// {^note^}, {?caution?}, {!warning!}, {-negative-} and {~highlight~}.
const INLINE_MARK_CHARS = new Set(["+", "=", "^", "?", "!", "-", "~"]);

// Where an inline construct written with braces ends, if one starts at `i`:
// a marker or a copy span ({copy}text{/copy}). Returns the index after it, or
// -1. It finds the close as parseInline does, at the first unescaped one. It
// knows nothing of code spans or emphasis, which parseInline reads first, so a
// line that mixes them can count as a span what parseInline reads otherwise;
// such a line printed its braces before this was added, too.
function inlineBraceSpanEnd(text, i) {
  if (text.startsWith("{copy}", i)) {
    const end = findUnescaped(text, i + 6, "{/copy}");
    return end === -1 ? -1 : end + 7;
  }
  const mc = text[i + 1];
  if (INLINE_MARK_CHARS.has(mc)) {
    const end = findUnescaped(text, i + 2, mc + "}");
    return end === -1 ? -1 : end + 2;
  }
  return -1;
}

function tryParseInlineBlock(trimmed) {
  // Check if line matches pattern { ... }
  if (!trimmed.startsWith(COMMAND_SCOPE_OPEN) || !trimmed.endsWith(COMMAND_SCOPE_CLOSE)) {
    return null;
  }

  // A line that is one marker or copy span from end to end, `{!careful!}`, is
  // that span: its outer braces are the marker's own. Read as an inline block
  // it printed `!careful!` with no mark, and with a span nested inside it, it
  // took the line out of the paragraph it belonged to.
  if (inlineBraceSpanEnd(trimmed, 0) === trimmed.length) {
    return null;
  }

  // Extract content between { and }
  const content = trimmed.slice(1, -1).trim();

  // Check for nested braces - if there are any unescaped { or }, this isn't a simple inline block.
  // Braces that belong to an inline marker or copy span are content, not
  // structure: without this, `{ Holding at {+nominal+} }` became a paragraph
  // showing its own braces.
  let depth = 0;
  let i = 0;
  while (i < content.length) {
    if (content[i] === "\\" && i + 1 < content.length && ESCAPABLE.has(content[i + 1])) {
      i += 2;
      continue;
    }
    if (content[i] === "{") {
      const end = inlineBraceSpanEnd(content, i);
      if (end !== -1) {
        i = end;
        continue;
      }
    }
    if (content[i] === "{" || content[i] === "}") {
      depth++;
    }
    i++;
  }

  // If we have nested braces, this isn't a simple inline block
  if (depth > 0) {
    return null;
  }

  // Return the content as text
  return content;
}

function parseBracelessBlock(cursor) {
  const nodes = [];
  let paragraphLines = [];
  let paragraphStartLine = 0;

  const flushParagraph = () => {
    if (!paragraphLines.length) return;
    const text = paragraphLines.join(" ").trim();
    if (text) {
      nodes.push({ type: "paragraph", text, lineStart: paragraphStartLine, lineEnd: cursor.index });
    }
    paragraphLines = [];
  };

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmedLeft = line.replace(/^\s+/, "");
    const trimmed = trimmedLeft.trim();

    if (trimmed === "") {
      flushParagraph();
      cursor.next();
      continue;
    }

    // Stop on } — parent owns it, don't advance
    if (trimmed === COMMAND_SCOPE_CLOSE) {
      flushParagraph();
      break;
    }

    // Stop on # heading — becomes sibling, don't advance
    if (isHeadingLine(trimmedLeft)) {
      flushParagraph();
      break;
    }

    // Stop on a reserved bare directive (@meta, @about, ...) — becomes sibling, don't advance
    if (parseBareDirective(trimmed)) {
      flushParagraph();
      break;
    }

    // Line comments — skip, don't flush paragraph
    if (trimmedLeft.startsWith("//")) {
      cursor.next();
      continue;
    }

    if (trimmed === ",") {
      flushParagraph();
      cursor.next();
      continue;
    }

    if (isHorizontalRule(trimmed)) {
      flushParagraph();
      const hrLine = cursor.index + 1;
      nodes.push({ type: "hr", lineStart: hrLine, lineEnd: hrLine });
      cursor.next();
      continue;
    }

    if (isBlockquoteLine(trimmedLeft)) {
      flushParagraph();
      nodes.push(parseBlockquote(cursor));
      continue;
    }

    if (isFenceStart(trimmedLeft)) {
      flushParagraph();
      nodes.push(parseCodeBlock(cursor));
      continue;
    }

    const implicitListInfo = getListItemInfo(trimmedLeft);
    if (implicitListInfo) {
      flushParagraph();
      nodes.push(parseImplicitListBlock(cursor, implicitListInfo.type));
      continue;
    }

    // Headingless scopes { ... }
    if (trimmed === COMMAND_SCOPE_OPEN) {
      flushParagraph();
      const scopeStartLine = cursor.index + 1;
      cursor.next();
      const children = parseBlock(cursor, "normal", scopeStartLine);
      nodes.push({ type: "scope", title: "", id: undefined, children, hasHeading: false, lineStart: scopeStartLine, lineEnd: cursor.index });
      continue;
    }

    if (trimmed === COMMAND_LIST_BULLET || trimmed === COMMAND_LIST_NUMBER) {
      flushParagraph();
      nodes.push(parseListBlock(cursor, trimmed === COMMAND_LIST_BULLET ? "bullet" : "number"));
      continue;
    }

    if (isTableCommand(trimmed)) {
      flushParagraph();
      nodes.push(parseTableBlock(cursor));
      continue;
    }

    if (isCitationsCommand(trimmed)) {
      flushParagraph();
      nodes.push(parseCitationsBlock(cursor));
      continue;
    }

    if (!paragraphLines.length) {
      paragraphStartLine = cursor.index + 1;
    }
    paragraphLines.push(trimmedLeft.trim());
    cursor.next();
  }

  flushParagraph();
  return nodes;
}

function parseScopeBlock(cursor) {
  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmed = line.replace(/^\s+/, "").trim();

    if (trimmed === "") {
      cursor.next();
      continue;
    }

    // Try to parse as inline block: { content }
    const inlineContent = tryParseInlineBlock(trimmed);
    if (inlineContent !== null) {
      const inlineLine = cursor.index + 1;
      cursor.next();
      if (inlineContent === "") {
        return { blockType: "normal", children: [] };
      }
      return { blockType: "normal", children: [{ type: "paragraph", text: inlineContent, lineStart: inlineLine, lineEnd: inlineLine }] };
    }

    if (trimmed === COMMAND_SCOPE_OPEN) {
      const braceLine = cursor.index;
      cursor.next();
      return { blockType: "normal", children: parseBlock(cursor, "normal", braceLine) };
    }

    if (trimmed === COMMAND_LIST_BULLET || trimmed === COMMAND_LIST_NUMBER) {
      cursor.next();
      return {
        blockType: "list",
        children: parseListBody(cursor, trimmed === COMMAND_LIST_BULLET ? "bullet" : "number")
      };
    }

    if (isTableCommand(trimmed)) {
      return { blockType: "normal", children: [parseTableBlock(cursor)] };
    }

    if (isCitationsCommand(trimmed)) {
      return { blockType: "normal", children: [parseCitationsBlock(cursor)] };
    }

    // No block opener found — braceless scope
    return { blockType: "braceless" };
  }

  // EOF after heading — braceless scope with no content
  return { blockType: "braceless" };
}

function parseListBlock(cursor, listType) {
  cursor.next();
  return parseListBody(cursor, listType);
}

function parseListBody(cursor, listType) {
  const listStartLine = cursor.index + 1;
  const items = [];

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmedLeft = line.replace(/^\s+/, "");
    const trimmed = trimmedLeft.trim();

    if (trimmed === "") {
      cursor.next();
      continue;
    }

    if (trimmed === COMMAND_SCOPE_CLOSE) {
      cursor.next();
      break;
    }

    if (trimmed === ",") {
      cursor.next();
      continue;
    }

    if (isHeadingLine(trimmedLeft)) {
      items.push(parseScope(cursor));
      continue;
    }

    const itemInfo = getListItemInfo(trimmedLeft);
    if (itemInfo) {
      items.push(parseListItemLine(cursor, itemInfo, true));
      continue;
    }

    if (trimmed === COMMAND_SCOPE_OPEN) {
      items.push(parseAnonymousListItem(cursor));
      continue;
    }

    cursor.error("Orphaned text in list block (no preceding list item).");
    cursor.next();
  }

  return { type: "list", listType, items, lineStart: listStartLine, lineEnd: cursor.index };
}

function parseAnonymousListItem(cursor) {
  const itemStartLine = cursor.index + 1;
  const line = cursor.current();
  const trimmed = line.replace(/^\s+/, "").trim();
  if (trimmed !== COMMAND_SCOPE_OPEN) {
    cursor.error("Expected '{' to start an anonymous list item.");
    cursor.next();
    return { type: "scope", title: "", id: undefined, children: [], hasHeading: false, lineStart: itemStartLine, lineEnd: cursor.index };
  }

  cursor.next();
  const children = parseBlock(cursor, "normal", itemStartLine);
  return { type: "scope", title: "", id: undefined, children, hasHeading: false, lineStart: itemStartLine, lineEnd: cursor.index };
}

function getListItemInfo(line) {
  const trimmedLeft = line.replace(/^\s+/, "");
  if (trimmedLeft.startsWith("- ")) {
    return { type: "bullet", text: trimmedLeft.slice(1).trim() };
  }
  const numberedMatch = trimmedLeft.match(/^(\d+)[.)]\s+(.*)$/);
  if (numberedMatch) {
    return { type: "number", text: numberedMatch[2] };
  }
  return null;
}

function isListContinuationLine(trimmedLeft) {
  const trimmed = trimmedLeft.trim();
  if (trimmed === "") return false;
  if (trimmed === COMMAND_SCOPE_CLOSE) return false;
  if (trimmed === COMMAND_SCOPE_OPEN) return false;
  if (trimmed === COMMAND_LIST_BULLET) return false;
  if (trimmed === COMMAND_LIST_NUMBER) return false;
  if (isTableCommand(trimmed)) return false;
  if (isCitationsCommand(trimmed)) return false;
  if (trimmed === ",") return false;
  if (isHeadingLine(trimmedLeft)) return false;
  if (isBlockquoteLine(trimmedLeft)) return false;
  if (isFenceStart(trimmedLeft)) return false;
  if (isHorizontalRule(trimmed)) return false;
  if (getListItemInfo(trimmedLeft)) return false;
  if (tryParseInlineBlock(trimmed) !== null) return false;
  return true;
}

function parseListItemLine(cursor, info, allowContinuation = false) {
  const itemStartLine = cursor.index + 1;
  const raw = info.text;
  const task = parseTaskPrefix(raw);
  const textForOpener = task ? task.text : raw;
  const trailing = extractTrailingOpener(textForOpener);

  const listExtra = { shorthand: true };
  if (task) listExtra.task = { checked: task.checked };

  if (trailing) {
    const parsed = parseHeadingText(trailing.text);
    cursor.next();

    let children;
    if (trailing.opener === COMMAND_LIST_BULLET || trailing.opener === COMMAND_LIST_NUMBER) {
      const listBody = parseListBody(cursor, trailing.opener === COMMAND_LIST_BULLET ? "bullet" : "number");
      children = [listBody];
    } else if (isTableCommand(trailing.opener)) {
      const tableOpts = parseTableOptions(trailing.opener);
      children = [parseTableBody(cursor, itemStartLine, tableOpts)];
    } else if (isCitationsCommand(trailing.opener)) {
      children = [parseCitationsBody(cursor, itemStartLine)];
    } else {
      children = parseBlock(cursor, "normal", itemStartLine);
    }

    return makeScopeNode(parsed, children, true, itemStartLine, cursor.index, listExtra);
  }

  cursor.next();

  // Collect continuation lines in explicit list blocks
  let fullText = task ? task.text : raw;
  if (allowContinuation) {
    while (!cursor.eof()) {
      const nextLine = cursor.current();
      const nextTrimmedLeft = nextLine.replace(/^\s+/, "");
      if (!isListContinuationLine(nextTrimmedLeft)) break;
      fullText += " " + nextTrimmedLeft.trim();
      cursor.next();
    }
  }

  const parsed = parseHeadingText(fullText);

  const block = parseOptionalBlock(cursor);
  if (!block) {
    return makeScopeNode(parsed, [], true, itemStartLine, cursor.index, listExtra);
  }

  if (block.blockType === "list") {
    return makeScopeNode(parsed, [block.children], true, itemStartLine, cursor.index, listExtra);
  }

  return makeScopeNode(parsed, block.children, true, itemStartLine, cursor.index, listExtra);
}

function parseImplicitListBlock(cursor, listType) {
  const listStartLine = cursor.index + 1;
  const items = [];
  while (!cursor.eof()) {
    const line = cursor.current();
    const info = getListItemInfo(line);
    if (!info) {
      break;
    }
    if (info.type !== listType) {
      break;
    }
    items.push(parseListItemLine(cursor, info));
  }
  return { type: "list", listType, items, lineStart: listStartLine, lineEnd: cursor.index };
}

function parseTableBlock(cursor) {
  const tableStartLine = cursor.index + 1;
  const options = parseTableOptions(cursor.current().trim());
  cursor.next();
  return parseTableBody(cursor, tableStartLine, options);
}

function parseTableBody(cursor, tableStartLine, options) {
  options = options || {};
  const rows = [];
  // The 1-based source line of each entry in `rows`, so a consumer can cite a
  // row by line (the extractors, validation findings, the Python binding).
  const lines = [];

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmed = line.replace(/^\s+/, "").trim();

    if (trimmed === "") {
      cursor.next();
      continue;
    }

    if (trimmed === COMMAND_SCOPE_CLOSE) {
      cursor.next();
      break;
    }

    const cells = trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
    rows.push(cells);
    lines.push(cursor.index + 1);
    cursor.next();
  }

  // Detect column directive row (alignment / formatting)
  // For headerless tables: check rows[0]; for normal tables: check rows[1] (after header)
  const directiveIndex = options.headerless ? 0 : 1;
  let columnAlign = null;
  let columnFormat = null;
  let columnCopy = null;
  if (rows.length > directiveIndex && isDirectiveRow(rows[directiveIndex])) {
    const directives = parseDirectiveRow(rows[directiveIndex]);
    columnAlign = directives.align;
    columnFormat = directives.format;
    columnCopy = directives.copy;
    rows.splice(directiveIndex, 1);
    lines.splice(directiveIndex, 1);
  }

  const hasOptions = options.borderless || options.headerless || options.width || options.align;

  let tableNode;
  if (options.headerless) {
    tableNode = { type: "table", headers: [], rows, rowLines: lines, lineStart: tableStartLine, lineEnd: cursor.index };
  } else {
    const headers = rows.length > 0 ? rows[0] : [];
    const body = rows.slice(1);
    tableNode = { type: "table", headers, rows: body, rowLines: lines.slice(1), lineStart: tableStartLine, lineEnd: cursor.index };
  }
  if (hasOptions) tableNode.options = options;
  if (columnAlign) tableNode.columnAlign = columnAlign;
  if (columnFormat) tableNode.columnFormat = columnFormat;
  if (columnCopy) tableNode.columnCopy = columnCopy;
  return tableNode;
}

function parseCitationsBlock(cursor) {
  const startLine = cursor.index + 1;
  cursor.next();
  return parseCitationsBody(cursor, startLine);
}

function parseCitationsBody(cursor, startLine) {
  const entries = [];

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmedLeft = line.replace(/^\s+/, "");
    const trimmed = trimmedLeft.trim();

    if (trimmed === "") {
      cursor.next();
      continue;
    }

    if (trimmed === COMMAND_SCOPE_CLOSE) {
      cursor.next();
      break;
    }

    // Citation items: - @key free-form text
    const citationMatch = trimmed.match(/^-\s+@([A-Za-z_][A-Za-z0-9_-]*)\s+([\s\S]*)$/);
    if (citationMatch) {
      const entryStartLine = cursor.index + 1;
      const key = citationMatch[1];
      let text = citationMatch[2].trim();
      cursor.next();

      // Collect continuation lines (indented text not starting with - @key or })
      while (!cursor.eof()) {
        const nextLine = cursor.current();
        const nextTrimmedLeft = nextLine.replace(/^\s+/, "");
        const nextTrimmed = nextTrimmedLeft.trim();

        if (nextTrimmed === "") break;
        if (nextTrimmed === COMMAND_SCOPE_CLOSE) break;
        if (/^-\s+@[A-Za-z_]/.test(nextTrimmed)) break;

        text += " " + nextTrimmed;
        cursor.next();
      }

      entries.push({ key, text, lineStart: entryStartLine, lineEnd: cursor.index });
      continue;
    }

    cursor.error("Invalid citation entry (expected '- @key text').");
    cursor.next();
  }

  return { type: "citations", entries, lineStart: startLine, lineEnd: cursor.index };
}

function parseOptionalBlock(cursor) {
  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmed = line.replace(/^\s+/, "").trim();

    if (trimmed === "") {
      cursor.next();
      continue;
    }

    // Try to parse as inline block: { content }
    const inlineContent = tryParseInlineBlock(trimmed);
    if (inlineContent !== null) {
      const inlineLine = cursor.index + 1;
      cursor.next();
      if (inlineContent === "") {
        return { blockType: "normal", children: [] };
      }
      return { blockType: "normal", children: [{ type: "paragraph", text: inlineContent, lineStart: inlineLine, lineEnd: inlineLine }] };
    }

    if (trimmed === COMMAND_SCOPE_OPEN) {
      const braceLine = cursor.index;
      cursor.next();
      return { blockType: "normal", children: parseBlock(cursor, "normal", braceLine) };
    }

    if (trimmed === COMMAND_LIST_BULLET || trimmed === COMMAND_LIST_NUMBER) {
      cursor.next();
      return {
        blockType: "list",
        children: parseListBody(cursor, trimmed === COMMAND_LIST_BULLET ? "bullet" : "number")
      };
    }

    if (isTableCommand(trimmed)) {
      return { blockType: "normal", children: [parseTableBlock(cursor)] };
    }

    return null;
  }

  return null;
}

function parseTaskPrefix(raw) {
  const match = raw.match(/^\[( |x|X)\]\s*(.*)$/);
  if (!match) {
    return null;
  }
  return { checked: match[1].toLowerCase() === "x", text: match[2] };
}

function parseFenceMetadata(meta) {
  if (!meta) return {};
  const tokens = meta.split(/\s+/).filter(Boolean);
  let lang, src, lines, data = false;
  for (const token of tokens) {
    if (token.startsWith("src:")) {
      src = token.slice(4);
    } else if (token.startsWith("lines:")) {
      const range = token.slice(6);
      const match = range.match(/^(\d+)-(\d+)$/);
      if (match) {
        lines = { start: parseInt(match[1], 10), end: parseInt(match[2], 10) };
      }
    } else if (token === ":data") {
      data = true;
    } else if (!lang) {
      lang = token;
    }
  }
  return { lang, src, lines, data };
}

function parseCodeBlock(cursor) {
  const codeStartLine = cursor.index + 1;
  const line = cursor.current();
  const trimmedLeft = line.replace(/^\s+/, "");
  const fenceMatch = trimmedLeft.match(/^(`{3,})/);
  const fenceLen = fenceMatch ? fenceMatch[1].length : 3;
  const metaStr = trimmedLeft.slice(fenceLen).trim();
  const fenceMeta = parseFenceMetadata(metaStr);
  const lang = fenceMeta.lang || undefined;
  // Indentation of the opening fence — strip this much from content lines.
  const fenceIndent = line.length - trimmedLeft.length;
  cursor.next();

  const contentLines = [];

  function buildCodeNode() {
    const node = { type: "code", lang, text: stripIndent(contentLines, fenceIndent), lineStart: codeStartLine, lineEnd: cursor.index };
    if (fenceMeta.src) node.src = fenceMeta.src;
    if (fenceMeta.lines) node.lines = fenceMeta.lines;
    if (fenceMeta.data) {
      node.dataFlag = true;
      if (lang === "json" && !node.src) {
        try {
          node.data = JSON.parse(node.text);
        } catch {
          cursor.error("Invalid JSON in :data code block.");
        }
      }
    }
    return node;
  }

  while (!cursor.eof()) {
    const nextLine = cursor.current();
    const nextTrimmed = nextLine.replace(/^\s+/, "");
    const closeMatch = nextTrimmed.match(/^(`{3,})\s*$/);
    if (closeMatch && closeMatch[1].length >= fenceLen) {
      cursor.next();
      return buildCodeNode();
    }
    contentLines.push(nextLine);
    cursor.next();
  }

  cursor.error("Unterminated code fence.");
  return buildCodeNode();
}

/**
 * Strip up to `indent` leading whitespace characters from each line.
 * Preserves any extra indentation beyond the baseline.
 */
function stripIndent(lines, indent) {
  const re = new RegExp(`^\\s{0,${indent}}`);
  return lines.map((l) => l.replace(re, "")).join("\n");
}

function parseBlockquote(cursor) {
  const bqStartLine = cursor.index + 1;
  const paragraphs = [];
  let paragraphLines = [];

  const flushParagraph = () => {
    if (!paragraphLines.length) {
      return;
    }
    const text = paragraphLines.join(" ").trim();
    if (text) {
      paragraphs.push(text);
    }
    paragraphLines = [];
  };

  while (!cursor.eof()) {
    const line = cursor.current();
    const trimmedLeft = line.replace(/^\s+/, "");
    if (!isBlockquoteLine(trimmedLeft)) {
      break;
    }
    let content = trimmedLeft.slice(1);
    if (content.startsWith(" ")) {
      content = content.slice(1);
    }
    if (content.trim() === "") {
      flushParagraph();
      cursor.next();
      continue;
    }
    paragraphLines.push(content.trim());
    cursor.next();
  }

  flushParagraph();
  return { type: "blockquote", paragraphs, lineStart: bqStartLine, lineEnd: cursor.index };
}

function parseHeading(line) {
  const trimmedLeft = line.replace(/^\s+/, "");
  const raw = stripHeadingToken(trimmedLeft);
  const result = parseHeadingText(raw);
  return result;
}

function parseHeadingText(raw) {
  const split = splitTrailingId(raw);
  const result = { title: split.text.trimEnd(), id: split.id ? split.id.slice(1) : undefined };
  if (split.scopeType) result.scopeType = split.scopeType;
  return result;
}

function stripHeadingToken(line) {
  let i = 0;
  while (i < line.length && line[i] === "#") {
    i += 1;
  }
  return line.slice(i).trim();
}

function splitTrailingId(raw) {
  let id = undefined;
  let scopeType = undefined;
  let remaining = raw;

  // Make up to two passes to extract trailing @id and :type in any order
  for (let pass = 0; pass < 2; pass++) {
    let i = remaining.length - 1;
    while (i >= 0 && /\s/.test(remaining[i])) {
      i -= 1;
    }
    if (i < 0) break;

    const end = i;
    while (i >= 0 && isIdentChar(remaining[i])) {
      i -= 1;
    }
    if (i < 0 || end === i) break;

    if (remaining[i] === "@" && !id && isIdentStart(remaining[i + 1])) {
      if (!isEscaped(remaining, i)) {
        if (i === 0 || /\s/.test(remaining[i - 1])) {
          id = remaining.slice(i, end + 1);
          remaining = remaining.slice(0, i).trimEnd();
          continue;
        }
      }
    }

    if (remaining[i] === ":" && !scopeType && isIdentStart(remaining[i + 1])) {
      if (i === 0 || /\s/.test(remaining[i - 1])) {
        scopeType = remaining.slice(i + 1, end + 1);
        remaining = remaining.slice(0, i).trimEnd();
        continue;
      }
    }

    break;
  }

  const result = { text: remaining };
  if (id) result.id = id;
  if (scopeType) result.scopeType = scopeType;
  return result;
}

function isHeadingLine(line) {
  const trimmedLeft = line.replace(/^\s+/, "");
  if (trimmedLeft.startsWith("\\#")) {
    return false;
  }
  return trimmedLeft.startsWith(COMMAND_HEADING);
}

function isBlockquoteLine(line) {
  const trimmedLeft = line.replace(/^\s+/, "");
  if (trimmedLeft.startsWith("\\>")) {
    return false;
  }
  return trimmedLeft.startsWith(">");
}

function isHorizontalRule(trimmed) {
  const compact = trimmed.replace(/\s+/g, "");
  if (compact.length < 3) {
    return false;
  }
  if (!/^[-*_]+$/.test(compact)) {
    return false;
  }
  const char = compact[0];
  for (let i = 1; i < compact.length; i += 1) {
    if (compact[i] !== char) {
      return false;
    }
  }
  return true;
}

function isFenceStart(line) {
  const trimmedLeft = line.replace(/^\s+/, "");
  return trimmedLeft.startsWith(COMMAND_CODE_FENCE);
}

function isIdentStart(ch) {
  return /[A-Za-z_]/.test(ch);
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_-]/.test(ch);
}

function isEscaped(text, index) {
  let count = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (text[i] === "\\") {
      count += 1;
    } else {
      break;
    }
  }
  return count % 2 === 1;
}

function parseImageWidth(raw) {
  const match = raw.match(/^(.*)\s+=(\d+(?:\.\d+)?(?:%|px))(?:\s+(center|left|right))?$/);
  if (match) {
    const result = { src: match[1].trim(), width: match[2] };
    if (match[3]) result.align = match[3];
    return result;
  }
  return { src: raw };
}

function parseCitationKeys(inner) {
  // Parse "@key1, @key2, ..." — returns array of keys or null if invalid
  const parts = inner.split(",");
  const keys = [];
  for (const part of parts) {
    const match = part.trim().match(/^@([A-Za-z_][A-Za-z0-9_-]*)$/);
    if (!match) return null;
    keys.push(match[1]);
  }
  return keys.length > 0 ? keys : null;
}

function parseInline(text) {
  const nodes = [];
  let buffer = "";
  let i = 0;

  const flush = () => {
    if (buffer) {
      nodes.push({ type: "text", value: buffer });
      buffer = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (ch === "\\" && next && ESCAPABLE.has(next)) {
      buffer += next;
      i += 2;
      continue;
    }

    if (ch === "`") {
      const end = findUnescaped(text, i + 1, "`");
      if (end !== -1) {
        flush();
        nodes.push({ type: "code", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    // Display math $$...$$ (must come before $ check)
    if (text.startsWith("$$", i)) {
      const end = findUnescaped(text, i + 2, "$$");
      if (end !== -1 && end > i + 2) {
        flush();
        nodes.push({ type: "math_display", value: text.slice(i + 2, end) });
        i = end + 2;
        continue;
      }
    }

    // Inline math $...$ (require non-whitespace after open and before close)
    if (ch === "$" && next && next !== " " && next !== "\t" && next !== "$") {
      const end = findUnescaped(text, i + 1, "$");
      if (end !== -1 && end > i + 1 && text[end - 1] !== " " && text[end - 1] !== "\t") {
        flush();
        nodes.push({ type: "math_inline", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }

    if (text.startsWith("**", i)) {
      const end = findUnescaped(text, i + 2, "**");
      if (end !== -1) {
        flush();
        const inner = parseInline(text.slice(i + 2, end));
        nodes.push({ type: "strong", children: inner });
        i = end + 2;
        continue;
      }
    }

    if (text.startsWith("~~", i)) {
      const end = findUnescaped(text, i + 2, "~~");
      if (end !== -1) {
        flush();
        const inner = parseInline(text.slice(i + 2, end));
        nodes.push({ type: "strike", children: inner });
        i = end + 2;
        continue;
      }
    }

    // Hex color codes (#rgb, #rgba, #rrggbb, #rrggbbaa) render as swatches.
    // Require a non-word char before the # so we don't match inside identifiers,
    // and a non-word char after the digits so partial/over-long runs are ignored.
    if (ch === "#" && (i === 0 || !/[0-9A-Za-z]/.test(text[i - 1]))) {
      const m = /^#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{4}|[0-9a-fA-F]{3})(?![0-9A-Za-z_])/.exec(
        text.slice(i)
      );
      if (m) {
        flush();
        nodes.push({ type: "color_swatch", value: m[0] });
        i += m[0].length;
        continue;
      }
    }

    // Copyable inline text: {copy}literal text{/copy}. The inner text is copied
    // verbatim (no nested formatting), rendered monospace with a copy icon.
    if (text.startsWith("{copy}", i)) {
      const end = findUnescaped(text, i + 6, "{/copy}");
      if (end !== -1) {
        flush();
        nodes.push({ type: "copyable", value: text.slice(i + 6, end) });
        i = end + 7; // length of "{/copy}"
        continue;
      }
    }

    if (ch === "{") {
      const mc = next;
      let mt = null;
      if (mc === "+") mt = "mark_positive";
      else if (mc === "=") mt = "mark_neutral";
      else if (mc === "^") mt = "mark_note";
      else if (mc === "?") mt = "mark_caution";
      else if (mc === "!") mt = "mark_warning";
      else if (mc === "-") mt = "mark_negative";
      else if (mc === "~") mt = "mark_highlight";
      if (mt) {
        const end = findUnescaped(text, i + 2, mc + "}");
        if (end !== -1) {
          flush();
          nodes.push({ type: mt, children: parseInline(text.slice(i + 2, end)) });
          i = end + 2;
          continue;
        }
      }
    }

    if (ch === "*") {
      const end = findUnescaped(text, i + 1, "*");
      if (end !== -1) {
        flush();
        const inner = parseInline(text.slice(i + 1, end));
        nodes.push({ type: "em", children: inner });
        i = end + 1;
        continue;
      }
    }

    if (ch === "!" && next === "[") {
      const endLabel = findUnescaped(text, i + 2, "]");
      if (endLabel !== -1 && text[endLabel + 1] === "(") {
        const endUrl = findUnescaped(text, endLabel + 2, ")");
        if (endUrl !== -1) {
          const label = text.slice(i + 2, endLabel);
          const rawUrl = text.slice(endLabel + 2, endUrl).trim();
          if (rawUrl) {
            flush();
            const { src: imgSrc, width: imgWidth, align: imgAlign } = parseImageWidth(rawUrl);
            const imgNode = { type: "image", alt: label, src: imgSrc };
            if (imgWidth) imgNode.width = imgWidth;
            if (imgAlign) imgNode.align = imgAlign;
            nodes.push(imgNode);
            i = endUrl + 1;
            continue;
          }
        }
      }
    }

    // Citation references: [@key] or [@key1, @key2]
    if (ch === "[" && text[i + 1] === "@") {
      const endBracket = findUnescaped(text, i + 1, "]");
      if (endBracket !== -1) {
        const inner = text.slice(i + 1, endBracket).trim();
        const keys = parseCitationKeys(inner);
        if (keys) {
          flush();
          nodes.push({ type: "citation_ref", keys });
          i = endBracket + 1;
          continue;
        }
      }
    }

    if (ch === "[") {
      const endLabel = findUnescaped(text, i + 1, "]");
      if (endLabel !== -1 && text[endLabel + 1] === "(") {
        const endUrl = findUnescaped(text, endLabel + 2, ")");
        if (endUrl !== -1) {
          const label = text.slice(i + 1, endLabel);
          const url = text.slice(endLabel + 2, endUrl).trim();
          if (url) {
            flush();
            nodes.push({ type: "link", href: url, children: parseInline(label) });
            i = endUrl + 1;
            continue;
          }
        }
      }
    }

    if (ch === "<") {
      const end = findUnescaped(text, i + 1, ">");
      if (end !== -1) {
        const url = text.slice(i + 1, end).trim();
        if (/^(https?:\/\/|mailto:)/i.test(url)) {
          flush();
          nodes.push({ type: "link", href: url, children: [{ type: "text", value: url }] });
          i = end + 1;
          continue;
        }
      }
    }

    if (ch === "h" && text.slice(i, i + 8).match(/^https?:\/\//)) {
      let j = i;
      while (j < text.length && !/[\s)\]}>]/.test(text[j])) j++;
      // Strip trailing punctuation that is likely sentence-level, not part of the URL
      while (j > i && /[.,;:!?]/.test(text[j - 1])) j--;
      const url = text.slice(i, j);
      if (url.length > 8) {
        flush();
        nodes.push({ type: "link", href: url, children: [{ type: "text", value: url }] });
        i = j;
        continue;
      }
    }

    if (ch === "m" && text.slice(i, i + 7) === "mailto:") {
      let j = i + 7;
      while (j < text.length && !/[\s)\]}>]/.test(text[j])) j++;
      while (j > i && /[.,;:!?]/.test(text[j - 1])) j--;
      const url = text.slice(i, j);
      if (url.length > 7) {
        flush();
        nodes.push({ type: "link", href: url, children: [{ type: "text", value: url }] });
        i = j;
        continue;
      }
    }

    // Bare email autolink: local@domain.tld
    if (ch === "@" && next && /[A-Za-z0-9]/.test(next)) {
      const prevCh = i > 0 ? text[i - 1] : "";
      if (/[A-Za-z0-9._+-]/.test(prevCh)) {
        // Scan forward for domain part (letters, digits, dots, hyphens)
        let j = i + 1;
        while (j < text.length && /[A-Za-z0-9.-]/.test(text[j])) j++;
        // Strip trailing dots/hyphens
        while (j > i + 1 && /[.-]/.test(text[j - 1])) j--;
        const domain = text.slice(i + 1, j);
        // Must have at least one dot with content on both sides
        if (/^[A-Za-z0-9]([A-Za-z0-9-]*\.)+[A-Za-z]{2,}$/.test(domain)) {
          // Extract local part from buffer
          let k = buffer.length;
          while (k > 0 && /[A-Za-z0-9._+\-]/.test(buffer[k - 1])) k--;
          const local = buffer.slice(k);
          if (local.length > 0) {
            buffer = buffer.slice(0, k);
            const email = local + "@" + domain;
            flush();
            nodes.push({ type: "link", href: "mailto:" + email, children: [{ type: "text", value: email }] });
            i = j;
            continue;
          }
        }
      }
    }

    if (ch === "@" && next && isIdentStart(next) && !(i > 0 && /[A-Za-z0-9._+-]/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < text.length && isIdentChar(text[j])) {
        j += 1;
      }
      const id = text.slice(i + 1, j);
      flush();
      nodes.push({ type: "ref", id });
      i = j;
      continue;
    }

    buffer += ch;
    i += 1;
  }

  flush();
  return nodes;
}

function findUnescaped(text, start, token) {
  if (!token) {
    return -1;
  }
  for (let i = start; i <= text.length - token.length; i += 1) {
    if (text.startsWith(token, i) && !isEscaped(text, i)) {
      return i;
    }
  }
  return -1;
}

let _renderOptions = {};

// The scopes the current render shows as signposts: the reserved scopes at the
// reserved level, set by withSignpostScopes. A reserved id anywhere else renders
// as an ordinary scope.
let _signpostScopes = new Set();

// Runs `render` with the reserved scopes at `nodes`' reserved level shown as
// signposts, and restores the previous set afterwards, even when it throws.
function withSignpostScopes(nodes, render) {
  const saved = _signpostScopes;
  _signpostScopes = reservedLevelScopes(nodes);
  try {
    return render();
  } finally {
    _signpostScopes = saved;
  }
}

// --- Citation numbering ---
// Built before rendering; maps citation key → { number, anchorId }
// anchorId is the id of the first inline citation_ref for back-linking
let _citationNumbering = new Map();
let _citationDefinitions = new Map(); // key → { text, lineStart, lineEnd }

// --- Reference labels ---
// Set for the duration of a render; maps each @id a reference can resolve to
// onto the scope that holds it (collectRefTargets' byId). Empty when the
// caller asked for `refLabels: "id"`, which leaves every reference as @id.
let _refTargets = new Map();

function refTargetsFor(nodes, options) {
  return options.refLabels === "id" ? new Map() : collectRefTargets(nodes).byId;
}

// What a reference shows: its target's heading, so a reader sees "Platform
// Model" where the source says @model. A target with no title (a heading
// holding only an @id, an svg element, an id from another file), an id that
// resolves to nothing, and a reserved id, which validateRefs reports even
// though its scope exists, show the @id, as every reference did before.
function refLabelNodes(id, seen) {
  const scope = RESERVED_SCOPE_IDS.has(id.toLowerCase()) ? null : _refTargets.get(id);
  if (!scope || !scope.title || !scope.title.trim() || seen.has(id)) {
    return [{ type: "text", value: `@${id}` }];
  }
  return linkFreeNodes(parseInline(scope.title), new Set(seen).add(id));
}

// A heading's inline nodes, made fit to sit inside the reference's own <a>:
// the formatting is kept, but a link keeps only its label, a reference becomes
// its own label (`seen` stops two headings that refer to each other), a
// citation is dropped and a copyable value loses its button.
function linkFreeNodes(nodes, seen) {
  return nodes.flatMap((node) => {
    if (node.type === "link") return linkFreeNodes(node.children, seen);
    if (node.type === "ref") return refLabelNodes(node.id, seen);
    if (node.type === "citation_ref") return [];
    if (node.type === "copyable") return [{ type: "code", value: node.value }];
    if (node.children) return [{ ...node, children: linkFreeNodes(node.children, seen) }];
    return [node];
  });
}

function buildCitationNumbering(nodes) {
  const numbering = new Map();
  const definitions = new Map();
  let counter = 0;

  // First pass: collect all citation_ref keys in document order to assign numbers
  function walkInlineNodes(inlineNodes) {
    for (const node of inlineNodes) {
      if (node.type === "citation_ref") {
        for (const key of node.keys) {
          if (!numbering.has(key)) {
            counter += 1;
            numbering.set(key, { number: counter, anchorId: `citeref-${key}` });
          }
        }
      }
      if (node.children) walkInlineNodes(node.children);
    }
  }

  function walkInlineText(text) {
    walkInlineNodes(parseInline(text));
  }

  function walk(nodeList) {
    for (const node of nodeList) {
      if (node.type === "paragraph" && node.text) {
        walkInlineText(node.text);
      } else if (node.type === "blockquote" && node.paragraphs) {
        for (const para of node.paragraphs) {
          walkInlineText(para);
        }
      } else if (node.type === "scope") {
        if (node.title) walkInlineText(node.title);
        if (node.children) walk(node.children);
      } else if (node.type === "list" && node.items) {
        walk(node.items);
      } else if (node.type === "table") {
        if (node.headers) {
          for (const cell of node.headers) walkInlineText(cell);
        }
        if (node.rows) {
          for (const row of node.rows) {
            for (const cell of row) walkInlineText(cell);
          }
        }
      } else if (node.type === "citations") {
        // Collect definitions
        for (const entry of node.entries) {
          if (!definitions.has(entry.key)) {
            definitions.set(entry.key, { text: entry.text, lineStart: entry.lineStart, lineEnd: entry.lineEnd });
          }
        }
      }
    }
  }
  walk(nodes);

  // Assign numbers to defined-but-unreferenced citations (appended after referenced ones)
  for (const [key, def] of definitions) {
    if (!numbering.has(key)) {
      counter += 1;
      numbering.set(key, { number: counter, anchorId: null });
    }
  }

  return { numbering, definitions };
}

function dataLineAttrs(node) {
  if (node.lineStart == null) {
    return "";
  }
  let attrs = ` data-line="${node.lineStart}"`;
  if (node.lineEnd != null && node.lineEnd !== node.lineStart) {
    attrs += ` data-line-end="${node.lineEnd}"`;
  }
  return attrs;
}

function escapeHtml(value) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function sanitizeSvg(svg) {
  if (typeof svg !== "string") return "";

  // Enforce a single <svg> root — discard anything outside it.
  const openMatch = svg.match(/<svg[\s>]/i);
  const closeMatch = svg.match(/<\/svg\s*>/i);
  if (!openMatch || !closeMatch) return "";
  const start = svg.indexOf(openMatch[0]);
  const end = svg.indexOf(closeMatch[0], start) + closeMatch[0].length;
  let s = svg.slice(start, end);

  // Strip <script> and <foreignObject> elements (including self-closing).
  s = s.replace(/<script[\s>][\s\S]*?<\/script\s*>/gi, "");
  s = s.replace(/<script\b[^>]*\/\s*>/gi, "");
  s = s.replace(/<foreignObject[\s>][\s\S]*?<\/foreignObject\s*>/gi, "");
  s = s.replace(/<foreignObject\b[^>]*\/\s*>/gi, "");

  // Strip event-handler attributes (onload, onclick, etc.).
  s = s.replace(/\s+on[a-z]+\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, "");

  // Neutralize javascript: URLs in href and xlink:href.
  s = s.replace(
    /(\s+(?:xlink:)?href\s*=\s*)(["'])(\s*javascript:)/gi,
    function (_match, prefix, quote) { return prefix + quote + "#"; }
  );

  return s;
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

// Expand a #rgb/#rgba/#rrggbb/#rrggbbaa hex string to [r, g, b] (alpha ignored).
function hexToRgb(hex) {
  let h = hex.replace(/^#/, "");
  if (h.length === 3 || h.length === 4) {
    h = h.slice(0, 3).split("").map((c) => c + c).join("");
  } else {
    h = h.slice(0, 6);
  }
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

// Pick black or white text for legibility over the given background color
// using the perceptual YIQ brightness threshold.
function readableTextColor(hex) {
  const [r, g, b] = hexToRgb(hex);
  const yiq = (r * 299 + g * 587 + b * 114) / 1000;
  return yiq >= 128 ? "#000000" : "#ffffff";
}

// Render a hex color as a self-contained inline swatch: a rounded box filled
// with the color, labelled with the hex code in a legible text color. Styling
// is inline so it survives in slides, exports, and other CSS-free contexts.
function colorSwatchHtml(value) {
  const fg = readableTextColor(value);
  // A soft neutral-grey outline on every swatch (the same for all of them) so
  // the box edge stays visible even when the fill matches the page background.
  // Semi-transparent grey reads on both light and dark backgrounds without the
  // harsh contrast of a black/white border.
  const style =
    `background-color:${value};color:${fg};` +
    "border:1px solid rgba(128,128,128,0.5);border-radius:4px;padding:0.15em 0.9em;" +
    "font-family:'JetBrains Mono','Fira Code','Source Code Pro',monospace;font-size:0.95em;" +
    "-webkit-print-color-adjust:exact;print-color-adjust:exact";
  return `<span class="sdoc-color-swatch" style="${style}">${escapeHtml(value)}</span>`;
}

function renderInline(text) {
  const nodes = parseInline(text);
  return renderInlineNodes(nodes);
}

function renderInlineNodes(nodes) {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
          return escapeHtml(node.value);
        case "ref": {
          const href = `#${escapeAttr(node.id)}`;
          if (_renderOptions.brokenRefIds && _renderOptions.brokenRefIds.has(node.id)) {
            return `<a class="sdoc-ref sdoc-broken-ref" href="${href}"><span class="sdoc-broken-icon">\u26A0</span>@${escapeHtml(node.id)}</a>`;
          }
          return `<a class="sdoc-ref" href="${href}">${renderInlineNodes(refLabelNodes(node.id, new Set()))}</a>`;
        }
        case "citation_ref": {
          if (!_renderOptions._citationRefSeen) _renderOptions._citationRefSeen = new Set();
          const parts = node.keys.map((key) => {
            const info = _citationNumbering.get(key);
            const isBroken = !_citationDefinitions.has(key);
            if (isBroken) {
              // Undefined citation — render with warning
              const num = info ? info.number : escapeHtml(key);
              return `<a class="sdoc-citation-ref sdoc-broken-ref" href="#cite-${escapeAttr(key)}"><span class="sdoc-broken-icon">\u26A0</span>${num}</a>`;
            }
            // Only the first occurrence of each key gets the back-link anchor id
            const isFirst = !_renderOptions._citationRefSeen.has(key);
            if (isFirst) _renderOptions._citationRefSeen.add(key);
            const idAttr = isFirst ? ` id="citeref-${escapeAttr(key)}"` : "";
            return `<a class="sdoc-citation-ref"${idAttr} href="#cite-${escapeAttr(key)}">${info.number}</a>`;
          });
          return `<sup class="sdoc-citation-group">[${parts.join(", ")}]</sup>`;
        }
        case "code":
          return `<code class="sdoc-inline-code">${escapeHtml(node.value)}</code>`;
        case "copyable":
          return `<span class="sdoc-copyable"><code class="sdoc-inline-code">${escapeHtml(node.value)}</code><button class="sdoc-copy-btn sdoc-copy-inline" data-copy="${escapeAttr(node.value)}" title="Copy">⧉</button></span>`;
        case "color_swatch":
          return colorSwatchHtml(node.value);
        case "em":
          return `<em>${renderInlineNodes(node.children)}</em>`;
        case "strong":
          return `<strong>${renderInlineNodes(node.children)}</strong>`;
        case "strike":
          return `<del>${renderInlineNodes(node.children)}</del>`;
        case "mark_positive":
          return `<span class="sdoc-mark sdoc-mark-positive">${renderInlineNodes(node.children)}</span>`;
        case "mark_neutral":
          return `<span class="sdoc-mark sdoc-mark-neutral">${renderInlineNodes(node.children)}</span>`;
        case "mark_note":
          return `<span class="sdoc-mark sdoc-mark-note">${renderInlineNodes(node.children)}</span>`;
        case "mark_caution":
          return `<span class="sdoc-mark sdoc-mark-caution">${renderInlineNodes(node.children)}</span>`;
        case "mark_warning":
          return `<span class="sdoc-mark sdoc-mark-warning">${renderInlineNodes(node.children)}</span>`;
        case "mark_negative":
          return `<span class="sdoc-mark sdoc-mark-negative">${renderInlineNodes(node.children)}</span>`;
        case "mark_highlight":
          return `<mark class="sdoc-mark sdoc-mark-highlight">${renderInlineNodes(node.children)}</mark>`;
        case "link":
          if (_renderOptions.brokenLinkHrefs && _renderOptions.brokenLinkHrefs.has(node.href)) {
            return `<a class="sdoc-link sdoc-broken-link" href="${escapeAttr(node.href)}" target="_blank" rel="noopener noreferrer"><span class="sdoc-broken-icon">\u26A0</span>${renderInlineNodes(
              node.children
            )}</a>`;
          }
          return `<a class="sdoc-link" href="${escapeAttr(node.href)}" target="_blank" rel="noopener noreferrer">${renderInlineNodes(
            node.children
          )}</a>`;
        case "image": {
          const imgParts = [];
          if (node.width) imgParts.push(`width:${escapeAttr(node.width)}`);
          if (node.align === "center") imgParts.push("display:block", "margin-left:auto", "margin-right:auto");
          else if (node.align === "left") imgParts.push("display:block", "float:left", "margin-right:1rem");
          else if (node.align === "right") imgParts.push("display:block", "float:right", "margin-left:1rem");
          const imgStyle = imgParts.length ? ` style="${imgParts.join(";")}"` : "";
          return `<img class="sdoc-image" src="${escapeAttr(node.src)}" alt="${escapeAttr(node.alt)}"${imgStyle} />`;
        }
        case "math_inline":
          return `<span class="sdoc-math sdoc-math-inline">${renderKatex(node.value, false)}</span>`;
        case "math_display":
          return `<span class="sdoc-math sdoc-math-display">${renderKatex(node.value, true)}</span>`;
        default:
          return "";
      }
    })
    .join("");
}

function renderScope(scope, depth, isTitleScope = false) {
  // :comment scopes are not rendered
  if (scope.scopeType === "comment") return "";

  const signpost = _signpostScopes.has(scope) ? getSignpost(scope) : null;
  // Skip an empty/whitespace-only signpost — no point rendering an empty box.
  if (signpost && isSignpostEmpty(scope)) return "";

  // A bare `@about { ... }` (no heading) and a heading form with an empty
  // title both get the section's default label ("About", "Reading Guide", ...)
  // so a signpost is always labelled. A custom title is preserved.
  if (signpost && (!scope.hasHeading || !scope.title || !scope.title.trim())) {
    scope = { ...scope, hasHeading: true, title: signpost.title };
  }

  const level = Math.min(6, Math.max(1, depth));
  const children = scope.children.map((child) => renderNode(child, depth + 1)).join("\n");
  const rootClass = isTitleScope ? " sdoc-root" : "";
  const dl = dataLineAttrs(scope);
  const typeAttr = scope.scopeType ? ` data-scope-type="${escapeAttr(scope.scopeType)}"` : "";
  const typeClass = scope.scopeType ? ` sdoc-scope-type-${scope.scopeType}` : "";
  const signpostClass = signpost ? ` sdoc-meta-section sdoc-signpost sdoc-signpost-${signpost.id}` : "";

  if (scope.hasHeading === false) {
    return `<section class="sdoc-scope sdoc-scope-noheading${rootClass}${typeClass}${signpostClass}"${typeAttr}${dl}>${children}</section>`;
  }

  const idAttr = scope.id ? ` id="${escapeAttr(scope.id)}"` : "";
  const hasChildren = scope.children.length > 0;
  const toggle = hasChildren ? `<span class="sdoc-toggle"></span>` : "";
  const heading = `<h${level}${idAttr} class="sdoc-heading sdoc-depth-${level}"${dl}>${toggle}${renderInline(scope.title)}</h${level}>`;
  const childrenHtml = children ? `\n<div class="sdoc-scope-children">${children}</div>` : "";
  return `<section class="sdoc-scope${rootClass}${typeClass}${signpostClass}"${typeAttr}>${heading}${childrenHtml}</section>`;
}

function renderCitations(node) {
  const dl = dataLineAttrs(node);

  // Build entries sorted by assigned citation number
  const sorted = [];
  for (const entry of node.entries) {
    const info = _citationNumbering.get(entry.key);
    if (info) {
      sorted.push({ key: entry.key, text: entry.text, number: info.number, anchorId: info.anchorId });
    } else {
      // Defined but no number (shouldn't happen if buildCitationNumbering ran, but be safe)
      sorted.push({ key: entry.key, text: entry.text, number: Infinity, anchorId: null });
    }
  }
  sorted.sort((a, b) => a.number - b.number);

  const items = sorted.map((entry) => {
    const backLink = entry.anchorId
      ? ` <a class="sdoc-citation-backlink" href="#${escapeAttr(entry.anchorId)}" title="Back to text">\u21A9</a>`
      : "";
    const unreferenced = entry.anchorId === null ? " sdoc-citation-unreferenced" : "";
    return `<li id="cite-${escapeAttr(entry.key)}" class="sdoc-citation-entry${unreferenced}" value="${entry.number}"><span class="sdoc-citation-text">${renderInline(entry.text)}</span>${backLink}</li>`;
  }).join("\n");

  return `<ol class="sdoc-citations"${dl}>${items}</ol>`;
}

function renderList(list, depth) {
  return renderListFromItems(list.listType, list.items, depth, list);
}

function renderListFromItems(listType, items, depth, list) {
  const tag = listType === "number" ? "ol" : "ul";
  const dl = list ? dataLineAttrs(list) : "";
  const renderedItems = items
    .map((item) => `<li class="sdoc-list-item">${renderListItem(item, listType, depth + 1)}</li>`)
    .join("\n");
  return `<${tag} class="sdoc-list sdoc-list-${listType}"${dl}>${renderedItems}</${tag}>`;
}

function renderListItem(scope, listType, depth) {
  const level = Math.min(6, Math.max(1, depth));
  const task = scope.task ? scope.task : null;
  const hasHeading = scope.hasHeading !== false && (scope.title.trim() !== "" || task);
  const idAttr = scope.id ? ` id="${escapeAttr(scope.id)}"` : "";
  const dl = dataLineAttrs(scope);
  let headingInner = renderInline(scope.title);
  if (task) {
    const checked = task.checked ? " checked" : "";
    headingInner = `<span class="sdoc-task"><input class="sdoc-task-box" type="checkbox"${checked} disabled /><span class="sdoc-task-label">${headingInner}</span></span>`;
  }
  const isShorthand = scope.shorthand === true;
  const hasChildren = scope.children.length > 0;
  let heading;
  if (!hasHeading) {
    heading = "";
  } else if (isShorthand || !hasChildren) {
    heading = `<span${idAttr} class="sdoc-list-item-text"${dl}>${headingInner}</span>`;
  } else {
    const toggle = `<span class="sdoc-toggle"></span>`;
    heading = `<h${level}${idAttr} class="sdoc-heading sdoc-depth-${level}"${dl}>${toggle}${headingInner}</h${level}>`;
  }
  const bodyParts = [];
  let pendingScopes = [];

  const flushPending = () => {
    if (!pendingScopes.length) {
      return;
    }
    bodyParts.push(renderListFromItems(listType, pendingScopes, depth + 1));
    pendingScopes = [];
  };

  for (const child of scope.children) {
    if (child.type === "scope") {
      pendingScopes.push(child);
      continue;
    }

    flushPending();
    bodyParts.push(renderNode(child, depth + 1));
  }

  flushPending();

  const body = bodyParts.join("\n");
  const bodyWrapper = body ? `\n<div class="sdoc-list-item-body sdoc-scope-children">${body}</div>` : "";
  const scopeClass = hasHeading ? "sdoc-scope" : "sdoc-scope sdoc-scope-noheading";
  return `<section class="${scopeClass}">${heading}${bodyWrapper}</section>`;
}

// ── Table formula engine ──────────────────────────────────────────────

function isFormulaCell(text) {
  const t = text.trim();
  return t.length > 1 && t[0] === "=" && t[1] !== "=" && !t.startsWith("\\=");
}

function parseCellRef(ref) {
  const m = ref.match(/^([A-Z])(\d+)$/);
  if (!m) return null;
  return { col: m[1].charCodeAt(0) - 65, row: parseInt(m[2], 10) - 1 };
}

function expandRange(rangeStr) {
  const parts = rangeStr.split(":");
  if (parts.length !== 2) return null;
  const start = parseCellRef(parts[0]);
  const end = parseCellRef(parts[1]);
  if (!start || !end) return null;
  const refs = [];
  for (let r = start.row; r <= end.row; r++) {
    for (let c = start.col; c <= end.col; c++) {
      refs.push({ col: c, row: r });
    }
  }
  return refs;
}

function parseCellValue(text) {
  const t = text.trim();
  if (/^-?\d+(\.\d+)?%$/.test(t)) {
    return { value: parseFloat(t) / 100, isPercent: true };
  }
  // Strip commas for numbers like 1,000,000
  const stripped = t.replace(/,/g, "");
  if (/^-?\d+(\.\d+)?$/.test(stripped)) {
    return { value: parseFloat(stripped), isPercent: false };
  }
  return { value: NaN, isPercent: false };
}

function buildCellGrid(rows) {
  return rows.map((row) => row.map((cell) => {
    if (isFormulaCell(cell)) return { value: NaN, isPercent: false, formula: cell.trim().slice(1) };
    return parseCellValue(cell);
  }));
}

function resolveRef(grid, ref) {
  if (ref.row < 0 || ref.row >= grid.length) return null;
  if (ref.col < 0 || ref.col >= grid[ref.row].length) return null;
  return grid[ref.row][ref.col];
}

function resolveRefs(grid, refs) {
  const values = [];
  for (const ref of refs) {
    const cell = resolveRef(grid, ref);
    if (!cell || isNaN(cell.value)) return null;
    values.push(cell);
  }
  return values;
}

function tokenizeFormula(expr) {
  const tokens = [];
  let i = 0;
  while (i < expr.length) {
    if (/\s/.test(expr[i])) { i++; continue; }
    // Function name
    if (/[A-Z]/.test(expr[i]) && i + 1 < expr.length && /[A-Z]/.test(expr[i + 1])) {
      let j = i;
      while (j < expr.length && /[A-Z]/.test(expr[j])) j++;
      tokens.push({ type: "func", value: expr.slice(i, j) });
      i = j;
      continue;
    }
    // Cell ref or range (e.g. A1, A1:B3)
    if (/[A-Z]/.test(expr[i]) && i + 1 < expr.length && /\d/.test(expr[i + 1])) {
      let j = i;
      while (j < expr.length && /[A-Z0-9:]/.test(expr[j])) j++;
      tokens.push({ type: "ref", value: expr.slice(i, j) });
      i = j;
      continue;
    }
    // Number
    if (/[\d.]/.test(expr[i])) {
      let j = i;
      while (j < expr.length && /[\d.]/.test(expr[j])) j++;
      const numStr = expr.slice(i, j);
      if ((numStr.match(/\./g) || []).length > 1) return { error: "#SYNTAX!" };
      if (j < expr.length && expr[j] === "%") {
        tokens.push({ type: "num", value: parseFloat(numStr) / 100, isPercent: true });
        j++;
      } else {
        tokens.push({ type: "num", value: parseFloat(numStr), isPercent: false });
      }
      i = j;
      continue;
    }
    if ("+-*/(),".includes(expr[i])) {
      tokens.push({ type: "op", value: expr[i] });
      i++;
      continue;
    }
    return { error: "#SYNTAX!" };
  }
  return { tokens };
}

function evaluateFormula(formula, grid) {
  const { tokens, error } = tokenizeFormula(formula);
  if (error) return { value: NaN, isPercent: false, error };

  let pos = 0;
  const peek = () => pos < tokens.length ? tokens[pos] : null;
  const consume = () => tokens[pos++];

  function resolveArg() {
    const tok = peek();
    if (!tok) return null;
    if (tok.type === "ref") {
      consume();
      if (tok.value.includes(":")) {
        const refs = expandRange(tok.value);
        if (!refs) return { error: "#REF!" };
        const cells = resolveRefs(grid, refs);
        if (!cells) return { error: "#VALUE!" };
        return { cells };
      } else {
        const ref = parseCellRef(tok.value);
        if (!ref) return { error: "#REF!" };
        const cell = resolveRef(grid, ref);
        if (!cell || isNaN(cell.value)) return { error: "#VALUE!" };
        return { cells: [cell] };
      }
    }
    return null;
  }

  function parseFuncArgs() {
    const allCells = [];
    if (!peek() || peek().value !== "(") return { error: "#SYNTAX!" };
    consume(); // (
    while (peek() && peek().value !== ")") {
      const arg = resolveArg();
      if (!arg) return { error: "#SYNTAX!" };
      if (arg.error) return arg;
      allCells.push(...arg.cells);
      if (peek() && peek().value === ",") consume();
    }
    if (!peek() || peek().value !== ")") return { error: "#SYNTAX!" };
    consume(); // )
    return { cells: allCells };
  }

  function parseAtom() {
    const tok = peek();
    if (!tok) return { error: "#SYNTAX!" };

    if (tok.type === "func") {
      const fname = consume().value;
      const args = parseFuncArgs();
      if (args.error) return args;
      const allPercent = args.cells.every((c) => c.isPercent);
      const vals = args.cells.map((c) => c.value);
      if (fname === "SUM") {
        return { value: vals.reduce((a, b) => a + b, 0), isPercent: allPercent };
      } else if (fname === "AVG") {
        if (vals.length === 0) return { error: "#DIV/0!" };
        return { value: vals.reduce((a, b) => a + b, 0) / vals.length, isPercent: allPercent };
      } else if (fname === "COUNT") {
        return { value: vals.length, isPercent: false };
      }
      return { error: "#NAME!" };
    }

    if (tok.type === "num") {
      consume();
      return { value: tok.value, isPercent: tok.isPercent };
    }

    if (tok.type === "ref") {
      consume();
      const ref = parseCellRef(tok.value);
      if (!ref) return { error: "#REF!" };
      const cell = resolveRef(grid, ref);
      if (!cell || isNaN(cell.value)) return { error: "#VALUE!" };
      return { value: cell.value, isPercent: cell.isPercent };
    }

    if (tok.type === "op" && tok.value === "(") {
      consume();
      const result = parseExpr();
      if (result.error) return result;
      if (!peek() || peek().value !== ")") return { error: "#SYNTAX!" };
      consume();
      return result;
    }

    // Unary minus
    if (tok.type === "op" && tok.value === "-") {
      consume();
      const operand = parseAtom();
      if (operand.error) return operand;
      return { value: -operand.value, isPercent: operand.isPercent };
    }

    return { error: "#SYNTAX!" };
  }

  function parseTerm() {
    let left = parseAtom();
    if (left.error) return left;
    while (peek() && (peek().value === "*" || peek().value === "/")) {
      const op = consume().value;
      const right = parseAtom();
      if (right.error) return right;
      if (op === "/") {
        if (right.value === 0) return { error: "#DIV/0!" };
        left = { value: left.value / right.value, isPercent: false };
      } else {
        left = { value: left.value * right.value, isPercent: false };
      }
    }
    return left;
  }

  function parseExpr() {
    let left = parseTerm();
    if (left.error) return left;
    while (peek() && (peek().value === "+" || peek().value === "-")) {
      const op = consume().value;
      const right = parseTerm();
      if (right.error) return right;
      const bothPercent = left.isPercent && right.isPercent;
      left = {
        value: op === "+" ? left.value + right.value : left.value - right.value,
        isPercent: bothPercent,
      };
    }
    return left;
  }

  const result = parseExpr();
  if (result.error) return { value: NaN, isPercent: false, error: result.error };
  if (peek()) return { value: NaN, isPercent: false, error: "#SYNTAX!" };
  return { value: result.value, isPercent: result.isPercent, error: null };
}

function evaluateGrid(grid) {
  // Track which cells started as formulas for circular reference detection
  const formulaCells = [];
  for (let r = 0; r < grid.length; r++) {
    for (let c = 0; c < grid[r].length; c++) {
      if (grid[r][c].formula) formulaCells.push([r, c]);
    }
  }
  // Topological evaluation: resolve formulas that depend on other formulas
  const maxPasses = formulaCells.length + 1;
  for (let pass = 0; pass < maxPasses; pass++) {
    let pending = false;
    for (let r = 0; r < grid.length; r++) {
      for (let c = 0; c < grid[r].length; c++) {
        const cell = grid[r][c];
        if (!cell.formula) continue;
        const result = evaluateFormula(cell.formula, grid);
        if (result.error === "#VALUE!" && pass < maxPasses - 1) {
          // Might resolve on a later pass when dependencies are computed
          pending = true;
          continue;
        }
        cell.value = result.value;
        cell.isPercent = result.isPercent;
        cell.error = result.error;
        delete cell.formula;
      }
    }
    if (!pending) break;
  }
  // Any formula cells still showing #VALUE! after all passes are circular
  for (const [r, c] of formulaCells) {
    if (grid[r][c].error === "#VALUE!") {
      grid[r][c].error = "#CIRCULAR!";
    }
  }
  return grid;
}

function formatFormulaResult(cell) {
  if (cell.error) return cell.error;
  if (cell.isPercent) {
    const pct = cell.value * 100;
    return (Number.isInteger(pct) ? pct.toString() : pct.toFixed(2).replace(/\.?0+$/, "")) + "%";
  }
  if (Number.isInteger(cell.value)) return cell.value.toLocaleString();
  return cell.value.toFixed(2).replace(/\.?0+$/, "");
}

// ── End formula engine ───────────────────────────────────────────────

function renderTable(table) {
  const dl = dataLineAttrs(table);
  const opts = table.options || {};
  const colAlign = table.columnAlign || [];
  const colFormat = table.columnFormat || [];
  const colCopy = table.columnCopy || [];

  // Copy icon appended to body cells in a `copy` directive column. data-copy
  // carries the raw cell text so the shared copy handler copies it verbatim.
  // An empty cell gets none: a totals row in a copy column otherwise carried a
  // button that copied nothing.
  function copyBtn(cell, c) {
    if (!colCopy[c] || !cell.trim()) return "";
    return ` <button class="sdoc-copy-btn sdoc-copy-inline" data-copy="${escapeAttr(cell.trim())}" title="Copy">⧉</button>`;
  }
  const classes = ["sdoc-table"];
  if (opts.borderless) classes.push("sdoc-table-borderless");
  if (opts.headerless) classes.push("sdoc-table-headerless");
  const classAttr = classes.join(" ");

  function cellStyle(colIndex) {
    const align = colAlign[colIndex];
    if (!align || align === "left") return "";
    return ` style="text-align:${align}"`;
  }

  let thead = "";
  if (table.headers.length > 0) {
    const headerCells = table.headers
      .map((cell, c) => `<th class="sdoc-table-th"${cellStyle(c)}>${renderInline(cell)}</th>`)
      .join("");
    thead = `<thead class="sdoc-table-head"><tr>${headerCells}</tr></thead>`;
  }

  // Formula evaluation
  const grid = evaluateGrid(buildCellGrid(table.rows));

  const bodyRows = table.rows
    .map((row, r) => {
      const cells = row
        .map((cell, c) => {
          const style = cellStyle(c);
          const fmt = colFormat[c] || null;

          if (isFormulaCell(cell)) {
            const result = grid[r][c];
            let display;
            if (!result.error && fmt) {
              display = escapeHtml(formatNumber(result.value, fmt));
            } else {
              display = escapeHtml(formatFormulaResult(result));
            }
            const formula = escapeAttr(cell.trim());
            if (result.error) {
              return `<td class="sdoc-table-td sdoc-formula-error"${style} title="${formula}">${display}${copyBtn(cell, c)}</td>`;
            }
            return `<td class="sdoc-table-td sdoc-formula-cell"${style} title="${formula}">${display}${copyBtn(cell, c)}</td>`;
          }

          // Apply column format to numeric data cells
          if (fmt) {
            const parsed = parseCellValue(cell);
            if (!isNaN(parsed.value)) {
              return `<td class="sdoc-table-td"${style}>${escapeHtml(formatNumber(parsed.value, fmt))}${copyBtn(cell, c)}</td>`;
            }
          }

          return `<td class="sdoc-table-td"${style}>${renderInline(cell)}${copyBtn(cell, c)}</td>`;
        })
        .join("");
      return `<tr>${cells}</tr>`;
    })
    .join("\n");
  const tbody = bodyRows ? `<tbody class="sdoc-table-body">${bodyRows}</tbody>` : "";

  const styleParts = [];
  if (opts.width) {
    styleParts.push(`width:${opts.width}`);
    if (opts.width !== "auto") styleParts.push("table-layout:fixed");
  }
  if (opts.align === "center") styleParts.push("margin-left:auto", "margin-right:auto");
  else if (opts.align === "right") styleParts.push("margin-left:auto", "margin-right:0");
  const styleAttr = styleParts.length ? ` style="${styleParts.join(";")}"` : "";

  return `<table class="${classAttr}"${dl}${styleAttr}>${thead}${thead ? "\n" : ""}${tbody}</table>`;
}

function renderNode(node, depth) {
  const dl = dataLineAttrs(node);
  switch (node.type) {
    case "scope":
      return renderScope(node, depth);
    case "list":
      return renderList(node, depth);
    case "table":
      return renderTable(node);
    case "blockquote": {
      const paragraphs = node.paragraphs
        .map((text) => `<p class="sdoc-paragraph">${renderInline(text)}</p>`)
        .join("\n");
      return `<blockquote class="sdoc-blockquote"${dl}>${paragraphs}</blockquote>`;
    }
    case "hr":
      return `<hr class="sdoc-rule"${dl} />`;
    case "paragraph": {
      const editable = _renderOptions.editable ? ` contenteditable="true"` : "";
      return `<p class="sdoc-paragraph"${dl}${editable}>${renderInline(node.text)}</p>`;
    }
    case "citations":
      return renderCitations(node);
    case "code": {
      if (node.lang === "mermaid") {
        return `<pre class="mermaid"${dl}>${escapeHtml(node.text)}</pre>`;
      }
      if (node.lang === "svg") {
        return `<div class="sdoc-svg-block"${dl}>${sanitizeSvg(node.text)}</div>`;
      }
      if (node.lang === "math") {
        return `<div class="sdoc-math sdoc-math-block"${dl}>${renderKatex(node.text, true)}</div>`;
      }
      const langClass = node.lang ? ` class="language-${escapeAttr(node.lang)}"` : "";
      const dataLabel = node.dataFlag ? `<span class="sdoc-data-label">data</span>` : "";
      return `<div class="sdoc-code-wrap"${dl}>${dataLabel}<pre class="sdoc-code"><code${langClass}>${escapeHtml(node.text)}</code></pre><button class="sdoc-copy-btn" title="Copy code">\u29C9</button></div>`;
    }
    default:
      return "";
  }
}

function renderErrors(errors) {
  if (!errors.length) {
    return "";
  }
  const items = errors
    .map((error) => `<li>Line ${error.line}: ${escapeHtml(error.message)}</li>`)
    .join("\n");
  return `<aside class="sdoc-errors"><strong>SDOC parse warnings</strong><ul>${items}</ul></aside>`;
}

// The returned nodes have the scopes written beside the root folded into it
// (see foldRootSiblings), so a renderer finds a single root either way.
function extractMeta(nodes) {
  const body = foldRootSiblings(nodes);
  const doc = getDocumentScope(body);
  const searchNodes = doc ? doc.children : body;

  let metaIndex = -1;
  for (let i = 0; i < searchNodes.length; i += 1) {
    const node = searchNodes[i];
    if (node.type === "scope" && node.id && node.id.toLowerCase() === "meta") {
      metaIndex = i;
      break;
    }
  }

  if (metaIndex === -1) {
    return { nodes: body, meta: {}, warnings: [] };
  }

  const metaNode = searchNodes[metaIndex];
  const meta = {
    stylePath: null,
    styleAppendPath: null,
    headerNodes: null,
    footerNodes: null,
    headerText: null,
    footerText: null,
    properties: {}
  };

  // First pass: sub-scope syntax (takes precedence)
  for (const child of metaNode.children) {
    if (child.type !== "scope") {
      continue;
    }
    const key = child.title.trim().toLowerCase();
    if (key === "style") {
      meta.stylePath = collectParagraphText(child.children);
    } else if (key === "styleappend" || key === "style-append") {
      meta.styleAppendPath = collectParagraphText(child.children);
    } else if (key === "header") {
      meta.headerNodes = child.children;
    } else if (key === "footer") {
      meta.footerNodes = child.children;
    }
  }

  // Second pass: key:value syntax from paragraph nodes (only if not already set by sub-scope)
  const kvPattern = /^([\w][\w-]*)\s*:\s+(.+)$/;
  for (const child of metaNode.children) {
    if (child.type !== "paragraph") continue;
    const match = child.text.match(kvPattern);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim();
    if (key === "style") {
      if (!meta.stylePath) meta.stylePath = value;
    } else if (key === "styleappend" || key === "style-append") {
      if (!meta.styleAppendPath) meta.styleAppendPath = value;
    } else if (key === "header") {
      if (!meta.headerNodes && !meta.headerText) meta.headerText = value;
    } else if (key === "footer") {
      if (!meta.footerNodes && !meta.footerText) meta.footerText = value;
    } else {
      if (!(key in meta.properties)) meta.properties[key] = value;
    }
  }

  // Promote well-known Lexica properties
  meta.uuid = meta.properties.uuid || null;
  meta.type = meta.properties.type || null;
  meta.tags = meta.properties.tags
    ? meta.properties.tags.split(",").map((t) => t.trim()).filter(Boolean)
    : [];
  meta.company = meta.properties.company || null;
  meta.confidential = meta.properties.confidential || null;

  const warnings = [];
  if (!meta.properties["sdoc-version"]) {
    warnings.push("Missing sdoc-version in @meta (current format version is " + SDOC_FORMAT_VERSION + ")");
  }

  if (doc) {
    // @meta was inside the document scope, or beside it and folded in —
    // strip it from children
    const filteredChildren = doc.children.filter((_, index) => index !== metaIndex);
    const stripped = { ...doc, children: filteredChildren };
    return { nodes: [stripped], meta, warnings };
  }
  const bodyNodes = body.filter((_, index) => index !== metaIndex);
  return { nodes: bodyNodes, meta, warnings };
}

function collectParagraphText(nodes) {
  return nodes
    .filter((node) => node.type === "paragraph")
    .map((node) => node.text)
    .join("\n")
    .trim();
}

function renderTextParagraphs(text) {
  if (!text) {
    return "";
  }
  const paragraphs = text
    .split(/\n\s*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean);
  return paragraphs.map((chunk) => `<p class="sdoc-paragraph">${renderInline(chunk)}</p>`).join("\n");
}

function renderFragment(nodes, depth = 2) {
  return withSignpostScopes(nodes, () => nodes.map((node) => renderNode(node, depth)).join("\n"));
}

function buildConfidentialHtml(meta) {
  if (!meta || !meta.confidential) return "";
  const val = meta.confidential.trim();
  if (!val) return "";
  const entity = val.toLowerCase() === "true" ? meta.company : val;
  const text = entity
    ? `CONFIDENTIAL \u2014 ${escapeHtml(entity)}`
    : "CONFIDENTIAL";
  return `<div class="sdoc-confidential-notice">${text}</div>`;
}

const DEFAULT_STYLE = `
  :root {
    --sdoc-bg: #ffffff;
    --sdoc-fg: #2a2a2a;
    --sdoc-muted: #555555;
    --sdoc-accent: #c1662f;
    --sdoc-accent-soft: rgba(193, 102, 47, 0.12);
    --sdoc-border: rgba(127, 120, 112, 0.35);
  }

  body {
    margin: 0;
    color: var(--sdoc-fg);
    font-family: "Source Sans 3", "Noto Sans", "Segoe UI", "Helvetica Neue", "Arial", sans-serif;
    background: var(--sdoc-bg);
    height: 100vh;
    overflow: hidden;
  }

  .sdoc-shell {
    display: flex;
    flex-direction: column;
    height: 100%;
  }

  .sdoc-page-header,
  .sdoc-page-footer {
    background: var(--sdoc-bg);
    border-bottom: 1px solid var(--sdoc-border);
    padding: 16px 24px;
  }

  .sdoc-page-footer {
    border-top: 1px solid var(--sdoc-border);
    border-bottom: none;
    color: var(--sdoc-muted);
  }

  .sdoc-confidential-notice {
    background: rgba(187, 68, 68, 0.08);
    border-bottom: 1px solid rgba(187, 68, 68, 0.2);
    color: rgba(160, 40, 40, 0.85);
    text-align: center;
    padding: 5px 24px;
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.12em;
    text-transform: uppercase;
  }

  .sdoc-main {
    flex: 1;
    overflow: auto;
  }

  main {
    width: 100%;
    max-width: none;
    margin: 0;
    padding: clamp(20px, 2.5vw, 36px) clamp(24px, 4vw, 72px) clamp(28px, 4vw, 56px);
    box-sizing: border-box;
  }

  .sdoc-heading {
    margin: 1.6rem 0 0.5rem;
    font-weight: 700;
    letter-spacing: 0.01em;
  }

  .sdoc-depth-1 { font-size: 2.2rem; border-bottom: 2px solid var(--sdoc-border); padding-bottom: 0.4rem; }
  .sdoc-depth-2 { font-size: 1.8rem; color: var(--sdoc-fg); }
  .sdoc-depth-3 { font-size: 1.5rem; color: var(--sdoc-fg); }
  .sdoc-depth-4 { font-size: 1.2rem; color: var(--sdoc-muted); letter-spacing: 0.04em; }
  .sdoc-depth-5, .sdoc-depth-6 { font-size: 1rem; color: var(--sdoc-muted); letter-spacing: 0.04em; }

  .sdoc-paragraph {
    margin: 0.6rem 0;
    line-height: 1.6;
  }

  .sdoc-scope-children > .sdoc-scope {
    padding-left: 1.5rem;
  }

  .sdoc-list-item-body > .sdoc-paragraph:first-child {
    margin-top: 0.2rem;
  }

  .sdoc-scope-noheading .sdoc-list-item-body > .sdoc-paragraph:first-child {
    margin-top: 0;
  }

  .sdoc-blockquote {
    border-left: 3px solid var(--sdoc-border);
    padding: 0.4rem 1rem;
    margin: 1rem 0;
    color: var(--sdoc-muted);
  }

  .sdoc-blockquote .sdoc-paragraph {
    margin: 0.4rem 0;
  }

  .sdoc-rule {
    border: none;
    border-top: 1px solid var(--sdoc-border);
    margin: 1.4rem 0;
  }

  .sdoc-table {
    border-collapse: separate;
    border-spacing: 0;
    width: 100%;
    margin: 1rem 0;
    border: 1px solid var(--sdoc-border);
    border-radius: 10px;
    overflow: hidden;
  }

  .sdoc-table-th {
    background: rgba(0, 0, 0, 0.06);
    font-weight: 600;
    text-align: left;
    padding: 10px 14px;
    border-bottom: 1px solid var(--sdoc-border);
  }

  .sdoc-table-td {
    padding: 8px 14px;
    border-bottom: 1px solid rgba(127, 120, 112, 0.15);
  }

  .sdoc-table-body tr:nth-child(even) {
    background: rgba(0, 0, 0, 0.025);
  }

  .sdoc-table-body tr:last-child .sdoc-table-td {
    border-bottom: none;
  }

  td.sdoc-formula-cell {
    font-variant-numeric: tabular-nums;
    font-weight: 600;
    color: #2a7a8a !important;
    cursor: help;
    border-bottom: 1px dotted #2a7a8a40;
  }
  td.sdoc-formula-error {
    color: #c33 !important;
    font-style: italic;
    cursor: help;
  }

  .sdoc-table-borderless,
  .sdoc-table-borderless th,
  .sdoc-table-borderless td {
    border: none;
  }

  .sdoc-table-borderless tr:nth-child(even) td {
    background: none;
  }

  .sdoc-task {
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .sdoc-task-box {
    width: 1rem;
    height: 1rem;
    margin: 0;
    accent-color: var(--sdoc-accent);
  }

  .sdoc-task-label {
    display: inline-block;
  }

  .sdoc-list {
    margin: 0.8rem 0 0.8rem;
  }

  .sdoc-list-bullet {
    padding-left: 1.4rem;
    list-style: disc;
  }

  .sdoc-list-bullet .sdoc-list-bullet {
    list-style: circle;
  }

  .sdoc-list-number {
    list-style: none;
    padding-left: 0;
    margin-left: 0;
    counter-reset: sdoc-item;
  }

  .sdoc-list-number .sdoc-list-number {
    margin-left: 1.4rem;
  }

  .sdoc-list-number > .sdoc-list-item {
    counter-increment: sdoc-item;
    position: relative;
    padding-left: 2rem;
    margin: 0.4rem 0 0.8rem;
  }

  .sdoc-list-number > .sdoc-list-item::before {
    content: counters(sdoc-item, ".") ".";
    position: absolute;
    left: 0;
    top: 0.2rem;
    color: var(--sdoc-muted);
    font-weight: 600;
  }

  .sdoc-list-item {
    margin: 0.4rem 0 0.8rem;
  }

  .sdoc-list-item-text {
    line-height: 1.6;
  }

  .sdoc-ref {
    color: var(--sdoc-accent);
    text-decoration: none;
    border-bottom: 1px solid var(--sdoc-accent-soft);
  }

  .sdoc-ref:hover {
    border-bottom-color: var(--sdoc-accent);
  }

  .sdoc-link {
    color: var(--sdoc-accent);
    text-decoration: underline;
    text-decoration-color: var(--sdoc-accent-soft);
    text-underline-offset: 2px;
  }

  .sdoc-link:hover {
    text-decoration-color: var(--sdoc-accent);
  }

  .sdoc-inline-code {
    font-family: "JetBrains Mono", "Fira Code", "Source Code Pro", monospace;
    font-size: 0.95em;
    background: rgba(0, 0, 0, 0.06);
    border: 1px solid var(--sdoc-border);
    border-radius: 4px;
    padding: 0 0.2em;
  }

  .sdoc-mark {
    border-radius: 3px;
    padding: 0.05em 0.3em;
    font-weight: 500;
  }
  .sdoc-mark-positive  { background-color: rgba(34, 139, 34, 0.15); color: #166016; }
  .sdoc-mark-neutral   { background-color: rgba(59, 130, 195, 0.15); color: #245d8a; }
  .sdoc-mark-note      { background-color: rgba(190, 170, 0, 0.15); color: #6b5d00; }
  .sdoc-mark-caution   { background-color: rgba(217, 130, 10, 0.18); color: #8a5000; }
  .sdoc-mark-warning   { background-color: rgba(245, 115, 0, 0.20); color: #c05600; }
  .sdoc-mark-negative  { background-color: rgba(210, 25, 25, 0.18); color: #a81414; }
  .sdoc-mark-highlight { background-color: rgba(255, 255, 0, 0.75); }

  .sdoc-broken-ref, .sdoc-link.sdoc-broken-link {
    color: #c33;
    text-decoration: wavy underline #c33;
    text-underline-offset: 2px;
    background: rgba(204, 51, 51, 0.08);
    border-radius: 2px;
    padding: 0 0.15em;
  }
  .sdoc-broken-icon {
    font-size: 0.75em;
    margin-right: 0.15em;
  }

  .sdoc-citation-group {
    font-size: 0.8em;
    line-height: 1;
    vertical-align: super;
  }

  .sdoc-citation-ref {
    color: var(--sdoc-accent);
    text-decoration: none;
    cursor: pointer;
  }

  .sdoc-citation-ref:hover {
    text-decoration: underline;
  }

  .sdoc-citations {
    margin: 1.5rem 0;
    padding: 1rem 0 0.5rem 0;
    border-top: 1px solid var(--sdoc-border);
    list-style: none;
    counter-reset: none;
  }

  .sdoc-citation-entry {
    margin: 0.4rem 0;
    padding-left: 2.5rem;
    position: relative;
    line-height: 1.6;
    font-size: 0.92em;
  }

  .sdoc-citation-entry::before {
    content: "[" attr(value) "]";
    position: absolute;
    left: 0;
    color: var(--sdoc-muted);
    font-weight: 600;
    font-size: 0.9em;
  }

  .sdoc-citation-unreferenced {
    opacity: 0.6;
  }

  .sdoc-citation-backlink {
    color: var(--sdoc-accent);
    text-decoration: none;
    margin-left: 0.3em;
    font-size: 0.85em;
  }

  .sdoc-citation-backlink:hover {
    text-decoration: underline;
  }

  .sdoc-image {
    display: inline-block;
    max-width: 100%;
    border-radius: 10px;
    border: 1px solid var(--sdoc-border);
    margin: 0.4rem 0;
    vertical-align: top;
  }

  .sdoc-image + .sdoc-image {
    margin-left: 0.5%;
  }

  .sdoc-svg-block {
    margin: 0.6rem 0;
    text-align: center;
  }

  .sdoc-svg-block svg {
    max-width: 100%;
    height: auto;
  }

  .sdoc-code {
    background: rgba(22, 21, 19, 0.06);
    border: 1px solid var(--sdoc-border);
    border-radius: 10px;
    padding: 12px 14px;
    overflow-x: auto;
    font-family: "JetBrains Mono", "Fira Code", "Source Code Pro", monospace;
    font-size: 0.9rem;
  }

  .sdoc-code code {
    background: none;
    border: none;
    padding: 0;
  }

  .sdoc-errors {
    background: rgba(187, 112, 68, 0.12);
    border: 1px solid rgba(187, 112, 68, 0.4);
    padding: 12px 16px;
    border-radius: 10px;
    margin-bottom: 1.5rem;
  }

  .sdoc-errors ul {
    margin: 0.6rem 0 0;
    padding-left: 1.2rem;
  }

  .sdoc-data-label {
    position: absolute;
    top: 6px;
    left: 8px;
    z-index: 1;
    font-size: 0.65rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    padding: 1px 5px;
    border-radius: 3px;
    background: rgba(59, 130, 195, 0.15);
    color: #3b82c3;
    pointer-events: none;
  }

  /* Collapsible scope toggles */
  .sdoc-heading:has(.sdoc-toggle) {
    position: relative;
  }

  .sdoc-toggle {
    position: absolute;
    left: -1.4em;
    top: 0;
    bottom: 0;
    width: 1.2em;
    cursor: pointer;
    opacity: 0;
    transition: opacity 0.15s;
  }

  .sdoc-toggle::before {
    content: '';
    display: block;
    width: 0.45em;
    height: 0.45em;
    border-right: 2px solid var(--sdoc-muted);
    border-bottom: 2px solid var(--sdoc-muted);
    transition: transform 0.15s;
    transform: rotate(45deg);
    position: absolute;
    top: 0.18em;
    left: 50%;
    margin-left: -0.3em;
  }

  .sdoc-scope:hover > .sdoc-heading > .sdoc-toggle {
    opacity: 1;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-heading > .sdoc-toggle {
    opacity: 0.6;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-heading > .sdoc-toggle::before {
    transform: rotate(-45deg);
    margin-left: -0.15em;
  }

  .sdoc-scope.sdoc-collapsed > .sdoc-scope-children {
    display: none;
  }

  /* Signposts (@about, @not-about, @related-resources, @reading-guide,
     @editing-guide) — rendered with a distinct, subdued style so readers can
     tell at a glance this is about the document, not body content. The rules
     target .sdoc-meta-section, the class @about carried before the other
     signposts existed, so stylesheets written against it keep working; every
     signpost also carries sdoc-signpost and sdoc-signpost-<id> as hooks. */
  .sdoc-scope.sdoc-meta-section {
    position: relative;
    margin: 1.2rem 3rem 1.6rem 3rem;
    padding: 0.7rem 1rem 0.7rem 1rem;
    background: rgba(127, 120, 112, 0.06);
    border: 1px dashed var(--sdoc-border);
    border-left: 3px solid var(--sdoc-muted);
    border-radius: 6px;
    color: var(--sdoc-muted);
    font-size: 0.95em;
  }

  .sdoc-meta-section .sdoc-heading {
    margin-top: 0.2rem;
    color: var(--sdoc-muted);
    font-weight: 600;
    border-bottom: none;
  }

  .sdoc-meta-section .sdoc-paragraph {
    margin: 0.3rem 0;
    font-style: italic;
  }

  .sdoc-meta-section .sdoc-scope-children > .sdoc-scope {
    padding-left: 0;
  }

  /* Place the collapse toggle in the gutter to the LEFT of the meta
     box (in the space created by margin-left), not on the colored
     left border. Default is left: -1.4em which lands on the border. */
  .sdoc-meta-section > .sdoc-heading > .sdoc-toggle {
    left: -2.6em;
  }

  /* The structured part of @related-resources and @reading-guide is data, not
     commentary: keep it upright and at full contrast. */
  .sdoc-signpost .sdoc-table {
    font-style: normal;
    color: var(--sdoc-fg);
  }

`;

const PRINT_STYLE = `
  .sdoc-code-wrap {
    position: relative;
  }
  .sdoc-copy-btn {
    background: transparent;
    border: none;
    border-radius: 4px;
    cursor: pointer;
    font-size: 0.85rem;
    line-height: 1;
    padding: 2px 6px;
    color: inherit;
  }
  .sdoc-code-wrap .sdoc-copy-btn {
    position: absolute;
    top: 6px;
    right: 6px;
    z-index: 1;
    opacity: 0;
    transition: opacity 0.15s;
  }
  .sdoc-code-wrap:hover .sdoc-copy-btn {
    opacity: 0.75;
  }
  .sdoc-code-wrap .sdoc-copy-btn:hover {
    opacity: 1 !important;
  }
  .sdoc-copyable {
    white-space: nowrap;
  }
  .sdoc-copy-inline {
    font-size: 0.8em;
    padding: 0 0.15em;
    opacity: 0.45;
    vertical-align: baseline;
    transition: opacity 0.15s;
  }
  .sdoc-copy-inline:hover {
    opacity: 1;
  }
  @media print {
    html {
      font-size: 80%;
    }
    .sdoc-copy-btn, .sdoc-toggle {
      display: none;
    }
    .sdoc-scope.sdoc-collapsed > .sdoc-scope-children {
      display: block;
    }
    body {
      height: auto;
      overflow: visible;
    }
    .sdoc-shell {
      height: auto;
    }
    .sdoc-main {
      overflow: visible;
    }
    .sdoc-code {
      white-space: pre-wrap;
      word-wrap: break-word;
      overflow-x: visible;
    }
    .sdoc-code code {
      white-space: pre-wrap;
      word-wrap: break-word;
    }
    .sdoc-mark { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    .sdoc-table { break-inside: avoid; }
    .sdoc-code { break-inside: avoid; }
    .sdoc-blockquote { break-inside: avoid; }
  }
`;

const COLLAPSE_SCRIPT = `document.addEventListener("click",function(e){if(!e.target.classList.contains("sdoc-toggle"))return;e.stopPropagation();var s=e.target.closest(".sdoc-scope");if(s)s.classList.toggle("sdoc-collapsed")});`;

const COPY_SCRIPT = `document.addEventListener("click",function(e){var b=e.target.closest(".sdoc-copy-btn");if(!b)return;e.stopPropagation();e.preventDefault();var t=b.getAttribute("data-copy");if(t===null){var w=b.closest(".sdoc-code-wrap");if(!w)return;var c=w.querySelector("code");if(!c)return;t=c.textContent}if(navigator.clipboard){navigator.clipboard.writeText(t).then(function(){b.textContent="\\u2713";setTimeout(function(){b.textContent="\\u29C9"},1500)})}else{var a=document.createElement("textarea");a.value=t;a.style.position="fixed";a.style.opacity="0";document.body.appendChild(a);a.select();document.execCommand("copy");document.body.removeChild(a);b.textContent="\\u2713";setTimeout(function(){b.textContent="\\u29C9"},1500)}});`;

const MERMAID_CDN = "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js";
const KATEX_CDN_CSS = "https://cdn.jsdelivr.net/npm/katex@0.16/dist/katex.min.css";
const HLJS_CDN = "https://cdn.jsdelivr.net/npm/@highlightjs/cdn-assets@11.11.1/highlight.min.js";

// Custom highlight.js grammar for SDOC language – registered before highlightElement calls
const HLJS_SDOC_GRAMMAR = `hljs.registerLanguage('sdoc',function(hljs){return{name:'SDOC',aliases:['sdoc'],contains:[
hljs.COMMENT('^\\\\s*//','$'),
{className:'section',begin:'^\\\\s*#+\\\\s+',end:'$',contains:[
  {className:'symbol',begin:'@[A-Za-z_][A-Za-z0-9_-]*'}
]},
{className:'meta',begin:'^\\\\s*@[A-Za-z_][A-Za-z0-9_-]*',end:'(?=\\\\s*\\\\{|$)'},
{className:'code',begin:'\`\`\`',end:'\`\`\`',contains:[hljs.BACKSLASH_ESCAPE]},
{className:'code',begin:'\`[^\`]+\`'},
{className:'string',begin:'\\\\[',end:'\\\\]\\\\([^)]*\\\\)',contains:[
  {className:'link',begin:'\\\\(',end:'\\\\)'}
]},
{className:'keyword',begin:'\\\\{[!?+\\\\-=~^]',end:'[!?+\\\\-=~^]\\\\}'},
{className:'keyword',begin:'\\\\{\\\\[(?:\\\\.|#|\\\\d+|table|citations)\\\\]'},
{className:'strong',begin:'\\\\*\\\\*',end:'\\\\*\\\\*'},
{className:'emphasis',begin:'(?<!\\\\*)\\\\*(?!\\\\*)',end:'\\\\*(?!\\\\*)'},
{className:'deletion',begin:'~~',end:'~~'},
{className:'bullet',begin:'^\\\\s*[-]\\\\s'},
{className:'bullet',begin:'^\\\\s*\\\\d+[.)]\\\\ '},
{className:'quote',begin:'^\\\\s*>',end:'$'},
{className:'symbol',begin:'(?<!\\\\\\\\)@[A-Za-z_][A-Za-z0-9_-]*'},
{className:'attr',begin:'[A-Za-z_][A-Za-z0-9_-]*(?=\\\\s*:)',end:':',excludeEnd:true}
]}});`;

// Highlight.js GitHub light theme (inline so it works inside shadow DOM in the web viewer)
const HLJS_LIGHT_CSS = "pre code.hljs{display:block;overflow-x:auto;padding:1em}code.hljs{padding:3px 5px}.hljs{color:#24292e;background:#fff}.hljs-doctag,.hljs-keyword,.hljs-meta .hljs-keyword,.hljs-template-tag,.hljs-template-variable,.hljs-type,.hljs-variable.language_{color:#d73a49}.hljs-title,.hljs-title.class_,.hljs-title.class_.inherited__,.hljs-title.function_{color:#6f42c1}.hljs-attr,.hljs-attribute,.hljs-literal,.hljs-meta,.hljs-number,.hljs-operator,.hljs-selector-attr,.hljs-selector-class,.hljs-selector-id,.hljs-variable{color:#005cc5}.hljs-meta .hljs-string,.hljs-regexp,.hljs-string{color:#032f62}.hljs-built_in,.hljs-symbol{color:#e36209}.hljs-code,.hljs-comment,.hljs-formula{color:#6a737d}.hljs-name,.hljs-quote,.hljs-selector-pseudo,.hljs-selector-tag{color:#22863a}.hljs-subst{color:#24292e}.hljs-section{color:#005cc5;font-weight:700}.hljs-bullet{color:#735c0f}.hljs-emphasis{color:#24292e;font-style:italic}.hljs-strong{color:#24292e;font-weight:700}.hljs-addition{color:#22863a;background-color:#f0fff4}.hljs-deletion{color:#b31d28;background-color:#ffeef0}";
// Highlight.js GitHub dark theme color overrides, keyed on dark mode by darkHighlightCss
const HLJS_DARK_COLORS_CSS =".hljs{color:#c9d1d9;background:transparent}.hljs-doctag,.hljs-keyword,.hljs-meta .hljs-keyword,.hljs-template-tag,.hljs-template-variable,.hljs-type,.hljs-variable.language_{color:#ff7b72}.hljs-title,.hljs-title.class_,.hljs-title.class_.inherited__,.hljs-title.function_{color:#d2a8ff}.hljs-attr,.hljs-attribute,.hljs-literal,.hljs-meta,.hljs-number,.hljs-operator,.hljs-selector-attr,.hljs-selector-class,.hljs-selector-id,.hljs-variable{color:#79c0ff}.hljs-meta .hljs-string,.hljs-regexp,.hljs-string{color:#a5d6ff}.hljs-built_in,.hljs-symbol{color:#ffa657}.hljs-code,.hljs-comment,.hljs-formula{color:#8b949e}.hljs-name,.hljs-quote,.hljs-selector-pseudo,.hljs-selector-tag{color:#7ee787}.hljs-subst{color:#c9d1d9}.hljs-section{color:#1f6feb;font-weight:700}.hljs-bullet{color:#f2cc60}.hljs-emphasis{color:#c9d1d9;font-style:italic}.hljs-strong{color:#c9d1d9;font-weight:700}.hljs-addition{color:#aff5b4;background-color:#033a16}.hljs-deletion{color:#ffdcd7;background-color:#67060c}";

// --- Colour scheme ---
// A rendered document carries data-sdoc-theme="light" or "dark" on its root
// element, and that attribute is the one hook a stylesheet needs for dark mode:
// the standalone page sets it from the reader's system setting, or from a
// forced colorScheme, and the VS Code preview from the editor's theme. The
// dark palette below is keyed on it, so a document looks the same in both.
//
// The selectors are weighed against the stylesheets around them. The palette
// is `:root[data-sdoc-theme="dark"]`, which outranks a stylesheet's plain
// `:root` palette, as the preview's dark theme always has. The element rules
// are `[data-sdoc-theme="dark"] .x`, which outrank a stylesheet's `.x` but not
// the preview's high-contrast rules (`body.vscode-high-contrast .x`). And it
// is all placed before any appended stylesheet, so a rule there with the same
// selector wins without having to outrank sdoc's.
//
// Screen only, and the attribute turns light while printing, so print and PDF
// stay light.
const COLOR_SCHEMES = new Set(["auto", "light", "dark"]);

const DARK_STYLE = `
  @media screen {
    :root[data-sdoc-theme="dark"] {
      color-scheme: dark;
      --sdoc-bg: #1e1e1e;
      --sdoc-fg: #d4d4d4;
      --sdoc-muted: #9d9d9d;
      --sdoc-accent: #e0934a;
      --sdoc-accent-soft: rgba(224, 147, 74, 0.15);
      --sdoc-border: rgba(255, 255, 255, 0.12);
    }

    [data-sdoc-theme="dark"] .sdoc-table-th {
      background: rgba(255, 255, 255, 0.06);
    }

    [data-sdoc-theme="dark"] .sdoc-table-body tr:nth-child(even) {
      background: rgba(255, 255, 255, 0.03);
    }

    [data-sdoc-theme="dark"] .sdoc-table-td {
      border-bottom-color: rgba(255, 255, 255, 0.06);
    }

    [data-sdoc-theme="dark"] .sdoc-inline-code {
      background: rgba(255, 255, 255, 0.08);
    }

    [data-sdoc-theme="dark"] .sdoc-code {
      background: rgba(255, 255, 255, 0.06);
    }

    [data-sdoc-theme="dark"] .sdoc-confidential-notice {
      background: rgba(187, 68, 68, 0.15);
      border-bottom-color: rgba(187, 68, 68, 0.35);
      color: rgba(235, 120, 120, 0.9);
    }

    [data-sdoc-theme="dark"] .sdoc-errors {
      background: rgba(187, 112, 68, 0.18);
      border-color: rgba(187, 112, 68, 0.5);
    }

    [data-sdoc-theme="dark"] .sdoc-broken-ref, [data-sdoc-theme="dark"] .sdoc-link.sdoc-broken-link {
      color: #f77;
      text-decoration-color: #f77;
      background: rgba(255, 119, 119, 0.1);
    }

    [data-sdoc-theme="dark"] td.sdoc-formula-cell {
      color: #5cc6d0 !important;
      border-bottom-color: rgba(92, 198, 208, 0.25);
    }

    [data-sdoc-theme="dark"] td.sdoc-formula-error {
      color: #f77 !important;
    }
  }
`;

// HLJS_DARK_COLORS_CSS with every selector put under dark mode, on screen.
function darkHighlightCss() {
  const keyed = HLJS_DARK_COLORS_CSS.replace(/([^{}]+)\{/g, (match, selectors) =>
    selectors.split(",").map((s) => `[data-sdoc-theme="dark"] ${s.trim()}`).join(",") + "{");
  return `@media screen{${keyed}}`;
}

// The value data-sdoc-theme is written with. "auto" starts light, so a page
// whose script cannot run is light throughout rather than half dark.
function initialTheme(colorScheme) {
  return colorScheme === "dark" ? "dark" : "light";
}

// Keeps data-sdoc-theme right while the page is open: the reader's system
// setting for "auto", following it when it changes, and light while printing
// in either mode, so a stylesheet keyed on the attribute never prints dark.
// In <head>, so it runs before the body paints. "light" needs none.
function colorSchemeScript(colorScheme) {
  if (colorScheme === "light") return "";
  const current = colorScheme === "dark"
    ? `function current(){return "dark";}`
    : `var q=window.matchMedia&&window.matchMedia("(prefers-color-scheme: dark)");` +
      `function current(){return q&&q.matches?"dark":"light";}` +
      `if(q&&q.addEventListener)q.addEventListener("change",set);else if(q&&q.addListener)q.addListener(set);`;
  return `\n<script>(function(){var r=document.documentElement;` +
    `function set(){r.setAttribute("data-sdoc-theme",current());}${current}set();` +
    `window.addEventListener("beforeprint",function(){r.setAttribute("data-sdoc-theme","light");});` +
    `window.addEventListener("afterprint",set);})();</script>`;
}

function hasMermaidBlocks(nodes) {
  for (const node of nodes) {
    if (node.type === "code" && node.lang === "mermaid") return true;
    if (node.children && hasMermaidBlocks(node.children)) return true;
    if (node.items) {
      for (const item of node.items) {
        if (item.children && hasMermaidBlocks(item.children)) return true;
      }
    }
  }
  return false;
}

function hasHighlightableCodeBlocks(nodes) {
  for (const node of nodes) {
    if (node.type === "code" && node.lang && node.lang !== "mermaid" && node.lang !== "math" && node.lang !== "svg") return true;
    if (node.children && hasHighlightableCodeBlocks(node.children)) return true;
    if (node.items) {
      for (const item of node.items) {
        if (item.children && hasHighlightableCodeBlocks(item.children)) return true;
      }
    }
  }
  return false;
}

// The title scope gets the root styling: the root, once the scopes beside it
// are folded in, or, without a single root, the first top-level node that is
// not a reserved or :comment scope, when that node is a scope.
function renderBodyNodes(nodes) {
  const body = foldRootSiblings(nodes);
  const title = body.find((node) => !isRootSibling(node));
  return withSignpostScopes(body, () => body
    .map((node) => {
      if (node.type === "scope" && node === title) {
        return renderScope(node, 1, true);
      }
      return renderNode(node, 1);
    })
    .join("\n"));
}

// The signposts a render drops, as ids, resolved from its options in
// three steps:
//   1. Start from SIGNPOSTS: only the exportVisible sections are kept.
//   2. `includeSignposts: true` keeps every section. When `includeSignposts` is not
//      given, `includeAbout: true` keeps @about as well.
//   3. `signposts`, a map from id to true (keep) or false (drop),
//      overrides single sections on top of that.
// Ids are matched case-insensitively. Unknown ids and non-boolean values are
// ignored, in keeping with renderers that never throw.
function hiddenSignposts(options = {}) {
  const keep = new Set(SIGNPOST_IDS.filter((id) => SIGNPOSTS[id].exportVisible));
  if (options.includeSignposts === true) {
    for (const id of SIGNPOST_IDS) keep.add(id);
  } else if (options.includeSignposts === undefined && options.includeAbout === true) {
    keep.add("about");
  }
  const overrides = options.signposts;
  if (overrides && typeof overrides === "object") {
    for (const [key, value] of Object.entries(overrides)) {
      const id = key.toLowerCase();
      if (!SIGNPOSTS[id] || typeof value !== "boolean") continue;
      if (value) keep.add(id);
      else keep.delete(id);
    }
  }
  return SIGNPOST_IDS.filter((id) => !keep.has(id));
}

function applySignpostOptions(nodes, options) {
  const hidden = hiddenSignposts(options);
  return hidden.length ? stripSignposts(nodes, hidden) : nodes;
}

function renderHtmlBody(text, options = {}) {
  const parsed = parseSdoc(text);
  const metaResult = extractMeta(parsed.nodes);
  const savedOptions = _renderOptions;
  const savedRefTargets = _refTargets;
  _renderOptions = {};
  // Built from the whole document, before signposts are dropped, so a
  // reference reads the same in an export as in the preview.
  _refTargets = refTargetsFor(metaResult.nodes, options);
  // HTML output is "export-shape" by default: the signposts meant for
  // someone deciding whether to read, or for an editor, are dropped, and
  // @reading-guide stays. The preview path in extension.js passes
  // `includeSignposts: true` to keep them all visible during authoring;
  // `signposts` picks single sections (see hiddenSignposts).
  const renderNodes = applySignpostOptions(metaResult.nodes, options);
  const citationData = buildCitationNumbering(renderNodes);
  _citationNumbering = citationData.numbering;
  _citationDefinitions = citationData.definitions;
  const result = renderBodyNodes(renderNodes);
  _citationNumbering = new Map();
  _citationDefinitions = new Map();
  _refTargets = savedRefTargets;
  _renderOptions = savedOptions;
  return result;
}

function renderHtmlDocumentFromParsed(parsed, title, options = {}) {
  _renderOptions = options.renderOptions ?? {};
  // Built from the whole document, before signposts are dropped, so a
  // reference reads the same in an export as in the preview. Kept until the
  // header and footer are rendered, since a reference there points into the body.
  _refTargets = refTargetsFor(parsed.nodes, options);
  // An exported file is normally sent to someone who has already been asked
  // to read it and will not edit it, so by default the signposts for
  // discovery (@about, @not-about, @related-resources) and for editors
  // (@editing-guide) are dropped. @reading-guide serves that reader and stays.
  // The live preview opts in to everything with `includeSignposts: true`, and
  // `signposts` picks single sections (see hiddenSignposts).
  const renderNodes = applySignpostOptions(parsed.nodes, options);
  const citationData = buildCitationNumbering(renderNodes);
  _citationNumbering = citationData.numbering;
  _citationDefinitions = citationData.definitions;
  const body = renderBodyNodes(renderNodes);
  _citationNumbering = new Map();
  _citationDefinitions = new Map();
  _renderOptions = {};
  const errorHtml = renderErrors(parsed.errors);

  const meta = options.meta ?? {};
  const config = options.config ?? {};
  const confidentialHtml = buildConfidentialHtml(meta);
  const headerHtml = meta.headerNodes ? renderFragment(meta.headerNodes, 2)
    : meta.headerText ? renderTextParagraphs(meta.headerText)
    : renderTextParagraphs(config.header);
  const companyHtml = meta.company
    ? `<span class="sdoc-company-footer">${escapeHtml(meta.company)}</span>`
    : "";
  const footerHtml = meta.footerNodes ? renderFragment(meta.footerNodes, 2)
    : meta.footerText ? renderTextParagraphs(meta.footerText)
    : renderTextParagraphs(config.footer);
  _refTargets = new Map();
  // A specific footer (footer: meta, or config.footer) overrides the company
  // auto-footer so the two do not stack into a doubled footer. The company name
  // is used only as the fallback footer when no footer text is provided.
  const footerContent = footerHtml || companyHtml;

  const cssBase = options.cssOverride ?? DEFAULT_STYLE;
  // "auto" follows the reader's system setting; "light" and "dark" force one,
  // for an output that must look the same whoever opens it. An unknown value
  // is "auto", in keeping with renderers that never throw.
  const colorScheme = COLOR_SCHEMES.has(options.colorScheme) ? options.colorScheme : "auto";
  // Between the base stylesheet and the appended ones: see DARK_STYLE.
  const darkCss = colorScheme === "light" ? "" : DARK_STYLE;
  const cssAppend = options.cssAppend ? `\n${options.cssAppend}\n${PRINT_STYLE}` : `\n${PRINT_STYLE}`;
  const builtinScript = COLLAPSE_SCRIPT + COPY_SCRIPT;
  const scriptTag = options.script ? `\n<script>${options.script}</script>` : `\n<script>${builtinScript}</script>`;
  // A diagram follows the page unless the caller names a theme. It is drawn
  // once, so "auto" reads the attribute as it stands when the page loads.
  const mermaidTheme = options.mermaidTheme ?? (colorScheme === "dark" ? "dark" : colorScheme === "light" ? "neutral" : "auto");
  const mermaidInit = mermaidTheme === "auto"
    ? `var isDark=document.documentElement.getAttribute("data-sdoc-theme")==="dark";mermaid.initialize({startOnLoad:true,theme:isDark?"dark":"neutral",themeCSS:".node rect, .node polygon, .node circle { rx: 4; ry: 4; }"});`
    : `mermaid.initialize({startOnLoad:true,theme:"${mermaidTheme}",themeCSS:".node rect, .node polygon, .node circle { rx: 4; ry: 4; }"});`;
  const mermaidScript = hasMermaidBlocks(renderNodes)
    ? `\n<script src="${MERMAID_CDN}"></script>\n<script>${mermaidInit}</script>`
    : "";
  const katexCssTag = body.includes('class="katex"')
    ? `\n<link rel="stylesheet" href="${KATEX_CDN_CSS}" />`
    : "";
  const hasHljs = hasHighlightableCodeBlocks(renderNodes);
  // Highlight.js CSS is inlined (not a <link>) so it is extracted by parseDocHtml in the web viewer
  // and applied inside shadow DOM. Its dark colours follow data-sdoc-theme, like DARK_STYLE.
  const hljsCssInline = hasHljs
    ? `\n${HLJS_LIGHT_CSS}\n.sdoc-code code.hljs{padding:0;background:transparent}${colorScheme === "light" ? "" : `\n${darkHighlightCss()}`}`
    : "";
  const hljsScript = hasHljs
    ? `\n<script src="${HLJS_CDN}"></script>\n<script>${HLJS_SDOC_GRAMMAR}\ndocument.querySelectorAll('pre.sdoc-code code[class*="language-"]').forEach(function(b){hljs.highlightElement(b);});</script>`
    : "";

  return `<!DOCTYPE html>
<html lang="en" data-sdoc-theme="${initialTheme(colorScheme)}">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />${colorSchemeScript(colorScheme)}
<title>${escapeHtml(title)}</title>
<style>
${cssBase}${darkCss}${cssAppend}${hljsCssInline}
</style>${katexCssTag}
</head>
<body>
  <div class="sdoc-shell">
    ${confidentialHtml}
    ${headerHtml ? `<header class="sdoc-page-header">${headerHtml}</header>` : ""}
    <div class="sdoc-main">
      <main>
        ${errorHtml}
        ${body}
      </main>
    </div>
    ${footerContent ? `<footer class="sdoc-page-footer">${footerContent}</footer>` : ""}
  </div>${scriptTag}${mermaidScript}${hljsScript}
</body>
</html>`;
}

function renderHtmlDocument(text, title, options = {}) {
  const parsed = parseSdoc(text);
  const metaResult = extractMeta(parsed.nodes);
  return renderHtmlDocumentFromParsed({ nodes: metaResult.nodes, errors: parsed.errors }, title, {
    ...options,
    meta: metaResult.meta
  });
}

function formatSdoc(text, indentStr = "    ") {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  const result = [];
  let depth = 0;
  let inCodeBlock = false;
  let codeFenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    // Blank lines — emit empty, no depth change
    if (trimmed === "") {
      result.push("");
      continue;
    }

    // Inside code block — pass through raw
    if (inCodeBlock) {
      const closeMatch = trimmed.match(/^(`{3,})\s*$/);
      if (closeMatch && closeMatch[1].length >= codeFenceLen) {
        inCodeBlock = false;
        codeFenceLen = 0;
        result.push(indentStr.repeat(depth) + trimmed);
      } else {
        result.push(line);
      }
      continue;
    }

    // Code fence opening
    if (isFenceStart(trimmed)) {
      const openMatch = trimmed.match(/^(`{3,})/);
      codeFenceLen = openMatch ? openMatch[1].length : 3;
      result.push(indentStr.repeat(depth) + trimmed);
      inCodeBlock = true;
      continue;
    }

    // Closing brace — decrement first, then indent
    if (trimmed === COMMAND_SCOPE_CLOSE) {
      depth = Math.max(0, depth - 1);
      result.push(indentStr.repeat(depth) + trimmed);
      continue;
    }

    // Inline block { content }
    if (tryParseInlineBlock(trimmed) !== null) {
      result.push(indentStr.repeat(depth) + trimmed);
      continue;
    }

    // Standalone opener: {, {[.], {[#], {[table], {[citations]
    if (trimmed === COMMAND_SCOPE_OPEN ||
        trimmed === COMMAND_LIST_BULLET ||
        trimmed === COMMAND_LIST_NUMBER ||
        isTableCommand(trimmed) ||
        isCitationsCommand(trimmed)) {
      result.push(indentStr.repeat(depth) + trimmed);
      depth++;
      continue;
    }

    // K&R line — heading or list item ending with opener
    const trailing = extractTrailingOpener(trimmed);
    if (trailing) {
      result.push(indentStr.repeat(depth) + trimmed);
      depth++;
      continue;
    }

    // Everything else — indent at current depth
    result.push(indentStr.repeat(depth) + trimmed);
  }

  return result.join("\n");
}

// --- Lexica utility functions ---

const KNOWN_TYPES = ["skill", "doc"];

function inferType(filename, meta) {
  if (meta && meta.type) return meta.type;
  const base = filename.replace(/\.sdoc$/i, "");
  const prefix = base.split("-")[0].toLowerCase();
  if (KNOWN_TYPES.includes(prefix)) return prefix;
  return null;
}

function slugify(text) {
  return text
    .replace(/[*~`_]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// A scope whose id is reserved (@meta and the signposts). It is one of those
// only at the reserved level (see getReservedLevel); deeper down it is an
// ordinary scope that the validator reports as misplaced.
function isReservedScope(node) {
  return Boolean(node && node.type === "scope" && node.id && RESERVED_SCOPE_IDS.has(node.id.toLowerCase()));
}

// The reserved scopes that are @meta or a signpost: those at the reserved level.
function reservedLevelScopes(nodes) {
  return new Set(getReservedLevel(nodes).filter(isReservedScope));
}

// A scope that may sit beside the root without making the root stop being the
// only one: a reserved scope (@meta and the signposts) or a :comment scope.
function isRootSibling(node) {
  if (node.type !== "scope") return false;
  return node.scopeType === "comment" || isReservedScope(node);
}

// The document's root scope: the only top-level scope left once the reserved
// and :comment scopes are set aside. Any other top-level content (a paragraph,
// a second scope) means there is no single root, and this returns null.
function getDocumentScope(nodes) {
  const body = nodes.filter((node) => !isRootSibling(node));
  if (body.length === 1 && body[0].type === "scope" && Array.isArray(body[0].children)) {
    return body[0];
  }
  return null;
}

// The nodes with the scopes written beside the root moved into it: those
// before the root go to the front of its children, those after it to the end.
// The root is copied, not changed. Without a single root, or with nothing
// beside it, the nodes come back as they are.
function foldRootSiblings(nodes) {
  const doc = getDocumentScope(nodes);
  if (!doc || nodes.length === 1) return nodes;
  return [{ ...doc, children: getReservedLevel(nodes) }];
}

// The text of the blocks, joined with a blank line. `headers: false` leaves
// out each table's header row.
function collectPlainText(nodes, { headers = true } = {}) {
  const parts = [];
  for (const node of nodes) {
    if (node.type === "paragraph") {
      parts.push(node.text);
    } else if (node.type === "list") {
      for (const item of node.items || []) {
        if (item.title) parts.push(item.title);
        if (item.children) parts.push(collectPlainText(item.children, { headers }));
      }
    } else if (node.type === "scope" && node.children) {
      parts.push(collectPlainText(node.children, { headers }));
    } else if (node.type === "code" && node.content) {
      parts.push(node.content);
    } else if (node.type === "blockquote" && node.text) {
      parts.push(node.text);
    } else if (node.type === "table") {
      if (headers && node.headers) parts.push(node.headers.join(" | "));
      if (node.rows) {
        for (const row of node.rows) parts.push(row.join(" | "));
      }
    }
  }
  return parts.filter(Boolean).join("\n\n");
}

function firstParagraphPreview(nodes, maxLen) {
  for (const node of nodes) {
    if (node.type === "paragraph" && node.text) {
      const text = node.text.trim();
      if (text.length <= maxLen) return text;
      const truncated = text.substring(0, maxLen);
      const lastSpace = truncated.lastIndexOf(" ");
      return (lastSpace > maxLen * 0.5 ? truncated.substring(0, lastSpace) : truncated) + "...";
    }
  }
  return "";
}

/**
 * Recursively collect all tagged (has @id) scope nodes from the content tree.
 * Skips @meta and the signposts, and what they contain. Used for deep section discovery — lets MCP clients
 * find sections nested inside top-level scopes (e.g. @pass-terminology inside
 * @pedantic-review inside @writing).
 */
function getAllTaggedScopes(nodes) {
  const result = [];
  const reserved = reservedLevelScopes(nodes);
  function walk(nodeList) {
    for (const node of nodeList) {
      if (node.type === "scope" && node.hasHeading) {
        // @meta and the signposts are skipped with everything inside them; a
        // reserved id deeper down is an ordinary scope.
        if (reserved.has(node)) continue;
        result.push(node);
        if (node.children) walk(node.children);
      }
    }
  }
  const doc = getDocumentScope(nodes);
  walk(doc ? doc.children : nodes);
  return result;
}

function listSections(nodes) {
  return getAllTaggedScopes(nodes).map((node) => ({
    id: node.id || null,
    derivedId: slugify(node.title),
    title: node.title,
    scopeType: node.scopeType || null,
    preview: firstParagraphPreview(node.children || [], 100)
  }));
}

function collectDataBlocks(children) {
  const data = [];
  for (const child of children) {
    if (child.type === "code" && child.dataFlag && child.data !== undefined) {
      data.push(child.data);
    }
  }
  return data;
}

function extractSection(nodes, sectionId) {
  const scopes = getAllTaggedScopes(nodes);

  function buildResult(node) {
    const data = collectDataBlocks(node.children || []);
    const result = { title: node.title, content: collectPlainText(node.children || []) };
    if (data.length) result.data = data;
    return result;
  }

  // First pass: match explicit @id (case-sensitive)
  for (const node of scopes) {
    if (node.id && node.id === sectionId) {
      return buildResult(node);
    }
  }

  // Second pass: match derived slug (case-insensitive)
  const lowerTarget = sectionId.toLowerCase();
  for (const node of scopes) {
    if (slugify(node.title).toLowerCase() === lowerTarget) {
      return buildResult(node);
    }
  }

  return null;
}

function extractDataBlocks(nodes) {
  const results = [];
  function walk(nodeList, scopeId, scopeType, scopeTitle) {
    for (const node of nodeList) {
      if (node.type === "code" && node.dataFlag && node.data !== undefined) {
        results.push({
          scopeId: scopeId || null,
          scopeType: scopeType || null,
          scopeTitle: scopeTitle || null,
          data: node.data
        });
      }
      if (node.type === "scope") {
        walk(node.children || [], node.id, node.scopeType, node.title);
      }
      if (node.type === "list" && node.items) {
        for (const item of node.items) {
          if (item.type === "scope") {
            walk(item.children || [], item.id, item.scopeType, item.title);
          }
        }
      }
    }
  }
  walk(nodes, null, null, null);
  return results;
}

function extractAbout(nodes) {
  for (const node of getReservedLevel(nodes)) {
    if (node.type === "scope" && node.id && node.id.toLowerCase() === "about") {
      const texts = (node.children || [])
        .filter((c) => c.type === "paragraph")
        .map((c) => c.text.trim());
      return texts.length ? texts.join(" ") : null;
    }
  }
  return null;
}

// The level reserved scopes live at: the root scope's children, with the
// scopes written beside the root in source order around them (`# Meta @meta { }`
// above `# Title { }` is common). Without a single root scope, the nodes
// themselves.
function getReservedLevel(nodes) {
  const doc = getDocumentScope(nodes);
  if (!doc) return nodes;
  const index = nodes.indexOf(doc);
  return [...nodes.slice(0, index), ...doc.children, ...nodes.slice(index + 1)];
}

// The top-level scope with a given signpost id, or null.
function findSignpostScope(nodes, id) {
  for (const node of getReservedLevel(nodes)) {
    if (node.type === "scope" && node.id && node.id.toLowerCase() === id) return node;
  }
  return null;
}

// Plain text of a signpost (paragraphs, list items and table rows, with
// inline markup left as written so links survive), or null when the id is not
// a signpost, or the section is absent or empty. A table's header is fixed by
// the section's model, so it is left out. Unlike extractAbout, blocks are
// joined with a blank line, not a space.
function extractSignpost(nodes, id) {
  const key = String(id || "").toLowerCase();
  if (!SIGNPOSTS[key]) return null;
  const scope = findSignpostScope(nodes, key);
  if (!scope || isSignpostEmpty(scope)) return null;
  return collectPlainText(scope.children || [], { headers: false }) || null;
}

// Every present, non-empty signpost as { [id]: text }.
function extractSignposts(nodes) {
  const result = {};
  for (const id of SIGNPOST_IDS) {
    const text = extractSignpost(nodes, id);
    if (text !== null) result[id] = text;
  }
  return result;
}

// Inline nodes minus whitespace-only text, for "this cell is exactly one X".
function significantInline(text) {
  return parseInline(text || "").filter((n) => !(n.type === "text" && !n.value.trim()));
}

function inlinePlainText(inlineNodes) {
  return inlineNodes
    .map((n) => (n.value !== undefined ? n.value : n.children ? inlinePlainText(n.children) : n.id ? "@" + n.id : ""))
    .join("");
}

// A cell of the form "@a, @b": the ids, or null when any token is not one reference.
function parseSectionsCell(cell) {
  const tokens = (cell || "").split(",").map((t) => t.trim());
  const ids = [];
  for (const token of tokens) {
    const inline = significantInline(token);
    if (inline.length !== 1 || inline[0].type !== "ref") return null;
    ids.push(inline[0].id);
  }
  return ids;
}

// Why a link cannot be a @related-resources entry, or null when it can. A
// resource is outside this document: another SDOC document or any file of the
// project by relative path, or an external URL. Not a #fragment of this
// document (its sections belong in @reading-guide), and not an absolute
// filesystem path or file: URL, which would not resolve anywhere else.
// True when an href carries a URL scheme (https:, mailto:, tel:, data:, ...)
// and so names no file. A scheme is two characters or more, so a Windows
// drive letter (C:\docs) reads as a path. Shared by resource classification,
// the broken-link check and tools/pack-links.js, so none of them disagree about
// what is a file.
function hasUrlScheme(href) {
  return /^[a-z][a-z0-9+.-]+:/i.test(href || "");
}

function resourceHrefProblem(href) {
  if (!href) return "the link has no target";
  if (href.startsWith("#")) return "it points into this document; link this document's sections from @reading-guide instead";
  if (/^file:/i.test(href) || href.startsWith("/") || /^[a-z]:[\\/]/i.test(href)) {
    return "a file of the project must be linked by a path relative to this document";
  }
  return null;
}

// "external" for a URL with a scheme (https:, mailto:, ...), "sdoc" for
// another SDOC document of the project, "file" for any other project file;
// null when href is not a string.
function resourceKind(href) {
  if (typeof href !== "string") return null;
  if (hasUrlScheme(href)) return "external";
  return /\.sdoc$/i.test(href.split(/[?#]/)[0]) ? "sdoc" : "file";
}

// @related-resources as data: [{ label, href, kind, relation, lineStart }], or
// null when the section is absent. `kind` is "sdoc", "file" or "external" (see
// resourceKind). Rows that do not fit the schema are skipped here;
// validateSignposts reports them.
function extractRelatedResources(nodes) {
  const scope = findSignpostScope(nodes, "related-resources");
  if (!scope) return null;
  const table = (scope.children || []).find((c) => c.type === "table");
  if (!table) return [];
  const resources = [];
  (table.rows || []).forEach((row, index) => {
    if (row.length !== 2) return;
    const inline = significantInline(row[0]);
    const relation = (row[1] || "").trim();
    if (inline.length !== 1 || inline[0].type !== "link" || !relation) return;
    const href = inline[0].href;
    if (resourceHrefProblem(href)) return;
    resources.push({ label: inlinePlainText(inline[0].children || []), href, kind: resourceKind(href), relation, lineStart: tableRowLine(table, index) });
  });
  return resources;
}

// @reading-guide as data: { text, entries: [{ sections, note, lineStart }] },
// where text is the free part before the table. Null when absent.
function extractReadingGuide(nodes) {
  const scope = findSignpostScope(nodes, "reading-guide");
  if (!scope) return null;
  const children = scope.children || [];
  const tableIndex = children.findIndex((c) => c.type === "table");
  const free = tableIndex < 0 ? children : children.slice(0, tableIndex);
  const entries = [];
  if (tableIndex >= 0) {
    const table = children[tableIndex];
    (table.rows || []).forEach((row, index) => {
      if (row.length !== 2) return;
      const sections = parseSectionsCell(row[0]);
      const note = (row[1] || "").trim();
      if (!sections || !note) return;
      entries.push({ sections, note, lineStart: tableRowLine(table, index) });
    });
  }
  return { text: collectPlainText(free), entries };
}

// True when a signpost has no meaningful content. Renderers use this to
// skip emitting an empty signpost box or callout. Whitespace-only paragraphs
// count as empty.
function isSignpostEmpty(scope) {
  if (!scope || !scope.children || scope.children.length === 0) return true;
  return scope.children.every(
    (child) => child.type === "paragraph" && (!child.text || child.text.trim() === "")
  );
}

// Former name, kept for existing callers.
const isAboutEmpty = isSignpostEmpty;

// Remove the signposts with the given ids from an AST, without mutating it.
// The default is the sections hidden in exports (everything but
// @reading-guide); see SIGNPOSTS. Only the reserved level holds signposts: a
// scope with a reserved id deeper down is an ordinary scope and stays, with
// its content (the validator reports it as misplaced).
function stripSignposts(nodes, ids = EXPORT_HIDDEN_SIGNPOST_IDS) {
  if (!Array.isArray(nodes)) return nodes;
  const drop = new Set(ids.map((id) => String(id).toLowerCase()));
  const dropped = (node) => isReservedScope(node) && drop.has(node.id.toLowerCase());
  const doc = getDocumentScope(nodes);
  return nodes
    .filter((node) => !dropped(node))
    .map((node) => (node === doc ? { ...doc, children: doc.children.filter((child) => !dropped(child)) } : node));
}

// Former export: removes the top-level @about and nothing else.
function stripAboutScopes(nodes) {
  return stripSignposts(nodes, ["about"]);
}

// The ids a raw `svg` block puts into the page, in document order.
//
// Read from the SANITISED markup, never from the block as the author wrote it:
// sanitizeSvg drops <script> and <foreignObject>, so an id declared inside one
// never reaches the DOM. A caller collecting it would offer a target that
// nothing can resolve, which is the defect this exists to avoid rather than
// cause.
//
// Shared because two callers must give the same answer and must not drift
// apart: the slide renderer, deciding whether a connector may anchor to an id,
// and validateRefs, deciding whether an @id written in prose is broken. They
// disagreed once — the renderer accepted an svg id and the validator reported
// it as a broken reference on the same document.
function svgBlockIds(node) {
  const out = [];
  if (!node || node.type !== "code" || node.lang !== "svg") return out;
  const markup = sanitizeSvg(node.text || "");
  const attr = /\sid\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let found;
  while ((found = attr.exec(markup)) !== null) {
    const id = found[1] !== undefined ? found[1] : found[2];
    if (id) out.push(id);
  }
  return out;
}

// Every explicit @id and every title slug in the tree. References resolve to
// explicit @ids only (see collectRefTargets); this wider set is kept for
// existing callers.
function collectAllIds(nodes) {
  const { ids, bySlug } = collectRefTargets(nodes);
  return new Set([...ids, ...bySlug.keys()]);
}

// The ids an @ref resolves to: explicit @ids only. A title's derived slug
// addresses a section for tools (listSections' derivedId, extractSection), but
// a reference to it would break silently when the title changes, so it does
// not resolve. Also returns, by slug, the first scope with that title slug,
// so a broken reference can name the heading it was probably meant for; and,
// by id, the first scope holding that @id, so the renderer can show a
// reference as its target's title. The renderer reads the same walk as
// validateRefs so the two cannot disagree about what a reference resolves to.
function collectRefTargets(nodes) {
  const ids = new Set();
  const bySlug = new Map();
  const byId = new Map();
  function walk(nodeList) {
    for (const node of nodeList) {
      if (node.type === "scope") {
        if (node.id) {
          ids.add(node.id);
          if (!byId.has(node.id)) byId.set(node.id, node);
        }
        if (node.title) {
          const slug = slugify(node.title);
          if (!bySlug.has(slug)) bySlug.set(slug, node);
        }
      }
      for (const id of svgBlockIds(node)) ids.add(id);
      if (node.children) walk(node.children);
      if (node.type === "list" && node.items) {
        walk(node.items);
      }
    }
  }
  walk(nodes);
  return { ids, bySlug, byId };
}

// The end of a broken-reference message when the id is a heading's title slug:
// which @id to add, or the @id that heading already has.
function slugRefHint(id, bySlug) {
  const scope = bySlug.get(id);
  if (!scope) return "";
  return scope.id
    ? `; it matches the heading "${scope.title}", whose @id is @${scope.id}`
    : `; it matches the heading "${scope.title}", which has no @id: add @${id} to it`;
}

// The 1-based source line of a table's row `index`, from the parser's rowLines;
// the table's own line for a node built without them.
function tableRowLine(table, index) {
  return (table.rowLines && table.rowLines[index]) || table.lineStart;
}

function collectInlineRefs(nodes) {
  const refs = [];
  const links = [];
  const citationRefs = [];

  function walkInlineNodes(inlineNodes, lineStart, lineEnd) {
    for (const node of inlineNodes) {
      if (node.type === "ref") {
        refs.push({ id: node.id, lineStart, lineEnd });
      } else if (node.type === "link") {
        links.push({ href: node.href, lineStart, lineEnd });
      } else if (node.type === "citation_ref") {
        for (const key of node.keys) {
          citationRefs.push({ key, lineStart, lineEnd });
        }
      }
      if (node.children) {
        walkInlineNodes(node.children, lineStart, lineEnd);
      }
    }
  }

  function processText(text, lineStart, lineEnd) {
    const inlineNodes = parseInline(text);
    walkInlineNodes(inlineNodes, lineStart, lineEnd);
  }

  function walk(nodeList) {
    for (const node of nodeList) {
      if (node.type === "paragraph" && node.text) {
        processText(node.text, node.lineStart, node.lineEnd);
      } else if (node.type === "blockquote" && node.paragraphs) {
        for (const para of node.paragraphs) {
          processText(para, node.lineStart, node.lineEnd);
        }
      } else if (node.type === "scope") {
        if (node.title) {
          processText(node.title, node.lineStart, node.lineStart);
        }
        if (node.children) walk(node.children);
      } else if (node.type === "list" && node.items) {
        walk(node.items);
      } else if (node.type === "table") {
        if (node.headers) {
          for (const cell of node.headers) {
            processText(cell, node.lineStart, node.lineEnd);
          }
        }
        if (node.rows) {
          node.rows.forEach((row, index) => {
            const line = tableRowLine(node, index);
            for (const cell of row) {
              processText(cell, line, line);
            }
          });
        }
      }
      // Handle list items (no type field, but have title/children)
      if (!node.type) {
        if (node.title) processText(node.title, node.lineStart || 0, node.lineEnd || node.lineStart || 0);
        if (node.children) walk(node.children);
      }
    }
  }
  walk(nodes);
  return { refs, links, citationRefs };
}

function collectCitationDefinitions(nodes) {
  const defs = [];
  function walk(nodeList) {
    for (const node of nodeList) {
      if (node.type === "citations") {
        for (const entry of node.entries) {
          defs.push({ key: entry.key, lineStart: entry.lineStart, lineEnd: entry.lineEnd });
        }
      }
      if (node.children) walk(node.children);
      if (node.type === "list" && node.items) walk(node.items);
    }
  }
  walk(nodes);
  return defs;
}

function validateRefs(nodes, options = {}) {
  const { ids, bySlug } = collectRefTargets(nodes);
  const externalIds = options.externalIds || new Set();
  const { refs, links } = collectInlineRefs(nodes);
  const warnings = [];

  for (const ref of refs) {
    // @meta and the signposts are not reference targets: most are dropped from
    // exports, which would leave a dead link, and the spec reserves the ids.
    // This covers @reading-guide's Sections cells too, so a reserved entry
    // there is reported once, here.
    if (RESERVED_SCOPE_IDS.has(ref.id.toLowerCase())) {
      warnings.push({
        type: "broken-ref",
        id: ref.id,
        severity: "error",
        message: `Broken reference: @${ref.id} names a reserved scope (@meta or a signpost), which is not a reference target`,
        lineStart: ref.lineStart,
        lineEnd: ref.lineEnd
      });
    } else if (!ids.has(ref.id) && !externalIds.has(ref.id)) {
      warnings.push({
        type: "broken-ref",
        id: ref.id,
        severity: "error",
        message: `Broken reference: @${ref.id} does not match any scope @id${slugRefHint(ref.id, bySlug)}`,
        lineStart: ref.lineStart,
        lineEnd: ref.lineEnd
      });
    }
  }

  for (const link of links) {
    const href = link.href;
    if (href.startsWith("#") || hasUrlScheme(href)) {
      continue;
    }
    if (options.resolveFilePath) {
      const filePath = href.split("#")[0].split("?")[0];
      if (!filePath) continue;
      if (!options.resolveFilePath(filePath)) {
        warnings.push({
          type: "broken-link",
          severity: "error",
          href,
          message: `Broken link: file not found — ${href}`,
          lineStart: link.lineStart,
          lineEnd: link.lineEnd
        });
      }
    }
  }

  return warnings;
}

// Checks the signposts against their content models (SIGNPOSTS).
// Returns findings in the validateRefs shape; it never throws, and rendering
// does not depend on it. Rule types:
//   reserved-scope-placement  a reserved scope below the document's top level
//   reserved-scope-duplicate  the same reserved scope twice at the top level
//   signpost-root       the document's only scope is a signpost, so it renders empty
//   signpost-content    a block the section's model does not allow
//   signpost-table      the structured table is missing, doubled or malformed
//   signpost-order      the reserved level is out of RESERVED_ORDER (a warning)
// A @reading-guide entry naming a reserved scope is a reference to it, which
// validateRefs reports like any other. Every finding has a severity: "error", or "warning" for signpost-order,
// which fixSignpostOrder can put right without changing what renders.
function validateSignposts(nodes) {
  const findings = [];
  const top = getReservedLevel(nodes);
  const topSet = new Set(top);

  function report(type, id, message, node, severity = "error") {
    findings.push({ type, id, severity, message, lineStart: node.lineStart, lineEnd: node.lineEnd });
  }
  function reservedId(node) {
    if (node.type !== "scope" || !node.id) return null;
    const id = node.id.toLowerCase();
    return RESERVED_SCOPE_IDS.has(id) ? id : null;
  }

  // A file whose only scope is a signpost has no root: the scope is read as
  // the signpost, and the document renders empty. A root written with a
  // reserved id by mistake looks just like this.
  if (!getDocumentScope(nodes)) {
    const rest = nodes.filter((node) => !(node.type === "scope" && node.scopeType === "comment"));
    const signposts = rest.filter((node) => reservedId(node) && reservedId(node) !== "meta");
    if (signposts.length === 1 && rest.every((node) => reservedId(node))) {
      const id = reservedId(signposts[0]);
      report("signpost-root", id, `@${id} is the document's only scope, so it is read as a signpost and the document renders empty; give the root another id`, signposts[0]);
    }
  }

  // Placement: reserved scopes only as direct children of the top level. A
  // :comment scope is never rendered, so what it holds is not checked.
  function walk(list) {
    for (const node of list || []) {
      if (!node) continue;
      if (node.type === "scope" && node.scopeType === "comment") continue;
      const id = reservedId(node);
      if (id && topSet.has(node)) {
        // A signpost's (or @meta's) own content model is checked below, but a
        // reserved scope nested inside it is still out of place.
        walk(node.children);
        continue;
      }
      if (id) {
        // Rendered, listed and exported as an ordinary scope, so say so: the
        // export warnings print this message as it is. Being ordinary, its
        // content is walked like any other.
        const role = id === "meta" ? "configuration" : "a signpost";
        report("reserved-scope-placement", id, `@${id} must be a direct child of the document's root scope; here it is an ordinary section, not ${role}`, node);
      }
      if (node.children) walk(node.children);
      if (node.type === "list") walk(node.items);
    }
  }
  walk(top);

  // Order: @meta, then the signposts in SIGNPOSTS order, then the body.
  for (const problem of findOrderProblems(top)) {
    report("signpost-order", problem.id, problem.message, problem.node, "warning");
  }

  // Duplicates at the top level.
  const seen = new Set();
  for (const node of top) {
    const id = reservedId(node);
    if (!id) continue;
    if (seen.has(id)) report("reserved-scope-duplicate", id, `@${id} appears more than once; a document has at most one`, node);
    seen.add(id);
  }

  // Paragraphs join consecutive lines; another pair in the value is likely a missing separator.
  // Only a paragraph spanning lines can have swallowed one: on a single line,
  // "title: Part 2: The Return" is a title with a colon in it.
  for (const node of top) {
    if (reservedId(node) !== "meta") continue;
    for (const child of node.children || []) {
      if (child.type !== "paragraph" || !(child.lineEnd > child.lineStart)) continue;
      const pair = /^([\w][\w-]*)\s*:\s+(.+)$/.exec(child.text);
      if (pair && /\s[\w][\w-]*\s*:\s+/.test(pair[2])) {
        report("meta-joined-pairs", "meta", "@meta value appears to contain another key: value pair; separate pairs with a blank line", child, "warning");
      }
    }
  }

  // Prose: paragraphs and lists, list items holding only paragraphs and lists.
  function checkProse(id, children) {
    for (const child of children || []) {
      if (child.type === "paragraph") continue;
      if (child.type === "list") {
        for (const item of child.items || []) checkProse(id, item.children);
        continue;
      }
      report("signpost-content", id, `@${id} may contain only paragraphs and lists, found ${describeNode(child)}`, child);
    }
  }

  // @not-about says what a reader might expect here but will not find, and why;
  // a topic another resource covers is listed in @related-resources instead, so
  // a link here is the boundary being crossed.
  // @about is shown by discovery tools without the body, where a reference to
  // one of its sections leads nowhere; pointing into the body is @reading-guide's job.
  const NO_INLINE = {
    "not-about": { type: "link", message: "@not-about holds no links: a topic another resource covers goes in @related-resources instead, and not here" },
    "about": { type: "ref", message: "@about is read without the body, and holds no section references: point to sections from @reading-guide instead" }
  };
  function hasInline(text, type) {
    const walk = (list) => list.some((n) => n.type === type || (n.children && walk(n.children)));
    return walk(parseInline(text || ""));
  }
  function checkNoInline(id, children, rule) {
    for (const child of children || []) {
      if (child.type === "paragraph" && hasInline(child.text, rule.type)) {
        report("signpost-content", id, rule.message, child);
      } else if (child.type === "list") {
        for (const item of child.items || []) {
          if (hasInline(item.title, rule.type)) report("signpost-content", id, rule.message, item);
          checkNoInline(id, item.children, rule);
        }
      }
    }
  }

  function checkTable(id, section, table) {
    const want = section.table.map((h) => h.toLowerCase());
    const got = (table.headers || []).map((h) => h.trim().toLowerCase());
    if (got.length !== want.length || got.some((h, i) => h !== want[i])) {
      report("signpost-table", id, `@${id} table header must be "${section.table.join(" | ")}"`, table);
      return;
    }
    (table.rows || []).forEach((row, index) => {
      const where = `@${id} table row ${index + 1}`;
      const line = tableRowLine(table, index);
      const at = { lineStart: line, lineEnd: line };
      if (row.length !== want.length) {
        report("signpost-table", id, `${where} has ${row.length} cells, expected ${want.length}`, at);
        return;
      }
      const empty = row.findIndex((cell) => !cell || !cell.trim());
      if (empty >= 0) {
        report("signpost-table", id, `${where}: the "${section.table[empty]}" cell is empty`, at);
        return;
      }
      if (id === "related-resources") {
        const inline = significantInline(row[0]);
        if (inline.length !== 1 || inline[0].type !== "link") {
          report("signpost-table", id, `${where}: "Resource" must be exactly one link, [label](target) or a bare URL`, at);
        } else {
          const problem = resourceHrefProblem(inline[0].href);
          if (problem) report("signpost-table", id, `${where}: "Resource" ${inline[0].href}: ${problem}`, at);
        }
      } else if (id === "reading-guide") {
        const refs = parseSectionsCell(row[0]);
        if (!refs) {
          report("signpost-table", id, `${where}: "Sections" must be a comma-separated list of @id references`, at);
          return;
        }
      }
    });
  }

  for (const node of top) {
    const section = getSignpost(node);
    if (!section) continue;
    const id = section.id;
    const children = node.children || [];
    if (section.model === "prose") {
      checkProse(id, children);
      if (NO_INLINE[id]) checkNoInline(id, children, NO_INLINE[id]);
      continue;
    }
    const tables = children.filter((c) => c.type === "table");
    const tableIndex = children.findIndex((c) => c.type === "table");
    if (tableIndex < 0) {
      if (!isSignpostEmpty(node)) {
        report("signpost-table", id, `@${id} needs a table with header "${section.table.join(" | ")}"`, node);
      }
    }
    if (section.model === "table") {
      for (const child of children) {
        if (child.type === "table") continue;
        if (child.type === "paragraph" && !child.text.trim()) continue;
        report("signpost-content", id, `@${id} may contain only its table, found ${describeNode(child)}`, child);
      }
      tables.slice(1).forEach((t) => report("signpost-table", id, `@${id} has more than one table`, t));
    } else {
      checkProse(id, tableIndex < 0 ? children : children.slice(0, tableIndex));
      if (tableIndex >= 0) {
        for (const child of children.slice(tableIndex + 1)) {
          report("signpost-content", id, `@${id}: nothing may follow its table, found ${describeNode(child)}`, child);
        }
      }
    }
    if (tables.length) checkTable(id, section, tables[0]);
  }

  return findings;
}

function reservedRank(node) {
  return RESERVED_ORDER.indexOf(node.id.toLowerCase());
}

function isCommentScope(node) {
  return node.type === "scope" && node.scopeType === "comment";
}

// The reserved scopes at the reserved level that break RESERVED_ORDER: one
// after the body started, or one ranked below a reserved scope before it.
// :comment scopes are not rendered, so they are neither body nor reserved.
function findOrderProblems(level) {
  const order = RESERVED_ORDER.map((id) => "@" + id).join(", ") + ", then the body";
  const problems = [];
  let bodyStarted = false;
  let highest = null;
  for (const node of level) {
    if (isReservedScope(node)) {
      const id = node.id.toLowerCase();
      if (bodyStarted) {
        problems.push({ id, node, message: `@${id} should come before the body; the order is ${order}` });
      } else if (highest && reservedRank(node) < reservedRank(highest)) {
        problems.push({ id, node, message: `@${id} should come before @${highest.id.toLowerCase()}; the order is ${order}` });
      }
      if (!highest || reservedRank(node) > reservedRank(highest)) highest = node;
    } else if (!isCommentScope(node)) {
      bodyStarted = true;
    }
  }
  return problems;
}

// Moves the reserved scopes at the reserved level into RESERVED_ORDER, ahead
// of the body. Returns { text, changed, reason }. `changed` is false when the
// order was already right, or when no safe fix exists; `reason` then says
// why, and `text` is the input unchanged.
//
// The scopes move as source text, each with the `//` comment lines directly
// above it, re-indented to their new place (indentation is cosmetic). Scopes
// written beside the root stay beside it when their rank allows, and move into
// the root's children otherwise. A fix is returned only if it reparses to the
// old tree with exactly those scopes moved, keeps every non-blank line (line
// comments are not in the tree, so they are checked as text), and leaves no
// order problem behind. Otherwise the reason names what failed.
function fixSignpostOrder(text) {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = /\r?\n$/.test(text);
  const lines = text.split(/\r?\n/);
  if (trailingNewline) lines.pop();
  const parsed = parseSdoc(text);
  const nodes = parsed.nodes;
  if (!findOrderProblems(getReservedLevel(nodes)).length) return { text, changed: false, reason: null };

  const root = getDocumentScope(nodes);
  const rootIndex = root ? nodes.indexOf(root) : -1;
  const container = root ? root.children : nodes;
  const before = root ? nodes.slice(0, rootIndex).filter(isReservedScope) : [];
  const after = root ? nodes.slice(rootIndex + 1).filter(isReservedScope) : [];
  const inside = container.filter(isReservedScope);

  const byRank = (list) => list
    .map((node, index) => ({ node, index }))
    .sort((a, b) => reservedRank(a.node) - reservedRank(b.node) || a.index - b.index)
    .map((entry) => entry.node);
  const rest = inside.concat(after);
  const lowestRest = rest.length ? Math.min(...rest.map(reservedRank)) : Infinity;
  const stay = byRank(before.filter((node) => reservedRank(node) <= lowestRest));
  const block = byRank(rest.concat(before.filter((node) => reservedRank(node) > lowestRest)));
  // Scopes beside the root that already sit in their final order are left
  // where they are, untouched.
  const beforeMoves = !(stay.length === before.length && stay.every((node, i) => node === before[i]));
  const moving = new Set((beforeMoves ? before : []).concat(inside, after));

  // Where the block goes: before the container's first node that is not a
  // :comment scope, which is the first reserved scope or the start of the body.
  const anchorIndex = container.findIndex((node) => !isCommentScope(node));
  const lineAt = (n) => (n >= 1 && n <= lines.length ? lines[n - 1] : "");
  const indentOf = (n) => lineAt(n).match(/^[ \t]*/)[0];
  // A node's first line, widened to the `//` lines directly above it, but
  // never into the node before it in the same list.
  function spanStart(node, siblings) {
    const index = siblings.indexOf(node);
    const floor = index > 0 ? siblings[index - 1].lineEnd : 0;
    let start = node.lineStart;
    while (start - 1 > floor && lineAt(start - 1).trim().startsWith("//")) start--;
    return start;
  }
  const siblingsOf = (node) => (container.includes(node) ? container : nodes);

  let blockLine;
  let blockIndent;
  if (anchorIndex >= 0) {
    blockLine = spanStart(container[anchorIndex], container);
    blockIndent = indentOf(container[anchorIndex].lineStart);
  } else if (root) {
    blockLine = root.lineEnd;
    blockIndent = indentOf(root.lineStart) + "    ";
  } else {
    blockLine = lines.length + 1;
    blockIndent = "";
  }
  const stayLine = before.length ? spanStart(before[0], nodes) : null;
  const stayIndent = before.length ? indentOf(before[0].lineStart) : "";

  function moved(node, indent) {
    const own = indentOf(node.lineStart);
    const out = [];
    for (let n = spanStart(node, siblingsOf(node)); n <= node.lineEnd; n++) {
      const line = lineAt(n);
      if (own === indent || !line.trim()) out.push(own === indent ? line : "");
      else if (line.startsWith(own)) out.push(indent + line.slice(own.length));
      else out.push(indent + line.trimStart());
    }
    return out;
  }
  function blockEntries(list, indent) {
    const entries = [];
    list.forEach((node, i) => {
      if (i > 0) entries.push({ text: "", soft: true });
      for (const line of moved(node, indent)) entries.push({ text: line, soft: false });
    });
    return [{ text: "", soft: true }, ...entries, { text: "", soft: true }];
  }

  const deleted = new Set();
  for (const node of moving) {
    for (let n = spanStart(node, siblingsOf(node)); n <= node.lineEnd; n++) deleted.add(n);
  }
  const inserts = new Map();
  if (beforeMoves && stay.length) inserts.set(stayLine, blockEntries(stay, stayIndent));
  if (block.length) inserts.set(blockLine, (inserts.get(blockLine) || []).concat(blockEntries(block, blockIndent)));

  // Every edit site is a seam. A deleted span leaves a soft blank, so the lines
  // either side of it can never join into one paragraph; the original blank
  // lines touching a seam are soft too. A soft blank is dropped where a blank
  // line would be redundant: at the start or end, after another blank or an
  // opening brace, or before a closing one. Blank lines away from the seams
  // are kept as written.
  const touched = (n) => deleted.has(n) || inserts.has(n);
  const entries = [];
  for (let n = 1; n <= lines.length + 1; n++) {
    if (inserts.has(n)) entries.push(...inserts.get(n));
    if (n > lines.length) break;
    if (deleted.has(n)) {
      if (!deleted.has(n - 1)) entries.push({ text: "", soft: true });
      continue;
    }
    const line = lines[n - 1];
    const seam = !line.trim() && (touched(n - 1) || touched(n + 1) || inserts.has(n));
    entries.push({ text: line, soft: seam });
  }
  const kept = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry.soft) { kept.push(entry.text); continue; }
    const prev = kept.length ? kept[kept.length - 1] : null;
    const next = entries.slice(i + 1).find((e) => e.text.trim());
    const redundant = prev === null || !prev.trim() || prev.trimEnd().endsWith("{")
      || !next || next.text.trim() === "}";
    if (!redundant) kept.push(entry.text);
  }
  const out = kept.join(eol) + (trailingNewline ? eol : "");

  const fail = (reason) => ({ text, changed: false, reason });
  const reparsed = parseSdoc(out);
  const errorText = (errors) => errors.map((e) => e.message).join("\n");
  if (errorText(reparsed.errors) !== errorText(parsed.errors)) return fail("moving the scopes would change how the document parses");

  const isMoving = (node) => moving.has(node);
  const insertAt = (list, anchorNode, insert) => {
    const survivors = list.filter((node) => !isMoving(node));
    const at = anchorNode ? list.slice(0, list.indexOf(anchorNode)).filter((node) => !isMoving(node)).length : survivors.length;
    survivors.splice(at, 0, ...insert);
    return survivors;
  };
  const children = insertAt(container, anchorIndex >= 0 ? container[anchorIndex] : null, block);
  let expected;
  if (root) {
    const top = insertAt(nodes, beforeMoves && before.length ? before[0] : null, beforeMoves ? stay : [])
      .map((node) => (node === root ? { ...root, children } : node));
    expected = top;
  } else {
    expected = children;
  }
  // Positions move with the text, so they are left out of the comparison:
  // the scope and block lines, and each table's row lines.
  const shape = (value) => JSON.stringify(value, (key, v) => (key === "lineStart" || key === "lineEnd" || key === "rowLines" ? undefined : v));
  if (shape(reparsed.nodes) !== shape(expected)) return fail("moving the scopes as text would change the document's structure (a braceless scope, or content written next to one, can do this); reorder them by hand");

  const contentLines = (s) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).sort().join("\n");
  if (contentLines(out) !== contentLines(text)) return fail("moving the scopes would lose or duplicate a line");
  if (findOrderProblems(getReservedLevel(reparsed.nodes)).length) return fail("the reserved scopes could not all be put in order");
  return { text: out, changed: true, reason: null };
}

function describeNode(node) {
  if (node.type === "scope") return node.hasHeading ? `a sub-scope "${node.title}"` : "a sub-scope";
  if (node.type === "code") return node.dataFlag ? "a data block" : "a code block";
  return "a " + (node.type === "hr" ? "horizontal rule" : node.type);
}

function validateCitations(nodes) {
  const { citationRefs } = collectInlineRefs(nodes);
  const defs = collectCitationDefinitions(nodes);
  const warnings = [];

  const definedKeys = new Set(defs.map((d) => d.key));
  const referencedKeys = new Set(citationRefs.map((r) => r.key));

  // Citation referenced but not defined
  for (const ref of citationRefs) {
    if (!definedKeys.has(ref.key)) {
      warnings.push({
        type: "broken-citation",
        severity: "error",
        key: ref.key,
        message: `Broken citation: [@${ref.key}] is not defined in any {[citations] block`,
        lineStart: ref.lineStart,
        lineEnd: ref.lineEnd
      });
    }
  }

  // Citation defined but never referenced
  for (const def of defs) {
    if (!referencedKeys.has(def.key)) {
      warnings.push({
        type: "unused-citation",
        severity: "warning",
        key: def.key,
        message: `Unused citation: @${def.key} is defined but never referenced with [@${def.key}]`,
        lineStart: def.lineStart,
        lineEnd: def.lineEnd
      });
    }
  }

  return warnings;
}

async function resolveIncludes(nodes, resolverFn) {
  for (const node of nodes) {
    if (node.type === "code" && node.src) {
      try {
        let text = await resolverFn(node.src);
        if (node.lines) {
          const allLines = text.split("\n");
          text = allLines.slice(node.lines.start - 1, node.lines.end).join("\n");
        }
        node.text = text;
        // Re-parse JSON for :data blocks after include resolution
        if (node.dataFlag && node.lang === "json") {
          try {
            node.data = JSON.parse(node.text);
          } catch { /* leave node.data undefined — caller can check */ }
        }
      } catch (err) {
        node.text = `// Error: Could not read ${node.src} — ${err.message}`;
      }
    }
    if (node.children) {
      await resolveIncludes(node.children, resolverFn);
    }
    if (node.items) {
      await resolveIncludes(node.items, resolverFn);
    }
  }
}

module.exports = {
  SDOC_FORMAT_VERSION,
  parseSdoc,
  extractMeta,
  resolveIncludes,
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
  // The root scope, with the reserved and :comment scopes allowed beside it
  getDocumentScope,
  foldRootSiblings,
  // Signposts
  SIGNPOSTS,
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
  extractDataBlocks,
  KNOWN_SCOPE_TYPES,
  // Validation
  collectAllIds,
  collectInlineRefs,
  collectCitationDefinitions,
  validateRefs,
  validateCitations,
  validateSignposts,
  fixSignpostOrder,
  RESERVED_ORDER,
  // Low-level helpers for custom renderers (e.g. slide-renderer)
  parseInline,
  renderKatex,
  escapeHtml,
  escapeAttr,
  sanitizeSvg,
  svgBlockIds,
  colorSwatchHtml,
  readableTextColor
};
