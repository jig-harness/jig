# One repository of shared agent scaffolding: design

**What problem this solves.** An organization has many code repositories and one set of rules,
skills and reference texts its coding agents should follow. Today each repository keeps its own
copy, copies drift apart, and nobody can tell which version an agent used. With this built, the
organization keeps one **shared repository**. Every agent Jig starts gets the admitted parts at a
person-approved version, and a person can use the same parts at their desk.

This is the first, smaller version of `OP-EXT-16`
([jig#3587](https://github.com/jig-harness/jig/issues/3587)) and
[the pilot's shared tools](post-hub-providers.md#supply-the-pilots-shared-tools), extending
[plan.md](plan.md) items 49 and 59. Nothing is built yet: the
[dispatcher](../packages/dispatcher/src/host/attempt-refusal.ts) and
[harness](../packages/harness/src/prepare.ts) refuse work naming shared content.

Examples use an invented organization `acme` and shared repository `acme/agent-kit`; folder names
are examples and mean nothing to Jig. **The desk** is a person's own session; a **managed run** is
one the hub starts; a **drive** is all runs for one pull request from pickup to merge.

**The first version in short:**

- Delivers **rules, skills and reference texts** to Claude Code, Codex and OpenCode.
- One approval per version covers all machines; a drive keeps its version unless withdrawn.
- A run sees only parts admitted for its repository; if it cannot get them, it does not start.
- Jig starts **no hook or tool server** from it. Skill scripts run only in isolated managed runs on
  machines that opt in (off by default); elsewhere a file allowlist applies. The manifest reserves
  `imports` for plugins without a second format.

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
  suffices). `when.paths` is **reading advice** only (lists a rule in the index with its path
  pattern rather than inlining it, and never withholds a file). Scope is written out, never guessed.
- A skill's header `name` must match its folder name
  ([Agent Skills format](https://agentskills.io/specification)). `as: payments` prepends `payments-`
  inside the shared prefix. **Name clashes are checked on the final rendered name** after both
  prefixes (`acme:payments-tax` in Claude Code, `acme-payments-tax` in OpenCode), across all entries
  even when no repository gets both, and at launch against skills the client already loads
  (built-in, Jig's own, or at the desk the person's own).
- Case-only path collisions are errors (macOS and Windows). Links leaving a skill's folder are
  reported, because outside files do not travel.

Three layouts it has to fit:

| Layout | Entries |
| --- | --- |
| One folder with everything inside | `kit/rules/**/*.md` as rules, `kit/skills/*` as skills |
| A folder per team or language | One entry per team, `groups/payments/skills/*`, with `when` and `as` where names overlap |
| A plugin marketplace repository | `plugins/writing/skills/*` for local skills in version 1; external or whole plugins use `imports` ([below](#importing-plugins)) |

**Without the file** nothing can be approved; `jig shared init` finds `SKILL.md` folders and
proposes a manifest for a person to edit. **Known deferred kinds** (`hooks`, and `imports` entries
in version 1) are named as left out; unknown kinds are errors. `jig shared check` executes nothing,
runs in CI, and any error blocks approval.

## The kinds, and what each agent program does with them

| Kind | Claude Code | Codex | OpenCode |
| --- | --- | --- | --- |
| **Rules**: always-applied text | In the text | In the text | In the text |
| **Rules for some paths** | Index line: "before changing `**/*.py`, read …" | The same | The same |
| **Skills**: folder with `SKILL.md` | Generated plugin folder, `--plugin-dir`; `acme:release-notes` | Index line with name, purpose and path | `skills` setting; `acme-release-notes` |
| **References**: long texts | One index line | The same | The same |
| Agents: named helper | Later: plugin folder | Later: `agents.<name>.config_file` | Later: `agents` setting |
| Commands: user-started prompt | Later: plugin folder | None ([custom prompts](https://learn.chatgpt.com/docs/custom-prompts) deprecated); becomes a skill | Later: `commands` setting |
| Hooks, and scripts Jig runs | Later: run as soon as plugin loads | Later: need review per hook | Later: plugins are code |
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
settings, mounts and undelivered parts. Callers stay unchanged; Antigravity cannot take
shared-content work until added.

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

The code repository wins over the shared one. Because an agent can still misread prose, **what must
always hold becomes a required check, not a text**. `jig` is refused as a shared prefix, and
final-name clashes with already-loaded skills refuse start.

## Versions

**A version** is a source, a full commit and a canonical digest over every delivered file's path,
mode and hash
([protocol recipe](hub-protocol/ordering-and-recovery.md#canonical-encodings-and-digest-definitions)),
refusing symbolic links and escaping paths. A branch or tag is never a version.

**Taking a new one.** `jig shared approve <commit>` fetches, runs `check`, and shows what changed,
every new or changed script, every imported plugin's executable parts, and **everything left out**.
Confirming records source, commit, digest, approved model providers for private content, person and
time. **Going back** approves an older commit; nothing follows the default branch automatically.

**One approval for all machines; one version per drive.** The hub operator approves one version for
all machines. The hub pins it at a drive's first offer and keeps it until merge; newer approvals
apply only to later drives. **Withdrawing (`jig shared withdraw <commit>`)** is the only thing that
changes a drive's version:

- The hub stops new offers, refuses claims of open offers, **and fences launch admission
  (`effect.reserve` and `effect.consume` for `launch`)**, including **later review pages under the
  same claim** ([review page admission](hub-protocol/ordering-and-recovery.md#review-page-admission)),
  even where cached.
- Waiting drives pause until `--use <approved commit>` moves them (recorded). Launches whose
  `effect.consume` already committed keep running and Work lists them for a person to stop; a
  claimed attempt whose launch was not yet admitted is fenced.

**Authority and named decision record.** The hub operator approves and withdraws for the hub; each
person does so for their desk (hub withdrawal does not reach desks). Each machine sets limits the
hub cannot lift (accepted shared repo, allowed import sources, allowed code repos, script and native
import opt-ins). Moving version selection out of per-repo policy (`OP-EXT-16`, `OP-ID-10`) needs
**its own decision record before step 3 (managed runs)**: *who may set, limit and withdraw the
shared version, clear model providers for private content, and approve or withdraw imported plugins*
(and whether a code repository must opt in first).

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
  admitted parts and starts the person's program joined with their settings using their Git sign-in
  and local approval; sessions started another way get nothing. `jig run` uses it for Claude Code
  only.

**Offline cache:** when GitHub does not answer, a cached version still runs if its commit was
verified on the default branch at fetch and its digest matches; hub claims and launches still check
live withdrawal.

## Importing plugins

A shared repository may name external **plugins** under a top-level `imports` key reserved in
version 1's manifest so no second format is needed later:

```yaml
imports:
  - name: sql-lint
    for: [claude-code, codex]       # target programs
    source: { git: "https://github.com/acme/sql-plugin", path: "plugin" }
    commit: "a1b2c3d4e5f6..."       # immutable commit, or exact package version
    digest: "sha256:..."            # digest over all resolved files
    purpose: "SQL migration checks and skills"
    mode: passive                   # passive (default) or native
    when: { repositories: ["acme/shop-*"] }
    claude_code: { plugin: "sql-lint" }
```

Neutral fields come first (`name`, `for`, `source`, immutable `commit` or exact `version` with
`digest`, `purpose`, `mode`, `when`, `public`), followed by optional per-program keys (plugin ID,
marketplace path, package options). **One-program plugins:** passive extraction can still deliver
standard `SKILL.md` files and texts from a Claude Code or Codex plugin to all three programs;
executable parts and native-only imports give unlisted programs **nothing**. `check` and `approve`
print a per-program matrix showing what each program gets or skips, attempt receipts record it,
`start` prints a notice, and an import marked `required` for an unsupported program fails closed.

**What each program can really do** (documents read 26 December 2026; offline trials
[below](#what-was-tried-and-what-was-only-read)):

| Program | Mechanism, pinning and limits |
| --- | --- |
| **Claude Code** ([manifest](https://code.claude.com/docs/en/plugins/manifest-reference), [marketplaces](https://code.claude.com/docs/en/plugins/marketplace-reference), [settings](https://code.claude.com/docs/en/settings-reference), [org](https://code.claude.com/docs/en/plugins/org)) | `--plugin-dir` loads a local folder for one session (blocked by managed `disableSideloadFlags`). Marketplaces use `extraKnownMarketplaces` and `enabledPlugins` (`<name>@<marketplace>`), with relative, Git/GitHub (`ref` + `sha`), npm, archive (`sha256`) and local `command` sources. Managed `strictKnownMarketplaces`/`blockedMarketplaces` filter only the marketplace source, not external plugin entries inside it. `CLAUDE_CODE_PLUGIN_SEED_DIR` serves read-only caches |
| **Codex** ([plugins](https://learn.chatgpt.com/docs/plugins), [packaging](https://developers.openai.com/plugins/build/plugins), [config](https://learn.chatgpt.com/docs/config-file/config-reference)) | No `--plugin-dir` flag. Marketplaces (`.agents/plugins/marketplace.json`) sit in `marketplaces.<name>` (`source_type` `git` or `local`, `source`, optional `ref`, `sparse_paths`) and enable via `plugins."<name>@<marketplace>".enabled = true`; enterprise rules live in `requirements.toml`. Managed runs pass `--disable plugins` |
| **OpenCode** ([plugins](https://opencode.ai/docs/plugins/), [config](https://opencode.ai/docs/config/)) | Plugins are **executable JavaScript or TypeScript code** (npm packages, Git specs with commit hash and `::path:`, or local files/directories) in `opencode.json(c)` `plugins` or `.opencode/plugins/` and `~/.config/opencode/plugins/`. Exact npm versions and full commit hashes stay pinned; ranges/branches auto-update. Managed runs block them via `policies` (`plugin.use` `deny`); passive skills need no plugin |

**Trust and two delivery ways.** Hooks, tool servers, language servers, scripts and OpenCode code
run as soon as a plugin loads (in OpenCode even during config inspection), and a marketplace can
swap targets under one name. Jig never hands a live marketplace to an agent: it resolves every
import to its commit or exact version and content digest, and the shared version's one approval
commits to those bytes and lists every executable part, dependency and licence. Comparing **(a)
passive extraction** (Jig fetches the pinned plugin and delivers only passive skills and texts
through the shared-scaffolding adapters) against **(b) native loading** (the program loads the
whole verified plugin from Jig's cache via `--plugin-dir`, a local Codex marketplace in an isolated
home, or an explicit local OpenCode directory, never installing in real homes):

| Aspect | (a) Passive extraction | (b) Native whole-plugin loading |
| --- | --- | --- |
| Managed runs | Same isolation and adapters as shared entries; offline from cache; zero new execution | Off by default; per-machine allowlist by import name and digest; runs in isolation with checkout/history reach; network/MCP blocked unless brokered |
| Desk session | Safe via `jig shared start` with file allowlist and shell-expansion off | Runs with the person's full rights and hits managed locks (`disableSideloadFlags`, `policies`); later, opt-in per import |
| Updates | New commit or digest needs a new shared-version approval | Same; program auto-updaters stay off and approval diffs every executable part |
| Withdrawal | Fences offers, claims and launches; desk `start` drops it | Same, because Jig delivers from cache rather than installing in real homes |
| Vanished source | Cached digest keeps running; uncached fails closed (`bundle-unavailable`) | Same |
| Skill name clash | Jig prefixes imported skills and checks final rendered names | Native plugins keep their own prefix; duplicate plugin names or built-in clashes fail check |
| Dependencies | Ignored (missing passive companion noted in `check`) | Every transitive dependency must be pinned (commit/version + digest) and approved (Claude auto-installs `dependencies`); unpinned trees refused |
| Licence & private | Licence recorded at approval; private imports obey the public-repo pair, `public: true` and provider-clearance rules | Same; host fetches outside isolation with machine credentials, never given to the agent |

This confirms the lean: **(a) ships early** (step 4, right after managed runs; cross-program skills,
no new execution) and **(b) comes later** with hooks (by import name and digest, off by default in
managed runs, later at the desk; tool servers still last through a broker).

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
  **This allowlist is a packaging rule, not a sandbox:** approved text companions remain readable by
  interpreters, and text can still hold commands an agent types.

**A stranger's pull request.** In the shared repository it changes nothing until merged and
approved; both approval and each machine verify the commit lies in the default branch's history
(GitHub serves unmerged commits). In a code repository the hub chooses, and checkout skills stay off
in managed runs.

**Private content, public code repositories, and model providers.** A private shared repository
reaches a public code repository only when **both** hold: the owner named that pair, and the entry
has `public: true` (unknown visibility counts as public; same at the desk). **Destination
approval:** for private shared content, the approver (hub operator for managed runs; person at the
desk) explicitly clears which model providers may receive it as part of approving the shared version
(bounded by each machine's routes); a provider's access to a code repository grants no clearance for
private shared content, and no provider list goes in the manifest.

**Secrets.** `check` refuses apparent credentials (naming the file, not the value); nothing in the
shared repository may be secret. The hub and logs see only names, commits and digests.

## When something is wrong

A run never starts without the shared content it should have. It waits, and Work shows why:

| What happened | What Jig does | What a person reads |
| --- | --- | --- |
| GitHub unreachable, version cached | Runs | Nothing |
| GitHub unreachable, not cached | Another machine may take it; else bounded backoff (e.g. 5 tries over 1 hour), then waits for a person | "Shared content acme@3f2a91c is not on this machine, and GitHub did not answer" |
| Commit missing, unmerged, source refused, or digest differs | Waits for a person | Which failed, and the command to inspect |
| No approved version, or drive's version withdrawn | No offer, claim or launch admitted | "No approved version of acme/agent-kit", or withdrawn commit and actor |
| Too big, or final-name clash | Approval or start refuses | Limit and largest files, or both names/paths |
| No program here takes shared content, or unnamed part missing | Waits / refuses start | Reason, part and program |

The attempt record repeats what approval left out. At the desk, `start` prints the same reasons and
starts nothing unless told `--without-shared`.

**Limits.** A version: 500 files, 5 MiB total, 1 MiB per file, 64 KiB manifest; Git calls are
bounded ([ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)). Text: 32 KiB rules, 16
KiB index (~12,000 tokens). Managed runs and files have no command-line limit. Desktop Codex passes
`developer_instructions` (its `model_instructions_file` replaces built-in base instructions rather
than appending) and hits OS limits (Linux 128 KiB per argument; Windows 32,767 characters, 8,191 via
`.cmd`). When exceeded, **`jig shared start codex` fails closed by default**; an explicit opt-in
`--rules-file-pointer` mode sends a short `developer_instructions` order requiring Codex to read the
generated rules file first, and records that mode.

## What it reuses of the protocol, and what must change

- `contextBundles[]` names repository, commit, digest and `role` (`rules`, `skills`, `docs`; IDs
  like `acme.rules`), digested over manifest and role files before selection. `contextMounts[]` is
  matched against `contextBundles[]` by ID, commit and role, refusing missing, extra or duplicate
  mounts. `appliedContextBundles[]` records what ran; generated-file digest and left-out list stay
  in the attempt's local record at first.
- Two additive optional changes ([ADR-0020](../docs/adr/ADR-0020-protocol-chapters-are-generated-and-gated.md),
  [ADR-0034](../docs/adr/ADR-0034-rolling-upgrades-after-hub-activation.md)): (1) machines advertise
  shared-content support so the hub offers such work nowhere else; (2) `bundle-unavailable` carries
  a closed cause, giving transient causes a **bounded** retry cap before waiting for a person, while
  permanent causes wait at once.

## Build order

1. **The checker:** manifest (reserving `imports`), `init`, `check` (both Claude shell-injection
   forms, final rendered name clashes, file allowlist and script inventory noting that approved text
   companions remain interpreter-readable), digest, limits and fixtures for the three layouts.
2. **The desk:** `approve`, `withdraw` and `start` with the three adapters, tested on Linux, macOS
   and Windows (spaces, other alphabets, long texts, fail-closed Codex limit and explicit
   `--rules-file-pointer` mode). Acceptance check: adapters preserve existing settings and policy
   (including `disableSkillShellExecution` without disabling Jig's hook guard) and refuse final-name
   clashes with loaded skills.
3. **Managed runs:** the named authority decision record and
   [scoped activation](https://github.com/jig-harness/jig/issues/3582) first; then additive protocol
   fields gated by **generated-schema checks (`ADR-0020`) and mixed-version compatibility tests
   (`ADR-0034`, new hub with old dispatcher and old hub with new dispatcher)** before emitting any
   offer with `contextBundles[]`; then offers for one small repository on Linux. Done when: a rule
   and a skill reach a real isolated run of each program; adapters preserve existing settings and
   policy (Jig's Claude guard, OpenCode `plugin.use`/`provider.use` policies), keep checkout skills
   out of managed runs, and read ordinary and nested repository instructions from the trusted base
   revision ([`working-rules.ts`](../packages/harness/src/working-rules.ts)); a contradicting
   repository rule wins; the patch stays clean; withdrawal holds between offer and claim **and** at
   launch admission (including later review pages under one claim); every failure row and bounded
   retry cap has a test.

**Later, in order:** if daily or weekly work of the first adopter depends on named agents or
commands on all three programs, text-only **agents and commands** ship next before that rollout is
called done (with work-kind selection); **step 4**, passive plugin imports (way (a)); **step 5**,
hooks, Jig-started scripts, native plugin imports (way (b), opt-in per machine/import, off by
default in managed runs, later at the desk; [ADR-0032](../docs/adr/ADR-0032-procedure-permissions.md))
and non-GitHub hosts; **last**, brokered read-only tool servers approved per machine.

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
3. **Approval and drive pinning:** one approval per version for all machines; a drive keeps its
   version from start to end unless withdrawn (fencing offers, claims and launch admission).
4. **Desk sessions:** starting the agent with `jig shared start` is enough at first.
5. **Private shared content in a public code repository:** only for owner-named pairs and entries
   marked `public: true`.
6. **Agents and commands:** out of version 1, unless daily or weekly work of the first adopter
   depends on them; then they ship next (text only) before the rollout is called done.

## Open question for the owner

1. **Should passive plugin imports (way (a)) wait for step 4 right after version 1, or ship inside
   version 1 (steps 1–3)?** Recommended: **step 4**, reserving `imports` in version 1's manifest so
   no format change is needed. External-repository fetching, source allowlists and licence checks
   would delay single-repository delivery unless the first adopter already needs an external plugin.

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

Only read (26 December 2026): Claude Code [skills](https://code.claude.com/docs/en/skills),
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

Not tried: full isolated runs, macOS, Windows, enterprise locks (`strictKnownMarketplaces`,
`disableSideloadFlags`, Codex `requirements.toml`, OpenCode system policies), `disableSkillShellExecution`
in `--settings` beside Jig's hook guard in a live session, OpenCode commands and MCP servers, and
whether a model follows precedence.

## Left out

- **Unsafe:** auto-following a branch, running unapproved hooks or plugins, installing unpinned
  packages.
- **Copying into code repositories** (copies drift) and **multiple shared repositories per hub**.
- **Removing old cached versions** (`jig gc` waits until it can prove no approved version, drive,
  offer, fetch or desk session uses one; each version is at most 5 MiB).

## Review

On 2026-12-26 an independent reviewer with fresh context examined
`d55c19579aa9b0c5157b1ce9b31472a2c2740892`
([first reading](https://github.com/jig-harness/jig/pull/5428#issuecomment-8091064644)) and
`17717632e4890b454b823ab8a85d0d958b13c338`
([second reading](https://github.com/jig-harness/jig/pull/5428#issuecomment-8091391576)): right
with changes. This revision has not yet been read independently.
