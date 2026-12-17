// What the sdoc plugin does, written against a small io adapter so the same
// code runs inside Claude Code, where register.mjs binds it to the engine's
// file system, and under Node, where test/test-plugin.js binds it to fs:
//
//   io.read(path)   → the file's text
//   io.list(dir)    → [{ name, kind, size, mtimeMs }], kind "file", "dir" or
//                     other; size and mtimeMs optional, keying the cache below
//   io.exists(path) → boolean
//   io.log(text, { quiet })
//                   → optional: one line saying what the plugin just did, for
//                     whoever is checking that it works (the verbose option);
//                     quiet when the session already shows it (a tool's answer)
//   io.realPath(p)  → optional: where p leads through links
//   io.stat(p)      → optional: { kind, size, mtimeMs, realPath } of what p
//                     leads to, as $.fs.stat with resolve; see followLinks
//   io.check(request)
//                   → optional: the permission settings' verdict on a call,
//                     { decision, reason?, rule? }, as $.tool.check; see readBarred
//   io.allowed      → optional: what the person let the plugin read, for this
//                     call or the session, [{ path, kind }]; see covers
//   io.run(argv, { cwd, timeoutMs })
//                   → optional: { exitCode, stdout, stderr } of a command run
//                     with no shell; only git log, for when files last changed
//   io.now()        → optional: milliseconds since the epoch
//   io.storage      → optional: { get(key), set(key, value), delete(key),
//                     keys() }, kept between sessions: file descriptions are
//                     cached there
//
// each possibly a promise. Paths are absolute; cwd is the session's directory.
// Nothing here throws on a missing or unparsable file: the plugin stays quiet
// rather than get in the way of the work. The question to the person is not in
// io: only consent asks one, and takes it as an argument.
//
// What a hook adds to the conversation (the index, a subagent's brief, the
// signposts, a refusal, the findings) states facts and says what each tool
// does; it gives the model no orders, since a hook's text that reads like a
// command can be taken for a prompt injection. A tool's own description,
// answer and errors are the tool's, and may say what to do.

import * as kb from "../lib/knowledge-base.mjs";

// Past this many lines, reading a file whole earns a pointer to its outline.
export const LARGE_FILE_LINES = 300;

// How much the knowledge index may add to a conversation's first prompt, in
// characters, by the plugin's indexSize option: about 1,500, 3,000 or 6,000
// tokens.
export const INDEX_SIZES = { "6k": 6000, "12k": 12000, "24k": 24000 };
export const DEFAULT_INDEX_SIZE = "12k";

// The budget for an indexSize value; the default for anything else.
export function indexBudget(size) {
  return INDEX_SIZES[size] || INDEX_SIZES[DEFAULT_INDEX_SIZE];
}

// What the conversation has been shown: the knowledge index, once; per agent
// and file, the reading signposts and the large-file pointer on a first Read
// and the editing guide on a first edit. Reset when the conversation is
// compacted or cleared, since what was shown is then gone from it. With it,
// what a reset leaves: whether the plugin's tools are registered (tools), so
// that no text names one that is not there; what each project holds (surveys,
// by cwd: projectSurvey), looked for once; and the last parse of each file
// (parsed, by path: kb.cachedDoc), good for as long as the file's text is the
// same.
export function createState() {
  return {
    indexSent: false, readSeen: new Set(), nudged: new Set(), editAcked: new Set(), opening: null, usage: null,
    tools: true, surveys: new Map(), parsed: new Map()
  };
}

export function resetState(state) {
  state.indexSent = false;
  state.readSeen.clear();
  state.nudged.clear();
  state.editAcked.clear();
}

// What the conversation has been shown, as JSON data: register.mjs keeps it
// in $.state, which outlives a reload of the module, where the module's own
// variables start over. What the module finds again as it starts (tools,
// surveys, parsed) is left out.
export function savedState(state) {
  return {
    indexSent: state.indexSent,
    readSeen: [...state.readSeen],
    nudged: [...state.nudged],
    editAcked: [...state.editAcked],
    opening: state.opening,
    usage: state.usage
  };
}

// Puts back into state what savedState gave, as a reloaded module finds it;
// anything malformed is taken as not shown.
export function restoreState(state, saved) {
  if (!saved || typeof saved !== "object") return;
  const strings = (list) => (Array.isArray(list) ? list.filter((s) => typeof s === "string") : []);
  const figure = (n) => (Number.isFinite(n) ? n : undefined);
  state.indexSent = saved.indexSent === true;
  for (const key of ["readSeen", "nudged", "editAcked"]) {
    state[key].clear();
    for (const k of strings(saved[key])) state[key].add(k);
  }
  state.opening = typeof saved.opening === "string" ? saved.opening : null;
  state.usage = saved.usage && typeof saved.usage === "object"
    ? { startedAt: figure(saved.usage.startedAt), tokens: figure(saved.usage.tokens) }
    : null;
}

// A short fingerprint of the conversation's opening message (FNV-1a over its
// content), or null when it has none yet.
export function openingOf(messages) {
  const first = messages && messages[0];
  if (!first) return null;
  const text = JSON.stringify(first.content);
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${text.length}:${hash.toString(16)}`;
}

// The most messages $.session.messages returns: the newest, opening on a user
// message. A transcript that fills it has lost its opening to the window, not
// to a compaction, at every prompt, so its first message tells nothing.
export const MESSAGES_WINDOW = 4096;

// Whether messages show the conversation's opening, rather than where the
// window cut it: fewer than the window holds, with room for the messages it
// drops to open on a user one.
export function openingKnown(messages) {
  return Array.isArray(messages) && messages.length < MESSAGES_WINDOW - 8;
}

// Why the transcript is worth fetching at this prompt, to see whether the
// conversation lost its opening, or null when it is not, from
// $.session.usage() (free, where the transcript costs its whole size): a
// /clear starts the session over (startedAt), and a compaction leaves the
// context smaller than the last prompt saw it (context.tokens), which only
// grows otherwise. Fetched too while no opening is recorded (the first
// prompt's transcript is empty, so it is the next one's to record), and
// whenever either figure is missing. Records the figures; the second element
// says what they were, for the note.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): a compaction partway through a long turn,
// after which the context grows back past the last prompt's, leaves nothing
// here to see: Claude Code reports no compaction to a user plugin. Several
// other inferences were tried; none was reliable.
export function openingMayHaveChanged(state, usage) {
  const startedAt = usage && Number.isFinite(usage.startedAt) ? usage.startedAt : undefined;
  const tokens = usage && usage.context && Number.isFinite(usage.context.tokens) ? usage.context.tokens : undefined;
  const last = state.usage;
  state.usage = { startedAt, tokens };
  const figures = `context tokens ${last && last.tokens !== undefined ? last.tokens : "?"} → ${tokens !== undefined ? tokens : "?"}`;
  if (state.opening === null) return ["no opening recorded yet", figures];
  if (!last || [startedAt, tokens, last.startedAt, last.tokens].includes(undefined)) return ["usage unknown", figures];
  if (startedAt !== last.startedAt) return ["the session started over (a /clear)", figures];
  if (tokens < last.tokens) return ["fewer context tokens (a compaction)", figures];
  return [null, figures];
}

// Whether the conversation lost its opening since the last prompt, recording
// the one it has now. Only a compaction (its summary takes the place of what
// it replaced) or a /clear changes the opening message, so this tells the
// plugin that what it showed is gone. Claude Code's own signals for either
// are passed over for a user plugin (docs/guide/claude-code-plugin.sdoc).
export function lostOpening(state, opening) {
  const lost = state.opening !== null && opening !== state.opening;
  state.opening = opening;
  return lost;
}

// What is recorded as the opening of a transcript that fills the window,
// whose own opening the window cut: a mark that the transcript was fetched,
// so the prompts after do not fetch it again for want of an opening. A
// compaction still shows: it leaves fewer context tokens, and an opening that
// is not the mark.
export const CUT_OPENING = "(cut by the window)";

// lostOpening for the messages $.session.messages answered, or did not
// (undefined: nothing lost). A transcript that fills the window records
// CUT_OPENING while nothing is recorded, and otherwise leaves the record as it
// is, since it tells nothing of the opening.
export function lostOpeningIn(state, messages) {
  if (!Array.isArray(messages)) return false;
  if (openingKnown(messages)) return lostOpening(state, openingOf(messages));
  if (state.opening === null) state.opening = CUT_OPENING;
  return false;
}

// A writer of the conversation's state that keeps its writes in order:
// keep(write) writes what current() gives, unless that is what was last
// written, which at first is what current() gives now. One write at a time,
// and each takes the state as it is when its turn comes, so an older one never
// lands over a newer. What was written counts as such only once it is: a write
// that fails leaves the next keep() to write again.
export function stateWriter(current) {
  let last = JSON.stringify(current());
  let queue = Promise.resolve();
  async function turn(write) {
    const value = current();
    const text = JSON.stringify(value);
    if (text === last) return;
    last = null;
    try {
      await write(value);
      last = text;
    } catch { /* not written: the next turn tries */ }
  }
  return {
    keep(write) {
      queue = queue.then(() => turn(write));
      return queue;
    },
    // Takes value as what the store holds.
    holds(value) { last = JSON.stringify(value); }
  };
}

function seenKey(agentId, filePath) {
  return (agentId || "main") + "\n" + kb.normalizePath(filePath);
}

function note(io, text, { quiet = false } = {}) {
  if (!io.log) return;
  try { io.log(text, { quiet }); } catch { /* a log line must never break a hook */ }
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

async function readText(io, filePath) {
  try {
    return await io.read(filePath);
  } catch {
    return null;
  }
}

// The parse of a file's text, out of the conversation's state when it holds
// the one of this same text: an edit's findings before it are then worked out
// from the parse made after the last one.
function parseOf(state, filePath, text) {
  return kb.cachedDoc(state && state.parsed, filePath, text);
}

// Whether the plugin's tools can be named: they are registered only in a
// project that had an .sdoc file when the session started.
function hasTools(state) {
  return !state || state.tools;
}

// --- Files the permission settings keep from being read unasked ---
//
// consent() puts the paths a call names to the permission check. The files
// the plugin reads without their being named (every file of a directory it
// walks, the index's, the sections an editing guide links to, a file an Edit
// or a command touches) are put to it here, one by one, as a Read, as written
// and where they lead. There is no one to ask about them, so one a rule asks
// about is left alone as a denied one is, until the person allows it: a call
// that names it is what asks. So is one the check failed for.

// The permission settings' answer to request: the verdict, with explicit true
// for an ask someone set (by: a rule, a setting, another plugin, the
// organization) rather than the mode's default for a path outside the project;
// decision "failed", with the reason, when the check threw or gave no verdict,
// which allows nothing.
async function verdictOn(check, request) {
  let reason = "it gave no verdict";
  try {
    const verdict = await check(request);
    if (verdict && ["allow", "ask", "deny"].includes(verdict.decision)) {
      const by = verdict.rule || (verdict.plugin ? `the ${verdict.plugin} plugin` : verdict.setting) ||
        (verdict.ceiling ? "the organization's settings" : undefined);
      return { ...verdict, by, explicit: verdict.decision === "ask" && Boolean(by) };
    }
  } catch (err) {
    reason = firstLine(err && err.message) || reason;
  }
  return { decision: "failed", reason };
}

// Whether allowed, what the person let the plugin read ([{ path, kind }]),
// covers an entry: a directory covers the .sdoc files under it, as its
// question said, and the directories under it, whose .sdoc files those are;
// anything else, itself.
export function covers(allowed, { path, kind }) {
  return (allowed || []).some((a) => (a.kind === "dir"
    ? kind !== "tool" && kb.isInside(a.path, path) && (kind === "dir" || kb.isSdocFile(path))
    : a.kind === kind && a.path === path));
}

// What keeps the plugin from reading the file at path unasked: "deny" or "ask"
// for a rule that does, "failed" for a check that did, null for nothing. An
// ask no rule made is not one: it is for a path outside the project, which a
// call named and the person allowed (consent). Null without io.check.
export async function readBarred(io, path) {
  if (!io.check) return null;
  const real = await realPath(io, path);
  for (const p of real === path ? [path] : [path, real]) {
    const entry = { path: p, kind: "file" };
    const { decision, explicit } = await verdictOn(io.check, checkRequest(entry));
    if (decision === "deny" || decision === "failed") return decision;
    if (explicit && !covers(io.allowed, entry)) return "ask";
  }
  return null;
}

// io with every .sdoc file that may not be read unasked (readBarred) left out
// of its listings, so no walk over them reads one, nor takes its cached
// description: { io, left, cost }, left holding the paths left out by what
// barred them, and cost what the checks took ({ files, ms }: the files checked,
// and the time spent waiting on them, a directory's checked together), for the
// notes (checkCost).
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): nothing is remembered between walks, so
// every walk checks every file again. Not measured on a large tree yet; the
// notes' figures say whether remembering the verdicts is worth it.
export function withoutBarred(io) {
  const left = { deny: new Set(), ask: new Set(), failed: new Set() };
  const cost = { files: 0, ms: 0 };
  if (!io.check) return { io, left, cost };
  const list = async (dir) => {
    const entries = (await io.list(dir)) || [];
    const checked = entries.filter((e) => e.kind === "file" && kb.isSdocFile(e.name)).length;
    const start = checked ? await nowMs(io) : 0;
    const barred = await Promise.all(entries.map((e) =>
      e.kind === "file" && kb.isSdocFile(e.name) ? readBarred(io, kb.joinPath(dir, e.name)) : null));
    if (checked) {
      cost.files += checked;
      cost.ms += await nowMs(io) - start;
    }
    entries.forEach((e, i) => { if (barred[i]) left[barred[i]].add(kb.joinPath(dir, e.name)); });
    return entries.filter((_, i) => !barred[i]);
  };
  return { io: { ...io, list }, left, cost };
}

// What a walk's permission checks cost, for a note: "; permission checks: 40
// files in 12 ms", or "" when it checked none.
function checkCost(walk) {
  return walk && walk.cost && walk.cost.files
    ? `; permission checks: ${plural(walk.cost.files, "file")} in ${Math.round(walk.cost.ms)} ms`
    : "";
}

// --- Symbolic links ---
//
// The engine lists a symbolic link as kind "other", so a walk would pass over
// a linked lexica/ directory, a linked folder in one, or a linked .sdoc file.
// A link that leads to a file or a directory inside the project is followed;
// one that leads outside it is not, as the plugin reads nothing there unasked.

// io whose listings show a link inside the project as what it leads to, with
// that one's size and time: { io, outside }, outside holding the links left
// out because they lead outside the project. Also left out, unsaid: a link
// that leads nowhere; one to a directory the walk is already in (a loop),
// through the directories above it up to the project; and one to a place
// inside dirs, the directories walked, which the walk reaches as itself.
// Without io.stat, io as it is.
export function followLinks(io, cwd, dirs = []) {
  const outside = new Set();
  if (!io.stat) return { io, outside };
  const project = kb.normalizePath(cwd);
  const reals = new Map();
  const realOf = (path) => {
    const key = kb.normalizePath(path);
    if (!reals.has(key)) reals.set(key, realPath(io, key));
    return reals.get(key);
  };
  // Whether target holds dir, or a directory above it up to the project, as
  // they lead: following it would walk in a circle.
  async function circles(dir, target) {
    for (let at = kb.normalizePath(dir); ;) {
      if (kb.isInside(target, await realOf(at))) return true;
      const parent = kb.dirName(at);
      if (at === project || !kb.isInside(project, parent) || parent === at) return false;
      at = parent;
    }
  }
  async function followed(dir, entry) {
    const path = kb.joinPath(dir, entry.name);
    let stat;
    try { stat = await io.stat(path); } catch { return null; }
    if (!stat || !stat.realPath || (stat.kind !== "file" && stat.kind !== "dir")) return null;
    const roots = [project, await realOf(project)];
    if (!roots.some((root) => kb.isInside(root, stat.realPath))) {
      outside.add(path);
      return null;
    }
    const walked = await Promise.all(dirs.map(realOf));
    if (walked.some((d) => kb.isInside(d, stat.realPath))) return null;
    if (stat.kind === "dir" && await circles(dir, stat.realPath)) return null;
    return { name: entry.name, kind: stat.kind, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  const list = async (dir) => {
    const entries = (await io.list(dir)) || [];
    if (!entries.some((e) => e.kind === "other")) return entries;
    const shown = await Promise.all(entries.map((e) => (e.kind === "other" ? followed(dir, e) : e)));
    return shown.filter(Boolean);
  };
  return { io: { ...io, list }, outside };
}

// dirs with each place once: a directory reached through a link and as
// itself (packages/a/lexica leading to shared/lexica) is kept as itself, or
// else as the first found.
async function onePerPlace(io, cwd, dirs) {
  const realCwd = await realPath(io, cwd);
  const kept = new Map();
  for (const dir of dirs) {
    const real = await realPath(io, dir);
    const itself = real === kb.joinPath(realCwd, kb.shownPath(dir, cwd));
    if (!kept.has(real) || (itself && !kept.get(real).itself)) kept.set(real, { dir, itself });
  }
  return [...kept.values()].map((k) => k.dir).sort();
}

// The io a walk over dirs goes through: links inside the project followed
// (followLinks), then the .sdoc files that may not be read unasked left out
// (withoutBarred). { io, left, outside }. An .sdoc file among dirs is reached
// through its directory's listing, so it is not one of the places walked.
export function walkIo(io, cwd, dirs) {
  const links = followLinks(io, cwd, dirs.filter((d) => !kb.isSdocFile(d)));
  const open = withoutBarred(links.io);
  return { io: open.io, left: open.left, outside: links.outside, cost: open.cost };
}

// The lines that say what a walk left out, or "": the files that may not be
// read unasked, by why, and the links that lead outside the project.
function leftOutLine({ left, outside }) {
  const lines = [];
  const files = (set, why) => {
    if (set.size) lines.push(`(${plural(set.size, ".sdoc file")} left out: ${why(set.size === 1 ? "it" : "them")}.)`);
  };
  files(left.deny, (it) => `the permission settings deny reading ${it}`);
  files(left.ask, (it) => `the permission settings ask before reading ${it}, and a tool call that names one asks the person`);
  files(left.failed, (it) => `the permission check failed for ${it}`);
  if (outside && outside.size) {
    lines.push(`(${plural(outside.size, "symbolic link")} left out: ${outside.size === 1 ? "it leads" : "they lead"} outside the project.)`);
  }
  return lines.join("\n");
}

// --- The project ---

// The project a call works in: root, the session's project, unless the shell
// is in a git worktree of the root's repository, a helper agent's own copy of
// it (Claude Code reports the main checkout as the root inside it, seen on
// 2.1.312): then that worktree, whose files are the ones the helper reads and
// edits. A worktree is the nearest directory from the shell's up whose .git
// is a file pointing into the worktrees/ of the repository root belongs to. A
// submodule's .git file points elsewhere, and so does another repository's
// worktree: either is passed over, so a cd into one leaves the project as it
// is; so does a cd anywhere else.
export async function projectFor(io, { root, shell }) {
  if (!root) return kb.normalizePath(shell);
  const top = kb.normalizePath(root);
  if (!shell) return top;
  let dir = kb.normalizePath(shell);
  let ours;
  for (;;) {
    if (dir === top) return top;
    const git = await readText(io, kb.joinPath(dir, ".git"));
    const common = git === null ? null : worktreeCommon(dir, git);
    if (common) {
      if (ours === undefined) ours = await commonGitDir(io, root);
      if (ours && await realPath(io, common) === await realPath(io, ours)) return dir;
    }
    const parent = kb.dirName(dir);
    if (parent === dir) return top;
    dir = parent;
  }
}

// The repository a worktree's .git file (text, in dir) belongs to: the git
// directory its gitdir line names, less worktrees/<name>. Null for a .git file
// that names no worktree, as a submodule's does.
function worktreeCommon(dir, text) {
  const named = /^gitdir:\s*(.*?)\s*$/m.exec(text);
  const worktree = named && /^(.*)[\\/]worktrees[\\/][^\\/]+$/.exec(kb.joinPath(dir, named[1]));
  return worktree ? worktree[1] : null;
}

// The git directory of the repository dir lies in, a worktree's being its
// main checkout's: from dir up, the first .git, a directory or a file naming
// one. Null outside a repository.
async function commonGitDir(io, dir) {
  for (let at = kb.normalizePath(dir); ;) {
    const dotGit = kb.joinPath(at, ".git");
    const text = await readText(io, dotGit);
    if (text !== null) {
      const named = /^gitdir:\s*(.*?)\s*$/m.exec(text);
      if (named) return worktreeCommon(at, text) || kb.joinPath(at, named[1]);
    } else if (await (async () => io.exists(dotGit))().catch(() => false)) {
      return dotGit;
    }
    const parent = kb.dirName(at);
    if (parent === at) return null;
    at = parent;
  }
}

// --- The knowledge index ---

// What the project holds, { dirs, hasSdoc }: its lexica/ directories, wherever
// they are in it, and whether it has an .sdoc file at all. Both are gates. The
// index, the briefs and the research agent need a lexica/ directory; the tools
// are listed for the model with one, kept behind ToolSearch with .sdoc files
// alone, and not there with neither. With the conversation's state the project
// is walked once a session, within bounds (kb.surveyProject), and the answer
// kept whatever it is, through a compaction or a /clear too. The walk sees
// names only, so it is not narrowed by the permission settings: the files are.
// It follows links inside the project, and a directory found both through a
// link and as itself counts once.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): a lexica/ directory made in the middle of a
// session is seen by the next one, and one past the bounds is not found.
export async function projectSurvey(io, cwd, state) {
  const kept = state && state.surveys.get(cwd);
  if (kept) return kept;
  const { knowledgeDirs: found, hasSdoc, isCut } = await kb.surveyProject(cwd, followLinks(io, cwd).io.list);
  if (isCut) note(io, `the search for lexica/ stopped at ${kb.SEARCH_DIRS} folders: one further from the project's root may be missed`);
  const survey = { dirs: await onePerPlace(io, cwd, found), hasSdoc };
  if (state) state.surveys.set(cwd, survey);
  return survey;
}

// The project's lexica/ directories (projectSurvey).
export async function knowledgeDirs(io, cwd, state) {
  return (await projectSurvey(io, cwd, state)).dirs;
}

// The files of dirs, described, as { files, now }// The files of dirs, described, as { files, now }: each file's type, title,
// about and size, and the time git last saw it change (changed, in seconds),
// where git knows it; now, in seconds, only when git answered. Descriptions
// come from the cache in io.storage, unless cached is false (the cache holds
// the lexica/ directories, not any dirs a tool is given).
async function describedFiles(io, cwd, dirs, { cached = true } = {}) {
  const cache = cached ? await openDescriptions(io, cwd) : null;
  const files = await kb.listFiles(dirs, io, cache ? { cache } : {});
  if (cache) {
    const kept = await cache.save();
    note(io, `descriptions: ${cache.hits} of ${plural(files.length, "knowledge file")} from the cache, ${files.length - cache.hits} read${kept}`);
  }
  const changes = await lastChanges(io, cwd, dirs);
  if (!changes) return { files };
  const now = Math.floor(await nowMs(io) / 1000);
  return {
    files: files.map((f) => {
      const changed = changes.get(f.path);
      return changed === undefined ? f : { ...f, changed };
    }),
    now
  };
}

// The index's lines, one per file: path [type] (N lines, and how long ago it
// changed when git knows), then the file's @about whole, or with titlesOnly
// its title. A summary is never cut short: a clipped one misleads more than
// none.
function indexLines(files, cwd, titlesOnly, now) {
  return kb.formatFileList(files, { base: cwd, titles: titlesOnly, now }).split("\n").filter(Boolean);
}

// The lexica/ files and how to load them progressively, in at most maxChars
// characters; null when the project has no lexica/ directory. Every file with
// its whole summary when they fit; else every file with its title instead;
// and only when even that does not fit, as many files as do, and a count of
// the rest. state, when given, keeps the directories found (knowledgeDirs).
export async function knowledgeIndex(io, cwd, { maxChars = indexBudget(), state } = {}) {
  const dirs = await knowledgeDirs(io, cwd, state);
  if (!dirs.length) return null;
  const walk = walkIo(io, cwd, dirs);
  const { files, now } = await describedFiles(walk.io, cwd, dirs);
  const denied = leftOutLine(walk);
  const head = [
    "This project keeps its knowledge in SDOC files under lexica/ (type doc: what something is; type skill: how to do something), indexed below. The plugin's tools load it by section rather than whole:",
    "- mcp__sdoc-lexica__search finds sections by words; mcp__sdoc-lexica__outline gives a file's section ids and line ranges; mcp__sdoc-lexica__read reads sections by id; mcp__sdoc-lexica__list lists the files with their summaries.",
    `- A file over ${LARGE_FILE_LINES} lines costs a fraction as much read by section (from its outline, with mcp__sdoc-lexica__read or Read offset/limit) as read whole. For an edit, a shorter one costs little more read whole with Read, which Edit needs anyway.`,
    "The files whose summary or title matches a task hold what the project knows about it.",
    ""
  ].join("\n");
  // Room for the closing line that says what was left out, and the one that
  // says what the permission settings left out.
  const barred = walk.left.deny.size + walk.left.ask.size + walk.left.failed.size;
  const room = maxChars - head.length - 120 - (denied ? denied.length + 1 : 0);
  const size = (lines) => lines.reduce((n, line) => n + line.length + 1, 0);
  let titlesOnly = false;
  let lines = indexLines(files, cwd, false, now);
  if (size(lines) > room) {
    titlesOnly = true;
    lines = indexLines(files, cwd, true, now);
  }
  const kept = [];
  let used = 0;
  for (const line of lines) {
    if (used + line.length + 1 > room) break;
    kept.push(line);
    used += line.length + 1;
  }
  const left = lines.length - kept.length;
  if (left) kept.push(`… and ${left} more files. mcp__sdoc-lexica__list shows them all, with their summaries.`);
  else if (titlesOnly) kept.push("(Titles only: the summaries did not fit. mcp__sdoc-lexica__list shows them.)");
  if (!files.length) kept.push("(no .sdoc files yet)");
  if (denied) kept.push(denied);
  const index = head + kept.join("\n");
  const detail = (left ? `; titles only, and ${left} left out` : titlesOnly ? "; titles only" : "") +
    (barred ? `; ${plural(barred, "file")} not to be read unasked left out` : "") +
    (walk.outside.size ? `; ${plural(walk.outside.size, "symbolic link")} leading outside the project left out` : "") +
    checkCost(walk);
  note(io, `index attached to the prompt: ${plural(files.length, "knowledge file")} from ` +
    `${dirs.map((d) => kb.shownPath(d, cwd)).join(", ")} (${index.length} of ${maxChars} chars${detail})`);
  return index;
}

// The index to attach to a prompt, or null: the first prompt of a
// conversation carries it, and the first after a reset again.
// Counted as sent once built: a build that fails leaves the next prompt to
// try again.
export async function indexForPrompt(io, state, cwd, { maxChars } = {}) {
  if (state.indexSent) return null;
  const index = await knowledgeIndex(io, cwd, { maxChars, state });
  state.indexSent = true;
  if (!index) note(io, "no index: no lexica/ directory with .sdoc files in this project");
  return index;
}

// --- When each file last changed ---
//
// From git, never from a file's modification time, which a checkout or a copy
// resets: one git log over the directories, each file's time the latest
// commit that touched it. A change not committed yet shows the last commit's
// time; a file git does not track shows none, and nothing does outside a
// repository or when git is slow.

// How long git log may take, in milliseconds.
export const GIT_TIMEOUT_MS = 3000;

// Each path in the output of `git log --format=%x00%ct --name-only` with the
// time of the latest commit that names it, in seconds: a Map. The latest, not
// the first met: git lists commits newest first only by default, and a
// commit can carry an older date than its parent.
export function parseGitLog(text) {
  const times = new Map();
  for (const commit of String(text || "").split("\0")) {
    const [head, ...names] = commit.split("\n");
    const sec = Number(head);
    if (!head.trim() || !Number.isFinite(sec)) continue;
    for (const raw of names) {
      const name = unquoteGitPath(raw.replace(/\r$/, ""));
      if (name && !(times.get(name) >= sec)) times.set(name, sec);
    }
  }
  return times;
}

// A path as git prints it: as it is, or quoted with C escapes when it holds a
// quote, a backslash or a control character (core.quotePath=false leaves
// every other character alone).
function unquoteGitPath(name) {
  if (!/^".*"$/.test(name)) return name;
  const escapes = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (m, c) =>
    c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : escapes[c] || c);
}

// When each file under dirs last changed, by git: a Map from its path
// (kb.normalizePath) to seconds since the epoch, or null when there is no io.run, cwd is not in
// a repository, or git fails or takes over GIT_TIMEOUT_MS. One git log per
// call, from cwd (paths relative to it, so a cwd below the repository's root
// works); register.mjs keeps the answer a minute, so the index and a
// subagent's brief share one run.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): an edit not committed yet shows the last
// commit's time, an untracked file none, and in a shallow clone an older file
// the oldest fetched commit's.
export async function lastChanges(io, cwd, dirs) {
  if (!io.run || !dirs.length) return null;
  const argv = ["git", "-c", "core.quotePath=false", "log", "--format=%x00%ct", "--name-only", "--relative", "--",
    ...dirs.map((d) => kb.shownPath(d, cwd))];
  let answer;
  try {
    answer = await io.run(argv, { cwd, timeoutMs: GIT_TIMEOUT_MS });
  } catch (err) {
    note(io, `no ages: git log did not run (${firstLine(err && err.message) || "no reason given"})`);
    return null;
  }
  if (!answer || answer.exitCode !== 0) {
    const why = answer ? firstLine(answer.stderr) : "";
    note(io, `no ages: git log exited with ${answer ? answer.exitCode : "nothing"}${why ? ` (${why})` : ""}`);
    return null;
  }
  const changes = new Map();
  for (const [rel, sec] of parseGitLog(answer.stdout)) changes.set(kb.joinPath(cwd, rel), sec);
  note(io, `ages from git log: ${plural(changes.size, "file")}${answer.isStdoutTruncated ? " (its output was cut at 4 MiB)" : ""}`);
  return changes;
}

function firstLine(text) {
  const line = String(text || "").trim().split("\n")[0];
  return line.length > 120 ? line.slice(0, 119) + "…" : line;
}

// io.now(), else the runtime's own clock.
async function nowMs(io) {
  if (io.now) {
    try {
      const now = await io.now();
      if (Number.isFinite(now)) return now;
    } catch { /* the runtime's clock */ }
  }
  return Date.now();
}

// --- Descriptions kept between sessions ---
//
// Describing a file reads and parses it whole, every file at every index.
// With io.storage (register.mjs binds it to $.store), a build keeps what it
// described under describe:v1:<cwd> as { at, build, files: { path: { k, desc
// } } }, k being path|mtimeMs|size from the listing, so a file whose k has not
// changed is not read again. build is the plugin's (kb.BUILD): an entry an
// older parser wrote is passed over whole, and replaced. The entry is
// rewritten with only the files the build saw, which drops a deleted one, and
// left alone when nothing changed and it was written within a day. The store holds 4 MiB in all: when a
// write is refused, the describe: entry written longest ago (another
// project's, most often) goes, and the write is tried once more. A failure
// anywhere leaves the files to be read, as with no store.

// The store key's prefix: the version changes with the shape of what is kept.
export const DESCRIBE_KEY_PREFIX = "describe:v1:";

const DAY_MS = 24 * 60 * 60 * 1000;

// One build's cache: { get, set } for kb.listFiles, hits, and save(), which
// writes back what the build saw and answers what to add to the build's note.
// Null without io.storage, or when the store cannot be read.
async function openDescriptions(io, cwd) {
  if (!io.storage) return null;
  const key = DESCRIBE_KEY_PREFIX + cwd;
  let held;
  try { held = await io.storage.get(key); } catch { return null; }
  const known = new Map();
  const current = held && typeof held === "object" && held.build === kb.BUILD;
  const files = current && held.files && typeof held.files === "object" ? held.files : {};
  for (const [path, entry] of Object.entries(files)) {
    if (entry && typeof entry.k === "string" && entry.desc && typeof entry.desc.lines === "number") {
      known.set(entry.k, { path, desc: entry.desc });
    }
  }
  const seen = {};
  let hits = 0;
  let added = 0;
  return {
    get(k) {
      const found = known.get(k);
      if (!found) return undefined;
      hits++;
      seen[found.path] = { k, desc: found.desc };
      return { ...found.desc, path: found.path };
    },
    set(k, desc) {
      const { path, ...rest } = desc;
      seen[path] = { k, desc: rest };
      added++;
    },
    get hits() { return hits; },
    async save() {
      const now = await nowMs(io);
      const recent = current && Number.isFinite(held.at) && now - held.at < DAY_MS;
      if (!added && recent && Object.keys(seen).length === known.size) return "";
      const value = { at: now, build: kb.BUILD, files: seen };
      try {
        await io.storage.set(key, value);
        return "";
      } catch { /* full, most likely: make room once */ }
      try {
        const dropped = await dropOldestDescriptions(io.storage);
        if (!dropped) return "; not kept: the store refused them";
        await io.storage.set(key, value);
        return `; kept after dropping ${dropped}, the oldest`;
      } catch (err) {
        return `; not kept: ${firstLine(err && err.message) || "the store refused them"}`;
      }
    }
  };
}

// Deletes the describe: entry (of any version) written longest ago, and
// answers its key; null when the store has none.
async function dropOldestDescriptions(store) {
  let oldest = null;
  let oldestAt = Infinity;
  for (const key of await store.keys()) {
    if (!key.startsWith("describe:")) continue;
    let value;
    try { value = await store.get(key); } catch { /* the oldest, then */ }
    const at = value && Number.isFinite(value.at) ? value.at : 0;
    if (at < oldestAt) {
      oldest = key;
      oldestAt = at;
    }
  }
  if (oldest) await store.delete(oldest);
  return oldest;
}

// --- Reading ---

// The lines Claude Code's Read returns when it is given no limit.
export const READ_DEFAULT_LINES = 2000;

// Marks a file's editing guide as shown to this agent when lines first to
// last of its text hold the @editing-guide scope whole: an agent that has
// read the guide, through Read or the plugin's tools, is not given it again
// with its first edit's result. True when this marked it. doc is the file's
// parse, here and below (parseOf).
function guideShownIn(state, { filePath, doc, agentId, first, last }) {
  if (!state) return false;
  const key = seenKey(agentId, filePath);
  if (state.editAcked.has(key)) return false;
  const range = kb.signpostRange(doc, "editing-guide");
  if (!range || first > range.lineStart || last < range.lineEnd) return false;
  state.editAcked.add(key);
  return true;
}

// The reading guide and related resources of a file this agent has not met
// yet in the conversation, as { text, what }, or null when it has, or the
// file has neither. The file counts as met from now on, however it was
// opened: Read, or the outline, read and guides tools.
function firstMeeting(state, { filePath, doc, agentId, cwd }) {
  const key = seenKey(agentId, filePath);
  if (state.readSeen.has(key)) return null;
  state.readSeen.add(key);
  const g = kb.guidesText(doc);
  const guides = kb.formatReadingGuides(filePath, g, { base: cwd });
  if (!guides) return null;
  const what = "its " + [g.readingGuide ? "reading guide" : null, g.relatedResources ? "related resources" : null].filter(Boolean).join(" and ");
  return { text: `${kb.shownPath(filePath, cwd)} has signposts for whoever reads it.\n\n${guides}`, what };
}

// What to add after a Read of an .sdoc file, or null: on the first Read of
// the file by this agent, its reading guide and related resources; and, when
// a large file was read whole, its outline, once. Lines that held the
// editing guide count as showing it (guideShownIn). The file is not read again
// once there is nothing left to show of it, nor parsed again while its text is
// the one last parsed.
export async function afterRead(io, state, { filePath, offset, limit, agentId, cwd }) {
  const shown = kb.shownPath(filePath, cwd);
  const key = seenKey(agentId, filePath);
  const wasWhole = offset === undefined && limit === undefined;
  const who = agentId ? ` (agent ${agentId})` : "";
  const seen = "nothing added (already shown in this conversation)";
  if (state.readSeen.has(key) && state.editAcked.has(key) && (!wasWhole || state.nudged.has(key))) {
    note(io, `Read ${shown}${who}: ${seen}`);
    return null;
  }
  const text = await readText(io, filePath);
  if (text === null) {
    note(io, `Read ${shown}: could not read it, nothing added`);
    return null;
  }
  const doc = parseOf(state, filePath, text);
  const firstRead = !state.readSeen.has(key);
  const added = [];
  const parts = [];
  const signposts = firstMeeting(state, { filePath, doc, agentId, cwd });
  if (signposts) {
    parts.push(signposts.text);
    added.push(signposts.what);
  }
  const lineCount = text.split("\n").length;
  if (lineCount > LARGE_FILE_LINES && wasWhole && !state.nudged.has(key)) {
    state.nudged.add(key);
    const outline = kb.formatOutline(kb.outlineText(doc, filePath), { base: cwd, maxDepth: 1, previews: false });
    const ways = hasTools(state) ? "mcp__sdoc-lexica__read reads sections by id, and Read with offset/limit a range of lines"
      : "Read with offset/limit reads a range of lines";
    parts.push(`${shown} has ${lineCount} lines and was read whole. Its outline, below, gives each section's id and lines: ` +
      `${ways}, for a fraction of the whole.\n\n${outline}`);
    added.push(`its outline (${lineCount} lines read whole)`);
  }
  const first = Math.max(1, Number(offset) || 1);
  const last = limit === undefined ? first + READ_DEFAULT_LINES - 1 : first + Number(limit) - 1;
  const guideRead = guideShownIn(state, { filePath, doc, agentId, first, last })
    ? "; its editing guide was in the lines read, so its first edit is not given it again" : "";
  note(io, `Read ${shown}${who}: ` + (added.length ? `added ${added.join(" and ")}`
    : firstRead ? "nothing added (no reading guide or related resources)" : seen) + guideRead);
  return parts.length ? parts.join("\n\n") : null;
}

// --- Mentions ---
//
// @file.sdoc#id in a prompt attaches the section the id names rather than the
// whole file, and typing the # offers the file's ids. The engine reads lines
// itself (#L10-20); an id is turned into the lines it names. Only files inside
// the project, as written and through links.

// The most section ids offered for one token.
export const MAX_SUGGESTIONS = 15;

// Whether filePath lies inside the project, as written and where it leads.
export async function insideProject(io, filePath, cwd) {
  const roots = [cwd, await realPath(io, cwd)];
  if (!roots.some((root) => kb.isInside(root, filePath))) return false;
  const real = await realPath(io, filePath);
  return roots.some((root) => kb.isInside(root, real));
}

// The ids a file answers to, from its outline: what read, backlinks and a
// mention list when one is missing.
function sectionIdsOf(outline) {
  return (outline.id ? ["@" + outline.id + " (the whole file)"] : [])
    .concat(outline.sections.map((s) => s.id ? "@" + s.id : s.derivedId));
}

// The lines an id names in text, as the engine's read takes them: { offset,
// limit } for a section, by its @id or its title slug; null for the
// document's own id, which names the whole file; { unknown: true, ids } when
// no section has it, ids being those the file has.
export function mentionRange(text, fragment) {
  const section = kb.readSectionText(text, fragment);
  if (section && section.whole) return null;
  if (section) return { offset: section.lineStart, limit: section.lineEnd - section.lineStart + 1 };
  return { unknown: true, ids: sectionIdsOf(kb.outlineText(text, "")) };
}

// What a mention of filePath#fragment reads: { offset, limit } for a section;
// {} for the whole file, with missing (what to tell the model) when the file
// has no such id; null when the file cannot be read, left to the engine.
export async function mentionRead(io, { filePath, fragment, cwd }) {
  const shown = kb.shownPath(filePath, cwd);
  const text = await readText(io, filePath);
  if (text === null) {
    note(io, `mention ${shown}#${fragment}: could not read it, left to the engine`);
    return null;
  }
  const range = mentionRange(text, fragment);
  if (!range) {
    note(io, `mention ${shown}#${fragment}: the document's own id, attached whole`);
    return {};
  }
  if (range.unknown) {
    note(io, `mention ${shown}#${fragment}: no such section, attached whole with its ids`);
    return { missing: unknownIdMessage(fragment, shown, range.ids) };
  }
  note(io, `mention ${shown}#${fragment}: attached L${range.offset}-${range.offset + range.limit - 1} only`);
  return range;
}

// The rows offered for a token ending in #prefix: the sections whose id
// starts with prefix, then those whose id or title holds it, in document
// order, at most MAX_SUGGESTIONS. base is the token's file part, @ included:
// taking a row writes base#id.
export function sectionSuggestions(outline, prefix, base) {
  const wanted = String(prefix || "").toLowerCase();
  const rows = outline.sections.map((s) => ({ id: s.id || s.derivedId, s })).filter((r) => r.id);
  const starts = rows.filter((r) => r.id.toLowerCase().startsWith(wanted));
  const holds = rows.filter((r) => !r.id.toLowerCase().startsWith(wanted) &&
    (r.id.toLowerCase().includes(wanted) || String(r.s.title || "").toLowerCase().includes(wanted)));
  return starts.concat(holds).slice(0, MAX_SUGGESTIONS).map(({ id, s }) => ({
    text: `${base}#${id}`,
    label: `#${id}`,
    description: `L${s.lineStart}-${s.lineEnd} ${s.title}`
  }));
}

// The section ids to offer for a prompt token such as @lexica/spec.sdoc#com,
// the file resolved from cwd and inside the project only; [] otherwise.
// cache, an object kept between calls, holds the last file's outline, so a
// keystroke parses nothing while the file is unchanged.
export async function mentionSuggestions(io, { token, cwd, cache }) {
  const m = /^(@[^\s#]+\.sdoc)#([\w-]*)$/i.exec(String(token));
  if (!m) return [];
  const filePath = kb.joinPath(cwd, m[1].slice(1));
  if (!await insideProject(io, filePath, cwd) || await readBarred(io, filePath)) return [];
  const text = await readText(io, filePath);
  if (text === null) return [];
  let outline;
  if (cache && cache.path === filePath && cache.text === text) outline = cache.outline;
  else {
    outline = kb.outlineText(text, filePath);
    if (cache) Object.assign(cache, { path: filePath, text, outline });
  }
  const rows = sectionSuggestions(outline, m[2], m[1]);
  note(io, `autocomplete ${kb.shownPath(filePath, cwd)}#${m[2]}: ${plural(rows.length, "section")} offered`, { quiet: true });
  return rows;
}

// --- Editing ---

// Whether a linked file exists, trying the href as written and percent-decoded,
// as src/href-path.js does for build-doc --check. Only a path inside the
// project (one of roots) is looked at: the plugin reads nothing outside it
// unasked, not even whether a file is there, so a link that leaves the project
// is taken as it stands and never reported broken, as a web link is not.
async function hrefExists(io, docDir, href, roots) {
  const candidates = kb.hrefPaths(docDir, href);
  const inside = roots ? candidates.filter((p) => roots.some((root) => kb.isInside(root, p))) : candidates;
  if (!inside.length) return true;
  for (const candidate of inside) {
    try {
      if (await io.exists(candidate)) return true;
    } catch { /* unreachable: not there */ }
  }
  return false;
}

// The findings for a file, doc being its parse; cwd is the project, which
// bounds the links looked at (hrefExists). Without one, every link is. The
// linked files are looked for every time, even for a parse checked before: one
// may have gone since.
async function findingsOf(io, filePath, doc, cwd) {
  const docDir = kb.dirName(filePath);
  const roots = cwd ? [cwd, await realPath(io, cwd)] : null;
  return kb.checkTextAsync(doc, { resolveFilePath: (href) => hrefExists(io, docDir, href, roots) });
}

// What identifies a finding across an edit. Line numbers move when lines are
// added above, so they are left out, in the message too ("opened at line
// 12"); any other number is part of what the finding is about (@req-1 is not
// @req-2).
function fingerprint(finding) {
  return finding.type + "\n" + String(finding.message).replace(/\blines? \d+(-\d+)?/gi, "line #").replace(/\bL\d+(-\d+)?\b/g, "L#");
}

// The most an editing guide's linked sections add to it, in characters.
export const LINKED_GUIDE_CHARS = 6000;

// Where a path leads through links, when the io can tell; else the path.
async function realPath(io, path) {
  if (!io.realPath) return path;
  try { return kb.normalizePath((await io.realPath(path)) || path); } catch { return path; }
}

// The sections an editing guide links to ([text](file.sdoc#id), or #id in
// the same file), whole: a guide that only points elsewhere is followed less
// often than one that is read. At most LINKED_GUIDE_CHARS in all; a section
// that does not fit is named with its range instead, never cut. Only .sdoc
// files inside the project are followed, as written and through links, and
// none that may not be read unasked (readBarred).
// { text, count }, text "" when the guide links to no section.
export async function linkedSections(io, filePath, guide, cwd, state) {
  const parts = [];
  const pointers = [];
  const seen = new Set();
  let room = LINKED_GUIDE_CHARS;
  const roots = [cwd, await realPath(io, cwd)];
  // The first of a link's candidate paths (as written, then decoded) that is
  // an .sdoc file inside the project, through links too, and can be read.
  async function readable(paths) {
    for (const target of paths) {
      if (!kb.isSdocFile(target) || !kb.isInside(cwd, target)) continue;
      const real = await realPath(io, target);
      if (!roots.some((root) => kb.isInside(root, real)) || await readBarred(io, target)) continue;
      const text = await readText(io, target);
      if (text !== null) return { target, doc: parseOf(state, target, text) };
    }
    return null;
  }
  for (const [, href] of String(guide).matchAll(/\]\(([^)\s]+)\)/g)) {
    const to = kb.linkTargets(href, filePath);
    if (!to || !to.fragment) continue;
    const fragment = to.fragment;
    const found = await readable(to.paths);
    if (!found || seen.has(found.target + "#" + fragment)) continue;
    const { target, doc } = found;
    seen.add(target + "#" + fragment);
    const section = kb.readSectionText(doc, fragment, { text: true });
    if (!section) continue;
    const shown = kb.formatSection(target, section, { base: cwd });
    if (shown.length <= room) {
      parts.push(shown);
      room -= shown.length;
    } else {
      pointers.push(`- ${kb.shownPath(target, cwd)} @${section.id || fragment} (L${section.lineStart}-${section.lineEnd}): ` +
        "too long to include, so not shown here; " + (hasTools(state) ? "mcp__sdoc-lexica__read reads it." : "Read with offset and limit reads those lines."));
    }
  }
  const count = parts.length + pointers.length;
  if (!count) return { text: "", count: 0 };
  return { text: "The sections the guide links to:\n\n" + parts.concat(pointers.length ? [pointers.join("\n")] : []).join("\n\n"), count };
}

// The editing guide of a file, doc being its parse, with the sections it links
// to: { text, what }, or null when the file has none.
async function editingGuideOf(io, filePath, doc, cwd, state) {
  const guide = kb.guidesText(doc).editingGuide;
  if (!guide) return null;
  const linked = await linkedSections(io, filePath, guide, cwd, state);
  return {
    text: `Editing guide:\n${guide}${linked.text ? "\n\n" + linked.text : ""}`,
    what: "its editing guide" + (linked.count ? ` and ${plural(linked.count, "linked section")}` : "")
  };
}

// Before an edit of an .sdoc file: { snapshot, guide }. snapshot is the
// file's findings now, so afterEdit reports only what the edit added; null
// for a file that may not be read unasked (readBarred), which is left alone. guide
// is its editing guide (editingGuideOf) when this agent has not been shown it
// yet, for afterEdit to attach to the edit's result, else null. The edit is
// never refused: the guide comes after it, as after a change through Bash.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): so the guide is never enforced. A model that
// does not go back to its edit leaves what the guide would have changed;
// refusing the first edit once cost a round trip on every rename in the evals.
export async function beforeEdit(io, state, { filePath, agentId, cwd }) {
  const barred = await readBarred(io, filePath);
  if (barred) {
    note(io, `Edit ${kb.shownPath(filePath, cwd)}: not read, ${BARRED[barred]}`);
    return { snapshot: null, guide: null };
  }
  const text = await readText(io, filePath);
  if (text === null) return { snapshot: [], guide: null };
  const doc = parseOf(state, filePath, text);
  const guide = state.editAcked.has(seenKey(agentId, filePath)) ? null : await editingGuideOf(io, filePath, doc, cwd, state);
  return { snapshot: await findingsOf(io, filePath, doc, cwd), guide };
}

// What a change did to a file's findings: added, those that snapshot did not
// have, a finding counted as often as it occurs; cleared, how many of
// snapshot's are gone; total, how many the file, parsed as doc, has.
async function findingsChange(io, filePath, doc, snapshot, cwd) {
  const now = await findingsOf(io, filePath, doc, cwd);
  const before = new Map();
  for (const f of snapshot || []) before.set(fingerprint(f), (before.get(fingerprint(f)) || 0) + 1);
  const added = now.filter((f) => {
    const left = before.get(fingerprint(f)) || 0;
    if (left) before.set(fingerprint(f), left - 1);
    return !left;
  });
  return { added, cleared: (snapshot || []).length - (now.length - added.length), total: now.length };
}

function findingsReport(filePath, added, cwd, by) {
  const errors = added.filter((f) => f.severity !== "warning").length;
  const advice = !errors ? ""
    : errors === 1 ? " The error leaves the file failing its check until it is fixed; the edit that fixes it says so."
    : " The errors leave the file failing its check until they are fixed; the edit that fixes them says so.";
  return `${by} added ${plural(added.length, "finding")} to ${kb.shownPath(filePath, cwd)}.${advice}\n` +
    kb.formatFindings(filePath, added, { base: cwd });
}

// After an edit that ran: the editing guide beforeEdit found, when this
// agent has still not been shown it (two edits sent at once attach it once;
// it then counts as shown), and the findings the edit added (parse errors,
// signposts, references, citations), or when it added none, that the file was
// checked (checkedLine). null only when the file could not be read.
export async function afterEdit(io, { filePath, snapshot, cwd, guide = null, state, agentId }) {
  if (snapshot === null) return null;
  const text = await readText(io, filePath);
  if (text === null) return null;
  const shown = kb.shownPath(filePath, cwd);
  const parts = [];
  const key = seenKey(agentId, filePath);
  const withGuide = Boolean(guide && state && !state.editAcked.has(key));
  if (withGuide) {
    state.editAcked.add(key);
    parts.push(`This edit changed ${shown}, which has an editing guide that was not shown before the change: ` +
      `the change has not been checked against it.\n\n${guide.text}`);
  }
  const change = await findingsChange(io, filePath, parseOf(state, filePath, text), snapshot, cwd);
  parts.push(change.added.length ? findingsReport(filePath, change.added, cwd, "The edit") : checkedLine(shown, "edit", change, state));
  note(io, `Edit ${shown}${agentId ? ` (agent ${agentId})` : ""}: checked, ` + changeNote(change) +
    (withGuide ? `; added ${guide.what}, after the edit` : ""));
  return parts.join("\n\n");
}

// The line a change that added no finding gets: that the file was checked,
// what the change cleared, and whether any finding is left, which is what the
// check tool would answer. Without it, a model whose earlier edit was reported
// broken called check to learn whether the next one had mended it; with the
// line but not the tool named, it still did. Where there is no such tool, the
// line names none.
function checkedLine(shown, by, { cleared, total }, state) {
  const fixed = cleared ? `, which cleared ${plural(cleared, "finding")}` : "";
  const left = total ? `no new findings, ${plural(total, "finding")} left`
    : (cleared ? "no findings left" : "no findings") + (hasTools(state) ? ", as mcp__sdoc-lexica__check would answer" : "");
  return `${shown} checked after the ${by}${fixed}: ${left}.`;
}

function changeNote({ added, cleared }) {
  return added.length ? `reported ${plural(added.length, "new finding")}`
    : `no new findings${cleared ? `, cleared ${plural(cleared, "finding")}` : ""}`;
}

// --- Changes made through Bash ---
//
// sed -i, a script or a redirect changes a file without Edit, so without the
// hooks above. A command that names .sdoc files has them read and checked
// before it runs, and read again after; a file it changed gets what an edit
// would: the editing guide, after the fact here, and the findings the change
// added. A file the command changes without naming it goes unseen.

// The most files one command is watched for.
export const MAX_BASH_FILES = 20;

// The words of a shell command, roughly as the shell splits them: quotes and
// backslashes taken off ({ text, joined }, joined when a quote or a backslash
// kept a blank inside it), and each of ; & | ( ) < > and a line break on its
// own ({ op }). Enough to tell which words a path may be and where a cd
// stands; nothing is expanded.
function shellWords(command) {
  const s = String(command);
  const words = [];
  let text = null;
  let joined = false;
  const end = () => {
    if (text !== null) words.push({ text, joined });
    text = null;
    joined = false;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const close = s.indexOf("'", i + 1);
      const stop = close < 0 ? s.length : close;
      text = (text || "") + s.slice(i + 1, stop);
      joined = true;
      i = stop;
    } else if (c === "\"") {
      let j = i + 1;
      let part = "";
      while (j < s.length && s[j] !== "\"") {
        if (s[j] === "\\" && "\"\\$`".includes(s[j + 1])) j++;
        part += s[j++] || "";
      }
      text = (text || "") + part;
      joined = true;
      i = j;
    } else if (c === "\\" && i + 1 < s.length) {
      text = (text || "") + (s[i + 1] === "\n" ? "" : s[i + 1]);
      joined = true;
      i++;
    } else if (c === "\n" || ";&|()<>".includes(c)) {
      end();
      words.push({ op: c === "\n" ? ";" : c });
    } else if (/\s/.test(c)) {
      end();
    } else {
      text = (text || "") + c;
    }
  }
  end();
  return words;
}

// The .sdoc files a shell command names, as absolute paths: each word ending
// in .sdoc, or holding one (--file=a.sdoc, a script's "a.sdoc"), globs and ~
// left out, resolved from cwd, or from the directory a cd before it moved to
// (in a subshell, only until it closes). A cd to a directory not written out
// (cd, cd -, cd ~, cd $DIR) leaves the paths resolved from where they were.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): a file the command changes without naming
// it (a glob, a find) is not among them, so goes unseen; nor is any past the
// first MAX_BASH_FILES.
export function sdocPathsIn(command, cwd) {
  let base = cwd;
  const outer = [];
  const paths = new Set();
  const words = shellWords(command);
  for (let i = 0; i < words.length && paths.size < MAX_BASH_FILES; i++) {
    const word = words[i];
    if (word.op === "(") outer.push(base);
    if (word.op === ")" && outer.length) base = outer.pop();
    if (word.op) continue;
    const before = words[i - 1];
    const starts = !before || (before.op && before.op !== "<" && before.op !== ">");
    if (starts && word.text === "cd" && !word.joined) {
      const to = words[i + 1];
      if (to && !to.op && to.text && !/^[~$-]/.test(to.text)) {
        base = kb.joinPath(base, to.text);
        i++;
      }
      continue;
    }
    const tokens = word.joined && /\s/.test(word.text) && /\.sdoc$/i.test(word.text)
      ? [word.text]
      : [...word.text.matchAll(/[^\s'"`;|&<>(){}=,]+\.sdoc(?![\w-]|\.\w)/gi)].map((m) => m[0]);
    for (const token of tokens) {
      if (/[*?[\]]/.test(token) || token.startsWith("~")) continue;
      paths.add(kb.joinPath(base, token));
      if (paths.size === MAX_BASH_FILES) break;
    }
  }
  return [...paths];
}

// Before a command: each .sdoc file it names, resolved from shellCwd (the
// shell's directory, which a cd moves) or else cwd, as { text, findings }, text
// null (and no findings) for one that does not exist yet. The findings are
// taken now, as an edit's are, since the command may change what they depend
// on: an rm makes a link to the file it removes broken before as after. A
// file that may not be read unasked (readBarred) is not watched. An empty map
// when it names none. state, when given, keeps the parses. The debug log says how long that took, as a command
// that only reads the files (cat, grep) pays it too.
export async function beforeBash(io, { command, cwd, shellCwd, state }) {
  const snapshot = new Map();
  const start = await nowMs(io);
  for (const filePath of sdocPathsIn(command, shellCwd || cwd)) {
    if (await readBarred(io, filePath)) continue;
    const text = await readText(io, filePath);
    snapshot.set(filePath, { text, findings: text === null ? [] : await findingsOf(io, filePath, parseOf(state, filePath, text), cwd) });
  }
  if (snapshot.size) {
    note(io, `Bash: ${plural(snapshot.size, ".sdoc file")} read and checked before the command, in ${Math.round(await nowMs(io) - start)} ms`, { quiet: true });
  }
  return snapshot;
}

// After a command: for each named file it changed, the editing guide if this
// agent has not been shown it, and the findings the change added, or that it
// was checked, as after an edit; null when it changed none.
export async function afterBash(io, state, { snapshot, agentId, cwd }) {
  const parts = [];
  let changed = 0;
  for (const [filePath, { text: before, findings }] of snapshot) {
    const after = await readText(io, filePath);
    if (after === null || after === before) continue;
    changed++;
    const shown = kb.shownPath(filePath, cwd);
    const key = seenKey(agentId, filePath);
    const added = [];
    if (!state.editAcked.has(key)) {
      state.editAcked.add(key);
      const guide = await editingGuideOf(io, filePath, parseOf(state, filePath, before === null ? after : before), cwd, state);
      if (guide) {
        parts.push(`This command changed ${shown}, which has an editing guide that was not shown before the change: ` +
          `the change has not been checked against it.\n\n${guide.text}`);
        added.push(guide.what + ", after the change");
      }
    }
    // A file the command made from another it names (mv, cp, git mv) is
    // compared with that one: what the text had already is not the command's.
    const source = before === null ? [...snapshot.values()].find((s) => s.text !== null && s.text === after) : null;
    const change = await findingsChange(io, filePath, parseOf(state, filePath, after), source ? source.findings : findings, cwd);
    parts.push(change.added.length ? findingsReport(filePath, change.added, cwd, "The command") : checkedLine(shown, "command", change, state));
    added.push(changeNote(change));
    note(io, `Bash changed ${shown}${agentId ? ` (agent ${agentId})` : ""}: ${added.join("; ")}`);
  }
  if (snapshot.size && !changed) {
    note(io, `Bash named ${plural(snapshot.size, ".sdoc file")} and changed none`, { quiet: true });
  }
  return parts.length ? parts.join("\n\n") : null;
}

// --- Subagents ---
//
// A subagent starts with none of the conversation, so without the index its
// first prompt carried: its own prompt gets a shorter one. A fork has the
// conversation already, a resumed agent its own, and a workflow agent's
// prompt is its script's, so none of those is briefed.

// The most a brief adds to a subagent's prompt, in characters.
export const SUBAGENT_BRIEF_CHARS = 3000;

export const SUBAGENT_LEAD = "Added by the sdoc-lexica plugin, as context rather than part of the task: an index of the project's knowledge files.";

// Whether a spawn (agent.spawn's input) starts an agent with nothing of the
// conversation.
export function shouldBrief(e) {
  return Boolean(e) && !e.fork && !e.resume && !e.workflow;
}

// The brief for a subagent: the lead line and the knowledge index, in at most
// SUBAGENT_BRIEF_CHARS (titles only when the summaries do not fit); null when
// the project has no lexica/ directory. who names the agent in the note;
// state, the conversation's, keeps the directories found.
//
// Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): a helper agent in its own worktree is
// briefed from the main checkout (cwd): the worktree is made after the
// brief, and nothing says there will be one.
export async function subagentBriefing(io, cwd, { who = "subagent", state } = {}) {
  const said = [];
  const quiet = { ...io, log: (text) => said.push(text) };
  const index = await knowledgeIndex(quiet, cwd, { maxChars: SUBAGENT_BRIEF_CHARS - SUBAGENT_LEAD.length - 1, state });
  if (!index) {
    note(io, `${who}: not briefed, no lexica/ directory in this project`);
    return null;
  }
  for (const text of said) note(io, `${who}: ${text}`);
  return SUBAGENT_LEAD + "\n" + index;
}

// The research agent (sdoc-lexica:research): answers a question from the
// lexica/ files with citations, read-only. toolNames are the plugin's tools
// as registered (mcp__<plugin>__<name>); the prompt names them that way.
export function researchAgentSpec(toolNames) {
  const names = [...toolNames];
  const named = (short) => names.find((n) => n === short || n.endsWith("__" + short)) || `the ${short} tool`;
  const prompt = [
    "You answer questions about a project from its knowledge: the SDOC (.sdoc) files under its lexica/ directories (specifications, requirements, decisions, how-to skills). You are read-only: you change no file.",
    "",
    "How to look:",
    `1. Search first: ${named("search")} finds the sections that hold the question's key words. ${named("list")} lists the files with their summaries when the words are unclear.`,
    `2. Outline a file before reading from it: ${named("outline")} gives each section's @id and line range.`,
    `3. Read only the sections you need: ${named("read")} with their ids, or Read with offset and limit from the outline's ranges. Never read a large file whole.`,
    "4. Follow a link or an @id reference to another section when the answer depends on it. Grep and Glob find what those tools do not, such as the code a file names.",
    "",
    "How to answer:",
    "- At most 200 words, the answer first.",
    "- After each claim, cite where it comes from as path @id (Lx-y), the path relative to the project: lexica/specification.sdoc @blocks (L120-164).",
    "- Give exact values (numbers, names, defaults) as the file writes them.",
    "- Say plainly what the knowledge does not cover, or where its files disagree, rather than filling the gap from general knowledge."
  ].join("\n");
  return {
    name: "research",
    description: "Answers questions from the project's lexica/ knowledge (SDOC specifications, requirements, decisions and how-to skills) in at most 200 words, citing the file, section id and lines of each claim. Use for a question whose answer may be spread over several files, or whose place you do not know, so that what it reads stays out of the conversation. Not for a question you already know where to look for (from the index, a search or the conversation) and expect to find in one place: reading that section yourself is faster and cheaper than an agent that starts with none of your context. Read-only.",
    prompt,
    tools: [...names, "Read", "Grep", "Glob"]
  };
}

// --- Tools ---

const FILE = { type: "string", description: "Path of an .sdoc file, absolute or relative to the project." };
const PATHS = { type: "array", items: { type: "string" }, description: "Directories or .sdoc files to look in, absolute or relative to the project. Default: every lexica/ directory." };

// What search's read: true adds after the list: at most this many sections,
// in at most this many characters.
export const SEARCH_READ_CHARS = 6000;
export const SEARCH_READ_SECTIONS = 5;

// The most files one outline call outlines.
export const OUTLINE_MAX_FILES = 20;

// The tools the model calls, as mcp__sdoc-lexica__<name>. All read-only. A
// parameter naming a file is file_path (file_paths for several), as Read's and
// Edit's is: models carried a parameter named file over to Read and Edit, and
// each such call failed.
export const TOOLS = [
  {
    name: "list",
    description: "List SDOC knowledge files: one line per .sdoc file with its type, size and @about summary. With no paths, every lexica/ directory of the project. Start here to choose which file to open.",
    inputSchema: { type: "object", properties: { paths: PATHS, detail: { type: "string", enum: ["summaries", "titles"], description: "summaries (the default): each file's @about, whole. titles: each file's title instead, for a shorter answer." } } }
  },
  {
    name: "outline",
    description: "Outline an .sdoc file: each section's @id, title, line range and first words, and which signposts the file has. Use it before reading a large file, then read only the sections you need. " +
      `file_paths outlines several at once (up to ${OUTLINE_MAX_FILES}); depth: 1 shows the top-level sections only, 2 their children too; previews: false leaves out the first words.`,
    inputSchema: {
      type: "object",
      properties: {
        file_path: FILE,
        file_paths: { type: "array", items: FILE, description: `Several files at once, up to ${OUTLINE_MAX_FILES}, in place of file_path or beside it.` },
        depth: { type: "integer", minimum: 1, description: "How many levels of sections to show: 1 is the top-level sections only. Default: all." },
        previews: { type: "boolean", description: "false leaves out each section's first words. Default: true." }
      }
    }
  },
  {
    name: "read",
    description: "Read sections of an .sdoc file by id: the @id, or for a heading without one the slug outline shows in parentheses; the file's own id reads it whole. " +
      `A file over ${LARGE_FILE_LINES} lines answers with its outline instead, and a section over ${LARGE_FILE_LINES} lines with sections inside it with its opening and their outline. ` +
      "Returns each section's source with line numbers; text: true returns plain text instead. To change a section, Read its lines first (offset and limit from its range): Edit refuses a file that Read has not opened.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: FILE,
        ids: { type: "array", items: { type: "string" }, description: "Section ids, from outline." },
        text: { type: "boolean", description: "Plain text instead of source." }
      },
      required: ["file_path", "ids"]
    }
  },
  {
    name: "search",
    description: "Search SDOC files for the sections that hold every word of the query, ignoring case; when none holds them all, the sections that hold the most, each line saying which words it lacks. Best matches first (rare words, a word in the title and a short section count for more), each with file:line, section id and a snippet. " +
      `read: true also returns the best sections whole, up to ${SEARCH_READ_SECTIONS} within ${SEARCH_READ_CHARS} characters, so one call can answer a question. With no paths, every lexica/ directory of the project.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        paths: PATHS,
        read: { type: "boolean", description: "Also return the best sections' source, with line numbers, after the list." }
      },
      required: ["query"]
    }
  },
  {
    name: "guides",
    description: "The signposts of an .sdoc file: its @about, reading guide, related resources and editing guide.",
    inputSchema: { type: "object", properties: { file_path: FILE }, required: ["file_path"] }
  },
  {
    name: "check",
    description: "Check .sdoc files for parse errors and signpost, reference and citation problems, with line numbers: the findings build-doc --check reports, except that a link leaving the project is not checked.",
    inputSchema: { type: "object", properties: { file_paths: { type: "array", items: FILE } }, required: ["file_paths"] }
  },
  {
    name: "backlinks",
    description: "Find what links to an .sdoc file or to one of its sections: the links in other files ([text](file.sdoc#id)) and, for a section, the @id references and #id links in the file itself, each with file:line and the section it sits in. A link by @id or by title slug counts alike. Use it before renaming, moving or removing a section or a file, to find the links to change; exact: true gives what a rename changes, with the text of each line. With no paths, every lexica/ directory of the project; the file itself is always searched.",
    inputSchema: {
      type: "object",
      properties: {
        file_path: { type: "string", description: "Path of an .sdoc file, absolute or relative to the project; file.sdoc#id names a section." },
        id: { type: "string", description: "A section's id, as outline shows it. Without one, the links to the file as a whole." },
        exact: { type: "boolean", description: "Only what renaming the id would change: the line that gives it, then each reference to it with the text of its line, those to sections inside it left out. Default: false." },
        paths: PATHS
      },
      required: ["file_path"]
    }
  }
];

const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

function asList(value) {
  if (value === undefined || value === null || value === "") return [];
  return (Array.isArray(value) ? value : String(value).split(",")).map((v) => String(v).trim()).filter(Boolean);
}

// The paths a tool call names, resolved against cwd.
export function toolPaths(name, input, cwd) {
  const resolve = (p) => kb.joinPath(cwd, p);
  if (name === "list" || name === "search") return asList(input.paths).map(resolve);
  if (name === "check") return asList(input.file_paths).map(resolve);
  if (name === "outline") return (input.file_path ? [String(input.file_path)] : []).concat(asList(input.file_paths)).map(resolve);
  if (name === "backlinks") return (input.file_path ? [fileAndId(input.file_path).file] : []).concat(asList(input.paths)).map(resolve);
  return input.file_path ? [resolve(String(input.file_path))] : [];
}

// True when every path the call names lies under one of roots, as written.
// register.mjs also checks where each path leads, through links.
export function isWithin(name, input, cwd, roots) {
  return TOOL_NAMES.has(name) && toolPaths(name, input, cwd).every((p) => roots.some((r) => kb.isInside(r, p)));
}

// A path that may name a section after it: "a.sdoc#intro" → { file: "a.sdoc",
// id: "intro" }. A # anywhere but after .sdoc is part of the path.
function fileAndId(value) {
  const named = /^(.*\.sdoc)#([^/\\]*)$/i.exec(String(value));
  return named ? { file: named[1], id: named[2] || undefined } : { file: String(value), id: undefined };
}

// What read, backlinks and a mention answer for an id the file does not
// have: the ids it does have.
function unknownIdMessage(id, file, ids) {
  return `No section "${id}" in ${file}. Its ids: ${ids.join(", ")}.`;
}

// The sections a search found, whole and in rank order, for read: true: at
// most SEARCH_READ_SECTIONS of them in SEARCH_READ_CHARS. One that does not
// fit is named with its range instead, never cut; a hit inside a section
// already shown is passed over; an @about hit shows the summary. "" when
// there is nothing to show. A signpost is in no section, so no hit shows an
// editing guide.
async function searchReads(io, hits, cwd) {
  const parts = [];
  const pointers = [];
  const shown = [];
  const texts = new Map();
  let room = SEARCH_READ_CHARS;
  for (const hit of hits) {
    if (parts.length + pointers.length >= SEARCH_READ_SECTIONS) break;
    if (shown.some((s) => s.path === hit.path && hit.lineStart >= s.lineStart && hit.lineEnd <= s.lineEnd)) continue;
    let section;
    if (hit.about !== undefined) {
      section = { title: hit.title, lineStart: hit.lineStart, lineEnd: hit.lineEnd, content: hit.about };
    } else {
      if (!texts.has(hit.path)) texts.set(hit.path, await readText(io, hit.path));
      const text = texts.get(hit.path);
      if (text === null) continue;
      section = { title: hit.title, lineStart: hit.lineStart, lineEnd: hit.lineEnd, source: text.split("\n").slice(hit.lineStart - 1, hit.lineEnd).join("\n") };
    }
    const block = kb.formatSection(hit.path, section, { base: cwd });
    if (block.length <= room) {
      parts.push(block);
      room -= block.length;
      shown.push(hit);
    } else {
      // Text outside any section goes by its lines: its id is the whole file's.
      const named = hit.outside ? "" : hit.id ? "@" + hit.id : hit.derivedId ? "(" + hit.derivedId + ")" : "";
      pointers.push(`- ${kb.shownPath(hit.path, cwd)} ${named ? named + " " : ""}(L${hit.lineStart}-${hit.lineEnd}): ` +
        `not included, ${block.length} chars with ${room} of ${SEARCH_READ_CHARS} left; ` +
        `${named ? "mcp__sdoc-lexica__read reads it" : "Read with offset and limit reads those lines"}.`);
    }
  }
  return parts.concat(pointers.length ? [pointers.join("\n")] : []).join("\n\n");
}

// A section of more than LARGE_FILE_LINES lines with sections inside it is
// answered as a large file is: { text, opening }, its opening (the lines before
// the first section inside it) then the outline of those inside it. null for
// any other section, which is read whole: one with nothing inside it has
// nothing smaller to point to. o is the file's outline (kb.outlineText).
function largeSection(filePath, text, section, o, base) {
  const span = section.lineEnd - section.lineStart + 1;
  if (span <= LARGE_FILE_LINES) return null;
  const inside = o.sections.filter((s) => s.lineStart > section.lineStart && s.lineEnd <= section.lineEnd);
  if (!inside.length) return null;
  const own = o.sections.find((s) => s.lineStart === section.lineStart);
  const opening = {
    title: section.title, lineStart: section.lineStart, lineEnd: inside[0].lineStart - 1,
    source: text.split("\n").slice(section.lineStart - 1, inside[0].lineStart - 1).join("\n")
  };
  const named = section.id ? "@" + section.id : `"${section.title}"`;
  return {
    opening,
    text: `${named} has ${span} lines, so here is its opening and the sections inside it rather than the whole. ` +
      `Read the ones you need by id.\n\n${kb.formatSection(filePath, opening, { base })}\n\n` +
      kb.formatSectionLines(inside, { fromDepth: own ? own.depth + 1 : 0 })
  };
}

// Runs a tool: { text } or { error }. With the conversation's state, the
// first outline or read of a file by an agent carries the file's reading
// guide and related resources, as a first Read does.
export async function runTool(io, name, input, { cwd, state, agentId }) {
  const outcome = await toolOutcome(io, name, input, { cwd, state, agentId });
  const args = toolPaths(name, input, cwd).map((p) => kb.shownPath(p, cwd)).concat(input.query ? [`"${input.query}"`] : []).join(" ");
  const who = agentId ? ` (agent ${agentId})` : "";
  // The session shows the call and its answer already: the note is worth a
  // line there only for what it does not show.
  note(io, outcome.error
    ? `tool ${name}${args ? " " + args : ""}${who}: error: ${outcome.error}`
    : `tool ${name}${args ? " " + args : ""}${who}: answered ${plural(outcome.text.length, "char")}` +
      (outcome.withSignposts ? `, with ${outcome.withSignposts}` : "") + checkCost(outcome.walk),
  { quiet: !outcome.error && !outcome.withSignposts });
  return { text: outcome.text, error: outcome.error };
}

// A tool's answer, { text, withSignposts } or { error }, with the walk it
// made (walkIo), if any, for the note.
async function toolOutcome(io, name, input, { cwd, state, agentId }) {
  let walk = null;
  const outcome = await answerTool(io, name, input, { cwd, state, agentId, walked: (w) => { walk = w; } });
  return { ...outcome, walk };
}

async function answerTool(io, name, input, { cwd, state, agentId, walked }) {
  const base = cwd;
  // The io for the directories a call walks (walkIo): links inside the
  // project followed, the files that may not be read unasked left out; the
  // answer says what was.
  let walk = null;
  const walking = (dirs) => {
    walk = walkIo(io, cwd, dirs);
    walked(walk);
    return walk.io;
  };
  const withLeftOut = (text) => {
    const more = walk ? leftOutLine(walk) : "";
    return more ? text + "\n" + more : text;
  };
  const resolve = (p) => kb.joinPath(cwd, String(p));
  // A file's parse, text included (parseOf).
  async function fileDoc(file) {
    if (!file) throw new Error("Missing file_path.");
    const text = await readText(io, resolve(file));
    if (text === null) throw new Error(`No such file: ${file}`);
    return parseOf(state, resolve(file), text);
  }
  // What answer(file, doc) says of each of files, in order. One that cannot be
  // read says why in its place, and costs the others nothing; only when none
  // can be is it an error.
  async function eachFile(files, answer) {
    const parts = [];
    let read = 0;
    for (const file of files) {
      let doc;
      try { doc = await fileDoc(file); } catch (err) { parts.push(err.message); continue; }
      read++;
      parts.push(await answer(file, doc));
    }
    if (!read) throw new Error(parts.join("\n"));
    return parts;
  }
  // The directories and .sdoc files given to look in, else the lexica/
  // directories. One that is not there, or is a file of another kind, is an
  // error rather than a search over nothing.
  async function pathsOf(given) {
    const paths = asList(given).map(resolve);
    for (const path of paths) {
      const shown = kb.shownPath(path, cwd);
      if (!await (async () => io.exists(path))().catch(() => false)) throw new Error(`No such file or directory: ${shown}`);
      const stat = io.stat && !kb.isSdocFile(path) ? await (async () => io.stat(path))().catch(() => null) : null;
      if (stat && stat.kind === "file") throw new Error(`${shown} is neither a directory nor an .sdoc file.`);
    }
    if (paths.length) return paths;
    const found = await knowledgeDirs(io, cwd, state);
    if (!found.length) throw new Error(`No lexica/ directory under ${cwd}. Pass paths to look elsewhere.`);
    return found;
  }
  // The places looked in, for an answer that found nothing there.
  const placesOf = (given, paths) => (asList(given).length
    ? paths.map((p) => kb.shownPath(p, cwd).replace(/[\\/]?$/, kb.isSdocFile(p) ? "" : "/")).join(", ")
    : "lexica/");
  // The file's signposts appended on this agent's first meeting with it.
  function withSignposts(file, doc, answer) {
    const signposts = state ? firstMeeting(state, { filePath: resolve(file), doc, agentId, cwd }) : null;
    return signposts ? { text: answer + "\n\n" + signposts.text, withSignposts: signposts.what } : { text: answer };
  }

  try {
    switch (name) {
      case "list": {
        const dirs = await pathsOf(input.paths);
        // The cache holds the lexica/ directories' files: other paths pass it by.
        const { files, now } = await describedFiles(walking(dirs), cwd, dirs, { cached: !asList(input.paths).length });
        const titles = input.detail === "titles";
        return { text: withLeftOut(files.length ? kb.formatFileList(files, { base, titles, now }) : "No .sdoc files there.") };
      }
      case "outline": {
        const files = [...new Set((input.file_path ? [String(input.file_path)] : []).concat(asList(input.file_paths)))];
        if (!files.length) throw new Error("Missing file_path: pass file_path or file_paths.");
        // depth counts levels from 1; formatOutline's maxDepth counts from 0.
        const depth = input.depth === undefined || input.depth === null || input.depth === "" ? NaN : Number(input.depth);
        const maxDepth = Number.isFinite(depth) ? Math.max(1, Math.floor(depth)) - 1 : Infinity;
        const previews = input.previews !== false && input.previews !== "false";
        const met = [];
        const parts = await eachFile(files.slice(0, OUTLINE_MAX_FILES), (file, doc) => {
          const o = kb.outlineText(doc, resolve(file));
          const hidden = o.sections.filter((s) => s.depth > maxDepth).length;
          const answer = kb.formatOutline(o, { base, maxDepth, previews }) +
            (hidden ? `\n(${plural(hidden, "deeper section")} not shown)` : "");
          const one = withSignposts(file, doc, answer);
          if (one.withSignposts) met.push(files.length > 1 ? `${one.withSignposts} (${kb.shownPath(resolve(file), cwd)})` : one.withSignposts);
          return one.text;
        });
        const left = files.length - OUTLINE_MAX_FILES;
        if (left > 0) parts.push(`(${plural(left, "more file")} not outlined: at most ${OUTLINE_MAX_FILES} per call.)`);
        return { text: parts.join("\n\n"), withSignposts: met.length ? met.join("; ") : undefined };
      }
      case "read": {
        const file = input.file_path;
        const doc = await fileDoc(file);
        const ids = asList(input.ids);
        if (!ids.length) throw new Error("Missing ids: mcp__sdoc-lexica__outline lists them.");
        const lines = doc.text.split("\n").length;
        let outline = null;
        const outlineOnce = () => outline || (outline = kb.outlineText(doc, resolve(file)));
        const parts = ids.map((id) => {
          const section = kb.readSectionText(doc, id, { text: input.text === true || input.text === "true" });
          if (!section) return unknownIdMessage(id, file, sectionIdsOf(outlineOnce()));
          if (section.whole && lines > LARGE_FILE_LINES) {
            return `${file} has ${lines} lines, so here is its outline rather than the whole file. ` +
              `Read the sections you need by id.\n\n${kb.formatOutline(outlineOnce(), { base })}`;
          }
          const large = section.whole ? null : largeSection(resolve(file), doc.text, section, outlineOnce(), base);
          const shown = large ? large.opening : section;
          if (shown.source !== undefined) {
            guideShownIn(state, { filePath: resolve(file), doc, agentId, first: shown.lineStart, last: shown.lineEnd });
          }
          return large ? large.text : kb.formatSection(resolve(file), section, { base });
        });
        return withSignposts(file, doc, parts.join("\n\n"));
      }
      case "search": {
        if (!input.query) throw new Error("Missing query.");
        const dirs = await pathsOf(input.paths);
        const found = await kb.rankFiles(String(input.query), dirs, walking(dirs), { cache: state && state.parsed });
        if (!found.files) return { text: withLeftOut(`No .sdoc files in ${placesOf(input.paths, dirs)}.`) };
        if (!found.hits.length) return { text: withLeftOut(`Nothing matches "${input.query}".`) };
        const list = kb.formatSearch(found.hits, { base, total: found.total, matched: found.matched, least: found.least, terms: found.terms });
        // The sections are not counted as met: the reading guide still comes
        // with the file's first Read, outline or read.
        const sections = input.read === true || input.read === "true" ? await searchReads(io, found.hits, cwd) : "";
        return { text: withLeftOut(list) + (sections ? "\n\n" + sections : "") };
      }
      case "guides": {
        const file = resolve(input.file_path);
        const g = kb.guidesText(await fileDoc(input.file_path));
        // Asked for outright, so no later first meeting repeats them, and no
        // first edit's result repeats the editing guide shown here.
        if (state) {
          state.readSeen.add(seenKey(agentId, file));
          if (g.editingGuide) state.editAcked.add(seenKey(agentId, file));
        }
        const parts = [];
        if (g.about) parts.push("About:\n" + g.about);
        const reading = kb.formatReadingGuides(file, g, { base });
        if (reading) parts.push(reading);
        if (g.editingGuide) parts.push("Editing guide:\n" + g.editingGuide);
        return { text: parts.join("\n\n") || "No signposts." };
      }
      case "check": {
        const files = asList(input.file_paths);
        if (!files.length) throw new Error("Missing file_paths.");
        const parts = await eachFile(files, async (file, doc) => {
          const findings = await findingsOf(io, resolve(file), doc, cwd);
          return findings.length ? kb.formatFindings(resolve(file), findings, { base }) : `${kb.shownPath(resolve(file), base)}: no findings`;
        });
        return { text: parts.join("\n") };
      }
      case "backlinks": {
        const { file, id: fragment } = fileAndId(input.file_path || "");
        const id = input.id ? String(input.id) : fragment;
        const exact = input.exact === true || input.exact === "true";
        const doc = await fileDoc(file);
        const dirs = await pathsOf(input.paths);
        const found = await kb.backlinksFiles(resolve(file), dirs, walking(dirs), { id, exact, cache: state && state.parsed });
        if (!found) throw new Error(id ? unknownIdMessage(id, file, sectionIdsOf(kb.outlineText(doc, resolve(file)))) : `No such file: ${file}`);
        return { text: withLeftOut(kb.formatBacklinks(found, { base, where: placesOf(input.paths, dirs) })) };
      }
      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (err) {
    return { error: err.message };
  }
}

// --- Permissions ---
//
// A call the plugin answers itself skips the engine's permission check, so
// its tools put themselves, then each path they name, to that check, the path
// as a Read, as written and where it leads. A deny stands, inside the project
// too, and so does a check that fails: what could not be checked is not read.
// An ask is the person's to answer when someone set it (a rule on the tool or
// the path), wherever the path is, as it would be for Read; the mode's default
// ask goes through in the project and the plugin, as reading there always has,
// and asks elsewhere. The person is asked once for one call, and may allow
// what was asked about for the rest of the session. With no one to ask, the
// call is refused.

// The answers offered; anything typed under Other refuses.
export const CONSENT_OPTIONS = ["Allow once", "Allow for this session", "Deny"];

// What keeps a file from being read, as a note says it, by readBarred's answer.
const BARRED = {
  deny: "the permission settings deny reading it",
  ask: "the permission settings ask before reading it",
  failed: "the permission check failed for it"
};

// The paths a tool call names, each { path, kind }: "dir" for a directory
// list, search or backlinks looks in, "file" for the rest. A path in paths is
// a file when it names an .sdoc file, which is all that walk reads of it, and a
// directory otherwise; so a path given as both a file and a directory is
// checked as both.
export function toolRequests(name, input, cwd) {
  const looksIn = ["list", "search", "backlinks"].includes(name);
  const places = looksIn ? asList(input.paths).map((p) => kb.joinPath(cwd, p)) : [];
  const files = !looksIn ? toolPaths(name, input, cwd) : name === "backlinks" ? toolPaths(name, { file_path: input.file_path }, cwd) : [];
  return files.map((path) => ({ path, kind: "file" }))
    .concat(places.map((path) => ({ path, kind: kb.isSdocFile(path) ? "file" : "dir" })));
}

// All a call puts to the check: itself, { path, kind: "tool" } with tool, its
// full name, as the path, then the paths it names (toolRequests).
export function callRequests(name, input, cwd, tool) {
  return [{ path: tool, kind: "tool", request: ownToolRequest(name, input, tool) }, ...toolRequests(name, input, cwd)];
}

// The permission question for one entry, as $.tool.check takes it. A
// directory is put to it as a Read too: a Read rule holds for a directory as
// for what is under it (checked on 2.1.349), and a session may have no Glob,
// for which the check throws.
export function checkRequest({ path, request }) {
  return request || { tool: "Read", input: { file_path: path } };
}

// The permission question for the call itself, under the tool's full name,
// with only its own arguments: a rule naming the tool
// (mcp__sdoc-lexica__search) holds as it would for any other.
export function ownToolRequest(name, input, tool) {
  const spec = TOOLS.find((t) => t.name === name);
  const keys = Object.keys((spec && spec.inputSchema.properties) || {});
  return { tool, input: Object.fromEntries(keys.filter((k) => input[k] !== undefined).map((k) => [k, input[k]])) };
}

// Whether a call may go ahead: { allow: true }, with granted the entries the
// person has just allowed, if any ([{ path, kind }], for io.allowed: what is
// allowed once holds for this call's walk too); or { deny }.
//
//   entries         what the call puts to the check (callRequests)
//   check(request)  → { decision, reason?, rule? }, as $.tool.check
//   ask(question, options)
//                   → the label chosen or the text typed under Other, as
//                     $.ui.ask; rejects when no one can be asked
//   allowed         what is allowed for the session ([{ path, kind }], added
//                   to here): what "Allow for this session" was asked about,
//                   and nothing around it (covers)
//   pending         the questions still open (a Map), so calls racing for the
//                   same paths ask once
//   roots           where the mode's default ask goes through: the project,
//                   the plugin
//   io              realPath and log, as elsewhere in this file
//   tool, name      the call's full and short names, for the question and notes
//   cwd             the project, for the paths shown and the refusal
export async function consent(entries, { check, ask, allowed = [], pending = new Map(), roots = [], io = {}, tool = "This tool", name = "tool", cwd = "" } = {}) {
  const shown = (p) => kb.shownPath(p, cwd);
  // What a question or a refusal is about: "read a.sdoc, the .sdoc files under
  // b", or "run" for the tool itself.
  const what = (list) => {
    const read = list.filter((e) => e.kind !== "tool").map((e) => (e.kind === "dir" ? `the .sdoc files under ${shown(e.path)}` : shown(e.path)));
    return read.length ? "read " + read.join(", ") : "run";
  };
  const asking = [];
  for (const entry of entries) {
    const real = entry.kind === "tool" ? entry.path : await realPath(io, entry.path);
    for (const path of real === entry.path ? [entry.path] : [entry.path, real]) {
      const target = { path, kind: entry.kind };
      const verdict = await verdictOn(check, checkRequest({ ...entry, path }));
      if (verdict.decision === "failed") {
        note(io, `tool ${name}: refused, the permission check failed (${verdict.reason})`);
        return { deny: `${tool} may not ${what([target])}: the permission check failed (${verdict.reason}).` };
      }
      // The tool itself is denied only by what someone set: the mode's own
      // verdict on a tool it cannot see is read-only is not ours.
      if (verdict.decision === "deny" && (entry.kind !== "tool" || verdict.by)) {
        const why = verdict.reason || (verdict.rule ? `denied by ${verdict.rule}` : "denied by the permission settings");
        note(io, `tool ${name}: refused, the permission settings deny ${entry.kind === "tool" ? "the tool" : "Read of " + shown(path)}${verdict.rule ? ` (${verdict.rule})` : ""}`);
        return { deny: `${tool} may not ${what([target])}: ${why}` };
      }
      const inside = entry.kind === "tool" || roots.some((root) => kb.isInside(root, path));
      if (verdict.decision !== "ask" || (inside && !verdict.explicit)) continue;
      if (covers(allowed, target)) {
        note(io, `tool ${name}: ${entry.kind === "tool" ? "" : shown(path) + " "}allowed earlier in this session`);
        continue;
      }
      if (!asking.some((a) => a.path === path && a.kind === target.kind)) asking.push({ ...target, inside, by: verdict.explicit ? verdict.by : null });
    }
  }
  if (!asking.length) return { allow: true };

  const rules = [...new Set(asking.map((a) => a.by).filter(Boolean))].join(", ");
  const outside = asking.some((a) => a.kind !== "tool") && asking.every((a) => !a.inside);
  const key = asking.map((a) => a.kind + " " + a.path).sort().join("\n");
  let answer;
  try {
    let question = pending.get(key);
    if (!question) {
      const text = `Allow ${tool} to ${what(asking)}${outside ? ", outside the project" : ""}?` +
        (rules ? ` The permission settings ask first: ${rules}.` : "");
      question = Promise.resolve().then(() => ask(text, { options: CONSENT_OPTIONS, header: "Permission" }));
      pending.set(key, question);
      const settled = () => { if (pending.get(key) === question) pending.delete(key); };
      question.then(settled, settled);
    }
    answer = await question;
  } catch {
    note(io, `tool ${name}: refused, ${rules ? `the permission settings ask first (${rules}) and no one answered` : "it names a path outside the project"}`);
    return { deny: rules
      ? `${tool} may not ${what(asking)} unless the person allows it (${rules}), and no one answered.`
      : `${tool} reads only inside the project (${cwd}). Use Read for a file elsewhere.` };
  }
  const granted = asking.map(({ path, kind }) => ({ path, kind }));
  if (answer === CONSENT_OPTIONS[0]) {
    note(io, `tool ${name}: allowed once to ${what(asking)}`);
    return { allow: true, granted };
  }
  if (answer === CONSENT_OPTIONS[1]) {
    for (const entry of granted) if (!covers(allowed, entry)) allowed.push(entry);
    note(io, `tool ${name}: allowed for this session to ${what(asking)}`);
    return { allow: true, granted };
  }
  const said = answer && answer !== CONSENT_OPTIONS[2] ? ` They said: ${answer}` : "";
  note(io, `tool ${name}: refused by the user`);
  return { deny: `The user did not allow ${tool} to ${what(asking)}.${said}` };
}
