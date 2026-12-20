# Agent instructions: the `jig` plugin

These add to the [repository's AGENTS.md](../AGENTS.md) for anything under
`plugin/`. Claude Code and Codex install this directory onto every machine
that uses Jig, from the release channels built out of each version's tag
([README.md § Release channels](README.md#release-channels)), so a mistake
here reaches every repository at once.

## Rules

- **It runs from a copy.** Everything here must work from the plugin cache, a
  copy outside this repository with no `node_modules`: skill-relative paths
  (`${CLAUDE_SKILL_DIR}/…` in `SKILL.md`, `<skill-dir>/…` in reference files),
  the consumer repository as the working directory, and Bun's built-ins or
  vendored code only
  ([CONTRIBUTING.md § Adding or changing a plugin skill](../CONTRIBUTING.md#adding-or-changing-a-plugin-skill)).
  `tools/plugin/plugin.test.ts` verifies the built copy; `tools/plugin/artifact.ts`
  omits `__tests__/`, `AGENTS.md` and `CLAUDE.md`, so nothing that runs may
  read them.
- **The name never changes.** The plugin and both marketplaces are named
  `jig`, and `jig@jig` is what every machine and every repository's
  `enabledPlugins` know it by (`scripts/check-plugin.ts`). Should a rename
  ever be unavoidable, the Claude Code marketplace's `renames` map carries
  the old name to the new one.
- **Consumer values are configuration.** Read a repository's values through
  `shared/consumer.ts`, never by parsing `.config/jig.yaml` directly. Document
  every field in [CONFIGURATION.md](CONFIGURATION.md) in the same pull request,
  with its default and the skills that read it.
- **Every change ships as a version.** Add a [change note](../changes/README.md)
  with `release: patch|minor|major` (state what consumers must change first
  when breaking) and leave manifests' `version` and [CHANGELOG.md](../CHANGELOG.md)
  alone ([CONTRIBUTING.md § Releasing the plugin](../CONTRIBUTING.md#releasing-the-plugin)).
  A new `since:` names `next`.
- **A new skill** gets a row in [README.md](README.md), a place in
  [docs/LIFECYCLE.md](../docs/LIFECYCLE.md) (gate-checked), its name in both
  manifests' descriptions, its config in [CONFIGURATION.md](CONFIGURATION.md),
  and tests in `skills/<name>/__tests__/`. List POSIX-only suites in
  `POSIX_ONLY_SUITES` in [scripts/gates.ts](../scripts/gates.ts) with a reason;
  mark long suites `validation.separateSuite: true` in
  [.config/change-areas.yaml](../.config/change-areas.yaml).
- **Shared code lives in `shared/`**, beside `skills/`: skills import it by
  relative path, and nothing in `shared/` imports from a skill. Move a module
  there (with `shared/__tests__/`) when a second skill needs it.
  `scripts/check-skill-groups.ts` enforces it, and fails too when a skill's
  scripts import another [move group](../GLOSSARY.md#move-group)'s scripts
  (the groups are named in that script).
- **A skill holds the templates and gates it uses.** Move them from the module
  into `templates/` or `scripts/` (with `__tests__/`), never copy, and link
  from the module ([modules/AGENTS.md](../modules/AGENTS.md#the-module-contract)).
  List skill templates (MIT-0) in root `NOTICE` and copy to [NOTICE](NOTICE)
  (`cp NOTICE plugin/`).
- **The `jig` command** has the verbs `install`, `uninstall`, `upgrade` and
  `doctor` (`runtime/verbs.ts`); `jig gc` and `jig budget` belong to the
  standalone harness, not to `jig.ts`. Installed `jig` commands run copies of
  `runtime/launcher.ts` and `runtime/released-copy.ts` (`LAUNCHER_FILES`) from
  earlier releases, so cross-release CLI flags and env vars
  (`JIG_LAUNCHER_ROLE`, `JIG_UPGRADE_SCHEDULED`) must keep their meaning—read
  [CONTRIBUTING.md § Plugin runtime and launcher contract](../CONTRIBUTING.md#plugin-runtime-and-launcher-contract)
  before changing `runtime/` or `jig.ts`.
- **The standalone harness**, a separately installed `jig`, starts only through
  `runtime/standalone-harness.ts`, which refuses (exit 4) what it cannot
  verify. It imports only `node:` and small `shared/` modules and never
  searches `PATH`, uses a shell or downloads
  ([formats](RECORDS.md#the-standalone-harness-installation)). `launcher.ts` is
  the other launcher.
- **Failures are values; a throw is a defect**
  ([ADR-0012](../docs/adr/ADR-0012-failures-as-values.md)). Domain code
  returns an `Outcome` (`shared/outcome.ts`) with a stable `code` and a
  human-readable `reason`, and never throws; I/O edges wrap throws with
  `attempt`. A bug is a `Defect` (`shared/outcome.ts`); a refused CLI is
  `ExitError(USAGE_EXIT, …)`; a failure that must travel to a skill-script
  catch subclasses `JigError`. In the harness's `gc`,
  `scripts/check-throws.ts` fails any other throw.
- **The hub's core is portable** ([ADR-0016](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md)).
  The hosted hub's core and the shared modules
  declared portable import no `bun:` or `node:` module, package or runtime
  global (`Bun`, `process`); enforced by `scripts/check-portability.ts`.
- **Time is Temporal** ([ADR-0018](../docs/adr/ADR-0018-time-is-temporal.md)).
  Use `shared/time.ts` (`currentMs`, `currentIso`, `isoFromMs`, `parseMs`) and
  `Temporal.Instant` (stored as UTC to the millisecond, never bare
  `Instant.toString()`). Avoid `Date` (`bun run quality`'s `legacy-time`
  counter fails new ones); pin test time with `setSystemTime` or an injected
  `Clock`, never `spyOn(Date, "now")`.
- **Outbound calls use each system's governed transport** (root
  [AGENTS.md](../AGENTS.md) & [ADR-0021](../docs/adr/ADR-0021-outbound-calls-are-governed.md)):
  tracker adapters, `ghCall` for the forge, and store clients for reflection.
  Every call carries a deadline, list queries set a page size, recurring reads
  reuse per-tick results before sending, and states its measured single-request cost in the pull request.
- **Skills call each other by sibling path** (`../<skill>/scripts/…`), never
  through a path in the consumer repository. The scripts of `do-item` and
  `followup` are in `packages/harness/src/skills/`: start them with
  `runtime/standalone-harness.ts` or `skillArgv` (`shared/skill-program.ts`).
- **A runtime-specific capability names its fallback**
  ([M0](../modules/M0-instruction-architecture/README.md#invariant)).
  Host-injected tools are always optional; sibling slash commands
  (`/jig:<name>`) need no inline fallback ([README.md](README.md) documents
  cross-harness use). Every other capability names its fallback beside it;
  `scripts/check-skill-runtime-forms.ts` enforces the exact fallback forms for
  `${CLAUDE_SKILL_DIR}` / `CLAUDE_PLUGIN_ROOT` / `<skill-dir>`,
  `AskUserQuestion`, and `jig:review-arbiter`
  ([CONTRIBUTING.md § Paths and runtime-specific fallbacks](../CONTRIBUTING.md#adding-or-changing-a-plugin-skill)).
- **A hook** lives in `hooks/<name>.ts`, registers in `hooks/hooks.json` via
  `${CLAUDE_PLUGIN_ROOT}` (Codex ships an empty `hooks/codex-hooks.json`;
  `jig upgrade` registers Codex hooks via `runtime/codex-hook.ts`), follows
  [M1 core piece 8](../modules/M1-gates-enforcement-ladder/README.md#core-pieces),
  has tests in `hooks/__tests__/`, and runs from a copy in
  `tools/plugin/plugin.test.ts`.
- **`SKILL.md` is the agent's contract; `README.md` (where present) is the
  human's page.** Update both when behaviour changes; keep each to its reader.
- **No third-party lineage in procedures.** Never bring in a skill or
  procedure text from a public skill collection; recommend it in
  [RECOMMENDED-SKILLS.md](RECOMMENDED-SKILLS.md) instead. Permissively
  licensed libraries may be vendored with their licence beside them, listed in
  root `NOTICE` (copied to [NOTICE](NOTICE)) and named in the skill's docs.

## Authoring a skill

Write each part for the moment it is read
([M0 § Skills](../modules/M0-instruction-architecture/README.md#skills)):

- **Description**: lead with the distinguishing trigger and carry negative
  triggers ("not for X; use Y instead"); capped by
  `scripts/check-context-budget.ts`.
- **References**: name every reference in `SKILL.md` with when to read it;
  references over 100 lines open with a contents section linking headings.
- **No incident history or time-sensitive phrasing** in `SKILL.md` or
  references: state the rule, condition or version.
- **Discovery controls**: use `paths:` for file-area skills;
  `disable-model-invocation: true` for explicit-only skills
  (verify no model workflow relies on implicit discovery); never set
  `user-invocable: false` on a skill a pass or script starts via
  `/<name>` (it hides the menu, saves no budget, and makes Claude Code refuse
  `/<name>` prompts).

`bun run quality` ratchets these counts per file; fix debt when editing,
renaming or splitting a skill. List findings with
`bun modules/M0-instruction-architecture/reference/skill-authoring/check-skill-authoring.ts plugin/skills`.

## Verifying a change

```sh
JIG_GATES_SKIP_SEPARATE_SUITES=1 bun run gates
bun test --timeout 60000 plugin/skills/<skill>/__tests__/<file>.test.ts
```

Run the test files for what you changed and let CI's shards run the full
`drive-pr` suite. Inside a running drive, clear inherited `DRIVE_PR_*` vars
first (`env $(env | grep -o '^DRIVE_PR_[A-Z_]*' | sed 's/^/-u /') bun test …`).

## Changing `drive-pr`

Read [skills/drive-pr/references/consistency.md](skills/drive-pr/references/consistency.md)
first—it holds the state-sync, test-root, protocol-chapter
(`bun tools/protocol/generate.ts --check`), outbound-call deadline
(`shared/drive/proc.ts`), and safe once-per-pass skip rules.
