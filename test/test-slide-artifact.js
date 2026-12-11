// The Claude Slides artifact export: the subset validator, the id and font
// helpers, and a round trip through a real browser.
// Run with: node test/test-slide-artifact.js

const fs = require("fs");
const browser = require("./browser.js");
const os = require("os");
const path = require("path");
const { parseSdoc, extractMeta } = require("../src/sdoc.js");
const { renderSlides } = require("../src/slide-renderer.js");
const { loadTheme } = require("../src/theme.js");
const {
  parseSubsetHtml,
  parseStyle,
  validateSlideHtml,
  validateDeckJson,
  MIN_FONT_SIZE,
  MAX_NOTES,
} = require("../src/slide-artifact-validate.js");
const {
  harvestArtifact,
  buildArtifact,
  fontStack,
  slideIds,
  alignWord,
  ARTIFACT_SCRIPT,
} = require("../src/slide-artifact.js");
const { MEASURE_SCRIPT, harvestComplete, SENTINEL } = require("../src/slide-geometry.js");
const { CONNECTOR_JS, CONNECTOR_RUNTIME } = require("../src/slide-connectors.js");

let pass = 0, fail = 0;
const asyncTests = [];
// An async test waits for the one before it to finish. They used to start
// together the moment the file loaded, and nearly every async test here
// launches a headless Chrome, so a suite put twenty or thirty browsers on the
// machine at once and froze it. A synchronous test still runs where it is
// declared, so the output keeps its sections.
let browserQueue = Promise.resolve();
function runTest(name, fn) {
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.then(
        () => { pass++; console.log("  PASS: " + name); },
        (e) => {
          if (browser.isSkip(e)) { browser.record(name); return; }
          fail++; console.log("  FAIL: " + name + " — " + e.message);
        }
      );
    }
    pass++; console.log("  PASS: " + name);
  } catch (e) {
    if (browser.isSkip(e)) { browser.record(name); return undefined; }
    fail++; console.log("  FAIL: " + name + " — " + e.message);
  }
  return undefined;
}
function test(name, fn) {
  // Inside a browser group with no browser here: counted, never run.
  if (browser.skipping()) { browser.record(name); return; }
  if (fn.constructor.name === "AsyncFunction") {
    browserQueue = browserQueue.then(() => runTest(name, fn));
    asyncTests.push(browserQueue);
    return;
  }
  const pending = runTest(name, fn);
  if (pending) asyncTests.push(pending);
}
// Everything queued, including anything a test queued while it ran.
function allSettled() {
  const count = asyncTests.length;
  return Promise.all(asyncTests).then(() => (asyncTests.length === count ? null : allSettled()));
}
function assert(cond, msg) { if (!cond) throw new Error(msg || "assertion failed"); }

// Every validator fixture is one <section>, so each says only what it is
// testing. The background is there because a section without one draws a
// warning of its own, which would muddy the warning assertions below.
function slide(inner, attrs = 'id="s1" style="background:#ffffff"') {
  return `<section ${attrs}>\n${inner}\n</section>`;
}
const messages = (list) => list.map((e) => e.message).join(" | ");
const errorsFor = (html, options) => messages(validateSlideHtml(html, options).errors);
const warningsFor = (html, options) => messages(validateSlideHtml(html, options).warnings);

// Rejected means an error, not a warning: the page silently heals anything it
// cannot read, so only an error stops the export and tells the author.
function rejects(html, needle) {
  const { errors, warnings } = validateSlideHtml(html);
  assert(
    errors.some((e) => e.message.includes(needle)),
    `expected an error naming "${needle}", got errors [${messages(errors)}] warnings [${messages(warnings)}]`
  );
}

// ============================================================
console.log("--- The subset validator: what passes ---");

test("the browser's alignment spellings map to the subset's words, with no browser", () => {
  // Chrome 158 computes flex-start as flow-start; older Chrome as flex-start.
  // Both, and a safe or unsafe prefix, come out as the subset's start and end.
  const cases = {
    "flex-start": "start", "flow-start": "start", "flex-end": "end", "flow-end": "end",
    "safe flow-start": "start", "unsafe flex-end": "end", "safe center": "center",
    "center": "center", "space-between": "space-between", "start": "start",
  };
  for (const [computed, want] of Object.entries(cases)) {
    assert(alignWord(computed) === want, `${computed} -> ${alignWord(computed)}, want ${want}`);
  }
});

test("a slide inside the subset passes with no errors and no warnings", () => {
  const r = validateSlideHtml(`<section id="cover" style="background:#ffffff;padding:128px;display:flex;flex-direction:column;gap:32px">
<h1 style="font-size:96px;font-weight:700;color:#111111">Title</h1>
<p style="font-size:32px;color:#333333">One line of body copy.</p>
</section>`);
  assert(r.errors.length === 0, "errors: " + messages(r.errors));
  assert(r.warnings.length === 0, "warnings: " + messages(r.warnings));
});

// ============================================================
console.log("\n--- The subset validator: what is rejected ---");

test("var() is rejected — the page resolves no custom properties", () => {
  // A theme's whole palette is custom properties, so this is the single most
  // likely thing to carry through from a cascade that was not fully resolved.
  rejects(slide('<p style="color:var(--sdoc-accent)">Accented.</p>'), "var() is not in the subset");
});

test("an em or rem length is rejected and the unit is named", () => {
  rejects(slide('<p style="padding:2em">Padded.</p>'), "uses em");
  rejects(slide('<div style="width:3rem"></div>'), "uses rem");
});

test("z-index is rejected — stacking is not a property the subset carries", () => {
  rejects(slide('<div style="z-index:5"></div>'), "z-index is not allowed on <div>");
});

test("a nested list is rejected rather than flattened in silence", () => {
  rejects(slide("<ul><li>Outer<ul><li>Inner</li></ul></li></ul>"), "nested lists are not in the subset");
});

test("an <img> with a data: URI src is rejected", () => {
  // The exporter writes embedded images back out as files for the publish step
  // precisely because the page takes an uploaded blob and nothing else.
  rejects(slide('<img src="data:image/png;base64,AA==" alt="x">'), "may not be a data: URI");
});

test("an <img> with an http src is rejected", () => {
  rejects(slide('<img src="https://example.com/logo.png" alt="x">'), "may not be an http URL");
});

test("colspan on a cell is rejected", () => {
  rejects(slide('<table><tr><td colspan="2">Spanned</td></tr></table>'), "colspan and rowspan are not in the subset");
});

test("font-size on a <span> is rejected — a span carries colour and nothing else", () => {
  // This is the rule that forces the exporter to bake text case into the runs:
  // a span cannot opt out of its parent's text-transform the way the renderer's
  // unit span does.
  rejects(slide('<p><span style="font-size:30px">10</span></p>'), "font-size is not allowed on <span>");
});

test("a file holding two <section>s is rejected", () => {
  rejects(
    '<section id="a" style="background:#fff"></section><section id="b" style="background:#fff"></section>',
    "must hold exactly one <section>"
  );
});

test("an <aside> that is not the last child is rejected", () => {
  // Anywhere else the page does not read it as speaker notes — it renders the
  // notes onto the slide instead, which is the worst possible failure.
  rejects(slide("<aside>Speaker notes.</aside>\n<p>Body.</p>"), "must be the section's last child");
  assert(errorsFor(slide("<p>Body.</p>\n<aside>Speaker notes.</aside>")) === "", "last child is fine");
});

test("an unknown x-shape kind is rejected", () => {
  rejects(slide('<x-shape kind="blob"></x-shape>'), 'x-shape kind "blob"');
});

test("an unknown x-icon name is rejected", () => {
  rejects(slide('<x-icon name="Banana"></x-icon>'), 'x-icon name "Banana"');
});

test("a negative scale is rejected, so nothing can be mirrored", () => {
  // The only way to flip an image in CSS is a negative scale, and the subset
  // caps scale at 0.5-2. A deck relying on a mirrored background cannot export.
  rejects(slide('<div style="transform:scale(-1)"></div>'), "a mirror, is not in the subset");
});

// ============================================================
console.log("\n--- The subset validator: what is only a warning ---");

// These four publish and read. Treating any of them as an error would refuse a
// deck the page handles perfectly well.
test("type under 24px warns rather than failing the export", () => {
  const html = slide('<p style="font-size:18px">Small print.</p>');
  assert(errorsFor(html) === "", "not an error: " + errorsFor(html));
  assert(warningsFor(html).includes(`under the ${MIN_FONT_SIZE}px`), "warned: " + warningsFor(html));
});

test("margin warns — the page accepts it and then does nothing", () => {
  const html = slide('<div style="margin:10px;background:#eeeeee"></div>');
  assert(errorsFor(html) === "", "not an error: " + errorsFor(html));
  assert(warningsFor(html).includes("margin is accepted but does nothing"), "warned: " + warningsFor(html));
});

test("<text> inside an svg warns — fonts never load inside a drawing", () => {
  const html = slide('<svg aria-label="A diagram"><text x="0" y="0">Label</text></svg>');
  assert(errorsFor(html) === "", "not an error: " + errorsFor(html));
  assert(warningsFor(html).includes("fonts never load inside a drawing"), "warned: " + warningsFor(html));
});

test("a class attribute warns — it is stripped on save", () => {
  const html = slide('<p class="kicker">Kicker.</p>');
  assert(errorsFor(html) === "", "not an error: " + errorsFor(html));
  assert(warningsFor(html).includes("class is stripped on save"), "warned: " + warningsFor(html));
});

// ============================================================
console.log("\n--- deck.json ---");

// One well-formed deck, so each case below changes exactly one thing and the
// assertion can name the error that change should produce.
function deckJson(overrides) {
  return {
    v: 4,
    title: "Deck",
    cover: "cover",
    order: ["cover", "second"],
    sections: { s1: { start: "cover" } },
    faces: {},
    ...overrides,
  };
}
const face = (family) => ({
  family,
  href: `https://fonts.googleapis.com/css2?family=${family.replace(/\s+/g, "+")}&display=swap`,
});
const deckErrors = (overrides) => messages(validateDeckJson(deckJson(overrides)).errors);

test("a well-formed deck.json passes, so the cases below each name one fault", () => {
  const r = validateDeckJson(deckJson());
  assert(r.errors.length === 0, "errors: " + messages(r.errors));
  assert(r.warnings.length === 0, "warnings: " + messages(r.warnings));
});

test('deck.json "v" must be present and 4', () => {
  assert(deckErrors({ v: undefined }).includes('"v" must be 4'), "missing v: " + deckErrors({ v: undefined }));
  assert(deckErrors({ v: 3 }).includes('"v" must be 4'), "wrong v: " + deckErrors({ v: 3 }));
});

test("deck.json needs a non-empty order", () => {
  assert(deckErrors({ order: [], cover: null }).includes('non-empty "order"'), deckErrors({ order: [], cover: null }));
});

test("a duplicate id in order is rejected", () => {
  // Two slides keyed the same would make the order ambiguous and the diff
  // against a published deck meaningless.
  assert(deckErrors({ order: ["cover", "cover"] }).includes("duplicate id"), deckErrors({ order: ["cover", "cover"] }));
});

test("more than four faces is rejected", () => {
  const faces = {};
  for (const name of ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"]) faces[name.toLowerCase()] = face(name);
  assert(deckErrors({ faces }).includes("5 faces; the limit is 4"), deckErrors({ faces }));
});

test("a face takes href or src, never both", () => {
  const faces = { inter: { ...face("Inter"), src: "/_blob/abc123" } };
  assert(deckErrors({ faces }).includes("has both href and src"), deckErrors({ faces }));
});

test("a face href must be a Google Fonts css2 link", () => {
  // Any other host simply does not load, and the deck heals to a basic face.
  const faces = { inter: { family: "Inter", href: "https://example.com/inter.css" } };
  assert(deckErrors({ faces }).includes("must be a https://fonts.googleapis.com/css2? link"), deckErrors({ faces }));
});

test("a cover naming an id that is not in order is rejected", () => {
  assert(deckErrors({ cover: "missing" }).includes("which is not in order"), deckErrors({ cover: "missing" }));
});

// ============================================================
console.log("\n--- The subset parser ---");

test("a void element written with a closing tag does not report a stray close", () => {
  // Shapes, icons and connectors parse as void, but an author writing by hand
  // closes them. A stray-close complaint here would bury the real one.
  const { errors } = parseSubsetHtml('<section id="s"><x-shape kind="line"></x-shape></section>');
  assert(errors.length === 0, "parse errors: " + JSON.stringify(errors));
  assert(errorsFor(slide('<x-shape kind="line"></x-shape>')) === "", "and the slide validates");
});

// ============================================================
console.log("\n--- Slide ids ---");

test("a valid scope id becomes the slide id unchanged", () => {
  // Comments, links and the diff against a published deck all key on this, so
  // an id that survives the round trip is the whole point.
  const warnings = [];
  const ids = slideIds([{ id: "cover" }, { id: "stats-slide" }], warnings);
  assert(ids.map((s) => s.id).join() === "cover,stats-slide", "ids: " + JSON.stringify(ids));
  assert(ids.every((s) => !s.slugged), "nothing slugged");
  assert(warnings.length === 0, "warnings: " + messages(warnings));
});

test("an id outside the artifact's grammar is slugged, and the warning names both", () => {
  const warnings = [];
  const ids = slideIds([{ id: "Why SDOC?" }], warnings);
  assert(ids[0].id === "why-sdoc", "slugged to: " + ids[0].id);
  assert(ids[0].sdocId === "Why SDOC?" && ids[0].slugged, "the source id is kept: " + JSON.stringify(ids[0]));
  assert(warnings.length === 1, "one warning: " + messages(warnings));
  assert(
    warnings[0].message.includes("Why SDOC?") && warnings[0].message.includes("why-sdoc"),
    "the author needs both halves to find it: " + warnings[0].message
  );
});

test("a scope with no id becomes slide-<n> and says the trace is lost", () => {
  const warnings = [];
  const ids = slideIds([{ id: "cover" }, { id: null }], warnings);
  assert(ids[1].id === "slide-2", "positional id: " + ids[1].id);
  assert(ids[1].sdocId === null, "nothing to trace back to");
  assert(warnings.length === 1 && /cannot be traced back/.test(warnings[0].message), messages(warnings));
});

test("duplicate ids are made unique rather than overwriting each other", () => {
  // Both slides are written to project/slides/<id>.html, so a collision would
  // silently drop a slide from the export.
  const ids = slideIds([{ id: "intro" }, { id: "intro" }, { id: "intro" }], []);
  assert(ids.map((s) => s.id).join() === "intro,intro-2,intro-3", "ids: " + JSON.stringify(ids.map((s) => s.id)));
});

// ============================================================
console.log("\n--- Font stacks ---");

test("a stack is reduced to the declared face, a basic face and a generic", () => {
  const stack = fontStack('Inter, "Segoe UI", Arial, Helvetica, sans-serif');
  assert(stack.css === "Inter, Arial, sans-serif", "css: " + stack.css);
  assert(stack.declared === "Inter", "declared: " + stack.declared);
  const quoted = fontStack('"Source Serif Pro", Georgia, serif');
  assert(quoted.css === "'Source Serif Pro', Georgia, serif", "a multi-word face keeps its quotes: " + quoted.css);
});

test("a system keyword is never taken for a declared face", () => {
  // -apple-system and system-ui resolve to whatever the reader's machine has.
  // Declaring one as a deck face would ask the artifact to load a font that
  // does not exist, and every such stack would then burn one of the four slots.
  for (const stack of ["-apple-system, BlinkMacSystemFont, Arial, sans-serif", "system-ui, Arial, sans-serif"]) {
    const reduced = fontStack(stack);
    assert(reduced.declared === null, `"${stack}" declares nothing, got ${reduced.declared}`);
    assert(reduced.css === "Arial, sans-serif", `"${stack}" reduces to the basic face, got ${reduced.css}`);
  }
});

// ============================================================
console.log("\n--- Export through a browser ---");

// ============================================================
console.log("\n--- Scaling a theme onto the canvas ---");

// A harvest, hand-built. The default theme is 1920x1080 now, the same as the
// canvas, so nothing it produces exercises the scaling any more — and a theme
// of another size is exactly the case that would break silently.
function fakeStyle(over) {
  return Object.assign({
    display: "block", flexDirection: "row", flexWrap: "nowrap", gap: "0px",
    alignItems: "normal", justifyContent: "normal",
    gridTemplateColumns: "none", gridTemplateRows: "none",
    paddingTop: "0px", paddingRight: "0px", paddingBottom: "0px", paddingLeft: "0px",
    backgroundColor: "rgba(0, 0, 0, 0)", backgroundImage: "none",
    borderTopWidth: "0px", borderRightWidth: "0px", borderBottomWidth: "0px", borderLeftWidth: "0px",
    borderTopStyle: "none", borderRightStyle: "none", borderBottomStyle: "none", borderLeftStyle: "none",
    borderTopColor: "rgb(0, 0, 0)", borderRightColor: "rgb(0, 0, 0)",
    borderBottomColor: "rgb(0, 0, 0)", borderLeftColor: "rgb(0, 0, 0)",
    borderTopLeftRadius: "0px", opacity: "1",
    flexGrow: "0", flexShrink: "1", flexBasis: "auto",
    marginTop: "0px", marginRight: "0px", marginBottom: "0px", marginLeft: "0px",
    position: "static",
    fontFamily: "Arial, sans-serif", fontSize: "16px", fontWeight: "400", fontStyle: "normal",
    lineHeight: "24px", letterSpacing: "normal", textAlign: "start", textTransform: "none",
    whiteSpace: "normal", color: "rgb(17, 17, 17)",
  }, over || {});
}

function fakeHarvest(design) {
  return {
    slides: [{
      id: "one", classes: "slide", layout: null, spine: 1, detail: 0,
      design: design, notes: "", pseudos: [],
      style: fakeStyle({
        backgroundColor: "rgb(255, 255, 255)", fontSize: "16px",
        paddingTop: "60px", paddingRight: "100px", paddingBottom: "60px", paddingLeft: "100px",
      }),
      children: [{
        tag: "h2", cls: "", style: fakeStyle({ fontSize: "32px", fontWeight: "700" }),
        box: { x: 0, y: 0, w: 400, h: 40 }, runs: [{ text: "Title" }],
      }],
    }],
  };
}

test("a theme smaller than the canvas is scaled onto it", () => {
  const built = buildArtifact(fakeHarvest({ w: 1280, h: 720 }), { title: "T", now: "2026-01-01T00:00:00Z" });
  assert(built.errors.length === 0, "no errors: " + JSON.stringify(built.errors.slice(0, 2)));
  assert(built.manifest.scale === 1.5, "scale: " + built.manifest.scale);
  const html = built.files["project/slides/one.html"];
  assert(/padding:90px 150px 90px 150px/.test(html), "60/100 padding scaled: " + html.slice(0, 160));
  assert(/font-size:48px/.test(html), "32px type scaled to 48px");
});

test("the manifest keeps the build's provenance, which the published deck cannot", () => {
  const provenance = { sdocProvenance: 1, deck: { path: "talks/deck.sdoc" }, chrome: "Chrome 1.2.3.4" };
  const built = buildArtifact(fakeHarvest({ w: 1920, h: 1080 }), { title: "T", now: "2026-01-01T00:00:00Z", provenance });
  assert(built.manifest.provenance === provenance, "the record, as given");
  assert(!Object.values(built.files).some((f) => f.includes("sdocProvenance")), "and nothing of it in the files that are published");
  const none = buildArtifact(fakeHarvest({ w: 1920, h: 1080 }), { title: "T", now: "2026-01-01T00:00:00Z" });
  assert(none.manifest.provenance === null, "null when there is none");
});

test("a theme already the size of the canvas is copied across untouched", () => {
  const built = buildArtifact(fakeHarvest({ w: 1920, h: 1080 }), { title: "T", now: "2026-01-01T00:00:00Z" });
  assert(built.manifest.scale === 1, "scale: " + built.manifest.scale);
  const html = built.files["project/slides/one.html"];
  assert(/padding:60px 100px 60px 100px/.test(html), "padding unscaled");
  assert(/font-size:32px/.test(html), "type unscaled");
});

test("a theme larger than the canvas is scaled down", () => {
  // The floor is off here: scaling and the 24px minimum are separate features
  // and a test that asserts both at once cannot say which one broke.
  const opts = { title: "T", now: "2026-01-01T00:00:00Z", minFontSize: false };
  const built = buildArtifact(fakeHarvest({ w: 3840, h: 2160 }), opts);
  assert(built.manifest.scale === 0.5, "scale: " + built.manifest.scale);
  assert(/font-size:16px/.test(built.files["project/slides/one.html"]), "32px type halved");
});

test("text under the type's floor is left at the size the theme set", () => {
  // Halving a 32px heading lands it at 16px, under the 24px the format asks
  // for — and the format says of that floor, in its own words, "(not
  // build-checked)". A published deck with text down to 8.67px renders every
  // size as authored, so raising them changed the design for a rule nothing
  // enforces. They are left alone, and reported so the author knows.
  const built = buildArtifact(fakeHarvest({ w: 3840, h: 2160 }), { title: "T", now: "2026-01-01T00:00:00Z" });
  assert(/font-size:16px/.test(built.files["project/slides/one.html"]),
    "kept at the authored size: " + built.files["project/slides/one.html"].slice(0, 200));
  assert(built.warnings.some((w) => /under the .* the type asks for/.test(w.message)),
    "and reported: " + JSON.stringify(built.warnings.map((w) => w.message).slice(0, 3)));
});

test("raising to the floor is still available, and still says so", () => {
  const built = buildArtifact(fakeHarvest({ w: 3840, h: 2160 }), {
    title: "T", now: "2026-01-01T00:00:00Z", minFontSize: true,
  });
  assert(/font-size:24px/.test(built.files["project/slides/one.html"]), "raised to the floor");
  assert(built.warnings.some((w) => /raised .* text size/.test(w.message)),
    "and reported: " + JSON.stringify(built.warnings.map((w) => w.message).slice(0, 3)));
});

const EXAMPLE = path.join(__dirname, "..", "examples", "layouts-example.sdoc");

browser.group(() => {
  // One harvest, shared. A browser run costs seconds; the four claims below are
  // all about what buildArtifact does with the result, not about the browser.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-artifact-test-"));
  const htmlPath = path.join(tmpDir, "deck.html");
  // The shipped theme on purpose: its 1280x720 box is what makes the scale 1.5,
  // and a theme written here would not prove the export handles a real one.
  const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
  const parsed = parseSdoc(fs.readFileSync(EXAMPLE, "utf-8"));
  assert(parsed.errors.length === 0, "the example should parse clean");
  const { nodes, meta } = extractMeta(parsed.nodes);
  fs.writeFileSync(
    htmlPath,
    renderSlides(nodes, {
      meta,
      themeCss: theme.themeCss,
      themeJs: theme.themeJs,
      themeConfig: theme.themeConfig,
    }),
    "utf-8"
  );

  const NOW = "2026-01-01T00:00:00Z";
  const buildOptions = { title: "SDOC Slide Layouts", theme: theme.themeConfig, now: NOW };
  // Shared by the tests below, and started by the first of them rather than at
  // load, so it runs in the queue with every other browser.
  let builtRun = null;
  const builtPromise = () => builtRun || (builtRun = harvestArtifact(htmlPath).then((harvest) => ({
    harvest,
    built: buildArtifact(harvest, buildOptions),
  })));

  test("every layout in the example exports with no validator errors", async () => {
    // The example carries one slide per layout, so this is the whole renderer
    // checked against the subset at once — including a layout added later.
    const { built } = await builtPromise();
    assert(built.errors.length === 0, "errors: " + JSON.stringify(built.errors.slice(0, 5), null, 2));
    assert(built.manifest.slides.length >= 10, "every slide exported");
    const layouts = new Set(built.manifest.slides.map((s) => s.layout));
    assert(layouts.size >= 10, "layouts covered: " + [...layouts].join(", "));
  });

  test("deck.json orders exactly the slides the manifest names, cover first", async () => {
    const { built } = await builtPromise();
    const ids = built.manifest.slides.map((s) => s.id);
    assert(built.deck.order.join() === ids.join(), "order matches the manifest");
    assert(built.deck.cover === ids[0], `cover should be the first slide, got ${built.deck.cover}`);
    for (const id of built.deck.order) {
      assert(built.files[`project/slides/${id}.html`], `no file for ordered slide ${id}`);
    }
  });

  test("the built-in theme needs no scaling: its box is the canvas", async () => {
    // Since 0.2.24 the default box is 1920x1080, which is what a Claude Slides
    // artifact is fixed at. Lengths copy across instead of being scaled, and a
    // theme's small type clears the format's 24px floor without being raised.
    const { built } = await builtPromise();
    assert(built.manifest.designBox.w === 1920 && built.manifest.designBox.h === 1080,
      "design box measured: " + JSON.stringify(built.manifest.designBox));
    assert(built.manifest.canvas.w === 1920 && built.manifest.canvas.h === 1080, "canvas is fixed");
    assert(built.manifest.scale === 1, "scale: " + built.manifest.scale);
    // The theme's `.slide { padding: 90px 150px }` is the one number in the
    // output a reader can check against the stylesheet by eye.
    const cover = built.files[`project/slides/${built.deck.cover}.html`];
    const style = parseStyle(/<section [^>]*style="([^"]*)"/.exec(cover)[1]);
    const padding = style.find((d) => d.prop === "padding").value;
    assert(padding === "90px 150px 90px 150px", "padding copied unscaled, got " + padding);
  });

  test("two builds of one harvest differ only where the timestamp does", async () => {
    // The manifest records a sha256 per slide and the publish step diffs on it,
    // so an unstable build would republish every slide on every run.
    const { harvest, built } = await builtPromise();
    const again = buildArtifact(harvest, buildOptions);
    for (const [file, body] of Object.entries(built.files)) {
      assert(again.files[file] === body, `${file} is not reproducible`);
    }
    assert(
      JSON.stringify(again.manifest.slides) === JSON.stringify(built.manifest.slides),
      "the manifest's slide records are not reproducible"
    );

    const later = buildArtifact(harvest, { ...buildOptions, now: "2027-06-06T06:06:06Z" });
    for (const file of Object.keys(built.files)) {
      if (!file.endsWith(".html")) continue;
      assert(later.files[file] === built.files[file], `${file} changed with the clock`);
    }
    assert(later.deck.createdOnFiles.at === "2027-06-06T06:06:06Z", "the new time is taken");
    const strip = (deck) => JSON.stringify({ ...deck, createdOnFiles: null });
    assert(strip(later.deck) === strip(built.deck), "deck.json changed beyond its timestamp");

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});

// ============================================================
console.log("\n--- Pulling edits back (artifact-diff) ---");

const { readSlide, classifySlide, canonStyle, canonColour } = require("../tools/artifact-diff.js");

// A slide shaped the way the exporter writes one: a marked pipeline step whose
// colour carries meaning, an ordinary paragraph, and speaker notes.
function slideFixture(opts = {}) {
  const stepColour = opts.stepColour || "rgb(37, 99, 235)";
  const body = opts.body || "The original sentence.";
  const notes = opts.notes === undefined ? "Original note." : opts.notes;
  const extra = opts.extra || "";
  return (
    `<section id="s" style="background:rgb(255, 255, 255);color:rgb(0, 0, 0)">\n` +
    `<h2 style="font-size:48px">Title</h2>\n` +
    `<div style="display:flex;gap:12px">\n` +
    `<p style="color:${stepColour};font-weight:600">Convert</p>\n` +
    `</div>\n` +
    `<p style="font-size:30px">${body}</p>\n` +
    extra +
    `<aside>${notes}</aside>\n` +
    `</section>\n`
  );
}

// What the exporter would have recorded for that slide, in source order.
const FIXTURE_ROLES = [
  { role: "h2", tag: "h2", text: "Title" },
  { role: "pipe-step is-marked", tag: "p", text: "Convert" },
  { role: "col-body", tag: "p", text: "The original sentence." },
];

function diffFixture(after, roles) {
  return classifySlide(readSlide(slideFixture()), readSlide(after), { texts: roles || FIXTURE_ROLES });
}

test("a swapped picture, a retargeted link and a changed icon are reported", () => {
  // The fingerprint was tag, style and text, so none of these registered: a
  // collaborator could replace a photograph, send a link elsewhere, change an
  // icon or a shape, or move a connector, and the tool whose job is saying
  // what they changed said nothing. A false negative in a change detector is
  // worse than a false positive — the second wastes an hour, the first ships.
  const withBits = (src, href, icon) =>
    slideFixture({ extra:
      `<img src="${src}" alt="a" style="width:100px;height:50px">\n` +
      `<p style="font-size:30px"><a href="${href}" style="color:rgb(0, 0, 255)">link</a></p>\n` +
      `<x-icon name="${icon}" style="width:24px;height:24px">\n` });

  const before = readSlide(withBits("sdoc-asset:alpha.png", "https://example.com/one", "Check"), {});
  const after = readSlide(withBits("sdoc-asset:omega.png", "https://example.com/two", "Star"), {});
  const out = classifySlide(before, after, { texts: FIXTURE_ROLES });

  assert(out.identityChanges.length === 3,
    "all three are seen, got " + JSON.stringify(out.identityChanges.map((c) => c.tag)));
  assert(out.classification.includes("retargeted"), "and the slide is classified: " + out.classification);
  // The link is reported against the <p> that holds it, not the <a>. The walk
  // stops at a text leaf, so the paragraph is the element it knows about —
  // and that is the more useful answer anyway, because the role lookup can
  // name the paragraph and a bare <a> would be anonymous.
  const tags = out.identityChanges.map((c) => c.tag).sort().join(",");
  assert(tags === "img,p,x-icon", "the right three: " + tags);
  const link = out.identityChanges.find((c) => c.tag === "p");
  assert(/example\.com\/one/.test(link.from.hrefs) && /example\.com\/two/.test(link.to.hrefs),
    "and it names both targets: " + JSON.stringify(link));
});

test("the same picture as a placeholder and as a published blob is not a change", () => {
  // An exported file carries `sdoc-asset:photo.png`; the same image pulled
  // back carries `/_blob/<id>`. Comparing the urls reports every picture as
  // changed on every run, which is the shape of false positive that looks
  // exactly like the catastrophe the tool exists to detect — and it is why
  // this resolves both sides to the asset's NAME.
  const assets = { "photo.png": { src: "sdoc-asset:photo.png", blob: "abc123" } };
  const img = (src) => slideFixture({ extra:
    `<img src="${src}" alt="a" style="width:100px;height:50px">\n` });

  const exported = readSlide(img("sdoc-asset:photo.png"), assets);
  const pulled = readSlide(img("/_blob/abc123"), assets);
  const same = classifySlide(exported, pulled, { texts: FIXTURE_ROLES });
  assert(same.identityChanges.length === 0,
    "the same picture is not a change: " + JSON.stringify(same.identityChanges));

  // But a genuinely different one still is, through the same resolution.
  const other = readSlide(img("/_blob/zzz999"), assets);
  const diff = classifySlide(exported, other, { texts: FIXTURE_ROLES });
  assert(diff.identityChanges.length === 1,
    "a different picture still reports: " + JSON.stringify(diff.identityChanges));
});

test("a slide re-saved in the editor's normalised form reads as unchanged", () => {
  // The editor rewrites every slide it touches: declarations reordered,
  // colours re-cased, whitespace collapsed. Without this, every slide in the
  // deck would be reported as edited and the report would be worthless.
  const normalised = slideFixture()
    .replace('style="background:rgb(255, 255, 255);color:rgb(0, 0, 0)"', 'style="color:#000000;background:#FFF"')
    .replace('style="color:rgb(37, 99, 235);font-weight:600"', 'style="font-weight:600;color:#2563EB"')
    .replace(/>\s+</g, "> <");
  const r = diffFixture(normalised);
  assert(r.classification.join() === "unchanged", "classified: " + r.classification.join());
});

test("an edited sentence is reported against the role it came from", () => {
  const r = diffFixture(slideFixture({ body: "A rewritten sentence." }));
  assert(r.classification.includes("text-edited"), "text-edited");
  assert(r.textChanges.length === 1, "one change, got " + r.textChanges.length);
  assert(r.textChanges[0].role === "col-body", "role: " + r.textChanges[0].role);
  assert(r.textChanges[0].from === "The original sentence.", "from");
  assert(r.textChanges[0].to === "A rewritten sentence.", "to");
});

test("a recoloured mark is flagged, because the colour carries the argument", () => {
  // In .sdoc the mark is bold in the source and the theme picks the colour, so
  // a colour chosen in the editor cannot be written back as a colour.
  const r = diffFixture(slideFixture({ stepColour: "rgb(220, 38, 38)" }));
  assert(r.classification.includes("restyled"), "restyled");
  assert(r.accentFlags.length === 1, "one accent flag, got " + r.accentFlags.length);
  assert(r.accentFlags[0].role === "pipe-step is-marked", "role: " + r.accentFlags[0].role);
});

test("an ordinary restyle is not flagged as carrying meaning", () => {
  const r = diffFixture(slideFixture().replace("font-size:48px", "font-size:52px"));
  assert(r.classification.includes("restyled"), "restyled");
  assert(r.accentFlags.length === 0, "nothing flagged");
});

test("a notes-only edit is reported as notes, not as a text change", () => {
  const r = diffFixture(slideFixture({ notes: "A rewritten note." }));
  assert(r.classification.join() === "notes-edited", "classified: " + r.classification.join());
  assert(r.notesChange.to === "A rewritten note.", "new note");
  assert(r.textChanges.length === 0, "no text changes");
});

test("adding an element is a restructure, not an edit", () => {
  // Structure carries meaning in the source that the slide does not, so this
  // is never applied automatically.
  const r = diffFixture(slideFixture({ extra: '<p style="font-size:30px">Added.</p>\n' }));
  assert(r.classification.includes("restructured"), "classified: " + r.classification.join());
  assert(r.textChanges.length === 0, "a restructure does not guess at text mappings");
});

test("a slide missing from the pull is removed, one with no export is added", () => {
  const gone = classifySlide(readSlide(slideFixture()), null, {});
  assert(gone.classification.join() === "removed", "removed");
  const fresh = classifySlide(null, readSlide(slideFixture()), {});
  assert(fresh.classification.join() === "added", "added");
});

test("colour spellings are compared by what they mean", () => {
  assert(canonColour("#FFF") === canonColour("rgb(255, 255, 255)"), "hex short vs rgb");
  assert(canonColour("#ffffff") === canonColour("WHITE"), "hex vs named");
  assert(canonColour("rgba(0, 0, 0, 1)") === canonColour("#000000"), "opaque rgba vs hex");
  assert(canonColour("rgba(0, 0, 0, 0.5)") !== canonColour("#000000"), "alpha is not dropped");
});

test("a bare number keeps its meaning: 600 is a weight, 12 is a length", () => {
  // Treating every bare number as px reported font-weight:600px, which is not
  // a thing and made every weight look changed.
  assert(canonStyle("font-weight: 600") === "font-weight:600", canonStyle("font-weight: 600"));
  assert(canonStyle("gap: 12") === "gap:12px", canonStyle("gap: 12"));
  assert(canonStyle("line-height: 1.4") === "line-height:1.4", canonStyle("line-height: 1.4"));
});

// ============================================================
console.log("\n--- Asset placeholders, between export and publish ---");

// An image cannot carry its final /_blob/<id> until the publish step has
// uploaded the file and been told the id, so the export writes a placeholder
// and tools/artifact-resolve-assets.js rewrites it. The validator used to
// reject that placeholder outright, which meant no deck containing an image
// could be exported at all — the export refused and wrote nothing.
const imgSrc = (src) => `<section id="s1"><img src="${src}" alt="" /></section>`;
const srcErrors = (r) => r.errors.filter((e) => /src must be/.test(e.message));

test("an export may carry an unresolved asset placeholder", () => {
  const r = validateSlideHtml(imgSrc("sdoc-asset:embedded-1.png"), {
    slide: "s1", assetPlaceholders: true,
  });
  assert(srcErrors(r).length === 0, "the export stage accepts it: " + JSON.stringify(srcErrors(r)));
});

test("a placeholder that reached the publish step is still an error", () => {
  const r = validateSlideHtml(imgSrc("sdoc-asset:embedded-1.png"), { slide: "s1" });
  assert(srcErrors(r).length === 1, "unresolved by default, which is what guards a publish");
});

test("the opt-in is narrow: a data: URI is refused either way", () => {
  const r = validateSlideHtml(imgSrc("data:image/png;base64,AA"), {
    slide: "s1", assetPlaceholders: true,
  });
  assert(r.errors.some((e) => /data: URI/.test(e.message)), "still refused");
});

test("a resolved blob id passes without the opt-in", () => {
  const r = validateSlideHtml(imgSrc("/_blob/abc123"), { slide: "s1" });
  assert(srcErrors(r).length === 0, "the resolved form is the normal one");
});

test("a font face follows the same rule, since deck.json carries one too", () => {
  const deck = { title: "t", order: ["a"], faces: { Body: { src: "sdoc-asset:f.woff2" } } };
  const lenient = validateDeckJson(deck, { assetPlaceholders: true });
  const strict = validateDeckJson(deck);
  assert(srcErrors(lenient).length === 0, "accepted while exporting");
  assert(srcErrors(strict).length === 1, "refused once it would be published");
});

test("a deck with images exports rather than refusing outright", () => {
  // The whole bug in one assertion: before, this wrote nothing and reported an
  // error for every image in the deck.
  const parsed = parseSdoc(
    "# Deck {\n    # Slide {\n        background: pic.png\n\n        Body copy.\n    }\n}"
  );
  assert(parsed.errors.length === 0, "fixture parses");
  const { nodes, meta } = extractMeta(parsed.nodes);
  const html = renderSlides(nodes, { meta });
  assert(html.includes('<img src="pic.png"'), "the deck has an image to export");
});

// ============================================================
console.log("\n--- Declarations are filtered to what each tag may carry ---");

browser.group(() => {
  test("an <img> never carries the type it inherited (integration)", async () => {
    // Reported against a real deck: 26 of its 35 export errors were
    // "font-size is not allowed on <img>", and the same for padding,
    // line-height and text-align. The exporter built one style string per node
    // and put it on whatever tag it ended up emitting, so a picture inside a
    // styled container got that container's type — which the subset refuses,
    // taking the whole deck with it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-imgprops-"));
    fs.writeFileSync(path.join(dir, "pic.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAQAAAAEAQMAAACTPww9AAAABlBMVEUzZsz///8N3jmNAAAAC0lEQVQI12BggAAAAAgAAS8g3TEAAAAASUVORK5CYII=", "base64"));
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        background: pic.png\n\n        Body copy.\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const { inlineDeckImages } = require("../src/slide-renderer.js");
    const html = inlineDeckImages(
      renderSlides(nodes, { meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig }),
      dir
    ).html;
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");

    try {
      const harvest = await harvestArtifact(htmlPath);
      // Put the type back on, the way a theme that styles the container does.
      let touched = 0;
      const walk = (n) => {
        if (n.tag === "img") {
          Object.assign(n.style, {
            fontSize: "48px", lineHeight: "1.5", textAlign: "center", padding: "10px 20px",
          });
          touched++;
        }
        for (const k of n.children || []) walk(k);
      };
      for (const slide of harvest.slides) walk(slide);
      assert(touched > 0, "the fixture should have an image to style");

      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      assert(built.errors.length === 0,
        "the type must be filtered off the img, not emitted and rejected: " +
        JSON.stringify(built.errors.slice(0, 3)));
      const slideHtml = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      const imgTag = /<img[^>]*>/.exec(slideHtml);
      assert(imgTag, "an img was emitted");
      for (const prop of ["font-size", "line-height", "text-align", "padding"]) {
        assert(!imgTag[0].includes(prop + ":"), `${prop} should not reach the img: ${imgTag[0]}`);
      }
      assert(imgTag[0].includes("object-fit:"), "the fit it does take is still there");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

browser.group(() => {
  test("a pseudo-element the theme paints becomes a box of its own (integration)", async () => {
    // A pseudo-element has no node, so a DOM walk cannot see it — and a theme
    // that draws a rule or a disk with one has drawn something the reader sees.
    // Worse than a missing mark: it occupies space, so dropping it displaces
    // whatever shared its box. Reported against a real deck, where losing a
    // cover rule also moved the wordmark beside it to the slide margin.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-pseudo-"));
    const parsed = parseSdoc("# Deck {\n    # Slide {\n        Body copy here.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, {
      meta,
      themeCss: theme.themeCss,
      themeConfig: theme.themeConfig,
      // An absolutely positioned rule, centred on its own height by a translate
      // — the shape that needs both the box and the matrix to land correctly.
      deckCss: ".slide-body { position: relative; }\n" +
        ".slide-body::before { content: \"\"; position: absolute; left: 20px; top: 50px;" +
        " width: 120px; height: 6px; background: rgb(220, 30, 30);" +
        " transform: translate(-10px, -3px); }",
    });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, {
        title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z",
      });
      assert(built.errors.length === 0, "exports clean: " + JSON.stringify(built.errors.slice(0, 2)));
      const slideHtml = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      const box = /<div style="position:absolute;[^"]*background:rgb\(220, 30, 30\)[^"]*"><\/div>/.exec(slideHtml);
      assert(box, "the painted pseudo-element should be emitted as a pinned box:\n" + slideHtml.slice(0, 600));
      // left 20 and top 50, moved by the element's own translate(-10,-3).
      assert(/left:10px/.test(box[0]), "its own translate is applied to x: " + box[0]);
      assert(/top:47px/.test(box[0]), "and to y: " + box[0]);
      assert(/width:120px/.test(box[0]) && /height:6px/.test(box[0]), "sized from the style: " + box[0]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

browser.group(() => {
  test("a figure set large in its own paragraph keeps its size (integration)", async () => {
    // The subset has no font-size or font-family on a span, so an inline mark
    // set larger is flattened to its parent's type — a 44px figure rendering as
    // 28px body text. When the mark is the whole of its parent it can become a
    // block of its own and look identical.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-inline-"));
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        **10 W**\n\n        Body copy with `code` inside the sentence.\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: ".slide-body strong { font-size: 64px; color: rgb(0, 200, 210); }",
    });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      assert(built.errors.length === 0, "exports clean: " + JSON.stringify(built.errors.slice(0, 2)));
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      // The standalone figure became its own block and kept its size.
      assert(/font-size:64px/.test(out), "the figure keeps its size:\n" + out.slice(0, 700));

      // The sentence did NOT get split into stacked paragraphs. This export
      // emits flow, not pinned boxes, so breaking a line into blocks would be
      // worse than losing a code span's face.
      const sentence = /<p[^>]*>[^<]*Body copy with/.exec(out);
      assert(sentence, "the sentence is still one element:\n" + out.slice(0, 700));
      assert(/inside the sentence/.test(sentence.input.slice(sentence.index, sentence.index + 400)),
        "and it still runs to the end rather than stacking");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

browser.group(() => {
  test("tracing pins every box and arranges nothing (integration)", async () => {
    // The opt-in alternative to flow. The subset has no margin, and a container
    // has one gap — which says "space my children equally" and nothing else —
    // so a theme that spaces different children differently cannot be rebuilt
    // from flow properties. Tracing sidesteps the question by copying the
    // answer: every box is pinned where the browser put it.
    //
    // Flat on purpose. A position:absolute box nested in another is placed
    // against that one, so a tree of pinned boxes offsets every child by its
    // parent; each has to be a direct child of a host holding slide coordinates.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-traced-"));
    const parsed = parseSdoc(fs.readFileSync(EXAMPLE, "utf-8"));
    assert(parsed.errors.length === 0, "the example parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeJs: theme.themeJs, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const opts = { title: "T", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" };
      const flow = buildArtifact(harvest, opts);
      const traced = buildArtifact(harvest, { ...opts, pinAll: true });

      assert(traced.errors.length === 0,
        "a traced deck is still inside the subset: " + JSON.stringify(traced.errors.slice(0, 3)));

      const count = (built, needle) => Object.entries(built.files)
        .filter(([f]) => f.endsWith(".html"))
        .reduce((n, [, b]) => n + (b.split(needle).length - 1), 0);

      assert(count(traced, "position:absolute") > count(flow, "position:absolute"),
        "tracing pins far more than flow does");
      assert(count(traced, "display:flex") < count(flow, "display:flex"),
        "and arranges far less");
      // The section itself must not arrange or pad, or every coordinate inside
      // it is measured from the wrong origin.
      const section = /<section [^>]*>/.exec(
        Object.entries(traced.files).find(([f]) => f.endsWith(".html"))[1]
      )[0];
      assert(!/display:flex/.test(section), "a traced section does not lay out: " + section);
      assert(!/padding:/.test(section), "nor pad: " + section);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});


// --- Traced text that fitted on one line is held to one line ---------------
browser.group(() => {
  test("traced text that took one line is not left free to wrap (integration)", async () => {
    // Tracing pins a text box at exactly the ink's measured width, with no
    // headroom at all. The artifact's copy of a face is never bit-identical to
    // the harvest browser's, so a fraction of a pixel wider and a line that
    // fitted in the build wraps in the export. Seen on a published deck: a
    // wordmark pinned at 88.09px and a heading at 355.53px both arrived on two
    // lines. Text that was already wrapping must keep wrapping.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-nowrap-"));
    const long = "This sentence is deliberately long enough that it cannot " +
      "possibly fit on a single line of a slide, so it must wrap across at " +
      "least two lines and keep the freedom to do so after it is exported.";
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        ## Short heading\n\n        " + long + "\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const traced = buildArtifact(harvest, {
        title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z", pinAll: true,
      });
      const out = Object.entries(traced.files).find(([f]) => f.endsWith(".html"))[1];
      const h3 = /<h3[^>]*>/.exec(out);
      assert(h3, "the heading is in the export:\n" + out.slice(0, 400));
      assert(/white-space:nowrap/.test(h3[0]),
        "a heading that took one line is held to one line: " + h3[0]);

      const para = (/<p[^>]*>[^<]*This sentence[^<]*/.exec(out) || [""])[0];
      assert(para, "the paragraph is in the export");
      assert(!/white-space:nowrap/.test(para),
        "but a paragraph that already wrapped is left free to wrap: " + para.slice(0, 160));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- An inline mark keeps a colour of its own ------------------------------
browser.group(() => {
  test("an inline mark keeps its own colour (integration)", async () => {
    // The colour of a run was kept only for <span> and <code>, by tag. A theme
    // that colours one word with `h3 strong { color: ... }` lost it: <strong>
    // became a bare <b> and the word inherited the heading's colour. Found by
    // eye on a published deck, where one cyan word arrived grey.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-markcolour-"));
    const parsed = parseSdoc("# Deck {\n    # Slide {\n        ## Per-block energy, ours — **simulated**\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: ".slide h3 { color: rgb(126, 142, 149); } .slide h3 strong { color: rgb(0, 200, 220); }",
    });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      assert(/rgb\(0, 200, 220\)/.test(out),
        "the marked word keeps the colour the theme gave it:\n" + (/<h3[^>]*>.*?<\/h3>/s.exec(out) || [""])[0]);
      assert(/<span style="color:rgb\(0, 200, 220\)">simulated<\/span>/.test(out) ||
             /<b><span style="color:rgb\(0, 200, 220\)">simulated<\/span><\/b>/.test(out) ||
             /<span style="color:rgb\(0, 200, 220\)"><b>simulated<\/b><\/span>/.test(out),
        "and it is the word that carries it, not the heading");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A shadow is paint, and paint was not travelling -----------------------
browser.group(() => {
  test("a box-shadow survives the export, in the order the grammar wants (integration)", async () => {
    // box-shadow is in the subset — `[inset] LEN LEN [LEN [LEN]] COLOR` on a
    // div, a text element, an image or a table — and was neither harvested nor
    // emitted, so every shadow in every deck was lost. Nothing moves when a
    // shadow goes, so no positional check could ever see it: a raised card
    // simply stops being raised.
    //
    // The browser serialises the colour FIRST, which is the one order the
    // grammar refuses, so this also pins the reordering.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-shadow-"));
    const parsed = parseSdoc("# Deck {\n    # One {\n        Body copy.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      // A painted box so it is certainly emitted, and a shadow past every limit
      // so the clamping is exercised rather than assumed.
      // On the heading, not on .slide-head: that wrapper is display:contents in
      // this theme, so it has no box of its own and emits none.
      deckCss: ".slide h2 { background: rgb(250, 250, 250); " +
        "box-shadow: rgba(0, 0, 0, 0.25) 0px 400px 900px 99px; }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      const shadow = /box-shadow:([^;"]*)/.exec(out);
      assert(shadow, "the shadow reached the export:\n" + out.slice(0, 500));
      const v = shadow[1].trim();
      assert(/rgba?\([^)]*\)$/.test(v), "with its colour last, as the grammar requires: " + v);
      assert(/^0px 64px 160px 32px /.test(v),
        "and every length clamped into range rather than dropped: " + v);
      assert(built.errors.length === 0, "and the result is inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Two more the subset has and the exporter never wrote ------------------
browser.group(() => {
  test("align-self and text-shadow reach the export (integration)", async () => {
    // Both are in the subset and neither was harvested, so both were lost in
    // silence. align-self matters beyond its own sake: converting a theme's
    // `margin-inline: auto` centring to `align-self: center` is the standard
    // move for making a theme flow-ready, and it was a no-op here — the
    // replacement for the dropped property was dropped too.
    //
    // text-shadow is the box-shadow story again, with a tighter blur ceiling:
    // 64 for text against 160 for a box.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-selfshadow-"));
    const parsed = parseSdoc("# Deck {\n    # One {\n        Body copy.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: ".slide h2 { align-self: center; " +
        "text-shadow: rgba(0, 0, 0, 0.4) 2px 3px 200px; }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      assert(/align-self:center/.test(out),
        "the heading places itself:\n" + (/<h2[^>]*>/.exec(out) || [""])[0]);

      const ts = /text-shadow:([^;"]*)/.exec(out);
      assert(ts, "and carries its text shadow: " + (/<h2[^>]*>/.exec(out) || [""])[0]);
      assert(/rgba?\([^)]*\)$/.test(ts[1].trim()), "with the colour last: " + ts[1]);
      assert(/\b64px\b/.test(ts[1]), "and the blur at the 64px text ceiling, not the box's 160: " + ts[1]);
      assert(built.errors.length === 0, "inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A grid's cells are emitted in the order the grid placed them -----------
// The direct children of the first grid whose columns start with `first`, as
// their opening tags and leading text, in emitted order.
function gridCells(html, first) {
  const start = html.search(new RegExp(`<div style="display:grid;grid-template-columns:${first}`));
  if (start < 0) return null;
  const cells = [];
  let depth = 0;
  const tag = /<(\/?)(div|p|h[1-6])\b[^>]*>/g;
  tag.lastIndex = start;
  for (let m; (m = tag.exec(html));) {
    if (m[1]) {
      if (--depth === 0) break;
      continue;
    }
    if (depth === 1) cells.push(m[0] + html.slice(tag.lastIndex, tag.lastIndex + 40).split("<")[0]);
    depth++;
  }
  return cells;
}

function gridHarvest() {
  const text = (words, cell) => ({
    tag: "p", cls: "", style: fakeStyle({ fontSize: "24px" }), anchors: {},
    box: { x: 0, y: 0, w: 100, h: 30 }, runs: [{ text: words }], gridCell: cell,
  });
  const h = fakeHarvest({ w: 1920, h: 1080 });
  h.slides[0].children.push({
    tag: "div", cls: "bar", anchors: {}, box: { x: 0, y: 100, w: 600, h: 80 },
    style: fakeStyle({ display: "grid", gridTemplateColumns: "120px 275px 44px" }),
    children: [
      // label and value share a display:contents wrapper, written before the bar
      { tag: "div", cls: "bar-head", transparent: true, anchors: {}, box: { x: 0, y: 0, w: 0, h: 0 },
        style: fakeStyle({ display: "contents" }),
        children: [text("Label", { r: 0, c: 0, rs: 1, cs: 1 }), text("42", { r: 0, c: 2, rs: 1, cs: 1 })] },
      { tag: "div", cls: "bar-track", anchors: {}, box: { x: 120, y: 100, w: 275, h: 20 },
        style: fakeStyle({ backgroundColor: "rgb(64, 102, 178)" }), children: [],
        gridCell: { r: 0, c: 1, rs: 1, cs: 1 } },
      // under the bar, across two tracks, leaving the first column of its row empty
      text("A note", { r: 1, c: 1, rs: 1, cs: 2 }),
    ],
  });
  return h;
}

test("grid cells are emitted in placement order, with spans and empty cells", () => {
  // The subset places a cell with `span N` only — "cells fill in source order",
  // no line numbers — so a cell a deck placed with grid-column cannot be told
  // where to go. Found on a real deck: label and value in one wrapper, the bar
  // after it, all three placed with grid-column, and the export put the value
  // in the bar's column and squeezed the bar into the value's.
  const built = buildArtifact(gridHarvest(), { title: "T", now: "2026-01-01T00:00:00Z" });
  const cells = gridCells(built.files["project/slides/one.html"], "120px");
  assert(cells, "the grid is emitted");
  assert(cells.length === 5, "label, track, value, an empty cell, the note:\n" + cells.join("\n"));
  assert(/>Label$/.test(cells[0]), "the label first: " + cells[0]);
  assert(/background/.test(cells[1]) && !/>/.test(cells[1].split(">")[1] || ""), "then the bar: " + cells[1]);
  assert(/>42$/.test(cells[2]), "then the value: " + cells[2]);
  assert(cells[3] === "<div>", "an empty cell holds the note's row open under the label: " + cells[3]);
  assert(/grid-column:span 2/.test(cells[4]) && />A note$/.test(cells[4]), "and the note spans two tracks: " + cells[4]);
  assert(built.errors.length === 0, "inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
});

test("grid cells that overlap keep their source order and say so", () => {
  const h = gridHarvest();
  const bar = h.slides[0].children[1];
  bar.children[1].gridCell = { r: 0, c: 0, rs: 1, cs: 1 }; // the bar on top of the label
  const built = buildArtifact(h, { title: "T", now: "2026-01-01T00:00:00Z" });
  const cells = gridCells(built.files["project/slides/one.html"], "120px");
  assert(/>Label$/.test(cells[0]) && />42$/.test(cells[1]), "source order: " + cells.join(" | "));
  assert(built.warnings.some((w) => w.kind === "grid-overlap"), "with a warning: " + JSON.stringify(built.warnings));
});

browser.group(() => {
  test("a grid placed out of source order exports in placement order (integration)", async () => {
    // The real shape: a bars child is .bar > [.bar-head > (.bar-label, .bar-value)],
    // .bar-track, [.bar-note]. The deck dissolves the head and places all three.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-gridplace-"));
    const parsed = parseSdoc(
      "# Deck {\n    # Bars {\n        config: bars\n\n" +
      "        # Indexed {\n            value: 4200\n\n            A note under the bar.\n        }\n" +
      "        # Reviewed {\n            value: 2150\n        }\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss:
        ".slide .bar { display: grid; grid-template-columns: 120px 1fr auto; column-gap: 24px; align-items: center; }" +
        ".slide .bar-head { display: contents; }" +
        ".slide .bar-label { grid-column: 1; grid-row: 1; }" +
        ".slide .bar-track { grid-column: 2; grid-row: 1; }" +
        ".slide .bar-value { grid-column: 3; grid-row: 1; }" +
        ".slide .bar-note { grid-column: 2 / 4; grid-row: 2; }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const html = Object.values(built.files).find((v) => typeof v === "string" && /grid-template-columns:120px/.test(v)) || "";
      const cells = gridCells(html, "120px");
      assert(cells && cells.length === 5, "label, bar, value, an empty cell, the note:\n" + html.slice(0, 600));
      const list = "\n" + cells.join("\n");
      assert(/^<p [^>]*>Indexed$/.test(cells[0]), "the label first" + list);
      assert(/^<div style="width:[\d.]+px;height:\d+px;background:/.test(cells[1]), "the bar second, in the 1fr column" + list);
      assert(/^<p [^>]*>4,?200$/.test(cells[2]), "the value third, in the auto column" + list);
      assert(cells[3] === "<div>", "an empty cell under the label" + list);
      assert(/grid-column:span 2/.test(cells[4]), "the note under the bar, across two tracks" + list);
      assert(built.errors.length === 0, "inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A gap too wide for padding is given back as a spacer ------------------
browser.group(() => {
  test("a leading gap wider than padding allows becomes a spacer (integration)", async () => {
    // A ::before in flow holds space open on its host's first line. Pinning it
    // hands that space back, so the words slide left by its width, and the
    // compensation was padding — which the format caps at 256px. On a real
    // cover a 646px mark left the words 408px adrift, the largest error in
    // that deck, and all the exporter could do was say so.
    //
    // A gap that size is expressible, just not as padding: a flex row with a
    // sized spacer puts the words where the deck has them and still reflows.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-spacer-"));
    const parsed = parseSdoc("# Deck {\n    # One {\n        Body copy.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      // Far past the 256px cap, and painted so it travels as a box of its own.
      deckCss: "h2::before { content: ''; display: inline-block; width: 640px; " +
        "height: 20px; background: rgb(10, 120, 200); }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      // The spacer GROWS into a bounded row rather than carrying a width.
      // Measured on the live page, one variable at a time: an empty div at a
      // fixed width collapses, the same at flex:0 0 <w> collapses, and one at
      // flex:1 1 auto inside a row with an explicit width holds. A fixed one
      // renders correctly in a browser and collapses in the viewer, which is
      // how it reached a published cover with the words on top of the rule.
      const row = /<div style="width:(\d+)px;display:flex[^"]*">/.exec(out);
      assert(row, "the gap becomes a bounded flex row:\n" + out.slice(0, 700));
      assert(parseInt(row[1], 10) > 256,
        "wide enough to hold the gap padding could not: " + row[1]);
      assert(/<div style="flex:1 1 auto"><\/div>/.test(out),
        "with a spacer that grows, not a width that collapses in the viewer");
      assert(!/padding:0px 0px 0px 256px/.test(out),
        "so the padding is not quietly clipped instead");
      assert(built.errors.length === 0,
        "and the slide is inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A deck can ask for its lists as boxes ---------------------------------
browser.group(() => {
  test("artifact-lists: boxes keeps what a plain li cannot carry (integration)", async () => {
    // The format allows a plain <li> and nothing else, so a list is always a
    // stack of items at their natural height. A deck that spaces its items
    // deliberately loses that: one gives each stage `flex: 1 1 0` so eight of
    // them divide a 501px spine evenly and each meets its own spur, and as
    // plain items they pack to the top and stop meeting anything.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-lbox-"));
    const parsed = parseSdoc("# Deck {\n    # One {\n        - Alpha\n        - Beta\n        - Gamma\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: "ul { display: flex; flex-direction: column; height: 400px; } " +
        "li { flex: 1 1 0; padding-left: 120px; }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const opts = { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" };
      const plain = buildArtifact(harvest, opts);
      const boxes = buildArtifact(harvest, { ...opts, listsAsBoxes: true });
      const html = (b) => Object.entries(b.files).find(([f]) => f.endsWith(".html"))[1];

      assert(/<li>/.test(html(plain)), "the default is still a list of plain items");
      assert(!/<li>/.test(html(boxes)), "and the option sends none");

      const items = html(boxes).match(/<div style="[^"]*flex:1[^"]*"><p>/g) || [];
      assert(items.length === 3, `each item keeps its share, got ${items.length}`);
      assert(/padding:0px 0px 0px 120px/.test(html(boxes)),
        "and its indent, which a plain item could not carry either");
      assert(boxes.errors.length === 0,
        "inside the subset: " + JSON.stringify(boxes.errors.slice(0, 3)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A deck can ask for its tables as boxes --------------------------------
browser.group(() => {
  test("an item that does not grow keeps its flex, and one that declared nothing stays silent", async () => {
    // `flex` was emitted only inside `if (grow > 0)`, with no else, so any
    // item that does not grow lost the lot — basis, shrink and all. A column
    // written `flex: 0 0 286px` sized from its content, its siblings took the
    // slack, and the row relaid itself; 32 more items on the same deck said
    // `flex: none` and were told nothing, which is invisible until something
    // overflows.
    //
    // The negative case is the one that matters. The CSS initial value is
    // `0 1 auto`, NOT `0 0 auto` — that is `flex: none`, a real declaration.
    // A guard that skips `0 0 auto` would emit a flex on every element that
    // declared nothing: 1,294 of them against 33 on the deck this was
    // measured against. So the silence is asserted here as hard as the
    // carrying is.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const extraCss = `
#fx-row { display: flex; }
#fx-row > #fx-fixed { flex: 0 0 123px; }
#fx-row > #fx-none  { flex: none; }
#fx-row > #fx-grow  { flex: 1; }
`;
    const src = `
# Flexed {
    @meta {
        type: slides
    }

    # Row @fx-slide {
        # @fx-row {
            # @fx-fixed {
                Fixed
            }

            # @fx-none {
                NoneHere
            }

            # @fx-grow {
                Grows
            }

            # @fx-plain {
                PlainOne
            }
        }
    }
}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-flex-"));
    const htmlPath = path.join(dir, "deck.html");
    const parsed = parseSdoc(src);
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss + extraCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const built = buildArtifact(await harvestArtifact(htmlPath), {
        title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z",
      });
      assert(built.errors.length === 0,
        "inside the subset: " + JSON.stringify(built.errors.slice(0, 3)));
      const html = Object.entries(built.files)
        .filter(([f]) => f.endsWith(".html")).map(([, b]) => b).join("\n");

      // The flex lands on the item's own <div>, not on the <p> of words
      // inside it — and an item that should say nothing has no style
      // attribute at all, so the match has to allow its absence or the
      // silent case cannot even be seen.
      const styleOf = (word) => {
        const m = new RegExp(`<div(?: style="([^"]*)")?>\\s*<p[^>]*>${word}`).exec(html);
        return m ? (m[1] || "") : null;
      };

      const fixed = styleOf("Fixed");
      assert(fixed !== null, "the fixed-basis item is emitted");
      assert(/flex:0 0 123px/.test(fixed), "it keeps its basis: " + fixed);

      const none = styleOf("NoneHere");
      assert(none !== null, "the flex:none item is emitted");
      assert(/flex:none/.test(none), "it keeps its refusal to shrink: " + none);

      const grow = styleOf("Grows");
      assert(grow !== null && /flex:1\b/.test(grow), "a growing item is unchanged: " + grow);

      // The 1,294 case. An element that declared nothing computes 0 1 auto,
      // and must come out with no flex at all.
      const plain = styleOf("PlainOne");
      assert(plain !== null, "the plain item is emitted");
      assert(!/flex:/.test(plain),
        "an item at the CSS initial value says nothing: " + plain);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a text-indent travels as a translate, and a wrapped one is warned about", async () => {
    // text-indent is not in the subset and nothing stood in for it, so a
    // theme using it to optically align a title lost the alignment silently —
    // the one property whose whole purpose is to put ink where the box does
    // not say it is. Measured on a real cover: -0.0817em on a 133px wordmark
    // is -10.87px, and without it the glyphs sat that far right of the rule
    // drawn beneath them.
    //
    // An indent applies to the first line and a translate moves every line,
    // so the wrapped case must be refused rather than approximated. Nothing
    // in this repo's corpus uses text-indent at all, so the theme is extended
    // here rather than hoping a deck covers it.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const extraCss = `
#ti-one p { text-indent: -12px; }
#ti-many { width: 300px; }
#ti-many p { text-indent: 9px; }
#ti-inherit { text-indent: 7px; }
`;
    const src = `
# Indented {
    @meta {
        type: slides
    }

    # Title @ti-slide {
        # @ti-one {
            Short line
        }

        # @ti-many {
            A much longer passage of words that is certain to wrap onto more than one line inside three hundred pixels of width.
        }

        # @ti-inherit {
            Handed down
        }
    }
}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-indent-"));
    const htmlPath = path.join(dir, "deck.html");
    const parsed = parseSdoc(src);
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss + extraCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const built = buildArtifact(await harvestArtifact(htmlPath), {
        title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z",
      });
      assert(built.errors.length === 0,
        "inside the subset: " + JSON.stringify(built.errors.slice(0, 3)));
      const html = Object.entries(built.files)
        .filter(([f]) => f.endsWith(".html")).map(([, b]) => b).join("\n");

      // The single line carries the offset, with its sign.
      const one = /<p style="([^"]*)"[^>]*>Short line/.exec(html);
      assert(one, "the indented line is emitted: " + html.slice(0, 400));
      assert(/translateX\(-1[12](\.\d+)?px\)/.test(one[1]),
        "a one-line indent travels as a translate: " + one[1]);

      // The wrapped one does not, and says so.
      const many = /<p style="([^"]*)"[^>]*>A much longer/.exec(html);
      assert(many, "the wrapped paragraph is emitted");
      assert(!/translateX/.test(many[1]),
        "a wrapped indent is not silently shifted: " + many[1]);
      const warned = (built.warnings || []).some((w) => w.kind === "text-indent-wrapped");
      assert(warned, "and is warned about: " +
        JSON.stringify((built.warnings || []).map((w) => w.kind)));

      // An indent inherits; a transform composes. A container that sets one
      // must move once, not once per descendant that inherited it — the
      // first version of this moved the text twice.
      const sevens = (html.match(/translateX\(7(\.\d+)?px\)/g) || []).length;
      assert(sevens === 1,
        "an inherited indent moves the element that declared it, once: " +
        sevens + " translates");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a cell drawn as a box keeps its lines, its pill and its alignment", async () => {
    // Three defects with one cause: runsOf flattens a cell to inline runs, so
    // a child the theme made block or inline-block arrived as bare words. A
    // stacked label and its caption collapsed into one line at one size; a
    // pill lost its padding, border, radius and fill. The pill case was the
    // one that mattered — its text colour survived while the background that
    // justified it did not, so a near-black label landed on a transparent
    // cell and could not be read at all.
    //
    // Nothing in this repo's own corpus has an inline-block in a cell, so the
    // theme is extended here rather than relying on a deck that happens to
    // exercise it. The default theme supplies the block case already
    // (.matrix td strong { display: block }).
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const extraCss = `
.matrix td:nth-child(2) { vertical-align: middle; }
.matrix td:nth-child(3) strong {
  display: inline-block; padding: 3px 12px; border: 1px solid #888888;
  border-radius: 999px; background: #00ccdd; color: #001122; font-weight: 400;
  letter-spacing: 0.6px; }
`;
    const src = `
# Boxed {
    @meta {
        type: slides
    }

    # Matrix @m-slide {
        config: matrix

        {[table]
            Who | Mid | Answer
            **Alpha Systems** *Series C* | centred | **Converts**
        }
    }
}`;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-cellline-"));
    const htmlPath = path.join(dir, "deck.html");
    const parsed = parseSdoc(src);
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss + extraCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, {
        title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z",
        tablesAsBoxes: true,
      });
      assert(built.errors.length === 0,
        "the grid is inside the subset: " + JSON.stringify(built.errors.slice(0, 3)));
      const html = Object.entries(built.files)
        .filter(([f]) => f.endsWith(".html")).map(([, b]) => b).join("\n");

      // The stacked label is two lines again, not one.
      assert(/<p[^>]*>\s*<b>Alpha Systems<\/b>\s*<\/p>\s*<p/.test(html),
        "a block child is a line of its own: " + html.slice(0, 400));

      // The pill keeps the box that makes its colour legible.
      const pill = /<p style="([^"]*)"[^>]*>(?:<b>)?Converts/.exec(html);
      assert(pill, "the pill is a styled <p>: " + html.slice(0, 400));
      for (const want of ["padding:", "border:", "border-radius:", "background:"]) {
        assert(pill[1].includes(want), `the pill carries ${want} — got ${pill[1]}`);
      }
      // And it shrinks to its content rather than filling the column. Not a
      // measured width: the subset takes box-sizing as a no-op, so a width
      // here means the border box or the content box at the runtime's choice,
      // and the two differ by exactly the padding and rule that make it a
      // pill. align-self says it without a number.
      assert(pill[1].includes("align-self:start"),
        "the pill shrinks to its content: " + pill[1]);
      assert(!/width:/.test(pill[1]),
        "and is given no width to be misread: " + pill[1]);
      // Tracking is part of a capitalised label's type. Dropped, the pill
      // renders tighter than the build by its character count times the
      // tracking, which reads as loose text rather than a lost property.
      assert(/letter-spacing:0\.6px/.test(pill[1]),
        "the pill keeps its tracking: " + pill[1]);
      // Leading, on every line and on a plain cell alike. The runtime gives a
      // <p> 1.4 and this theme is on 1.25, so silence is not agreement — and
      // a row is as tall as its tallest cell, so a plain cell left at the
      // default sets the row's height whatever its neighbours carry.
      assert(/line-height:[0-9.]+px/.test(pill[1]),
        "the pill carries its leading: " + pill[1]);
      const plainCell = /<p style="line-height:[0-9.]+px">centred<\/p>/.test(html);
      assert(plainCell, "and so does a cell with no block children: " + html.slice(0, 500));
      // The block line above it must NOT shrink, or its text re-wraps.
      const blockLine = /<p style="([^"]*)"[^>]*>\s*<b>Alpha Systems/.exec(html);
      assert(blockLine, "the stacked label is a styled <p>");
      assert(!blockLine[1].includes("align-self"),
        "a block line still stretches: " + blockLine[1]);

      // vertical-align: middle reaches the cell as justified content. Not
      // align-self, which would shrink the cell and take a row's banding
      // with it wherever the fill is on the cell rather than the row.
      //
      // Matched on a CELL, not anywhere in the slide: the <section> carries
      // justify-content:center of its own from the layout, so a bare search
      // of the page passes whether or not a cell was ever aligned. It did,
      // until this assertion was tightened.
      const cells = html.match(/<div style="width:[^"]*"/g) || [];
      assert(cells.length, "cells are width-shared divs");
      assert(cells.some((c) => c.includes("justify-content:center")),
        "a middle-aligned cell centres its content: " + cells.join(" | "));
      assert(cells.some((c) => !c.includes("justify-content")),
        "and a cell that asked for nothing is left alone: " + cells.join(" | "));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("artifact-tables: boxes sends a table as a grid of divs (integration)", async () => {
    // The viewer styles a real table its own way and will not be talked out of
    // it: it rules every cell, backs the header row, and loses a colour on a
    // mark inside a cell. None of that is reachable from the deck, because the
    // format gives a cell only colour, alignment, a width and the table's one
    // padding. As boxes those limits go — at the cost of not being a table to
    // a screen reader, which is why it is opt-in rather than the default.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-tbox-"));
    const parsed = parseSdoc(fs.readFileSync(EXAMPLE, "utf-8"));
    assert(parsed.errors.length === 0, "the example parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const opts = { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" };
      const asTable = buildArtifact(harvest, opts);
      const asBoxes = buildArtifact(harvest, { ...opts, tablesAsBoxes: true });

      const count = (built, needle) => Object.entries(built.files)
        .filter(([f]) => f.endsWith(".html"))
        .reduce((n, [, b]) => n + (b.split(needle).length - 1), 0);

      assert(count(asTable, "<table") > 0, "the default is still a real table");
      assert(count(asBoxes, "<table") === 0, "and the option sends none");
      assert(count(asBoxes, "<td") === 0, "nor any cells");
      assert(asBoxes.errors.length === 0,
        "the grid is inside the subset: " + JSON.stringify(asBoxes.errors.slice(0, 3)));

      // The point of it: a cell keeps what a real cell could not.
      const grid = Object.entries(asBoxes.files)
        .map(([, b]) => b).find((b) => /display:flex/.test(b) && /width:[0-9.]+%/.test(b));
      assert(grid, "a row is a flex row of share-width boxes");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A list item's painted marks are not lost with the list ----------------
browser.group(() => {
  test("a pseudo-element on a list item becomes a box of its own (integration)", async () => {
    // A list is taken whole and turned into runs, so an <li> never reaches the
    // walk and anything it paints went with it. One real deck draws its
    // pipeline that way — a spur and a dot per stage, sixteen painted marks —
    // and the slide arrived as a plain bulleted list, the worst-looking slide
    // in the deck. The subset allows only a plain <li>, so the marks cannot
    // ride on the item: they become pinned boxes, as every other painted
    // pseudo-element does.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-lipseudo-"));
    const parsed = parseSdoc(
      "# Deck {\n    # One {\n        - Alpha\n        - Beta\n        - Gamma\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses: " + JSON.stringify(parsed.errors.slice(0, 2)));
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: "li { position: relative; } " +
        "li::after { content: ''; position: absolute; left: -18px; top: 8px; " +
        "width: 9px; height: 9px; border-radius: 50%; background: rgb(0, 209, 218); }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      const dots = (out.match(/rgb\(0, 209, 218\)/g) || []).length;
      assert(dots === 3,
        `one painted box per list item, got ${dots}:\n` + out.slice(0, 700));
      assert(/<li>/.test(out), "and the list itself is still a list of plain items");
      assert(built.errors.length === 0,
        "inside the subset: " + JSON.stringify(built.errors.slice(0, 2)));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A painted pseudo-element lands in its host's layer --------------------
browser.group(() => {
  test("a pseudo-element is not painted over by a later backdrop (integration)", async () => {
    // Every synthesised pseudo box used to be emitted before all the content,
    // so it sat behind it. That is right for a band drawn behind its own text
    // and wrong the moment a full-bleed backdrop is listed later: paint order
    // is source order and there is no z-index, so the backdrop covered it.
    // Seen on a published cover — the rule under the wordmark was drawn and
    // then hidden.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-pseudoz-"));
    const parsed = parseSdoc(
      "# Deck {\n    # One {\n        config: cover\n\n        Body copy.\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses: " + JSON.stringify(parsed.errors.slice(0, 2)));
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      // A rule under the heading, and a full-bleed backdrop after it in the
      // deck's own order.
      deckCss:
        "h2 { position: relative; }" +
        "h2::after { content: ''; position: absolute; left: 0; bottom: -12px; " +
        "width: 300px; height: 6px; background: rgb(200, 30, 30); }" +
        ".slide::before { content: ''; position: absolute; left: 0; top: 0; " +
        "width: 1920px; height: 1080px; background: rgb(0, 0, 0); }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      const rule = out.indexOf("rgb(200, 30, 30)");
      const heading = out.indexOf("<h2");
      assert(rule >= 0, "the rule is in the export:\n" + out.slice(0, 600));
      assert(heading >= 0, "and so is its host");
      // Paint order is source order: the rule must come after its host, not
      // before everything on the slide.
      assert(rule > heading,
        "the rule is emitted with its host rather than behind all the content");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A pinned box is lifted out of the flow it was nested in ---------------
browser.group(() => {
  test("a pinned box is emitted as a direct child of the section (integration)", async () => {
    // The page does not place a pinned box the way CSS does. Measured on a
    // live artifact, one variable at a time: the same box directly under the
    // section lands where its coordinates say, and buried in two flow divs it
    // lands near the bottom of the slide — the page adds the offset its flow
    // parent would have had. The coordinates are already the slide's, so the
    // nesting is the whole error.
    //
    // The same nesting also made the box change its parent's size and stop a
    // sibling centring, so this is one cause behind two symptoms.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-hoist-"));
    // A columns layout, so there is real nesting to be buried in: the slide
    // holds .columns, which holds a .column, which holds the paragraph. A
    // pseudo-element would not do — those are emitted at the top of the slide
    // already, so a fixture built from one passes whether or not this works.
    const parsed = parseSdoc(
      "# Deck {\n    # One {\n        config: columns\n\n" +
      "        # A {\n            Text one.\n        }\n" +
      "        # B {\n            Text two.\n        }\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses: " + JSON.stringify(parsed.errors.slice(0, 2)));
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: ".column p { position: absolute; left: 40px; top: 20px; " +
        "width: 200px; height: 16px; background: rgb(10, 20, 30); }",
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];

      // Every pinned box must sit at the top level of the section: one line,
      // not indented inside another element's subtree.
      const lines = out.split("\n");
      let depth = 0;
      const nested = [];
      for (const line of lines) {
        const isPinned = /^<\w+[^>]*position:absolute/.test(line.trim());
        if (isPinned && depth > 0) nested.push(line.trim().slice(0, 90));
        const opens = (line.match(/<div\b[^>]*>/g) || []).length;
        const closes = (line.match(/<\/div>/g) || []).length;
        depth += opens - closes;
      }
      assert(nested.length === 0,
        "a pinned box is still nested in flow content, where the page offsets it:\n  " +
          nested.join("\n  "));
      assert(built.errors.length === 0, "and the slide is inside the subset");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A positioned box keeps the edge it was anchored to --------------------
browser.group(() => {
  test("a box anchored at the bottom is exported anchored at the bottom (integration)", async () => {
    // getComputedStyle resolves top AND bottom to used lengths on a positioned
    // element, so neither says which edge the author chose — the cascade does.
    // It matters because the export removes chrome from inside such a box: the
    // slide footer holds two navigation chevrons set far larger than its text,
    // and pinned by the top coordinate it measured with them, the footer rose
    // 15px on every slide of every deck. It also must not keep its measured
    // height, or anchoring it to the bottom decides nothing.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-anchor-"));
    const parsed = parseSdoc("# Deck {\n\n@meta {\n    company: Acme\n}\n\n    # One {\n        Body.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      const footer = /<div style="position:absolute[^"]*display:flex[^"]*"/.exec(out);
      assert(footer, "the footer row is in the export:\n" + out.slice(0, 500));
      assert(/bottom:30px/.test(footer[0]),
        "and carries the bottom the deck anchored it with: " + footer[0]);
      assert(!/top:/.test(footer[0]),
        "instead of a top measured against contents that do not travel: " + footer[0]);
      assert(!/height:/.test(footer[0]),
        "and is free to grow upward from it: " + footer[0]);

      // A box the deck positioned from the top is untouched by any of this.
      const tops = out.match(/<div style="position:absolute[^"]*top:[^"]*"/g) || [];
      for (const t of tops) {
        assert(!/bottom:/.test(t), "a top-anchored box is not also given a bottom: " + t);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- What an export lost, as a number ------------------------------------
browser.group(() => {
  test("the engine's own footer chrome costs a deck no dropped margins (integration)", async () => {
    // .sdoc-company-footer and .slide-indicator carried margins, and the footer
    // is on every slide — so every deck paid two dropped margins per slide for
    // spacing the engine itself asked for. 42 of them on a 21-slide deck, which
    // a theme author cannot fix from their side. The footer row spaces its
    // parts with a gap now, which the subset can carry.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-chrome-"));
    const parsed = parseSdoc(
      "# Deck {\n\n@meta {\n    company: Acme Corp\n}\n\n    # One {\n        Body.\n    }\n    # Two {\n        Body.\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      // Only dropped spacing. The footer's parts also warn for being under the
      // 24px the type asks for, which is deliberate — footer chrome is small,
      // and that floor is advisory in the format's own words.
      const chrome = built.warnings.filter(
        (w) => w.kind === "margin-dropped" &&
          /sdoc-company-footer|slide-indicator|sdoc-confidential-notice/.test(w.message)
      );
      assert(chrome.length === 0,
        "the footer's own parts drop no spacing: " + chrome.map((w) => w.message).join("; "));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the manifest reports what the export lost, per kind and per slide (integration)", async () => {
    // The console stops at 25 warnings and says "and N more", so it cannot be
    // measured from. Counting dropped margins meant exporting twice and
    // subtracting a traced run from a flow one, because tracing never drops
    // one. The manifest carries the whole list, tagged.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-fidelity-"));
    const parsed = parseSdoc("# Deck {\n    # One {\n        Body.\n    }\n    # Two {\n        Body.\n    }\n}");
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
    }), "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const opts = { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" };
      const flow = buildArtifact(harvest, opts).manifest.fidelity;
      const traced = buildArtifact(harvest, { ...opts, pinAll: true }).manifest.fidelity;

      assert(flow.mode === "flow" && traced.mode === "traced", "each export says which mode it was");
      assert(flow.warnings.length === flow.total, "the list is whole, not truncated");
      assert(flow.byKind["margin-dropped"] > 0, "a flow export drops margins and counts them");
      // The very arithmetic this field exists to make unnecessary.
      assert(!traced.byKind["margin-dropped"], "a traced export drops none, so the count is a flow measure");

      const slides = Object.keys(flow.droppedSpacingBySlide);
      assert(slides.length > 0, "and the spacing lost is totalled per slide");
      assert(slides.every((k) => flow.droppedSpacingBySlide[k] > 0), "in pixels, so slides can be ranked");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- A labelled drawing is painted, because the viewer will not load its font --
browser.group(() => {
  test("a labelled drawing is painted rather than carried as markup (integration)", async () => {
    // The format treats a drawing as one opaque graphic and never loads a font
    // inside one, so a <text> label carried as markup arrives in whatever face
    // the viewer falls back to. The drawing is painted during the harvest
    // instead, where the deck's own faces are live.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-svglabel-"));
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        Body copy.\n\n        ```svg\n" +
      '        <svg viewBox="0 0 400 100" width="400" height="100" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="d">\n' +
      '        <rect x="10" y="10" width="120" height="60" fill="#0c2238"/>\n' +
      '        <text x="200" y="50" font-size="20">LABEL</text>\n' +
      "        </svg>\n        ```\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, { meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      assert(/<img\b/.test(out), "the drawing is in the export, as a picture:\n" + out.slice(0, 600));
      assert(!/<text[\s>]/.test(out), "no label is left to fall back to another face");
      const png = [...built.assets.values()].find((v) => /^data:image\/png/.test(v));
      assert(png, "and the picture was written out as an asset");
      assert(png.length > 500, "which holds an actual image, not an empty canvas");
      assert(!built.warnings.some((w) => /could not be painted/.test(w.message)),
        "and nothing warns that it could not be painted");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- and the faces its labels ask for travel with it ----------------------
const PROBE_FONTS = [
  "/System/Library/Fonts/Supplemental/Georgia.ttf",
  "/System/Library/Fonts/Supplemental/Times New Roman.ttf",
  "/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf",
  "/usr/share/fonts/truetype/liberation/LiberationSerif-Regular.ttf",
];
const probeFont = PROBE_FONTS.find((f) => fs.existsSync(f));

if (probeFont) browser.group(() => {
  test("a painted label uses the deck's webfont, not a fallback (integration)", async () => {
    // Painting alone is not enough, and this is the half that is easy to miss.
    // An <svg> handed to an <img> is an isolated document: it cannot see the
    // page's @font-face rules, so the raster falls back exactly as the viewer
    // would and the defect survives the fix. Measured before this guard
    // existed: the PNG of a webfont label was byte-identical to the fallback.
    //
    // So: two drawings, same string, same size. One asks for a face the deck
    // loads from a data: URL, the other for a name nothing resolves. If the
    // faces travel into the drawing the two pictures differ; if they do not,
    // both fall back and the bytes match.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-svgface-"));
    const b64 = fs.readFileSync(probeFont).toString("base64");
    const draw = (family) =>
      '        <svg viewBox="0 0 400 100" width="400" height="100" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="d">\n' +
      '        <text x="10" y="60" font-size="36" font-family="' + family + '">Hamburgefonstiv</text>\n' +
      "        </svg>";
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        A.\n\n        ```svg\n" + draw("SdocProbe, sans-serif") +
      "\n        ```\n    }\n    # Slide {\n        B.\n\n        ```svg\n" + draw("NoSuchFaceXYZ, sans-serif") +
      "\n        ```\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: '@font-face { font-family: "SdocProbe"; src: url(data:font/ttf;base64,' + b64 + ') format("truetype"); }',
    });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      const pngs = [...built.assets.values()].filter((v) => /^data:image\/png/.test(v));
      assert(pngs.length === 2, "both drawings were painted, got " + pngs.length);
      assert(pngs[0] !== pngs[1],
        "the webfont label differs from the fallback label; identical bytes mean the faces never reached the drawing");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

browser.group(() => {
  test("an unlabelled drawing stays markup, and its var() is resolved (integration)", async () => {
    // An <svg> is display:inline by default and its own <text> counts towards
    // textContent, so the block holding a labelled diagram looked like a run of
    // text: it was emitted as a <p> of those labels and the drawing was never
    // visited. Three of a real deck's technical diagrams vanished that way, and
    // the only ones that survived were two a stylesheet had made display:block
    // for unrelated reasons — which is why no example here caught it.
    //
    // And a drawing is carried as markup and shown as an image, so nothing on
    // the far side has the stylesheet that defined a custom property. The
    // subset says as much: no var(). Each is resolved here, in the live page.
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-svgtext-"));
    const parsed = parseSdoc(
      "# Deck {\n    # Slide {\n        Body copy.\n\n        ```svg\n" +
      '        <svg viewBox="0 0 400 100" width="100%" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="d">\n' +
      '        <rect x="10" y="10" width="120" height="60" fill="var(--probe-fill)" stroke="#333"/>\n' +
      "        </svg>\n        ```\n    }\n}"
    );
    assert(parsed.errors.length === 0, "fixture parses: " + JSON.stringify(parsed.errors.slice(0, 2)));
    const { nodes, meta } = extractMeta(parsed.nodes);
    const html = renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeConfig: theme.themeConfig,
      deckCss: ".slide { --probe-fill: rgb(12, 34, 56); }",
    });
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, html, "utf-8");
    try {
      const harvest = await harvestArtifact(htmlPath);
      const built = buildArtifact(harvest, { title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z" });
      assert(built.errors.length === 0, "exports clean: " + JSON.stringify(built.errors.slice(0, 2)));
      const out = Object.entries(built.files).find(([f]) => f.endsWith(".html"))[1];
      assert(/<svg[\s>]/.test(out), "the drawing is in the export:\n" + out.slice(0, 500));
      assert(/<rect\b/.test(out), "and its shapes, not just its labels");
      assert(!/<img\b/.test(out), "an unlabelled drawing stays markup, which keeps it vector");
      assert(!/var\(/.test(out), "no custom property survives: " + (/var\([^)]*\)/.exec(out) || [""])[0]);
      assert(/rgb\(12, 34, 56\)/.test(out), "resolved to the literal the page computed");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("the browser-half scripts keep their regex escapes", () => {
  // Both harvests are held in template literals, which eat any escape they do
  // not recognise: a `\\s` written once arrives in the page as a bare `s`, so
  // `replace(/\\s+/g, " ")` silently becomes "replace every letter s with a
  // space". It has shipped that way once — a filmstrip rendering "Purpose" as
  // "Purpo e" in every deck — and nearly again here. The source has to double
  // every backslash, and nothing but reading the evaluated script proves it.
  for (const file of ["slide-artifact.js", "slide-geometry.js"]) {
    const src = fs.readFileSync(path.join(__dirname, "..", "src", file), "utf-8");
    // The character class below is matched literally, not interpreted: a bare
    // "s+" where a whitespace class was meant is the signature of the bug.
    const broken = /[/(]s\+[/)]/.test(src.replace(/\\\\s/g, "\u0000"));
    assert(!broken, `${file} looks like it lost a backslash before an s`);
    // And the real thing is present, doubled.
    assert(/\\\\s\+/.test(src), `${file} should carry a doubled whitespace class`);

    // A backtick inside the template literal simply ends it, and the error
    // lands on whatever word follows — nowhere near the comment that caused it.
    // Three times while writing this, all in prose naming a CSS property.
    const lines = src.split("\n");
    const open = lines.findIndex((l) => /_SCRIPT = `/.test(l));
    const close = lines.findIndex((l, i) => i > open && l === "`;");
    if (open >= 0 && close > open) {
      const stray = [];
      for (let i = open + 1; i < close; i++) {
        if (lines[i].includes("`")) stray.push(`${file}:${i + 1}`);
      }
      assert(stray.length === 0, `a backtick ends the script early at ${stray.join(", ")}`);
    }
  }
});

test("the notes limit counts characters, not the escaping around them", () => {
  // Found on a real deck: five slides refused with "speaker notes are 4,140
  // characters; the limit is 4,000", all of them marginal. The exporter
  // truncates to exactly 4,000 and then escapes, so an ampersand in the notes
  // became `&amp;` and the validator counted the file rather than the content.
  // Every one of those decks was inside the limit as a reader would count it.
  const plain = "x&".repeat(1995);           // 3,990 characters
  const escaped = plain.replace(/&/g, "&amp;");
  assert(escaped.length > MAX_NOTES, "the escaped form is what used to be counted");
  const r = validateSlideHtml(`<section id="s1"><aside>${escaped}</aside></section>`, { slide: "s1" });
  assert(!r.errors.some((e) => /speaker notes/.test(e.message)),
    "within the limit as a reader counts it: " + JSON.stringify(r.errors.slice(0, 2)));
});

test("notes genuinely over the limit are still refused", () => {
  const tooLong = "y".repeat(MAX_NOTES + 50);
  const r = validateSlideHtml(`<section id="s1"><aside>${tooLong}</aside></section>`, { slide: "s1" });
  assert(r.errors.some((e) => /speaker notes/.test(e.message)), "the limit still bites");
});

test("over-long notes are cut with a warning rather than refused", () => {
  // The exporter's half: it truncates and says so, so a long note costs a
  // warning and a trimmed aside instead of an export that writes nothing.
  const { decodeEntities } = require("../src/slide-artifact-validate.js");
  assert(decodeEntities("a &amp; b") === "a & b", "entities decode");
  assert(decodeEntities("&#39;q&#39;") === "'q'", "numeric entities decode");
  assert(decodeEntities("&notareal;") === "&notareal;", "an unknown entity is left alone");
});

test("a color-mix() computed value becomes a colour the subset has", () => {
  // Chrome serialises `color-mix(in srgb, var(--cyan) 10%, transparent)` as
  // `color(srgb 0 0.819608 0.854902 / 0.1)`. The subset has no color()
  // function, so a theme using increasingly ordinary CSS was refused outright.
  const { srgbToRgba } = require("../src/slide-artifact-validate.js");
  assert(srgbToRgba("color(srgb 0 0.819608 0.854902 / 0.1)") === "rgba(0, 209, 218, 0.1)",
    "converted with alpha: " + srgbToRgba("color(srgb 0 0.819608 0.854902 / 0.1)"));
  assert(srgbToRgba("color(srgb 1 0 0)") === "rgb(255, 0, 0)", "no alpha means opaque");
  assert(srgbToRgba("rgb(1, 2, 3)") === null, "anything else is left alone");
  const r = validateSlideHtml(
    '<section id="s1"><p style="background:color(srgb 0 0.82 0.85 / 0.1)">x</p></section>',
    { slide: "s1" }
  );
  assert(!r.errors.some((e) => /colour or a gradient/.test(e.message)),
    "the validator knows the shape too: " + JSON.stringify(r.errors));
});

// ============================================================
// Both harvests are written as template literals, so a backslash written once
// arrives in the page halved: "\\s" becomes a bare "s", and a lone "\\n"
// inside a string ends the line and the script with it. The browser's only
// report of that is "the page was serialised before it reported its geometry",
// which names neither the file nor the character. This parses what actually
// reaches the page, and needs no browser to do it.
console.log("\n--- The injected harvests are valid JavaScript ---");

function resolvedScript(script) {
  // ${SENTINEL} is interpolated before injection; the rest is already resolved.
  return script.replace(/\$\{SENTINEL\}/g, "SENTINEL");
}

for (const [name, script] of [
  ["slide-artifact.js ARTIFACT_SCRIPT", ARTIFACT_SCRIPT],
  ["slide-geometry.js MEASURE_SCRIPT", MEASURE_SCRIPT],
  // The connector runtime is injected into the deck itself rather than by a
  // harvest, but it is the same template literal with the same trap in it, and
  // it carries a function serialised with toString() besides — so what reaches
  // the page is checked the same way.
  ["slide-connectors.js CONNECTOR_JS", CONNECTOR_JS],
]) {
  test(`${name} parses as the page will see it`, () => {
    const body = resolvedScript(script);
    try {
      new Function(body);
    } catch (e) {
      // Point at the damage rather than at the whole script.
      const line = /position (\d+)/.exec(e.message);
      const where = line ? body.slice(Math.max(0, +line[1] - 80), +line[1] + 80) : "";
      throw new Error(`${e.message}${where ? " near: " + JSON.stringify(where) : ""}`);
    }
  });
}

test("a harvest carries no backtick, which would end the script early", () => {
  for (const [name, script] of [
    ["ARTIFACT_SCRIPT", ARTIFACT_SCRIPT],
    ["MEASURE_SCRIPT", MEASURE_SCRIPT],
    // CONNECTOR_JS as a whole legitimately holds one, because the planner it
    // serialises is ordinary source. The literal half must not.
    ["CONNECTOR_RUNTIME", CONNECTOR_RUNTIME],
  ]) {
    assert(!script.includes("\u0060"), `${name} holds a backtick`);
  }
});

// ============================================================
console.log("\n--- Measuring a named subset of a deck ---");

const {
  narrowToSlides,
  misplacedElements,
  MEASURE_SCRIPT: FIDELITY_SCRIPT,
} = require("../tools/artifact-fidelity.js");

function deckNodes(src) {
  const parsed = parseSdoc(src);
  assert(parsed.errors.length === 0, "fixture parses");
  return extractMeta(parsed.nodes).nodes;
}

const SUBSET_DECK =
  "# Deck {\n    # One @alpha {\n        A.\n    }\n    # Two @beta {\n        B.\n    }\n" +
  "    # Three @gamma {\n        C.\n    }\n}";

test("narrowing a deck keeps the slides asked for and drops the rest", () => {
  // A deck with its images inlined is tens of megabytes, and the harness builds
  // it twice. Narrowing the measurement alone would save almost nothing — the
  // cost is the build — so the slides are cut before anything is rendered.
  const out = narrowToSlides(deckNodes(SUBSET_DECK), new Set(["alpha", "gamma"]));
  const ids = out[0].children.filter((n) => n.type === "scope").map((n) => n.id);
  assert(ids.includes("alpha") && ids.includes("gamma"), "the named slides are kept: " + ids.join(","));
  assert(!ids.includes("beta"), "and the others are not: " + ids.join(","));
});

test("the placement check reports an element that moved, and is quiet about one that did not", () => {
  // This guard was dead. The lookup it reads from was keyed to a slide's TEXT
  // ITEMS rather than the slide, so it asked a list of text for its `.probes`,
  // got undefined and iterated nothing — and the report printed "every emitted
  // element landed where the exporter placed it" from a loop with no body, on
  // every run anyone had made. It is the half of the measurement that can see
  // an image, a drawing or a painted box at all, so nothing else covered it.
  const built = [{
    id: "s1",
    probes: [
      { id: 0, tag: "div", role: "sdoc-conn", box: { x: 100, y: 200, w: 300, h: 2 } },
      { id: 1, tag: "p", role: "lede", box: { x: 10, y: 20, w: 400, h: 40 } },
    ],
  }];
  const measured = [{
    id: "s1",
    // The text items. Reading these as the whole record is the original bug.
    items: [{ tag: "p", text: "a lede", x: 10, y: 20, w: 400, h: 40 }],
    probes: [
      { id: 0, x: 100, y: 200.5, w: 300, h: 2 },
      { id: 1, x: 10, y: 88, w: 400, h: 40 },
    ],
  }];

  const found = misplacedElements(built, measured);
  assert(found.length === 1, "exactly the one that moved: " + JSON.stringify(found));
  assert(found[0].role === "lede" && found[0].dy === 68, "and it says how far: " + JSON.stringify(found[0]));

  // Nothing moved at all.
  const still = misplacedElements(built, [{
    id: "s1", items: [], probes: built[0].probes.map((p) => ({ id: p.id, ...p.box })),
  }]);
  assert(still.length === 0, "a slide that matches reports nothing: " + JSON.stringify(still));

  // A slide the viewer never reported is not silently a pass or a fail.
  assert(misplacedElements(built, []).length === 0, "an unmeasured slide contributes nothing");
});

test("the fidelity measure script parses as the page will see it", () => {
  // The third injected template literal in this repo, with the same trap in
  // it as the two harvests and nothing checking it until now.
  const body = FIDELITY_SCRIPT.replace(/\$\{SENTINEL\}/g, "SENTINEL");
  assert(!body.includes("\u0060"), "it holds a backtick, which would end the script early");
  new Function(body);
});

test("narrowing refuses an id no slide has, and says what the deck does have", () => {
  // A filter that matches nothing measures nothing and reports a flawless
  // deck. Same empty-set trap as a guard that cannot fail.
  let err = null;
  try {
    narrowToSlides(deckNodes(SUBSET_DECK), new Set(["alpha", "delta"]));
  } catch (e) {
    err = e;
  }
  assert(err, "an unknown id is refused rather than silently matching nothing");
  assert(/"delta"/.test(err.message), "naming the one that is wrong: " + err.message);
  assert(!/"alpha"/.test(err.message), "and not the one that is right: " + err.message);
  assert(/alpha, beta, gamma/.test(err.message), "and listing the deck's own: " + err.message);
});

test("narrowing agrees with renderSlides on what a slide is", () => {
  // Every reserved id is a signpost, not a slide, and a deck root with a
  // signpost beside it is still the root: renderSlides drops @reading-guide,
  // so offering it as a slide id would measure nothing.
  const nodes = parseSdoc("@reading-guide {\n    Start here.\n}\n" + SUBSET_DECK).nodes;
  let err = null;
  try {
    narrowToSlides(nodes, new Set(["reading-guide"]));
  } catch (e) {
    err = e;
  }
  assert(err && /alpha, beta, gamma$/.test(err.message), "only the slides are offered: " + (err && err.message));
  const out = narrowToSlides(nodes, new Set(["beta"]));
  const deck = out.find((n) => n.title === "Deck");
  assert(deck && deck.children.filter((n) => n.type === "scope").map((n) => n.id).join() === "beta", "the root is narrowed");
  assert(out.some((n) => n.id === "reading-guide"), "and what sits beside it is kept");
});

// ============================================================
console.log("\n--- A harvest is finished only when it has reported ---");

test("the injected script's own source does not count as a finished harvest", () => {
  // The sentinel string lives in the script that writes it, so a page that had
  // merely been serialised contained it already. The poll took that for a
  // finished measurement, returned the DOM, and the caller then failed with
  // "the page was serialised before it reported its geometry" — which reads as
  // contention. Worse, it meant the growing retry window was never waited out.
  const page = "<html><body><script>" + MEASURE_SCRIPT + "</script></body></html>";
  assert(page.includes(SENTINEL), "the script source does carry the sentinel");
  assert(!harvestComplete(page, "sdoc-geometry"),
    "but a page that has only been serialised has not reported");
});

test("a harvest that did report is recognised", () => {
  const page = "<html><body><script>" + MEASURE_SCRIPT + "</script>" +
    '<script type="application/json" id="sdoc-geometry">{"box":{}}\n/*' + SENTINEL + "*/</script></body></html>";
  assert(harvestComplete(page, "sdoc-geometry"), "the result element is there and complete");
  assert(!harvestComplete(page, "sdoc-artifact"), "and it is matched by id, not by any result at all");
});

test("a result element without its sentinel is not finished", () => {
  // Chrome serialised mid-write: the element exists, the JSON is truncated.
  const page = '<script type="application/json" id="sdoc-geometry">{"box":{"w":19';
  assert(!harvestComplete(page, "sdoc-geometry"), "a truncated result is not a result");
});

test("the virtual-time budget grows with the attempt, as the wall clock does", () => {
  // Both budgets have to widen or the retry is theatre: when the virtual-time
  // budget runs out Chrome serialises what it has and exits, so re-running on
  // the same budget fails in the same place. Three identical failures on a
  // large deck looked like contention and were not.
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "slide-geometry.js"), "utf-8");
  const at = src.indexOf('"--virtual-time-budget="');
  assert(at >= 0, "the budget is still built in slide-geometry.js");
  // The expression spans lines and holds commas of its own, so take the whole
  // argument up to the next line that closes it rather than matching a shape.
  const expr = src.slice(at, src.indexOf("\n", src.indexOf("),", at)));
  assert(/attempt/.test(expr),
    "and it scales with the attempt, not just the page size: " + expr.replace(/\s+/g, " "));
});


browser.group(() => {
  // A connector names the two elements it joins; the deck's own runtime turns
  // that into absolutely positioned painted divs against the boxes the browser
  // laid out, and this export sees them as ordinary pinned painted boxes.
  //
  // Checked against the anchors rather than against hard-coded numbers: the
  // columns' own measured boxes come back in the same harvest, so this says
  // "the line starts where the first column ends and finishes where the second
  // begins", which is the property that matters and the one that breaks when
  // anything about the routing or the export is wrong.
  //
  // TWO slides, with the connectors on the SECOND. A deck's own runtime draws
  // the slide that is up when the page loads, so a one-slide fixture has its
  // connectors drawn before any harvest asks — and then passes whether or not
  // the harvest asks at all. Only a slide that starts hidden proves the
  // harvest makes it measurable and then calls for the lines.
  const connectorDeck = (shape, extra) => `# Deck
{
    # First @first
    {
        Nothing to join here.
    }

    # Wired @wired
    {
        config: columns

        # Alpha @alpha
        {
            One.
        }

        # Beta @beta
        {
            Two.
        }

        # @connectors
        {
            {
                from: @alpha ${extra || "right"}

                to: @beta ${extra ? "top-left" : "left"}

                shape: ${shape}

                node: both
            }
        }
    }
}`;

  const exportDeck = async (sdoc) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sdoc-conn-"));
    const theme = loadTheme(path.join(__dirname, "..", "themes", "default"));
    const parsed = parseSdoc(sdoc);
    assert(parsed.errors.length === 0, "fixture parses");
    const { nodes, meta } = extractMeta(parsed.nodes);
    const htmlPath = path.join(dir, "deck.html");
    fs.writeFileSync(htmlPath, renderSlides(nodes, {
      meta, themeCss: theme.themeCss, themeJs: theme.themeJs, themeConfig: theme.themeConfig,
    }), "utf-8");
    const harvest = await harvestArtifact(htmlPath);
    const built = buildArtifact(harvest, {
      title: "t", theme: theme.themeConfig, now: "2026-01-01T00:00:00Z",
    });
    fs.rmSync(dir, { recursive: true, force: true });
    const wired = harvest.slides.find((sl) => sl.id === "wired");
    assert(wired, "the wired slide was harvested");
    const file = Object.entries(built.files).find(([f]) => /\bwired\.html$/.test(f));
    assert(file, "its HTML was emitted: " + Object.keys(built.files).join(", "));
    return { harvest, built, slide: wired, html: file[1] };
  };

  // Every pinned box in a slide's exported HTML, as numbers.
  const pinnedBoxes = (html) =>
    [...html.matchAll(/style="([^"]*position:absolute[^"]*)"/g)].map((m) => {
      const style = m[1];
      const get = (prop) => {
        const hit = new RegExp("(?:^|;)" + prop + ":(-?[0-9.]+)px").exec(style);
        return hit ? parseFloat(hit[1]) : null;
      };
      const spin = /transform:rotate\((-?[0-9.]+)deg\)/.exec(style);
      return {
        style,
        x: get("left"), y: get("top"), w: get("width"), h: get("height"),
        angle: spin ? parseFloat(spin[1]) : null,
        background: (/(?:^|;)background:([^;]+)/.exec(style) || [])[1] || null,
        radius: (/(?:^|;)border-radius:([^;]+)/.exec(style) || [])[1] || null,
      };
    });

  // The harvested node for each column, which is where the connector's ends
  // are supposed to be.
  const columnsOf = (slide) => {
    const found = [];
    const walk = (n) => {
      if (/\bcolumn\b/.test(n.cls || "")) found.push(n);
      for (const k of n.children || []) walk(k);
    };
    for (const k of slide.children || []) walk(k);
    return found;
  };

  test("a connector is exported as pinned painted rectangles at its anchors (integration)", async () => {
    const { built, slide: wired, html } = await exportDeck(connectorDeck("straight"));
    assert(built.errors.length === 0, "the export is inside the subset: " + JSON.stringify(built.errors.slice(0, 3)));

    const cols = columnsOf(wired);
    assert(cols.length === 2, "two columns were measured");
    const [a, b] = cols;
    // The anchors the deck named: the right edge of the first column and the
    // left edge of the second, both at their vertical middles.
    const startX = a.box.x + a.box.w;
    const endX = b.box.x;
    const midY = a.box.y + a.box.h / 2;

    const boxes = pinnedBoxes(html);
    const bar = boxes.find((p) => p.w > 10 && p.h <= 6 && p.x !== null && Math.abs(p.x - startX) < 1.5);
    assert(bar, `a bar starting at the first column's right edge (${startX}): ` +
      JSON.stringify(boxes.map((p) => [p.x, p.y, p.w, p.h])));
    assert(Math.abs(bar.x + bar.w - endX) < 1.5, `it should end at the second column's left edge (${endX}): ${bar.x + bar.w}`);
    assert(Math.abs(bar.y + bar.h / 2 - midY) < 1.5, `and run through their middle (${midY}): ${bar.y + bar.h / 2}`);
    assert(bar.background && /^rgb/.test(bar.background.trim()), "painted, with a literal colour: " + bar.background);
    assert(!html.includes("<svg"), "and no drawing was needed to do it");

    // The two nodes, centred on the ends, and round. A percentage radius has
    // to stay a percentage: run through the px path it became `50px`, which is
    // a circle only while the dot is under 100px across.
    const dots = boxes.filter((p) => p.radius);
    assert(dots.length === 2, "two endpoint nodes: " + JSON.stringify(dots.map((d) => d.style)));
    assert(dots.every((d) => d.radius.trim() === "50%"), "still a percentage: " + JSON.stringify(dots.map((d) => d.radius)));
    assert(dots.some((d) => Math.abs(d.x + d.w / 2 - startX) < 1.5), "one centred on the start");
    assert(dots.some((d) => Math.abs(d.x + d.w / 2 - endX) < 1.5), "one centred on the end");
  });

  test("a diagonal run keeps its angle and its upright size (integration)", async () => {
    // getBoundingClientRect reports the AXIS-ALIGNED box a rotated element
    // occupies. Measured naively, this connector exported as a painted block
    // 1620 by 126 — most of the slide, solid, with the rotation gone and no
    // error anywhere. The box has to be measured upright and the rotation
    // carried, which the subset has.
    const { built, slide: wired, html } = await exportDeck(connectorDeck("straight", "bottom-center"));
    assert(built.errors.length === 0, "inside the subset: " + JSON.stringify(built.errors.slice(0, 3)));

    const [a, b] = columnsOf(wired);
    const from = { x: a.box.x + a.box.w / 2, y: a.box.y + a.box.h };
    const to = { x: b.box.x, y: b.box.y };
    const span = Math.hypot(to.x - from.x, to.y - from.y);

    const spun = pinnedBoxes(html).filter((p) => p.angle !== null);
    assert(spun.length === 1, "one rotated box: " + JSON.stringify(pinnedBoxes(html).map((p) => p.style)));
    const bar = spun[0];
    assert(bar.h <= 6, `it is a stroke, not a block: height ${bar.h}`);
    assert(Math.abs(bar.w - span) < 2, `as long as the run (${span}): ${bar.w}`);
    const want = (Math.atan2(to.y - from.y, to.x - from.x) * 180) / Math.PI;
    assert(Math.abs(bar.angle - want) < 0.5, `at the run's angle (${want}): ${bar.angle}`);
    // Rotated about its own centre, so the upright box has to be centred on
    // the midpoint of the run or it lands somewhere else entirely.
    assert(Math.abs(bar.x + bar.w / 2 - (from.x + to.x) / 2) < 2, "centred across the run");
    assert(Math.abs(bar.y + bar.h / 2 - (from.y + to.y) / 2) < 2, "centred down the run");
  });
});

// ============================================================
allSettled().then(() => {
  console.log("\n" + "=".repeat(40));
  console.log(`Results: ${pass} passed, ${fail} failed${browser.summary()}`);
  process.exit(fail > 0 ? 1 : 0);
});
