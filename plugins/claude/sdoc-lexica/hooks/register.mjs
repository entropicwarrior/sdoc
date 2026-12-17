// The sdoc plugin's hooks module. Claude Code runs it in its own runtime, with
// no Node: everything outside the module goes through the engine interface,
// `$`. This file only binds the engine's events to handlers.mjs, which holds
// the behaviour and is tested under Node.
//
//   session.start    looks for lexica/ directories and .sdoc files in the
//                    project, once. With a lexica/, registers the tools
//                    (mcp__sdoc-lexica__list, outline, read, search, guides,
//                    check, backlinks) and the research agent
//                    (sdoc-lexica:research: answers from the knowledge, with
//                    citations, read-only). With .sdoc files alone, the tools,
//                    behind ToolSearch. With neither, nothing. Without a lexica/
//                    the next three hooks return at once; those on .sdoc files
//                    work in every project
//   agent.spawn      appends a short index to a new subagent's prompt; not to
//                    a fork, a resumed agent or a workflow agent
//   tool.call any    for a subagent the spawn hook did not see (the engine
//                    passed over it, or that kind of spawn raises none), its
//                    first answered call carries the index instead
//   prompt.submit    attaches the lexica/ index to the conversation's first prompt
//   tool.call Read   adds the file's reading guide and related resources
//   tool.call Edit   adds the editing guide to the first edit's result, and
//                    the findings an edit adds
//   tool.call Bash   the same for an .sdoc file a command names and changes,
//                    the guide coming after the change
//   tool.call own    answers the plugin's tools, behind a permission guard
//                    (consent), as the engine's own check does not run for
//                    them: the tool, then each path the call names, is put to
//                    the check, a path as a Read, as written and through
//                    links. A deny refuses, inside the project too, and so
//                    does a check that fails; an ask a rule makes asks the
//                    person (once, or for the session), and so does any ask
//                    outside the project and the plugin. A file read unnamed
//                    (a walked directory's) is checked too, through io.check,
//                    and left out unless it may be read unasked
//   prompt.mention   @file.sdoc#id attaches the section the id names, and a
//                    mentioned file's reading guide, as a Read does
//   prompt.autocomplete
//                    offers a file's section ids after @file.sdoc#
//   session.end      forgets what was shown and the paths allowed
//
// What the conversation has been shown, the subagents briefed and the paths
// allowed are kept in $.state, the session's: a reload of this module (an
// option changed, the plugin updated) runs register and session.start again
// and starts the module's variables over, and $.state outlives it.
//
// A compaction or a /clear is seen at the next prompt, by the conversation's
// opening message changing: what was shown is then shown again. The
// transcript is fetched for it only when the session's usage, which costs
// nothing, says one may have happened. Claude Code's own signals for a
// compaction (session.compact, the classic SessionStart with source
// "compact") are passed over for a user plugin, which leaves one known
// limitation (openingMayHaveChanged in handlers.mjs).
//
// Every action is noted in one line: in the debug log always (claude
// --debug-file), and in the session too with the verbose option
// (userConfig in plugin.json; /config, or claude plugin configure).

import {
  createState,
  resetState,
  savedState,
  restoreState,
  lostOpeningIn,
  openingKnown,
  openingMayHaveChanged,
  projectSurvey,
  stateWriter,
  indexForPrompt,
  afterRead,
  beforeEdit,
  afterEdit,
  beforeBash,
  afterBash,
  TOOLS,
  indexBudget,
  runTool,
  shouldBrief,
  subagentBriefing,
  researchAgentSpec,
  insideProject,
  projectFor,
  mentionRead,
  mentionSuggestions,
  callRequests,
  consent
} from "./handlers.mjs";

// Where $.state keeps the conversation's state; declared in types/index.d.ts.
const CONVERSATION = { plugin: "sdoc-lexica", key: "conversation" };

const SDOC_FILE = /\.sdoc$/i;
const NAMES_SDOC = /\.sdoc/i;
const FILE_EDIT = /^(Edit|Write|MultiEdit)$/;
const OWN_TOOL = new RegExp(`__(${TOOLS.map((t) => t.name).join("|")})$`);

// The plugin's options, set by register. Changing one reloads the module, so
// they are read once.
let verbose = false;
let indexChars = indexBudget();

// A note goes to the debug log; with verbose, to the transcript too, as a dim
// line the model is not sent, unless it is quiet: the session shows that
// already. Both lead it with the plugin's name already.
function logger($) {
  return (text, { quiet = false } = {}) => {
    try {
      if (verbose && !quiet) $.ui.log(text);
      else $.ui.log(text, { to: "debug" });
    } catch { /* a log line must never break a hook */ }
  };
}

function note($, text) {
  logger($)(text);
}

// Where a path leads through any link; the path itself when it leads nowhere.
async function realPathOf($, path) {
  const stat = await $.fs.stat(path, { resolve: true }).catch(() => undefined);
  return stat && stat.realPath ? stat.realPath : path;
}

// The project: where the session started, or where /cd or a worktree move
// took it, $.session.root(). Not $.session.cwd(), which follows a shell cd
// (seen on 2.1.312: after `cd lexica`, cwd() was lexica/), so a cd into a
// subdirectory would make it the project: no lexica/ found, the rest of the
// project outside. Except in a helper's own worktree, which root() does not
// report (projectFor). cwd() is otherwise the shell's directory, for the paths
// a command names.
async function projectOf($) {
  let root;
  try { root = await $.session.root(); } catch { /* an engine without root() */ }
  return projectFor(ioOf($), { root, shell: await $.session.cwd() });
}

async function nowOf($) {
  try { return await $.clock.now(); } catch { return Date.now(); }
}

// A command's answer, kept a minute by command and directory: the index and a
// subagent's brief ask git log the same thing moments apart. A failure is kept
// too, so a git that timed out is not waited on again within the minute.
const RUN_KEPT_MS = 60 * 1000;
const runs = new Map();

async function runKept($, argv, init = {}) {
  const now = await nowOf($);
  for (const [key, held] of runs) {
    if (now - held.at >= RUN_KEPT_MS) runs.delete(key);
  }
  const key = JSON.stringify([init.cwd || "", ...argv]);
  if (!runs.has(key)) runs.set(key, { at: now, answer: Promise.resolve().then(() => $.process.run(argv, init)) });
  return runs.get(key).answer;
}

// $.fs.list gives each entry's size and mtimeMs too, which key the cache of
// file descriptions kept in $.store. allowed is what the person let the plugin
// read ([{ path, kind }]). Each $ call is spelled out where it is made: the
// engine accepts no other form (claude plugin validate says so).
function ioOf($, allowed = []) {
  return {
    read: (path) => $.fs.read(path),
    list: (dir) => $.fs.list(dir),
    exists: (path) => $.fs.exists(path),
    realPath: (path) => realPathOf($, path),
    stat: (path) => $.fs.stat(path, { resolve: true }),
    check: (request) => $.tool.check(request),
    allowed,
    run: (argv, init) => runKept($, argv, init),
    now: () => nowOf($),
    storage: {
      get: (key) => $.store.get(key),
      set: (key, value) => $.store.set(key, value),
      delete: (key) => $.store.delete(key),
      keys: () => $.store.keys()
    },
    log: logger($)
  };
}

// The authoring guide the plugin ships: a link to the repository's, which an
// install copies in its place, and which a checkout used as it stands follows
// out of the plugin's folder.
const BUNDLED_GUIDE = "skills/authoring/reference/sdoc-authoring.sdoc";

// Where the plugin's tools read without asking, as Read does in the project:
// the project and the plugin, its bundled guide included, as written and where
// they lead. A path is judged as written and where it leads too (consent), so
// a link cannot reach out unasked.
async function rootsOf($, cwd) {
  const roots = [cwd, $.plugin.root, `${$.plugin.root}/${BUNDLED_GUIDE}`];
  roots.push(...await Promise.all(roots.map((root) => realPathOf($, root))));
  return roots.filter((root, i) => root && roots.indexOf(root) === i);
}

// The conversation's state as $.state kept it, read back into held once per
// load of the module, before a hook first uses it. held is register's: { state,
// subagents, allowed, writer }. A failure leaves held as it is.
function restored($, held) {
  if (!held.restoring) held.restoring = readBack($, held);
  return held.restoring;
}

async function readBack($, held) {
  try {
    const { value } = await $.state.get(CONVERSATION);
    if (!value || typeof value !== "object") return;
    restoreState(held.state, value);
    for (const id of Array.isArray(value.briefed) ? value.briefed : []) held.subagents.briefed.add(id);
    for (const entry of Array.isArray(value.allowed) ? value.allowed : []) {
      if (entry && typeof entry.path === "string" && typeof entry.kind === "string") held.allowed.push({ path: entry.path, kind: entry.kind });
    }
    held.writer.holds(value);
    note($, "what the conversation was shown, read back after a reload");
  } catch { /* nothing kept */ }
}

// held's state as $.state keeps it.
function keptState({ state, subagents, allowed }) {
  return { ...savedState(state), briefed: [...subagents.briefed], allowed: [...allowed] };
}

// Writes held's state to $.state after a hook that may have changed it, when
// it did, after any write still under way (stateWriter).
function keep($, held) {
  return held.writer.keep((value) => $.state.set(CONVERSATION, value));
}

function withContext(result, text) {
  return text ? { ...result, context: [...(result.context || []), text] } : result;
}

// A refused or failed call is left as it is.
function ran(result) {
  return result.deny === undefined && !result.isError;
}

export const register = (on, options = {}) => {
  // A boolean option may come as the text a shell gave it: {"verbose":"true"}.
  verbose = options.verbose === true || options.verbose === "true";
  indexChars = indexBudget(options.indexSize);
  const state = createState();
  // Full tool name (mcp__<plugin>__<name>) → short name, as registered.
  const tools = new Map();
  // Whether the project has lexica/, the gate to all that serves it; set at
  // session.start, below.
  let hasKnowledge = false;
  // The agents dealt with, by the spawn hook (briefed or not) or by the
  // fallback.
  const subagents = { briefed: new Set() };
  // What the person let the tools read for this session, [{ path, kind }], and
  // the questions still open, so calls racing for the same paths ask once.
  const allowed = [];
  const asked = new Map();

  // What restored and keep, above, work on.
  const held = { state, subagents, allowed, restoring: null };
  held.writer = stateWriter(() => keptState(held));

  // At the session's start, and at a reload of the module, never at a /clear
  // (prompt.submit sees that): a reload finds what $.state kept.
  on("session.start", async ($, e, next) => {
    const started = await next(e);
    const { dirs, hasSdoc } = await projectSurvey(ioOf($), await projectOf($), state);
    hasKnowledge = dirs.length > 0;
    state.tools = hasSdoc;
    if (!hasSdoc) {
      note($, "no .sdoc file in this project: no tools, research agent, index or briefs");
      return started;
    }
    // The tools sit in the model's list where the project has lexica/. With
    // .sdoc files elsewhere only, they are behind ToolSearch: their names alone
    // are listed, until one is wanted.
    for (const spec of TOOLS) {
      const { tool } = await $.tool.register({ ...spec, isDeferred: !hasKnowledge });
      tools.set(tool, spec.name);
    }
    if (!hasKnowledge) {
      note($, `${tools.size} tools registered, behind tool search: .sdoc files but no lexica/ here, so no research agent, index or briefs`);
      return started;
    }
    note($, `${tools.size} tools registered, listed for the model: this project has lexica/`);
    await restored($, held);
    // Its tools are the plugin's, as registered, and readers.
    try {
      const { agent } = await $.agent.register(researchAgentSpec([...tools.keys()]));
      note($, `research agent registered as ${agent}`);
    } catch (err) {
      note($, `research agent not registered: ${(err && err.message) || err}`);
    }
    return started;
  });

  // --- Subagents ---

  // A subagent starts without the conversation, so without the index its
  // first prompt carried: its prompt gets a brief. The started agent's id is
  // kept, so the fallback below leaves it alone. A failure never blocks a
  // spawn: the catch lets it start as it was asked.
  on("agent.spawn", async ($, e, next) => {
    if (!hasKnowledge) return next(e);
    await restored($, held);
    const seen = async (started) => {
      if (started && started.agentId) {
        subagents.briefed.add(started.agentId);
        await keep($, held);
      }
      return started;
    };
    const who = `subagent ${e.subagentType || "(no type)"}`;
    if (!shouldBrief(e)) {
      note($, `${who}: not briefed (${e.fork ? "a fork, it has the conversation" : e.resume ? "resumed, it has its own" : "a workflow agent"})`);
      return seen(await next(e));
    }
    const brief = await subagentBriefing(ioOf($, allowed), await projectOf($), { who, state });
    return seen(await next(brief ? { ...e, prompt: e.prompt + "\n\n" + brief } : e));
  }).catch(($, e, next) => next(e));

  // A subagent the spawn hook did not see (the engine passed over the hook
  // for a user plugin, as it does a few others, see prompt.submit; or that
  // kind of spawn raises none) gets the brief with its first answered tool
  // call instead. Only for an agent $.agent.list() names, and not a fork; a
  // refused call leaves it to the next one.
  //
  // Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): a
  // skill run in a fork raises no agent.spawn and is not listed as a fork,
  // so it is briefed (about 750 tokens) though it has the conversation.
  // Telling it apart would mean reading its conversation, which can cost more.
  on("tool.call", async ($, e, next) => {
    if (!hasKnowledge || !e.agentId ||
        subagents.briefed.has(e.agentId) || e.tool === "AskUserQuestion") return next(e);
    await restored($, held);
    const result = await next(e);
    if (!ran(result) || subagents.briefed.has(e.agentId)) return result;
    subagents.briefed.add(e.agentId);
    await keep($, held);
    const agent = (await $.agent.list()).find((a) => a.id === e.agentId);
    if (!agent || agent.type === "fork") {
      note($, `agent ${e.agentId}: not briefed (${agent ? "a fork, it has the conversation" : "not a listed subagent"})`);
      return result;
    }
    const who = `subagent ${agent.type} (agent ${e.agentId}, at its first tool call: the spawn hook did not see it)`;
    return withContext(result, await subagentBriefing(ioOf($, allowed), await projectOf($), { who, state }));
  }).catch(($, e, next) => next(e));

  // Not prompt.context: the built-in security plugin passes over a user
  // plugin's hook there. Context attached to a prompt reaches the model.
  // Nor session.compact or session.append for a compaction, passed over too:
  // the conversation's opening message tells instead.
  // Each $ call through a promise, so one that throws rather than rejects is
  // caught too and the index still goes.
  //
  // Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): the
  // .sdoc hooks go by what was shown too, so in a project without lexica/,
  // where this returns at once, a guide shown before a compaction is not shown
  // again after it.
  on("prompt.submit", async ($, e, next) => {
    if (!hasKnowledge) return next(e);
    await restored($, held);
    const usage = await Promise.resolve().then(() => $.session.usage()).catch(() => undefined);
    const [why, figures] = openingMayHaveChanged(state, usage);
    if (why) {
      const messages = await Promise.resolve().then(() => $.session.messages({ as: "api" })).catch(() => undefined);
      const lost = lostOpeningIn(state, messages);
      const said = lost ? "the opening changed"
        : Array.isArray(messages) && !openingKnown(messages) ? "the window cut the opening" : "the opening is the same";
      logger($)(`prompt: transcript fetched, ${why}; ${figures}: ${said}`, { quiet: !lost });
      if (lost) {
        resetState(state);
        note($, "conversation compacted or cleared: the index and the guides will be shown again");
      }
    } else {
      logger($)(`prompt: transcript not fetched; ${figures}`, { quiet: true });
    }
    const index = await indexForPrompt(ioOf($, allowed), state, await projectOf($), { maxChars: indexChars });
    // Given up on while it was built (its time ran out): the prompt goes
    // without it, so the next one carries it.
    if (index && next.signal && next.signal.aborted) state.indexSent = false;
    await keep($, held);
    return next(index ? { ...e, context: [...(e.context || []), index] } : e);
  }).catch(($, e, next) => next(e));

  on("tool.call", { tool: "Read", file_path: SDOC_FILE }, async ($, e, next) => {
    const result = await next(e);
    if (!ran(result)) return result;
    await restored($, held);
    const cwd = await projectOf($);
    const added = await afterRead(ioOf($, allowed), state, {
      filePath: e.file_path, offset: e.offset, limit: e.limit, agentId: e.agentId, cwd
    });
    await keep($, held);
    return withContext(result, added);
  }).catch(($, e, next) => next(e));

  // A failure here never blocks an edit: the catch lets it run.
  on("tool.call", { tool: FILE_EDIT, file_path: SDOC_FILE }, async ($, e, next) => {
    await restored($, held);
    const files = ioOf($, allowed);
    const cwd = await projectOf($);
    const before = await beforeEdit(files, state, { filePath: e.file_path, agentId: e.agentId, cwd });
    const result = await next(e);
    if (!ran(result)) return result;
    const added = await afterEdit(files, {
      filePath: e.file_path, snapshot: before.snapshot, cwd, guide: before.guide, state, agentId: e.agentId
    });
    await keep($, held);
    return withContext(result, added);
  }).catch(($, e, next) => next(e));

  // A command that fails may still have changed a file (sed ran, the next
  // step failed), so only a refused one is passed over.
  on("tool.call", { tool: "Bash", command: NAMES_SDOC }, async ($, e, next) => {
    await restored($, held);
    const files = ioOf($, allowed);
    const cwd = await projectOf($);
    const snapshot = await beforeBash(files, { command: e.command, cwd, shellCwd: await $.session.cwd(), state });
    const result = await next(e);
    if (result.deny !== undefined || !snapshot.size) return result;
    const added = await afterBash(files, state, { snapshot, agentId: e.agentId, cwd });
    await keep($, held);
    return withContext(result, added);
  }).catch(($, e, next) => next(e));

  // Answering a call here skips the engine's permission check, which runs
  // beneath next(e): the guard is this hook's own, consent in handlers.mjs,
  // over the tool and each path the call names. What the person allows for
  // this call alone (granted) holds for the files its walk meets too.
  on("tool.call", { tool: OWN_TOOL }, async ($, e, next) => {
    const name = tools.get(e.tool);
    if (!name) return next(e);
    await restored($, held);
    const cwd = await projectOf($);
    const io = ioOf($, allowed);
    io.log(`tool ${name}${e.agentId ? ` (agent ${e.agentId})` : ""}: project ${cwd}, shell ${await $.session.cwd()}`, { quiet: true });
    const verdict = await consent(callRequests(name, e, cwd, e.tool), {
      check: io.check,
      ask: (question, options) => $.ui.ask(question, options),
      allowed,
      pending: asked,
      roots: await rootsOf($, cwd),
      io,
      tool: e.tool,
      name,
      cwd
    });
    if (verdict.deny !== undefined) return { deny: verdict.deny };
    const open = { ...io, allowed: allowed.concat(verdict.granted || []) };
    const { text, error } = await runTool(open, name, e, { cwd, state, agentId: e.agentId });
    await keep($, held);
    return error ? { deny: error } : { result: text };
  }).catch(($, e, next) => next.called ? next(e) : { deny: `${e.tool} failed.` });

  // @file.sdoc#id in a prompt: the lines of the section the id names are read
  // in place of the whole file (an unknown id reads it whole and says which
  // ids it has). #L10-20 is the engine's, which sets offset and limit; a range
  // left on the path is taken from there as the fragment comes off it. A
  // mentioned file inside the project brings its reading guide, and a large
  // one read whole its outline, as a Read does: the engine raises no
  // tool.call for a mention.
  //
  // Known limitation (docs/guide/claude-code-plugin.sdoc @plugin-limits): this
  // hook, the autocomplete one and consent's question are checked by hand
  // only; the tests drive handlers.mjs, not the engine raising them.
  const MENTIONED = /^(.*\.sdoc)#([^/]*)$/i;
  const LINES = /^L(\d+)(?:-(\d+))?$/i;
  on("prompt.mention", { path: /\.sdoc(#[^/]*)?$/i }, async ($, e, next) => {
    const cwd = await projectOf($);
    const io = ioOf($, allowed);
    const named = MENTIONED.exec(e.mention || "");
    const fragment = named ? named[2] : "";
    const path = fragment && e.path.endsWith("#" + fragment) ? e.path.slice(0, -fragment.length - 1) : e.path;
    let request = path === e.path ? e : { ...e, path };
    const lines = LINES.exec(fragment);
    if (lines && path !== e.path && request.offset === undefined) {
      const first = Number(lines[1]);
      request = { ...request, offset: first, ...(lines[2] ? { limit: Math.max(1, Number(lines[2]) - first + 1) } : {}) };
    }
    if (!await insideProject(io, path, cwd)) return next(request);
    let missing = null;
    if (fragment && !lines) {
      const plan = await mentionRead(io, { filePath: path, fragment, cwd });
      if (plan) {
        const { offset, limit, ...whole } = request;
        request = plan.offset ? { ...whole, offset: plan.offset, limit: plan.limit } : whole;
        missing = plan.missing || null;
      }
    }
    const result = await next(request);
    if (result.deny !== undefined) return result;
    await restored($, held);
    const guide = await afterRead(io, state, { filePath: path, offset: request.offset, limit: request.limit, agentId: e.agentId, cwd });
    await keep($, held);
    return withContext(withContext(result, missing), guide);
  }).catch(($, e, next) => next(e));

  // Typing @file.sdoc# offers the file's section ids, beneath the engine's
  // own rows. The last file's outline is kept, so a keystroke parses nothing.
  const outlines = {};
  on("prompt.autocomplete", { token: /^@[^\s#]+\.sdoc#[\w-]*$/i }, async ($, e, next) => {
    const given = await next(e);
    const mine = await mentionSuggestions(ioOf($, allowed), { token: e.token, cwd: await projectOf($), cache: outlines });
    return mine.length ? { ...given, suggestions: [...given.suggestions, ...mine] } : given;
  }).catch(($, e, next) => next(e));

  on("session.end", async ($, e, next) => {
    await restored($, held);
    resetState(state);
    note($, `conversation ended (${e.reason}): the index and the guides will be shown again`);
    if (allowed.length) note($, `what was allowed for the session is forgotten: ${allowed.map((a) => a.path).join(", ")}`);
    allowed.length = 0;
    asked.clear();
    await keep($, held);
    return next(e);
  });
};
