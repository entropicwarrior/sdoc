# SDOC plugin for Claude Code

Teaches Claude Code to read, write and navigate [SDOC](https://github.com/entropicwarrior/sdoc) files and Lexica knowledge trees (`lexica/` directories), a section at a time.

The index, the subagents' brief and the research agent are there only in a project with a `lexica/` directory. The tools are there too in a project with other `.sdoc` files, on demand. A project with neither gets none of these.

- **Skills:** `/sdoc-lexica:authoring` covers the format, and `/sdoc-lexica:lexica` covers finding and maintaining project knowledge.
- **Tools:** `mcp__sdoc-lexica__list`, `outline`, `read`, `search`, `guides`, `check` and `backlinks` (what links to a file or a section, before you rename or move it). They are read-only. Each path they name gets the permission check a Read of it would: inside the project they run without a prompt unless a rule asks for one, a deny rule holds, and a path elsewhere is asked about.
- **Hooks:**
  - A knowledge index on the first prompt, with how long ago git saw each file change.
  - The same index, shorter, in the task of each subagent Claude starts.
  - `@lexica/file.sdoc#id` in a prompt attaches only that section; typing the `#` offers the file's ids.
  - A file's reading guide on its first Read.
  - Its editing guide, with the sections the guide links to, with the result of its first edit (an Edit or a Bash command), unless Claude has read the guide already.
  - The findings each edit adds, by Edit, Write or a Bash command that names the file.
  - All of it again after a compaction, except one Claude Code makes partway through a long turn, which can go unseen: Claude Code does not report a compaction to a user plugin (an accepted gap, [described in the guide](https://github.com/entropicwarrior/sdoc/blob/main/docs/guide/claude-code-plugin.sdoc)).
- **Research agent:** `sdoc-lexica:research`. It answers a question from the knowledge in at most 200 words, citing the file, section and lines of each claim, and changes nothing.

It runs inside Claude Code as a mod, so no Node.js or other runtime is needed.

## Install

```
/plugin install sdoc-lexica --marketplace entropicwarrior/sdoc
```

Team rollout, requirements, and switching it off in one project: [docs/guide/claude-code-plugin.sdoc](https://github.com/entropicwarrior/sdoc/blob/main/docs/guide/claude-code-plugin.sdoc).

Settings (`/plugin configure sdoc-lexica@sdoc`):
- `indexSize`: how much the knowledge index may add to the first prompt, `6k`, `12k` (default) or `24k` characters.
- `verbose`: shows each thing the plugin does as a line in your session, except what the session shows already (a tool's plain answer).

To change it, start with [lexica/claude-plugin.sdoc](https://github.com/entropicwarrior/sdoc/blob/main/lexica/claude-plugin.sdoc): `lib/` is generated, and the authoring guide is a link.
