# One repository of shared agent scaffolding: design

**What problem this solves.** An organization has many code repositories and one set of things its
coding agents should know: how to write a migration, which library to use for dates, how a release
note reads. Today each code repository needs its own copy, the copies drift apart, and nobody can
say which one an agent followed. With this built, the organization keeps one **shared repository**.
Every agent that Jig starts gets the right parts of it, at a version a person approved. A person can
use the same parts in their own session.

This is the first, smaller version of `OP-EXT-16`
([jig#3587](https://github.com/jig-harness/jig/issues/3587)) and of
[the pilot's shared tools](post-hub-providers.md#supply-the-pilots-shared-tools). It extends
[plan.md](plan.md) items 49 and 59. Nothing of it is built: today the
[dispatcher](../packages/dispatcher/src/host/attempt-refusal.ts) and the
[harness](../packages/harness/src/prepare.ts) refuse work that names shared content.

The examples use an invented organization, `acme`, with a shared repository `acme/agent-kit`. Its
folder names are examples and mean nothing to Jig. **The desk** is a person's own session on their
own machine; a **managed run** is one the hub starts. A **drive** is all runs for one pull request,
from the pickup to the merge: repairs, review answers, and a run that waited for a person's answer.

**The first version in short:**

- It delivers **rules, skills and reference texts** to Claude Code, Codex and OpenCode.
- A person approves one commit. A drive keeps the version it started with to its end.
- A run sees only the parts selected for its repository. If it cannot get them, it does not start.
- Jig itself starts **no hook, script or tool server** from the shared repository.

## How the shared repository describes itself

One file, `.config/jig-shared.yaml`, maps the repository's own folders to kinds of content:

```yaml
version: 1
name: acme                      # the prefix of every shared name
entries:
  - kind: rules
    from: handbook/everywhere/*.md
    public: true                # may also reach a public code repository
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

What it means, exactly:

- Patterns are relative to the root and see only files tracked in the approved commit. `ignore`
  applies first.
- For `skills` a pattern names **folders**. Each must hold a `SKILL.md`, and the whole folder with
  all its files is one entry. For `rules` and `references` it names files.
- A file that two entries claim is an error, also when one of them is a skill's folder. So is an
  entry that matches nothing: it is usually a renamed folder.
- `when` limits an entry. Within `repositories` or `paths` one match is enough; if both are given,
  both must match. The scope is always written out, never guessed from a folder's name.
- A skill's name is the `name` in its header and must equal its folder's name, as the open
  [Agent Skills format](https://agentskills.io/specification) asks. Two skills with one name are an
  error, even if no repository gets both. `as: payments` on an entry makes its names start with
  `payments-`.
- Two paths that differ only in upper and lower case are an error: macOS and Windows see one file.
- A link in a skill to a file outside its folder is reported, because that file does not travel.

Three layouts it has to fit:

| Layout | Entries |
| --- | --- |
| One folder with everything inside | `kit/rules/**/*.md` as rules, `kit/skills/*` as skills |
| A folder per team or language | One entry per team, `groups/payments/skills/*`, each with its own `when`, and `as` where two teams use one name |
| A Claude Code plugin marketplace | `plugins/writing/skills/*` for each plugin wanted. Jig does not read `marketplace.json`: plugins it takes from elsewhere, and their hooks, agents and servers, are not carried |

**Without the file** nothing can be approved. `jig shared init` looks for folders with a `SKILL.md`,
lists what else it found, and writes a first manifest for a person to correct. It only proposes,
because such a search also finds examples and plugins nobody switched on.

**Kinds this version cannot use.** One that Jig knows but does not deliver yet, such as `hooks`, is
named as left out. An unknown kind is an error: a typing error would otherwise drop a rule unseen.

`jig shared check` runs all of this in the shared repository's own CI. It executes nothing, so it is
safe on a stranger's pull request. An error makes a version impossible to approve.

## The kinds, and what each agent program does with them

| Kind | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- |
| **Rules**: text that always applies | In the text | In the text | In the text |
| **Rules for some paths** | One line in the index: "before you change `**/*.py`, read …" | The same | The same |
| **Skills**: a folder with `SKILL.md`, used when needed | A generated plugin folder, `--plugin-dir`; called `acme:release-notes` | One line in the index with name, purpose and path | The `skills` setting; called `acme-release-notes` |
| **References**: long texts | One line in the index | The same | The same |
| Agents: a named helper with its own instructions | Later: the plugin folder | Later: `agents.<name>.config_file` | Later: the `agents` setting |
| Commands: a prompt a person starts | Later: the plugin folder | None: its [custom prompts](https://learn.chatgpt.com/docs/custom-prompts) are deprecated and per person, so it becomes a skill | Later: the `commands` setting |
| Hooks, and scripts Jig runs | Later. They would run as soon as the plugin loads | Later. Need a person's review per hook | Later. Its hooks are plugins, which are code |
| Tool servers (MCP) | Last, through a broker | The same | The same |

**The text and its index.** Jig writes one text for a run: the order of who wins, the rules, and the
index, which lists the name, purpose and path of everything else the run may read.

- **In a managed run** it is a section of the work prompt, for all three programs, beside the
  sentence that sends the agent to the repository's instructions. As a system prompt it would rank
  above them, against the order below.
- **At the desk** it goes through what each program offers: a file for Claude Code
  (`--append-system-prompt-file`) and OpenCode (`instructions`), the argument
  `developer_instructions` for Codex. There it does rank higher, and only its own words put the
  repository first.

**What gets translated.** A skill's text stays as written. Its header keeps `name`, `description`,
`license`, `compatibility` and `metadata`. Jig drops other fields, which grant tools, choose a model
or start hooks in one program, and the check names them. Where the prefix becomes part of the name
(OpenCode), Jig changes folder and header together in the generated copy.

**A fourth program.** Each program's entry in [`tools.ts`](../packages/harness/src/tools.ts) gains
one function ([ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)). It takes the
selected parts and returns arguments, settings, mounts and what it could not deliver. No caller
changes. A program without it, at first Antigravity, cannot take work that needs shared content.

## Which parts reach which run, and what wins

An entry without `when` goes to every run. `repositories` decides **what the run can see at all**:
the harness copies only the selected entries into the attempt's folder, and an isolated agent sees
that folder and not the cache. `paths` is **reading advice**, not protection: when a run starts, Jig
often does not know which files it will change.

When texts disagree, the first of these wins:

1. Jig's own rules for the run: what it may publish, its time limit.
2. The code repository's instructions, read from the base commit as today.
3. The shared rules.
4. The procedure the run follows.

The code repository knows its own code, so it wins over the shared one. An agent can still misread
the order. **A rule nobody may break belongs in a required check**, not in a text. The prefix keeps
shared names apart from others, and `jig` is refused as one. If a person at the desk already has a
skill called `acme-release-notes`, `start` names both and starts nothing.

## Versions

**A version** is a source, a full commit and a digest over the content: for every delivered file,
its path, mode and hash, by
[the protocol's recipe](hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions).
It refuses symbolic links and paths that leave the repository. A branch or tag is never a version.

**Taking a new one.** `jig shared approve <commit>` fetches the commit, runs the check, and shows
what changed and **everything left out**. The person confirms, and the command records source,
commit, digest, person and time. **Going back** is the same command with an older commit. Nothing
follows the default branch by itself.

**A drive keeps one version.** The hub notes it at the drive's first offer and names it in every
later one, so an answer to a review follows the same rules as the code. A new approval, or going
back, applies to drives that start afterwards.

**Withdrawing** is for a version that does harm. `jig shared withdraw <commit>` is the only thing
that changes a drive's version:

- The hub makes no more offers with it and refuses to let a machine claim an open one, also where
  the content is cached.
- Drives that held it wait. With `--use <approved commit>` they go on with that one, and their
  record shows the change.
- Runs in progress are not stopped. Work lists them, and a person stops them. A run whose claim was
  just accepted is one of them.

**Who may do this.** The hub's operator approves and withdraws for the hub, and each person for
their own desk, which the hub's withdrawal does not reach. Each machine adds limits the hub cannot
lift: which shared repository it accepts, and for which code repositories.

Today's protocol design puts the version into each code repository's reviewed policy (`OP-EXT-16`,
`OP-ID-10`): a hundred repositories, a hundred pull requests for one new rule. This design moves it
to the hub's operator. That needs **its own decision record** before step 3: *who may set, limit and
withdraw the shared version*. It also decides whether a code repository must agree first.

## Delivery

Three ways, and a fourth that is out:

| Way | Cost | Where it fails |
| --- | --- | --- |
| **A. Each program's own plugin system.** The shared repository is published as a plugin | Three packagings to maintain. Claude Code installs per person or per project, Codex can pin a marketplace to a commit | Every person or machine sets it up and updates it. Hooks arrive with it. An OpenCode plugin is code. Jig's managed Codex runs have plugins switched off |
| **B. Files prepared for one run**, handed over by flags and settings | One small adapter per program, retested when a program changes | A program without such a flag gets less |
| **C. A folder with an index** | One text for all programs | The agent must decide to read. No native skill list |
| **D. Copies in the checkout**, hidden from git | None at first | Can end up in a patch, and the harness refuses a checkout with extra files |

**The choice is C as the base, with B on top where a program offers it.** Claude Code and OpenCode
also list the skills natively. Codex starts with the index. Its own list also shows the checkout's
skills, which can be a stranger's. A setting per path hides those
([tried](#what-was-tried-and-what-was-only-read)), but the list carried no descriptions, so it is
worth less than the index.

Who does what:

- **The hub** holds which shared repository and version applies, and for which repositories. Each
  offer of work names it. It never reads or stores the content.
- **The dispatcher's machine** (GitHub only at first) names, in its own `host.json`, the shared
  repository it accepts and a clone of it, as it does for code repositories. It fetches with **the
  machine's own Git sign-in**; no new credential is made, and the agent gets none. Before it claims
  the work it checks source, commit, digest and limits, and unpacks to
  `~/.jig/shared/<source>/<commit>-<digest>/`.
- **The harness** checks the digest again, copies the selected parts into the attempt's own folder,
  builds the program's files there, and mounts it read-only into
  [the agent's isolation](../packages/README.md#the-agents-isolation), outside the checkout. So `git
  status` and the patch stay clean.
- **A person at the desk**, the only place without a hub, runs `jig shared start claude` (or
  `codex`, `opencode`) in a checkout. It reads the remote, picks the parts for that repository and
  starts the person's own program with them, joined with the person's own settings. It uses their
  Git sign-in and a version they approved on that machine. A program started another way gets
  nothing. `jig run` uses the same version, for Claude Code only: it refuses the other two today.

**When GitHub does not answer,** a machine that has the version may use it. It noted, when it
fetched, that the commit was in the default branch's history, and it checks the digest at every use.
Whether the version is still approved comes from the hub with each claim. At the desk the approval
lies on the same machine.

## Trust

**A text instructs an agent, and a script executes. Both can do harm,** within what the agent can
reach:

- **In a managed run:** the checkout, the code repository's whole Git history, the selected shared
  parts and the proposed patch. No network but the model, no credential but its own model sign-in,
  no publishing. Review and checks of the pull request stand behind it.
- **At the desk:** whatever the person's program allows, up to their files and sign-ins. Only their
  approval of the version and the program's own questions stand behind it.

**What may execute**

- **Hooks and tool servers: nothing.** Jig builds the plugin folder itself and never copies a hook,
  an MCP file or a manifest into it. It does not switch hooks off as a whole, because Jig's own
  guards are hooks.
- **Commands inside a skill's text.** Claude Code runs a line like `` !`command` `` when a skill
  loads, before the model sees it. Such a line is an error in the check. A managed run also sets
  `disableSkillShellExecution`.
- **Scripts beside a skill.** An agent with a shell can run any file it can read, so "delivered but
  not executable" would be a false promise; at the desk it has the person's rights. Until
  [the owner decides](#questions-for-the-owner), a skill may hold only Markdown, plain text and
  pictures, by a fixed list of extensions and without an executable mode or a `#!` first line. A
  skill with any other file is left out whole, and so is such a reference. The approval names them.
  Text can still hold commands that an agent types itself.

**A stranger's pull request**

- *In the shared repository:* it changes nothing until somebody merges it and a person then approves
  the commit. GitHub also serves an unmerged pull request's commit, so the approval **and** each
  machine check that the commit is in the default branch's history.
- *In a code repository:* it cannot choose, change or switch off the shared content, because the hub
  chooses and not the checkout. Its own skills stay unused in managed runs, as today; at the desk
  they load as always.

**Private text and a public code repository.** An agent can repeat what it read in a public pull
request. So a private shared repository reaches a public code repository only if **both** hold: a
person named that pair in the hub's settings, and the entry says `public: true`. Everything else is
left out before the run starts, index lines included. If Jig cannot tell whether a repository is
public, it counts as public. At the desk the same holds, and the person names the pair.

**Secrets.** The check refuses content that looks like a credential, and names the file but not the
value. It will miss some, so nothing in the shared repository may be secret. The selected parts go
to the run's model provider, as the code does. The hub and its logs see names, commits and digests.

## When something is wrong

A run never starts without the shared content it should have. It waits, and Work shows the reason:

| What happened | What Jig does | What a person reads |
| --- | --- | --- |
| GitHub does not answer, and the version is on the machine | Runs | Nothing |
| It does not answer, and the version is not there | Another machine may take the work, else Jig tries again, less often each time | "Shared content acme@3f2a91c is not on this machine, and GitHub did not answer" |
| Commit missing, not merged, source not accepted, or the digest differs | Waits for a person | Which of these, and the command that shows more |
| No version is approved, or a drive's version was withdrawn | No offer is made | "No approved version of acme/agent-kit", or the withdrawn commit and who withdrew it |
| Too big, or two entries with one name | The approval refuses | The limit and the largest files, or both paths |
| No program here can take shared content | Waits | "No runner here can use shared content" |
| Something is missing that the approval did not name | Does not start | The part and the program |

The run's record repeats what the approval left out. At the desk, `start` prints the same reasons
and starts nothing, unless told `--without-shared`.

**Limits**

- A version: 500 files, 5 MiB, 1 MiB for one file, 64 KiB for the manifest. Each Git call has a time
  limit ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)).
- The text: 32 KiB of rules and 16 KiB of index. Every run pays for both, about 12,000 tokens.
- A managed run and a file have no command line limit. Only Codex at the desk has one: Linux takes
  128 KiB in one argument, Windows 32,767 characters for the whole command line and 8,191 through a
  `.cmd` file. If the finished command line does not fit, Codex gets the order and one line that
  names the file, and `start` says so.

## What it reuses of the protocol, and what must change

- `contextBundles[]` on an offer names repository, commit, digest and `role`. A version sends one
  item for each role it uses (`rules`, `skills`, `docs`), with an ID such as `acme.rules`. Its
  digest covers the manifest and all files of that role, before any selection.
- `contextMounts[]` on a work order names the folders, without repository or digest. The harness
  matches each to the order's `contextBundles[]` by ID, commit and role, and refuses a missing,
  extra or double one.
- `work.result.executionMeta.appliedContextBundles[]` records what ran. The digest of the selected,
  generated files and the left-out list stay in the attempt's local record at first.

Two changes belong to the first version. Both only add optional fields
([ADR-0020](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md)) and must work beside
an older hub or machine ([ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md)):

1. **A machine says that it can take shared content.** The hub offers such work to no other machine.
2. **`bundle-unavailable` gets a cause from a closed list, and the hub acts on it.** Today the hub
   asks a machine that declined for this reason again only after that machine's dispatcher restarts.
   A cause that passes gets a time for the next try; the others wait for a person or a new version.

## Build order

One approved change reaches every repository's next drive. Each step ships alone:

1. **The checker:** the manifest, `jig shared init` and `check`, the digest and the limits, with
   fixed test repositories for the three layouts. It also counts the skills that carry scripts.
2. **The desk:** `approve`, `withdraw` and `start` with the three adapters, tested on Linux, macOS
   and Windows with spaces, other alphabets and long texts. Useful without a hub.
3. **Managed runs:** the decision record first, then the protocol fields with nothing using them,
   then offers for one small repository on Linux, beside an older machine. Done when a rule and a
   skill reach a real run of each program, a repository's contradicting rule wins, the patch is
   clean, a withdrawal between offer and claim holds, and each row of the failure table has a test.

**Later, in this order:** agents and commands, and selection by kind of work; then hooks and scripts
that Jig starts, each approved by name and digest and run as a
[procedure](../docs/adr/ADR-0032-procedure-permissions.md), and hosts other than GitHub; last, tool
servers through a broker on the machine, read-only first, approved per machine.

**What waits for Jira, Okta or teams: nothing in the first version.** The approver is the operator
on the hub's machine, and one hub has one shared repository. Later, approving in the browser needs
company sign-in, and content for one team needs
[teams](https://github.com/jig-harness/jig/issues/3586). Step 3 has another gate:
[scoped activation](https://github.com/jig-harness/jig/issues/3582), still open until the operator
records its evidence. Steps 1 and 2 do not need it.

## Questions for the owner

1. **Who wins when a shared rule and the code repository disagree?** Recommended: the code
   repository; what must hold goes into a required check. The order in the text depends on it.
2. **May skills bring scripts in the first version?** Two views; the owner decides. Until then such
   skills are left out.
   - *Yes, in managed runs, once the machine's settings accept them, off by default.* An agent in
     the isolation can already run the checkout's own code, a stranger's included, so an approved
     script gives it no new reach. Many useful skills carry a small script and would otherwise be
     missing whole. The approval shows every script that is new or changed.
   - *No, none in the first version.* A setting for the whole machine says nothing about what one
     script does, and nobody can tell from a file that it is safe. Jig's rule for
     [procedures](../docs/adr/ADR-0032-procedure-permissions.md) keeps "these are the approved
     bytes" apart from "this may run", and would need an amendment. Text alone already ends the
     copying, and scripts can follow with a named start point and limits of their own.
3. **Is one approval per version for the whole hub enough?** Recommended: yes, by the hub's
   operator, who also withdraws. Approval on every machine is safer against a taken-over hub, but
   each update then needs a visit to each machine.
4. **Is `jig shared start` enough for a person's own session?** Recommended: yes at first. Links in
   the person's home folder also reach desktop apps, but apply to every repository there.
5. **May a private shared repository serve a public code repository?** Recommended: only for pairs a
   person names, and then only the parts marked `public: true`.
6. **Must agents and commands be in the first version?** Recommended: no, unless this test says yes:
   *a workflow the team uses every week cannot be done on all three programs with rules, skills and
   references alone, because it calls a named agent or command.* An agent costs three adapters, and
   tests that work is really handed over and that the helper gets no more rights than the run. A
   command costs two adapters, a skill in its place for Codex, and a rule for its arguments; a
   managed run never needs one. If yes, both come as text only.

## What was tried, and what was only read

Tried on 26 December 2026 on Linux with Claude Code 2.1.354, Codex 0.180.0 and OpenCode 2.6.7,
against a local stand-in for the model: this shows what arrives, not how well a model follows it.

- **Claude Code**, with user, project and local settings off as in a managed run: `--plugin-dir`
  delivered a skill, an agent and a command. **It also ran the plugin's `SessionStart` hook** and,
  when the skill was called, its `` !`command` `` line. `disableAllHooks` stopped the first and
  `disableSkillShellExecution` the second. The checkout's own skill was not listed.
- **Codex**, with the managed run's flags: `developer_instructions` and `agents.<name>.config_file`
  arrived. With its skill list on, a skill in `~/.agents/skills` was listed, **and so was the
  checkout's own**. The list held no descriptions. A `skills.config` rule with that skill's path and
  `enabled=false` took it off the list.
- **GitHub** served the commit of a closed, unmerged pull request to a plain `git fetch`.
- **OpenCode**, with project settings off: `skills`, `instructions` and `agents` given in
  `OPENCODE_CONFIG_CONTENT` arrived, and the checkout's skill and `AGENTS.md` did not.

Only read, on the same day: Claude Code's [skills](https://code.claude.com/docs/en/skills),
[plugins](https://code.claude.com/docs/en/plugins-reference) and
[flags](https://code.claude.com/docs/en/cli-reference); Codex's
[skills](https://learn.chatgpt.com/docs/build-skills), [hooks](https://learn.chatgpt.com/docs/hooks)
and [settings](https://learn.chatgpt.com/docs/config-file/config-reference); OpenCode's
[skills](https://opencode.ai/docs/skills/), [commands](https://opencode.ai/docs/commands/) and
[plugins](https://opencode.ai/docs/plugins/); and
[the Windows limit](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw).

Not tried: a full run inside the isolation, macOS, Windows, OpenCode commands and MCP servers, and
whether a model follows the order when a shared rule and a repository's rule disagree.

## Left out

- **Unsafe:** following a branch by itself, running its hooks, installing packages it names.
- **Copying content into code repositories**, also as automatic pull requests: copies drift.
- **Several shared repositories for one hub.** That needs an order between them.
- **Removing old versions from a machine.** Each is at most 5 MiB. `jig gc` may do it once it can
  prove that no approved version, waiting drive, open offer, fetch or desk session uses one.

## Review

On 2026-12-26 an independent reviewer with fresh context examined the design at
`d55c19579aa9b0c5157b1ce9b31472a2c2740892`
([the reading](https://github.com/jig-harness/jig/pull/5428#issuecomment-8091064644)): right with
changes. The text since then has not been read independently.
