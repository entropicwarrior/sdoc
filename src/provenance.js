// SDOC Slides — build provenance.
//
// Every deck build records what it was built with, in the output itself, so
// that two builds which differ can be traced to the input that moved, and a
// file found later says how to rebuild it. The record holds:
//
//   deck          the deck's path, and the sha256 of its text
//   repository    the deck's git repository, as a state (below), or null when
//                 the deck is in none
//   sdoc          the engine: its version, and the state of its checkout
//   theme         the theme folder, the sha256 of every file in it, and one
//                 digest over them all so two builds compare at a glance
//   stylesheets   each appended stylesheet, where it came from, and its sha256
//   assets        every other file the build embedded (the deck's images, and
//                 fonts and pictures an appended stylesheet refers to), each
//                 with its sha256, and one digest over them all
//   repositories  the state of any other repository an input came from: a
//                 theme in a separate checkout, an image in a submodule
//   chrome        the browser the export ran in, or null for an HTML build,
//                 which no browser takes part in
//   flags         the flags that shaped the output, in a fixed order
//
// A state is { commit, dirty, uncommitted, ignored }. `dirty` is true when a
// tracked file in that repository has uncommitted changes or one of this
// build's inputs in it is not committed. `uncommitted` names the inputs that
// are modified or untracked; `ignored` those the repository keeps out of git
// on purpose, such as a cache of a shared image library, which no commit could
// hold and which do not make it dirty (their hashes are in the record, so a
// change to one still shows). A state is { unknown: reason } when git could
// not say, which is not the same as there being no repository.
//
// Every input is checked against the repository it is in, whichever that is,
// so a file in another checkout, the engine's or a submodule is held to the
// same test as one beside the deck.
//
// Paths are never absolute. A file in the deck's repository is written
// relative to it; one in the engine's checkout, such as the built-in theme, as
// `sdoc:<path>`; one in a repository nested in the deck's, such as a
// submodule, relative to the deck's; one in another repository as
// `<folder>:<path>`, where <folder> is that repository's folder name and keys
// its state under `repositories`; and one in no repository as `local:<name>`.
// A deck outside any repository has the files beside it written relative to
// it. An output that leaves the machine says nothing about where it was built.
//
// There is no build time in it: the HTML build stays byte-for-byte
// reproducible, and a PDF already carries Chrome's own creation date.
//
// The same record goes into the HTML as <meta name="sdoc-provenance">, into a
// PDF's document information as /SdocProvenance, and into a PowerPoint file's
// custom properties as SdocProvenance, in each as base64 (encodeProvenance),
// and into a Claude Slides export's sdoc-artifact.json as `provenance`, as
// JSON, since that file stays with whoever exported it. tools/provenance.js
// reads it back from any of them.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const PROVENANCE_VERSION = 1;
const META_NAME = "sdoc-provenance";
const SDOC_ROOT = path.resolve(__dirname, "..");

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

// A path as the filesystem stores it: symlinks resolved, so /tmp and
// /private/tmp compare equal, and in the case it has on disk, so a deck that
// writes images/Dot.png for images/dot.png on a case-insensitive volume is
// held to the file git knows. fs.realpathSync keeps the case as typed; the
// native one does not.
function realNative(p) {
  try { return fs.realpathSync.native(p); } catch {}
  try { return fs.realpathSync(p); } catch {}
  return path.resolve(p);
}

// The same for a path that does not exist, such as a stylesheet that was not
// found: its nearest existing folder resolved, the rest kept as written.
function realOfMissing(p) {
  let dir = path.resolve(p);
  const rest = [];
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) {
    rest.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }
  return path.join(realNative(dir), ...rest);
}

function isInside(file, dir) {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// git must answer about the folder it is asked about. A hook or a wrapper
// that runs the build exports GIT_DIR and its relatives, which would make
// every question here an answer about that repository instead.
const GIT_LOCATION_VARS = [
  "GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE", "GIT_PREFIX",
];

function gitEnv() {
  const env = { ...process.env };
  for (const name of GIT_LOCATION_VARS) delete env[name];
  // Literal pathspecs, so a file named with * or [ is that file; and no
  // optional locks, so a build never takes the index lock from under an
  // editor or another agent working in the same checkout.
  env.GIT_LITERAL_PATHSPECS = "1";
  env.GIT_OPTIONAL_LOCKS = "0";
  return env;
}

// git's answer, or why there is none. "Not a repository" is an answer; git
// missing, or refusing a repository it does not trust, is not.
function runGit(cwd, args) {
  const r = spawnSync("git", args, {
    cwd, encoding: "utf-8", env: gitEnv(), stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error) {
    return { ok: false, reason: r.error.code === "ENOENT" ? "git not found" : "git could not be run", detail: r.error.message };
  }
  if (r.status !== 0) {
    const stderr = r.stderr || "";
    return {
      ok: false,
      notRepository: /not a git repository/i.test(stderr),
      reason: "git failed",
      detail: stderr.trim().split(/\r?\n/)[0] || `exit status ${r.status}`,
    };
  }
  return { ok: true, out: r.stdout };
}

// The repository a folder is in: { root, commit }, null when it is in none,
// or { unknown } when git could not say. Cached by folder, since a theme's
// fonts and a deck's images share folders.
function makeRepoFinder(warn) {
  const byDir = new Map();
  const warned = new Set();
  return function repoOf(start) {
    let dir = path.resolve(start);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    if (byDir.has(dir)) return byDir.get(dir);
    let found;
    const top = runGit(dir, ["rev-parse", "--show-toplevel"]);
    if (top.ok && top.out.trim()) {
      const root = realNative(top.out.trim());
      const head = runGit(root, ["rev-parse", "--verify", "-q", "HEAD"]);
      found = { root, commit: head.ok && head.out.trim() ? head.out.trim() : null };
    } else if (!top.ok && top.notRepository) {
      found = null;
    } else {
      found = { unknown: top.reason || "git failed" };
      // The detail can name a folder, so it is said here, on this machine,
      // and kept out of the record.
      if (!warned.has(top.detail)) {
        warned.add(top.detail);
        warn(`provenance: git could not say which repository an input is in (${top.detail}); recorded as unknown`);
      }
    }
    byDir.set(dir, found);
    return found;
  };
}

// Whether tracked files differ from the commit, anywhere in the checkout; null
// when git could not say. Untracked files are not counted here: a build's own
// output beside its deck would otherwise make every second build dirty.
// Untracked inputs are found by uncommittedInputs instead.
function trackedChanges(root) {
  const r = runGit(root, ["status", "--porcelain", "--untracked-files=no"]);
  return r.ok ? r.out.trim().length > 0 : null;
}

// Which of `rels` (paths relative to `root`) the commit does not hold, as
// { uncommitted, ignored }: modified, staged or untracked, which a commit
// would settle; or ignored, kept out of git on purpose. git reports an
// ignored folder rather than the files in it, so a reported path ending in /
// covers every input below it. Null when git could not say. Asked in
// batches, so a deck with hundreds of images stays inside the command-line
// limit Windows sets.
function uncommittedInputs(root, rels) {
  const reported = [];
  for (let at = 0; at < rels.length; at += 100) {
    const r = runGit(root, [
      "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--",
      ...rels.slice(at, at + 100),
    ]);
    if (!r.ok) return null;
    const tokens = r.out.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t.length < 4) continue;
      reported.push({ path: t.slice(3), ignored: t.startsWith("!!") });
      // A rename or copy is followed by the path it came from.
      if (t[0] === "R" || t[0] === "C") i++;
    }
  }
  const uncommitted = [];
  const ignored = [];
  for (const rel of rels) {
    const hit = reported.find((r) => r.path === rel || (r.path.endsWith("/") && rel.startsWith(r.path)));
    if (hit) (hit.ignored ? ignored : uncommitted).push(rel);
  }
  return { uncommitted, ignored };
}

// Files a desktop leaves in folders, which are not part of any theme.
const MACHINE_FILES = new Set(["thumbs.db", "desktop.ini", "ehthumbs.db"]);

function isMachineFile(name) {
  return name.startsWith(".") || name.endsWith("~") || MACHINE_FILES.has(name.toLowerCase());
}

// Every file in a theme folder, by path relative to it, with its sha256.
// Skips dot-files and what a desktop leaves behind (.DS_Store, Thumbs.db,
// editor backups), which differ from machine to machine; follows a linked
// folder once, so a link back up the tree ends rather than loops.
function hashTree(dir) {
  const files = {};
  const seen = new Set();
  const walk = (abs, rel) => {
    const key = realNative(abs);
    if (seen.has(key)) return;
    seen.add(key);
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (isMachineFile(e.name)) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let stat;
      try { stat = fs.statSync(childAbs); } catch { continue; }
      if (stat.isDirectory()) walk(childAbs, childRel);
      else if (stat.isFile()) files[childRel] = sha256(fs.readFileSync(childAbs));
    }
  };
  walk(dir, "");
  return sortedObject(files);
}

// Byte order rather than locale order, so a digest is the same everywhere
// and matches `LC_ALL=C sort`.
function byteOrder(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

function sortedObject(obj) {
  const out = {};
  for (const k of Object.keys(obj).sort(byteOrder)) out[k] = obj[k];
  return out;
}

// One hash over a set of files, computed as `sha256sum` would print them:
// "<sha256>  <path>\n" per file, in byte order of path. For a theme folder,
// in a shell:
//   find . -type f ! -name '.*' | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum | sha256sum
// (for a folder with no dot-folders and no spaces in names).
function treeDigest(files) {
  const lines = Object.keys(files).sort(byteOrder).map((rel) => `${files[rel]}  ${rel}\n`);
  return sha256(lines.join(""));
}

// Collects the record. Paths may be relative to the working directory.
//   deck         the .sdoc file; deckText its bytes as the build read them
//   themeDir     the theme folder
//   stylesheets  [{ path, from, sha256, assets }], in the order they were
//                applied: sha256 of the bytes the build read, and the files
//                its url() references embedded
//   images       the image files the build embedded
//   chrome       the browser build string, or null when none took part
//   flags        the flags that shaped the output
//   warn         where to say what could not be determined
function collectProvenance(options) {
  const warn = options.warn || (() => {});
  const repoOf = makeRepoFinder(warn);
  const deckAbs = realNative(options.deck);
  const deckDir = path.dirname(deckAbs);
  const sdocRoot = realNative(SDOC_ROOT);

  // The engine's own checkout only. An engine installed from npm inside a
  // project's node_modules is in the project's repository, whose commit says
  // nothing about the engine; its version does.
  const engineLookup = repoOf(sdocRoot);
  const engineRepo = engineLookup && engineLookup.root === sdocRoot ? engineLookup : null;
  const deckLookup = repoOf(deckDir);
  const deckRepo = deckLookup && deckLookup.root ? deckLookup : null;

  // Every repository an input is in, with the inputs found in it.
  const repos = new Map();
  const names = new Set();
  const entryFor = (lookup) => {
    if (repos.has(lookup.root)) return repos.get(lookup.root);
    let entry;
    if (deckRepo && lookup.root === deckRepo.root) {
      entry = { role: "deck", prefix: "" };
    } else if (engineRepo && lookup.root === engineRepo.root) {
      entry = { role: "engine", prefix: "sdoc:" };
    } else if (deckRepo && isInside(lookup.root, deckRepo.root)) {
      // A submodule, or a checkout inside the deck's: its files keep the
      // paths they have from the deck's repository.
      const name = toPosix(path.relative(deckRepo.root, lookup.root));
      names.add(name);
      entry = { role: "other", name, prefix: name + "/" };
    } else {
      const base = path.basename(lookup.root) || "repository";
      let name = base;
      for (let n = 2; names.has(name); n++) name = `${base}-${n}`;
      names.add(name);
      entry = { role: "other", name, prefix: name + ":" };
    }
    entry.root = lookup.root;
    entry.commit = lookup.commit;
    entry.inputs = new Map();
    repos.set(lookup.root, entry);
    return entry;
  };
  if (deckRepo) entryFor(deckRepo);
  if (engineRepo) entryFor(engineRepo);

  // Where a file is, as the record writes it, and which repository holds it.
  const place = (abs, { isDir = false, register = true } = {}) => {
    if (!engineRepo && isInside(abs, sdocRoot)) {
      // An engine that is not a checkout is pinned by its version.
      return "sdoc:" + toPosix(path.relative(sdocRoot, abs));
    }
    const lookup = repoOf(isDir ? abs : path.dirname(abs));
    if (lookup && lookup.root) {
      const entry = entryFor(lookup);
      const rel = toPosix(path.relative(lookup.root, abs));
      const shown = entry.prefix + rel;
      if (register && !isDir && fs.existsSync(abs)) entry.inputs.set(rel, shown);
      return shown;
    }
    if (!deckRepo && isInside(abs, deckDir)) return toPosix(path.relative(deckDir, abs)) || ".";
    return (lookup && lookup.unknown ? "unknown:" : "local:") + path.basename(abs);
  };

  const record = {
    sdocProvenance: PROVENANCE_VERSION,
    deck: {
      path: place(deckAbs),
      sha256: sha256(options.deckText != null ? options.deckText : fs.readFileSync(deckAbs)),
    },
    repository: null,
    sdoc: { version: readSdocVersion(), commit: null, dirty: null },
    theme: null,
    stylesheets: [],
    assets: null,
    repositories: {},
    chrome: options.chrome || null,
    flags: options.flags ? options.flags.slice() : [],
  };

  // The theme, and each of its files as an input of its own: a file in a
  // theme folder can be uncommitted while the folder is not.
  const themeAbs = realNative(options.themeDir);
  const themeIsDir = fs.existsSync(themeAbs) && fs.statSync(themeAbs).isDirectory();
  const themeFiles = themeIsDir ? hashTree(themeAbs) : {};
  for (const rel of Object.keys(themeFiles)) place(realNative(path.join(themeAbs, rel)));
  record.theme = { path: place(themeAbs, { isDir: true }), files: themeFiles, digest: treeDigest(themeFiles) };
  // A theme folder that is not there was still asked for; the build went on
  // without its stylesheet, which the record says rather than showing an
  // empty theme.
  if (!themeIsDir) record.theme.found = false;

  // Appended stylesheets, in the order they apply. A missing one is recorded
  // as missing, with no hash, because the build went ahead without it.
  const assets = {};
  const addAsset = (file) => {
    if (!fs.existsSync(file)) return;
    const abs = realNative(file);
    assets[place(abs)] = sha256(fs.readFileSync(abs));
  };
  for (const sheet of options.stylesheets || []) {
    const abs = path.resolve(sheet.path);
    const exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
    const real = exists ? realNative(abs) : realOfMissing(abs);
    record.stylesheets.push({
      path: place(real, { register: exists }),
      from: sheet.from,
      sha256: exists ? sheet.sha256 || sha256(fs.readFileSync(real)) : null,
    });
    for (const asset of sheet.assets || []) addAsset(asset);
  }
  for (const image of options.images || []) addAsset(image);
  const assetFiles = sortedObject(assets);
  record.assets = { files: assetFiles, digest: treeDigest(assetFiles) };

  // Each repository's state, against the inputs found in it.
  const stateOf = (entry) => {
    const rels = [...entry.inputs.keys()];
    const inputs = uncommittedInputs(entry.root, rels);
    const changed = trackedChanges(entry.root);
    const shown = (list) => list.map((rel) => entry.inputs.get(rel)).sort(byteOrder);
    return {
      commit: entry.commit,
      dirty: changed === null || inputs === null ? null : changed || inputs.uncommitted.length > 0,
      uncommitted: inputs ? shown(inputs.uncommitted) : null,
      ignored: inputs ? shown(inputs.ignored) : null,
    };
  };
  for (const entry of repos.values()) {
    const state = stateOf(entry);
    if (entry.role === "deck") record.repository = state;
    if (entry.role === "engine" || (engineRepo && entry.root === engineRepo.root)) {
      record.sdoc = { version: record.sdoc.version, ...state };
    }
    if (entry.role === "other") record.repositories[entry.name] = state;
  }
  if (!deckRepo && deckLookup && deckLookup.unknown) record.repository = { unknown: deckLookup.unknown };
  if (!engineRepo && engineLookup && engineLookup.unknown) record.sdoc.unknown = engineLookup.unknown;
  record.repositories = sortedObject(record.repositories);

  return record;
}

function readSdocVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(SDOC_ROOT, "package.json"), "utf-8")).version || null;
  } catch {
    return null;
  }
}

// The record as it is stored in an output: its JSON, as UTF-8, in base64.
// Not to hide it, since one `base64 -d` reads it, but so that the
// repository paths in a deck that is sent on are not legible at a glance in
// its page source or its document properties. Base64 rather than compressed,
// so the same record is the same text on every platform and Node version, and
// an HTML build stays byte-for-byte reproducible. It is also plain ASCII, so
// it goes unchanged into an HTML attribute, a PDF string and an XML property.
function encodeProvenance(record) {
  return Buffer.from(JSON.stringify(record), "utf-8").toString("base64");
}

function decodeProvenance(text) {
  return JSON.parse(Buffer.from(String(text).trim(), "base64").toString("utf-8"));
}

// The HTML with the record as a <meta> at the top of its head. Replaces one
// already there, so a page stamped twice carries the second record only. A
// page with no <head> cannot carry it, which is an error rather than a page
// quietly built without it.
function stampHtml(html, record) {
  const tag = `<meta name="${META_NAME}" content="${encodeProvenance(record)}">`;
  const existing = new RegExp(`<meta name="${META_NAME}" content="[^"]*">`);
  if (existing.test(html)) return html.replace(existing, () => tag);
  const head = /<head>\r?\n?/i.exec(html);
  if (!head) throw new Error("the built page has no <head> to record its provenance in");
  const at = head.index + head[0].length;
  return html.slice(0, at) + tag + "\n" + html.slice(at);
}

// The record a built HTML page carries, or null.
function readHtmlProvenance(html) {
  const m = new RegExp(`<meta name="${META_NAME}" content="([^"]*)">`).exec(html);
  return m ? decodeProvenance(m[1]) : null;
}

const short = (hash) => (hash ? hash.slice(0, 12) : "none");

// A list of paths, cut short for the terminal. The output keeps every one.
function listed(paths) {
  const shown = paths.slice(0, 4).join(", ");
  return paths.length > 4 ? `${shown} and ${paths.length - 4} more` : shown;
}

// One repository's state as a line, and the lines naming its inputs.
function stateLines(state) {
  if (state.unknown) return [`unknown (${state.unknown})`];
  let text = state.dirty === null ? "state unknown" : state.dirty ? "uncommitted changes" : "clean";
  if (state.dirty && state.uncommitted && !state.uncommitted.length) {
    text += " elsewhere, none in this build's inputs";
  }
  const lines = [state.commit ? `${short(state.commit)}, ${text}` : `no commit yet, ${text}`];
  if (state.uncommitted && state.uncommitted.length) lines.push(`not committed: ${listed(state.uncommitted)}`);
  if (state.ignored && state.ignored.length) lines.push(`ignored by git: ${listed(state.ignored)}`);
  return lines;
}

// The record as the build prints it: one line per input, the hashes cut to
// twelve characters. The output holds them in full.
function formatProvenance(record, options = {}) {
  const lines = [options.header || "Provenance (recorded in the output):"];
  const row = (label, text) => lines.push(`  ${label.padEnd(12)} ${text}`);
  const rows = (label, texts) => texts.forEach((t, i) => row(i === 0 ? label : "", t));
  const count = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;

  row("deck", `${record.deck.path}  sha256 ${short(record.deck.sha256)}`);
  if (record.repository) rows("repository", stateLines(record.repository));
  else row("repository", "none (the deck is not in a git repository)");

  const s = record.sdoc;
  if (s.unknown) row("sdoc", `${s.version || "unknown version"}, checkout unknown (${s.unknown})`);
  else if (s.commit === null && s.dirty === null) row("sdoc", `${s.version || "unknown version"}, not a git checkout`);
  else {
    const [first, ...rest] = stateLines(s);
    rows("sdoc", [`${s.version || "unknown version"} at ${first}`, ...rest]);
  }

  const themeFiles = Object.keys(record.theme.files).length;
  row("theme", record.theme.found === false
    ? `${record.theme.path}  NOT FOUND, no theme stylesheet applied`
    : `${record.theme.path}  ${count(themeFiles, "file")}, digest ${short(record.theme.digest)}`);
  for (const sheet of record.stylesheets) {
    row("stylesheet", sheet.sha256
      ? `${sheet.path}  sha256 ${short(sheet.sha256)}  (${sheet.from})`
      : `${sheet.path}  NOT FOUND, not applied  (${sheet.from})`);
  }
  const assets = record.assets ? Object.keys(record.assets.files).length : 0;
  if (assets) row("assets", `${count(assets, "file")} (images, and stylesheets' fonts and pictures), digest ${short(record.assets.digest)}`);
  for (const [name, state] of Object.entries(record.repositories || {})) {
    const [first, ...rest] = stateLines(state);
    rows("repository", [`${name}  ${first}`, ...rest]);
  }
  row("chrome", record.chrome || "not used (an HTML build runs in the reader's browser)");
  if (record.flags.length) row("flags", record.flags.join(" "));
  return lines.join("\n");
}

module.exports = {
  PROVENANCE_VERSION,
  META_NAME,
  collectProvenance,
  encodeProvenance,
  decodeProvenance,
  stampHtml,
  readHtmlProvenance,
  formatProvenance,
  treeDigest,
  hashTree,
  uncommittedInputs,
};
