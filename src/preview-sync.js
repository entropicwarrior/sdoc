// Scroll sync between an .sdoc editor and its preview.
//
// Every block the renderer emits carries the source line it came from
// (data-line, and data-line-end when it spans more than one). Scrolling the
// preview turns its position into a source line, and the extension reveals
// that line at the top of the editor; scrolling the editor sends its top line
// back, and the preview scrolls to it. The Markdown preview works the same way.
//
// The mapping is two pure functions over a list of the marked blocks, measured
// in the scroll container's own pixels: lineAtOffset and offsetForLine. They
// are serialised into the webview with toString(), the way the connector
// routing is, so the one implementation that runs in the preview is the one
// the fast suite tests — extension.js cannot be loaded outside VS Code.
//
// Only the innermost marked elements are used. A section is marked, and so is
// every heading, paragraph and list item inside it; the section's own box says
// nothing finer than its children do, and its top coincides with its heading's.

// entries: [{ line, end, top, bottom }] in document order, top and bottom in
// the scroll container's pixels, line and end the first and last source line.
// Returns a fractional source line: a block spreads its own lines over its
// height. The space between two blocks is one of two things. A short one is
// the margin above the next block, and belongs to it: source lines that render
// as nothing — a :comment scope, blank lines, a closing brace — take up no
// room in the page, and spreading them over a heading's margin put the editor
// several lines short of a heading that was the first thing in the preview.
// A tall one is something unmarked, a picture or a diagram, and the lines
// between are spread over it.
function lineAtOffset(entries, offset) {
  var MARGIN = 96;
  if (!entries || !entries.length) return 1;
  var lo = 0, hi = entries.length - 1, at = -1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (entries[mid].top <= offset) { at = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (at === -1) return entries[0].line;
  var e = entries[at];
  if (offset < e.bottom && e.bottom > e.top) {
    return e.line + (e.end + 1 - e.line) * (offset - e.top) / (e.bottom - e.top);
  }
  var next = entries[at + 1];
  if (!next) return e.end + 1;
  var gap = next.top - e.bottom;
  if (gap <= MARGIN) return next.line;
  var into = Math.min(1, Math.max(0, (offset - e.bottom) / gap));
  return (e.end + 1) + (next.line - (e.end + 1)) * into;
}

// The inverse: where, in the container's pixels, a source line sits. A line
// inside a block is placed proportionally down that block. A line between two
// blocks is at the top of the next one when only a margin separates them, and
// proportionally down the space between them when it is taller than that.
function offsetForLine(entries, line) {
  var MARGIN = 96;
  if (!entries || !entries.length) return 0;
  var lo = 0, hi = entries.length - 1, at = -1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (entries[mid].line <= line) { at = mid; lo = mid + 1; } else { hi = mid - 1; }
  }
  if (at === -1) return entries[0].top;
  var e = entries[at];
  if (line < e.end + 1) {
    return e.top + (e.bottom - e.top) * (line - e.line) / (e.end + 1 - e.line);
  }
  var next = entries[at + 1];
  if (!next) return e.bottom;
  if (next.top - e.bottom <= MARGIN) return next.top;
  var span = next.line - (e.end + 1);
  var into = span > 0 ? Math.min(1, Math.max(0, (line - (e.end + 1)) / span)) : 0;
  return e.bottom + (next.top - e.bottom) * into;
}

// The webview half. Defines window.sdocPreviewSync(vscodeApi, options), which
// the preview's own script calls with the one vscodeApi a webview may acquire.
// options: { scrollEditor, scrollPreview, initialLine }.
//
// Same rule as every runtime embedded in a template literal: no backslashes
// and no backticks in the text below. The two functions above are inserted by
// value, so they are exempt.
// ---- The editor's side of "the top" ----------------------------------------
//
// With sticky scroll on, VS Code keeps rows at the top of an editor for the
// headings it pins there, and "reveal this line at the top" puts the line
// below them: a fixed number of rows down, the setting's maximum (five unless
// changed), however many headings are pinned at the time. Measured, not
// documented: line 354 revealed at the top left line 349 first in the window,
// and with sticky scroll off, line 354 itself.
//
// But what an editor reports when it is scrolled is the first line of its
// window, under the pins. Used as they come, the two directions disagree by
// those rows: scroll the editor and the preview follows its first line;
// touch the preview and the editor jumps back five rows.
//
// So the line the two share is the first line of the editor's window, both
// ways, and the preview's line has to be made the first: by revealing a line
// a few lines further on. How many lines five rows are depends on where the
// editor wraps, which it does not say; what it does say, after each reveal,
// is where its window now starts. That is the measure, kept from one reveal
// to the next and corrected when a reveal lands off.
//
// revealAhead: the line to reveal (0-based) so that `target` comes first.
//   ahead: lines the last reveal turned out to need, or null before any.
//   reserve: the rows kept for pinned headings, 0 with sticky scroll off.
function revealAhead(target, ahead, reserve, lineCount) {
  var by = ahead === null || ahead === undefined ? reserve : ahead;
  by = Math.max(0, Math.min(reserve, by));
  return Math.max(0, Math.min(lineCount - 1, target + by));
}
// revealOutcome: what a reveal taught. asked is the line revealed, start
// where the window then began, target the line wanted first.
//   ahead: the lines those rows were, here: asked - start.
//   off:   how far the window is from where it was wanted, in lines.
// At the end of the file the editor cannot scroll further and asked was
// clamped: nothing is learned there, and nothing is off.
function revealOutcome(target, asked, start, reserve, lineCount) {
  if (asked >= lineCount - 1 && start < target) return { ahead: null, off: 0 };
  return { ahead: Math.max(0, Math.min(reserve, asked - start)), off: start - target };
}

// ---- Folding ---------------------------------------------------------------
//
// VS Code has no event for a fold. What it does say, on every scroll and every
// fold, is which lines of an editor are on screen, as ranges: one range when
// nothing in view is folded, and a break between two ranges wherever lines are
// hidden. The line a fold starts on stays visible, as the last line of the
// range before the break, and in an .sdoc file that is a scope's heading line.
//
// known:  the heading lines (1-based) last seen folded, as an array.
// ranges: [[first, last], ...] the editor's visible ranges, 0-based, inclusive.
// Returns what changed, and the new known. Only what is on screen can be
// judged: a fold scrolled out of view stays known. Nor can the last visible
// line be judged unfolded: a fold starting there hides lines below the window,
// and no break shows.
function foldChanges(known, ranges) {
  var was = {}, now = {}, i;
  for (i = 0; known && i < known.length; i++) was[known[i]] = true;
  if (!ranges || !ranges.length) return { folded: [], unfolded: [], known: (known || []).slice() };
  for (i = 0; i < ranges.length - 1; i++) now[ranges[i][1] + 1] = true;
  var first = ranges[0][0] + 1, last = ranges[ranges.length - 1][1] + 1;
  var folded = [], unfolded = [], next = [], line;
  for (line in now) if (!was[line]) folded.push(+line);
  for (line in was) {
    if (!now[line] && +line >= first && +line < last) unfolded.push(+line);
    else next.push(+line);
  }
  for (i = 0; i < folded.length; i++) next.push(folded[i]);
  var asc = function (a, b) { return a - b; };
  return { folded: folded.sort(asc), unfolded: unfolded.sort(asc), known: next.sort(asc) };
}

const PREVIEW_SYNC_SCRIPT = `
window.sdocLineAtOffset = ${lineAtOffset.toString()};
window.sdocOffsetForLine = ${offsetForLine.toString()};
window.sdocPreviewSync = function (vscodeApi, options, hooks) {
  options = options || {};
  hooks = hooks || {};
  var main = document.querySelector(".sdoc-main");
  var container = main && main.scrollHeight > main.clientHeight ? main
    : (document.scrollingElement || document.documentElement);
  var isRoot = container === document.scrollingElement || container === document.documentElement;
  var scroller = isRoot ? window : container;

  // The innermost marked blocks that are on screen, measured in the
  // container's own pixels. Read fresh each time: a collapsed scope, an image
  // or a diagram arriving all move them, and a few hundred rects is cheap.
  function measure() {
    var base = isRoot ? 0 : container.getBoundingClientRect().top;
    var scroll = container.scrollTop;
    var out = [];
    var all = document.querySelectorAll("[data-line]");
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (el.querySelector("[data-line]")) continue;
      var line = parseInt(el.getAttribute("data-line"), 10);
      if (!(line > 0)) continue;
      // A heading is one line, whatever range it carries: the renderer gives
      // it its whole section's end, and spread over a heading's height that
      // made 34 pixels stand for 870 lines.
      var end = /^H[1-6]$/.test(el.tagName) ? line : parseInt(el.getAttribute("data-line-end"), 10);
      if (!(end >= line)) end = line;
      var r = el.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      out.push({ line: line, end: end, top: r.top - base + scroll, bottom: r.bottom - base + scroll });
    }
    var byTop = out.slice().sort(function (a, b) { return a.top - b.top || a.line - b.line; });
    var byLine = out.slice().sort(function (a, b) { return a.line - b.line || a.top - b.top; });
    return { byTop: byTop, byLine: byLine };
  }

  // A scroll this script caused is not the reader's, and must not be sent
  // back to the editor that asked for it.
  var quietUntil = 0;
  // The line the editor last asked for, kept while the reader has not
  // scrolled since, so the preview can be put back on it when an image or a
  // diagram arriving late moves everything below.
  var target = null;

  function scrollToLine(line) {
    var at = window.sdocOffsetForLine(measure().byLine, line);
    quietUntil = Date.now() + 120;
    container.scrollTop = Math.max(0, at);
    target = line;
  }

  var lastSent = null, queued = false;
  scroller.addEventListener("scroll", function () {
    if (Date.now() < quietUntil) return;
    target = null;
    if (!options.scrollEditor || queued) return;
    queued = true;
    requestAnimationFrame(function () {
      queued = false;
      // Read a hair below the top edge. A block's top is often fractional and
      // scrollTop is rounded, so a heading scrolled exactly to the top sits a
      // fraction of a pixel below it — and the top edge itself reads as the
      // gap above the heading, one line short.
      var line = Math.max(1, Math.floor(window.sdocLineAtOffset(measure().byTop, container.scrollTop + 2) + 0.001));
      if (line === lastSent) return;
      lastSent = line;
      vscodeApi.postMessage({ type: "revealLine", line: line });
    });
  }, { passive: true });

  // ---- Folding: a section collapsed here is folded in the editor, and one
  // folded there collapses here. Sections are matched by their heading's
  // source line; a fold that is not a section with a heading matches nothing.
  function headingOf(scope) {
    for (var c = scope.firstElementChild; c; c = c.nextElementSibling) {
      if (c.classList.contains("sdoc-heading")) return c;
    }
    return null;
  }
  // The page's own click handler has just collapsed or opened this section.
  function toggled(scope) {
    if (!options.folding) return;
    var heading = headingOf(scope);
    var line = heading ? parseInt(heading.getAttribute("data-line"), 10) : NaN;
    if (!(line > 0)) return;
    vscodeApi.postMessage({ type: "setFold", line: line, collapsed: scope.classList.contains("sdoc-collapsed") });
  }
  function applyFolds(lines, collapsed) {
    var changed = false;
    for (var i = 0; lines && i < lines.length; i++) {
      var heading = document.querySelector('.sdoc-heading[data-line="' + parseInt(lines[i], 10) + '"]');
      var scope = heading && heading.closest ? heading.closest(".sdoc-scope") : null;
      if (!scope) continue;
      if (scope.classList.contains("sdoc-collapsed") !== collapsed) {
        scope.classList.toggle("sdoc-collapsed", collapsed);
        changed = true;
      }
    }
    return changed;
  }

  window.addEventListener("message", function (e) {
    var msg = e.data;
    if (msg && msg.type === "scrollToLine" && options.scrollPreview && msg.line > 0) {
      scrollToLine(msg.line);
    }
    if (msg && msg.type === "folds" && options.folding) {
      // The page is about to change height under the reader, and the scroll
      // that follows is not theirs to send back to the editor.
      hold(250);
      var a = applyFolds(msg.folded, true), b = applyFolds(msg.unfolded, false);
      if ((a || b) && hooks.folded) hooks.folded();
    }
  });

  // Opened, or re-rendered after an edit, at the editor's line rather than at
  // a pixel offset from before the edit.
  if (options.scrollPreview && options.initialLine > 0) {
    scrollToLine(options.initialLine);
    if (window.ResizeObserver) {
      var settle = new ResizeObserver(function () {
        if (target !== null) scrollToLine(target);
      });
      settle.observe(main || document.body);
      setTimeout(function () { settle.disconnect(); }, 3000);
    }
  }

  function hold(ms) { quietUntil = Math.max(quietUntil, Date.now() + ms); }

  return { scrollToLine: scrollToLine, measure: measure, toggled: toggled };
};
`;

module.exports = { lineAtOffset, offsetForLine, revealAhead, revealOutcome, foldChanges, PREVIEW_SYNC_SCRIPT };
