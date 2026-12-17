#!/usr/bin/env node
// Builds the generated files of the Claude Code plugin (plugins/claude/sdoc-lexica)
// from their sources, which stay the only place to edit them:
//
//   src/sdoc.js            → plugins/claude/sdoc-lexica/lib/sdoc.mjs
//   src/knowledge-base.js  → plugins/claude/sdoc-lexica/lib/knowledge-base.mjs
//
// The plugin runs as a mod: Claude Code loads its hooks module as an ES module
// with no Node, so there is no `require` and no `module`. Both sources are
// runtime-neutral already; this rewrites their CommonJS import and export
// lines, and adds BUILD to the knowledge-base module (buildId), nothing else.
// The generated files are committed, because a marketplace install runs no
// build step. The authoring guide the plugin ships needs no build: it is a
// symbolic link to docs/reference/sdoc-authoring.sdoc, which an install copies.
//
// --release also checks the plugin's version, which a release must raise when
// it changes the plugin: Claude Code updates an installed plugin only when the
// version in plugin.json goes up on the branch its user tracks, main, so a
// change released under the old number reaches no one, and nothing says so.
// The plugin is compared with the one on main, in git, so no branch but a
// release's has a version to raise.
//
// Usage: node tools/build-claude-plugin.js [--check | --release [ref]]
// --check writes nothing, lists every generated file that differs from what
// a build would write, and exits 1 if there is one. test/test-claude-plugin.js
// runs it. --release does the same, then checks the version against the one at
// ref (origin/main); npm run check:claude-plugin.

const { spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const PLUGIN = "plugins/claude/sdoc-lexica";
const MANIFEST = `${PLUGIN}/.claude-plugin/plugin.json`;
// What the plugin ships: its folder, and the guide a link in it leads to.
const SHIPPED = [PLUGIN, "docs/reference/sdoc-authoring.sdoc"];

function generatedHeader(source) {
  return `// GENERATED from ${source} by tools/build-claude-plugin.js. Do not edit: edit the\n` +
    `// source and run \`npm run build:claude-plugin\`.\n\n`;
}

// Replaces exactly one match of pattern, or fails: a source that changed shape
// must stop the build, not produce a module that half works.
function replaceOnce(text, pattern, replacement, what) {
  const matches = text.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : pattern.flags + "g"));
  if (!matches || matches.length !== 1) {
    throw new Error(`${what}: expected exactly one match of ${pattern}, found ${matches ? matches.length : 0}`);
  }
  return text.replace(pattern, replacement);
}

// A short hash of the sources the plugin's lib is built from. The hooks keep
// file descriptions between sessions, keyed by this rather than by the
// plugin's version: a description made by an older parser is discarded when
// this differs, and an update that leaves the parser alone keeps them.
function buildId() {
  const hash = crypto.createHash("sha256");
  for (const source of ["src/sdoc.js", "src/knowledge-base.js"]) hash.update(fs.readFileSync(path.join(ROOT, source), "utf8"));
  return hash.digest("hex").slice(0, 12);
}

function toEsm(source, { imports = [], append = "" } = {}) {
  let text = fs.readFileSync(path.join(ROOT, source), "utf8");
  for (const { from, to } of imports) {
    text = replaceOnce(text,
      new RegExp(`^const (\\{[^}]*\\}) = require\\("${from.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}"\\);$`, "m"),
      `import $1 from "${to}";`, source);
  }
  text = replaceOnce(text, /^module\.exports = \{$/m, "export {", source);
  return generatedHeader(source) + text + append;
}

// Every generated file: { path (from the repo root), content }.
function outputs() {
  return [
    { path: `${PLUGIN}/lib/sdoc.mjs`, content: toEsm("src/sdoc.js") },
    {
      path: `${PLUGIN}/lib/knowledge-base.mjs`,
      content: toEsm("src/knowledge-base.js", {
        imports: [{ from: "./sdoc", to: "./sdoc.mjs" }],
        append: `\n// The sources this lib was built from, hashed (tools/build-claude-plugin.js).\nexport const BUILD = "${buildId()}";\n`
      })
    }
  ];
}

// The generated files that differ from what a build would write.
function stale() {
  return outputs().filter((o) => {
    const full = path.join(ROOT, o.path);
    return !fs.existsSync(full) || fs.readFileSync(full, "utf8") !== o.content;
  }).map((o) => o.path);
}

// --- The version, at a release ---

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

// -1, 0 or 1, as version a is below, equal to or above version b.
function compareVersions(a, b) {
  const x = SEMVER.exec(a).slice(1).map(Number);
  const y = SEMVER.exec(b).slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// What keeps the plugin at version from being released, or null. released is
// the version already out (null before the first release), changed whether the
// plugin differs from it.
function versionProblem({ version, released, changed }) {
  if (typeof version !== "string" || !SEMVER.test(version)) {
    return `${MANIFEST} needs a "version" of the form 1.2.3, not ${JSON.stringify(version)}.`;
  }
  if (released === null) return null;
  if (compareVersions(version, released) < 0) {
    return `The version in ${MANIFEST}, ${version}, is below the released ${released}: it can only go up.`;
  }
  if (changed && version === released) {
    return `The plugin changed since ${released} was released, and Claude Code updates no one until the version ` +
      `changes: raise "version" in ${MANIFEST}.`;
  }
  return null;
}

// The plugin at a git ref against the one in the working tree: { released,
// changed }, as versionProblem takes them.
function releasedAt(ref) {
  const git = (...args) => spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
  if (git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`).status !== 0) {
    throw new Error(`No ${ref} to compare with: run \`git fetch origin\`, or name another ref.`);
  }
  const manifest = git("show", `${ref}:${MANIFEST}`);
  if (manifest.status !== 0) return { released: null, changed: true };
  return { released: JSON.parse(manifest.stdout).version, changed: git("diff", "--quiet", ref, "--", ...SHIPPED).status !== 0 };
}

function main() {
  const args = process.argv.slice(2);
  const release = args.indexOf("--release");
  if (release < 0 && !args.includes("--check")) {
    for (const o of outputs()) {
      const full = path.join(ROOT, o.path);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, o.content, "utf8");
      console.log(`Wrote ${o.path}`);
    }
    return;
  }
  const differ = stale();
  for (const p of differ) console.error(`${p} is out of date: run \`npm run build:claude-plugin\``);
  if (differ.length) { process.exitCode = 1; return; }
  if (release < 0) { console.log("Plugin: the generated files are up to date."); return; }
  const ref = args[release + 1] || "origin/main";
  const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, MANIFEST), "utf8"));
  const { released, changed } = releasedAt(ref);
  const problem = versionProblem({ version, released, changed });
  if (problem) { console.error(problem); process.exitCode = 1; return; }
  console.log(released === null ? `Plugin: ${version} is its first release (none on ${ref}).`
    : changed ? `Plugin: ${version} goes out, after ${released}.` : `Plugin: unchanged since ${released} on ${ref}.`);
}

if (require.main === module) main();

module.exports = { outputs, stale, compareVersions, versionProblem };
