# One repository of shared agent scaffolding: design

**What problem this solves.** An organization has many code repositories and one set of things its
coding agents should know: how to write a migration, which library to use for dates, how a release
note reads. Today each code repository needs its own copy, the copies drift apart, and nobody can
say which one an agent followed. With this built, the organization keeps one **shared repository**.
Every agent that Jig starts gets the right parts of it, at a version a person approved, and the code
repository holds no copy. A person can use the same parts in their own session.

This is the first, smaller version of `OP-EXT-16`
([jig#3587](https://github.com/jig-harness/jig/issues/3587)) and of
[the pilot's shared tools](post-hub-providers.md#supply-the-pilots-shared-tools). It extends
[plan.md](plan.md) items 49 and 59. Nothing of it is built. Today the dispatcher declines an offer
that names shared content
([`attempt-refusal.ts`](../packages/dispatcher/src/host/attempt-refusal.ts)), and the harness
refuses a work order with a mounted folder ([`prepare.ts`](../packages/harness/src/prepare.ts)).

The examples use an invented organization, `acme`, with a shared repository `acme/agent-kit`. Its
folder names are examples and mean nothing to Jig.

## The first version in short

- It delivers **rules, skills and reference texts** to Claude Code, Codex and OpenCode.
- A person approves one commit. Runs use exactly that commit until a person approves another.
- Jig itself starts **no hook, script or tool server** from the shared repository.
- A run that should have shared content and cannot get it does not start, and says why.

## How the shared repository describes itself

One file, `.config/jig-shared.yaml`, maps the repository's own folders to kinds of content:

```yaml
version: 1
name: acme                      # the prefix of every shared name
entries:
  - kind: rules
    from: handbook/everywhere/*.md
  - kind: rules
    from: handbook/python/*.md
    when: { paths: ["**/*.py"] }
  - kind: skills
    from: playbooks/*           # each folder holds a SKILL.md
    when: { repositories: ["acme/shop-*"] }
  - kind: references
    from: background/**
ignore: ["**/drafts/**"]
```

`from` is a pattern relative to the root. A file belongs to the first entry that matches it. An
entry that matches nothing is an error, because it is usually a renamed folder.

**Without the file** Jig takes only what it can recognize by form, wherever it lies: a folder with a
`SKILL.md`, the file of the open [Agent Skills format](https://agentskills.io/specification). It
lists everything else it found as "not used". An `AGENTS.md` or `CLAUDE.md` in the shared repository
is not taken as a rule: it is about working on that repository. `jig shared init` writes a first
manifest from what it finds, for a person to correct.

**Kinds this version cannot use.** A kind Jig knows but does not deliver yet, such as `hooks`, is
allowed. The approval and every run's record name it as left out. A kind Jig does not know makes the
version impossible to approve, because a typing error would otherwise drop a rule unseen.

`jig shared check` runs all of this in the shared repository's own CI. It reads files and executes
nothing, so it is safe on a stranger's pull request.

## The kinds, and what each agent program does with them

| Kind | What it is | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- | --- |
| **Rules**: text that always applies | Markdown | Added to the system prompt (`--append-system-prompt`) | `developer_instructions` | A file named in `instructions` |
| **Rules for some paths** | The same, with `when.paths` | One line in the index: "before you change `**/*.py`, read …" | The same | The same |
| **Skills**: a procedure used when needed | A folder with `SKILL.md` | A generated plugin folder, `--plugin-dir`; called `acme:release-notes` | One line in the index with name, purpose and path | The `skills` setting; called `acme-release-notes` |
| **References**: long texts | Any text file | One line in the index | The same | The same |
| Agents: a named helper with its own instructions | Later step | The same plugin folder | `agents.<name>.config_file` | The `agents` setting |
| Commands: a prompt a person starts | Later step | The same plugin folder | None: its [custom prompts](https://learn.chatgpt.com/docs/custom-prompts) are deprecated and per person, so it becomes a skill | The `commands` setting |
| Hooks, scripts Jig runs | Later step | Would run as soon as the plugin loads | Need a person's review per hook | Its hooks are plugins, which are code |
| Tool servers (MCP) | Last step | Through a broker | Through a broker | Through a broker |

**The index** is one generated text: the name, the purpose and the path of everything the run may
read. It goes where the rules go. Any program that takes a text and can read a file can use it.

**What gets translated.** A skill's text stays as written. Its header keeps `name`, `description`,
`license`, `compatibility` and `metadata`. Other header fields grant tools, choose a model or start
hooks in one program only, so Jig drops them, and the check and the run's record name them.

**A fourth program.** Each program has one entry in the harness's table
([`tools.ts`](../packages/harness/src/tools.ts)), as
[ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md) asks. The entry gains one
function. It takes the prepared folder and returns arguments, settings, mounts and a list of what it
could not deliver. No caller changes. A program without the function cannot take work that needs
shared content; Antigravity starts in that group.

## Which parts reach which run, and what wins

An entry without `when` goes to every run. `repositories` limits it to code repositories by name,
and `paths` to work on matching files. When a run starts, Jig often does not know yet which files it
will change, so a rule for paths is announced in the index and read when needed. Selection by kind
of work (pickup, repair, review) is a later step.

When texts disagree, the first of these wins:

1. Jig's own rules for the run: what it may publish, its time limit.
2. The code repository's instructions, read from the base commit as today.
3. The shared rules.
4. The procedure the run follows.

The code repository wins over the shared one because it knows its own code. The prompt states this
order; an agent can still misread it. **A rule nobody may break belongs in a required check**, not
in a text. All shared names carry the prefix, so a shared skill cannot replace a skill of the code
repository or of Jig. The prefix `jig` is refused. Two shared skills with one name make the version
impossible to approve.

## Versions

**A version** is a full commit and a digest over the content: for every delivered file, its path,
mode and hash. The recipe is
[the protocol's](hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions).
It refuses symbolic links and paths that leave the repository. A branch or tag is never a version.

**Taking a new one.** `jig shared approve <commit>` fetches the commit, runs the check, and shows
the difference from the approved version. Files that can execute are listed first. The person
confirms, and the command records commit, digest, person and time: on the hub's machine for its
runs, on a person's machine for that person. Nothing follows the default branch by itself. **Going
back** is the same command with an older commit.

**A running session** keeps the version it started with. Its folder is named after the commit and is
never changed in place. The next run takes the new version, so two repair rounds on one pull request
can use different ones; each records its own. **Withdrawing** a version (`jig shared withdraw`)
stops new runs with it, also where it is cached. Runs in progress must be stopped by hand.

## Delivery

### Three ways, and a fourth that is out

| Way | Cost | Where it fails |
| --- | --- | --- |
| **A. Each program's own plugin system.** The shared repository is published as a plugin | Three packagings to maintain. Installed per machine and per person | One repository gets it only through settings of its own. Versions drift between machines. Hooks arrive with it. An OpenCode plugin is code. Jig's managed Codex runs have plugins switched off |
| **B. Files prepared for one run**, handed over by flags and settings | One small adapter per program, retested when a program changes | A program without such a flag gets less |
| **C. A mounted folder with an index** | One text for all programs | The agent must decide to read. No native skill list |
| **D. Copies in the checkout**, hidden from git | None at first | Mixes with a pull request's own files, can end up in a patch, and the harness refuses a checkout with extra files |

**The choice is C as the base, with B on top where a program offers it.** One read-only folder and
one index work everywhere. Claude Code and OpenCode also list the skills natively. Codex stays with
the index: its skill list can only be switched on together with that of the checkout
([tried](#what-was-tried-and-what-was-only-read)). An organization can still publish its skills as a
plugin (A), since they stay in the open format; Jig does not manage that.

### Who does what

- **The hub** holds which shared repository and version applies, for all its repositories or a list.
  Each offer of work names it. The hub never reads or stores the content.
- **The dispatcher's machine** names, in its own `host.json`, the shared repository it accepts and a
  clone of it, as it does for code repositories. It fetches with **the machine's own Git sign-in**,
  which needs read access to that one repository. No new credential is made, and the agent gets
  none. Before it accepts the work it checks the commit, the digest and the limits, and unpacks to
  `~/.jig/shared/<commit>/`.
- **The harness** checks the digest again, builds the program's files in the attempt's own scratch
  folder, and mounts both read-only into
  [the agent's isolation](../packages/README.md#the-agents-isolation), outside the checkout. So
  `git status` and the patch stay clean.
- **A person at the desk** runs `jig shared start claude` (or `codex`, `opencode`) in a checkout. It
  reads the remote, picks the parts for that repository and starts the person's own program with the
  same files, joined with the person's own settings. It uses their Git sign-in, and a version they
  approved on that machine. It needs no hub, and `jig run` uses the same version. A program started
  another way gets nothing.

There is no dispatcher without a hub on `main`: the standalone one is retired. "Without a hub"
therefore means the desk. GitHub is the only host at first.  `jig gc` removes cached versions that
nobody uses, except the previous one.

## Trust

**A text instructs an agent, and a script executes. Both can do harm.** A harmful rule can make an
agent write harmful code. What limits it is what the agent can reach.

| | A managed run | A session at the desk |
| --- | --- | --- |
| What a harmful text can reach | The checkout and the proposed patch. No network but the model, no credential but its own model sign-in, no publishing | Whatever the person's program allows, up to their files and sign-ins |
| What stands behind it | Review and checks of the pull request | The person's approval of the version and their program's own questions |

**What may execute**

- **Hooks and tool servers: nothing.** Jig builds the plugin folder itself and never copies a hook,
  an MCP file or a manifest into it.
- **Commands inside a skill's text.** Claude Code runs a line like `` !`command` `` when a skill
  loads, before the model sees it. Such a line makes the version impossible to approve. The run also
  sets `disableSkillShellExecution`.
- **Scripts beside a skill.** An agent with a shell can run any file it can read, so "delivered but
  not executable" would be a false promise. A skill that carries a file that can execute (by mode,
  first line or extension) is left out whole, and named, unless the machine's own settings accept
  scripts. In a managed run such a script stays in the isolation. At the desk it has the person's
  rights.

**Who approves.** The person who runs the hub approves for its runs, and each person for their own
desk. The machine adds limits the hub cannot lift: which shared repository, and whether scripts are
accepted. A changed script is a changed digest, and needs a new approval like any other change.
There is no lighter path for "only text".

**A stranger's pull request**

- *In the shared repository:* it changes nothing until somebody merges it and a person then approves
  the commit. GitHub also serves an unmerged pull request's commit from the base repository. So the
  approval **and** each machine check that the commit is in the default branch's history. A swapped
  commit ID cannot bring unmerged content in.
- *In a code repository:* it cannot choose, change or switch off the shared content. The choice is
  read from the hub, never from the checkout. The pull request's own skills stay unused in managed
  runs, as today. At the desk the person's program reads the checkout as it always does.

**Secrets and private text.** The check refuses content that looks like a credential, and names the
file but not the value. It will miss some, and an agent can read all shared content, so none may be
secret. **Private text can also leak through an agent's own words** into a public pull request. So
the hub refuses settings that pair a private shared repository with a public code repository, until
they name that pair or leave the public one out. The hub and its logs see names, commits and
digests.

**Unsafe, and left out:** following a branch automatically, running hooks from the shared
repository, installing packages it names, and any promise that a rule in a text is obeyed.

## When something is wrong

A run never starts without the shared content it should have. It waits, and Work shows the reason:

| What happened | What Jig does | What a person reads |
| --- | --- | --- |
| The forge cannot be reached, and the version is cached | Runs. The content is checked by its digest | Nothing |
| It cannot be reached, and nothing is cached | Declines before claiming, tries again later | "Shared content acme@3f2a91c is not on this machine, and GitHub did not answer" |
| Commit missing, not merged, or the digest differs | Declines, does not retry by itself | Which of these, and the command that shows more |
| No version is approved | No offer is made | "No approved version of acme/agent-kit" |
| Too big | The approval refuses | The limit and the largest files |
| Two entries with one name | The approval refuses | Both paths |
| The program cannot take shared content | Another runner takes the work, else it waits | "No runner here can use shared content" |
| Some parts are left out | Runs | The run's record lists each part and why |

The limits are 500 files and 5 MiB for a version, 32 KiB for all rules that always apply, and 16 KiB
for the index: every run pays for both, and they travel as one program argument beside the
[brief guidance](../packages/hub/README.md#brief-guidance-by-model-family-and-stage). At the desk,
`jig shared start` prints the same reasons and starts nothing; `--without-shared` starts the program
without the content.

## What it reuses of the protocol, and what should change

The existing fields carry the first version:

- `contextBundles[]` on an offer names repository, commit, digest and `role`. A version sends one
  entry for each role it uses (`rules`, `skills`, `docs`), with an ID such as `acme.rules` and the
  digest of its files and the manifest.
- `contextMounts[]` on a work order names the read-only folders.
- `work.decline` has the reason `bundle-unavailable`.
- `appliedContextBundles[]` on a result records what ran, so
  [`model-performance`](../packages/hub/README.md#compare-models-by-kind-of-work) can later compare
  versions as it compares guidance.

**One change belongs to the first version:** `bundle-unavailable` gets a cause from a closed list.
Without it Work cannot name what is wrong.

These can change later:

- **`role` on a bundle.** One repository holds several kinds and its manifest names them. One entry
  per version without a role is simpler.
- **What was left out** needs a field on the result. Until then it is in the attempt's local record.
- **A machine should report the versions it holds**, as it reports its PostgreSQL versions, so that
  the hub offers work only where the version is.
- The extension's catalog entry says pins advance through each code repository's own policy
  (`policy.sync`). With a hundred repositories that is a hundred pull requests for one new rule. The
  pin belongs to the hub's settings.

## Build order

**The first version** is worth having because one approved change to a rule or skill reaches every
repository's next run. Each step can ship alone:

1. The manifest, `jig shared init` and `jig shared check`, the digest with fixed test values, and
   the limits.
2. `jig shared approve`, `withdraw` and `start` at the desk, with the three programs' adapters. This
   is useful without a hub.
3. Managed runs: the hub's setting and offers, the cause of a decline, the dispatcher's fetch and
   checks, the harness's mounts, the record. Done when one rule and one skill reach a real run of
   each program, the patch is clean, and each row of the failure table has a test.

**Later, in this order:**

1. Agents, commands, selection by kind of work, the later protocol changes, and the approved version
   and its approver on a page.
2. Hooks and scripts that Jig starts, each approved by name and digest and run as a
   [procedure](../docs/adr/ADR-0032-procedure-permissions.md), and hosts other than GitHub.
3. Connectors: tool servers through a broker on the machine, read-only first, approved per machine.

**What waits for Jira, Okta or teams: nothing in the first version.** The tracker plays no part in
the choice of content. The approver is the operator on the hub's machine and needs no company
sign-in. One hub has one shared repository, so teams are not needed. These later parts do wait:
approving in the browser needs roles for people, which company sign-in brings; content for one team
needs [teams](https://github.com/jig-harness/jig/issues/3586); and selection by a Jira field needs
Jira. The issue also names scoped activation as its blocker. The hub now
[runs Jig's own work](plan.md#64-the-hosted-hub-in-daily-use), so a person should confirm that it is
gone.

## Questions for the owner

1. **Who wins when a shared rule and the code repository disagree?** Recommended: the code
   repository; what must hold goes into a required check. The order in the prompt depends on it.
2. **May skills bring scripts in the first version?** Recommended: yes in managed runs, once the
   machine's settings accept them, and off by default. If no, skills with scripts wait for the
   second later step.
3. **Is one approval per version for the whole hub enough?** Recommended: yes. Approval on every
   machine is safer against a taken-over hub, but each update then needs a visit to each machine.
4. **Is `jig shared start` enough for a person's own session?** Recommended: yes at first. Linking
   the skills into the person's home folder also reaches desktop apps, but applies to every
   repository on the machine. Step 2 of the first version depends on it.
5. **May a private shared repository serve a public code repository?** Recommended: only for pairs a
   person names. The hub's setting depends on it.

## What was tried, and what was only read

Tried on 26 December 2026 on Linux with Claude Code 2.1.354, Codex 0.180.0 and OpenCode 2.6.7. Each
ran with an empty home folder against a local stand-in for the model, which recorded what the
program sent. So this shows what reaches the model, not how well a model follows it.

- **Claude Code**, with user, project and local settings off as in a managed run: `--plugin-dir`
  delivered a skill, an agent and a command. **It also ran the plugin's `SessionStart` hook** and,
  when the skill was called, its `` !`command` `` line. `disableAllHooks` stopped the first and
  `disableSkillShellExecution` the second. The checkout's own skill was not listed.
- **Codex**, with the managed run's flags: `developer_instructions` and `agents.<name>.config_file`
  arrived. With its skill list on, a skill in `~/.agents/skills` or `/etc/codex/skills` was listed,
  **and so was the checkout's own**, which can be a stranger's. The list held no descriptions.
- **GitHub** served the commit of a closed, unmerged pull request of this repository, its branch
  deleted, to a plain `git fetch` by commit ID.
- **OpenCode**, with project settings off: `skills`, `instructions` and `agents` given in
  `OPENCODE_CONFIG_CONTENT` arrived, and the checkout's skill and `AGENTS.md` did not.
- **All three** found a skill folder linked into the person's home folder.

Only read, on the same day:

- Claude Code: [skills](https://code.claude.com/docs/en/skills),
  [plugin manifest](https://code.claude.com/docs/en/plugins-reference),
  [subagents](https://code.claude.com/docs/en/sub-agents) (a plugin's agent cannot bring hooks, tool
  servers or a permission mode), [memory](https://code.claude.com/docs/en/memory).
- Codex: [AGENTS.md](https://learn.chatgpt.com/docs/agent-configuration/agents-md) (32 KiB by
  default), [skills](https://learn.chatgpt.com/docs/build-skills),
  [subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents),
  [hooks](https://learn.chatgpt.com/docs/hooks) (a new or changed hook is skipped until reviewed).
- OpenCode: [skills](https://opencode.ai/docs/skills/) (the source registered last wins a shared
  name), [rules](https://opencode.ai/docs/rules/), [commands](https://opencode.ai/docs/commands/)
  (shell lines run outside the agent's permissions), [plugins](https://opencode.ai/docs/plugins/).

Not tried: a full run inside the isolation, macOS, Windows, OpenCode commands and MCP servers.

## Left out

- **Copying content into code repositories**, also as automatic pull requests: copies drift.
- **Several shared repositories for one hub.** That needs an order between them.
