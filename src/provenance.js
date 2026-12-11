// SDOC Slides — build provenance.
//
// Every deck build records what it was built with, in the output itself, so
// that two builds which differ can be traced to the input that moved, and a
// file found later says how to rebuild it. The record holds:
//
//   deck        the deck's path in its repository, and the sha256 of its text
//   repository  that repository's commit, and whether the build's inputs
//               differ from it: `dirty` when any tracked file has uncommitted
//               changes or an input is not committed; `uncommitted` naming
//               the inputs that are modified or untracked, and `ignored` those
//               the repository keeps out of git on purpose, which no commit
//               could hold and which do not make it dirty. Each is null when
//               git could not say
//   sdoc        the engine: its version, its commit and whether that checkout
//               has uncommitted changes to tracked files
//   theme       the theme folder and the sha256 of every file in it, with one
//               digest over them all so two builds compare at a glance
//   stylesheets each appended stylesheet, where it came from, and its sha256
//   chrome      the browser the export ran in, or null for an HTML build,
//               which no browser takes part in
//   flags       the command-line flags that shape the output
//
// Paths are written relative to the deck's repository (or, outside one, to
// the deck's folder), as `sdoc:<path>` inside the engine's own checkout, and
// relative to its own repository, with that repository's commit, for a file in
// a different one. Only a file in no repository at all is written in full,
// with the home folder as `~`. An output that leaves the machine therefore
// carries repository paths and commits, never where the repositories sit.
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
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const PROVENANCE_VERSION = 1;
const META_NAME = "sdoc-provenance";
const SDOC_ROOT = path.resolve(__dirname, "..");

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function toPosix(p) {
  return p.split(path.sep).join("/");
}

// A path without symlinks, so that /tmp and /private/tmp, or a home folder
// reached through a link, compare equal to what git reports.
function real(p) {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function isInside(file, dir) {
  const rel = path.relative(dir, file);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// git, quietly. Null when git is missing, the folder is not in a repository,
// or the command fails: provenance reports what it can find and never stops a
// build. Literal pathspecs, so a file named with * or [ is that file; and no
// optional locks, so a build never takes the index lock from under an editor
// or another agent working in the same checkout.
function git(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_OPTIONAL_LOCKS: "0" },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

// The repository a folder is in: its root and the commit checked out there.
// Cached by folder, since a theme's fonts and a deck's images share folders.
function makeRepoFinder() {
  const byDir = new Map();
  return function repoOf(dir) {
    if (byDir.has(dir)) return byDir.get(dir);
    let found = null;
    if (fs.existsSync(dir)) {
      const top = git(dir, ["rev-parse", "--show-toplevel"]);
      if (top && top.trim()) {
        const root = real(top.trim());
        const head = git(root, ["rev-parse", "--verify", "-q", "HEAD"]);
        found = { root, commit: head && head.trim() ? head.trim() : null };
      }
    }
    byDir.set(dir, found);
    return found;
  };
}

// Whether tracked files differ from the commit, anywhere in the checkout.
// Untracked files are not counted here: a build's own output beside its deck
// would otherwise make every second build dirty. Untracked inputs are found
// by uncommittedInputs instead.
function trackedChanges(root) {
  const out = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  return out === null ? null : out.trim().length > 0;
}

// Which of `rels` (paths relative to `root`) the commit does not hold, as
// { uncommitted, ignored }. `uncommitted` is modified, staged or untracked:
// something a commit would settle. `ignored` is what the repository keeps out
// of git on purpose, such as a cache of a shared image library; no commit can
// hold it, so it is named but does not make a build dirty, or every deck
// drawing on such a library would be. git reports an ignored folder rather
// than the files in it, so a reported path ending in / covers every input
// below it. Null when git could not say, which is recorded as not knowing
// rather than as clean. Asked in batches, so a deck with hundreds of images
// stays inside the command-line limit Windows sets.
function uncommittedInputs(root, rels) {
  const reported = [];
  for (let at = 0; at < rels.length; at += 100) {
    const out = git(root, [
      "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--",
      ...rels.slice(at, at + 100),
    ]);
    if (out === null) return null;
    const tokens = out.split("\0");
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
  return { uncommitted: uncommitted.sort(byteOrder), ignored: ignored.sort(byteOrder) };
}

function homeAbbreviated(abs) {
  const home = real(os.homedir());
  return isInside(abs, home) ? toPosix(path.join("~", path.relative(home, abs))) : toPosix(abs);
}

// Every file in a theme folder, by path relative to it, with its sha256.
// Names starting with a dot are skipped: .DS_Store and editor state differ
// from machine to machine and are not part of a theme.
function hashTree(dir) {
  const files = {};
  const walk = (abs, rel) => {
    let entries;
    try { entries = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let stat;
      try { stat = fs.statSync(childAbs); } catch { continue; }
      if (stat.isDirectory()) walk(childAbs, childRel);
      else if (stat.isFile()) files[childRel] = sha256(fs.readFileSync(childAbs));
    }
  };
  walk(dir, "");
  const sorted = {};
  for (const rel of Object.keys(files).sort(byteOrder)) sorted[rel] = files[rel];
  return sorted;
}

// Byte order rather than locale order, so the digest is the same everywhere
// and matches `LC_ALL=C sort`.
function byteOrder(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return Buffer.compare(x, y);
}

// One hash over a folder's files, computed as `sha256sum` would print them:
// "<sha256>  <path>\n" per file, in byte order of path. In a shell:
//   find . -type f ! -name '.*' | sed 's|^\./||' | LC_ALL=C sort | xargs sha256sum | sha256sum
// (for a folder with no dot-folders and no spaces in names).
function treeDigest(files) {
  const lines = Object.keys(files).sort(byteOrder).map((rel) => `${files[rel]}  ${rel}\n`);
  return sha256(lines.join(""));
}

// Collects the record. Everything is passed in as absolute paths:
//   deck         the .sdoc file
//   themeDir     the theme folder
//   stylesheets  [{ path, from }], in the order they were applied
//   images       the image files the build embedded, for the uncommitted check
//   chrome       the browser build string, or null when none took part
//   flags        the output-shaping flags, as given
function collectProvenance(options) {
  const repoOf = makeRepoFinder();
  const deckAbs = real(options.deck);
  const deckRepo = repoOf(path.dirname(deckAbs));
  const base = deckRepo ? deckRepo.root : path.dirname(deckAbs);
  const sdocRoot = real(SDOC_ROOT);
  const sdocRepo = repoOf(sdocRoot);
  // Only the engine's own checkout. An engine installed from npm inside a
  // project's node_modules is in the project's repository, whose commit says
  // nothing about the engine; its version does.
  const engineRepo = sdocRepo && sdocRepo.root === sdocRoot ? sdocRepo : null;

  const otherRepos = new Map();
  const place = (abs) => {
    const file = real(abs);
    // The engine's own files, such as the built-in theme, are pinned by the
    // engine's commit, recorded under `sdoc`.
    if (isInside(file, sdocRoot)) return { path: "sdoc:" + toPosix(path.relative(sdocRoot, file)) };
    const repo = repoOf(fs.existsSync(file) && fs.statSync(file).isDirectory() ? file : path.dirname(file));
    if (repo && deckRepo && repo.root === deckRepo.root) {
      return { path: toPosix(path.relative(base, file)) || "." };
    }
    if (repo) {
      if (!otherRepos.has(repo.root)) {
        otherRepos.set(repo.root, { commit: repo.commit, dirty: trackedChanges(repo.root) });
      }
      const r = otherRepos.get(repo.root);
      return { path: toPosix(path.relative(repo.root, file)) || ".", repository: { commit: r.commit, dirty: r.dirty } };
    }
    if (!deckRepo && isInside(file, base)) return { path: toPosix(path.relative(base, file)) || "." };
    return { path: homeAbbreviated(file) };
  };

  const deckText = fs.readFileSync(deckAbs);
  const record = {
    sdocProvenance: PROVENANCE_VERSION,
    deck: { path: deckRepo ? toPosix(path.relative(base, deckAbs)) : path.basename(deckAbs), sha256: sha256(deckText) },
    repository: null,
    sdoc: {
      version: readSdocVersion(),
      commit: engineRepo ? engineRepo.commit : null,
      dirty: engineRepo ? trackedChanges(engineRepo.root) : null,
    },
    theme: null,
    stylesheets: [],
    chrome: options.chrome || null,
    flags: options.flags ? options.flags.slice() : [],
  };

  // The theme.
  const themeAbs = real(options.themeDir);
  const themeFiles = fs.existsSync(themeAbs) && fs.statSync(themeAbs).isDirectory() ? hashTree(themeAbs) : {};
  record.theme = { ...place(themeAbs), files: themeFiles, digest: treeDigest(themeFiles) };

  // Appended stylesheets, in the order they apply. A missing one is recorded
  // as missing, with no hash, because the build went ahead without it.
  for (const sheet of options.stylesheets || []) {
    const abs = path.resolve(sheet.path);
    const exists = fs.existsSync(abs) && fs.statSync(abs).isFile();
    record.stylesheets.push({
      ...(exists ? place(abs) : { path: placeMissing(abs, base, deckRepo, sdocRoot) }),
      from: sheet.from,
      sha256: exists ? sha256(fs.readFileSync(abs)) : null,
    });
  }

  // The deck's repository, and which of the build's inputs inside it are not
  // what its commit holds.
  if (deckRepo) {
    const inputs = [deckAbs];
    for (const rel of Object.keys(themeFiles)) inputs.push(path.join(themeAbs, rel));
    for (const sheet of options.stylesheets || []) inputs.push(path.resolve(sheet.path));
    for (const img of options.images || []) inputs.push(path.resolve(img));
    const rels = [];
    for (const input of inputs) {
      if (!fs.existsSync(input)) continue;
      const abs = real(input);
      if (!isInside(abs, deckRepo.root)) continue;
      // An input inside a submodule belongs to that repository; git refuses a
      // pathspec that crosses into one.
      const repo = repoOf(path.dirname(abs));
      if (!repo || repo.root !== deckRepo.root) continue;
      const rel = toPosix(path.relative(deckRepo.root, abs));
      if (!rels.includes(rel)) rels.push(rel);
    }
    const state = uncommittedInputs(deckRepo.root, rels);
    const changed = trackedChanges(deckRepo.root);
    record.repository = {
      commit: deckRepo.commit,
      dirty: changed === null || state === null ? null : changed || state.uncommitted.length > 0,
      uncommitted: state ? state.uncommitted : null,
      ignored: state ? state.ignored : null,
    };
  }

  return record;
}

// Where a stylesheet that does not exist was looked for, written by the same
// rules as one that does, without asking git about a file it cannot see.
function placeMissing(abs, base, deckRepo, sdocRoot) {
  if (isInside(abs, sdocRoot)) return "sdoc:" + toPosix(path.relative(sdocRoot, abs));
  if (isInside(abs, base)) return toPosix(path.relative(base, abs));
  return homeAbbreviated(abs);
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

// The HTML with the record as a <meta> in its head. Replaces one already there,
// so a page that is stamped twice carries the second record only.
function stampHtml(html, record) {
  const tag = `<meta name="${META_NAME}" content="${encodeProvenance(record)}">`;
  const existing = new RegExp(`<meta name="${META_NAME}" content="[^"]*">`);
  if (existing.test(html)) return html.replace(existing, () => tag);
  const head = html.indexOf("</head>");
  if (head < 0) return html;
  return html.slice(0, head) + tag + "\n" + html.slice(head);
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

// The record as the build prints it: one line per input, the hashes cut to
// twelve characters. The output holds them in full.
function formatProvenance(record) {
  const lines = ["Provenance (recorded in the output):"];
  const row = (label, text) => lines.push(`  ${label.padEnd(11)} ${text}`);
  const repoNote = (r) => {
    if (!r) return "";
    const state = r.dirty === null ? "state unknown" : r.dirty ? "uncommitted changes" : "clean";
    return ` (repository ${short(r.commit)}, ${state})`;
  };

  row("deck", `${record.deck.path}  sha256 ${short(record.deck.sha256)}`);
  if (record.repository) {
    const r = record.repository;
    let state = r.dirty === null ? "state unknown" : r.dirty ? "uncommitted changes" : "clean";
    if (r.dirty && r.uncommitted && !r.uncommitted.length) state += " elsewhere, none in this build's inputs";
    row("repository", r.commit ? `${short(r.commit)}, ${state}` : `no commit yet, ${state}`);
    if (r.uncommitted && r.uncommitted.length) row("", `not committed: ${listed(r.uncommitted)}`);
    if (r.ignored && r.ignored.length) row("", `ignored by git: ${listed(r.ignored)}`);
  } else {
    row("repository", "none (the deck is not in a git repository)");
  }
  const s = record.sdoc;
  row("sdoc", `${s.version || "unknown version"}` +
    (s.commit ? ` at ${short(s.commit)}${s.dirty ? ", uncommitted changes" : s.dirty === false ? ", clean" : ""}` : ", not a git checkout"));
  const files = Object.keys(record.theme.files).length;
  row("theme", `${record.theme.path}${repoNote(record.theme.repository)}  ` +
    `${files} file${files === 1 ? "" : "s"}, digest ${short(record.theme.digest)}`);
  for (const sheet of record.stylesheets) {
    row("stylesheet", sheet.sha256
      ? `${sheet.path}${repoNote(sheet.repository)}  sha256 ${short(sheet.sha256)}  (${sheet.from})`
      : `${sheet.path}  NOT FOUND, not applied  (${sheet.from})`);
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
