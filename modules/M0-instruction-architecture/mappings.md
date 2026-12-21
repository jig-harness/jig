# M0 — Per-ecosystem mappings

Where each instruction layer (see the module [README](README.md)) lives in
each major agent runtime, and how the universal-file + tool-delta pattern
maps onto it. Vendor conventions move fast: the table below is current as of
2026-07, the Claude Code and Codex loading rows and the deny-list row as of
2026-10, and the budgets and the capability table carry their own dates. Before you
rely on a detail, check it the way [What each runtime loads](#what-each-runtime-loads)
describes; a vendor's docs page is not enough.

## Layer → location per runtime

| Layer | Claude Code | OpenAI Codex | Cursor | GitHub Copilot |
|-------|-------------|--------------|--------|----------------|
| Universal instruction file | `CLAUDE.md` is what's read natively — make it import `AGENTS.md` with an `@AGENTS.md` line (see below) | `AGENTS.md` (native; the format's origin) | `AGENTS.md` (supported in recent versions) plus `.cursor/rules/` | the coding agent reads `AGENTS.md` natively; `.github/copilot-instructions.md` has no import, so what it must carry is generated from `AGENTS.md` |
| Tool-specific delta | `CLAUDE.md` (delta + `@AGENTS.md` import) | usually none needed — reads the universal file directly | `.cursor/rules/` entry with `alwaysApply: true` (delta only; Cursor reads `AGENTS.md` natively); legacy `.cursorrules` is deprecated | `.github/copilot-instructions.md` (delta only, for the surfaces that do not read `AGENTS.md`) |
| Per-directory files (added to the parent's, not replacing them) | nested `CLAUDE.md`, read when a file under it is read; a nested `AGENTS.md` by default only in a project with no `CLAUDE.md` of its own (otherwise only with a user-level setting), so beside a root `CLAUDE.md` pair it with a nested `CLAUDE.md` that imports it | nested `AGENTS.md` files along the path; an `AGENTS.override.md` in a directory is read *instead of* that directory's `AGENTS.md` | nested `.cursor/rules/` directories; nested `AGENTS.md` | nested `AGENTS.md` (coding agent) |
| Conditional rules (path-scoped) | `.claude/rules/*.md` with `paths:` frontmatter (no `paths:` ⇒ always-loaded) — see [templates/rules-README.md](templates/rules-README.md) | no native equivalent — state scoped rules in the relevant nested `AGENTS.md` instead | `.cursor/rules/*.mdc` with `globs:` frontmatter (`alwaysApply: true` ⇒ always-loaded) | `.github/instructions/*.instructions.md` with `applyTo:` frontmatter |
| Skills (on-demand procedures) | `.claude/skills/<name>/SKILL.md`, invoked as `/<name>` | `.agents/skills/<name>/SKILL.md` (scanned walking up to repo root; follows symlinks) | `.agents/skills/<name>/SKILL.md` or `.cursor/skills/<name>/SKILL.md`, and for compatibility `.claude/skills/` and `.codex/skills/`; invoked as `/<name>` | `.github/prompts/*.prompt.md` |
| Glossary | plain file (`GLOSSARY.md` / `CONTEXT.md`) linked from the universal file — same in every runtime; Claude Code can additionally auto-load a reminder rule scoped to source/docs paths | same | same | same |
| Dispositions / HITL registry | plain docs linked from the universal file — runtime-independent | same | same | same |
| Command deny list (enforced, not read: see [the capability table](#runtime-specific-capabilities-and-their-fallbacks)) | `permissions.deny` in `.claude/settings.json` | `prefix_rule` entries in `.codex/rules/*.rules` | not observed | not observed |

## What each runtime loads

A file a runtime does not load does not instruct it, however clearly another
file points at it. What each runtime loads is vendor behaviour that changes
without notice, so it is something to observe, not to assume. These were
observed in 2026-10:

- **Claude Code** reads `CLAUDE.md`. A nested `CLAUDE.md` loads when a file
  under its directory is read, and is *added* to the root one. Which
  `AGENTS.md` files it reads depends on the built-in `agents-md` setting
  `instructionFiles`. Under the default, `claude-md-or-agents-md`, a project
  with no `CLAUDE.md` (or `.claude/CLAUDE.md`, or `CLAUDE.local.md`) in any
  directory from the root down to the working directory gets its `AGENTS.md`
  files instead, loaded where a `CLAUDE.md` would be: the ones on that path at
  the start, and a nested one when a file under its directory is read, unless
  a `CLAUDE.md` in that directory claims it. A project with such a
  `CLAUDE.md` gets no `AGENTS.md` at all by default; a root `@AGENTS.md`
  import loads the root one, and a nested one loads only when the setting is
  `claude-md-and-agents-md`. The setting is read only from user, managed or
  command-line settings: a repository cannot commit it, and a person can
  switch the built-in off. Rules in
  `.claude/rules/` without `paths:` load at session start; with `paths:`, when
  a matching file is read.
- **OpenAI Codex** reads `AGENTS.md` from the root down to the working
  directory. In each directory an `AGENTS.override.md` is read *instead of*
  that directory's `AGENTS.md`. Its documentation says nearer files override
  earlier guidance because they come later in the combined prompt. By default
  it keeps only the first 32,768 bytes of the whole chain and drops the rest
  without a warning; `project_doc_max_bytes` in its configuration sets that
  budget, so check the value each consumer actually runs with. The hosted
  Codex reviewer applies the default even where the repository configures a
  larger value (observed 2026-09), so for the repository the smallest budget
  is the default whatever it configures.
- **pi** (checked against its loader at version 1.2.0) reads one file per
  directory, from the working directory up through its parents plus its own
  agent directory, and none below the working directory. In each directory it
  takes the first regular file that exists, in this order:
  `AGENTS.override.md`, `AGENTS.md`, `AGENTS.MD`, `CLAUDE.md`, `CLAUDE.MD`.
  So an `AGENTS.override.md` replaces every other there, and any `AGENTS`
  file wins over any `CLAUDE` file. On a case-insensitive file system (the
  macOS and Windows defaults) the two spellings of one name are the same file.

Consequences:

- **An import is not a pointer.** "See `AGENTS.md`" is text the model may or
  may not act on. An `@AGENTS.md` import puts the file in context. Every rule
  that must bind a runtime reaches it by a path someone has watched load.
- **Never rely on "closest file wins".** The runtimes add nested files to
  the parent's instructions instead of replacing them. Codex lets a nearer
  file override by placing it later; Claude Code states no precedence. A rule
  that holds only because one runtime orders the files a certain way breaks
  in the next one, so a nested file extends its parent, and a contradiction
  between them is a bug to fix, not a tie for the runtime to break.
  Precedence is an authoring convention written down, never runtime
  behaviour assumed.
- **Parity is what arrives, not what is mirrored.** Two runtimes have the same
  rules when each one's context holds them, which the check below shows.
  Mirrored files prove only that the files match; a runtime that does not
  load one, or cuts it off at its budget, still misses the rule.

To check again: start a fresh session, note which instruction files are in
context before any file is opened, then read one file under a directory that
has its own instruction file and note what arrives. Record the date and the
runtime version with what you saw.
Ask also where the instruction files end: have the session quote the last
lines of each file it holds, and compare them with the files' real ends. A
file cut short at a budget looks loaded until its tail is asked for.

## Always-loaded context budgets

The always-loaded surface (see the [glossary](../../GLOSSARY.md)) is
everything a runtime puts in context before the agent acts. Each consumer
has its own budget for it, and the repository's surface has to fit the
smallest one, because what runs past a consumer's budget does not reach that
consumer. The budgets, with the date each was checked:

| Consumer | What it bounds | Budget | Past it | Checked |
|----------|----------------|--------|---------|---------|
| Codex | the joined root-to-directory `AGENTS.md` chain | 32,768 bytes by default; `project_doc_max_bytes` changes it | the rest is dropped without a warning | 2026-10 |
| Hosted Codex reviewer | the same chain | 32,768 bytes, whatever the repository configures | dropped without a warning | 2026-09 |
| Claude Code (2.1.x) | the skill listing: each model-invocable skill's name, description and `when_to_use` | about 1% of the [context window](../../GLOSSARY.md): 8,000 characters for a 200,000-[token](../../GLOSSARY.md) window at 4 characters a token | not every entry reaches the listing | 2026-09 |
| Claude Code (2.1.x) | one listing entry's description plus `when_to_use` | 1,536 characters | cut off | 2026-09 |
| Any runtime following the [agent-skills specification](https://agentskills.io/specification) | one skill description | 1,024 characters | the skill fails validation | 2026-09 |

Jig sets a soft target of 512 characters per description, half the hard
limit: room enough to say what the skill does and when to use it, while
every character past that is paid in every session whether the skill runs or
not. Text past a budget fails quietly: a root file past the budget looks
complete to its editors while Codex sees only its first 32,768 bytes.

Where the always-loaded surface lives in each runtime:

| Part | Claude Code | OpenAI Codex | Cursor | GitHub Copilot |
|------|-------------|--------------|--------|----------------|
| Chained instruction files | `CLAUDE.md` with its imports, root to working directory | `AGENTS.md` chain, root to working directory | `AGENTS.md` and `alwaysApply: true` rules | `.github/copilot-instructions.md`; `AGENTS.md` for the coding agent |
| Unscoped rules | `.claude/rules/*.md` without `paths:` | none | `.cursor/rules/*.mdc` with `alwaysApply: true` | `.github/instructions/*.instructions.md` with `applyTo: "**"` |
| Skill and agent discovery metadata | name, description and `when_to_use` of every model-invocable skill; each subagent's name and description | name and description of each skill it scans | the skills it discovers at startup, for the agent to apply by context | prompt files are invoked, not listed |
| [MCP](../../GLOSSARY.md) server instruction blocks | the `instructions` each connected server sends | the servers' `instructions`, where the runtime passes them on | the same | the same |

MCP (Model Context Protocol) server instruction blocks arrive from the
servers a session connects to, which a person's own configuration can add,
so no repository file shows them: measure them in a running session, with
the check in [What each runtime loads](#what-each-runtime-loads).

### CI recipe: before dependencies install

The [context-budget checks](reference/context-budget/README.md) use only
Bun's built-ins, so they run before the dependency install, on every pull
request and with no path filter. Run them from a pinned Jig checkout, or
vendor the folder with the Jig files it imports, keeping their paths
relative to it: `lib/cli.ts` and `lib/files.ts` for the checks, and
`lib/test-helpers/expect-spawn-exit.ts`, `lib/test-helpers/windows-skip.ts` and
`plugin/shared/guarded-git-spawn.ts` as well to run their self-tests. These
files use only Bun's built-ins.

The chain check models Codex's `AGENTS.md` chain. A repository whose
instructions live only in `CLAUDE.md` files measures them the way Codex
would read them by naming that file as a fallback in `.codex/config.toml`:

```toml
project_doc_fallback_filenames = ["CLAUDE.md"]
```

Claude Code's own chain, `CLAUDE.md` and what its imports bring in, is not
measured: it loads by other rules and no byte cut-off is known for it.

```yaml
# GitHub Actions: steps of the job that runs the gate set.
steps:
  - uses: actions/checkout@<full-commit-sha> # v6
  - uses: actions/checkout@<full-commit-sha> # v6
    with:
      repository: <owner/name> # of https://github.com/jig-harness/jig
      ref: <jig-full-commit-sha>
      path: jig
  - uses: jdx/mise-action@<full-commit-sha> # v3 (installs the pinned Bun)
  - name: Check the always-loaded context budget
    run: |
      bun jig/modules/M0-instruction-architecture/reference/context-budget/check-instruction-chain.ts .
      bun jig/modules/M0-instruction-architecture/reference/context-budget/check-discovery-budget.ts \
        --skills .claude/skills --agents .claude/agents
  - name: Install locked dependencies
    run: <install command>
```

```yaml
# GitLab CI: a job with no install step and no `rules: changes:` filter, in
# an image that has Bun.
context-budget:
  stage: .pre
  image: oven/bun:<version>
  script:
    - git clone https://github.com/jig-harness/jig.git jig
    - git -C jig checkout <jig-full-commit-sha>
    - bun jig/modules/M0-instruction-architecture/reference/context-budget/check-instruction-chain.ts .
    - bun jig/modules/M0-instruction-architecture/reference/context-budget/check-discovery-budget.ts --skills .claude/skills --agents .claude/agents
```

Name only folders that exist: a missing folder is a usage error. Name every
skill folder a runtime scans (`.claude/skills`, `.agents/skills` when it
holds real files rather than the symlink mirror) and add
`--namespace <plugin>` when the folder ships as a plugin, since the runtime
lists its skills as `<plugin>:<skill>`. A repository that measures its own
plugin and also has skills of its own names those with `--bare-skills <dir>`:
both appear in the same session's listing, so they share one allowance.
When a repository has legacy commands, also pass `--commands .claude/commands`
to the discovery check: commands share the aggregate listing with skills.

## The universal-file + delta pattern

The invariant is one source of truth regardless of which file each runtime
happens to read:

1. Write everything once in `AGENTS.md` (see
   [templates/AGENTS-skeleton.md](templates/AGENTS-skeleton.md)).
2. For each runtime that reads a *different* file natively, make that file
   a **delta**: only runtime-specific content (its MCP config, its
   slash-command notes), plus the line that brings in the universal file
   through the runtime's import (Claude Code: `@AGENTS.md`). A pointer line
   ("For universal standards, see `/AGENTS.md`") is not delivery. Where a
   runtime has no import and no native read of `AGENTS.md`, generate the
   delta from the universal file (with a drift check, as
   [M2](../M2-generated-artifact-freshness/README.md) describes) or record the
   gap in [What each runtime loads](#what-each-runtime-loads). Never copy a
   rule into a delta file by hand — a copy is a fork waiting to drift.
3. Where a runtime supports `AGENTS.md` directly (Codex, Cursor, Copilot
   coding agent), the delta file may not be needed at all.

A minimal delta file is one line. If a delta file grows a section that
isn't runtime-specific, move it to `AGENTS.md`, which the import brings back.

## Cross-runtime skill discovery (the symlink mirror)

Skills — packaged, named procedures an agent can invoke (see the
[glossary](../../GLOSSARY.md)) — are the one layer where runtimes scan
*different directories* for the *same kind of content*, so a pointer line
doesn't work — the runtime
needs real files in its scan path. The portable mechanism:

- Author skills once in one canonical directory (`.claude/skills/` by
  default; the script's `CANONICAL_DIR` names another).
- Maintain the other runtime's directory (`.agents/skills/`) as a
  **gitignored symlink farm** pointing back at the canonical one,
  regenerated on every dependency install and drift-checked from a
  pre-push hook.
- Script, usage and recipe (in its header comment):
  [reference/sync-skills-mirror.ts](reference/sync-skills-mirror.ts). Run it
  with no argument to create, repair and prune the links; `--check` only
  reports drift and exits 1. `CANONICAL_DIR` and `MIRROR_DIR` override the two
  directories.

Fallback for runtimes with no skill discovery at all: reference the skill
by path in the instruction file ("read `.claude/skills/<name>/SKILL.md`
and follow it") — any tool that can read files can execute a skill. Wherever
prose names a skill by its slash command, it gives that fallback too, in the
order and with the limits in
[Running a skill](#running-a-skill); the
[skill-invocation fallback lint](reference/skill-invocation-fallback/README.md)
checks it.

The skill mirror command runs under the pinned Bun runtime; see
[tools/README.md](../../tools/README.md) for the source-checkout layout.
Windows requires Developer Mode or permission to create symlinks for this
optional discovery mirror; it never substitutes copies for the canonical skills.

## Runtime-specific capabilities and their fallbacks

An instruction that relies on a capability only some runtimes have does
nothing in the others, and nothing says so: the agent skips the step or
improvises one. M0's [portability invariant](README.md#invariant) asks each
such instruction to name its fallback, or the equivalent per runtime, with
the gaps written down. What each runtime offers, observed in 2026-10; "not
observed" means nobody has checked it, not that the runtime lacks it, so the
portable fallback applies there:

| Capability | Claude Code | OpenAI Codex | Cursor | GitHub Copilot | pi | Portable fallback |
|------------|-------------|--------------|--------|----------------|----|-------------------|
| Running a skill | `/<name>` from `.claude/skills/`; a plugin's skill as `/<plugin>:<name>` | skills scanned from `.agents/skills/` ([the mirror](#cross-runtime-skill-discovery-the-symlink-mirror)); a plugin's skill asked for by name (`<plugin>:<name>`) | `/<name>` from `.agents/skills/`, `.cursor/skills/`, `.claude/skills/` or `.codex/skills/` | `.github/prompts/*.prompt.md` | not observed | read the skill's `SKILL.md` and follow it |
| Asking the user | the built-in `AskUserQuestion` tool | not observed | not observed | not observed | none built in | a plain-text numbered question with the recommended option first and marked as the default where there is one, then wait |
| A skill's own directory | `${CLAUDE_SKILL_DIR}` filled in `SKILL.md` | not filled in | not observed | not observed | not observed | the skill says what the variable stands for, and the agent replaces it with the absolute path of the directory containing `SKILL.md` |
| A subagent (a second agent for one judgment) | the `Agent` tool (formerly `Task`, still an alias) and a plugin's agents | a subagent given the agent's file as its instructions | not observed | not observed | none built in | for a ruling such as the review arbiter's, the calling session makes the judgment itself with the same rubric; not where the step requires the judgment to stay out of the calling session |
| Denying a command | `permissions.deny` in `.claude/settings.json` | `prefix_rule` in `.codex/rules/*.rules` | not observed | not observed | not observed | none: a written policy is a request, not a control |
| A tool the host injects | present only in a session the injecting launcher or app started | the same | the same | the same | the same | the repository's own script or command |

### Running a skill

Prose that names a skill by its slash command also gives the fallback, in
this order: the runtime's own skill directory (`.agents/skills/<name>/`
where the [mirror](#cross-runtime-skill-discovery-the-symlink-mirror) keeps
one), then a direct read of `SKILL.md`. Resolve the skill's `references/`
and `scripts/` from the skill's own directory, which for a mirrored skill is
the symlink's target, not the mirror. A link to the skill's `SKILL.md`
beside the command is the shortest fallback that works everywhere.

A skill shipped in a plugin runs the way each runtime runs an installed
plugin's skill: `/<plugin>:<name>` in Claude Code, asked for by name
(`<plugin>:<name>`) in Codex. Where neither works, or the skill was
installed by copying or linking its folder into a skill directory, the
fallback is the same as for any skill: the runtime's own skill directory,
then a read of the installed skill's `SKILL.md`. The plugin's installation
notes say where each runtime installs it. The
[lint](reference/skill-invocation-fallback/README.md) leaves plugin
commands out, because the installed `SKILL.md` lies outside the repository
it scans.

Run the lint beside the context-budget checks; it uses only Bun's
built-ins, and needs `lib/cli.ts`, `lib/files.ts`, `lib/findings.ts` and
`lib/markdown-links.ts` when vendored:

```sh
bun jig/modules/M0-instruction-architecture/reference/skill-invocation-fallback/check-skill-invocation-fallback.ts \
  --skills .claude/skills AGENTS.md CONTRIBUTING.md docs .claude/skills
```

### Asking the user

A step that needs a person's answer asks in the first way that applies:

1. **A runner with a [control plane](../../GLOSSARY.md)** (a service that tracks the job and can
   reach a person) parks the job and raises the question there.
2. **Claude Code, in an interactive session that may use it**, uses its
   built-in `AskUserQuestion`; where the session cannot use it, the next
   branch that applies.
3. **Any remaining interactive session** uses its own question tool where it
   has one and its permissions allow it; otherwise it asks a plain-text
   numbered question, the recommended option first and marked as the default
   where there is one (a reply of `default` takes it), and ends its turn.
4. **A run with nobody to answer and no control plane** stops and states the
   question, rather than picking for the user.

A call site that names only `AskUserQuestion` is incomplete: elsewhere it
has no behaviour at all. Plain text is the branch every runtime has, so a
per-runtime picker abstraction adds nothing it does not already cover.

### Deny lists per runtime

A command the team forbids an agent to run is denied in each runtime's own
format. Both formats below were observed in 2026-10.

- **Claude Code**: `permissions.deny` in `.claude/settings.json`, a list of
  tool patterns; a Bash pattern may hold wildcards, so a flag after a
  variable argument can be matched:

  ```json
  {
    "permissions": {
      "deny": ["Bash(git push --force *)", "Bash(git push * --force)"]
    }
  }
  ```

  A `*` matches any text, spaces included, but the spaces around it are
  literal: `Bash(git push * --force)` does not match `git push --force`,
  which needs the first pattern. Claude Code splits a compound command
  (`&&`, `;`, `|`, a subshell, a command substitution) and applies a deny
  rule to each part, and matches past a leading environment-variable
  assignment and a fixed set of wrappers such as `timeout` and `nohup`.
  It does not match the same program written another way: an absolute path
  (`/usr/bin/git push`), a command passed to `sh -c`, or a flag before the
  subcommand (`git -C . push`).

- **OpenAI Codex**: `prefix_rule` entries in `.codex/rules/*.rules`, written
  in Starlark (a small Python-like configuration language). Each rule
  matches the command's argument list, split into words, as a literal prefix
  from its first word; `decision` is `allow`, `prompt` or `forbidden`, and
  where several rules match, the most restrictive wins. The project's rules
  load only once its project layer is trusted.

  ```python
  # Mirrors: <docs/agent-policy.md § Forbidden commands>.
  # Gaps: see that section; a flag after a variable argument is not matched.
  prefix_rule(
      pattern = ["git", "push", "--force"],
      decision = "forbidden",
      justification = "Force-pushing rewrites shared history.",
  )
  ```

What Codex's literal prefix cannot match:

- a flag after a variable argument: `git push origin <branch> --force`;
- a script run through the package manager's `run`: `pnpm run <script>` and
  `bun run <script>` put `run` second, so `["pnpm", "<script>"]` does not
  match them;
- a global flag placed before the verb: `kubectl -n <namespace> patch …`
  needs its own literal rule for each form, since there are no wildcards;
- part of a single word, such as the type in `<type>/<name>`.

Neither format follows the command into a script or an alias. A string
passed to a shell differs: Claude Code does not match into `sh -c`, while
Codex splits a `bash`, `sh` or `zsh` `-c`/`-lc` script made only of plain
words and `&&`, `||`, `;` or `|` into its commands and checks each; a script
with a redirection, a substitution, a variable assignment, a wildcard or
control flow stays one opaque command that only a rule on the shell itself
matches. A deny list is a backstop worth having for the commands that do the
most harm, not a sandbox.

The two formats differ, so each runtime's file is written by hand and kept
in step by convention: every file's header names the one written policy it
mirrors and lists the forms it cannot match, and a change to the policy
changes every file that names it.

### Tools the host injects

A launcher or workspace app may add tools to a session, such as a Model
Context Protocol ([MCP](../../GLOSSARY.md)) server registered in no file of
the repository. Searching the repository finds no trace of it, and the
repository's configuration cannot turn it off or gate it. Such a tool is a
convenience: no gate, hook, script or skill step depends on it. A step that
can use one discovers it in the running session, and treats its absence as
the ordinary case. A tool that looks like a cheaper route to something the
repository already does is the trap: a workspace-diff view lists the
changed files, but the repository's change-impact command is what decides
which checks a change must run.

## Skill discovery controls

The [authoring rules](README.md#skills) say what each control is for; this
is what each runtime offers. Checked against each runtime's documentation in
2026-10.

| Control | Claude Code | Codex |
|---------|-------------|-------|
| List a skill only once a file it is tied to is read | `paths:` in `SKILL.md` frontmatter, globs as for path-scoped rules | none documented: a skill under `.agents/skills` is discovered from the working directory up to the repository root, not scoped to files |
| Started only by the user | `disable-model-invocation: true`: the description leaves the listing, and `/<name>` still runs it | `policy.allow_implicit_invocation: false` in the skill's `agents/openai.yaml`: Codex does not pick it from a prompt, and `$<name>` still runs it. Whether its description leaves the listing is not documented |
| Hidden from the user's menu | `user-invocable: false`: hidden from the `/` menu, while the description stays listed and the model can still invoke it, so it saves no discovery budget. A `/<name>` prompt, typed or passed to `claude -p`, is refused, so a skill an unattended run starts by slash command must not set it | none |

[Claude Code's skills reference](https://code.claude.com/docs/en/skills) and
[Codex's skills guide](https://developers.openai.com/codex/skills) are the
sources. The [discovery-budget check](reference/context-budget/README.md)
counts a `paths:` skill as listed, since it joins the listing mid-session,
and leaves an explicit-only skill out of the listing.

## Model tiers per vendor

The tiers of the [model routing policy](reference/model-routing-policy.md)
are roles; these are the model families that filled them in 2026. Verify
against the vendor's current lineup and pricing before relying on them.

| Tier | Anthropic | OpenAI |
|------|-----------|--------|
| **Judgment** | Claude Fable (`fable`, `claude-fable-5-2`) | Astra (`astra`, `gpt-6.3-astra`) |
| **Strategic** | Claude Opus (`opus`) | Sol (`sol`, `gpt-6.2-sol`) |
| **Execution** | Claude Sonnet (`sonnet`) | Terra (`terra`, `gpt-6.1-terra`) |
| **Scout** | Claude Haiku (`haiku`) | Luna (`luna`, `gpt-6-luna`) |
| **Pin as** | a bare family alias in agent and skill metadata ([below](#family-aliases-and-pins-in-claude-code)); a launched CLI is given the id the alias names in Jig's list | the undated model name, which points at the current snapshot, never a dated snapshot; where a runtime offers neither, one central name the repository maps to a release in a single place |

The `jig` plugin keeps these families, each with the model it names today
and its tier, in one list,
[`plugin/shared/model-families.ts`](../../plugin/shared/model-families.ts),
which a release updates. Jig's routing configuration's model table
(`routing.models` and `routing.stages`, with `routing.model_tiers`, or its
older spelling `routing.family_tiers`, to classify a model the list does not
name or to tier a listed family differently, the Scout restriction still
applying) is the policy's
[routing declaration point](reference/model-routing-policy.md#declaration-points-and-the-baseline),
and its routing loader is that point's check: it reads the list, refuses a
model on a runtime with a list that neither the list nor a
`routing.model_tiers` (or `routing.family_tiers`) entry classifies, maps no complexity tier of an
implementer's route to a Scout family, and gives no tier a Judgment family
by default
([CONFIGURATION.md § `routing`](../../plugin/CONFIGURATION.md#routing)).

Long prompts can cost more than their length suggests: Anthropic's pricing
has billed a request whose prompt passes a length threshold at a higher rate
on some models (pricing documentation, checked 2026-10). That is why the
policy keeps scouts short and bounded; check the vendor's current pricing
page for the thresholds that apply.

### Family aliases and pins in Claude Code

From Claude Code's documentation on model configuration and sub-agents,
checked 2026-10; re-check after a CLI upgrade.

- **The aliases.** An agent's or skill's `model:` front matter takes a bare
  family alias, `fable`, `opus`, `sonnet` or `haiku`, which ordinarily
  resolves to that family's current release (the same-family and
  third-party-provider bullets below give the exceptions). A versioned id
  (`claude-…` with a date or release number) is accepted too, and that is the problem: it freezes the pin.
  `inherit` (in an agent's or a skill's `model:`) keeps the caller's model,
  as an omitted field does for a skill: neither is a pin, so a metadata
  check accepts both and derives no tier from them.
- **Invocation-time overrides.** A `model` passed when a subagent is invoked
  takes precedence over the subagent's `model:` front matter, and `--model`
  sets a spawned CLI's model the same way. A value chosen at the call site
  assigns a model outside the metadata the check reads, so the policy
  forbids it: route through a definition that carries the pin instead. A
  value the caller reads from that checked metadata or skill configuration
  and forwards unchanged declares nothing new and is allowed, and so is the
  model the routing configuration's model table selects, passed only where
  the definition's own `model:` leaves the field open
  ([where a pin and the routing table meet](reference/model-routing-policy.md#where-a-pin-and-the-routing-table-meet)).
- **A subagent in the session's own family.** A family alias in a subagent's
  `model:` front matter, or in the model passed when it is invoked, resolves
  to the session's exact model, not the family's current release, when the
  session already runs a model of that family. A session on an older Opus
  release therefore runs a `model: opus` subagent on that older release too.
  An alias guarantees the current release only where neither this nor a
  provider override applies.
- **Third-party providers.** Through Amazon Bedrock, Google Cloud Vertex AI or
  another provider, an alias may resolve to an older release than it does on
  Anthropic's own API. A deployment there sets the provider's
  `ANTHROPIC_DEFAULT_OPUS_MODEL`, `ANTHROPIC_DEFAULT_SONNET_MODEL` and
  `ANTHROPIC_DEFAULT_HAIKU_MODEL` (and the equivalent for any other family it
  uses) to the intended releases. That is environment configuration, outside
  what a repository's roster check can see. Jig's own launches follow it: a
  family alias goes to the CLI as the id Jig's list names, unless the
  launch environment (the process's, with the `env` blocks of the settings
  layers Claude Code loads over it) sets that family's override (its value is
  given) or a provider switch such as `CLAUDE_CODE_USE_BEDROCK` (the alias is
  given, for the provider to resolve).
- **Session model and pinned model.** The model chosen for a session
  (`/model`) runs the session and every skill that neither declares its own
  `model:` nor hands off to a pinned agent. The two ways to pin differ in how
  long the pin lasts. A subagent, and a skill that runs forked
  (`context: fork`), runs on its pin inside its own context, and the caller
  continues on its own model when it returns. An inline skill's `model:`
  instead switches the session's model for the rest of the current turn: the
  caller keeps running on it, gathering and editing included, until the next
  user prompt restores the session model. So a premium tier meant for one
  call belongs on a subagent or a forked skill, not an inline skill. A forked
  skill with no `model:` of its own but an `agent:` field runs on that
  agent's pin. Choosing
  the session model is a person's own cost and quality decision; moving a pin
  is governed by the policy.
- **Effort.** The `effort:` front matter field sets an agent's or skill's
  effort beside its pin; default effort differs between model generations, so
  a scout sets `effort: low` explicitly.

### Judgment-tier access and data retention

Vendor terms and runtime behaviour that change without notice; each line
carries the date it was observed. Re-check after a CLI upgrade and in each
account before a Judgment-tier layer runs unattended.

- **Data retention (vendor documentation, checked 2026-10).** Anthropic lists
  its Fable models as Covered Models: they require 30-day data retention, zero
  data retention is not available for them, and a request from an
  organisation or workspace whose retention settings do not meet that is
  rejected rather than downgraded
  ([API and data retention](https://platform.claude.com/docs/en/manage-claude/api-and-data-retention#model-specific-data-retention-requirements)).
  An arrangement that keeps other families' payloads unretained does not
  extend to them.
- **Usage credits (observed 2026-10, Claude Code 2.1.x).** The CLI reports
  that a Fable session draws on usage credits rather than the plan's usage
  limits: a separate pool that runs out independently of the plan.
- **Enablement (observed 2026-10, Claude Code 2.1.x).** The CLI may ask for a
  one-time interactive step (`/model fable` in an interactive session) to
  review and enable the model. One headless run that spawned a subagent
  pinned to `fable`, in an account that had never taken that step, completed
  on the Fable model without an error: one data point, in one account and
  build, not a guarantee.
