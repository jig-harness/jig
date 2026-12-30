# One repository of shared agent scaffolding: design

**What problem this solves.** An organization has many code repositories and one set of rules,
skills and reference texts its coding agents should follow. Today each repository keeps its own
copy, copies drift apart, and nobody can tell which version an agent used. With this built, the
organization keeps one **shared repository**. Every agent Jig starts gets the admitted parts at a
person-approved version, and a person can use the same parts at their desk.

This is the first, smaller version of `OP-EXT-16`
([jig#3587](https://github.com/jig-harness/jig/issues/3587)) and
[the pilot's shared tools](post-hub-providers.md#supply-the-pilots-shared-tools), extending
the [hub](control-plane.md) (retired item 49) and [plan item 59](plan.md). Nothing is built yet: the
[dispatcher](../packages/dispatcher/src/host/attempt-refusal.ts) declines offers that name shared
content (`contextBundles`), and the [harness](../packages/harness/src/prepare.ts) refuses orders
that ask for context mounts.

Examples use an invented organization `acme` and shared repository `acme/agent-kit`; folder names
are examples and mean nothing to Jig. **The desk** is a person's own session; a **managed run** is
one the hub starts; a **drive** is all runs for one pull request from pickup to merge.

**The first version in short:**

- Delivers **rules, skills and reference texts** to Claude Code, Codex and OpenCode.
- One approval per version covers all machines. A pull request keeps its version through the drive.
- A run sees only parts admitted for its repository; if it cannot get them, it does not start.
- Jig starts **no hook or tool server** from it. Skill scripts run only in isolated managed runs on
  machines that opt in (off by default). Elsewhere a file allowlist applies. The manifest reserves
  `imports` for passive and native plugin delivery.

## How the shared repository describes itself

One file, `.config/jig-shared.yaml`, maps the repository's own folders to kinds of content:

```yaml
version: 1
name: acme                      # prefix of every shared name
entries:
  - kind: rules
    from: handbook/everywhere/*.md
    public: true                # may reach a named public code repository
  - kind: rules
    from: handbook/python/*.md
    when: { paths: ["**/*.py"] }
  - kind: skills
    from: playbooks/*           # each folder holds a SKILL.md
    when: { repositories: ["acme/shop-*"] }
  - kind: references
    from: background/**
ignore: ["**/drafts/**"]
imports: []                     # reserved for plugin imports; see below
```

What it means, exactly:

- Patterns are root-relative over tracked files in the approved commit; `ignore` applies first.
- `skills` names **folders** holding `SKILL.md` (the whole folder is one entry); `rules` and
  `references` name files. Overlapping claims (including inside a skill folder) and empty matches
  are errors.
- `when.repositories` controls **admission** (which entries enter a run's folder at all; one match
  suffices). Use `when.paths` on rules to add their path pattern to the index as **reading advice**.
  The pattern affects inlining only. Repository scope comes from the manifest.
- A skill's header `name` must match its folder name
  ([Agent Skills format](https://agentskills.io/specification)). `as: payments` prepends `payments-`
  inside the shared prefix. **Name clashes are checked on the final rendered name** after both
  prefixes (`acme:payments-tax` in Claude Code, `acme-payments-tax` in OpenCode), across all entries
  even when no repository gets both, and at launch against skills the client already loads
  (built-in, Jig's own, or at the desk the person's own). Refuse if the effective names are unknown.
- Case-only path collisions are errors (macOS and Windows). Links leaving a skill's folder are
  reported, because outside files do not travel.

Three layouts it has to fit:

| Layout | Entries |
| --- | --- |
| One folder with everything inside | `kit/rules/**/*.md` as rules, `kit/skills/*` as skills |
| A folder per team or language | One entry per team, `groups/payments/skills/*`, with `when` and `as` where names overlap |
| A plugin marketplace repository | `plugins/writing/skills/*` for local skills in version 1; external or whole plugins use `imports` ([below](#importing-plugins)) |

**Without the file** nothing can be approved. `jig shared init` finds `SKILL.md` folders and proposes
a manifest. `hooks` is a known deferred kind. Unknown kinds or fields and duplicate YAML keys fail
`jig shared check`, which runs in CI and executes nothing. Any check error blocks approval.

## The kinds, and what each agent program does with them

| Kind | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- |
| **Rules**: always-applied text | In the text | In the text | In the text |
| **Rules for some paths** | Index line: "before changing `**/*.py`, read …" | The same | The same |
| **Skills**: folder with `SKILL.md` | Generated plugin folder, `--plugin-dir`; `acme:release-notes` | Index line with name, purpose and path | `skills` setting; `acme-release-notes` |
| **References**: long texts | One index line | The same | The same |
| Agents: named helper | Later: plugin folder | Later: `agents.<name>.config_file` | Later: `agents` setting |
| Commands: user-started prompt | Later: plugin folder | None ([custom prompts](https://learn.chatgpt.com/docs/custom-prompts) deprecated); becomes a skill | Later: `commands` setting |
| Hooks, and scripts Jig runs | Later: hooks run at their event | Later: review and trust non-managed hooks | Later: plugins can run code on load |
| Tool servers (MCP) | Last, through a broker | The same | The same |

**The text and its index.** Jig builds one text per run: precedence order, always-applied rules, and
an index naming purpose and path for everything else admitted. **In a managed run** it sits in the
work prompt for all three programs beside the instruction to read repository rules (as a system
prompt it would outrank them). **At the desk** it uses `--append-system-prompt-file` (Claude Code),
`instructions` (OpenCode), or `developer_instructions` (Codex), where its own words put the
repository first.

**What gets translated.** Skill text stays intact. Headers keep `name`, `description`, `license`,
`compatibility` and `metadata`, dropping tool-granting, model-picking or hook fields (reported by
`check`). Where the prefix joins the name (OpenCode), Jig renames folder and header together.

**A fourth program.** Each entry in [`tools.ts`](../packages/harness/src/tools.ts) gains one adapter
([ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)) returning arguments,
settings, mounts and undelivered parts. Once this interface exists, adding a client needs only its
adapter. Antigravity cannot take shared-content work until it has one.

## Which parts reach which run, and what wins

Entries without `when.repositories` go to every run. `when.repositories` decides **admission**: the
harness copies only admitted entries into the attempt folder, and an isolated agent sees only that
folder, never the cache. `when.paths` is **reading advice** only.

When texts disagree, the first wins:

1. Jig's own rules for the run (no publishing, time limit).
2. The code repository's instructions, read from the base commit as today
   ([`working-rules.ts`](../packages/harness/src/working-rules.ts)).
3. The shared rules.
4. The procedure the run follows.

The code repository wins over the shared one. Put **what must always hold in a required check**.
Jig reserves the `jig` prefix. The order above guides the model and the acceptance tests.

## Versions

**A version** is a source, a full commit and a canonical digest over the manifest and candidate
files' paths, modes and hashes before repository selection
([protocol recipe](hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions)),
refusing symbolic links and escaping paths. A branch or tag is never a version.

**Taking a new one.** `jig shared approve <commit>` fetches, runs `check`, and shows what changed,
new or changed scripts, declared executable components of imports, and **everything left out**.
Confirming records source, commit, digest, approved model providers for private content, person and
time. **Going back** approves an older commit; nothing follows the default branch automatically.

**One approval for all machines; one version per drive.** The hub operator approves one version for
all machines. The hub pins it at a drive's first offer. Newer approvals apply to unpinned pull
requests. **Withdrawing (`jig shared withdraw <commit>`)** keeps the pin and blocks new admission:

- The hub stops new offers, refuses claims of open offers, **and fences launch admission
  (`effect.reserve` and `effect.consume` for `launch`)**, including **later review pages under the
  same claim** ([review page admission](hub-protocol/ordering-and-recovery.md#review-page-admission)),
  even where cached.
- Waiting drives pause. Withdrawal and launch admission share a transaction boundary. Work lists
  consumed launches. The hub signals their hosts to stop, and each host serializes stop with spawn,
  burns unused receipts and cancels started workers. Uncertain launches stay in reconciliation.
- The operator may restore the same version if it passes approval again. If it cannot safely be
  restored, the operator ends the managed drive with a recorded reason and fences its open claim
  in the same transaction. Before resuming a paused drive or handing an ended drive to a person,
  confirm every consumed launch cannot spawn or has stopped. A person finishes the pull request
  without the shared version's runs or opens a replacement on a safe version. The pin stays fixed.

**Authority and named decision record.** The hub operator approves and withdraws for the hub; each
person does so for their desk (hub withdrawal does not reach desks). Each machine sets limits the
hub cannot lift (accepted shared repo, allowed import sources, allowed code repos, script and native
import opt-ins). Moving version selection out of per-repo policy (`OP-EXT-16`, `OP-ID-10`) needs
**Shared version and import authority** before step 3. It records who sets and limits pins,
withdraws or restores versions and ends drives, and how recovery is settled. It also covers
repository opt-in, private model routes and import approval and withdrawal. Changing a pin in place
would require a new decision in that record naming who may do it and how.

## Delivery

| Way | Cost | Where it fails |
| --- | --- | --- |
| **A. Native plugin systems** | Three packagings; per-user or per-project setup | Hooks/code arrive with it; managed Codex disables plugins; OpenCode plugins are code |
| **B. Files prepared per run** | Small adapter per program, retested on upgrades | Programs without matching flags get less |
| **C. Folder with an index** | One text for all programs | Agent must choose to read; no native skill list |
| **D. Copies in the checkout** | None at first | Leaks into patches; harness refuses dirty checkouts |

**Choice: C as base, B on top where offered.** Claude Code and OpenCode list skills natively. Codex
uses the index: its native list also surfaces checkout skills and omits descriptions even when
checkout skills are disabled by path ([tried](#what-was-tried-and-what-was-only-read)).

- **The hub** stores version, scope and provider clearances and names the version on offers; it
  never reads or stores bundle bytes.
- **The dispatcher's machine** (GitHub first) names the accepted shared repo and clone in
  `host.json`, fetches with the machine's Git sign-in (never exposed to the agent), verifies source,
  commit, digest and limits before claiming, and unpacks to `~/.jig/shared/<source>/<commit>-<digest>/`.
- **The harness** rechecks the digest, copies admitted parts to the attempt folder, generates
  program files there, and mounts it read-only into
  [the agent's isolation](../packages/README.md#the-agents-isolation) outside the checkout.
- **At the desk**, `jig shared start claude|codex|opencode` reads the checkout's remote, picks
  admitted parts using the person's Git sign-in and local approval, then starts the program with
  its existing settings and Jig's delivery options. The launcher is the entry point in version 1.

**Offline cache:** a verified digest and recorded default-branch ancestry at fetch let cached
bytes serve when GitHub is down. Check live hub approval at claim and launch, or current local
approval at each desk start. An unreadable or withdrawn approval stops a new launch.
At the desk, a withdrawn pin requires restoring that same version, and if it cannot be restored,
the person starts a separate session on a safe approved version or explicitly without shared content.

## Importing plugins

Version 1 accepts `imports: []`. A populated list requires import support. Step 4 reads:

```yaml
imports:
  - name: sql-lint
    for: [claude-code, codex]       # destination clients
    source: { git: "https://github.com/acme/sql-plugin", path: "plugin" }
    commit: "a1b2c3d4e5f6..."       # full commit in real entries
    digest: "sha256:..."            # digest of the pinned source tree
    purpose: "SQL migration guidance"
    mode: passive                   # default
    select: { skills: ["skills/greet"] }
    when: { repositories: ["acme/shop-*"] }
```

The neutral fields also allow `public` and `required`. A package source can later use an exact
`version` and digest. Native mode adds per-client keys for plugin identity and a verified dependency
list under the same schema. An import can select portable skills or references from a plugin for
any listed client. Other clients skip it. `check`, `approve`, `start` and attempt records show
delivery and skips per client. A required skip blocks approval or launch. Missing bytes for an
import already approved for delivery make the run wait.

**What the programs support** (docs read 26 December 2026, [offline trials below](#what-was-tried-and-what-was-only-read)):

| Program | Mechanism, pinning and limits |
| --- | --- |
| **Claude Code** ([manifest](https://code.claude.com/docs/en/plugins/manifest-reference), [CLI](https://code.claude.com/docs/en/cli-reference), [marketplaces](https://code.claude.com/docs/en/plugins/marketplace-reference), [settings](https://code.claude.com/docs/en/settings-reference), [organization controls](https://code.claude.com/docs/en/plugins/org)) | `--plugin-dir` loads a local plugin for one session unless managed `disableSideloadFlags` blocks it. `extraKnownMarketplaces` registers catalogs and `enabledPlugins` selects `name@marketplace`. Git catalogs pin via full SHA in `ref`. Separate Git plugin entries use `sha`. Entries can also name relative paths, npm packages, archives with `sha256`, or commands that run at install, update and session load. Managed marketplace lists match catalog sources; Jig checks plugin sources itself. `CLAUDE_CODE_PLUGIN_SEED_DIR` can serve prefilled caches in place |
| **Codex** ([plugins](https://learn.chatgpt.com/docs/plugins), [packaging](https://developers.openai.com/plugins/build/plugins), [config](https://learn.chatgpt.com/docs/config-file/config-reference), [managed configuration](https://learn.chatgpt.com/docs/enterprise/managed-configuration)) | No `--plugin-dir` in the tested CLI. Catalogs live at `.agents/plugins/marketplace.json`. `marketplaces.<name>` in `config.toml` takes `source_type` (`git` or `local`), `source`, optional Git `ref` (which accepts a commit) and `sparse_paths`. Enable with `plugins."<name>@<marketplace>".enabled = true`. Admin `requirements.toml` can restrict plugins and marketplaces. Jig currently passes `--disable plugins` in managed runs |
| **OpenCode** ([plugins](https://opencode.ai/docs/plugins/), [config](https://opencode.ai/docs/config/), [policies](https://opencode.ai/docs/policies/)) | Plugins can run JavaScript or TypeScript on load. `plugins` in `opencode.json(c)` names npm or Git packages (including `::path:`) and local directories. Discovery also loads JavaScript or TypeScript files in project or user plugin directories. Exact npm versions and full Git hashes pin the top-level source; ranges and branches can update. Jig currently denies `plugin.use` in managed runs. The `skills` array works independently |

**One approval.** Jig fetches exact sources itself, verifies their digests and keeps a local
snapshot. The shared version approval records import digests, known executable parts, dependencies
and licences. Each client receives only the approved snapshot or a projection. Depending on the
client and component, execution can happen during install, at startup, at an event or on demand.

| Aspect | (a) Passive files, step 4 | (b) Native plugin, later |
| --- | --- | --- |
| Managed runs | Read selected Git objects without checkout, submodules, filters or vendor install. Apply the file allowlist, header filtering and shell-block checks regardless of the machine script opt-in | Off by default. Allow by import name and digest, with isolation and adapter checks below |
| Desk sessions | Same files via `jig shared start`. Text can still induce tool use | Later, opt-in. Honor admin locks. Use a separate launch profile and a verified local snapshot. Executable components run with the session's rights |
| Update or withdrawal | Changed digest needs a new shared approval. A withdrawn import fences launches of the dependent version. Desk uses local approval | Same. Disable refresh and dependency installation in the client |
| Source vanishes | Verified cache and current approval suffice. Otherwise report `bundle-unavailable` | Same |
| Names and dependencies | Check final names after prefixing, and report omitted dependencies or missing companions | Keep native names and check collisions. Resolve and approve every dependency by digest before a client can load it |
| Licence and private sources | Confirm copying is permitted. Private sources follow source, destination and public-pair rules | Same. Fetch outside the run; keep Git credentials on the machine |

**Before tool servers ship.** Claude Code rejects native imports declaring `.mcp.json` or
`mcpServers` in any form and retains `--strict-mcp-config`. Codex rejects portable
`mcp.json`, compatibility `.mcp.json` and manifest server declarations. It enables only the approved
local catalog in an isolated profile or keeps plugins off. OpenCode keeps executable plugins denied.
Before the broker, admit only allowlisted declarative components. Reject unknown components, hooks,
servers, scripts and executable dependencies. Even after the broker, executable plugins need
confinement that covers local process launch. Test refusal before launch with a local standard
input/output server, declared inline and by file where supported. Test an executable OpenCode
plugin and, where supported, a working declarative fixture.

## Trust

**Both text and scripts can do harm**, within what the agent can reach: in a **managed run**, the
checkout, its Git history, admitted shared parts and the proposed patch (no network but the model,
no credential but its model sign-in, no publishing; review and checks stand behind it); **at the
desk**, whatever the person's program allows, up to their files and sign-ins.

**What may execute**

- **Hooks and tool servers: nothing** in version 1. Jig builds the plugin folder without copying
  hooks or MCP files, and does not set `disableAllHooks` because Jig's turn-budget guard is a hook.
- **Commands inside a skill's text.** Claude Code runs both inline `` !`command` `` and fenced
  ```` ```! ```` blocks on skill load ([skills docs](https://code.claude.com/docs/en/skills), 26
  December 2026). Both forms are errors in `check`. Jig also sets `disableSkillShellExecution: true`
  **both in managed runs and at the desk** via `--settings`, and adapter checks verify this keeps
  Jig's own hook guard active.
- **Scripts beside a skill.** An agent with a shell can run any readable file, so "delivered but not
  executable" is a false promise. A skill may bring scripts **only in isolated managed runs, once
  that machine allows them** (off by default; approval lists every new or changed script; inside
  isolation the agent already runs checkout code, while Jig-started hooks and procedures still wait
  for [ADR-0032](../docs/adr/ADR-0032-procedure-permissions.md)). **At the desk, and until a machine
  allows scripts**, a file allowlist applies: a skill may hold only Markdown, plain text and
  pictures, by a fixed extension list and without executable mode or `#!` first line; a skill with
  any other file is left out whole and named at approval (references always follow this allowlist).
  The allowlist governs packaging. An interpreter can still read approved text, and an agent
  can run a command it reads there.

**A stranger's pull request.** In the shared repository it changes nothing until merged and
approved; both approval and each machine verify the commit lies in the default branch's history
(GitHub serves unmerged commits). In a code repository the hub chooses, and checkout skills stay off
in managed runs.

**Private content, public code repositories, and model providers.** A private shared repository
reaches a public code repository only when **both** hold: the owner named that pair, and the entry
has `public: true` (unknown visibility counts as public; same at the desk). **Destination
approval:** for private shared content, the approver (hub operator for managed runs; person at the
desk) explicitly clears the actual model destinations as part of the approval, within machine
limits. Check the effective route before launch and before disclosure. Fail closed if routes or
fallbacks cannot be limited to approved destinations. Code repository access grants no clearance.

**Secrets.** Keep secrets out of the shared repository. `check` refuses apparent credentials and
reports only the file path. Shared-content fetch and approval logs omit file bodies.

## When something is wrong

A run never starts without the shared content it should have. It waits, and Work shows why:

| What happened | What Jig does | What a person reads |
| --- | --- | --- |
| GitHub unreachable, version cached | Runs | Nothing |
| GitHub unreachable, not cached | Another machine may take it; else bounded backoff (at most 5 retries within 1 hour per work item), then waits for a person | "Shared content acme@3f2a91c is not on this machine, and GitHub did not answer" |
| Machine refuses source or its cached digest differs | Try another eligible machine within the retry cap, then wait | Machine, cause and command to inspect |
| Commit missing or unmerged, or fetched bytes fail digest verification | Waits for a person | Which failed, and the command to inspect |
| No approved version, or drive's version withdrawn | No offer, claim or launch admitted | "No approved version of acme/agent-kit", or withdrawn commit and actor |
| Too big, or final-name clash | Approval or start refuses | Limit and largest files, or both names/paths |
| No program here takes shared content, or unnamed part missing | Waits / refuses start | Reason, part and program |

The attempt record repeats what approval left out. At the desk, `start` prints the same reasons and
starts nothing unless told `--without-shared`.

**Limits.** A version: 500 files, 5 MiB total, 1 MiB per file, 64 KiB manifest. Bound Git calls
([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)), rules to 32 KiB and the index
to 16 KiB. Send shared managed prompts on standard input. At the desk, budget the full encoded
launch, including existing settings. Codex's `model_instructions_file` replaces built-in instructions.
`jig shared start codex` fails closed if `developer_instructions` exceeds launch or client limits.
The explicit `--rules-file-pointer` opt-in records that mode and requires a read before work.

## What it reuses of the protocol, and what must change

- `contextBundles[]` names repository, commit, digest and `role` (`rules`, `skills`, `docs`; IDs
  like `acme.rules`), digested over manifest and role files before selection. `contextMounts[]` is
  matched against `contextBundles[]` by ID, commit and role, refusing missing, extra or duplicate
  mounts. `appliedContextBundles[]` records what ran; generated-file digest and left-out list stay
  in the attempt's local record at first.
- Negotiate bundle and decline-cause support before enabling shared-content work. Mixed versions keep
  the old wire format for ordinary work. Activation on an older hub is refused. A capable hub holds
  shared-content work until a capable machine is available. With no negotiated support, refuse a
  bundle offer before claim using the old decline shape. Otherwise `bundle-unavailable` carries a closed
  cause. The hub caps transient retries across machines and restarts and holds permanent causes at once.

## Build order

1. **The checker:** manifest (reserving `imports`), `init`, `check` (both Claude shell-injection
   forms, final rendered name clashes, file allowlist and script inventory noting that approved text
   companions remain interpreter-readable), digest, limits and fixtures for the three layouts.
2. **The desk:** `approve`, `withdraw` and `start` with the three adapters, tested on Linux, macOS
   and Windows (spaces, other alphabets, long texts, fail-closed Codex limit and explicit
   `--rules-file-pointer` mode). Acceptance check: adapters preserve existing settings and policy
   (including `disableSkillShellExecution` without disabling Jig's hook guard) and refuse final-name
   clashes with loaded skills. Refuse when an admin lock or an unsupported client stops delivery.
3. **Managed runs:** the named authority decision record and
   [scoped activation](https://github.com/jig-harness/jig/issues/3582) first; then additive protocol
   fields gated by [generated-schema checks](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md).
   Test both [mixed-version pairs](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md).
   Ordinary work keeps running and shared-content work gets no offer. Pilot one small Linux
   repository. A rule and a skill reach an isolated run of each program. Adapters preserve existing settings and
   policy (Jig's Claude guard, OpenCode `plugin.use`/`provider.use` policies), keep checkout skills
   out of native discovery, and read ordinary and nested instructions from the trusted base
   revision ([`working-rules.ts`](../packages/harness/src/working-rules.ts)); a contradicting
   repository rule wins; the patch stays clean; withdrawal holds between offer and claim **and** at
   launch admission, including later review pages. Test same-pin restoration, ending and fencing
   an open claim, and withdrawal after consume but before spawn: prove receipt cancellation or
   worker exit before handoff. Test every failure row and the retry cap.

**Later, in order:** if the first adopter's daily work depends on **agents or commands**, ship
those next before calling that rollout complete. Step 4 adds passive imports. Step 5 adds hooks,
Jig-started scripts ([ADR-0032](../docs/adr/ADR-0032-procedure-permissions.md)), native imports that
pass the pre-broker checks, and non-GitHub hosts. Brokered read-only servers, approved per machine,
come last. Whole executable plugins require the launch boundary described above.

**What waits for Jira, Okta or teams:** nothing in steps 1–3. Browser approval waits for company
sign-in; per-team scope waits for [teams](https://github.com/jig-harness/jig/issues/3586). Step 3
waits for [scoped activation](https://github.com/jig-harness/jig/issues/3582) and the decision
record.

## Decided (26 December 2026)

1. **Shared rule vs code repository:** the code repository wins; what must always hold becomes a
   required check, not a text.
2. **Skill scripts:** allowed only in isolated managed runs once a machine opts in (off by default);
   elsewhere the file allowlist applies (packaging rule; approved text companions remain
   interpreter-readable).
3. **Approval and drive pinning:** one approval per version for all machines. A pull request
   keeps its pin from start to end. Withdrawal fences offers, claims and launch admission.
4. **Desk sessions:** starting the agent with `jig shared start` is enough at first.
5. **Private shared content in a public code repository:** only for owner-named pairs and entries
   marked `public: true`.
6. **Agents and commands:** out of version 1. If the first adopter's daily work depends on them,
   they ship next before that rollout is called done.

## Open question for the owner

**Does the first adopter need the passive parts of plugin imports for daily work from day one?**
Ship them in step 4, right after version 1, unless the first adopter needs them at once for daily
work. Including them adds a second pinned-source fetch and approval path and per-program tests.

## What was tried, and what was only read

Tried on 26 December 2026 on Linux with Claude Code 2.1.354, Codex 0.180.0 and OpenCode 2.6.7
(prompt/skill trials used a local model stand-in; plugin trials ran offline in empty temporary homes
with no sign-in and no local service):

- **Claude Code:** with user/project/local settings off, `--plugin-dir` delivered a skill, agent and
  command and ran the plugin's `SessionStart` hook and `` !`command` `` (`disableAllHooks` stopped
  the hook, `disableSkillShellExecution` the command; checkout skills omitted). Offline: `plugin
  validate` and `details` listed hooks, MCP, language servers and skills; `marketplace add` and
  `install` wrote `extraKnownMarketplaces` and `enabledPlugins`, checked out a pinned `sha` on a
  local Git source after `main` moved, and auto-installed declared `dependencies`.
- **Codex:** with managed flags, `developer_instructions` and `agents.<name>.config_file` arrived;
  enabling its skill list also showed checkout skills (hideable via `skills.config`, no
  descriptions). Offline: `plugin marketplace add` accepted a local directory (rejected `file://`),
  `plugin add` cached and enabled it in `config.toml`, and `debug prompt-input` listed `demo:greet`
  (no description) only without `--disable plugins`.
- **OpenCode:** with project settings off, `skills`, `instructions` and `agents` in
  `OPENCODE_CONFIG_CONTENT` arrived without checkout files. Offline: a local plugin directory in
  `opencode.json` ran its JavaScript entry point during `opencode debug config`; a `plugin.use`
  `deny` policy blocked it.
- **GitHub:** served a closed, unmerged pull request's commit to a plain `git fetch`.

Documentation read (26 December 2026): Claude Code [skills](https://code.claude.com/docs/en/skills),
[manifest](https://code.claude.com/docs/en/plugins/manifest-reference),
[marketplaces](https://code.claude.com/docs/en/plugins/marketplace-reference),
[org](https://code.claude.com/docs/en/plugins/org),
[settings](https://code.claude.com/docs/en/settings-reference),
[flags](https://code.claude.com/docs/en/cli-reference); Codex
[plugins](https://learn.chatgpt.com/docs/plugins),
[packaging](https://developers.openai.com/plugins/build/plugins),
[skills](https://learn.chatgpt.com/docs/build-skills), [hooks](https://learn.chatgpt.com/docs/hooks),
[config](https://learn.chatgpt.com/docs/config-file/config-reference); OpenCode
[skills](https://opencode.ai/docs/skills/), [commands](https://opencode.ai/docs/commands/),
[plugins](https://opencode.ai/docs/plugins/), [config](https://opencode.ai/docs/config/); and
[Windows `CreateProcessW`](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw).

The independent reading repeated the offline checks on the same versions. Claude Code ran a
fixture startup hook with generated settings before sign-in. A local server launch marker appeared
only without `--strict-mcp-config`. Codex showed the installed skill only with plugins enabled. OpenCode
ran a local package entry point during config inspection and the deny policy blocked it. The
synthetic passive deliveries used generated directories, settings and a Codex prompt pointer.

Still untested: full Jig runs, macOS, Windows, enterprise locks, the real Jig hook guard combined
with shell controls in a live session, OpenCode MCP and commands, and model precedence.

## Left out

- **Unsafe:** auto-following a branch, running unapproved hooks or plugins, installing unpinned
  packages.
- **Copying into code repositories** (copies drift) and **multiple shared repositories per hub**.
- **Removing old cached versions** (`jig gc` waits until it can prove no approved version, drive,
  offer, fetch or desk session uses one; each version is at most 5 MiB).

## Review

On 2026-12-26 independent reviewers examined
[`d55c19579aa9b0c5157b1ce9b31472a2c2740892`](https://github.com/jig-harness/jig/pull/5428#issuecomment-8091064644) and
[`17717632e4890b454b823ab8a85d0d958b13c338`](https://github.com/jig-harness/jig/pull/5428#issuecomment-8091391576).
Codex examined [`aa4a0eb645c885eb0b0050ab3202f1ace1d6d883`](https://github.com/jig-harness/jig/pull/5428#issuecomment-8098168557).
The AI reviewer examined `4952e2ef1b1ae10093fa26b8c0262118a69e2404` and
`e98824963b3bb83277dfc6f571b9f819ebc5a803`.
