// SDOC Slides — geometry harvest.
//
// Reads a built deck back out of the browser: every box, every run of text,
// every image, with its position and computed style in design-box pixels.
//
// This exists so the PowerPoint / Google Slides exporter does not need its own
// layout engine. The CSS is the layout engine; this module asks the browser
// what the CSS decided, and the exporter turns the answer into shapes. Any
// theme, any layout, any future layout, exports without the exporter knowing
// anything about it.
//
// Zero dependencies: the measuring script is injected into a copy of the deck
// and the result is read back through headless Chrome's --dump-dom.

const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { findChrome } = require("./slide-pdf");

const SENTINEL = "__SDOC_GEOMETRY_END__";

// The measuring script, injected before </body>. It runs after layout, walks
// each slide in turn, and leaves its findings in a <script type="application/json">
// element that --dump-dom hands back.
const MEASURE_SCRIPT = `
(function () {
  function rgba(value) {
    if (!value) return null;
    var m = value.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    var parts = m[1].split(",").map(function (p) { return parseFloat(p.trim()); });
    var a = parts.length > 3 ? parts[3] : 1;
    if (!(a > 0)) return null;
    function hex(n) { return ("0" + Math.max(0, Math.min(255, Math.round(n))).toString(16)).slice(-2); }
    return { hex: (hex(parts[0]) + hex(parts[1]) + hex(parts[2])).toUpperCase(), alpha: a };
  }

  // A border radius in px, whatever the deck wrote it in.
  function radiusPx(value, box) {
    var text = String(value || "").trim();
    var n = parseFloat(text);
    if (!isFinite(n) || n <= 0) return 0;
    if (text.charAt(text.length - 1) === "%") {
      return (n / 100) * Math.min(box.w, box.h);
    }
    return n;
  }

  // A pure rotation, in degrees, or null for a transform that is anything
  // else. getBoundingClientRect reports the AXIS-ALIGNED box a rotated element
  // occupies — for a thin bar at 45 degrees that is a square as wide as the
  // bar is long — so a rotated box measured naively is exported as that square,
  // painted, with the rotation gone. A connector drawn straight between two
  // corners arrived as a block covering most of the slide.
  //
  // matrix(a,b,c,d,e,f) is a rotation when it is orthonormal, has no
  // translation, and a === d with b === -c. Anything else (a scale, a skew, a
  // mirror, a translate) is left alone and measured as it always was.
  function rotationOf(cs) {
    var text = String(cs.transform || "none");
    if (text === "none") return 0;
    if (text.indexOf("matrix(") !== 0) return null;
    var m = text.slice(7, -1).split(",");
    if (m.length !== 6) return null;
    var a = parseFloat(m[0]), b = parseFloat(m[1]), c = parseFloat(m[2]);
    var d = parseFloat(m[3]), e = parseFloat(m[4]), f = parseFloat(m[5]);
    if (!isFinite(a) || !isFinite(b) || !isFinite(c) || !isFinite(d)) return null;
    if (Math.abs(e) > 0.01 || Math.abs(f) > 0.01) return null;
    if (Math.abs(a * a + b * b - 1) > 0.001) return null;
    if (Math.abs(c * c + d * d - 1) > 0.001) return null;
    if (Math.abs(a - d) > 0.001 || Math.abs(b + c) > 0.001) return null;
    return Math.round((Math.atan2(b, a) * 180) / Math.PI * 100) / 100;
  }

  // The box the element would occupy unrotated, which is the one a rotation
  // has to be applied to. Measured by switching the transform off and back —
  // the element is out of flow in every case this fires on, so nothing else
  // moves while it is off.
  function uprightRect(el) {
    var prior = el.style.transform;
    el.style.transform = "none";
    var rect = el.getBoundingClientRect();
    el.style.transform = prior;
    return rect;
  }

  function firstFamily(stack) {
    if (!stack) return null;
    var first = stack.split(",")[0].trim();
    return first.replace(/^["']|["']$/g, "");
  }

  function transformText(text, mode) {
    if (mode === "uppercase") return text.toUpperCase();
    if (mode === "lowercase") return text.toLowerCase();
    return text;
  }

  // A run of text: one contiguous piece with one computed style.
  function runsOf(el) {
    var runs = [];
    function walk(node, style) {
      for (var i = 0; i < node.childNodes.length; i++) {
        var child = node.childNodes[i];
        if (child.nodeType === 3) {
          var raw = child.nodeValue.replace(/\\s+/g, " ");
          if (!raw.trim()) {
            // Keep a single separating space between runs, drop the rest.
            if (runs.length && !/ $/.test(runs[runs.length - 1].text)) {
              runs[runs.length - 1].text += " ";
            }
            continue;
          }
          var cs = style;
          var colour = rgba(cs.color);
          runs.push({
            text: transformText(raw, cs.textTransform),
            font: firstFamily(cs.fontFamily),
            size: parseFloat(cs.fontSize),
            weight: parseInt(cs.fontWeight, 10) || 400,
            italic: cs.fontStyle === "italic",
            color: colour ? colour.hex : "FFFFFF",
            spacing: cs.letterSpacing === "normal" ? 0 : parseFloat(cs.letterSpacing) || 0
          });
        } else if (child.nodeType === 1) {
          var cs2 = getComputedStyle(child);
          if (cs2.display === "none" || cs2.visibility === "hidden") continue;
          walk(child, cs2);
        }
      }
    }
    walk(el, getComputedStyle(el));
    return runs.filter(function (r) { return r.text.trim().length > 0 || r.text === " "; });
  }

  // An element is a text leaf when it holds text and no block-level child does.
  function isTextLeaf(el) {
    if (!el.textContent || !el.textContent.trim()) return false;
    for (var i = 0; i < el.children.length; i++) {
      var child = el.children[i];
      // A drawing is not an inline word, whatever its display says. An <svg>
      // is display:inline by default, so a box holding one used to qualify as
      // a text leaf — and since textContent includes the drawing's own <text>,
      // a diagram with labels came out as a text atom of its labels and the
      // shapes were never visited at all. That is the whole bug.
      if (String(child.tagName).toLowerCase() === "svg") return false;
      var display = getComputedStyle(child).display;
      if (display !== "inline" && display !== "inline-block" && display !== "contents") return false;
      if (display === "contents" && !isTextLeaf(child)) return false;
    }
    return true;
  }

  function borderOf(cs) {
    var sides = ["Top", "Right", "Bottom", "Left"];
    var widths = sides.map(function (s) { return parseFloat(cs["border" + s + "Width"]) || 0; });
    var maxWidth = Math.max.apply(null, widths);
    if (maxWidth <= 0) return null;
    var styles = sides.map(function (s) { return cs["border" + s + "Style"]; });
    if (styles.every(function (s) { return s === "none" || s === "hidden"; })) return null;
    // Read the colour from a side that actually has width: an element with
    // only a bottom border still reports border-top-color as currentColor.
    var colour = null;
    for (var i = 0; i < sides.length; i++) {
      if (widths[i] > 0 && styles[i] !== "none" && styles[i] !== "hidden") {
        colour = rgba(cs["border" + sides[i] + "Color"]);
        if (colour) break;
      }
    }
    var all = widths.every(function (w) { return Math.abs(w - widths[0]) < 0.01 && w > 0; });
    return {
      width: maxWidth,
      colour: colour ? colour.hex : "FFFFFF",
      alpha: colour ? colour.alpha : 1,
      sides: all ? "all" : widths.map(function (w, i) { return w > 0 ? sides[i].toLowerCase() : null; }).filter(Boolean)
    };
  }

  function measureSlide(slide) {
    var origin = slide.getBoundingClientRect();
    var scs = getComputedStyle(slide);
    var pad = {
      top: parseFloat(scs.paddingTop) || 0,
      right: parseFloat(scs.paddingRight) || 0,
      bottom: parseFloat(scs.paddingBottom) || 0,
      left: parseFloat(scs.paddingLeft) || 0
    };
    var atoms = [];

    // Chrome — the footer and its page indicator — sits in the slide's
    // margin on purpose. It is exported like anything else, but it must not
    // count towards the content extent or every slide reports an overflow.
    var inChrome = false;
    function push(atom) { atom.chrome = inChrome; atoms.push(atom); }

    function visit(el) {
      // The nav chevrons are a screen affordance, not deck content: nothing
      // clicks them in a PDF or a .pptx. (The theme runtime also hides one of
      // the pair at load time, so measuring them exported a lone arrow.)
      // .nav-vert is the vertical drilldown pair and its container; it sits in
      // the bottom margin, so counting it would report an overflow on any
      // slide whose content reaches near the bottom of the design box.
      if (el.classList && (el.classList.contains("nav-prev") ||
                           el.classList.contains("nav-next") ||
                           el.classList.contains("nav-vert"))) return;

      var cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return;

      var spin = rotationOf(cs);
      var rect = spin ? uprightRect(el) : el.getBoundingClientRect();
      var box = {
        x: rect.left - origin.left,
        y: rect.top - origin.top,
        w: rect.width,
        h: rect.height
      };
      if (spin) box.rot = spin;

      if (el.tagName === "IMG") {
        push({ kind: "image", box: box, src: el.getAttribute("src"), alt: el.getAttribute("alt") || "" });
        return;
      }


      // A painted box: a background, a border, or both.
      var fill = rgba(cs.backgroundColor);
      var border = borderOf(cs);
      if ((fill || border) && box.w > 0 && box.h > 0 && !el.classList.contains("slide")) {
        push({
          kind: "box",
          box: box,
          fill: fill ? fill.hex : null,
          fillAlpha: fill ? fill.alpha : 0,
          border: border,
          // Resolved against the box, because PowerPoint's corner adjustment
          // is a fraction of the shorter side and a percentage read as a
          // px length is a different corner on every box it is not 100px
          // wide. The same halving is in the artifact harvest, which keeps
          // the percentage instead because its subset has one.
          radius: radiusPx(cs.borderTopLeftRadius, box),
          cls: el.className || ""
        });
      }

      // A drawing is one picture, not a tree of atoms. Nothing here has a case
      // for <path>, <circle>, <rect> or <line>, so recursing into an <svg> drops
      // every shape — while <text> inside it does look like a text leaf and
      // survives, which is worse than losing the drawing outright: the labels
      // arrive with nothing under them. Rasterised in the pass before this one,
      // so it is already an image here, with its fonts baked in.
      //
      // Placed after the painted box on purpose: the frame can be on the <svg>
      // element itself, and returning before that check loses it.
      if (String(el.tagName).toLowerCase() === "svg") {
        if (el.__sdocRaster) {
          // A drawing the author marked aria-hidden is decoration — a full-bleed
          // overlay of connector lines, say. It is exported like anything else,
          // but counting it towards the content extent makes a slide-sized atom
          // out of it and every side then reports an overflow by exactly the
          // padding. Same reasoning as .slide-bg and the footer, except the
          // declaration comes from the drawing rather than from a class name.
          var decorative = el.getAttribute("aria-hidden") === "true";
          var atom = { kind: "image", box: box, src: el.__sdocRaster, alt: el.getAttribute("aria-label") || "" };
          push(atom);
          if (decorative) atom.chrome = true;
          return;
        }
        // Rasterising failed. Falling through loses less than an empty box
        // would, and the count is reported so the build can say so.
        rasterFailures++;
      }

      if (isTextLeaf(el)) {
        var runs = runsOf(el);
        if (runs.length) {
          var lineHeight = cs.lineHeight === "normal"
            ? parseFloat(cs.fontSize) * 1.2
            : parseFloat(cs.lineHeight);
          push({
            kind: "text",
            box: box,
            runs: runs,
            align: cs.textAlign,
            lineHeight: lineHeight,
            fontSize: parseFloat(cs.fontSize),
            cls: el.className || "",
            tag: el.tagName.toLowerCase()
          });
        }
        return;
      }

      for (var i = 0; i < el.children.length; i++) visit(el.children[i]);
    }

    for (var i = 0; i < slide.children.length; i++) {
      var child = slide.children[i];
      if (child.classList && child.classList.contains("notes")) continue;
      // .slide-bg is full-bleed by design, so it is chrome for the same reason
      // the footer is: it must still be exported, but counting it towards the
      // content extent would report an overflow on every slide that has one.
      inChrome = !!(child.classList && (child.classList.contains("slide-footer") ||
                                        child.classList.contains("slide-bg")));
      visit(child);
    }
    inChrome = false;

    // Content extent, for the overflow report.
    var maxX = 0, maxY = 0, minX = 1e9, minY = 1e9;
    atoms.forEach(function (a) {
      if (a.chrome) return;
      maxX = Math.max(maxX, a.box.x + a.box.w);
      maxY = Math.max(maxY, a.box.y + a.box.h);
      minX = Math.min(minX, a.box.x);
      minY = Math.min(minY, a.box.y);
    });

    return {
      id: slide.id || null,
      spine: parseInt(slide.getAttribute("data-spine") || "0", 10),
      detail: parseInt(slide.getAttribute("data-detail") || "0", 10),
      layout: (slide.className.match(/layout-([a-z0-9-]+)/) || [null, null])[1],
      classes: slide.className,
      background: rgba(getComputedStyle(slide).backgroundColor),
      notes: (function () {
        var aside = slide.querySelector(".notes");
        return aside ? aside.textContent.replace(/\\s+/g, " ").trim() : "";
      })(),
      padding: pad,
      extent: { minX: minX === 1e9 ? 0 : minX, minY: minY === 1e9 ? 0 : minY, maxX: maxX, maxY: maxY },
      atoms: atoms
    };
  }

  var rasterFailures = 0;
  var rasterised = 0;

  // An <svg> handed to an <img> is an isolated document: it cannot see this
  // page's @font-face rules, so a label drawn through one falls back to
  // another face even though the page itself has the font. Measured: the PNG
  // of a webfont label came back byte-identical to the fallback. The faces the
  // labels ask for are copied into the clone first — by then their src is a
  // data: URL, which travels with it.
  //
  // The artifact harvest in src/slide-artifact.js carries the same pair of
  // helpers for the same reason. A fix to one belongs in the other.
  function faceRules() {
    var out = [];
    for (var i = 0; i < document.styleSheets.length; i++) {
      var rules;
      try { rules = document.styleSheets[i].cssRules; } catch (err) { continue; }
      if (!rules) continue;
      for (var j = 0; j < rules.length; j++) {
        var r = rules[j];
        if (!r || !r.constructor || r.constructor.name !== "CSSFontFaceRule") continue;
        var fam = String(r.style.getPropertyValue("font-family") || "");
        out.push({ family: fam.replace(/["']/g, "").trim().toLowerCase(), css: r.cssText });
      }
    }
    return out;
  }

  // Only the faces this drawing's labels ask for: every byte inlined here is
  // spent again on decoding, and the budget this harvest runs on is decoding.
  function facesFor(svg) {
    var want = {};
    var texts = svg.querySelectorAll("text, tspan");
    for (var i = 0; i < texts.length; i++) {
      var ff = "";
      try { ff = getComputedStyle(texts[i]).fontFamily || ""; } catch (err) {}
      var parts = ff.split(",");
      for (var p = 0; p < parts.length; p++) {
        want[parts[p].replace(/["']/g, "").trim().toLowerCase()] = true;
      }
    }
    var all = faceRules();
    var css = [];
    for (var k = 0; k < all.length; k++) {
      if (want[all[k].family]) css.push(all[k].css);
    }
    return css.join("\\n");
  }

  // Draw every <svg> on the page into a PNG, once, before anything is measured.
  // Async because an image has to decode, and the walk that follows is not — so
  // the result is parked on the element and read back synchronously.
  function rasteriseSvgs(done) {
    var docEl = document.documentElement;
    docEl.style.setProperty("--sdoc-slide-scale", "1");

    // A drawing in a slide that is not showing has no size, so every slide is
    // switched on for the duration and put back afterwards.
    var slides = Array.prototype.slice.call(document.querySelectorAll(".slide"));
    var wasActive = slides.map(function (s) { return s.classList.contains("active"); });
    slides.forEach(function (s) { s.classList.add("active"); });

    var targets = [];
    var all = document.querySelectorAll(".slide svg");
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      // The navigation chevrons are chrome; the walk skips them anyway.
      if (el.closest && el.closest(".nav-prev, .nav-next, .nav-vert, .notes")) continue;
      targets.push(el);
    }

    var restore = function () {
      slides.forEach(function (s, i) { if (!wasActive[i]) s.classList.remove("active"); });
      done();
    };
    if (!targets.length) { restore(); return; }

    var left = targets.length;
    var one = function () { if (--left <= 0) restore(); };

    targets.forEach(function (el) {
      try {
        var rect = el.getBoundingClientRect();
        var w = Math.max(1, Math.round(rect.width));
        var h = Math.max(1, Math.round(rect.height));
        var clone = el.cloneNode(true);
        clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
        clone.setAttribute("width", String(w));
        clone.setAttribute("height", String(h));
        var css = facesFor(el);
        if (css) {
          var st = document.createElementNS("http://www.w3.org/2000/svg", "style");
          st.textContent = css;
          clone.insertBefore(st, clone.firstChild);
        }
        var markup = new XMLSerializer().serializeToString(clone);
        var img = new Image();
        img.onload = function () {
          try {
            // Twice the measured size, because the source is vector and the
            // export is printed — but capped by total area. A full-bleed
            // overlay at 2x is an eight-megapixel PNG to encode, and eight of
            // those on one deck is the difference between a harvest that
            // reports and one that is cut off before it does.
            var budget = 4000000;
            var scale = Math.min(2, Math.sqrt(budget / Math.max(1, w * h)));
            if (!(scale > 0.5)) scale = 0.5;
            var c = document.createElement("canvas");
            c.width = Math.max(1, Math.round(w * scale));
            c.height = Math.max(1, Math.round(h * scale));
            var ctx2 = c.getContext("2d");
            ctx2.drawImage(img, 0, 0, c.width, c.height);
            el.__sdocRaster = c.toDataURL("image/png");
            rasterised++;
          } catch (err) {
            // A tainted canvas, usually: something inside the drawing came
            // from a URL the page may not read back.
          }
          one();
        };
        img.onerror = function () { one(); };
        img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(markup);
      } catch (err) {
        one();
      }
    });
  }

  function run() {
    var docEl = document.documentElement;
    // Measure at the design size, not at whatever the window happens to be.
    docEl.style.setProperty("--sdoc-slide-scale", "1");

    var slides = Array.prototype.slice.call(document.querySelectorAll(".slide"));
    var box = { w: 0, h: 0 };
    var out = [];

    slides.forEach(function (slide) {
      var wasActive = slide.classList.contains("active");
      slide.classList.add("active");
      // Park the slide at the origin, unscaled, so measurement is in design px.
      var prior = slide.getAttribute("style") || "";
      slide.setAttribute("style", prior + ";position:absolute;top:0;left:0;transform:none;");
      // A connector is drawn by the deck's own runtime against the boxes the
      // browser laid out, and a slide that is display:none has no boxes. So it
      // is asked for here, once the slide is up and parked at the origin, and
      // the painted rectangles it adds are harvested like any others. The same
      // call is in the other harvest, for the same reason.
      if (window.sdocConnectors) window.sdocConnectors.resolve(slide);
      box.w = Math.max(box.w, slide.offsetWidth);
      box.h = Math.max(box.h, slide.offsetHeight);
      out.push(measureSlide(slide));
      slide.setAttribute("style", prior);
      if (!wasActive) slide.classList.remove("active");
    });

    var payload = {
      box: box, slides: out,
      rasterised: rasterised, rasterFailures: rasterFailures
    };
    var el = document.createElement("script");
    el.type = "application/json";
    el.id = "sdoc-geometry";
    el.textContent = JSON.stringify(payload) + "\\n/*${SENTINEL}*/";
    document.body.appendChild(el);
  }

  // The next frame, or a short timer if no frame comes first.
  //
  // Nothing here needs a painted frame: getBoundingClientRect forces layout by
  // itself, and the script sets the scale and parks each slide on its own. The
  // frame was only a moment for the page to settle. But under
  // --virtual-time-budget Chrome skips virtual time forward whenever nothing
  // it counts as work is pending, and producing a frame is not counted. A deck
  // whose first frame takes real time to paint (two 3200 by 1440 PNGs did it)
  // spent its whole budget in about a second, and was serialised still waiting
  // for that frame, so it never reported. Retrying with a larger budget failed
  // in the same place. A timer is virtual time's own kind of task, so it
  // always runs; where frames flow, the frame still comes first.
  function afterFrame(fn) {
    var done = false;
    var go = function () { if (!done) { done = true; fn(); } };
    requestAnimationFrame(go);
    setTimeout(go, 100);
  }

  function start() {
    // Fonts first: a drawing's labels are rasterised with whatever face has
    // loaded, and measuring before they settle moves everything.
    var go = function () {
      afterFrame(function () {
        rasteriseSvgs(function () { afterFrame(run); });
      });
    };
    if (document.fonts && document.fonts.ready && document.fonts.ready.then) {
      document.fonts.ready.then(go);
    } else {
      go();
    }
  }

  if (document.readyState === "complete") start();
  else window.addEventListener("load", start);
})();
`;

// Runs Chrome with --dump-dom, waiting for the sentinel rather than for the
// process to exit: Chrome flushes the DOM promptly but does not always exit on
// its own, so waiting on exit adds tens of seconds to every build.
// The sentinel is written into the result element by the injected script —
// but it is also sitting in that script's own source, because that is where
// the string comes from. So "the page contains the sentinel" was true the
// instant Chrome serialised anything at all, and the poll below took the first
// dump for a finished measurement however little had run. The result element
// is what actually proves it: the script creates it with this id, and the
// sentinel after that point proves the JSON was written whole.
function harvestComplete(text, elementId) {
  const at = text.indexOf('id="' + elementId + '">');
  return at !== -1 && text.indexOf(SENTINEL, at) !== -1;
}

function dumpDom(chrome, fileUrl, outPath, timeoutMs, megabytes, elementId, attempt, refs, extraArgs) {
  return new Promise((resolve, reject) => {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-geom-"));
    const out = fs.openSync(outPath, "w");

    const child = spawn(
      chrome,
      [
        "--headless=new",
        "--disable-gpu",
        // Without a display there is no vsync, and with no vsync Chrome
        // produces no frames — so requestAnimationFrame never fires. The
        // measuring script waits on one (fonts -> rAF -> rasterise -> payload),
        // so it stops one frame short, never appends its results, and the
        // harvest fails minutes later as "Chrome did not report slide
        // geometry" — naming a timeout for what is a missing frame.
        //
        // Measured on this repo: a probe page whose script marks two nested
        // rAF callbacks logs the synchronous mark and then nothing at all;
        // with this flag both callbacks run in about a second. It is harmless
        // where frames already flow, and it is not specific to one machine —
        // any runner without a display (CI container, ssh session, a locked
        // Mac) has no vsync and hangs the same way.
        //
        // Not --run-all-compositor-stages-before-draw: that restores the
        // second frame on a trivial page and still fails on a real deck, so
        // it tests as a fix and is not one.
        "--disable-frame-rate-limit",
        "--no-first-run",
        "--no-default-browser-check",
        "--hide-scrollbars",
        "--window-size=1920,1080",
        // --dump-dom serialises the page once and does not wait for async
        // work. The measurement waits for webfonts, because text measured in
        // a fallback face is the wrong size, so the page must be held open
        // past that: a virtual-time budget fast-forwards timers and delays
        // the dump until the budget is spent.
        // Virtual time, not wall clock: Chrome fast-forwards through idle
        // periods, so a generous budget costs little on a simple deck. A page
        // cut off before it reports surfaces as "Chrome exited before
        // reporting" or "serialised before it reported its geometry", rather
        // than as anything about time.
        // What virtual time skips over is real-time work it does not count:
        // producing a frame is one. A script that waited on a frame could see
        // the whole budget pass, however large, in about a second, so the
        // measuring scripts no longer depend on one (afterFrame, above).
        // Widened per attempt, exactly as the wall-clock window is. This is
        // the budget that actually binds on a large deck: when it runs out
        // Chrome serialises the page as it stands and exits, so a retry on
        // the same budget fails in the same place every time — three
        // identical failures that read as contention and are not.
        "--virtual-time-budget=" +
          Math.round(Math.max(45000, 30000 + megabytes * 4000 + refs * 1000) * (attempt || 1)),
        "--user-data-dir=" + profile,
        ...(extraArgs || []),
        "--dump-dom",
        fileUrl,
      ],
      // NOT detached, deliberately. Chrome's GPU process, renderers and
      // zygote are separate processes that a kill on this handle does not
      // reap, and `detached: true` plus a process-group kill is the usual
      // remedy — but it also takes the child out of this process's group, so
      // an interrupt at a terminal would no longer reach Chrome and would
      // orphan it. That trades a leak that was never reproduced here for a
      // new source of the same symptom. Left alone until someone can make
      // the leak happen on demand and watch it stop.
      { stdio: ["ignore", out, "ignore"] }
    );

    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(limit);
      try { fs.closeSync(out); } catch {}
      try { child.kill("SIGKILL"); } catch {}
      // Then the profile, synchronously, once nothing is left alive to write
      // into it — and loudly if it still will not go.
      //
      // This was an async rm with an empty callback, which is the whole
      // reason the leak ran for twelve days. The surviving helper wrote files
      // back behind the walk, the final rmdir failed ENOTEMPTY — which
      // `force` does not suppress, it only covers ENOENT — and the error went
      // into a function that ignored it. 2,544 profiles and 8.7GB had
      // accumulated before anyone looked at the disk rather than the process
      // table. A single printed error would have shown it on the first day.
      // Retried: SIGKILL is sent above, but a helper can take a moment to
      // stop, and until it has, the last rmdir fails ENOTEMPTY.
      try {
        fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch (rmErr) {
        console.error(
          `sdoc: could not remove the Chrome profile ${profile} (${rmErr.code || rmErr.message}). ` +
          "Something is still writing to it; it will be left on disk."
        );
      }
      err ? reject(err) : resolve(value);
    };

    const poll = setInterval(() => {
      let text = "";
      try { text = fs.readFileSync(outPath, "utf-8"); } catch { return; }
      if (harvestComplete(text, elementId)) finish(null, text);
    }, 120);

    const limit = setTimeout(
      () => finish(new Error(`Chrome did not report slide geometry within ${timeoutMs} ms`)),
      timeoutMs
    );


    child.on("error", (err) => finish(err));
    child.on("exit", () => {
      // Chrome exited. Give the pipe a moment to drain before deciding it
      // never reported: under load the last write can land after the exit.
      setTimeout(() => {
        let text = "";
        try { text = fs.readFileSync(outPath, "utf-8"); } catch {}
        if (harvestComplete(text, elementId)) finish(null, text);
        else finish(new Error("Chrome exited before reporting slide geometry"));
      }, 400);
    });
  });
}

// Measures a built deck. `htmlPath` must be a file the browser can open with
// its relative assets intact, so the caller writes the temp copy beside the
// original rather than in the system temp directory.
function harvestGeometry(htmlPath, options = {}) {
  return runHarvest(htmlPath, MEASURE_SCRIPT, "sdoc-geometry", options);
}

// The browser half of any harvest: inject a measuring script, open the page in
// headless Chrome, and read back what it left in a <script type="application/json">.
//
// Parameterised because the artifact export runs a second, different script
// over the same page (src/slide-artifact.js) and wants none of this again: the
// temp copy beside the original, the sentinel that proves the page finished,
// the entity-unescaping --dump-dom forces, and the widening retry window.
async function runHarvest(htmlPath, script, elementId, options = {}) {
  const chrome = findChrome();
  if (!chrome) {
    throw new Error(
      "Chrome/Chromium not found. Install Google Chrome or set CHROME_PATH environment variable."
    );
  }

  const resolved = path.resolve(htmlPath);
  const html = fs.readFileSync(resolved, "utf-8");
  // The script goes in before </body>. A page without that tag takes the
  // replacement silently, runs nothing, and fails ninety seconds later as
  // "Chrome did not report" — which names the browser for a fault in the file.
  if (!/<\/body>/i.test(html)) {
    throw new Error(
      `${htmlPath} has no </body>, so the measuring script cannot be injected ` +
        "(a page assembled by hand usually wants <html><body> around it)"
    );
  }
  const injected = html.replace(/<\/body>/i, `<script>${script}</script>\n</body>`);

  const dir = path.dirname(resolved);
  const stamp = Date.now();
  const tmpHtml = path.join(dir, `.${elementId}-${stamp}.html`);
  fs.writeFileSync(tmpHtml, injected, "utf-8");

  // A browser measuring a page is not a fast, reliable operation when the
  // machine is busy: another Chrome on the same box (a parallel test run, a
  // CI job doing something else) delays startup and the virtual-time budget
  // past a fixed deadline, and every attempt then fails identically. So the
  // window grows with each attempt rather than staying put — a contended run
  // gets the time it needs, and only a genuinely broken page spends the lot.
  const attempts = options.attempts || 3;
  // And a big page is slow for a reason that has nothing to do with the
  // machine being busy: a deck with its images embedded is tens of megabytes
  // of base64 that has to be parsed and decoded before a single rect can be
  // read. A fixed deadline tuned on a small deck fails every time on a large
  // one — a 15MB deck missed a 90-second window on every attempt — and the
  // failure looks like contention, which sends you looking in the wrong place.
  const megabytes = Buffer.byteLength(injected, "utf-8") / 1e6;
  // Bytes are a poor proxy on their own. A page that references its pictures
  // instead of embedding them can be a few hundred kilobytes and still have to
  // fetch twenty images off disk, decode them, load eight webfonts and
  // rasterise every drawing before a single rect is correct — none of which is
  // in its byte count. Sized by bytes alone such a page got a 32-second first
  // attempt and failed on a machine with a browser open, which reads as
  // contention. So the work the page refers to counts too, and there is a
  // floor under the whole thing.
  const refs =
    (injected.match(/<img\b/gi) || []).length + (injected.match(/<svg\b/gi) || []).length;
  const baseTimeout =
    options.timeoutMs ||
    Math.max(60000, Math.round(30000 + megabytes * 6000 + refs * 1500));
  let lastError = null;

  try {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const tmpOut = path.join(os.tmpdir(), `${elementId}-${stamp}-${attempt}.dom`);
      try {
        // Give the previous attempt's Chrome time to exit and release the
        // machine before competing with it.
        if (attempt > 1) await new Promise((r) => setTimeout(r, 500 * (attempt - 1)));
        // options.chromeArgs: extra flags for Chrome, such as the one that
        // lets a page open a second window. options.query: a query string
        // for the page's address ("?presenter=1"), for a page that reads
        // its own.
        const dom = await dumpDom(
          chrome, "file://" + tmpHtml + (options.query || ""), tmpOut, baseTimeout * attempt, megabytes, elementId, attempt, refs,
          options.chromeArgs
        );
        const match = dom.match(
          new RegExp(
            '<script type="application/json" id="' + elementId + '">([\\s\\S]*?)\\n/\\*' + SENTINEL + '\\*/'
          )
        );
        if (!match) {
          const tail = dom.slice(-160).replace(/\s+/g, " ");
          throw new Error(`the page was serialised before it reported its geometry; DOM ended: ...${tail}`);
        }
        // --dump-dom serialises the script body with HTML entities escaped.
        const json = match[1]
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">")
          .replace(/&quot;/g, '"');
        return JSON.parse(json);
      } catch (err) {
        lastError = err;
      } finally {
        try { fs.unlinkSync(tmpOut); } catch {}
      }
    }
    throw new Error(
      `${lastError.message} (${attempts} attempts; another browser running on this ` +
        `machine can delay the measurement past the deadline)`
    );
  } finally {
    try { fs.unlinkSync(tmpHtml); } catch {}
  }
}

// Slides whose content runs outside where it belongs.
//
// Two thresholds. Content past the design box is *clipped* — it is not in the
// PDF or the export at all. Content merely past the slide's own padding has
// broken out of the margin the theme reserved: it still renders, but it
// collides with the footer or runs to the edge, which is a defect the author
// has to see. Pass { strict: false } to report only clipping.
function overflowReport(geometry, options = {}) {
  const tolerance = options.tolerance !== undefined ? options.tolerance : 1;
  const strict = options.strict !== false;
  const { box, slides } = geometry;
  const findings = [];

  for (const slide of slides) {
    // A slide with no content atoms has no extent to compare. Its extent
    // reads as all zeros, which would otherwise be reported as content
    // sitting outside the left and top margins.
    if (!slide.atoms.some((a) => !a.chrome)) continue;

    const pad = slide.padding || { top: 0, right: 0, bottom: 0, left: 0 };
    const limits = strict
      ? { left: pad.left, top: pad.top, right: box.w - pad.right, bottom: box.h - pad.bottom }
      : { left: 0, top: 0, right: box.w, bottom: box.h };

    const over = [];
    const check = (amount, edge) => {
      if (amount > tolerance) {
        const clipped =
          (edge === "right" && slide.extent.maxX > box.w + tolerance) ||
          (edge === "bottom" && slide.extent.maxY > box.h + tolerance) ||
          (edge === "left" && slide.extent.minX < -tolerance) ||
          (edge === "top" && slide.extent.minY < -tolerance);
        over.push(`${edge} by ${Math.round(amount)}px${clipped ? " (clipped)" : ""}`);
      }
    };

    check(slide.extent.maxX - limits.right, "right");
    check(slide.extent.maxY - limits.bottom, "bottom");
    check(limits.left - slide.extent.minX, "left");
    check(limits.top - slide.extent.minY, "top");

    if (over.length) {
      findings.push({
        slide: slide.detail ? `${slide.spine}.${slide.detail}` : String(slide.spine),
        id: slide.id,
        layout: slide.layout,
        over,
      });
    }
  }
  return findings;
}

module.exports = { harvestGeometry, runHarvest, overflowReport, harvestComplete, MEASURE_SCRIPT, SENTINEL };
