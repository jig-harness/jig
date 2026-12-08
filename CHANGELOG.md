# Changelog

Notable changes to Jig (called Groundwork up to 0.11.0). The format follows
[Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/), and versions
follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

A version number is the version of the `jig` [plugin](plugin/README.md)
(`version` in `plugin/.claude-plugin/plugin.json` and
`plugin/.codex-plugin/plugin.json`), and each release is tagged `v<version>`.
Machines receive a change to the plugin only through a new version.

This file is written by the release step, not by hand. A pull request adds a
[change note](changes/README.md) under `changes/` instead; after the merge,
`scripts/release.ts` writes every note here and deletes it. A note that asks
for a release (every pull request that changes `plugin/` has one) becomes the
next version's section, and the step moves both manifests to that version
and tags it. Changes outside the plugin that a team using Jig would notice
(modules, templates, the documents it reads to adopt Jig) are listed under
**Unreleased**; Jig's website, CI and maintainer tooling are not listed
([which changes get a note](changes/README.md#when-a-pull-request-needs-one)). Why it works this way:
[ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md).

Before 1.0.0, a minor version can change behaviour that consumers rely on; such
changes are marked **Breaking** and say what a consumer changes.

## [Unreleased]

### Added

- `/followup`, Jig's own post-merge pass (`.claude/skills/followup/`): after
  a pull request merges, it reports what the merge still owes, with the
  evidence for each, and carries out what it may on its own. It covers the
  tracker item and its deferred findings, the release tags, on every merge
  (`scripts/release-tags.ts` lists every released version without an
  annotated tag on origin, at the commit that set it), the website (whether it deployed, and `scripts/site-diff.ts`, which
  builds the site before and after the merge and lists every page whose
  content changed, plus the hand-written text the merge should have changed
  and did not), the status pages and the documents that cite them, consumer
  repositories, and cleanup. Before the merge it lists what the merge will
  owe. The website's tests now fail when the factory page draws a roadmap
  item as not built after it has left the roadmap. Jig's own skills
  (`.claude/`) are now a high review-risk area, like the other agent
  instructions.

- `website/`: the jig-harness.dev site, an Astro build that renders this
  repository's documents as designed pages: the module map and a page per
  module (its levels with the audit's criteria, its mappings by CI
  provider), the software factory with its two figures, the adoption guides
  with a plan per profile and a hand-off link, the plugin, every skill,
  principle and glossary term, and what's new beside the roadmap, in light
  and dark, with search and term definitions in place (a module's pill
  opens its name and the problem it solves; an "i" beside a term of art such
  as *station* opens its glossary entry). Parsers read each
  kind of document and are tested against the real files; links land on the
  matching page or term, and the build fails on a broken one. The live audit
  example is rendered at build from a committed run. CI builds the site
  whenever the documents or the site change, and `main` deploys it as a
  Cloudflare Worker that serves it only to readers who opened a private
  link, so it can be shown to reviewers outside the team. Jig's mark now comes
  without letters too, square in light, dark and accent, for favicons and
  avatars. [design/website.md](design/website.md) has how it works and what
  is left.
- `/website-update`, one of Jig's own maintenance skills
  (`.claude/skills/`, not shipped in the plugin): it reviews every commit to
  `main` since the site was last checked (`website/content-sync.yaml`),
  fixes the site's hand-written copy, parsers and counts that a change left
  behind, in one draft pull request, files follow-ups for what is too large
  to review well, moves the record forward and reports.
  `bun scripts/website-sync.ts` lists the commits with their size and how
  each bears on the site, read from the change-area catalog; it marks those
  over 5,000 counted lines (`--max-lines`) for that call, reviewed when the
  parts the site renders are small enough. The context budget gate now also
  measures `.claude/skills`, in one session listing with the plugin's skills
  (M0's discovery check gains `--bare-skills` for that), and
  [CONTRIBUTING.md](CONTRIBUTING.md#jigs-own-skills) says where such skills
  live and how Codex finds them.
- Jig as a software factory: [FACTORY.md](FACTORY.md), which replaces
  `PLAYBOOK.md`, starts from what a factory of AI agents runs on, the
  repository's scaffolding for context, verification and kept knowledge, and
  which modules build each part, and how Jig fits an organization's own
  tools and values (modules, configuration layers, the tracker interface
  with Linear as its first adapter). It then maps the stations at the
  design-and-planning level (a feature or an epic) and the execution level
  (one work item), with what runs each station, what stays with a person,
  what is not built yet and what Jig leaves to the platform underneath. The
  README introduces the idea, and the glossary defines *software factory* and
  *PR (pull request)*.
- `tools/launcher/`: the issue tracker's "open in coding agent" button, as a
  machine-level tool. It assigns the issue to whoever opened it, saves the
  issue to a context file that `/jig:do-item` reads, picks the repository
  from the issue's label, and opens the workspace provider with the prompt
  (Conductor first, where a routed issue's agent starts once you click
  **Create**). Linear is the first tracker, behind a tracker interface.
  `install.ts` wires it into Linear's desktop app; its configuration is
  `~/.linear/launcher.yaml`.
- [design/reflection.md](design/reflection.md) describes the Notion store
  for reflections ([ROADMAP.md](ROADMAP.md) item 7) and a future Jira store.
  [design/](design/README.md) holds the designs of roadmap items until they
  are built.
- Every pull request re-evaluates the audit skill against its change
  ([CONTRIBUTING.md](CONTRIBUTING.md#keeping-the-auditor-current)).
  `bun run gates` fails until Jig's own audit record scores every current
  criterion and Jig's configuration exists, fits the audit's schema and has
  no unknown key in a Jig section (`scripts/check-audit-fit.ts`); the review policy flags a pull request that
  does not say what it changed in the audit.
- The parallel-workspace rules are written down, each with its reason: reuse
  a branch before creating one, never move work with `git stash`, install
  only with `bun install`.
- Jig's own pull-request lifecycle is written down: read the whole diff and
  run the gates before opening, open as a draft, mark it Ready after the first
  review round, merge only once a round after Ready has settled with the
  required checks green, and a person merges. `.config/jig.yaml` declares
  `drive.reviews_drafts: true`, the fact the draft-first order rests on.
- The factory on the site, redrawn and split into pages. Every actor is a
  chip that says what it is (`/` a skill, `@` the agent, `>` a tool, a
  silhouette for a person, a dashed chip for work not built yet) and opens
  what it does on hover, in the figures, the tables and the rendered
  documents alike. Figure 2 names what each station hands on, draws the
  follow-up return and the learning loop as the orbit around both levels; a
  third figure crosses every actor with every station; the scaffolding
  section places each verification module on the time axis of a session.
  The overview keeps the figures and the boundary; the scaffolding, each
  level and the learning loop have a page each, and every link into the old
  page lands on the section's new one.
- The site's plates (`website/public/plates/`): line drawings in the manner
  of a patent engraving, drawn in the ink token so they follow the theme
  (`Plate.astro` masks each file onto the text color). The factory page opens
  on a cross-section of a hall whose stations stand on scaffolding, each
  scaffolding job has its own plate, and the two levels, the learning loop,
  what stays with a person and what the platform supplies each have theirs;
  the home page's lede shows the jig itself; a faint scaffolding lattice
  lies behind sunk bands. [design/website.md](design/website.md) keeps the
  prompts and the conversion, so a plate can be drawn again.
- A "What you get" page on the site (`/features/`), rendered from the new
  [FEATURES.md](FEATURES.md): what a team can run, install or copy from
  Jig today, one section per feature with the skills that run it, the
  modules that state the practice and what is still open on the roadmap. The
  page is in the navigation, the footer, the home page's evaluator path and
  the search index.
- The website highlights the code in fenced blocks (such as the examples on
  the skill pages) in the site's own colors, in both the light and the dark
  theme.
- The roadmap's later work gains an evaluation of Bun's own linter and
  formatter (`bun lint`, `bun fmt`) as a replacement for Biome once they ship
  in a stable Bun release, with what the move would cost: the custom rules,
  the ratchet's counting, the rule settings and the module mappings.
- The website serves every page as Markdown for coding agents (each page at a directory address; the not-found page has no twin): a request that asks for `text/markdown` gets the page's Markdown twin (also at the page's address with `index.md` added), and the site has an `llms.txt` at the root and one in each of the modules, skills, principles, factory, adopt and plugin sections, linking to those twins, the section overviews and the skills' agent contracts among them. The build converts each page, keeping the anchors twins link to, checks every link in the twins and the `llms.txt` files, and fails on a missing page, twin or anchor ([design/website.md](design/website.md#text-for-agents-markdown-and-llmstxt)); the glossary defines the term.
- The roadmap gains item 22, merge conflicts measured: a report of where a
  repository's merges conflict, from its git history and from each
  resolution `resolve-conflicts` makes, with the cause of each conflict and
  the change that removes it. [design/merge-conflicts.md](design/merge-conflicts.md)
  has how it will work, starting from a replay of Jig's own history. The
  glossary gains *conflict hotspot*.
- [M16](modules/M16-releases-versions/mappings.md)'s mappings cover a released package's path to its registry: checks of what the package holds before it publishes (publint, Are the Types Wrong?, `twine check`, check-wheel-contents, `cargo publish --dry-run`), publishing without a stored token through npm's, PyPI's and crates.io's trusted publishing, and preview packages a consumer can install from a pull request before it merges. The glossary defines trusted publishing, provenance and preview package.
- [M16](modules/M16-releases-versions/mappings.md#listing-what-the-release-contains)'s mappings cover listing what a release contains: generating a software bill of materials from the tag's commit for npm, Python, Rust and container images, including bundled artifacts and builds with their own target or features; exporting a GitHub repository's dependency graph as an inventory of the repository, not a release; and attesting the bill of materials to a file or a container image with `actions/attest`, and verifying it. The module lists a bill of materials for each release as future work, and the glossary defines it.
- [GLOSSARY.md](GLOSSARY.md) defines a *seed lens*: a review lens Jig ships, the review form of one rule a Jig module states, for the part of the rule no gate can check. Seed lenses are planned for the `review` skill ([ROADMAP.md](ROADMAP.md), item 23).
- [GLOSSARY.md](GLOSSARY.md) defines *collection kind*, *lifecycle
  predicate* and *collection receipt*, the terms of the designed garbage
  collection of a developer machine's leftover worktrees, scratch, containers,
  branches, tool state and processes.
- The Orca workspace tool passes `--model`, `--effort` and `--surface` to
  the agent it starts, and with `--no-agent` runs the create hook in a
  background `setup` tab, still once per worktree
  ([tools/orca](tools/orca/README.md)).
- The glossary defines a **route**: the agent, model tier and reasoning
  effort chosen for one piece of work, derived by rules a repository
  declares, with the reason recorded on the pull request
  ([GLOSSARY.md](GLOSSARY.md)). The design that derives it is
  [design/agent-routing.md](design/agent-routing.md), decided in
  [ADR-0009](docs/adr/ADR-0009-routes-are-derived-by-rules-as-data.md).
- [GLOSSARY.md](GLOSSARY.md) defines the terms of the planned dispatcher,
  which starts the execution line's stages with nobody at the keyboard:
  dispatcher, tick, session runtime and factory identity, and the terms
  of its control function: outcome log, stage drift and nudge.
- [M12](modules/M12-parallel-agent-ergonomics/mappings.md#worktree-managers--agent-runners--where-the-hooks-wire)'s mappings say where Worktrunk runs a repository's worktree create and remove hooks: its blocking `pre-start` and `pre-remove` hooks in `.config/wt.toml`, each inside the worktree, so a failed remove hook keeps the worktree and its unsent reflection findings. Worktrunk skips project hooks when their approval is declined, so the hook must be approved before a removal for that guarantee to hold.
- [FEATURES.md](FEATURES.md) has a feature for the line running with
  nobody at the keyboard: the dispatcher that restarts stopped drives and
  reaches a person's phone, its outcome log and dashboard, the dispatch
  labels a person steers with, and the pull requests of a contended area
  driven one at a time.
- [GLOSSARY.md](GLOSSARY.md) defines the test-to-code ratio: the lines of
  tests divided by the lines of code in the code-stats skill's default area,
  the figure its report states beside both counts.
- M0’s discovery-budget check accepts `--commands <dir>` to include legacy command descriptions in the shared skill listing, with nested names, fallback descriptions, exclusions and skill shadowing.
- M12 records Rex as a workspace runtime to watch, with conditions for
  reconsidering a provider. The glossary defines the program status a
  program reports to its terminal through OSC 7501.
- Defined the planned priorities record, progress review and overview terms,
  with a design for reproducible ranking and confirmed browser actions.

### Changed

- Jig's own CI runs on Linux only for pull requests and pushes to `main`.
  macOS and Windows move to a new nightly workflow
  (`.github/workflows/nightly.yml`) that runs the gate set on both and the
  drive-pr suite on macOS against `main` once a day, or on demand for any
  branch. The Linux gate job is now `gate-set`; the required `gates` check is
  unchanged.
- Jig's own CI runs every job on Blacksmith runners instead of GitHub-hosted
  ones: Linux on `ubuntu-2404` (`gates.yml`), and in the nightly run macOS on
  `macos-latest` (Apple Silicon) and Windows on `windows-2025`. The gate jobs
  are named `gates (linux|macos|windows)`; the required `gates` check is
  unchanged. `.github/actionlint.yaml` declares the runner labels.
- M1's pull-request workflow template selects work in one resolver job
  instead of a change-detection step copied into each job. Its single required
  check is now an aggregator job that runs on `!cancelled()` (not `always()`),
  fails when a selected job failed or was cancelled, and names the jobs that
  did. Every job has a timeout, and event values reach scripts through `env:`.
  The template says why a required workflow is never path-filtered at trigger
  level: a skipped required job counts as passing.
- Jig's own `gates` workflow: the `gates` check runs on `!cancelled()` and
  names the jobs that failed, and every job has a timeout.
- M10's CI architecture and pipeline templates run a suite per change only
  when a merge or the `verified` pointer waits for it; slow suites nothing
  waits for, such as a full end-to-end run or coverage, run on a schedule or
  on demand with a cheap proxy per change. A new table says where each kind
  of suite runs.
- M9's issue templates put a gate-firing flag on the item that ships the
  change, never on its epic, and define an epic by its role rather than by
  how many children it has.
- M9's memory tiers keep all work state on the tracker, give the in-session
  tier its worktree scratch, warn that scratch is invisible to other
  worktrees, and define a handoff: Done, Remaining, Decisions, Uncertain, then
  a `Resume:` line. Work state has one authoritative store; a second one
  beside it is ruled out.
- M0 records which instruction files each agent runtime was observed to load.
  An import is not a pointer, and a nested instruction file extends its
  parent rather than relying on any runtime's precedence. Tool-specific files
  import the universal file where the runtime can.
- ROADMAP gains new modules (M13 pipeline economy, M14 testing strategy,
  M15 contracts and error handling) and the corrected designs for the existing
  modules.
- Website: the navigation item that opens the plugin guide reads "Install"
  instead of "Plugin", matching the page it opens; the factory page's
  learning loop and the skills page name `reflect` and `review-reflections`
  as the skills that run the reflection cycle, and the module index lists
  both under M8, so their skill pages carry its chip; the adoption guide's
  search entry finds its grandfathering section. The module map lists
  modules in id order, as the home page does, instead of the default
  adoption order with a rank beside each id; the adoption guide and each
  module's page keep the order.
- The principles page shows each principle's statement and the first
  paragraph of its why, with a link to where it is visible on the site,
  instead of the title and one-liner alone.
- The website's What you get page (`/features/`) now matches the factory
  pages: its intro sits beside a plate, an at-a-glance card for each feature
  links to its section, and each section shows its own plate, its skills as
  chips that open what each one does, the factory stations those skills run,
  and each piece of work not built yet beside a chip for its roadmap item.
  The factory overview links to it.
- The website shows a skill the same way wherever it appears. On the module map and in a module page's "Run it with" panel, skills are now the factory pages' chips (`/` for a skill, `@` for the agent), and hovering one opens what it does.
- A module named in a page's text (`M7`) now opens the problem it solves when hovered, as the module chips on the factory pages already did, and its bare id is set as an id.
- Website: the top bar keeps to one row on every desktop width. Its links run
  from what Jig is (Features, Factory) through putting it to use (Adopt,
  Install) to the reference behind it (Modules, Skills, Principles, Glossary);
  the footer follows the same order. The theme switch is an icon, a sun or a
  moon for the theme in effect: it follows the system's setting until the
  reader picks light or dark, then keeps that pick.
- Website: the factory overview opens with its hall drawing as a hero: larger,
  behind the intro, fading into the page on its left, right and lower
  edges. Other pages can use the same pattern by adding `bleed` to an
  intro row. The overview's closing blocks (the learning loop, what stays
  with a person, what Jig leaves to the platform) now stand one above the
  other in the same layout, each with a larger drawing beside its text.
- Website: What you get opens with its tool-wall drawing as a hero, the same
  way the factory overview does: larger, behind the intro, fading into the
  page on its left, right and lower edges. A page using the pattern can now
  set the drawing's width and how far it reaches past the window's edge.
- The roadmap and the plan no longer list the M11 heartbeat as open work; it shipped with the cadence registry and the staleness classifier.
- FACTORY.md's supply-chain bullet names what M1 covers beside pinned
  automation: the release cooldown, the install-script allowlist and layered
  secret scanning.
- `design/plan.md` item 15 drops the skip check, stale-test triage, behaviour
  pins and runtime canary, which M14 now carries; the exceptions that prune
  themselves stay listed.
- The website and [FEATURES.md](FEATURES.md) call the parts a feature or
  factory station still lacks **On the roadmap** instead of "Not built yet",
  so the label reads as a planned addition with its roadmap item rather than
  as a feature that does not exist. The feature field, the dashed chips, their
  popovers, the factory legends and [FACTORY.md](FACTORY.md) use the one
  wording.
- The website's home page is laid out around its drawings: the jig stands
  beside the opening statement as a bleed and is assembled and closed by the
  first stretch of scrolling (a [plate sequence](GLOSSARY.md), CSS alone,
  a still plate without scroll-driven animations, under reduced motion or
  in a window narrower than 1000 pixels); the module map
  has a strip of its own under the factory, with what a filled cell means;
  the ways to use Jig each stand beside a plate; the page closes with
  where to start, above the foundation plate rising from its foot; the list
  of principles leaves the home page, which links to them from its close,
  as the module map's page now does. The frames are provisional, cut from
  the jig plate; [design/website.md](design/website.md) has the series
  to draw in their place.
- On the website, the left-hand index of a page of in-page sections (the features page, the plugin guide, the "On this page" lists) now quietly marks the section being read as you scroll.
- The website's home page draws its jig from a model: a self-centering
  doweling jig, built in Blender from the sources in
  `website/models/doweling-jig/`, drawn in the browser as a technical
  drawing in the page's own colors (paper faces, ink edges and silhouettes),
  closed by the first stretch of scrolling, turned a little as the page
  scrolls, and swivelled a few degrees by the pointer. Its shade is engraved:
  the jaws and the guide block are hatched where they turn from the light,
  the board carries its grain, and the round parts stay plain, all drawn
  from the model's UV maps in the page's own colors. The still plate stands in for it under reduced motion, without
  WebGL or without JavaScript. The provisional frame series it replaces is
  removed.
- The README's opening line, which the site's `llms.txt` also uses as its
  summary, now says who Jig is for and names all it provides: "A jig for AI
  coding agents: modular delivery practices, shared skills and gates, and an
  auditor that scores your repository."
- The website's Factory and Adopt sections show their pages in the header:
  a menu under each entry lists them (Escape closes it), and on each of the
  section's pages a bar under the header holds them, with the current page
  marked, as the reader scrolls. It replaces the page switch each page carried in its body.
- A skill's page lists the other skills in the same side index the
  principles and the adopt pages use; a list taller than the window scrolls
  within it.
- Jig's own CI holds between review rounds: `.config/jig.yaml` sets `ci.hold_label: ci:hold` and `ci.required_checks: [gates]`, and `.github/workflows/gates.yml` honours the label in the shape [M13's hold](modules/M13-pipeline-economy/README.md#7-hold) states. While a pull request carries it, every job but `gates` skips and `gates` fails, naming the label; `/jig:drive-pr` adds it before a round's intermediate push and removes it at convergence, which runs everything on the head the merge waits for. The gate set and the drive-pr suite are declared heavy for M13's workflow-convention lint, which checks the hold's trigger, guards and held-head step.
- The website's type check, parser tests and build run as steps of the gate-set job instead of a job of their own, selected by the `website` area. That area now follows what the site reads, listed in a new `site-sources` area (the documents the site renders and the audit skill with the code its renderer imports), rather than every document, plugin file and skill: a change to a change note, a design document, or a skill's scripts and tests no longer runs the site's build. A test derives what the build imports, collects and reads, and fails when a file of it does not select the website.
- The drive-pr suite runs in 3 shards instead of 4, and the `gates` job that collects the other jobs' results runs on GitHub's smallest hosted runner: a job bills whole minutes, so the shards fill them and the job that only reads results takes no Blacksmith minute.
- The roadmap and the plan lay out Windows support for `drive-pr` and
  `do-item` in steps: a Windows test harness, a pass's processes without `ps`
  and POSIX signals, state and locks hardened for Windows, the skills under
  Git for Windows' Bash, then PowerShell for Codex.
- The module map on the website starts on Team/Standard instead of Solo/Lite, so it opens with more of the modules filled and a clearer picture of what a team takes and leaves. The profile switch still offers every profile.
- Hovering or focusing a row of the home page's map opens that module's popover, the same one the module chips show, with a link to the module.
- The [queue-watchdog](modules/M13-pipeline-economy/templates/queue-watchdog.yml)
  and [runtime-canary](modules/M14-testing-strategy/templates/runtime-canary.yml)
  workflow templates check out Jig without a token of their own: Jig's
  repository is public, so the checkout needs no credential. A workflow
  copied from an earlier template can drop the Jig checkout's `token` line
  and the secret it names.
- **Breaking** for a workspace launcher that relied on its Orca provider
  starting `claude`: without an `agent` setting the launcher now starts no
  agent. The worktree opens in Orca, the repository's create hook runs in its
  `setup` tab without holding the launch, and the first prompt goes onto the
  clipboard and into the worktree's Orca comment, for the person to start the
  agent, model and effort they choose. Set `agent` (with optional `model`,
  `effort` and `surface`) to keep the agent started
  ([tools/launcher](tools/launcher/README.md)).
- [ADR-0005](docs/adr/ADR-0005-herdr-is-the-primary-workspace-runtime.md)
  is amended: Herdr stays the first workspace runtime for Jig's tooling,
  except the planned dispatcher, which targets Orca first.
- Each feature in [FEATURES.md](FEATURES.md) opens with the problem it
  solves, as a team would say it. The work-item feature says how a drive
  survives its driver: its ledger on the pull request, a takeover from any
  clone, and a parked question that reaches a person's phone. Each feature's
  roadmap entries name the work the roadmap holds open.
- [README.md](README.md) opens with the problem a team that builds with
  agents meets, before saying what Jig is. Its software-factory section now
  tells the line one work item runs along, then the jobs of the
  scaffolding under it, and links [FACTORY.md](FACTORY.md) for the rest.
- The home page lists the problems Jig addresses and walks through a recorded
  pull request. The run checks calendar dates, clock times and its actors;
  events after midnight show their date. The factory reference describes the
  dispatcher's current behavior and the repository's post-merge command.
  The factory site preserves the follow-up runners and the separate roadmap
  caveats in its execution figures and explanation.
- [FACTORY.md](FACTORY.md) tells the factory from the line outward. It opens
  with the problem it solves, follows one work item along the line, and then
  describes the dispatcher in a new section, "With nobody at the keyboard".
  That section covers what the dispatcher starts, what reaches a person, the
  outcome log and its dashboard, accounts and their usage limits, contended
  areas driven one at a time, and what it never does. Deciding what to build,
  the scaffolding, the learning loop, what stays with a person and what the
  platform supplies follow. Roadmap work is linked from "On the roadmap"
  sentences, not cited by number.
- [GLOSSARY.md](GLOSSARY.md) defines a re-drive: the dispatcher starting a
  converged drive again once its pull request has gone stale.
- The README and the home page open with what Jig is: a harness for teams
  that build software with AI coding agents, the rules, skills and checks it
  gives a repository, and the line that carries each change to merge. What
  goes wrong without it follows as its own section on the home page.
- The planned hub and dispatch board treat phone access as a required read-only surface, with an explicit scope, private HTTPS setup, availability requirements and phone acceptance budgets.
- Settled the planned priorities design: work competes in priority lanes
  (Urgent, High-priority bugs, then weighted lanes for other bugs and core,
  tactical and peripheral goals), set in a host-local weights file read on
  every tick. Defined the priority lane, peripheral floor and weights file
  terms.
- [M7](modules/M7-pr-lifecycle-review/README.md) no longer lists a reviewer runtime as left out by design. It now names the reviewer-evidence contract that the drive reads and a reference reviewer that implements it, planned as `jig-harness/ai-review` in its own repository. The Standard level says the automated reviewer can be any reviewer that meets the contract. Decision record: [ADR-0027](docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md).
- M7's [mappings](modules/M7-pr-lifecycle-review/mappings.md) gain a table of the reviewers a team can add today, most with its own model key: PR-Agent, openai/codex-action, anthropics/claude-code-action, the opencode GitHub Action, CodeRabbit for public repositories and the reference reviewer. Each row says what the reviewer posts of the evidence the drive reads and whether drive-pr has a built-in profile for it.
- The [glossary](GLOSSARY.md) defines *reviewer-evidence contract* and *reference reviewer*.

### Fixed

- M6's changed-docs recipes (GitHub Actions and GitLab) read the changed
  documents the way M4's do: `git diff -z` into a file, with the
  `'docs/*.md'` pathspec. Documents directly under `docs/` are no longer
  skipped, names git would quote (non-ASCII characters, quotes, newlines)
  reach the checkers intact, and a failing `git diff` fails the step instead
  of reading as no changed documents. The GitLab recipe picks the sections
  manifest by stage directory, as the GitHub one does, so a document outside
  the stage directories no longer fails for want of a manifest. It also runs
  only in merge-request pipelines, fails under a shell other than bash, and
  extracts the base tree's gate scripts, with the `lib/` they import, into a
  fresh directory outside the merge request's checkout.
- M4's frontmatter-check test writes every temporary document and schema to
  a scratch directory outside the repository, so a suite that reads every
  Markdown file in the repository at the same time no longer fails on a file
  deleted mid-read.
- Renovate no longer reads the pinned, drifted and malformed versions inside `fixtures/` folders as Jig's own dependencies, so the Dependency Dashboard stops offering updates that would break the gates' test inputs and no longer reports a failed lookup for a fixture workflow.
- A link to a section of the getting-started, plugin, features or
  principles page no longer stops well below the header: it lands just
  under it.
- M0's skill-invocation fallback gate recognizes generated-file exemption banners
  within the first 5 lines after a leading frontmatter block of any length.

## [0.388.1] - 2026-12-08

### Fixed

- A refused re-drive of a converged pull request can run again when the head
  changes or when a conflict has a new base commit. `jig ask` names a standing
  refusal, and `jig send … rearm` can request a retry for a stale converged drive.

## [0.388.0] - 2026-12-08

### Added

- Operators can choose an account's stages and model and tune the host's
  wall backoff and load thresholds in `dispatch.local.yaml`. The
  dispatcher keeps running with the last valid local settings when an edit
  fails validation, and reports what needs fixing. When it cannot save or
  read those settings, it stops new launches until a valid edit is saved.
- The plugin's shared JUnit reader keeps a failed case's failure message,
  the `message` attribute of its first `<failure>` or `<error>`, beside its
  result, so a gate that reads a report can tell two failures under one
  name apart.

## [0.387.1] - 2026-12-08

### Fixed

- Drive lock recovery tests keep their pass and quota fixtures active while waiting for takeover, so a delayed CI runner can still observe the transition.
- Keep the bundled YAML parser aligned with its installed source.

## [0.387.0] - 2026-12-08

### Added

- `followup.ts item <issue.json>...` plans where each item the merge closes
  ends: its state, whether it stays open, and whether the out-of-tree arm
  files the owed steps or the item holds them. `settle` refuses a merge
  whose items have no plan, and its report (`leftOpen` in `--json`) lists
  every merged item the follow-up leaves open, with its state, what it
  waits on and who closes it. A dispatched follow-up names those items in
  its closing report.

### Changed

- `/jig:do-item` and `/jig:drive-pr` now tell a pass never to edit an
  installed dependency (a file under `node_modules` or in the package
  manager's cache), because an edit there can change that dependency in every
  other worktree on the machine. They name the declared routes instead: a
  version bump in the manifest and lockfile, or a patch committed to the
  repository (`bun patch <package>` and `bun patch --commit <package>` with Bun), and
  say that a check reporting a modified installed dependency is answered by
  reinstalling from a clean cache, not by refreshing a vendored copy from
  it. **Consumer action:** none.

### Fixed

- A serialized area whose converged leader has failing checks can drive an expedited fix when the rest of the group has converged and no drive is active.
- The dispatcher starts the first drive of a pull request opened by a pickup on Orca, as it does for a pickup under the process runtime.
- A systemd wake can load a file-backed credential from a source using supported unit specifiers such as `%h`. An unsupported specifier is named in the refusal, and the request stays pending for the timer.
- A drive that stops because a person's answer to its `round-ceiling` or `divergence-stop` park keeps it stopped no longer reports a tool failure. Its closing report and stop line name the park and the answer, with cause `needs-person` and a next step that carries the answer out or arms the drive with `--past-ceiling`. A drive that stops on a real exit-1 failure still reports `tool-failed` and asks a person to read the log.
- Dry-run circuit checks leave the drive's in-process stop markers untouched, so later evaluations report the stop they actually reach.
- The post-merge follow-up (`/jig:followup`) no longer reopens an item its
  merge closed to park it in `ops_pending` beside the item it files for an
  unchecked out-of-tree step. Each step a person owes is now tracked in one
  open item: an item carrying the manual-operations label stays open in
  `ops_pending` as the steps' home, and nothing else is filed for them; any
  other item ends at the repository's post-merge state (`done` by default)
  while each step gets an item of its own.

## [0.386.1] - 2026-12-08

### Fixed

- `jig dispatch check` rejects special files before reading them and applies the inline size limit to the target of an internal link. Git's line-ending conversion still works for unchanged files.

## [0.386.0] - 2026-12-08

### Changed

- An enrolled dispatcher reads the refs and files the hub cannot keep
  through its checkout's own clone with Git, as it already read its
  configuration: one `git ls-remote` a tick answers every branch tip and
  tag of a repository, so the base branch heads that serialization and a
  stopped drive's conflict compare against, and the tags the release
  station waits for, cost no API request, however many base branches a
  tick reads; the change-area catalog is fetched through the clone too. A
  clone that cannot be trusted to reach the forge itself (several remote
  URLs, a URL rewrite, another repository), a listing that fails or a
  branch it does not name is read on the forge, as without a hub.
- An enrolled dispatcher counts its running drives' unresolved review
  threads (the thread samples, and serialization's thread counts) from the
  hub's thread inventory of each pull request the hub's copy served whole
  and current, sending the forge no GraphQL count for them; a pull request
  the copy does not serve is counted on the forge.
- The hub keeps each open pull request's changed files as the forge lists
  them at its head (one conditional request per 100 files, under the App's
  Pull requests permission), and an enrolled dispatcher's serialization
  reads them from the copy instead of listing each pull request's files on
  the forge, while the base branch's tip, read in the clone, is still the
  base commit the listing was read at. A pull request whose base branch has
  moved since, and a listing at an earlier head or base, cut at the forge's
  3,000-file limit, read while the pull request moved or that the hub could
  not read, is read on the forge.
- [ADR-0016](docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-08--routes-of-the-reads-outside-the-world-view-v17)
  names the reads an enrolled dispatcher still makes on the forge: the
  board read and the release tag reads before a write, as checks at use,
  and park threads, reviewer-failure check runs, plan merge proofs and
  pickup-condition liveness until each moves to the hub, in the order of
  the cost the outbound-call ledger measures. The hub's GitHub App keeps
  its permissions: no Contents.

## [0.385.1] - 2026-12-08

### Fixed

- Restored the bundled YAML parser to match Jig's pinned dependency, including its rejection of non-scalar mapping keys. **Consumer action:** none.

## [0.385.0] - 2026-12-08

### Added

- The tracker interface removes a `blocks` relation: `unrelate(key, "blocks", target)`
  on GitHub Issues (its issue dependency), Linear (its relation) and Jira (each
  link of a type `issue_tracker.jira.link_types.blocks` lists), and
  `tracker.ts unrelate <issue-key> blocks <target-key>`, which prints
  `removed: false` and writes nothing when the tracker holds no such relation.
  Each removal goes through the adapter's transport and is counted in the cost
  ledger. Nothing calls it yet; the epic planner will.

## [0.384.0] - 2026-12-08

The scheduled jobs now run only a plugin copy that is a release.

### Added

- The hub says how it is doing. `health` answers each scheduled job's class (green, degraded, red, stale or running), each webhook source's and enrolled host's feed age, each budget, each threshold the design sets (apply lag, webhook acknowledgement, host-protocol and change-feed latency, change-to-host latency, the read-through share, drift, a budget's remaining share, spend against one host's baseline, a late sweep or re-validation) and its optional sinks' last results, with an overall class. Hosts read it with `POST /v1/health`, the feed listener serves `GET /health`, and the hub keeps it in `health.json` beside its database. See [Observing it](plugin/hub/README.md#observing-it).
- The hub's events, metrics and job cadences are declared in `plugin/hub/telemetry/`, after [M11](modules/M11-process-observability/README.md)'s event schema, metric registry and cadence registry, and the hub emits the signals the design names: webhook intake per source, the sweep and re-validation, reads per host, the change feed, change-to-host latency, quota per credential, repository and operation, host report ages, host-protocol latency and coded failures, and defects per boundary. A job's runs in the worker thread now reach the serve process's log and metrics.
- Optional `observability` settings: an OTLP collector (`collector.endpoint` and `headers`) that receives the hub's logs and metrics, an external heartbeat monitor (`monitor.url`) pinged when the hub starts and after each sweep, and `spend_baseline`, one host's GitHub requests a day per repository. Each is off by default, sent through the governed transport, and checked when set: `health` is degraded while its last attempt failed. An export that failed has not delivered its batch — a retryable failure puts it back for the next flush, and what cannot be retried is counted as dropped — and a 200 whose body reports rejected records or points (OTLP's partial success) is a failed export whose rejected records are counted as dropped, never re-sent.
- `jig doctor hub` checks what the running hub observed: its health, each sink that is set (failing until one export or heartbeat has succeeded), the sweep's progress, the change feed's subscriptions, and whether admitted deliveries are being applied. A sink result read while the hub is not running says so: it names the settings the hub last ran with, which a later edit may have replaced.

### Changed

- Before a scheduled job (`jig gc`, the dispatcher, a woken tick) runs anything from the installed plugin copy, its launcher checks that the copy is a release: the copy's git tree id (the hash git gives its file paths, git modes and bytes) must equal what the clone of the `jig` marketplace that Claude Code or Codex keeps holds in its current commit, or in a commit that records the copy's version, unless a rollback withdrew that version. A marketplace pinned at a tag or following `main` keeps working. A copy that was edited after it was installed, one whose version the clone no longer records, one whose marketplace is registered from a local folder and one that cannot be checked are refused with a named reason (`modified-copy`, `no-release-record`, `unverifiable`) on the job's error output and in a `refusal.json` file beside the launcher. The scheduled upgrade checks the installed copy before it runs it, and the job's copy is checked again after the upgrade. `jig doctor` fails the job's launcher check while that record stands, naming the reason beside the launcher check's own result; the next run that passes the check clears the record. The check starts with a launcher copy that has it: a scheduled upgrade refreshes the copies. The `jig` command you run yourself is not checked. **Consumer action:** advised at machine. After the release reaches a host, run `jig upgrade --jobs-only` if the host has upgrades off or is pinned, then `jig doctor`. When it names a refused copy, do what the reason says: for `modified-copy`, delete the folder it names and reinstall the plugin through the agent tool; otherwise run `jig upgrade`.
- **Breaking:** A plugin that Claude Code loads in place from a local folder, or that either tool installs from a marketplace registered from a local folder, no longer runs the scheduled jobs: the launcher refuses it (`loaded-in-place`, `no-release-record`). **Consumer action:** required at machine. On a host whose jobs run from such a plugin, remove the local `jig` marketplace and install the plugin from a release channel, following "Switching channels" under "Release channels" in `plugin/README.md`; `jig upgrade` alone keeps the local registration. **Detect:** `plugin-source:path`.
- Every hub log line goes through one check before it is written or exported: a field that holds a body, a header, a token or comment text is dropped, a secret is redacted and prose becomes `[text]`. A failure's reason stays in the local log, scrubbed; an export carries only its code. An event under a name the event schema does not declare is refused, logged and counted as a defect instead. The world view's drift metric is now named `hub_world_drift`.

### Fixed

- Served queues honor the repository's claim start states before launching
  pickups, including for children that inherit an epic's assignment.
  Start-state refusals stay quiet on the line. The audit flags served queue
  states that the claim excludes.
- A pull request drive refuses to record an unattended decision when its base-branch autonomy policy is unreadable, and only recovers a provisional reply from the same pull request and repository.
- The dispatcher reports and skips launch records whose stored identity
  disagrees with their database columns, catching accidental edits to either
  copy of those fields. The launch report still reads such a record whose
  indexed creation time was edited out of its window, and the dispatcher
  keeps counting a pickup as a possible successor of another after its
  indexed identity is edited, whether the edit came before or after the
  upgrade and however often the record is rewritten.
- Enrolled dispatchers can use the hub's background freshness bound for idle
  pull requests even when their comments must be listed on the forge. The hub
  checks all authors' comments for possible drive activity before the dispatcher
  can rely on its idle flag.
- A choice to continue driving or allow one more round budget takes effect even when it includes a note. The next pass receives the note as guidance. Dispatch names the park and the answer when a person chooses to keep the drive stopped.

## [0.383.0] - 2026-12-08

### Added

- The hub's `hello` answer counts the enrolled hosts that share each forge owner's and tracker queue's budget, and each service's, from the scopes it approved (`budget-counts-v1`); the host sends nothing about its credentials. While the hub does not answer, a host's ticks and change probes divide their share of each GitHub, Linear or Jira budget by the service's count, so the hosts that share one quota do not each spend a whole share of it.
- Every dispatched pass now records what it used, on a subscription account
  as on a provider account: one row per launch in the dispatcher's state
  database (`pass_usage`), with its uncached, cache-written and cache-read
  input and its output, the share of them its subagents used, by role, where
  Claude Code files their transcripts apart, and its stage, account, harness,
  model, duration and how it ended. A subscription pass's row carries no
  cost and takes no spend reservation; usage that could not be read is kept
  as unavailable or partial, never as zero; a launch settled twice keeps one
  row and adds one request to the cost ledger. A provider pass's cost now
  also counts the requests of Claude Code subagents whose transcripts sit
  beside their session's, each request once; a pass more than one model ran
  is priced model by model, and its cost is unknown when one of them has no
  configured price or some of its
  tokens name no model in the transcript. **Consumer action:** none.

### Changed

- Stop a host's dispatcher (`jig uninstall dispatch --machine --yes` on that host) before `jig hub revoke`: revoking does not stop it, and a revoked host is not counted among those sharing a budget. The command now says so.

### Fixed

- Dispatcher ticks reuse the authenticated GitHub login on the host for up to an hour while the credential stays the same, saving a repeated forge request.
- The mechanism map explains the accepted risks when a review pass shares
  a person's login, without treating delegated-merge admission as a
  safeguard for those risks.

## [0.382.0] - 2026-12-08

### Added

- A repository can run its delegated merge policy in shadow mode before it
  lets the dispatcher merge: set `pull_requests.merge.mode: shadow` on the
  default branch. Each eligible apply tick then runs the merge stage's
  admission checks against live pull requests and, where it would merge, records
  `would merge PR #<n> at <head> under class <class>` instead; a refused
  candidate records the reason a merging policy gives, and a failed read stays
  a failed read. A shadow skips the last checks a merge makes just before its
  write, so `would merge` means the admission passed. Shadow mode needs no
  merge App; with `identity` set it also checks the App and branch protection
  and records their answer. It sends no merge and writes no label, merge
  journal entry or stop file; what earlier real merges still owe (recovering
  an unverified merge, finishing audits) runs in either mode. The dispatch dashboard shows these records with
  a `shadow merge` tag on the repository's line, and `jig ask` prints a pull
  request's as its `shadow` field. Evidence that does not
  read, in either mode, is now recorded as a failed read rather than as a
  refusal. See
  [Shadow mode](plugin/CONFIGURATION.md#shadow-mode).

## [0.381.1] - 2026-12-07

### Fixed

- A host could stage split-line parts on the hub without bound: parts of
  generations it never completed with a manifest stayed stored, and the hub
  read every one back when it assembled the line. The hub now holds at most
  one generation's parts and bytes (16 parts, 16 MiB) of unpublished parts
  per repository line, refuses the generation of a part past either bound,
  and reclaims a staged part 6 hours after accepting it, when the line is
  next written and in the hourly trimming run. A manifest whose parts are
  missing or do not match is now acknowledged and named in the report
  answer's `refused` list instead of answered `400 incomplete-line`, which
  had stopped the host's report queue for good; the host drops a refused
  generation and stages the line again on its next tick, and does the same
  for a split line whose report answer never arrived.

## [0.381.0] - 2026-12-07

### Added

- Configure Anthropic Messages endpoints for Claude Code and OpenAI Responses endpoints for Codex in the machine file, including OpenScale. Each profile pins its endpoint hosts and requires its own entry in the repository's provider allow list. Compatible-profile accounts remain configured, not admitted until their harness request path can refuse cross-host redirects.

## [0.380.2] - 2026-12-07

### Fixed

- `jig dispatch` no longer re-drives a drive parked on its round ceiling or
  its divergence park (`round-ceiling`, `divergence-stop`) when its pull
  request conflicts with its base. Each move of the base cost a launch, an
  account slot and a `jig:parked`/`jig:driving` label flip for a drive that
  waits on a person's call whether to drive on at all; at the ceiling it
  parked again before any pass. It now stays parked until a person answers
  the park or re-arms the drive, and a base that moves no longer sends a
  new notice for a parked pull request. A drive parked on an ordinary
  question whose pull request conflicts is re-driven once per head of the
  pull request, so a base that keeps moving no longer re-launches it.
- A hold label left on a pull request when it merges no longer stands its
  follow-up down without a word. The line and the dashboard's "What is
  coming" list it in a group of its own, "Follow-up held (merged)", with a
  reason that names the merge, apart from the open pull requests a hold keeps
  off. `jig ask followup@…` says the follow-up waits on a person releasing the
  hold (`jig send followup@<owner>/<name> <PR> release`).

## [0.380.1] - 2026-12-07

### Fixed

- A Hub keeps the previous repository line when a split report contains malformed needs, decisions or failed reads, or exceeds the assembly limit. It reports a line over the limit as a `hub.report.line-skipped` event and discards its parts.
- Restore the dispatcher state database's migration 62 (`account_rotation_cursors`) ahead of the two state-retention migrations added in `v0.379.0`, and accept databases already created or upgraded by `v0.379.0` through `v0.380.0` once their live schema is verified while preserving their recorded `db_migrations` rows so already-running processes of those releases remain compatible across upgrades.

## [0.380.0] - 2026-12-07

### Added

- The dispatcher shows one dashboard need when a repository has work ready
  and its provider allow list admits no account on the host. The need names
  the allowed providers and clears when an account is admitted.

### Fixed

- During a hub outage, the dispatcher stages observations for the last approved repositories, expires old report records, and records the queue counts on its tick receipt. Reporting resumes against the hub's current scope and acknowledgement when it reconnects.
- Receipt pages whose replies were lost now count toward the outbox byte bound, restored repositories stage their missing receipt rows, and upgrades during an outage preserve unknown line-splitting support so oversized dashboard lines remain queued.
- Count a dispatch dashboard failure even when the tick was already waiting for a tracker rate limit to reset, and record the wait on the tick's receipt so its failure ledger and its reader name the same cause.
- Keep hub fallback receipts and log reasons in a stable order across concurrent page reads, for open pulls and merges alike.

## [0.379.1] - 2026-12-07

### Fixed

- An enrolled dispatcher tick serves an open pull request from the hub's copy
  even when its head carries more than 100 check runs and status contexts, or
  it has more than 100 review threads. The hub reads them all, so the tick
  now counts the latest run of each check name in each suite — as the query
  does — and every status context of the head and every unresolved thread.
  Before, such a pull request was read again on the forge, which reads only
  the first 100 checks and threads. Past five such pull requests, the tick read the whole repository on
  the forge on every tick. A copy the hub could only read in part is still
  read on the forge.

## [0.379.0] - 2026-12-07

### Added

- `jig gc` has a machine kind, `dispatch-state`, that bounds the dispatcher's state database. A steward run's digest is cut once a newer run of the same repository replaced it and its own pass no longer runs: it keeps its backlog, remit and refused orders and, whole, each entry its own records name, and the run keeps when it ran, whether it submitted, its records and the SHA-256 and length of the whole digest. Cached pickup reads no tick has read or written for seven days are removed; entries from before use-time tracking begin their window when collection first finds them, and the delegated merge's journal is never removed by age. The file is compacted after removal and keeps a reclaim resource while free pages remain. `gc.disabled` turns the kind off; a machine with a dispatcher's state database keeps its gc job for it. Each table's retention is listed in [RECORDS.md](plugin/RECORDS.md#how-long-the-dispatch-state-database-keeps-its-rows).

### Fixed

- A tick receipt no longer says the hub reads a stale copy in the background
  when the hub could not schedule that read. The hub's read answer now marks
  such a target's `failures` entry with `marked: false`, and the dispatcher
  names the unscheduled read in the target's reason instead.
- A tick's receipt no longer mixes the hub's merge reads into the reasons it
  gives for open pull requests read on the forge. The two reads run together
  and can name the same pull request; each now keeps its own reasons,
  whichever finishes first.
- The dispatcher's state database no longer grows without bound: on a busy host it reached half a gigabyte in three weeks, almost all of it steward digests and cached reads that were never removed, and slowed every reader of the file, the dispatch dashboard's snapshot included.

## [0.378.2] - 2026-12-07

### Fixed

- A dispatching host's ticks no longer wait behind one tick's slow workspace open or launch. `jig dispatch` holds its act lock (`tick.lock`) only while it decides what to launch and writes what holds it; a workspace's open and a launch's runtime call run outside it, so a woken tick for another repository acts meanwhile instead of ending as held after two minutes. A launch admitted before its workspace opens holds its account slot through a reservation every tick counts, and is given back when the open fails or the tick ends, so `max_per_account`, `followup_concurrency` and the host's load, its validation forecast included, stay enforced across ticks. A tick that cannot read another's reservation launches nothing more, and a tick that cannot mark the repositories it acts on stops before it acts. A repository's observe locks are given up once its own launches and close are done, and are lent to other ticks while another repository's launch runs; a repository another tick acted on meanwhile is left to that tick. **Consumer action:** none.

## [0.378.1] - 2026-12-07

### Fixed

- Resume interrupted webhook delivery scans from a checkpoint that remembers the attempts already covered.
- Apply the active freshness bound to pull requests with possible running drives, including when their comment listing exceeds the hub's copy limit.
- Show elapsed OpenCode Go usage windows as reset in the budget command, dispatch line and dashboard while preserving the readings for active windows.

## [0.378.0] - 2026-12-07

Repositories can focus enforced pickup starts on their objectives.

### Added

- Configure a repository's unallocated starts and bug lane independently, with host-local overrides and reasons for held work.
- Keep conflicting off-objective pull requests parked when the repository policy holds their work and only the base changes.

## [0.377.7] - 2026-12-07

### Fixed

- An enrolled dispatcher tick no longer reads a whole repository's open pull
  requests on the forge because the hub's copy holds one of them only in part
  or out of date (its checks or threads past a page of the query, a read held
  at its limits, a mergeability read for an earlier head). Such a pull request
  is read on its own on the forge, with its comments, and the rest come from
  the copy, up to the same five pull requests as those without a copy inside
  their bound; past five together, the whole repository is read on the forge
  as before. The receipt's `hubNotServed` names each one.
- The hub's copy of a pull request is no longer refused for its checks because
  a check or status kept for an earlier head lacks its link or suite: only the
  current head's are read. A check or status the copy holds that does not read
  at all is now reported as `malformed` rather than as a copy held in part.

## [0.377.6] - 2026-12-07

### Fixed

- A drive takeover diagnoses and recovers ledgers only for its own pull
  request. This avoids spending the helper deadline on unrelated diagnoses.
  A failed doctor read reports the helper's exit code, deadline status and
  first lines of standard error.

## [0.377.5] - 2026-12-07

### Fixed

- Equal-weight dispatcher accounts take turns within each repository and stage. Launches elsewhere and pruning old launch records no longer starve accounts restricted to particular stages or providers. **Consumer action:** none.

## [0.377.4] - 2026-12-07

### Fixed

- OpenCode provider rate limits and OpenCode Go allowance limits now stop
  failed review and repair passes as quota walls. A drive waits through a
  short reported reset and records a quota park when it cannot wait.
- A refusal a pass recovered from before exiting successfully is no longer
  treated as a wall, so a successful repair is not slept on or parked.
- A spent-credit refusal survives a later rate limit in the same pass, so
  the drive records the credit park instead of retrying an exhausted account.
- A repair pass refused its credential at startup parks without spending its
  repair budget, and a conflict-resolution pass with no attempt left parks
  rather than sleeping through a window nothing can use.

## [0.377.3] - 2026-12-07

### Fixed

- An enrolled dispatcher's repository with many idle open pull requests no longer falls back to the forge on every tick. The hub now holds only a pull request it sees as active (a `drive` label, or a drive a host reported recently) to the 10-minute bound, and serves idle ones inside the 75-minute bound without a read-through. The dispatcher judges a pull request whose comments the hub's copy does not hold by the hub's view of whether it is active, and lists those comments on the forge.

## [0.377.2] - 2026-12-07

### Fixed

- Hub webhook intake yields while waiting for SQLite writes, so enrolled hosts can still read their copies during contention. Host reads load targets together by partition, and the dispatcher caps concurrent requests for merged pull request copies, each page keeping its own call budget while it waits for a place in the pool.
- The hub's hourly reconciliation sweep (`world:sweep`) now records that it
  finished (the job's finish time) even when it leaves targets unconfirmed;
  it still reports those repositories and queues as `stale`. The active
  targets' re-validation does the same. A pull request held over the hub's fact cap
  counts as read, so it no longer fails every sweep. A chunk that meets a
  locked store keeps the progress it saved, releases its lease and yields,
  instead of failing as `busy`.
- A marked read whose target the forge does not find (HTTP 404, for example
  a repository the hub's GitHub App cannot see) now backs off like a
  timed-out read: one minute, doubling up to 15 minutes. Before, `world:marked`
  took the target again every 30 seconds and stopped before reading other due
  targets.
- The active targets' re-validation (`world:active`) starts a read only while
  its 30-second chunk has room for the read and the checkpoint, and bounds
  each read, so it no longer fails at the chunk's deadline.

## [0.377.1] - 2026-12-07

### Fixed

- The hub checks for fresh GitHub webhook failures on every redrive run. It
  asks newest first, skips deliveries older than the reconciliation sweep
  interval, and reports skipped and still-pending counts. Each scheduled run
  can send up to 80 redelivery requests, and a log scan cut short goes on from
  its older pages in the next run. A retried
  delivery waits until its first attempt is read,
  so earlier redeliveries count toward the limit of three.

## [0.377.0] - 2026-12-07

### Added

- Categories and flags in a label taxonomy can use `requires_one_of` to
  require at least one of several allowed labels. Any `requires` entries
  still apply. Upgrade filing hosts before adding the new key.

### Fixed

- SQLite's extended contention codes (`SQLITE_BUSY_RECOVERY` while another
  process recovers the database, among others) are retried as contention by
  forge pacing, budget admission and owner resolution, where only the base
  `SQLITE_BUSY` was: a concurrent open no longer skips a governed send's
  spacing, and a store's nonblocking write no longer throws out of the
  caller that is there to retry it.

## [0.376.0] - 2026-12-07

### Security

- Limit a hub's GitHub App to the installation owners in `webhooks.github.owners`. The hub drops other owners' webhook deliveries and skips their repository reads and redelivery requests. `jig doctor hub` inventories the App's installations and flags owners outside the list.

## [0.375.0] - 2026-12-06

### Added

- Worktree garbage collection can [verify the contents of individual ignored files](plugin/gc/README.md#content-verifiers) before considering them regenerable. A verifier must resolve beneath an installation root the machine owns and nothing else can write; the verifier file itself must also be owned by the machine's account, writable by neither group nor others, free of other hard links, and beneath directories of the same protection down from the trusted root, with every directory above that root the machine's own and either writable by no group or other or sticky, so a checkout cannot change it through a hard link or a group-writable directory, and no other account can swap the root's path; a verifier with a Git checkout marker in an ancestor is refused, though a worktree reaching an external Git directory carries no marker, so the installation root's own protection is what makes it trustworthy. Jig checks the authorized file on an opened descriptor and runs a private copy of it, so replacing the file after the checks cannot change what executes; mode-bit protection is trusted on Linux only, so on other platforms (including macOS, where access-control lists supplement mode bits, and Windows) a verifier is unavailable. Reports show the check's outcome, and every worktree the declaration covers is preserved rather than removed until a removal can exclude writers, since a covered file landing after the last check, or appearing at a path absent then, would be lost.

## [0.374.1] - 2026-12-06

### Changed

- `file-issue` names a value of an open category whose label the tracker
  does not carry yet as a person's step to create there at its first use,
  instead of reading it as an unknown label or a change to the taxonomy.

### Fixed

- An enrolled host's hub report no longer marks the hub unreachable when its
  drain runs out of the tick's send window. A report page is sent only with
  its full call deadline; a drain the window, the hub's busy answers or the
  tick's page cap cut short is recorded as `hubReport.deferred` on the tick
  receipt and goes on next tick. A failed report, and a failure staging the
  tick's observations, is recorded as `hubReportFailure`: both leave the
  tick's hub status alone and no longer hold the hub off the next ticks'
  reads, which only a failed hello or read does.
- The host's hub outbox (`hub-report.sqlite`) is bounded in bytes as well as
  in age: over 256 MiB of live pages, it drops the oldest receipts,
  acknowledged ones before waiting ones, and counts the receipts dropped
  unsent as `hubReport.dropped` — a count a drain stopped before its receipt
  keeps in the outbox, naming the run whose receipt was handed it, and the
  next report clears it only once that run's receipt file is written, so a
  tick stopped before the write leaves the loss to a later receipt. The
  bound is on receipts: current-state records are kept, so a host whose
  current-state records and database overhead alone exceed it stays above
  the bound, which the tick warns about and records as
  `hubReport.overbound`. A dropped or oversized receipt is remembered per
  repository and run, so a file whose one repository's row was dropped
  still takes an amendment to its surviving rows and, once the hub lost its
  state, replays the dropped row from its file.
- On Linux, a review drive no longer stops with `LIVENESS_READ_FAILED` over the sandboxed helpers of a desktop app whose service restarted during the pass. An unreadable process is ruled out when, before reaching any of the driver's own ancestors, its parent chain reaches a live process whose readable, well-formed environment lacks the pass token and which is outside the pass's process group and cgroup. Re-arming a drive stopped this way applies the same check, so it is admitted while those helpers keep running.

## [0.374.0] - 2026-12-06

### Added

- A decision a dispatched pickup pass frames can say, for each option, what
  the dispatcher does when a person chooses it: `call.options[].next` is
  `pass` (another pass carries the option out, the default), `hold` (the
  item waits untouched) or `person` (a person takes the next step). The
  pickup prompt asks passes to set it.

### Fixed

- An answer to a pickup pass's question that chooses an option marked
  `hold` or `person` now holds the item for a person, reads `held`, and
  starts no new pass until a person releases the hold; before, every answer
  released the item and a new pass started on it.
- An item with an answer of its own that no launch has taken yet now
  launches alone, never as a member of another item's batch, so its own
  launch is handed its answer instead of the batch lead's.

## [0.373.0] - 2026-12-06

### Added

- The dispatcher pauses ordinary pickups when several items fail the same check at the same base commit. One repository need shows the evidence, and affected pickups can resume when the base advances. Expedited pickups, drives and follow-ups continue.

## [0.372.5] - 2026-12-06

### Fixed

- On Linux, a review drive keeps its locks when it cannot read a process environment and that process shares the pass's ancestry, even if it moved to a separate control group. The original clone applies the same process check when re-arming a stopped drive.
- The hub's change feed no longer answers a `changes` call 503 when another
  writer briefly holds its database: the call waits up to a second for the
  write lock to take its hold, and a lock that outlasts that is answered 409
  `changes-busy` with a one-second retry. A drive pass waiting on the feed
  keeps its cursor on that answer and asks again after the retry, instead of
  polling the forge for a minute and starting over from a fresh cursor. A
  database lock a hub job meets outside a storage call now fails the run
  `busy`, retried by the next run, instead of reporting a defect. See [the
  hub's README](plugin/hub/README.md). **Consumer action:** none.

## [0.372.4] - 2026-12-06

### Added

- Each tick receipt carries `hubReport`: the records and bytes the tick
  staged for the hub and those the hub acknowledged, the receipts dropped as
  expired, and the revisions and records still waiting afterwards.
- `jig doctor` checks the report queue (`dispatch:hub-report`): it fails when
  the oldest record waiting for the hub is more than a day old or more than
  5,000 records wait, naming the staged and acknowledged revisions, the
  records waiting and the age of the oldest.

### Fixed

- An enrolled host's report queue to the hub no longer falls behind on tick
  receipts. A receipt now waits unnumbered and is sent only after the line,
  launches, outcomes and the other current records, the newest receipts
  first, so the hub's view of the host stays current while receipts wait. A
  receipt older than the hub keeps receipts (7 days) is neither sent nor
  kept, a record too large for any report page no longer stops the queue
  behind it, and the outbox file (`hub-report.sqlite` in the dispatch state
  directory) gives the space it frees back to the disk. On a host with a
  large backlog, the first tick after the upgrade drops the expired receipts
  and rebuilds the file once, which can take a minute or more.

## [0.372.3] - 2026-12-06

### Fixed

- An enrolled host now reads a busy repository's merges and follow-up
  markers from the hub's copy. The hub lists up to 1,000 closed pull
  requests updated within its 7-day retention, where it stopped at 300
  and then held no merge listing at all. Past 1,000 it keeps a partial
  listing (`mergesCapped`) that covers the merges from just after the last
  one it read, and a follow-up window that starts earlier lists the merges
  on the forge, saying why.
- A host's `read` of a pull request, GitHub issue or repository whose
  refresh cannot finish inside the call, or whose host has spent its
  read-through allowance for the minute, now marks it to be read in the
  background, so the next tick finds it confirmed. The answer's `failures`
  entry carries a `cause` (`refresh-late`, `refresh-in-flight` or
  `read-through-budget`), and the hub logs a `hub.world.read-through-late`
  event.
- An open pull request the hub's copy holds outside its bound no longer
  sends the whole repository to the forge: up to 5 such pull requests are
  each read on their own on the forge and the rest come from the copy.
- A repository's tick receipt names each part of the forge's read the hub
  did not serve under `hubNotServed`: the whole forge part, the merges, or
  each open pull request read on its own, with the failure's code and why,
  the hub's cause included, also when the hub holds the repository itself
  outside its bound. The log says so at information level instead of debug.
- A drive can push a repair without the CI hold when completed skips hide a failed required check after the hold was released. The new head runs full CI. If a drive stalls waiting for the hold with commits ready to push while a required check has already failed on the head, the stop and dispatcher explain how to recover; a wait on checks still queued or running stays an ordinary re-drivable stall.
- A drive whose pass process died no longer holds its account's slot or reads as waiting. A drive's launch record whose wrapper, supervisor and stage process this host judges all gone now reads as died at the next tick, and gives its slot back, once this host also shows no live driver of its pull request and no process working in its workspace; a launch whose processes cannot be read keeps holding, as before. When this host shows the driver of a stale running ledger has ended (its released witness, its persisted observations, or its pull-request lock held by a holder proved dead, retaining no pass not witnessed gone, with no process left in its tree), the ledger is silent and the tick takes it over or raises its need. A fresh heartbeat remains driven until its lease expires, preserving the drive's takeover admission rule. `jig ask` reports a silent drive as stopped, its driver died, with a re-arm as the person's act instead of a wait, and `jig send … rearm` accepts it once no launch holds it; where this host cannot show the driver gone, the refusal says the drive may be dead and why, and a request already bound to such a drive waits rather than expiring. Any process still working in the workspace, an interactive shell or a terminal left open in the tree included, keeps the launch holding and the driver unknown: a deliberate false hold a person clears, never a false release; the held record's reason says what was found or why the check could not decide. **Consumer action:** none.

## [0.372.2] - 2026-12-06

### Added

- Jig keeps a compact, redacted diagnostic summary when an OpenCode run ends. It records the session, model, usage and exit details for inspection after the idle account's database and logs are erased. The usual run retention rules remove the summary.

### Fixed

- Hub reads briefly wait for the local request budget lock. If the lock
  stays busy, the tick can read directly and the outbound ledger counts
  local contention separately from hub reachability.
- The hub's hourly sweep shares time across repositories and tracker queues so
  a large repository cannot monopolize the walk. It checkpoints partial
  progress without logging a job failure and names repositories and queues
  left unconfirmed.
  **Consumer action:** none.

## [0.372.1] - 2026-12-06

### Fixed

- A foreground-wait launch the launcher cancelled no longer reports its startup as succeeded when the runner records the command's identity after the cancellation request. `startupSucceeded` stays false for every cancelled launch, so a later reader of the completion authority cannot treat it as a successful handoff, and a launch that runs out its startup budget no longer reports success when that note-less authority says the startup failed.
- A large repository snapshot can reach the hub across several report pages. If another record exceeds the page limit, the host names the repository, record kind, and size in its log and continues reporting.

## [0.372.0] - 2026-12-06

### Changed

- A launch on an OpenCode provider account now deletes its own sessions
  from the account's OpenCode database when it ends, with OpenCode's own
  `opencode session delete`, run in the account's directories with no
  credential and under a deadline. Before, a session's rows stayed until
  the account was idle and swept. The idle sweep still removes whatever a
  crashed launch left.

### Fixed

- An OpenCode pass's Git now honours the host's default ignore and
  attributes files (`$XDG_CONFIG_HOME/git/ignore` and `git/attributes`):
  the wrapper copies those two files into the account's directory before
  each launch, and removes a copy the host no longer has, while the rest of
  the host's XDG configuration stays out of the pass.

## [0.371.3] - 2026-12-06

### Fixed

- A drive skips unreadable Linux processes when their ancestry rules out the
  review pass. If the process scan still cannot answer, Jig records the stop
  and retains both locks until a recheck clears the old pass. Dispatch
  reports an unanswered process scan or takeover doctor read as a read
  failure and shows how to retry.
- If a lock-detail update cannot record that retained pass, the drive keeps a
  token-bound local witness so a later driver still rechecks the pass before
  recovering the stale lock.

## [0.371.2] - 2026-12-06

### Fixed

- When issue fields change during the opening check, Jig checks the remaining gaps before commenting and moving the issue to triage.
- Deferred review findings use flags declared by the change areas, honor exemptions those flags activate, and report unmet label prerequisites before filing.
- A card hidden by an answer can be brought back with its original decision
  or answered while hidden. `jig ask` shows who hid it and when, and the
  dashboard offers commands for both actions.

## [0.371.1] - 2026-12-06

### Fixed

- A signed hub rate limit now holds the shared request budget until both the hub's retry delay and the transport's fallback have elapsed.

## [0.371.0] - 2026-12-06

### Added

- An enrolled host's dispatcher tick reads the merges of its follow-up
  window and their follow-up markers through the hub. The hub keeps, beside
  its listing of recent merges, the earliest merge time the listing covers
  (`mergesSince`) and each merge's time (`recentMergeTimes`), so a host
  never asks for a merge that left its window, which the hub may already
  have removed. The merges are asked in the same round as the open pull
  requests, in parallel and under the same deadline, in pages of 10, from the copy alone, so the hub
  never reads a merge through (no merge spends the host's read-throughs); the tick uses a merge only when its
  copy was confirmed within the 75-minute bound, and serves it as the
  forge's merged listing gives it, without its update time, so no
  marker reading the host kept is paired with the hub's copy; a comment by
  a person whose association in the hub's copy is not trusted sends that
  merge's comments to the forge. Merges from before the window that the
  host still owes are listed on the forge. A listing the hub does not hold,
  a merge it holds in part, outside its bound or whose read it held at its
  limits, or a merges read that fails or runs out of time sends the merges
  alone to the forge; it leaves the open pull requests' copies, their later
  reads and the tick receipt's hub status alone. The hub's listing is as current as its last read of the repository, so a
  merge whose event was lost is planned once a later read names it. A tick
  through the hub plans from the same facts a direct one reads, the hub's copy of a
  merge's markers being at most 75 minutes behind the forge when a delivery
  was lost; the marker read before each launch is the forge's, so no
  follow-up starts twice.
- The hub's hourly sweep re-reads every pull request it holds that is open
  or merged (a merge is held only within the closed-work retention; a pull
  request closed without a merge is not read again), so a merge's copy
  stays inside its bound: about 6 conditional requests a merge an hour, answered `304 Not Modified` while nothing moved, and no
  GraphQL point unless a resource moved, the copy holds no thread inventory
  yet, or it holds the last read as incomplete.
- The dispatcher can merge eligible pull requests through the configured
  GitHub App. It pins the certified head, reads admission facts within
  60 seconds of sending the merge, and pauses delegated merges on the host
  if it cannot verify the outcome. Any repository's tick applies that pause
  and raises its host-level notice, so a repository the machine no longer
  visits never leaves every merge waiting with no stop and no notice.

### Changed

- **This changes behaviour for every dispatcher, with a hub or without:**
  a tick now looks back only 7 days for pull requests merged that want a
  follow-up, from the follow-up stage's start (`followup_since`) where that
  is later. Before, it read every merge since the stage's start, however
  long ago. A merge the host has already seen and still owes a follow-up
  for (wanted and not started yet, held by capacity, an account or a
  condition, running, failed, waiting, parked or held by a person) stays
  planned, on the board and behind its claim past the 7 days: each tick
  keeps the merges it planned other than done in an owed list in the
  dispatch state, and the next tick lists those beside the window's merges
  and reads their markers on the forge. A merge leaves that
  list once a tick plans it done and the host owes no answer on its marker
  (the answer the host writes there from its own record of the run), or
  once a tick sees it outside the repository's label scope under
  `only_labeled`; a tick that does not see it leaves it there. Only a merge no tick of the host
  saw within 7 days of merging gets no follow-up, such as one merged while
  the host was down longer than that. The first tick after the upgrade
  still looks back to the stage's start, as does the first of each other
  checkout of the repository whose stage started earlier, so no follow-up
  owed today is lost. The 7 days are the hub's closed-work retention, one constant.
  A host that reads merges only to adopt release handoffs (the follow-up
  stage off) still reads back to the stage's start.

## [0.370.1] - 2026-12-06

### Fixed

- Applied webhook bodies free admission capacity as soon as the hub applies them. Pending body bytes appear alongside the webhook counters.
- The hub limits marked reads per partition and resumes from a saved position when a burst uses its job time budget.
- The hub preserves GitHub's full delivery IDs when requesting redelivery, including IDs larger than JavaScript can represent exactly as numbers.
- The hub keeps each host read within 1 MiB. The dispatcher requests deferred pull requests in another page and reads individually oversized pull requests on the forge.
- Hub administrative commands identify the hub user by numeric user ID, so
  they work in the hub image with `USER` unset. For hubs run outside Jig's
  installer, `jig doctor hub` explains which installation checks it skips
  and still checks the hub's settings, interfaces and webhooks.
- Give headless OpenCode passes a tool permission policy that can run without
  interactive approval. If OpenCode still cancels a request for input, the
  drive reports the tool, account and work left in its checkout, and can
  resume through rearm.

## [0.370.0] - 2026-12-05

### Added

- A repository can declare a delegated merge policy on its default branch. The dispatcher checks it and a dedicated GitHub App without protection bypass. Merge writes are closed, so a person still merges every pull request.
- The pull request lifecycle audit criteria accept a declared delegated merge policy, with a person as the default merger.

## [0.369.2] - 2026-12-05

### Fixed

- When the hub database is busy, hosts receive the held copies for targets that could not be refreshed. A busy lease release leaves the completed refresh available.
- Hosts retry reports that the hub asks them to resend after database contention.

## [0.369.1] - 2026-12-05

### Fixed

- A drive retries transient reads when checking a Ready mark its round already recorded and keeps the helper’s errors in the drive log.
- After review converges, a drive that stops on a Ready-mark error attempts a guarded release of its own CI hold on the reviewed head.
- The dispatcher can re-arm a drive that stops on a tool failure the failing step itself recorded as retry-safe: the stop’s probe carries an explicit `retrySafe` field — set only by a step that knows its failure left nothing ambiguously half-done on the forge — the closing report carries it as the validated `retry_safe` signal beside a line-owned next step, and the dispatcher’s bounded re-arm requires it. A Ready-mark or CI-hold release failure, an uncaught driver error and a failed CI-repair pass record no signal and stay a person’s.

## [0.369.0] - 2026-12-05

### Added

- On the dispatcher host, `jig ask 'account@host#name'` shows the latest credential need. Send `retest` or `clear` to that address to queue a local credential check or remove the need and its credential wall.

### Fixed

- A failing vault command raises a command-specific need. Vault rate limits back off before asking a person. The dispatcher rechecks standing needs without making a model request and clears command failures when the vault recovers. A provider's own refusal remains visible until a successful launch or a person's clear request.

## [0.368.4] - 2026-12-05

### Fixed

- Hub reads return the held copy with a failure entry when a target is
  already being refreshed or its refresh runs out of time. A contended
  database can return a retryable unavailable response. A dispatch tick
  with three repositories and at most 50 open pull requests each sends
  at most six hub reads under a shared four-second deadline, with a
  separate timeout for each call. Each call costs one hub HTTP request
  and zero host GraphQL points. A timeout is logged with the read and
  its elapsed time, and other repositories can still read through the hub.

## [0.368.3] - 2026-12-05

### Changed

- Document how the audit checks release tracker labels and verify that the
  configuration schema agrees with the settings parser.

## [0.368.2] - 2026-12-05

### Fixed

- Foreground wait cancels the command and verifies that its process tree
  stopped if it cannot record the launch. It rejects invalid wait limits and
  checks process start identities so a reused process number cannot keep a
  previous launch marked as running.
- A provider account that runs out of credit now stops a review, CI repair, or conflict-resolution pass with an account wall. The dispatcher reports the credit problem once for the account and keeps new work off it until the wall lifts. The drive can resume on another eligible account.

## [0.368.1] - 2026-12-05

### Fixed

- Keep parked drives, stalled and double-claimed pickups, and pickup questions visible when a dispatch tick cannot reread their inputs. The waiting list and dashboard show which served queue could not confirm its claims and which checks were skipped.

## [0.368.0] - 2026-12-05

### Added

- Use `tracker.ts start` to put existing tracker items in a dispatcher
  pickup state and assign them to the factory identity or a served person.
  It accepts multiple keys and checks tracker history for the assigner.
  Filing, orchestration and operator instructions use the same command. **Consumer action:** none.

### Fixed

- A coordinator records each standing-grant recovery before handing it to the
  operator, so an interruption after the send cannot cause a second retry.
- The operator matches a stale pickup or failed follow-up to its line entry
  and checks the option, recommendation and digest in the dry run. Releasing
  a stale claim resets the tracker state for a fresh pickup. Unpushed work
  stays in the earlier workspace and requires separate recovery.
- Before re-arming a drive under a standing grant, the operator checks that
  the repository's line entry has no refusal or failed reads and was read
  after the last drive ledger write. It also checks for a re-armable queue
  entry and the absence of a need for that pull request.
- The plugin and adoption guides point to the [Antigravity CLI install instructions](plugin/README.md#antigravity-cli) for interactive Jig sessions.
- A drive pass whose account's sign-in is refused as it starts (an expired
  or revoked Claude Code login) no longer reads as a failure of the pull
  request. A
  conflict-resolution, CI-repair, CI-diagnosis or backlog-verification pass
  refused this way is not charged to its repair budget and no longer stops
  the drive as a manual conflict repair or CI stop; like a review pass that
  meets it, the drive stops with `QUOTA_PARKED`, its park naming the refused
  sign-in. Another account may re-arm it at once, and the same account once
  it is signed in again, without `--window-reopened`; this holds as well for
  a park on a provider account's refused credential. `drives.ts --doctor`
  reports the park as a refused sign-in, and the dispatcher, reading that
  park, raises its one sign-in need for the account beside the wall.
- The reading that decides whether a refusal came at the pass's startup
  counts only the turns of this invocation: a deliberately resumed
  session's earlier turns no longer read as the pass's work (which charged a
  repair and lost the park), a transcript whose beginning the reader's tail
  cap omits no longer reads as "no work before the refusal" (which released
  a repair pass uncharged while it may have left work or an open merge
  behind), and a refusal the pass retried past no longer stands once its
  own turns follow it in the transcript (which released a repair uncharged
  and parked the drive as a refused sign-in although the pass may have
  changed the tree).
- On a provider account, a credential refused after the pass's first model
  turn is an ordinary failed pass, as a subscription account's later refused
  sign-in already was, instead of parking the drive as a sign-in refusal.
- A `QUOTA_PARKED` stop on a refused sign-in or credential says so in its
  stop line and closing report — cause `needs-person`, a sign-in step owned
  by a person — instead of a usage-limit cause instructing the line to wait
  for a reset that never comes.
- The dispatcher, recording a drive's refused sign-in on the account's
  wall, also drops the cached sign-in probe, so the next launch probes the
  account again instead of riding a ten-minute-old success over the wall.

## [0.367.4] - 2026-12-05

### Fixed

- A person's off-hours autonomy level and schedule take precedence over the repository's settings. Environment settings take precedence over both, and the trusted repository ceiling still caps the effective level. The configuration inspection (`jig-config.ts`) reports the off-hours fields under the same precedence, so it names the settings that apply.

## [0.367.3] - 2026-12-05

### Fixed

- A defect that stops a repository's dispatcher turn after it opened the
  repository but before the plan built its needs (while reading the tracker,
  the forge, the launch claims, the runtime's sessions, Control's reads or
  the board, in `--apply`'s work on the ledgers before the plan, or in the
  plan itself, its release needs included) no longer replaces that
  repository's part of the line with what the turn had so far. The line
  keeps the needs, queue and sessions of the tick that last read and planned
  it, and `jig ask --waiting` and the dashboard name the repository as not
  read, with that reading's time, until a tick reads it whole again. A
  defect after the plan (the outcome log, `--apply`'s stages, the labels)
  still leaves what was read and planned on the line. The tick strip counts
  a repository a defect stopped before its plan as one the tick could not
  read. The line a tick writes first, with no earlier line to keep a part
  from, holds none of such a report's partial part: no need, queue entry,
  session or Ready card of the stopped turn is published, and the repository
  is named as not read with no reading's time.

## [0.367.2] - 2026-12-05

### Security

- Check the Claude Code and Codex account settings before admitting a provider account that relies on its harness's default endpoint. Hold the account when its configured route cannot be verified against the provider's approved hosts. **Consumer action:** required at machine. When a provider account no longer starts, correct or remove the unapproved endpoint in its settings, or add the intended host to `provider_hosts`.

## [0.367.1] - 2026-12-05

### Fixed

- When an initial drive attempt leaves an open pull request without a drive
  ledger, `jig ask` shows why automatic arming is held at the current head.
  After fixing the launch problem, an operator can use `jig send … rearm`
  to request one new attempt at that head. The retry refuses an unreadable or
  uncertain local drive lock, and a reservation cancelled before launch does
  not consume it.
  **Consumer action:** required at machine. Before using recovery on a
  repository dispatched by several hosts, update Jig on each of them.
  An older dispatcher can remove the retry request before an updated host
  acts on it.

## [0.367.0] - 2026-12-05

### Added

- Filter the dispatcher's ready pool by issue type, included labels and excluded labels.
- Set account slot caps, priorities enforcement, load enforcement and the
  load threshold in the host's untracked `$JIG_HOME/dispatch.local.yaml`.
  The dispatcher reads it on every tick and reports where each override
  came from. A slot cap of zero holds an account out of new launches.

### Changed

- **Breaking:** GitHub Issues ready pools in labels mode must use a labeled state or explicitly set `dispatch.pool.allow_implicit_todo: true` to keep admitting newly filed issues without a state label. **Consumer action:** required at configuration. If you use GitHub Issues in labels mode, check `dispatch.pool.states`: when it includes the implicit `todo` state, choose a labeled state or set `dispatch.pool.allow_implicit_todo: true`.

## [0.366.1] - 2026-12-05

### Fixed

- The hub holds pull requests that exceed its fixed read limits until a new
  mark or sweep, and backs off per pull request when the forge times out.
- The hub keeps host tick receipts for seven days and reuses the space freed
  when they expire.

## [0.366.0] - 2026-12-05

### Changed

- The audit documentation explains how configuration fit checks the dispatcher’s provider allow list and why it carries no maturity score.
- The hub design, setup guide and configuration reference now link to glossary definitions of hub enrollment, the host and watch credentials, and the pinned hub identity.
- Exercise credential masking and process output redaction together across quoted, escaped, and nested values.

### Fixed

- When every repository read is refused, the dispatcher exits unsuccessfully and `jig doctor` reports the tick as unhealthy. A pre-reset rate limit behind that exit does not accumulate a separate host-failure alert streak.
- Drives waiting on the hub skip the forge poll when quota defers it past
  the deadline. If the hub call fails, the drive honors a longer retry time
  while continuing to poll the forge within its own quota.
- A hub refusal can name a retry time in its signed body, which the host
  transport carries onto the failure: a wait that meets it rests at least
  that long instead of falling back to the transport's unnamed hold. The
  hub's `too-many-held-calls` refusal names when its next held call ends.

### Security

- **Breaking:** A provider account's `credential_command` runs in the home directory. It accepts only absolute search directories and command targets outside the launch checkout, after resolving symlinks. **Consumer action:** required at machine. Use a bare command found on an absolute search directory outside the checkout, or an absolute command path; replace relative paths, symlinks into the checkout, and relative arguments such as `./vault.yaml`.

## [0.365.0] - 2026-12-05

### Added

- An enrolled host's dispatcher tick reads its open pull requests through
  the hub: their drive ledgers, and what the pickup arms, adoption and work
  links read of them, taken apart by the same readers as a direct read, so
  it plans what a direct tick plans. Each pull request is asked within its
  freshness bound: 10 minutes for one whose drive may run or be armed, 75
  for the rest. Where the hub does not hold all of it current (a pull
  request held in part, closed in the hub's copy, or whose mergeability was
  read for an earlier head), the tick reads that part on the forge, as
  without a hub, and logs why when the hub's answer did not read; a pull
  request whose comments the hub does not hold, or holds one by a person
  whose association in the hub's copy is not trusted (the hub's App may see
  a private member as a contributor), has them listed on the forge alone.
  Merges and their follow-up markers are still read on the forge.
- Where the hub serves a repository, the tick reads its
  `.config/jig.yaml` in the checkout's own clone instead of through the
  forge's API: only when the clone's remote has one URL, not rewritten,
  naming the repository on github.com, and the repository's own `HEAD`
  still names the default branch, then fetched into a private ref within 10
  seconds. Otherwise it reads the file on the forge and logs why.
- The hub keeps more of each pull request: its link and update time, a
  mergeability GitHub is still computing and the head it was computed for,
  each check run's link and suite, each status's and comment's link, the
  issues it closes, and its review threads for one with no drive too, read
  when the copy holds none yet or a REST resource moved (1 GraphQL point a
  read). A pull request opened, closed or reopened marks its repository to
  be read again.

## [0.364.2] - 2026-12-04

### Fixed

- The hub's hourly clean-up skipped repositories it knew only from its own
  copy of pull requests and issues, and hosts that had only asked for
  changes, so rows past their retention time stayed there. It now visits
  them.
- When a webhook or a fresh read disagrees with what the hub holds about
  whether a pull request is open, whether it has the `drive` label, or which
  team an issue is in, and the two cannot be put in order, the hub no longer
  drops the difference or reports its copy as just confirmed. It reads the
  pull request or issue again.
- An issue that returned to a served team has its content cleared again when
  it leaves a second time. That second departure could be ignored.
- A webhook delivery processed more than seven days after it arrived is kept
  for as long as its content is, not removed ahead of it.

## [0.364.1] - 2026-12-04

### Fixed

- Reassigning a child of a served epic no longer interrupts the dispatch queue. The child's status and dependencies still count toward the epic's plan, and its assignment is read only from its own assignee's queue.
- A dispatcher wake can load a file-backed systemd credential and run the installed wrapper for the requested repository. The dispatcher health check reports configurations that prevent waking.

## [0.364.0] - 2026-12-04

### Added

- The hub keeps more of what a dispatcher tick reads: each pull request's conversation comments, which carry the drive ledgers and follow-up markers, its creation time, author, body, base and head, and when it merged; and for each repository its name and default branch, its open GitHub issues, for a queue kept on GitHub Issues, and its recent merges. It keeps them from webhooks (`issue_comment` and `issues` included), the re-validation of active pull requests and the hourly sweep, and serves them over `POST /v1/read`, which also takes a GitHub issue as `{kind: "issue", repository, issue}`. The change feed versions GitHub issues as it does pull requests: a ledger comment moves its pull request's `comments`, a merge its `state`. The configuration file on the default branch stays a host's own read, since the hub's GitHub App has no Contents permission. [What each copy holds and what it costs](plugin/hub/README.md#what-runs).
  **Consumer action:** none.
- An enrolled host's tick reads which repository each checkout is through the hub when `hello` advertises `read-v1`, asking for a copy no older than its freshness class allows, all its checkouts in one read. A read the hub does not answer, or answers without a fresh enough copy, is made directly; a hub that fails mid-tick is not asked again in that tick, its receipt's hub note says since when and why, and the tick plans as it would have directly. The forge's pull requests and the tracker's queues are still read by the host itself.
  **Consumer action:** none.

## [0.363.1] - 2026-12-04

### Fixed

- A drive's reads of a pull request's conversation that guard a write (the drive ledger's listing, which a ledger write, the round-boundary takeover check, `drives.ts` stop and doctor and fleet health read; the re-arm read of a person's answers; the summary-findings marker check before a post) now ask each page with the ETag kept from its last reading instead of reading the whole listing unconditionally. A conversation nobody changed costs `304 Not Modified` answers, which GitHub does not charge against the REST core limit, so several drives on one account no longer spend its hourly window to zero. These reads still never take an evaluation's shared reading: each walks the pages itself, finds a page added after the last one, and reads the whole listing again when a page fails or a `304` has no kept page. A listing whose path names its repository is now kept under that repository, so a reader outside its checkout revalidates too. **Consumer action:** none.

## [0.363.0] - 2026-12-04

### Added

- A drive on a machine enrolled in a hub no longer polls GitHub every 30
  seconds while it waits for its reviewer or for GitHub to show its push.
  It waits on the hub's change feed with the machine's watch credential,
  reads GitHub only when the hub says its pull request moved — re-reading
  only what moved where its waiting cache can reuse the report it held —
  or once the wait reaches
  `review.reviewer_poll_max_seconds`. When the hub does not answer, the
  drive polls one interval later and goes on polling as without a hub for
  a minute. A machine with no `hub` in its machine file waits as before.
  Each machine counts the polls its drives did not make, per repository
  and the UTC day each would have happened in, against the drive's base
  poll interval (`--interval`), not
  what its backoff without a hub would have made, and its dispatcher reports the count to a hub that accepts it
  (`drive-polls-saved`, announced as `report-drive-polls-v1`). See
  [the hub](plugin/hub/README.md#what-runs).
  **Consumer action:** none.

## [0.362.2] - 2026-12-04

### Fixed

- The dispatcher keeps the tokens OpenCode reported for completed model steps
  when a pass exits with an error. Flat-rate passes record zero cost.
  For metered passes that may have left a model step unfinished, the daily
  spend cap still counts the reservation alongside the known cost. The
  outbound ledger records that known portion while retaining the unknown-cost
  marker when a stream cannot be fully drained.

## [0.362.1] - 2026-12-04

### Fixed

- Dispatch can start fresh OpenCode provider accounts. The identity probe,
  tracker probe, and launch wrapper keep their caches and state outside the
  account directory. The OpenCode stage gets its isolated directories after
  Jig claims the account directory.

## [0.362.0] - 2026-12-04

### Added

- The hub serves its change feed: an enrolled host calls `POST /v1/changes` to wait until a pull request or Linear issue in its scope moves, instead of polling the forge. Each target the hub keeps has a version that an applied delivery, the re-validation of active pull requests and the hourly sweep move, with the kinds that moved (`head`, `checks`, `reviews`, `comments`, `labels`, `state`). The answer names targets, versions and kinds, never facts, and carries a cursor good for 24 hours. A call with nothing to report is held for up to 55 seconds, and a host holds at most 32 at once. The watch credential a host receives at enrollment may call it, and nothing else, and one of those 32 places is kept for the host's own credential. `hello` advertises `changes-v1`. [Hub setup](plugin/hub/README.md#what-runs).
  **Consumer action:** none.

## [0.361.1] - 2026-12-04

### Fixed

- A dispatched OpenCode pass no longer stops before it starts with "could not
  read an OpenCode version": the version check now reads the `v`-prefixed
  version `opencode --version` prints (`opencode v2.4.4`), as well as a bare
  one. The `2.4.4` minimum and the `2.x` bound apply to both forms alike, and
  a version run into another word (`rev2.4.4`) is still refused.

## [0.361.0] - 2026-12-03

### Added

- The hub applies GitHub and Linear deliveries to its retained copy, checks active pull requests every ten minutes, and runs an hourly reconciliation sweep. Enrolled hosts can request the copy and its last confirmation time. Concurrent stale reads of the same target share one refresh.
  **Consumer action:** advised at machine. To enable Linear reconciliation on a hub that receives Linear webhooks, configure its application's read-only OAuth access token in `webhooks.linear.token_file`. [Hub setup](plugin/hub/README.md#the-linear-application).

## [0.360.1] - 2026-12-03

### Fixed

- A dispatched OpenCode launch reads its usage without holding an unbounded
  unfinished output line: the collector keeps at most 1 MiB of one line and
  skips a longer one to its end, leaving the pass's usage unknown only when
  that line is a finished step, an error or an event whose type it cannot
  name. **Consumer action:** none.
- The OpenCode usage collector treats an oversized JSON event with duplicate
  top-level event types as unreadable, including duplicate fields encoded in
  its retained opening. **Consumer action:** none.
- A `Question:` in an OpenCode text event longer than 64 KiB reaches the
  dispatcher: it is read from the part of the event's text the held opening
  carries, leaving out the line the cut falls in, where the event was
  dropped as unreadable JSON before.
  **Consumer action:** none.
- An `opencode` launch refuses an OpenCode release of another major version
  than 2.x before it starts, since the provider and plugin pins it writes are
  OpenCode 2.x's. **Consumer action:** none.
- An OpenCode account's legacy `auth.json` login is chosen by provider name
  in code-unit order, so every host names the same account for the same file
  whatever its locale. **Consumer action:** none.

### Security

- Under `runtime: process`, a variable `credential_env` names never reaches a
  pass, its identity probe or its tracker probe, even one an OpenCode launch
  restores as a host anchor (`GH_CONFIG_DIR`, the `MISE_…` directories).
  **Consumer action:** none.

## [0.360.0] - 2026-12-03

### Added

- The dispatcher reads an OpenCode Go account's usage windows (the plan's rolling five hours, its week and its month) before each launch on it, so a spent window parks the account until it resets instead of being found by a pass that fails with a 429. The read runs in the launch's wrapper once the account's key resolves: one request to the base URL's origin and `/zen/go/v1/usage`, with a deadline of 10 seconds, recorded in the cost ledger under `model-provider:opencode-go` (operation `UsageRead`) and reused for 5 minutes, so an account costs about one request every 5 minutes (launches that start together after a reading expires may each send one). A window that is `rate-limited` or at 100% parks the account until its reset (the latest one when several are spent, and never more than 32 days ahead), and the drive or item is launched again once the park lifts, without a person; a 401 or 403, an `AuthError` or an `EntitlementError` holds the account as a refused credential is held; any other failure lets the launch go ahead. The key stays in the wrapper's memory: the reading is kept under the dispatch state's `usage-windows/` without it. See [plugin/CONFIGURATION.md](plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal).
- `jig budget` and the dispatch dashboard show an OpenCode Go account's usage windows: each window's percent used and its reset, when they were read, and the last read's failure.

### Fixed

- A provider account's launch that its wrapper refused before the stage started (the credential refused or not resolved in time, or the account no longer the one admitted) recorded exit `2`, which a drive's readers took for `drive.ts`'s usage error: the drive was held for a person until its ledger moved. Such an exit is now marked as the wrapper's refusal and the log shows it as refused before its stage. A refusal that parks or holds the account spends no attempt, is published to other hosts as never executed, and the drive or item is launched again once the account admits it; one that holds nothing (the credential command timed out, the account changed) counts as an attempt, so it stops at the drive's attempt limits. A park or hold that cannot be written keeps the account closed until a person clears the launch's record.

## [0.359.0] - 2026-12-03

Issues can be held to their labels when they are opened, whatever filed them.

### Added

- `check-fields.ts check --issue <key>` checks one issue as it is opened: its
  type, priority and size, and a label of every group and category the label
  taxonomy requires. With `--settle` it reads an incomplete issue again
  before judging it, and with `--yes` moves it to triage with a comment
  naming what it lacks ([file-issue](plugin/skills/file-issue/README.md)).
  **Consumer action:** advised at configuration. Run it on each new issue,
  on GitHub from a workflow on `issues: { types: [opened] }`.
- A label category can be `required: true`, with `not_required_on`, as a
  group can: label validation, the filing check and deferred review findings
  then ask for at least one of its labels. **Consumer action:** advised at
  configuration. Mark a category required only once every machine that files
  has this version, since an older one refuses the key; map it in the
  change-area catalog's tracker labels so deferrals can derive it, and set
  `followup.release_item_labels` where releases are tracked.
- `followup.release_item_labels` names the labels the dispatcher files a
  release tracker item with ([configuration](plugin/CONFIGURATION.md)).
  **Consumer action:** advised at configuration. Set it only once every
  machine that runs the dispatcher or follow-ups has this version, since an
  older one refuses the key.
- OpenCode provider accounts can set a default model for dispatched passes.

### Fixed

- Dispatched OpenCode drives use the admitted provider's model and record it with pass usage when OpenCode omits it.
- An OpenCode pass with priced and unpriced steps keeps the reported costs and prices only the unpriced tokens; with no matching price, the day's spend counts the reported cost beside the pass's reservation.
- An OpenCode pass started on no model, whose usage names none, is no longer priced from an account's only `models` entry; its cost is unknown unless the provider reports it.
- Isolated OpenCode accounts discover Jig's skills from their own configuration directory.

## [0.358.0] - 2026-12-03

### Added

- The hub's storage holds the tables of its world view (one copy of pull
  requests and tracker issues, each fact with its source's version) and the
  operations that write and read them. Nothing applies deliveries to the copy
  or serves it yet. A hub applies the new migration when it starts.
- The hub deletes the copy of closed work 7 days after it closed, and keeps
  the record of a webhook delivery until it is applied.

## [0.357.0] - 2026-12-03

### Added

- The dispatcher reads `routing` for follow-up and steward passes from the
  dispatching host's user file and its `JIG__ROUTING__…` variables as well
  as the repository's default branch, the repository's cells over the
  host's, so a host can set these stages' models for every repository it
  dispatches. No other field, and no `JIG__` variable outside `routing`,
  is read from the host's layers; a host user file that does not read
  holds steward launches and leaves follow-ups on the agent's own model,
  with the reason on each launch. **Consumer action:** none.
- On native Windows, Jig can now tell which of the user's processes work in a
  worktree: a small helper Windows PowerShell compiles reads each process's
  current directory, compares paths as Windows does (without regard to case,
  either separator), and answers "cannot tell" when a process it knows to
  be the same user's cannot be read, or works in a directory it cannot
  resolve to a drive letter (a network share among them). The helper opens
  no directory by name. A protected system process that keeps its memory
  from its own user, Windows' own text input process (`ctfmon.exe`) as a
  system service starts it, and a process Windows denies it and names no
  owner for, are skipped. The probe runs on
  x64 Windows only.
- A native Windows host can set `runtime: process` in its machine file; the
  default there stays `orca`. The dispatcher then starts each run as a Task
  Scheduler task of its own (in the `\Jig\` folder, as the user the tick
  runs as, in that user's logged-on session) and removes the task when the
  run is retired. Windows has no installed tick job, so the tick runs from a
  person's own command
  ([design/dispatched-sessions.md](design/dispatched-sessions.md#the-process-runtime)).

### Changed

- A dispatched follow-up pass runs on the standard tier for its account's
  runtime: the `followup` row of `routing.stages`, else `routing.models`,
  else the runtime's default (`sonnet` on Claude Code, `gpt-5.6-terra` on
  Codex), where it used to keep the agent's own model unless the stage row
  named one. A runtime with no cell anywhere still keeps the agent's own
  model. **Consumer action:** advised at machine, configuration. A host
  user file or repository that sets `routing.models` now chooses follow-up
  models too; to keep follow-ups on another model, set
  `routing.stages.followup.models.<runtime>.standard`
  ([where each stage reads its row](plugin/CONFIGURATION.md#the-open-model-vocabulary)).
  **Detect:** `config:routing.models`.
- **Breaking:** The steward runs on the standard tier, chosen as a
  follow-up's is, instead of the complex tier, and keeps the agent's own
  model where no cell names one; a routing section that does not read holds
  its launch with the reason. A `complex` cell in the `steward` row of
  `routing.stages` no longer chooses its model.
  **Consumer action:** advised at configuration. To keep a stronger model
  for the steward, move the cell to
  `routing.stages.steward.models.<runtime>.standard`
  ([where each stage reads its row](plugin/CONFIGURATION.md#the-open-model-vocabulary)).
  **Detect:** `config:routing.stages.steward`.

## [0.356.0] - 2026-12-03

### Added

- OpenCode 2.x (`>= 2.4.4`) is a third agent harness, an opt-in trial behind the agent-harness interface: a provider account may name `harness: opencode` with the `melious`, `opencode-go` or `openrouter` provider, flat-rate or pay-per-token, and the dispatcher runs its passes as `opencode run --standalone --archived --format json --title <title>`. Before a stage starts, its launch writes global `policies` into `$XDG_CONFIG_HOME/opencode/opencode.json` to allow the account's provider alone and block plugins (outranking any repository `opencode.json`), sets native V2 settings in `OPENCODE_CONFIG_CONTENT` for the provider's base URL, keeps OpenCode's state beneath the account's `config_dir` so its caches stay warm across passes, skips `CLAUDE.md` files via `OPENCODE_DISABLE_CLAUDE_CODE_PROMPT=1` so host `~/.claude/CLAUDE.md` never leaks, and reads the session id, usage (treating `cost === 0` with positive tokens as unpriced) and a provider's refusals (`provider.auth`, `provider.quota`, `provider.rate-limit`) from OpenCode's V2 JSON events. A drive armed from an OpenCode session runs OpenCode passes. See [CONFIGURATION.md § Provider accounts](plugin/CONFIGURATION.md#provider-accounts). **Consumer action:** none.

### Security

- No launch inherits `MELIOUS_API_KEY`, `OPENCODE_API_KEY`, `OPENROUTER_API_KEY` or any `OPENCODE_…` configuration variable from the host unless it is that account's own key. **Consumer action:** none.

## [0.355.0] - 2026-12-03

### Added

- The progress review, as a trial behind the host's opt-in: with
  `progress_review.enabled` in the machine file, the owner host's tick
  reviews each owned repository after its priorities ranking, from what the
  tick already read, and keeps its findings in the dispatcher's state
  database. Every report lists all known Urgent issues and says the reading
  was incomplete, since the tick reads the pickup queue and its ancestors; Urgent work and epics with no movement past the host's
  no-movement threshold are findings only when the readings behind them
  are complete; and the epics-in-flight measure recommends fewer epics in
  progress when they exceed twice those closed in the trailing 28 days,
  never below 3. An unchanged input reuses the last review's output. The
  review proposes only: it never picks, starts, answers, re-ranks, files,
  changes a priority or changes configuration. A review that is due and
  within the hour's cap reads the epics in progress and those closed in the
  trailing 28 days through the tracker; a failed read is partial and makes
  no epics-in-flight finding
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- `priorities.ts review` runs the same review on demand, says when it reused
  an unchanged input's output, reviews again with `--fresh` within the same
  hourly cap, and takes a pass's judgment findings and file drafts with
  `--submit`, each checked against the closed finding kinds and the review
  it was made from.
- The records registry names the review's tables: `progress_review_run`,
  `progress_review_finding` and `file_draft`.

## [0.354.1] - 2026-12-03

### Fixed

- After a base merge, refresh JavaScript workspace members from the enclosing workspace root so a nested lockfile cannot trigger a standalone install that fails to resolve workspace or catalog dependencies. Independent nested projects still use their own lockfiles.

## [0.354.0] - 2026-12-03

### Added

- The steward can propose releasing a clean pickup claim after an immediate startup or transient tool failure with the existing `settle` remit. Add `retry-followup` to the host's `steward.remit` to allow a bounded extra follow-up after a transient failure. The dispatcher checks current evidence before applying either proposal and frames a need at attended autonomy.

## [0.353.2] - 2026-12-03

### Fixed

- `jig dispatch clear` now settles this host's own shared claim of the launch
  it clears: a drive's launch claim or a follow-up's marker is withdrawn when
  the launch never started and ended as died otherwise. Before, the claim
  stayed open after the record was removed, so `jig ask` still named it as the
  drive's holder and `jig send … rearm` refused until a later `--apply` tick
  ended it, or for good when no tick read that pull request. A record that
  does not read is settled from its row's repository, stage and pull request.
  A claim it cannot settle, a trusted one that does not read included, is
  named, and the command exits `4`; this host's next `--apply` tick that
  reads the pull request ends an open one that reads and names this host,
  and any other is a person's to settle. A drive that never started stays as
  a cancelled record, so a claim the forge refused to withdraw, or listed
  late, ends as never executed and spends none of its recovery allowance.

## [0.353.1] - 2026-12-03

### Fixed

- The dispatcher accepts steward facet proposals only for fields offered in the digest backlog and records whether each proposal was applied, skipped, or refused.
- A repository waits an hour after its last steward pass before starting another pass solely to review runs without closing reports, preserving hourly capacity for other repositories.

## [0.353.0] - 2026-12-03

### Added

- Allow an owner host to opt in to steward settlement with `steward.remit: [settle]`. Jig can link a stalled pickup to a verified open pull request or release a stale claim after checking current tracker, forge, and workspace evidence. Each applied change leaves a tracker comment with the checks and reversal.

## [0.352.1] - 2026-12-03

### Fixed

- When final CI has zero workflow runs after the grace period and a required check is missing, the drive parks with a fresh-push recovery command.
- The grace counts from when the drive began waiting on the head, an unrelated pending check no longer delays the park, and the pull request is checked for the default branch's dispatch hold label first.
- A commit-status read that fails while a required check has no run now says how it failed.

## [0.352.0] - 2026-12-03

### Added

- `/jig:orchestrate` separates mechanical recoveries from a person's
  decisions. Under a person's standing grant, its coordinating session
  re-arms a drive stopped for a transient cause, releases a stale claim or
  runs a follow-up that failed without asking anything again through `/jig:operator`,
  journals each one and reports it at the person's next return. Scope,
  architecture, merges, policy and registry-class questions stay with the
  person. `/jig:operator` accepts such a brief for those three recoveries
  only, and sends only what the quoted grant's words cover. It reads the
  dispatcher's line (`jig dispatch line --json`) for what the send rests on.
  It releases a claim or runs a follow-up again only when a decision the
  dispatcher framed recommends that very option, and re-arms a drive only
  when the line, having read all of its repository's records since the drive
  stopped, queues that pull request as re-armable and lists no need for it; a
  pickup or follow-up that stopped on a question, or a drive that handed its
  work to a person, stays the person's.
- `/jig:orchestrate` watches for idle capacity: when far fewer sessions run
  than the accounts' slots allow while work is waiting, a read-only check
  finds out why (a silent hold, a missing facet, a blocked wave, an empty
  ready pool) and reports it.

### Fixed

- The dispatcher still watches a pickup it claimed for a served person when
  a relaunch stops before claiming. Released claims let the person's later
  work stay quiet.
- When a stale worktree blocks a dispatcher launch, Jig replaces it if it can verify that the checkout is clean, idle, and fully merged into the remote base. If those checks fail, the dispatcher shows a need with the path and the reason it was kept.

## [0.351.1] - 2026-12-02

### Fixed

- The pull request drive can answer carried-forward reviewer findings already fixed at the current head without pushing another commit. Status reports distinguish those answers from confirmed, unverified, and deferred backlog entries.

## [0.351.0] - 2026-12-02

### Changed

- **Breaking:** Dispatch defaults to the process runtime on Linux and macOS. **Consumer action:** required at machine. Set `runtime: orca` to keep Orca workspaces, or finish pending launches first, list tracker and forge credential variables in `process.env_keep` and configure `notify.channels`; see the `runtime` field in [CONFIGURATION.md](plugin/CONFIGURATION.md).

## [0.350.2] - 2026-12-02

### Fixed

- When the host and repository allow steward reruns, the steward can propose a
  rerun for failed release gates. The tick verifies the releasing commit and
  checks that the tag is still owed before rerunning failed jobs. The same
  once-per-run guard covers pull requests and releases, and the rerun is recorded
  on the release's tracker item.

## [0.350.1] - 2026-12-02

### Fixed

- A pickup distinguishes a busy claim lock from a tracker refusal and can recognize a claim it already made.
- The dispatcher retries a failed single-item pickup once under its existing claim when its tree is clean and no pull request carries the item.
- The pickup station shows claims made for a served person, including any stalled pickup need.
- Pickup outcome logs use the reported cause to distinguish tracker refusals and gate failures.

## [0.350.0] - 2026-12-02

### Added

- Enroll dispatchers with a hub using an approved, single-use grant and a pinned hub identity. Enrolled dispatchers send scoped reports and keep dispatching directly when the hub cannot answer. Hub operators can list and revoke enrollments and back up the enrollment state and audit trail.

### Fixed

- Dispatch releases the memory reservations of unknown launches whose recorded processes are gone and whose workspace has no live memory usage. Load reports show the memory still reserved by launches from earlier ticks.

## [0.349.1] - 2026-12-02

### Fixed

- A merged pull request's follow-up no longer waits on a person when the
  only thing holding it back is a run tab Jig itself left open in its
  workspace (the tab of its drive that parked for a person, or of its
  pickup or drive killed before its end). Before it starts or replays the
  follow-up, `jig dispatch --apply` closes the idle run tabs it recorded
  there for that pull request or its item, by the run tabs' own idle
  checks and without waiting for `jig gc`'s idle hours, reads the session
  runtime again and starts the follow-up in the need's place when nothing
  else holds it; the receipt names the tabs it closed. A terminal Jig did
  not record, a tab whose shell runs a command, an agent the runtime
  reports working, or a process table that does not read still hold the
  follow-up, and the person's need stays.

## [0.349.0] - 2026-12-02

### Added

- `dispatch.overlap.expedite` lists the priorities whose pickups overlap
  never delays, `[urgent]` by default. Such a pickup goes to tier 1 whatever
  its overlap cost or the overlap bound, the dispatcher tries it first, and a
  serialized area no longer holds it behind an open pull request. A pickup in
  flight or planned ahead of it still holds it. The receipt marks it
  `expedited`. List `high` as well for a repository whose base-branch fixes
  are filed High. Set `[]` to weigh Urgent pickups like any other, as before.

### Fixed

- An Urgent fix to a broken base branch no longer waits behind
  lower-priority work that does not overlap. When its file was over
  `max_per_file` it used to be placed in tier 3 and promoted only after
  `bound_patience` (24 hours by default) had run, plus any wait for capacity. In a serialized area it was
  held behind an open pull request that could not merge until the fix
  landed, so neither moved without a person.

## [0.348.0] - 2026-12-02

### Changed

- The dispatcher's forge change probe (`jig dispatch probe`) now runs once
  for each forge credential the host reads its repositories with. Where the
  `gh` client picks its account by the repository a command addresses, as a
  host serving several people's accounts does, each account's repositories
  are searched in their own run, named to the client by `GH_REPO` and admitted
  against and recorded under that account's quota owner, so a repository the
  signed-in account cannot see no longer waits for the sweep. A run refused
  for a rate limit skips that account only, and the report says why and when
  it clears. The floor under the probe's interval is computed for each quota
  owner and binds on the largest; `jig dispatch install` prints each owner's
  floor when there is more than one. The probe's report lists each
  credential's run and names each repository not visible to its account
  ([CONFIGURATION.md](plugin/CONFIGURATION.md)). Each further account
  costs one more GraphQL search, 2 points before pagination, on its own
  allowance. Each account's run reads from its own last read, so an
  account skipped for a while reads the whole gap when it runs again, and a
  repository whose owner lookup failed is read as the signed-in account with
  the report saying why. With one stored `gh` login serving several
  accounts, `jig budget` now shows the probe's requests per
  repository-scoped credential, one row for each account's run, rather than
  under the login itself. **Consumer action:** none.

## [0.347.0] - 2026-12-02

### Added

- The steward can propose `rerun-checks` for a converged pull request whose head now fails a check, naming the failed workflow run. The tick re-runs that run's failed jobs once (the forge also re-runs the jobs that depend on them), only when the run's commit is still the pull request's head and the forge shows the failure passes (each failed job passed on the base or another run of the head, or the CI-infrastructure classifier reads the failed log as the infrastructure's), and posts a fixed comment naming the run and how to reverse it. A host opts in by adding `rerun-checks` to `steward.remit`, under an `unattended` or `wide` autonomy ceiling; otherwise the proposal becomes a need for a person. See [the steward records chapter](plugin/protocol/steward-records.md). **Consumer action:** none.

## [0.346.0] - 2026-12-02

### Added

- `jig:ready` is the merge signal: where the pull request state labels are
  on (`dispatch.labels.enabled`), the dispatcher's tick grants it from facts
  read on a pull request's head, whatever route finished it (a converged
  drive, or work finished by hand): no conflict, every required check green,
  no unresolved review thread, no park or need waiting on a person, not a
  draft, the named reviewer app's check on the head neither missing nor
  failed, and no drive running. It is exactly the dispatch board's Ready to
  merge, which `jig ask` and the merge-ready announcement read too, and the
  board's cards name the route. It is withdrawn when a fact stops holding (a
  push, a conflict, a failed required check, a new thread or park, a return
  to draft), never because the pull request only fell behind its base.
  `jig:converged` is unchanged and still means only that the drive
  converged; a pull request a drive finished carries both
  ([labels chapter](plugin/protocol/pr-labels.md#readiness-label),
  [ADR-0029](docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)).
  **Consumer action:** advised at instructions. Merge from `jig:ready` rather
  than `jig:converged`; a repository that copied drive-pr's optional
  `state-labels.yml` workflow copies it again, so a push removes `jig:ready`
  before the next tick. **Detect:** `file:.github/workflows/state-labels.yml`,
  `text:jig:converged`.

### Changed

- A person's `jig:hold` label means only "don't drive": it no longer keeps a
  pull request out of the board's Ready to merge, and the card shows it as a
  fact. On a held pull request the tick adds no `jig:stale` and no
  `jig:driving` that no live drive backs, and granting `jig:ready` removes
  `jig:parked`, `jig:stale` and `jig:driving`. **Consumer action:** none.
- A drive the dispatcher re-arms is labelled `jig:stale` (the dispatcher
  re-drives or re-arms it), never `jig:driving`, which a live drive alone
  backs. `jig:converged` turns blue; green is `jig:ready`'s alone, and
  `jig dispatch labels --yes` updates the colors. **Consumer action:** none.
- A failing check that is not required no longer keeps a pull request out of
  Ready to merge where the forge lets it merge (`UNSTABLE`), and
  `ci.required_checks`, where it is set, decides which checks are required
  there as it does for the drive. **Consumer action:** none.

### Fixed

- Read current readiness facts before announcing or labelling a pull request ready, keep readiness withheld when required checks cannot be established, and show a facts-route ready card in `jig ask` even without a drive ledger. **Consumer action:** none.

## [0.345.3] - 2026-12-02

### Fixed

- When a drive repeatedly stops while waiting for review or CI, the dispatcher's notice identifies what the drive was waiting for. A temporary unreadable head or an intervening recovery launch no longer drops the count for the same head.
- Unread launch records no longer count against a later pull request head, and cancelled-CI recovery stops report the read's actual attempt count, including a rate limit that was not retried.

## [0.345.2] - 2026-12-02

### Fixed

- When a batch pickup stops on a question about a named item, claimed siblings that the question omits wait on the named item’s decision. Settling the question releases those siblings from the batch without asking for separate decisions.

## [0.345.1] - 2026-12-02

### Fixed

- A drive that stops during final CI records the failed step and its error in
  the driver log and stop record. Dispatch distinguishes read and tool failures
  from failed gates and keeps the bounded output log of unsuccessful runs until
  garbage collection.

## [0.345.0] - 2026-12-02

### Added

- The dispatcher can grant one extra drive at the same pull request head when
  the ordinary CI re-drive is spent and the forge shows a passing run for
  the failing check. Enable it with `steward.remit: [redrive]` on the owner
  host and an unattended or wide repository autonomy ceiling. The recovery
  budget and a limit of three extra drives per repository per week apply.

## [0.344.1] - 2026-12-02

### Fixed

- Scheduled garbage collection can now retire finished process-runtime worktrees that contain ignored working files under `.context/`. Records for failed tracker writes, facet restoration, and unposted scout findings still keep the worktree in place.
- Scheduled garbage collection collects on any day when the home filesystem has less than 400 GiB available by default. Set `gc.min_free_bytes` to `0` for collection on the configured weekday only.

## [0.344.0] - 2026-12-02

### Added

- The hub takes signed webhooks from its GitHub App and its Linear
  application on `/webhooks/github` and `/webhooks/linear`, for the sources
  its settings name (`webhooks.github`, `webhooks.linear.queues`). Each
  delivery's signature is verified before anything in it is read, its body
  is at most 25 MiB, each source sends at most 100 a second (429 above
  it), and a Linear delivery more than a minute old is refused. A delivery
  is admitted once by its id and acknowledged at once; one whose body the
  hub already holds changes nothing. A Linear delivery for an issue outside
  every served team, or naming no team, is dropped, unless the hub holds
  the issue (keeps a body for it): a move out is then kept as the issue's
  departure with its content cleared. Each repository, and the directory,
  holds at most 100 MiB of delivery bodies; a delivery past that is
  admitted by its id alone and marked to be read from its source instead.
- With a GitHub App configured (`webhooks.github.app`), the hub reads the
  App's delivery log every 10 minutes, back to where its last run reached
  less 15 minutes and never past GitHub's 3 days, and asks GitHub to
  resend each delivery that failed or timed out and that it has not
  admitted, at most 3 times a delivery. The hub writes nothing else on
  GitHub or Linear.
- `jig hub rotate webhook <source>` adds a fresh secret beside the live one
  and prints it once; `--secret-stdin` adds the secret the sender made
  (Linear makes a webhook's own) from standard input instead. The hub
  takes either while both are live, so a rotation drops no delivery, and
  `--finish` drops the older. The secrets
  live in `~/.jig/hub/secrets/`, mode 0700 and 0600, and the running hub
  reads a rotation without a restart.
- `jig doctor hub` checks each served source's secrets file, the App's
  permissions (read-only, never Contents), the App's webhook subscription
  from its delivery log, and a signed `ping` sent to the running hub's
  webhook listener. [plugin/hub/README.md](plugin/hub/README.md) covers
  creating the App and the Linear application, and publishing only
  `/webhooks/` through Cloudflare Tunnel or Tailscale Funnel.

### Fixed

- When the dispatcher refuses a steward rearm proposal, it records the reason in the tick receipt and shows it to the next steward pass while the drive facts still match.

## [0.343.0] - 2026-12-01

### Added

- The dispatch dashboard has a guarded act route, off unless the machine file sets `dashboard.acts` with the tailnet logins that may act. On the private socket alone, `POST /act/plan` runs `jig send … --dry-run` and answers its plan, the plan's digest and a single-use nonce; `POST /act/send` with that nonce and digest runs the same command once; `GET /acts` answers the act log. A request needs a listed login and the tailnet grant's capability `jig-harness.dev/cap/dashboard` with `acts: true`, and a plan or a send the dashboard's own origin and `Sec-Fetch-Site: same-origin`. `merge` is refused, at most ten sends start a minute, one act runs per target at a time, and every send (after a `started` line, and only when its plan, run again, still has the confirmed digest) and every refused act request is a line in `dashboard/acts.jsonl`, which moves to `acts.jsonl.1` past 4 MiB under the state root. See [CONFIGURATION.md](plugin/CONFIGURATION.md) and [the phone guide](plugin/phone-access.md#acts).
- `jig send` run with `JIG_SEND_VIA=hub`, as the act route runs it, marks the answer record it writes with `via: "hub"`. Readers ignore the field, and such an answer is never an attested class's answer.

### Fixed

- A release tag now reports failure and links to the completed GitHub Actions run when that run never reported its required job. Later releases can be tagged once their own checks pass.

## [0.342.2] - 2026-12-01

### Fixed

- `jig dispatch` no longer launches a re-arm for a drive whose `divergence-stop` or `round-ceiling` park a person answered with an option that keeps it stopped (**Finish by hand**, **Re-scope or close**, a note or a free answer). The tick reads the answer with the same rule the drive does and reports the pull request as stopped by that person, naming the decision and the option chosen, with its labels left parked; before, it spent an account slot, flipped the labels to driving and back, and recorded a failed drive that told the person to re-arm. **Continue driving** and **Allow one more budget** still re-arm, and `--past-ceiling` stays the way to drive on.

## [0.342.1] - 2026-12-01

### Fixed

- Preserve stalled pickup notices during brief failures to read open pull requests and wait for the grace period before raising new ones.
- Show when keeping room for a drive limits pickup starts, using the same validation forecast as the hold.

## [0.342.0] - 2026-12-01

### Added

- Jig's dispatcher checks served Jira projects for updates on a separate timer and wakes each repository in a project scope when an issue changes. The probe defaults to five minutes and uses Jira's hourly quota headers when available to calculate its minimum interval.
  **Consumer action:** advised at machine. Run `jig dispatch install --yes` on hosts that serve Jira to install the probe's timer.

## [0.341.0] - 2026-11-30

### Added

- The dispatch dashboard's *What needs you* now shows a parked or stopped
  drive's closing report, as it already did for a pickup and a follow-up:
  the need carries what the drive concluded, and the question it parked on
  while that park is still unanswered, from the re-arm or takeover launch
  whose driver wrote the stop. A drive that left no report, or whose stop
  another driver wrote, shows none.

## [0.340.0] - 2026-11-30

### Added

- Install and update Jig for interactive Antigravity CLI sessions through
  Antigravity's local plugin installer. See the [installation and skill
  instructions](plugin/README.md#antigravity-cli).

## [0.339.0] - 2026-11-30

### Added

- A Linear change probe: a comment, an assignment, a state change or a
  label on a Linear item the dispatcher serves wakes the ticks of the
  repositories that read it within its interval (a minute by default,
  `change_probe.linear`), not at the next sweep. It is its own job on its
  own timer, `jig dispatch probe --service linear --apply`
  (`jig-dispatch-probe-linear`, `dev.jig.dispatch-probe-linear`), which
  `jig dispatch install` writes beside the forge's where the machine file
  serves a person with a Linear identity or a tick recorded a Linear scope,
  and which waits for the ticks it wakes. Each applying tick records the
  Linear scope (adapter, instance, credential and team) each repository it
  opened reads; the probe asks each scope once, in one request for the
  latest issue and the latest comment updated since its last answer among
  the issues assigned to the scope's served people, the issues its reading
  names and their children, and a positive answer wakes every repository
  of the scope. The tick's own changed-since mark never moves with it.
  A rate-limited answer wakes nothing and holds the scope until the reset
  the answer names; a scope that gets no answer, or whose credential in the
  probe's environment is not the one the tick read it with, wakes nothing,
  says so and exits `1`. Its requests are recorded in the cost ledger under
  `probe` (`TrackerChangeProbe`) and admitted against the probe share of
  Linear's requests and complexity points, and its interval's floor counts
  one request a scope. Its job reads no shell profile: on a systemd host,
  give `jig-dispatch-probe-linear.service` the Linear credential the tick
  has (`LINEAR_API_KEY`), in a drop-in as for the tick; a host whose Linear
  credential is the `linear` client's has no probe, since no other process
  can identify that credential, and its changes wait for the sweep
  ([CONFIGURATION.md](plugin/CONFIGURATION.md)). `jig upgrade` refreshes
  the Linear probe's job only where it is installed: a host gets it at its
  next `jig install dispatch --yes`, run after an applying tick has recorded
  its Linear scopes where the machine file names no Linear identity under
  `serve`.

## [0.338.1] - 2026-11-30

### Fixed

- `drive-pr`: after a CI hold release, a drive on a repository whose CI mirrors results on label events no longer stops with exit `4` ("no fresh exact-head required-check witness") on every run and re-arm. Each label change, including the drive's own state-label writes, adds a newer skipped run of every required check on the unchanged head, a pipeline shape that is nonconforming where a mirror should repeat the newest real result. A required check whose run succeeded after the release now stands as witnessed when newer completed skips follow it, in the final-CI proof, the verified-state check and the precondition for re-adding the hold. A held run from before the release, a run at or below the check-run watermark, a failed, cancelled or unconcluded run, and a newer queued or running run still witness nothing. **Consumer action:** none.

## [0.338.0] - 2026-11-30

### Added

- The dispatcher records what started each tick and each launch.
  `startedBy` on a tick's receipt is now `sweep` (the timer; an earlier
  receipt's `timer` reads as `sweep`), `command`, `probe:forge` or
  `wake:send`. A wake carries its requester, and a tick that several
  requesters asked for within the wake's minute names them all. Each launch
  record keeps the `startedBy` of the tick that launched it, and the
  launch's ended row in the outcome log (`jig dispatch log --jsonl`) carries
  it, never the tick that saw the launch end.
- `jig dispatch sweeps [--days 7] [--threshold 7] [--json]` counts the
  launches the sweep started over the last week that no wake, probe or
  local-loop tick had already brought. It prints the sweep interval that
  count supports: 15 minutes at or under the threshold, the default 5 above
  it. It changes nothing: a person lengthens the interval in the machine
  file.

## [0.337.1] - 2026-11-30

### Fixed

- A dispatched pickup whose session died without its wrapper recording an exit (for example when the host's agent runtime restarted without a reboot) no longer holds its item and a launch slot silently. Where this host judges the pickup's wrapper, supervisor and stage process all gone, its launch record reads as died: the slot is free again and the claimed item takes the stalled-pickup path (relaunched once in its tree under `dispatch.stalled_relaunch`, else reported as stalled). A pickup held only by launch records of unknown process for longer than the stranded-hold bound (30 minutes) raises one need, on the batch for a batch's pickup, naming the record, its account and workspace, what to settle first where a process may still run, and `jig dispatch clear <record>`; `jig ask pickup@<repo>#<key>` reports it in `waitsOn`.

## [0.337.0] - 2026-11-30

### Added

- The dispatcher's local loop: `jig dispatch local --apply`, run by a timer of its own every 30 seconds, reads this host alone (each gauge's fill and the gauge that binds, whether each recorded run's processes are alive or gone, each session's state) and writes it as the local view, every value stamped with when it was read. The dashboard's Running view shows it beside the last tick's record, each with its age, and the runs it found gone. The loop wakes a repository's tick once, its receipt naming `local` as what started it, when a recorded run's processes are gone with no end recorded, a session ended while its launch record is open, or a launch held for load could now start. It calls nothing outside the host, writes no launch record, receipt or ledger row, and decides no launch: a tick still reads the gauges itself under its act lock. `jig install dispatch --yes` writes its timer beside the tick's (an installed dispatcher gets it at its next install); `local_loop` in the machine file sets its interval or, with `false`, removes the timer, and `jig dispatch install --local-interval` sets the interval at install ([CONFIGURATION.md](plugin/CONFIGURATION.md)).
- A scheduled job's interval can be in seconds: launchd and systemd run it as written, and cron, which has whole minutes only, rounds it up to the next minute step that divides an hour, which the install prints beside the configured one; `jig status` says such a schedule in seconds.

## [0.336.3] - 2026-11-30

### Fixed

- On GitHub Issues, a review deferral filed into a batch with `--originating 123` (a bare issue number) no longer reports itself as lost after it was written. The batch's `related` link to the originating issue is now compared under the key the tracker reports for it (`#123`), so `123` and `#123` give the same confirmed result and the link is written once.
- When a pickup cuts work from a child of a planned GitHub epic, Jig files the new issue with related links to both the child and the epic, keeping it outside the epic until a person adds it to the plan and attaches it.

## [0.336.2] - 2026-11-30

### Fixed

- The audit scored a repository with no automated pull-request reviewer as
  `expected-absent` on M7's reviewer criteria, which counts as met, so it
  could reach M7 Standard without a reviewer and was never told to add one.
  M7's criteria now ask, at Standard, that at least one automated reviewer
  start comment-only under a written precision bar (one already promoted shows its comment-only history and the bar it cleared; the starting posture and bar apply to every active reviewer or lens), and the criteria about
  where that reviewer's runtime and policy come from and how it is promoted
  to blocking are no longer met by having no reviewer; the lint that keeps a
  reviewer workflow bearing a secret off fork code is a gap while no lint
  runs, even with no privileged trigger in use. The
  [criteria format's Scoring section](plugin/skills/audit/criteria/README.md#scoring)
  says a practice not adopted yet is a gap whichever module asks for it,
  names a missing automated reviewer among the cases that recur, and the
  audit's survey and methodology guidance agree. A re-audit of a repository
  with no reviewer shows these criteria as `absent`, an M7 gap under
  Team/Standard. **Consumer action:** none.
- Credential masking no longer leaves part of a value in clear when a quote
  is left unclosed before the next credential assignment, when a value
  continues past a backslash at the end of a line, when a quoted segment
  after a bare prefix spans lines, or when another credential key is glued
  into the value. The masker and the dispatcher's process spool now read
  credential values with one shared grammar, so the spool never cuts its
  output inside a value the masker would read on, and the `}` and `]` that
  close a structure around a masked quoted value are kept. Where a value's
  end is ambiguous, more is masked, never less, while the next assignment's
  key stays readable and the lines after a `"TOKEN=$TOKEN"` or a JSON log
  message survive. The grammar also keeps its continuation state beyond the
  bounded bracket-depth stand-in and when an inferred enclosing quote is
  followed by punctuation, preventing those paths from exposing a suffix.
- The exact secrets a launch remembers for masking are no longer evicted
  after 256 per process, so none a later record could print is forgotten
  while the launch runs. Instead a provider account's credential command
  whose output holds more than 256 distinct values is refused as
  `unauthorized`, and none of that output is remembered: the launch fails
  rather than run with that output only partly masked. Its output is read a
  line at a time and reading stops at the first value over the limit, so a
  command that floods its output cannot exhaust the dispatcher's memory
  first.

## [0.336.1] - 2026-11-30

### Changed

- The dispatcher finds updated GitHub issues in the same request as pull
  requests and open checks. Served pickup repositories can use the default
  one-minute interval without a separate issue listing for each repository.

### Fixed

- `jig gc`'s `worktrees` kind no longer keeps a worktree for an ignored
  symbolic link whose target, resolved without leaving the worktree, is a
  path Git tracks there at HEAD, such as a second agent's skills folder
  linked into the tracked one. The link holds no data and its target comes
  back with a checkout; the receipt lists it in `details.setAside` with the
  rule `tracked-link`. A link to an ignored or untracked path, out of the
  worktree, or to nothing still keeps the worktree.
- `jig dispatch` no longer takes memory in proportion to its receipts each
  time it prunes them. The prune read every receipt in the retention window
  and held them all at once, so a busy host's tick peaked near 30 gigabytes. It now
  reads one receipt at a time, reads newer receipts only until no older one
  can still be the latest of anything, and keeps only the repository names
  its choice needs. Its memory no longer grows with the receipts, and it
  keeps and removes the same receipts as before.

## [0.336.0] - 2026-11-30

### Changed

- The `pickup`, `rearm` and `followup` rows of `routing.stages` now take effect; until now only the steward read its row. do-item's route selects the model for the item's tier from the `pickup` row before `routing.models`, and its reasons name the field that chose the model. A drive the dispatcher starts runs as the `rearm` stage: its passes resolve their tiers through that row first, and with no `drive.pass_model` a Claude Code pass runs on the row's `claude-code.standard` model where it names one. A follow-up's pass runs on the `followup` row's `standard` model for the account's runtime where the row names one, and on the agent's own model otherwise. [Where each stage reads its row](plugin/CONFIGURATION.md#the-open-model-vocabulary) has the details. **Consumer action:** advised at configuration. A host or repository that already sets one of these rows should check that the model it names is the one it wants for that stage, since the row now applies. **Detect:** `config:routing.stages.pickup`, `config:routing.stages.rearm`, `config:routing.stages.followup`.

## [0.335.0] - 2026-11-30

### Changed

- Under the machine file's `priorities.enforce`, a host that dispatches several
  repositories now starts their pickups in one host-wide order instead of
  repository by repository: an Urgent issue in any owned repository starts
  before weighted-lane work in any other, then High bugs, then the weighted
  lanes in one walk across every repository, so a start one repository's
  ranking takes counts toward the lane the next repository's work is owed.
  With the setting off, the repositories' turns are unchanged.

## [0.334.0] - 2026-11-30

### Added

- The dispatcher's change probes keep to a share of their own: `probe_share`
  in the machine file (default `0.1`) is the part of each limit's hourly
  allowance the probes together may spend. Every probe request is recorded
  in the cost ledger under the caller `probe` (the forge's search as
  `ChangeProbe`) and admitted after the forge's hold and the dispatcher's
  `outbound_share`, which the probe now keeps to as the tick does; a request
  that would pass the share is refused until the next clock hour with
  nothing sent. A refused or rate-limited probe wakes nothing, says why and
  when it clears, and exits `0`
  ([CONFIGURATION.md](plugin/CONFIGURATION.md)).
- `change_probe` also takes a map of service to interval (`forge`,
  `linear`, `jira`, each a duration or `true`/`false`); `true` and `false`
  read as before, and an unknown service is refused by name. Each probe's
  interval has a floor, its cost per run times an hour over its share of
  the allowance: a configured interval under it is raised to it, in whole
  minutes and on a cron host to an interval a crontab line expresses.
  `jig dispatch install` prints each probe's configured interval, floor and
  installed interval, and the tick's report prints the same line whenever
  the floor raised one. The dashboard shows a `probe-floor` host need only
  where the machine file names that service's interval (the map form) and
  the floor from the estimate of a run's cost, not the last run's observed
  cost, is above it. A host re-runs `jig dispatch install --yes` to write
  the new probe interval: until then its probe keeps the timer an earlier
  install wrote, and the report says the probe runs at most every so often.
  A probe request whose hour of spending the ledger cannot give is refused
  until the next hour, never admitted as unspent.

### Changed

- The forge's change probe keeps what its last applied run cost, and while
  that cost puts its floor above the configured interval, an applying probe
  that starts sooner than three quarters of the floor after the last run
  asks nothing, so a run that grows slows the next one.

## [0.333.3] - 2026-11-30

### Fixed

- A dispatched run the process runtime (dispatch without Orca) could not start or retire now records which step failed (request preparation, socket binding, service submission, wrapper startup or job retirement) and the scheduler's or the system's own diagnostic: a refused submission carries `systemd-run`'s or `launchctl`'s message beside its exit number. The diagnostic is one line of at most 400 characters, with the run's environment values, its token and its account directory left out and credentials masked. A completed launchd job launchd no longer holds counts as retired by `launchctl print`'s exit status, so a reworded diagnostic no longer reads as a failure.

## [0.333.2] - 2026-11-30

### Changed

- The feature pages, the factory page and the glossary say the process
  runtime is built: on Linux and macOS a host chooses it in its machine
  dispatch file, and Orca stays the default. The glossary names the
  machine dispatch file.
- The glossary has an entry for attaching to a dispatched run and a
  person's take-over of one, told apart from a drive's takeover, and the
  plugin's README and configuration reference link it.

### Fixed

- On Linux, a process that started before a review pass no longer stops
  the drive when its environment is unreadable. The driver retries reads
  for possible descendants and reports the program name and read error
  when it still cannot verify that the pass's background tasks are gone.
- A `jig dispatch log`, a `jig dispatch attach` without `--take-over` or a
  steward's `read` run from a plugin copy newer than the dispatcher's no
  longer migrates the host's state database across a step the dispatcher's
  copy cannot read, which left every tick refused until the host updated. Such a command migrates only across additive
  steps, and otherwise reads the database as it is.
- `jig hub serve` reports each error the hub drops on purpose as a
  `hub.dropped` event through its observability port, with the reason and
  the error's kind and code, where before it wrote them only to the
  machine's debug log.

## [0.333.1] - 2026-11-30

### Fixed

- The dispatcher's test of a follow-up that ended on a rate-limit question
  now dates its launch record relative to the day it runs. Its fixed date
  would have left the dispatcher's 30-day launch-record retention window on
  2026-11-30 and failed the release checks.

## [0.333.0] - 2026-11-30

### Added

- A dispatch host can keep one person's priorities in `$JIG_HOME/priorities.local.yaml` (default `~/.jig/priorities.local.yaml`), a `priorities/v1` record at the `individual` level that is never committed and never sent to a hub. When the file names a repository, through a selector in its tracker scope or a reference to its record, it overrides that repository's `.config/priorities.yaml` on this host from the next tick. Its objectives, classes, order and shares govern the ranking, report-only and under `priorities.enforce`. A reference to one of the repository's objectives takes that objective's selectors. A missing, blank or comment-only file changes nothing. **Consumer action:** none.
- The file is read failing closed. A dangling symbolic link, a file that is not regular, a file Git tracks, or a file or directory above it that another user owns or others may write is refused. So is a file that does not parse, is not an `individual` record, or holds a reference that does not resolve. A refused file blocks objective allocation on the host, with its reason in the tick's report, and never falls back to the repository's record. The machine file and the weights file read as before. On Windows a present file is refused until its ownership can be checked there. **Consumer action:** none.
- The tick's report names the file, its revision, whether it governed the repository's allocation and why it blocks allocation. `priorities.ts validate --local` checks the file, `priorities.ts shortlist --local` (or `--local-file <proposal>`) previews its shortlist against the dispatcher's newest ranking, and `jig doctor` (`dispatch:priorities-local`) and `jig dispatch check` report a present file that would be refused; `jig dispatch check` and `validate --local` also check its references against the checkout's `.config/priorities.yaml`. **Consumer action:** none.

### Fixed

- `jig dispatch`: a batch pickup's question that names no member now waits for its answer, and takes it, when an open pull request carries the batch's anchor or the anchor rests in its `pr_open` state. The members the pass never claimed wait on the question like any other, and the question is raised on the anchor, including an anchor in `pr_open` under its own pull request. The answer leaves the anchor and its claim as they are, releases the members no session holds and the tracker reads unclaimed, and hands the chosen option to the next pickup of one of them, which acts on the answer for those members alone and makes no claim on the anchor; its launch record holds those members while it runs, and a launch the anchor is part of is never handed the answer. The answer reads done only once members were released, says which pickup it was handed to once one takes it, and is refused with why when no member is left to act on. A member of an answer's scope is launched apart from items outside it, and the answer waits, releasing nothing, while a member the record holds is still held by a session or another pickup, and is taken on a later tick once every member is free.

## [0.332.0] - 2026-11-29

The dispatcher launches on provider accounts: a host's own key with Anthropic or OpenRouter on Claude Code, or with OpenAI on Codex, within the account's spend cap and the repository's provider allow list.

### Added

- A provider account is admitted for the harness and provider pairs the dispatcher knows how to authenticate: `anthropic` and `openrouter` on `claude-code`, `openai` on `codex`. OpenRouter's key reaches Claude Code as a bearer token in `ANTHROPIC_AUTH_TOKEN`, with `ANTHROPIC_API_KEY` empty. Any other pair loads and is reported on every run as configured and not admitted, naming the pair, and a provider account runs headless stages only, never an interactive session ([provider accounts](plugin/CONFIGURATION.md#provider-accounts)). **Consumer action:** none.

### Changed

- **Breaking:** Every launch, a subscription account's included, starts with nothing of the routing namespace of the host's environment: variables named `ANTHROPIC_…`, `OPENAI_…`, `AZURE_OPENAI_…`, `CLAUDE_CODE_USE_…`, `CLAUDE_CODE_SKIP_…` and `CODEX_…`, `CLAUDE_CODE_OAUTH_TOKEN` and `AWS_BEARER_TOKEN_BEDROCK` are removed whatever their letter case and whatever `process.env_keep` keeps, so a host's `ANTHROPIC_BASE_URL` or auth token can no longer send a repository's code to a provider its allow list does not name. **Consumer action:** required at machine. A host that routes its subscription passes through such a variable sets it in the account's `config_dir` (Claude Code's `settings.json` `env`), or lists a provider account for that endpoint instead. **Detect:** `text:ANTHROPIC_BASE_URL`, `text:CLAUDE_CODE_USE_BEDROCK`.
- **Breaking:** `credential_env` refuses a name the process runtime never passes on (`PATH`, `NODE_OPTIONS`, `BUN_OPTIONS`, `ENV`, `BASH_ENV`, `LD_` and `DYLD_` variables, a vendor credential or directory, `CODEX_` variables) and a routing variable, since a launch's wrapper runs with those variables. **Consumer action:** required at machine. Remove such a name from `credential_env` in `~/.jig/dispatch.yaml`; the file does not load until then.
- A provider account's credential command runs once per launch, in the launch's wrapper; the tick no longer runs it, since the account's identity is derived from its reference. A refused credential starts nothing, gives the launch's reservation back and holds the account. **Consumer action:** none.

### Security

- A stage's standard output and error are redacted for the launch's credential as they stream, before they reach the terminal or the output spool and before the wrapper keeps any part of them, so a credential cut across two reads or across a kept part's edge is replaced whole. **Consumer action:** none.
- What the harness kept of a provider account's sessions in its `config_dir` (transcripts, file snapshots, debug logs) is removed once the launch's exit is recorded, and each tick removes those directories from every provider account no launch holds a stage on, so a launch whose wrapper died leaves nothing past the first tick that finds its account idle. Only a `config_dir` Jig marked as its own is touched: the wrapper writes `.jig-provider-account` there before the account's first stage, and only when the directory is absent or empty, so a person's `~/.claude` named as a provider account's directory keeps every session. **Consumer action:** none.
- A provider launch's wrapper whose machine file does not read starts nothing, since the names no pass may carry are then unknown. When the file reads, every environment it builds removes both the `credential_env` names the launch recorded when it was admitted and the names the current file supplies, so a newly configured credential variable cannot reach an already-admitted pass. **Consumer action:** none.
- The exact secrets a process remembers for masking are scoped to the launch that remembered them, forgotten when it closes, and bounded at 256 per process. **Consumer action:** none.

## [0.331.1] - 2026-11-29

### Changed

- [M0's model routing policy](modules/M0-instruction-architecture/reference/model-routing-policy.md#declaration-points-and-the-baseline) names the routing configuration's model table as a declaration point beside agent and skill metadata: it may name a family alias or a model ID the plugin's list of model families or an explicit tier declaration classifies, and the configuration loader is its check. The policy states once where an agent's or a skill's own pin and the routing table meet, and the audit criterion `model-pins-are-family-aliases` follows it, so a model the dispatcher passes from the routing table for a field the definition leaves open is no longer read as an invocation-time override. The glossary's *Model tier* entry and M0's mappings say the same.

## [0.331.0] - 2026-11-29

### Added

- `jig send steward@owner/name start` asks the dispatcher on the host that owns the repository to start one steward pass on its next tick, even when the judgment backlog is empty or already judged. A request is refused while a steward pass holds the repository or the host's hourly budget of three passes is spent; the send's output, the tick's receipt and the dashboard name the rule, and the outcome log tells requested passes from triggered ones. **Consumer action:** none.
- A repository can choose how many times the dispatcher re-drives a stalled drive, a drive whose CI repairs ran out, or a drive stopped on a conflict with its base, before a person is told: `dispatch.redrive.stalled`, `.conflict` and `.ci` (default `1`; `0` tells a person at once). Each host caps what its repositories may ask for with `redrive_max` in its dispatch file (default `1`). **Consumer action:** none.
- When a tick has no credential for a repository's tracker, the dispatch dashboard marks that repository "tracker kept", with the time of the reading its item cards and needs come from and the reason, and `jig ask --waiting` reports the same in a new `trackerKept` field and a text block. **Consumer action:** none.

### Fixed

- A Claude follow-up, steward run or headless pickup that stops on the vendor's usage-limit notice now walls its account until the reset the notice states (or for `wall_backoff` when the reset does not read), however long the pass ran. The dispatcher no longer keeps launching passes there that die at once, and a pickup stopped this way goes to another free account without asking a person. **Consumer action:** none.
- A re-armed drive that stops because its pull request is not judgeable yet (exit 4) is no longer re-armed on the same head at once: it waits a back-off that grows each time (`not_settled.backoff`, 15 minutes), unless a review of that head, a new head or settled mergeability shows up first. After `not_settled.notify_after` (3) such stops on one head, a person is told once, with the state the drive kept reporting. **Consumer action:** none.
- An epic whose execution plan cannot be applied, or does not name one of its open children, now raises one need on the epic (`epic-plan`: re-run the planner or remove the plan), shown in Needs you and `jig ask --waiting`, and each child it holds names that need in the Queue. A plan step waiting on its predecessors names the one it waits on and that predecessor's state. **Consumer action:** none.

## [0.330.3] - 2026-11-29

### Fixed

- `followup.ts deploy-run` now verifies an apparent held deploy queue against GitHub's concurrency-group membership and queue positions before reporting it as `stuck`. A run that only resembles a holder by branch and status remains `moving`, avoiding an incorrect person-owed follow-up. It also continues past the documented `ahead_of_run` response for a job-level-only group, so it can check later workflow-level groups.

## [0.330.2] - 2026-11-29

### Fixed

- The hub's hourly cleanup now removes expired records from repository and host partitions as well as the directory partition.
- On macOS, hub install and doctor can resolve feed socket groups from Directory Services.

## [0.330.1] - 2026-11-29

### Changed

- Added end-to-end coverage that steward passes always disable Claude Code background tasks and that legacy interactive pickups keep the host's setting, whether it is on, off or unset. Behaviour is unchanged.

### Fixed

- Short glossary links that opened the wrong entry now open the one they
  mean. On the features page the launcher's *provider* opens
  *Workspace provider*, not *Provider account*, and on the features and
  factory pages configuration read in *layers* opens *Configuration layer*.
  In the plugin's protocol pages a *drive* opens *PR drive loop* and its
  *ledger* opens *Drive ledger*; in the resolve-conflicts skill *replays*
  opens *Merge replay*; in the M7 and M13 module READMEs *rounds* opens
  *Review round*. Each used to open the first glossary entry whose name
  began or ended with the word. Every other short glossary link that more
  than one entry's name matched now names its entry too, and the site's
  build refuses a new one, naming the page and the entries, so a new
  glossary entry cannot re-point it.

## [0.330.0] - 2026-11-29

### Added

- A pay-per-token provider account's daily spend cap is enforced at
  admission: a launch starts only while the day's spend (in the cap's time
  zone) leaves room for its reservation, the per-run ceiling or else the mean
  cost of the account's last 20 passes or a tenth of the cap, and a launch
  the cap does not cover waits as rate-limited until midnight, its item's
  reason naming both amounts. Every pass on a provider account is costed when
  it ends, from the cost the provider reported, else the model's configured
  price, else counted at its reservation, and has its row in the cost ledger
  under `model-provider:<provider>` and its stage. Provider accounts stay
  behind the admission hold until their endpoint routing, redaction and
  transcript handling land; the cap then needs no further change
  ([the spend cap](plugin/CONFIGURATION.md#the-spend-cap-a-passs-cost-and-a-providers-refusal)).
  **Consumer action:** none.
- `jig budget` reports each provider account's day against its daily cap,
  with its passes, unknown and estimated costs, passes over the per-run
  ceiling and costliest stages (`providerAccounts` in `--json`).
  **Consumer action:** none.

### Changed

- A provider's refusal parks its account by class instead of as an unknown
  usage-limit wall: a 429 waits until the reset it names, however far out up
  to 8 days (else a minute doubling with each repeat on a pay-per-token key,
  `wall_backoff` on a flat-rate plan), and the launch is retried without a
  person, a drive's Claude Code pass sleeping
  through it; a 402, or a 429 saying the credit is spent, parks the account
  until the next day with one host need; a 401 holds it with its sign-in need.
  A flat-rate account's window refusal is its wall until the named reset, and
  reads no spend cap. A subscription account's walls read as before.
  **Consumer action:** none.

## [0.329.1] - 2026-11-29

### Changed

- The uninstall commands for the dispatcher, its dashboard reader, resource
  collection and the hub are now covered by tests that remove a launchd job
  whose plist is not UTF-8, and that check a failed removal puts the plist
  back byte for byte.

### Fixed

- Keep the steward's instructions and commands in one private copy of the
  dispatcher release for the duration of the pass. Report a runtime
  installation failure when its required files are unavailable.
- Check that every file the steward's commands import is in the copy before the
  vendor starts, keep the copy while the pass's process tree is unconfirmed,
  and reclaim copies an interrupted supervisor left behind.
- Process-runtime dispatch ticks can use their full workspace-open budget for launches when notifications go through webhooks. Orca ticks keep a slot for the notices card.
- The process runtime measures worktree preparation from the current create-hook attempt. Its carrier probes share the process scan's deadline and keep holders counted when the deadline expires.

## [0.329.0] - 2026-11-28

The dispatch dashboard can also listen on a private Unix socket for a private-network front to target.

### Added

- `dashboard.socket` in the machine's dispatch file names an absolute path. The reader then also listens there, on a socket created mode 0600 so only its own user and root can open it, with the same read routes and the same `405` to every request that is not a read as its address, and no token to carry. A front points at it with `tailscale serve --bg --https=8443 unix:<path>`; [phone-access.md](plugin/phone-access.md#a-private-socket-for-the-front) says how, and holds the probe a person runs to see what the front adds to a request. Changing the setting restarts the installed reader.
- `jig dispatch dashboard --status` prints a `socket:` and a `funnel:` line and now fails when the configured socket is missing, is not mode 0600 and the reader's own, or does not answer, and when Tailscale Funnel publishes a route to the socket or the dashboard's port. A Funnel for another service is not named.

## [0.328.1] - 2026-11-28

### Fixed

- Setting `review.reviewer_app: coderabbitai` selects CodeRabbit’s bot account by default for bot-thread discovery and safe chat acknowledgements. An explicit `review.bots` list replaces that default for bot-thread discovery and chat acknowledgements; reviewer evidence is read from `review.reviewer_app` and `review.reviewer_check_pattern` and is unaffected by `review.bots`.

## [0.328.0] - 2026-11-28

### Fixed

- A GitHub login is now held to GitHub's own form wherever Jig checks one
  (`isGithubLogin`, a requested reviewer, `dispatch.person` and a parked
  question's person): at most 39 characters in all, an Enterprise Managed
  User's short code included, and no leading, trailing or doubled hyphen.
  Before, a 39-character handle plus a short code passed, as did `mona-`
  and `mona--lisa`. The dispatch dashboard's page now counts
  `plugin/shared/forge-logins.ts` among its sources, so a change to the
  check alone marks the built page stale.
- **Breaking:** The [hidden comment markers](plugin/protocol/comment-markers.md)
  protocol is now version 5. Its drive-ledger schema narrows a parked
  question's person to the bounded login form above, so a ledger whose
  parked person is longer than 39 characters or has a leading, trailing or
  doubled hyphen now reads as malformed. Payload versions 1 through 3 retain
  their legacy recipient grammar; a writer uses version 2 when it carries a
  legacy recipient only, version 3 when it carries both a legacy and a
  managed recipient, and version 4 for strict managed-recipient records.
  **Consumer action:** required at configuration. Replace or remove a `dispatch.person`
  value. A tool that loads protocol URLs must move from the withdrawn v2
  URLs to v5; a tool that bundles a v2 schema can keep using its local copy.
  A tool that validates drive ledgers against the schema loads
  version 5, which takes only GitHub's own login form. Existing v1 through v3
  ledger readers remain compatible with their previously accepted recipients.

## [0.327.2] - 2026-11-28

### Fixed

- `jig uninstall` can again remove a launchd job whose plist is not UTF-8.
  The snapshot taken before a removal now keeps such a job's exact bytes
  instead of refusing it, so the removal goes ahead, and a failed removal
  puts the file back byte for byte. An install or `jig upgrade` still
  refuses the job, as before.
- When a launchd plist's bytes are not valid UTF-8 (for example ISO-8859-1
  text with no encoding declared), the refusal now says to re-encode the
  file as UTF-8 with `iconv`, since `plutil -convert xml1` cannot read that
  file either. A plist that declares another encoding is still converted
  with `plutil`.

## [0.327.1] - 2026-11-28

### Changed

- The configuration reference explains when a reviewer that skips drafts can
  delay the merge-ready announcement after the drive converges.

### Fixed

- The review drive can finish on an unchanged pull request when a label event
  skips a required check that already ran on the current commit and the pull
  request has never had the CI hold label.

## [0.327.0] - 2026-11-28

### Added

- A label taxonomy category can declare `field_only: true` for values the
  tracker keeps in a field it reads as labels but never writes, such as a
  Jira field behind `issue_tracker.jira.field_labels` that keeps no issue
  facet (Fix versions read as `fixversion:2.4`). `validate-labels.ts` no
  longer rejects those labels as unknown. It warns that each value is set on
  the tracker field after filing, lists them under `fieldOnly` in `--json`,
  and leaves them out of `labels`, so `--check-tracker` no longer fails
  looking them up among the tracker's labels. `/jig:file-issue` keeps them
  out of the labels it files and names them in its confirmation and report
  as values to set on the field. The taxonomy lint refuses a field-only
  category that is `recommended`, and any `requires` or `requires_category`
  that names a field-only category or its labels. The Jira adapter still
  refuses to write those values as labels.

## [0.326.0] - 2026-11-28

### Added

- The dispatcher's machine file accepts a provider account (`kind: provider`), which bills a model provider with the host's own key: a harness (`claude-code` or `codex`), a provider, a base URL (omitted only for Anthropic on Claude Code and OpenAI on Codex, the harness's own default endpoint), a credential reference such as `op://Vault/item/field` (a key written in its place is refused when the file loads) and, for a `pay-per-token` key, a required daily spend cap with an optional per-run ceiling; a `flat-rate` plan takes no cap. The host's `credential_command` resolves the reference at each launch, a refusal holds the account with one need for a person, and the pass's environment carries that account's key and no other provider's. A provider account's identity is derived from its reference and base URL, so it needs no login email. Nothing is launched on a provider account while the provider admission hold is in place, whatever its billing mode: dispatch reports it as configured and not admitted until that hold is removed. A spend cap is configuration only for now; the dispatcher does not enforce it. See [provider accounts](plugin/CONFIGURATION.md#provider-accounts).
- A repository names the model providers its code may be sent to in `dispatch.allowed_providers`, read from its default branch. The dispatcher refuses a launch on an account whose provider the list lacks, as `provider-not-allowed` naming the repository, the account and the provider. A repository with no list keeps using its Claude and OpenAI subscription accounts, so a host with only subscription accounts and repositories with no list sees no change; a list that names other providers excludes a subscription account whose vendor it lacks. See [`dispatch`](plugin/CONFIGURATION.md#dispatch).

### Fixed

- When a reviewer posts a skip notice for the current head without a review
  stamp, the drive checks the diff against `review.skip_excluded_paths`. It
  can converge when the list covers every changed path. Otherwise it stops
  with `REVIEW_SKIPPED` so a person can arrange a review.
- Sticky-summary evidence now ignores quoted and code examples, preserves
  declared and newer-round findings, and keeps skip notices from replacing a
  finding-bearing summary.

### Security

- A subscription account's pass environment removes `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` and each vendor's directory variable whatever their letter case, so a mixed-case name such as `Anthropic_Api_Key` no longer reaches it on a platform whose names ignore case.
- A dispatched pass's environment no longer carries `JIG_PROVIDER_CREDENTIAL`, `JIG_PROVIDER_IDENTITY` or `JIG_SECRET_VARIABLES` from the environment it starts from; a provider account's pass gets the last two from its own launch. Nor does it carry a variable the machine file's `credential_env` names for the credential command.

## [0.325.1] - 2026-11-28

### Fixed

- Reinstalling or upgrading a launchd job no longer alters a variable a
  person added to it when the installed plist is not UTF-8. Jig read the job
  as UTF-8 whatever its XML declaration said, so a non-ASCII value in an
  ISO-8859-1 plist was changed and written back. The install now refuses a
  job, and `jig upgrade` refuses to refresh one, that declares an encoding
  other than UTF-8 or whose bytes are not
  valid UTF-8, and says to convert it with `plutil -convert xml1` first.

## [0.325.0] - 2026-11-28

### Fixed

- A drive ledger at version 1 or 2 whose parked question names an
  [Enterprise Managed User](GLOSSARY.md) login (`mona_acme`) as its person
  now reads as damaged: Jig writes such a ledger at version 3 only, so an
  earlier version naming one comes from no writer that follows the format.
- **Breaking:** The [hidden comment markers](plugin/protocol/comment-markers.md)
  protocol is now version 3. Its drive-ledger schema has one alternative per
  group of ledger versions and takes a managed login as a parked question's
  person only at ledger version 3. The chapter now also lists the re-arm
  request's schema. The version 2 data file and schema addresses on the site
  are withdrawn. **Consumer action:** required at machine. A program that
  loads the comment-markers schemas or data file from the site moves to the
  version 3 addresses, or loads its own copy of version 2 as
  [Earlier versions are withdrawn](plugin/protocol/README.md#earlier-versions-are-withdrawn)
  says. **Detect:** `text:protocol/comment-markers/v2`.

## [0.324.1] - 2026-11-28

### Fixed

- Filing drafts whose labels require an epic now checks the actual issue type
  and create screen together, so a field the screen omits can be left blank.

## [0.324.0] - 2026-11-28

### Changed

- **Breaking:** `tracker.ts create` and `update` now exit `3`, with only the reason on stderr, when the tracker or the repository's configuration refuses a well-formed request, such as filing an issue without a facet or a required label, a type or size the repository does not list, a sub-task as a parent, removing a Jira issue type, setting no priority on a Jira issue, or giving a label that stands for a facet, a field's value or a workflow state. These used to exit `2` and print the usage text after the reason. A malformed command line still exits `2` with the usage text, so a caller can now tell "the command was wrong" from "the change was refused". **Consumer action:** advised at instructions. A runbook or script that reads exit `2` from `tracker.ts create` or `update` as an incomplete filing or any of these refusals (label, field value, workflow state, facet value, parent) should read exit `3` instead. **Detect:** `text:tracker.ts create`, `text:refused to file`, `text:is not a type of this repository`, `text:gives a sub-task no children`.

## [0.323.3] - 2026-11-28

### Fixed

- The online audit's Jira open-issue counts no longer read every open issue
  of the project. Each count is now one estimate request
  (`search/approximate-count`; the transport may resend one after a transient failure), shown as
  Jira's estimate, so the count phase no longer pages through issues. The counts get 5 seconds, measured from
  when they start, after the forge and tracker checks; past that they are
  reported unchecked, naming the bound, and the rest of the audit goes on.
  The estimate is of what the open read selects (statuses outside the Done
  category, and every configured blocked status name), not each issue's
  reading by its own type's state map, so it can differ from the issues the
  pool reads. The full-audit time is not measured here.
  **Consumer action:** none.

## [0.323.2] - 2026-11-28

### Fixed

- Define reflection classes and the class vocabulary in the glossary and link to those definitions from the reflection documentation.

## [0.323.1] - 2026-11-28

### Fixed

- A recurring-class finding the dispatcher records in the reflection store
  now lists up to ten rows it counted: each pull request or item, when, the
  head commit where a launch record names it, the reason and what the run's
  closing report concluded, then summarizes any remaining rows. A drive's
  stall that the once-per-head re-drive followed is that re-drive's to settle:
  the dashboard and the finding leave it out of the recurrence count, and a
  stall finding names the stalls it left out with their re-drives.

## [0.323.0] - 2026-11-28

### Added

- A person can start an item ahead of its open blockers, on the record:
  `tracker.ts claim <KEY> --override-blockers "<reason>"` in an interactive
  session clears a claim's blocker refusal, and a refusal of
  `do_item.preflight_command` whose second output line is `kind: blockers`,
  and nothing else. Before it writes, the claim prints the open blockers and
  what starting early risks; once it lands, it posts one comment recording
  the person, the reason, the blockers (keeping only a blocker's key when
  shared visibility is unverified) and a stable attempt marker so retries
  check trusted comments before posting and report an indeterminate outcome
  instead of duplicating a comment, carries them in the claim marker
  (`do_item.claim_marker`) and prints them as `"override"` in its JSON. The
  pull request it leads to carries a `## Blocker override` section naming
  what to merge after, as advice. A dispatched or driven session
  (`JIG_LAUNCH` set), a served or factory claim and a work-batch member's
  claim (`--work-batch`) are refused the option, and the
  [do-item skill](plugin/skills/do-item/SKILL.md) passes it only on the
  person's own word. **Consumer action:** none.
- `do_item.override_label` names a label an overridden claim adds to the
  item; unset, none is added, and Jig never removes it
  ([configuration](plugin/CONFIGURATION.md#do_item)). **Consumer
  action:** none.

### Changed

- A claim made in an interactive session (`JIG_LAUNCH` unset), without
  `--for`, `--factory-ancestor` or `--work-batch`, refuses an item with an
  open `blocked_by` relation, or one whose blocker cannot be read (exit 3,
  `"why": "blockers"`, nothing written, the blockers and the consequence
  statement in its JSON), as a served claim already did; one the claim
  would refuse anyway reports that refusal instead. Such a claim reads the
  item's relations and each blocker once more. Dispatched and work-batch
  claims are unchanged. **Consumer action:** advised at instructions. Where
  a runbook starts a blocked item by hand, have the person claim it with
  `--override-blockers "<reason>"` instead of removing the blocker link.

## [0.322.0] - 2026-11-28

### Added

- `jig install dispatch --env NAME` (and `jig dispatch install --env NAME`),
  repeatable, writes the named variable's value from the installing shell
  into the dispatcher's launchd jobs on macOS, so a tracker credential or a
  notification channel's address reaches the scheduled tick. It takes a name
  only, never `NAME=VALUE`, and refuses a variable that is unset or empty
  before it writes anything. Elsewhere it is refused with the systemd
  drop-in to use instead.

### Fixed

- Reinstalling a launchd job with `jig install` no longer drops the
  variables a person added to its `EnvironmentVariables`: the install keeps
  every variable it does not write itself and refreshes its own. The
  preview names the variables it keeps or captures and never shows their
  values.

## [0.321.0] - 2026-11-28

### Added

- `jig dispatch check [--repo <path>]` checks the configuration the dispatcher's tick reads from a repository (its `dispatch` section, the tracker `issue_tracker` names with its issue facets, and the change-area catalog `drive.change_areas_catalog` names) with the tick's own readers, and exits 1 with the tick's message for each reading the tick would refuse. A repository runs it in CI so that such an error is refused before it merges, not found by the host's tick at every turn. It reads files only (inside the checkout, up to the forge's inline content limit) and sends nothing to the tracker or the forge. The tick resolves the label taxonomy from the host's own checkout, so a taxonomy change must reach the dispatch hosts as well. [CONFIGURATION.md § `dispatch`](plugin/CONFIGURATION.md#dispatch) shows a CI step that runs it.

## [0.320.0] - 2026-11-28

### Fixed

- [Enterprise Managed User](GLOSSARY.md) logins, which join a handle and
  the enterprise's short code with an underscore (`mona_acme`), are now taken
  where Jig reads a GitHub login: a host's `serve[].forge`, the drive's and
  `jig ask`'s and `jig send`'s signed-in login, the outbound budget's
  credential owner, the reviewers a change area or
  `pull_requests.reviewers_from_issue` requests, `dispatch.person`, a parked
  question's person and the dispatch dashboard's token owners. Before, each
  refused such a login. A repository owned by a managed user is not yet
  supported by the readers of a repository's owner (the address parser, the
  GitHub tracker settings and the hub's partitions). A `[bot]` login is still
  taken only where it was before. One check in `plugin/shared/forge-logins.ts`
  holds the rule for all of them: a short code of three to eight letters or
  digits, and no other underscore.
- **Breaking:** The [hidden comment markers](plugin/protocol/comment-markers.md)
  protocol is now version 2. Its drive-ledger schema constrains a parked
  question's person to a GitHub login, including an Enterprise Managed User
  login. Upgrade every host that reads a shared ledger before a managed user
  is routed a parked question; earlier hosts refuse the version 3 ledger.
  **Consumer action:** required at machine. Upgrade every host that reads
  shared drive ledgers.

## [0.319.0] - 2026-11-28

### Added

- `dispatch.followup_routine` chooses which routine question classes
  (`local-leftover`, `person-owed`, `drafted-items`; every class by default) a
  follow-up settles unattended. A class left out is not offered to the pass,
  and a question of that class goes to a person like any other, so a
  repository that files into a shared tracker can turn `drafted-items` off.
  An unknown class is refused by the configuration check.

### Fixed

- A merged pull request's follow-up that waited because a workspace held
  terminals the runtime cannot report (an idle shell or an editor) sat off
  the line indefinitely. It now appears as a need that names the workspace
  and says to close the terminals that run no agent; a follow-up beside an
  agent the runtime reports working still waits.
- A Codex follow-up, steward or pickup pass that stops within its first
  minute is retried only when its startup output is empty and a complete
  rollout lookup confirms that no session began. A sign-in or usage error
  without that evidence remains inconclusive; a pass that started work and
  then failed still counts as a pass that died. This applies to headless
  dispatcher passes; interactive pickups are not supervised by the wrapper.
- When a release adds a dispatch label a repository does not have yet, the
  dispatcher creates it and writes the pull request's label in the same
  tick. If the signed-in account may not create labels, a person is told
  once for the repository, with the command that creates the label, instead
  of once per pull request.
- A pending follow-up replayed after its marker was posted offers only the
  routine classes `dispatch.followup_routine` still names on the default
  branch, so a class turned off in between is not settled unattended.

## [0.318.0] - 2026-11-27

### Added

- Seed reflection class names inline or from a local YAML or JSON file so
  sessions can reuse shared names before the first finding is stored.

### Fixed

- The dispatcher reads up to 100 closing issue references per open pull request and keeps confirmed issue links available when another pull request's references are incomplete. Claimed issues with a known carrier can still be marked as carried.
- On Jira, listing the site's labels (`tracker.ts available-labels`, and
  `validate-labels.ts --check-tracker` under `/jig:file-issue`) no longer
  fails with `labels: <name> repeated across pages` when someone adds a label
  on the site during the read. Jira counts its label pages from the live
  list, so a label added between two pages pushes the last name of one page
  onto the start of the next; that name is now kept once. Labels are read
  1,000 to a page, Jira's own default, instead of 100, so a large site takes
  a few requests where it took many. Every other Jira listing still fails a
  read that repeats an item.
  **Consumer action:** none.
- `validate-labels.ts --check-tracker` reports a label set the taxonomy
  refuses with exit 3 and its taxonomy errors, without reading the tracker's
  labels first, so a failed label read (exit 1) no longer hides the real
  verdict. A draft whose planned native type makes it an epic is revalidated
  before that early verdict, so the epic's label rules can satisfy it; a
  draft whose only gap is a facet its Jira screen does not offer is still
  exempted. **Consumer action:** none.
- The dispatcher uses indexes to find later pickups of an item, including batch members, when recording a dependency wait.
- Busy worktree notices in the dashboard and `jig ask`, including the drive and follow-up answers, direct operators to the checkout holding the branch.
- A pickup record that is not known to read as a launch record, for any reason, holds back a dependency wait until the dispatcher has checked it.

## [0.317.1] - 2026-11-27

### Fixed

- The dispatcher's board, the merge-ready announcement and `jig ask` now
  follow a pull request's labels, review threads, review requests and
  latest reviews past their first page, up to three pages each under the
  read's deadline, as they already follow check contexts. A pull request
  with more than 100 review threads (a long drive with an AI reviewer) no
  longer stays partial while it is open: it is placed on all of its
  threads, and an unresolved thread on a later page keeps it out of Ready to
  merge with the count named. Past the cap, on a moved head or past the
  deadline the card stays partial and names the connection and the reason.

## [0.317.0] - 2026-11-27

### Fixed

- `/jig:drive-pr`: on a converged head whose failures only cancelled runs carry, the driver log prints the recovery's wait line when the wait starts and when what it waits for changes (the head, or the failing checks), not on every 10-second poll, so a long grace period no longer fills the log with one line. The wait for a run to replace a cancelled check does the same.
- `/jig:drive-pr`: the skill's exit table, its CI-repair sections, the re-arm banner and the README no longer say a spent CI-repair budget stops the drive by itself. A spent budget starts one diagnosing session on the failing head, `CI_REPAIR_SPENT` (exit 21) is the stop when that session could not complete the repair, and a re-arm on the same head stops again with the recorded diagnosis unless the park it named was answered, as the exit registry says.
- `/jig:drive-pr`: when the round-boundary takeover check rejects the ledger's comment listing (a transport failure, a blank, malformed, interrupted or truncated page set, a driver with no ledger floor), the driver log now names the reason once per run of rejections for that reason. The check still reads the listing again at the next checkpoint, so a drive that keeps retrying it is visible in its log.
- `/jig:drive-pr`: a stall stop now says how its passes finished when they did not all end on the same state: the last reasons their `finish-round.ts` recorded and how many passes recorded none. The stall's `stop` event keeps that tally as `reasons`, and the ledger's summary, the closing report and the dispatcher's account of the stalled drive, which the steward's digest carries, name it, so a stall re-drive, the steward or a person starts from what the passes said.

## [0.316.0] - 2026-11-27

### Added

- The dispatcher can free a pull request's branch from a leftover checkout
  without asking a person, where the host opts in through two keys in the
  machine file, `~/.jig/dispatch.yaml`. Both default to `false`. With
  `detach_idle_holders`, a workspace open also detaches a checkout the
  workspace runtime does not list when no process, drive or session uses it
  and every commit it holds is on the remote. It does this even when the
  checkout's tree holds uncommitted changes, and those changes stay in the
  tree. With `rescue_unpushed` as well, the open also detaches a checkout
  whose commits the remote lacks. It first keeps those commits on a
  [rescue branch](GLOSSARY.md), a local branch
  `jig-rescue/<tree>-<time>` that the dispatcher never pushes and `jig gc`
  never collects. Where the remote has the branch, it then moves the branch
  back to the remote's copy so the open can check it out. The launch's receipt and a
  comment on the pull request name the rescue branch and its clone. A rescue
  that fails leaves the checkout as it was, and a person is asked as before.
  A checkout that a process, a drive or a session uses is never touched.
  The settings are described in
  [CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file).

### Changed

- `/jig:drive-pr` restarts a pass that exits with a process it started still
  running in the background, instead of stopping the drive with
  [`WORKTREE_UNCLEAN`](plugin/protocol/drive-exits.md) over fixes the pass
  never shipped. A headless pass has no next turn, so such a process (the
  gates run in the background, say) reports to nobody. The driver gives every
  pass a token in its environment, finds a live process still carrying it or
  still in the pass's process group when the pass exits, and stops it. The
  driver then starts the pass again in the same tree, with a notice saying
  what happened and what the tree holds, since the process may have been
  validation the pass never saw finish. A process that cannot be stopped, or
  a scan that cannot look or cannot inspect a process that began after the
  driver, ends the drive with `INDETERMINATE`, with its locks kept. Signals
  are bound to each process's creation identity, and only a program name is
  recorded, never its arguments. These restarts share the `drive.pass_deadline_retries`
  budget with restarts after a pass deadline, and the drive's ledger records
  them as `restart` events with the cause `background-pending`. The
  environment check needs `/proc` (Linux). On other POSIX hosts the driver
  finds only processes still in the pass's process group, and on Windows it
  finds none.

### Fixed

- `jig dispatch`'s validation capacity gauge (`load.validation`) charges
  each pass's lock runs, whether still to arrive, at the lock now or
  reserved by a new pickup for the drive after it, its own repository's
  run time, measured once the repository's passes have made five runs,
  instead of the 90th percentile of every run on the host: a repository
  whose passes make short targeted runs is no longer charged another
  repository's full gate runs. A repository without its own measure keeps
  every repository's figure.
- The gauge's runs at once is now at least the slots the test lock's own
  load and memory check admits on the host as the tick reads it, up to
  `LOCK_SLOTS`, and the observed peak (itself held to the current
  `LOCK_SLOTS`) where that is higher; the reason names the count, or why it
  was not read. A `LOCK_SLOTS` or `LOCK_STATIC_SLOTS` the lock refuses holds
  the pass at admission, as an unusable `LOCK_TIMEOUT` does.
- The dispatcher keeps epics and issues with sub-issues out of the pickup queue and explains why. A direct or replayed claim of an epic is refused before assignment or status changes.

## [0.315.0] - 2026-11-27

### Added

- `/jig:resolve-conflicts` starts a base merge with its new
  `start-merge.ts`. When the pull request was stacked on another branch that
  has since been squash- or rebase-merged into its base, the merge takes the
  point where the branch left that earlier base as its merge base. Only the
  pull request's own changes can then conflict, and the earlier branch's
  changes no longer conflict with their own squashed copy, which used to
  spend a drive's conflict-resolve round. The merge commit records the
  earlier branch and the merge base, and `conflict-map.ts` maps the conflicts
  against that base. In every other case the merge is Git's own, as before.

### Fixed

- **Steward:** an `order` record the queue cannot take is now refused with its
  reason instead of being kept unapplied and unexplained. The tick refuses one
  whose targets are not all wanted, or do not tie on every ranking key (the
  exact creation time included), keeps why on the record, and lists the
  refusal in the steward's next digest under `refused` while the targets read
  as they did; an order naming the same targets is then not kept again. The
  steward skill now says what a tie is. The dispatcher's state database gains
  one column for the refusal. **Consumer action:** none.
- Drive review waits now pace optional forge reads against both GitHub REST core and GraphQL quotas. The limiting window appears in the outbound cost ledger, and the waits respect their existing deadlines. Each drive process also reuses its signed-in GitHub identity.
- A fixed batch's pass decides whether a member whose priority was cleared
  after the tick may start with the `dispatch.missing_priority` the
  dispatcher read from the default branch, not with the setting in its
  workspace's `.config/jig.yaml`, which a reused workspace could carry
  unreviewed. A batch's launch record gains an optional `missingPriority`
  field (`hold` or `start`), written only on a batch's record; a record
  without it reads as before, and its pass decides as under `hold`. The
  pass's prompt hands the value to `work-batch`'s proposal as
  `candidates.ts --fixed … --missing-priority <value>`, and the proposal now
  names the member to work alone when fewer than two stay (`alone` in its
  JSON form, with each left-out member's `noPriority`), or none, with the
  members held for their missing priority.

## [0.314.3] - 2026-11-27

### Fixed

- Jira filing accepts an omitted facet when the selected issue type's create
  screen lacks its custom field. The weekly sweep reports how many issues
  it passes over for each facet absent from both screens.
  **Consumer action:** none.

## [0.314.2] - 2026-11-27

### Fixed

- A pickup hold whose dependency the dispatcher reads itself (a pull request
  to merge, an item to close) is a held row under Queue, and `jig ask
  --waiting` no longer lists it as a hold to release: nothing waits on a
  person while the dependency is open. A hold with no dependency, one whose
  stored dependency cannot be read, and one whose pull request closed
  unmerged still wait on a person.
- The members of an ended batch whose pass asked a question about the whole
  batch are released when an open pull request carries the batch's anchor
  (or the anchor's item is in `pr_open`, whether or not its pull request is matched), so they are picked up instead of waiting
  on an answer the anchor cannot take; the anchor keeps its claim.

## [0.314.1] - 2026-11-27

### Fixed

- When Jira's changelog has no record of the current assignment, Jig explains that Jira omits assignments made at issue creation and asks a trusted person to unassign and reassign the issue to start a pickup.
- The working-directory probe that dispatch, the idle-worktree checks and
  `jig gc` use no longer reports every worktree as unknowable while a
  container runs under the host user's uid: a process whose directory its
  owner cannot read is now accepted when it runs in a nested PID namespace
  (more than one pid on `NStgid:` in its `/proc/<pid>/status`), as one
  holding privileges its owner lacks already was. A process of the probe's
  own PID namespace whose directory cannot be read still makes the answer
  unknown.

## [0.314.0] - 2026-11-27

The dispatcher's outcome log now records a need's life, and every record names the release that ran it.

The dispatch dashboard serves a scoreboard by release and the live checks.

### Added

- The outcome log gets a `need-opened` row when a need first appears on the line and a `need-closed` row when it has left, written whatever the notify stage did. A need absent from a single tick (a read that failed, a forge that did not answer) stays open: it closes only when it is absent from two ticks in a row, timed at the first, and its close row says how long it was open and how it left. The log's text copy and `jig dispatch log --jsonl` print the rows. **Consumer action:** none.
- Every tick receipt, launch record and outcome log row carries a `release` field, the plugin version that wrote it. A run counts under the release in effect when it was launched: its ended row names the launch record's release, not the release installed when it ended. Records written before the field read without it. The log table gets a `release` column for counting by release. **Consumer action:** none.
- `jig upgrade --scheduled` appends each upgrade that updated the plugin or failed to `~/.local/state/jig/upgrade/history.jsonl`, one line each. The upgrade never rewrites or prunes the file, so the releases a machine ran, and when each began, stay readable after the receipts that held them expire. **Consumer action:** none.
- `GET /scoreboard` gives six numbers for each release that ran something in the last 7 or 30 days: merged pull requests, answers per merge, median need age, session-hours not converged, idle slot-hours and median rounds. A record counts under the release it names; records that name none count under `null`. It also names an end cause that no run had in the 14 days before, once three runs under one release ended with it.
- `GET /checks` serves the live-check report, and answers `checks-unavailable` while this release has none.
- Both only read, and answer under the dashboard's token and host checks.

## [0.313.4] - 2026-11-27

### Fixed

- A scratch admission token left by a process that died no longer blocks
  every scratch collection until a person removes it. When a token's record
  names this host and the host proves its process gone (no process has that
  pid with that start time, or the host restarted since), the collector
  removes the token and logs it; the scratch collector likewise takes over
  the `writer` file of a collector that was killed. A token that may still be
  held, or that gc cannot prove gone (no record, a record written before
  records named a host, another host, an unreadable process table), still
  blocks and is kept, and `jig doctor gc` and the dispatch dashboard now
  raise one host need naming it, with the check a person makes.

## [0.313.3] - 2026-11-27

### Fixed

- drive-pr's divergence stop parked drives that were converging. A round now
  diverges only when it raises more review findings than it fixes, so a round
  that raises as many as it fixes no longer counts. Backlog findings the
  reviewer renders in its not-blocking *Beyond this PR* section are no longer
  counted, even when that section abbreviates them. Convergence still asks for
  an answer to such an entry. The status JSON lists these entries under
  `work.summaryNotBlockingKeys`. The round ceiling and the two diverging rounds
  that park are unchanged.
  A drive that was counting under the earlier rule starts its count again at
  its next round.

## [0.313.2] - 2026-11-27

The drive doctor asks its forge client who it is once per run, and the dispatcher's line now shows a caller whose credentials never succeed.

### Fixed

- `jig gc` kept a worktree as `unverified` ("process holders could not be
  enumerated") when `lsof` listed a process in it but also warned about a
  mount it cannot read, a desktop's document portal or a container's mounts,
  because `lsof` then exits 1 and only an exit 0 counted as a holder. A
  listed process now reads as held, so the worktree is reported as in use, and
  one with no process listed over such warnings reads as not held. A warning
  about the worktree's own mount, a run that was killed or timed out, and an
  exit status that is no listing still leave the holders unknown, and the
  reason now names which.
- `drives.ts --doctor` still sent a `GET /user` and an issue-comment read for every drive whose state carried an unreleased CI hold, on every run, all failing when its forge client had no login. The diagnosis of every CI hold and the recovery of every leftover record now share one question per run, whatever the run was asked to do. A client that names no login makes that one failing call, prints one line on standard error and nothing on standard output, and exits `4`, leaving the records for a later run; a run that needs no forge read asks nothing. `drives-read-only.ts` and `jig ask`, which read the doctor, report the same reason. **Consumer action:** advised at machine, instructions. A job that reads `--doctor`'s exit code treats `4` as the client naming no login, not as a finding. To confirm after upgrading, `jig budget --hours 3 --json` shows the failing `GET /user` and issue-comment reads of `skill:drives.ts` falling to about one per run on a host whose client has no login; before the change they were about 58 of each per run.
- The `calls-failing` host need never appeared for a caller that had one working credential beside its failing ones, because the working one hid the rest. Each credential is now judged by its own calls: a caller with credentials whose every call was refused as `unauthorized` or `invalid`, at least 20 calls in all, shows on the line.

## [0.313.1] - 2026-11-27

### Fixed

- `jig gc` collects a process-runtime worktree that Orca also lists. Orca lists every Git worktree of a repository whose external worktrees it shows, so on a host with both runtimes such worktrees were always kept as unverified ("also listed by Orca") and piled up with every dispatched run. A process-owned worktree is now collectible when the process owner's evidence and Orca's registry both say it is finished: every launch that names it has ended with its recorded processes dead, and Orca shows no agent at work and no live terminal in it. A registry that cannot be read, or a terminal whose agents Orca cannot report, keeps the worktree as unverified and the reason names Orca. Git state, pull request, ignored content, process holders and idleness are checked as before, so a worktree with uncommitted work or unpushed commits is still kept. See [gc's process runtime section](plugin/gc/README.md).
- On the process runtime, a pickup whose worktree create hook left a daemon
  running in the new worktree (a build tool's, started by a dependency
  install) was held in the tick that prepared it, as a workspace with a
  terminal whose agent the runtime cannot report, and launched only a tick
  later. A worktree hook now runs with `JIG_HOOK_WORKTREE` naming its
  worktree, and the runtime leaves out of the count a process that has no
  controlling terminal and whose environment names that worktree so, so the
  pickup launches in the same tick. Any other process working in the
  worktree, a person's shell or an agent started by hand, still holds the
  pickup; on a host without `/proc` the count is unchanged, and
  `process.env_keep` refuses the variable. Why this way and not another is in
  [the process runtime's design](design/dispatched-sessions.md#a-worktree-hooks-leftovers).

## [0.313.0] - 2026-11-27

A drive doctor with a forge client that has no login no longer repeats failing
calls on every run, and a caller whose calls all fail now shows on the
dispatcher's line.

### Added

- The dispatcher's line raises one `calls-failing` host need for a caller
  outside the tick and its passes whose calls to a system were all refused as
  `unauthorized` or `invalid` under credentials that never succeeded (at least
  20 in all), naming the caller, the classes and the number of credentials. The need clears once the
  ledger holds no such calls. To confirm after upgrading,
  `jig budget --hours 1 --json` shows no `invalid` results for
  `skill:drives.ts`, and no new unverified owner record every five minutes.

### Fixed

- `drives.ts --doctor` sent a `GET /user` and a comment read for every
  leftover driver record on every run, and all of them failed when its forge
  client had no login. The recovery now asks who the client is once for all its
  records, reads no comment when it cannot say, and leaves the records for a
  later run. A census that wants no forge access runs
  `drives-read-only.ts --doctor`, which skips the recovery.
- A forge client's refusal to run for want of a token for the account a call
  addresses is classed `unauthorized`, not `invalid`.

## [0.312.3] - 2026-11-27

A pickup reuses a Scout Findings comment only when its author is trusted.

### Changed

- A pickup fetches an issue's comments with `list_comments.ts` for its scout
  check even when a launcher cached them, since the cache names no author
  association; a findings comment from the native Linear tool, which names
  none either, is ignored and the scouts run again.

### Security

- `list_comments.ts` now reports each comment's author login and the
  tracker's association for them (`authorAssociation`: GitHub's own value, a
  workspace member as `MEMBER` on Linear and Jira, `UNKNOWN` when the tracker
  cannot say), and `select_scout_finding.ts` selects a findings comment only
  from an author `shared/trusted-authors.ts` trusts. Any other findings
  comment is listed under `untrusted` in the decision and ignored, so on a
  public repository a comment from anyone else is no longer taken as a
  pickup's plan. `/jig:do-item` reads such comments as data, marked as
  untrusted, and `plugin/MECHANISMS.md` describes the boundary.

## [0.312.2] - 2026-11-27

### Fixed

- drive-pr: a drive under a CI hold no longer waits on `CI_HOLD_WAIT` until it
  stops as stalled when a label event's skipped run is a required check's
  newest run on the head. This happens on a repository whose workflows skip
  the required job on label events, and the drive's own state-label writes
  start such runs. Until the hold is first added, the drive judges the newest
  run of that check that is not a skip, so it adds the hold and pushes. A
  queued or running run is still waited for. A cancelled run is still left to
  the cancelled-run recovery. A skip is never read as a complete run or a
  passing one. After a release, and for the final CI check, the drive still
  judges the newest run. The workflow-convention lint still reports the
  workflow shape, which M13 forbids.

## [0.312.1] - 2026-11-27

### Fixed

- With `runtime: process`, a dispatch tick no longer scans the host's processes once per worktree, each scan a blocking spawn on the event loop every repository's observe shares. Listing a repository's sessions scans once, without blocking, and every worktree is judged on that one answer, so a small repository's runtime phase no longer waits behind other repositories' scans. The holders found and the handling of an incomplete scan are unchanged. To see the effect, read the `runtime` figure of each repository's `took` line in `jig receipts dispatch <date>` before and after the upgrade. **Consumer action:** none.

## [0.312.0] - 2026-11-27

### Added

- drive-pr enforces a round ceiling: `drive.max_total_rounds` (default 8, at most 50) caps the review rounds of one pull request across every launch, re-arm and takeover, and `--rearm-budget` never grants past it. A drive that reaches it, or the optional wall-clock cap `drive.max_wall_clock_hours`, parks for a person with a `round-ceiling` decision that states the rounds, the elapsed time and why re-arming is refused. Answering it with "Allow one more budget", or arming with `--past-ceiling`, raises the ceiling by one round budget. See the [configuration reference](plugin/CONFIGURATION.md) and drive-pr's [README](plugin/skills/drive-pr/README.md).
- drive-pr stops a diverging drive: when two rounds in a row raise at least as many findings as they fix, with findings still open, the drive parks with a `divergence-stop` decision listing the counts of each round.

### Changed

- A drive's effective round budget is now the smaller of `drive.max_rounds` and the round ceiling, so with the defaults a drive stops after 8 rounds rather than 10. A repository that wants longer drives raises `drive.max_total_rounds`.

### Fixed

- An answered non-blocking `winddown-deferred` summary finding stays answered: drive-pr no longer asks it again every few rounds. A reviewer that reports the same finding as blocking is still asked.

## [0.311.3] - 2026-11-27

### Fixed

- A fixture registry over its limit no longer stops the scheduled `jig gc` run
  before any kind runs. It fails the scratch kind alone: the receipt marks
  `scratch` as `failed` (every other kind as `run`), the run's exit and the
  dashboard's state-storage need name the scratch kind, and the worktrees and
  the other kinds still collect on the collecting run, worktrees first.

## [0.311.2] - 2026-11-26

### Fixed

- Converged pull requests that the board read places in Needs you (`place: "needs-you"`, `lane: null` in `line.ready`, such as pull requests blocked by an unread branch-protection rule, converged drafts, re-applied hold labels, post-convergence review threads or failing checks) now appear on the dispatch dashboard's Needs you tab under their mapped act group with their board reason, copyable `jig ask` command and folded Ready conditions, and are included in the Needs you tab count, answer band, command palette and pull request standing popover instead of disappearing from both Merge and Needs you. **Consumer action:** none.

## [0.311.1] - 2026-11-25

### Fixed

- **Dispatch:** a batch pickup that ended on a question no longer holds every
  member the question does not name. The members it never claimed and the
  question does not name are picked up again by the queue's usual rules, with
  no need raised for them, whether or not the pass claimed any member; hosts
  holding members this way release them on the first tick after the upgrade.
  A question that names no member is one need on the batch's anchor, the other
  members wait on it with no need of their own. An anchor an open pull request
  carries keeps its claim while its batch question stays visible on the
  anchor; the selected answer is refused until a person chooses a safe
  continuation. An unreadable pull-request link also refuses the release.
- **Dispatch:** a batch whose pass stopped on a fault of its host keeps its
  members held while the host's health check fails, even when the stop's text
  names a member, and a legacy record that cannot say which member it claimed
  stays conservative after one claim is observed. A claimed member of a batch
  with a whole-batch question waits on the anchor's need with no need of its
  own, and an anchor carried by an open pull request stays quiet as any
  carried item does.

## [0.311.0] - 2026-11-25

Declare a model's tier with the new `routing.model_tiers` key. Choose a separate model for the steward with `routing.stages`.

### Added

- `routing.model_tiers` maps any model identifier that meets Jig's [token rules](plugin/CONFIGURATION.md#the-open-model-vocabulary) to a [model tier](GLOSSARY.md#model-tier) (`scout`, `execution`, `strategic` or `judgment`) with a reason, so `routing.models` can name a model the plugin's list of families does not.
- Routing declarations can be layered through a host user file, repository configuration or one run; mapping values merge recursively, including a declaration's `tier` and `reason`. A higher-layer `routing: null` resets the whole routing section. The effective runtime loader refuses a `null` only when it survives the merge at the exact path: `routing.model_tiers: null` is refused, while `routing.family_tiers: null` remains an empty compatibility table. The audit separately checks the repository file's refused-null paths.
- `routing.stages.<stage>.models.<runtime>.<tier>` sets the model for one launch stage (`pickup`, `rearm`, `followup`, `steward`) in place of the all-stages cell of `routing.models`. A stage's cell is more specific than the all-stages one whichever layer set each. Every configured row is validated when routing loads; implementer routing reads the active runtime's all-stages cell, and the dispatcher's steward launch currently reads its `steward` row.

### Changed

- For a runtime with a list of known families, an unrecognized model identifier that neither declaration key classifies is refused. The message names the key to set (`routing.model_tiers.<runtime>.<model>`) instead of `routing.family_tiers`.
- `routing.family_tiers` is kept as the older spelling of `routing.model_tiers`: a configuration that sets only it keeps its tier classification and precedence, applied under the new selection rules, which accept model identifiers that were refused before (a cataloged release identifier such as `claude-opus-5-5` can now be selected). One model declared under both with different tiers is refused. A `routing.family_tiers` key keeps its older grammar, a lone surrogate or NUL included, and `routing.efforts` names keep theirs; `routing.model_tiers` keys and selected models refuse it. **Breaking:** A selected model identifier that was accepted before can now fail: one that starts with a dash (such as `-preview`), or holds a control or bidirectional character, is refused as a selected model, even where `routing.family_tiers` still accepts the same string as a declaration key. **Consumer action:** required at configuration, machine. Replace each affected `routing.models` or `routing.stages` selection, in the repository file, host user file or `JIG__ROUTING__…` override, with a valid identifier at the intended tier. Declare it in `routing.model_tiers` only if the catalog does not know it; then follow the [routing rules](plugin/CONFIGURATION.md#the-open-model-vocabulary).
- Jig validates token shape, family classification and tier ordering for a declared exact model identifier; the selected runtime validates whether its provider accepts that identifier. The shared routing table remains usable by every supported CLI launch that accepts the configured identifier; an Agent-tool delegation keeps that tool's alias restriction at its own boundary.
- Declared routing identifiers and reasons get two separate treatments in audit output. Both reports format a value for display: one that holds an invisible character (a control, format, bidirectional, zero-width, variation-selector, unpaired-surrogate, braille-blank or other default-ignorable character, or a line or paragraph separator) or starts with a double quote is JSON-quoted, so its quotes and backslashes are escaped too, and a finding's message carries that formatted text, an identifier included. A reason is trimmed before it is formatted, so a trailing newline alone does not trigger the quoting; an identifier outside the bare-key grammar is JSON-quoted as well, so a backslash in it is escaped. The Markdown report additionally escapes Markdown punctuation, so a reason such as `**local policy**` shows as written, and puts bare `http(s)` links and `www.` links, email addresses and mentions in code spans. It does not protect every renderer extension: emoji shortcodes such as `:warning:` and inline math delimiters (`$x^2$`) can still render specially. The structured (JSON) report carries the formatted message without Markdown escaping and without separate raw fields; ordinary text such as `local policy` appears in it unchanged. In the standalone `config-fit.ts` Markdown output, a fact such as the integration branch is shown as written, except that a value with an invisible character of that kind, edge whitespace or a leading double quote is JSON-quoted so it reads differently from its plain twin and stays on one line; the `facts` object of the structured (`--json`) report and the audit sheet carry the original value.

### Fixed

- The dispatcher's outcome log preserves separate stage defects that occur in the same millisecond.

## [0.310.0] - 2026-11-25

### Added

- `jig hub serve` runs the optional hub on Bun: the host protocol's
  listener under `/v1/` on loopback and private-network addresses only, a
  webhook listener that serves `/webhooks/<source>` and answers 404 to
  every other path, and the feed on a Unix socket or on loopback with the
  front's secret. Its scheduled jobs keep their next run in the hub's
  database and run in a worker thread with its own connection, so a long
  run never delays a webhook's acknowledgement. The hub's settings file is
  described in [the hub's README](plugin/hub/README.md).
  **Consumer action:** none.
- `jig install hub` installs `jig hub serve` as a resident job of the
  hub's own OS user (`jig-hub` by default), restarted when it stops and
  when the installed plugin copy changes, one at a time, and refuses root,
  another user, the dispatcher's user and a user whose scheduler cannot be
  read to tell. Where podman or docker is installed it builds the hub's
  container image locally from the installed release, never pushing it,
  and runs the hub in it with its settings mounted read-only. A bare
  `jig install` never includes the hub, and only
  `jig uninstall hub --machine` removes it, stopping the running hub.
  **Consumer action:** none.
- `jig doctor hub` checks the hub's OS user, the modes of its settings file
  (0600) and database directory (0700), the interfaces its listeners
  bind and the feed socket's directory, and fails when another user can
  read either file.
  **Consumer action:** none.

## [0.309.3] - 2026-11-25

### Fixed

- The structural-churn brake uses the driver's base-branch policy snapshot when GitHub still reports an older base commit, so the drive can evaluate the round.

## [0.309.2] - 2026-11-25

### Security

- Set `dispatch.adopt.trusted_automation: false` to review install inputs
  before starting or rearming a listed bot's drive by hand. This applies even if
  the bot is named in `dispatch.adopt.authors`. The
  [trusted automation configuration guide](plugin/CONFIGURATION.md#trusted-automation)
  describes which inputs to review and how to handle existing drives.

## [0.309.1] - 2026-11-25

### Fixed

- `jig dispatch` no longer re-arms a drive every tick when each re-arm stops
  `NOT_SETTLED` (`4`) again on the same pull request head, as a drive whose
  required check completed skipped does after its final CI wait: the next
  re-arm on that head waits 15 minutes, doubling with each, and after 3 in a
  row the drive is a person's, notified once until its head changes.
- `jig dispatch` no longer launches a takeover every tick of a silent driver
  it started when each takeover fails (such as `drive.ts --take-over`
  refusing to take over blind) without moving the ledger: the next takeover
  waits 10 minutes, doubling with each, and after 3 in a row the drive is a
  person's, notified once until its ledger moves.

## [0.309.0] - 2026-11-25

### Added

- A drive now parks itself on structural churn instead of spending rounds
  that converge on nothing. Before a round's pass, the drive checks the rounds
  recorded since it last parked this way. It parks with `HITL_PARKED` when one
  file drew findings in each of the last `drive.churn_rounds` consecutive
  rounds (4 by default), none of them `high` or `blocker`, with the file
  changing between each pair of consecutive reviewed heads. It also parks when
  a file returned to an earlier content after a different one. That check
  reads only the latest 12 recorded rounds, and a file's content is recorded
  only for the rounds where it drew a finding. A return is judged across the
  sampled rounds, so a change that no sampled round gives evidence of escapes
  it; a round whose contents could not be read is no evidence either way. A head
  the reviewer has not reviewed is never judged. A round with a `high` or `blocker` finding never counts
  toward the same-file streak. The park's framed decision names the files and
  the rounds and offers **Ship as is and defer the rest**, **Constrain the
  scope** and **Continue driving**. Nothing is deferred until a person chooses.
  While the park stands, the drive runs no round, even with findings open;
  a pull request that conflicts with its base reports `PR_CONFLICTING`
  before the park, and the park that a conflicting round trips is recorded
  alongside it, as with any park
  ([drive-pr](plugin/skills/drive-pr/README.md#the-structural-churn-park),
  [drive end states](plugin/protocol/drive-exits.md#when-the-drive-parks-itself-on-structural-churn)).
- `drive.churn_rounds` in `.config/jig.yaml` sets the brake: `0` turns it
  off, or a whole number from 2 to 12. `DRIVE_PR_CHURN_ROUNDS` sets it for one
  run. Any other value stops the round as `INDETERMINATE`
  ([configuration](plugin/CONFIGURATION.md#drive)).
- The `structural-churn` decision class, with the act Decide, in the
  [needs and structured answers](plugin/protocol/needs-and-answers.md)
  chapter. It is kept even when a repository's `autonomy.park_classes`
  leaves it out, as `escalated`, `human-decision` and `human-thread` are.

### Changed

- `drive-state.ts record-paths` also takes one JSON object on stdin
  (`--stdin-json`), recording each round's severity and file contents beside
  its paths. The `--path` and `--stdin` forms work as before.
- A driven pull request reads `drive.churn_rounds` from its base branch's policy, so the change being driven cannot turn off its own brake.

## [0.308.3] - 2026-11-25

### Fixed

- Drive-pr reports explicitly non-blocking wind-down backlog without
  requiring answers before convergence. Each round groups its blocking
  summary-finding answers into one pull request comment and keeps a
  fingerprint marker per finding so retries can skip delivered answers.

## [0.308.2] - 2026-11-25

### Fixed

- End an expired pull-request poll with exit `4` even when the deadline
  prevents the next read. Preserve diagnostics from failed reads and retry a
  drive that stopped on a probe read failure once per pull-request head.
- Use clickable cross-repository issue and PR links in `/jig:orchestrate` reports and notebooks.

## [0.308.1] - 2026-11-25

### Fixed

- A notification channel added to a dispatch host no longer sends every need that
  already stands, one message each. On the first tick it can send, the channel
  records the standing needs of each repository as known without sending them,
  and sends only needs that appear or change afterwards; the tick's
  receipt says once how many it started from. The recorded needs are repeated on
  `dispatch.renotify_after` while they stand, as before. A renamed channel, or
  one whose records were dropped, starts again the same way. The start is per repository: a repository reached on a
  later tick starts silently too, and one with a send record of the channel is not started
  again. The Orca card and a channel that already has records are unchanged. See
  [`notify.channels`](plugin/CONFIGURATION.md#the-machines-dispatch-file).

## [0.308.0] - 2026-11-24

### Added

- `pull_requests.trusted_automation` names the bots, such as Renovate and
  Dependabot, whose converged pull requests count as the repository's own
  for the Ready predicate, so they reach merge now instead of approve
  first. A listed bot's pull request qualifies only when its head is in the
  repository, every commit is the bot's own or a listed committer's, each signed for
  the account it names unless the entry says `signed: false`, every
  changed file, and the original path of a reported rename or copy, is
  within the entry's paths (by default
  `package.json` and the JavaScript lockfiles). Where the entry sets
  `update_types`, every dependency edit must be covered by the allowed
  types, and only a `package.json` is classified, by its dependency diff.
  A rename or copy the forge reports for a `package.json` must pass the
  path allowlist. Every changed `package.json`, those included, must show at
  least one classifiable change to an existing dependency's version or
  range, with no edit outside the recognized dependency-line shape, no
  unclassifiable version change and no dependency added or removed; a
  formatting-only edit to one manifest withholds the exception for the whole
  pull request. Only the textual patch is read, so the operator reviews
  what it cannot see: file modes are not compared, top-level dependency
  section names and keys must be unique because a duplicate's effective
  value cannot be determined, and a moved or copied manifest needs review of
  the effective install configuration at both locations and of the
  destination's whole contents, since unchanged fields such as
  `packageManager` can change their effect. The classifier does not see what the
  install consumes, and the drive host installs during a base merge or
  conflict resolution, before the Ready decision; the
  [configuration guide](plugin/CONFIGURATION.md#trusted-automation)
  says what that leaves to the operator.
  An entry without `update_types` skips manifest
  classification, so such an edit can still qualify; with `update_types` set,
  a direct top-level `packageManager` edit withholds the exception. Two-space and one-tab layouts are
  supported; a layout whose root dependency section opener reads as nested
  (such as four-space indentation), or unchanged context outside the
  patch grammar (such as an inline array), withholds the exception, which
  does not by itself decide the pull request's placement.
  A rename or copy the forge reports to a
  recognized lockfile needs a recognized lockfile name at its original
  path; a copy the forge reports as a plain addition has no original name
  and is judged on its destination alone. Any other destination is
  refused. A lockfile may accompany a classified `package.json` update
  without `lockfile` being listed; `lockfile` is needed only when
  lockfiles alone change. The Ready predicate does not validate lockfile
  contents, whether a lockfile accompanies a manifest update or is the only
  change, and does not check it against the manifest. The refusals are in
  [Trusted automation](plugin/CONFIGURATION.md#trusted-automation) in
  the configuration guide. Any fact
  that does not read withholds the exception, and the card's fact names
  the rule. The list is read from the default branch by the board, `jig
ask` and the drive's merge-ready announcement, never from the pull
  request's own configuration, and the announcement takes the reviewer app,
  its check pattern and both hold labels from there too for a listed bot. Where no reviewer app is named, a
  person's approval is the witness and the exception grants nothing. A person still merges.
  **Consumer action:** advised at instructions. Read the install warning in
  the configuration guide before listing a bot. **Detect:** `config:pull_requests.trusted_automation`.
- With `dispatch.adopt` on, a listed bot's pull request whose head is
  known to be in the repository and that was updated within the adoption
  window, with no hold, is adopted and driven to convergence while healthy,
  and again when its head moves, whether or not `dispatch.adopt.authors`
  names the bot.

## [0.307.0] - 2026-11-24

Skills now name a fallback for the forms only one agent program provides that
the gate recognizes (the skill directory variable, the structured question and
the review-arbiter hand-over), and `bun run gates` fails a skill page that does not, so a program without Claude Code's
conveniences can run them.

### Added

- A gate (`scripts/check-skill-runtime-forms.ts`) over the `SKILL.md` and
  reference pages under `plugin/skills` (not READMEs, tests, fixtures or templates).
  It is a heuristic over the phrasings the plugin uses. It fails a page that uses `${CLAUDE_SKILL_DIR}` without saying
  that another program's agent replaces it with the skill's directory, a path
  under it that does not exist once the directory is filled in by hand, a
  mention of `AskUserQuestion` with no plain-text numbered fallback and its
  default beside it, and a hand-over to the `review-arbiter` agent that does
  not say who rules where there are no subagents.

### Changed

- The structured question's fallback is stated the same way in every skill that
  asks one: a plain-text numbered question, the recommended option first and
  marked as the default where there is one (the reply `default` takes it),
  then wait.
- Where the program has no subagents, the calling session makes the
  review-arbiter's rulings itself, with the same rubric and the agent's own
  file as its instructions (`resolve-review-comments`, its triage rubric and
  the agent definition say so).
- `github-actions` and `promote-memory` now explain `${CLAUDE_SKILL_DIR}` as
  every other skill does; `operator` states it in full; `do-item`'s epic-sweep
  reference writes `<skill-dir>`, since a reference page is never substituted.

## [0.306.4] - 2026-11-24

### Fixed

- `drive-pr` stops for a human decision when a standalone park is the remaining blocker. CI diagnosis can also cite an existing open park and hand the decision back to a person.

## [0.306.3] - 2026-11-24

### Fixed

- A drive whose every pass failed to push (a pre-push gate the base branch
  breaks, a remote that rejects the push) no longer stops as a plain
  `STALLED` that the dispatcher re-drives onto the same refusal. The pass's
  `PUSH_FAILED` reason now says why the push failed, a pre-push gate, the
  remote's rejection, the connection, a timeout or an unconfirmed head, and
  quotes the last lines the push wrote. The drive's stop event, its ledger
  and its closing report carry that reason, and the closing report's next
  step sends a person to fix what refuses the push before re-arming. The
  dispatcher reads the stop as a person's need, with that reason, instead of
  re-driving it on the same head; a push to the pull request re-drives it
  once for the new head. **Consumer action:** none.

## [0.306.2] - 2026-11-24

### Fixed

- Make the pull request drive tests more reliable under load by observing the
  cancellation sequence and giving multi-round fixtures time to finish.

## [0.306.1] - 2026-11-24

### Fixed

- `drive-pr`: a pass that met Claude Code's weekly usage limit now stops the
  drive `QUOTA_PARKED` with the reset the notice states
  (`You've hit your weekly limit · resets Nov 27, 11am (<zone>)`), so the
  dispatcher walls the account until that reset rather than for its
  `wall_backoff`. The drive reads the pass's own transcript by its session
  id, so an account whose transcript tree is too large to walk within the
  scan bounds no longer hides the wall and leaves the pull request stopped
  as an ordinary pass failure. A pass failure whose scan was cut short before
  it found a wall now says so in the drive's closing report, with cause
  `unknown` and a next step that looks for the notice first.
- Merge readiness uses each failing check's own required status and ignores superseded pending reviewer attempts when their order is known.

## [0.306.0] - 2026-11-23

### Changed

- `drive-pr`'s status evaluation reads the pull request (state, draft, head
  and base, mergeability and merge state) with one conditional REST read of
  the pull document instead of `gh pr view`, for its opening snapshot and for
  the recheck before a terminal verdict. An unchanged pull request answers
  `304`, which costs nothing from the account's rate limit. A failed read, or
  a kept reading that is incomplete, is followed by one full read (except after a rate limit, an auth failure or a
  missing pull request, which a second request cannot clear), and is
  never taken for an unchanged pull request. Mergeability GitHub has not
  finished computing still reads as unknown. `drive-status.ts` resolves a
  pull request given as a URL or branch to its number once, before it
  evaluates, and refuses a URL naming another repository.
- **Breaking:** [`drive-exits.md`](plugin/protocol/drive-exits.md), now
  version 2, lists `UNSUPPORTED_CLI` as a `driver-only` exit: `drive.ts`
  exits `2` when it refuses to start, and `drive-status.ts` no longer reports
  it as a state, since every `gh` serves the evaluation's REST read. Its
  `driveStatusExit` in
  [data/drive-exits.json](plugin/protocol/data/drive-exits.json) is now
  `null`; `drive-status.ts` still exits `2`, with no
  report, on argument errors and when startup cannot resolve the repository or
  the pull request selector (which may be a network or authentication failure). **Consumer action:** advised at instructions. A program that runs
  `drive-status.ts` itself reads its exit `2` as a startup refusal with no
  report, never as a state. **Detect:** `text:UNSUPPORTED_CLI`.

## [0.305.0] - 2026-11-23

### Added

- The dispatch dashboard's Needs you shows needs whose decisions are identical apart from their own target as one card: the question once, how many targets it covers, and each target with its repository, link, age and its own evidence. One pick on the card answers every target listed, and Send posts each target's own answer, as you, so every station still checks it; leave out the targets you mean to settle differently, and they stay open. A target whose answer the tick refused, or whose facts changed, becomes its own card again. See [design/need-classes.md](design/need-classes.md#identical-questions-fold). **Consumer action:** none.
- `jig ask --waiting --json` names each entry's `questionGroup`, the identity the dashboard's card carries, so another reader of Needs you's rules can show the same groups. **Consumer action:** none.

## [0.304.5] - 2026-11-23

### Fixed

- Merge-readiness facts preserve a final fractional-second budget, reject malformed first check pages, and retain continuation-query diagnostics. **Consumer action:** none.
- Merge-readiness facts keep a pull request out of the Ready lane when a null check rollup is not tied to its current head commit. **Consumer action:** none.
- The Ready board, merge-ready announcement and `jig ask` read additional
  pages of checks on the verified pull request head. A pull request with
  more than 100 checks can reach the merge lane once all required checks
  pass. The shared reader leaves the pull request partial if it cannot
  read the full connection within four pages or its deadline.

## [0.304.4] - 2026-11-23

### Fixed

- `jig dispatch`: a claimed item whose open pull request's drive is asked for
  but not yet armed (a person's `drive` label, the completed pickup's
  first-drive handoff, or `dispatch.adopt`) is now carried by that pull
  request, shown with its drive waiting to be armed, instead of raised as a
  stalled pickup whose pull request "has no drive" once it idles past
  `dispatch.stalled_after`.
- `jig dispatch`: a stalled pickup relaunched in its own tree
  (`dispatch.stalled_relaunch: finish-once`) now keeps its workspace's
  branch on its launch record, a retried relaunch included, so a relaunched
  process pickup that opens its pull request and hands off the first drive
  (`drive@`) gets that drive armed, as a first launch does.

## [0.304.3] - 2026-11-23

### Fixed

- An explicit re-arm can restart a parked drive after its review thread is resolved on GitHub. When a park still needs attention, dispatch explains why the re-arm is held.

## [0.304.2] - 2026-11-23

### Fixed

- The drive-pr suite's diagnosing CI repair tests no longer time out under a
  loaded CI shard: the receipt rules (a tracker issue key or a filing parked
  during the diagnosis) are unit tests against the driver's receipt reader,
  and the end-to-end drives that remain have the 120-second headroom of the suite's
  other multi-round drives. A drive behaves as before. **Consumer action:**
  none.

## [0.304.1] - 2026-11-23

### Fixed

- Re-arming a drive that stopped on its round budget (`MAX_ROUNDS`) now
  runs review passes again instead of stopping with exit `6` on its first
  check. A re-arm a person asks for (`jig send drive@<repo> <PR> rearm`) and
  `arm-drive.ts --rearm-budget` grant the drive one more round budget:
  `drive.max_rounds` (or `--max-rounds`) more distinct heads, counting the
  head it resumes on, and a fresh count of passes on that head. The steward's
  and the tick's re-drives never grant it. The grant is kept in the drive
  state and published to the ledger so a restart or a takeover keeps it, and
  is never renewed without another re-arm: the drive stops on `MAX_ROUNDS` again
  once it spends it. `jig send … rearm` on such a stop says so.

## [0.304.0] - 2026-11-23

### Added

- The dispatch dashboard's Send keeps one GitHub token per account in the browser, each naming the repository owners it answers for, and a card sends with the token for its target repository's owner, so answers on repositories reached as different accounts post as the right login. A token that names no owner answers for every owner no other token names, and a browser that kept one token keeps it that way. A card whose owner no token answers for has no Send and says so; Copy still works. The settings panel tests, shows and forgets each token on its own, and refuses a second token for one owner. The confirmation and the card's "Sent here" name the login that answered. Forgetting or replacing a token asks again for confirmation only on the cards it answered. The tokens still never reach the dashboard's server ([ADR-0019](docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md#which-token-a-card-sends-with)).

## [0.303.1] - 2026-11-23

### Fixed

- `jig dispatch` no longer drops a stopped or parked pull request off the line's needs when a workspace joined to it has a terminal whose agent the session runtime cannot report, such as an idle shell or an editor. Its notification still goes out; a re-arm or takeover it cannot safely start becomes a need that names the workspace, and closing the terminals that run no agent lets the next tick act on it. A stopped pickup's need goes out the same way, and an agent the runtime reports working now holds its target even beside such a terminal. **Consumer action:** none.

## [0.303.0] - 2026-11-23

The dispatch dashboard's Needs you view now shows what left it: who settled each need and how.

### Added

- **Settled recently** on the dispatch dashboard's Needs you view: below the open cards, a section folded to one line with its count lists each need that left the line in the last 24 hours, newest first. Each entry gives the target and its link, the question or act it carried, when it left, by whom (the person's login, a rule of the tick, the steward's record, or no one because its facts changed), how, and a link to its History rows. An answer a station held or refused shows with its reason while its card stays open. **Consumer action:** none.
- `jig ask --settled` (with `--json` and `--person`) lists the same entries for an agent or the panel's inbox, from the newest tick's line and with no forge or tracker call. **Consumer action:** none.
- The tick records every need that leaves the line in a new `need_leaves` table, whatever its notify stage does, and keeps the rows for a week. A need that leaves and returns is two entries. **Consumer action:** none.

## [0.302.0] - 2026-11-23

### Changed

- The dispatcher and `drive-pr` reach Claude Code and Codex through one agent-harness interface, with the two as its first implementations in `plugin/shared/agent-harness/` ([ADR-0026](docs/adr/ADR-0026-the-agent-harness-is-an-interface.md)). A pass's command, its model and effort words, the launch environment, the account's identity, the session id, the transcript, the resume command and the wall readers now come from the harness the account's `vendor` names. Every command a pass or a session runs is the same as before, so nothing changes for a host or a repository.

## [0.301.5] - 2026-11-23

### Fixed

- Refresh the verified head of a merge-ready pull request after a clean base
  merge and passing required checks, without running new review rounds.
  The refresh rechecks the live head before deleting an older announcement,
  and keeps that cleanup running when the current head becomes draft or red.
  Conflicts still get a re-drive at each pair of heads and go to a person if
  the re-drive leaves the conflict in place. **Consumer action:** none.
- Show the person who investigates when a drive uses its round budget in
  the outcome log, dashboard and `jig ask`. **Consumer action:** none.

## [0.301.4] - 2026-11-23

### Changed

- The Jig Protocol's Tracker facets chapter stays provisional until plan
  item 41 is done: a recorded result or explicit waiver for the live adapter
  and bug-filing checks, retirement of Jig's default Task issue type, and a
  person's acceptance of the delivered scope.
- The Addresses chapter (`plugin/protocol/addresses.md`) moves its published
  ownership from plan items 39 and 42
  to items 36 and 42, in the Protocol index, in the chapter's own status line and in its data file: item 36 owns
  the remaining merge-station work and item 42 the thread work.

## [0.301.3] - 2026-11-22

### Fixed

- Updated the Protocol and tracker documentation to reflect the current
  status of structured answers and the available tracker adapters.

## [0.301.2] - 2026-11-22

### Fixed

- A repository with more standing notices than its notices workspace's comment holds no longer fails them one by one. The dispatcher keeps room in every comment it writes for a summary entry that says how many notices wait, of which kinds and which ones, and that its counts are complete although its list of them may be cut to fit. Where the comment leaves no room for the summary, the waiting notices are not counted in it until room opens. A notice that waits for room is not counted as a failed delivery, so it neither backs off nor raises an "action failing" notice of its own, and a failure the old rule recorded for it is cleared. Each goes in full once a person reads the workspace or its other entries settle.

## [0.301.1] - 2026-11-22

### Fixed

- When the forge rate-limits a drive after its stop label is written, the drive
  waits for a reset within its configured bound or records a rate-limited stop
  with the reset time so the dispatcher can resume it.
- When a drive spends its CI-repair budget, it starts one diagnosing session on the failing head. The session compares the earlier repairs with the failed CI run, records the recurring cause in the tracker (or parks that filing for a person, which the drive verifies before accepting the diagnosis), and attempts the repair. Dispatch hands off an unresolved diagnosis with its tracker issue instead of repeating the same repair on that head.

## [0.301.0] - 2026-11-22

### Added

- `changelog.release.tagged_by` says who creates a release's tag:
  `workflow` (the default) or `person`. Set to `person`, the dispatcher's
  release decision recommends **Tag it by hand** and offers no re-run of
  the failed gates.
- `jig dispatch release-owed` takes `--state`, the version's state in the
  tag plan. The follow-up passes it when it records a release owed.

### Fixed

- The dispatcher's release decision recommended **Re-run the failed gates**
  even when no gate had failed. Now it recommends the re-run unless the
  follow-up recorded that every required check passed or that the version is
  outside automatic tagging, or a re-run was already requested. It
  recommends **Tag it by hand**, giving the reason, when every required
  check passed, the version is outside automatic tagging, the repository
  allows no re-run (`changelog.release.rerun_failed_gates: 0`), or the
  repository makes the tag a person's step. Releases that differ in what is
  left to try are not grouped together.
- Review drivers file follow-up issues for findings they defer without waiting for confirmation, including at the default autonomy level. If filing fails, the finding stays in the pull request's Deferred section.
- A host's weights file (`weights.local.yaml`) that names an account the
  machine file does not list no longer closes every account for new
  launches. The name is skipped and the file's other weights apply; each
  account's reason in the receipt and the account view names what was
  skipped, and the host raises one notice naming the file, the skipped
  names and the accounts the machine file lists. Every other fault in the
  accounts section or the document still closes every account; an invalid
  `lanes` section does not change account weights.

## [0.300.4] - 2026-11-21

### Fixed

- CI-repair rounds sync an advanced pull request base before reproducing
  failures, so local checks include the gate changes CI runs.

## [0.300.3] - 2026-11-21

### Fixed

- `resolve-conflicts`: the resolution check no longer refuses a merge
  because the base branch's own migration journal lists its migrations out
  of sequence order or with timestamps out of order, as a journal does when a
  long-lived branch's migration merged late. The committed journal is taken
  as given: the check fails only when the resolution drops or changes one of
  its entries, or the branch's migrations do not follow it in sequence order
  with later timestamps. A conflict round on a repository with such a
  journal, including one whose pull request adds no migration, can conclude
  again.
- `jig upgrade` (and the scheduled refresh) no longer fails on every run
  when several git worktrees of one repository each hold a Claude Code
  project-scope install of the plugin. `claude plugin update --scope project`
  updates the first install of the repository, not the worktree it runs
  from, so the upgrade now runs it once per repository, reports when it
  refreshed another directory than the one it ran in (naming both), and
  brings each install it cannot reach to the user-scope version in Claude
  Code's install record, reported as `rewritten`. Configuration directories
  sharing one plugins directory then find every install current, so a
  second one runs no update. An install the upgrade still cannot bring
  there, or a user-scope install that is missing or disabled, still fails
  the run. **Consumer action:** none.

## [0.300.2] - 2026-11-21

### Fixed

- The `jig:followup-failed` pull request label has its own crimson
  (`a40e4c`) instead of `jig:parked`'s red, so a pull request whose
  follow-up failed is told apart from one waiting on a person's answer.
  Green stays `jig:converged`'s alone, and a test holds the label set to
  that rule.
- `jig dispatch labels` (and the labels part of `jig install dispatch`)
  now also lists a dispatch label whose color differs from this release's
  and, with `--yes`, sets it. A label the signed-in account cannot edit is
  printed with the `gh label edit … --color` command a person runs. Run
  `jig dispatch labels --yes` once in each repository that installed the
  labels earlier to bring its colors up to date.

## [0.300.1] - 2026-11-21

### Fixed

- The dispatcher's validation-capacity gauge (`load.validation`) no longer
  counts a run in flight ahead of a new pass when that run is expected to
  finish before the new pass reaches the test lock. Each pickup or drive in
  flight that has yet to make its first run is placed at its launch plus its
  kind's measured time to validation, its remaining runs follow one another,
  and the lock's requests are served in arrival order. Passes launched
  together queue behind each other, and a run reaching the lock between the
  new pass's own runs counts against its later ones. A pass with no estimate
  (its kind's time to validation is still the default, its launch time does
  not read, that time has passed, or it has made a run already) and the runs
  admitted in the same tick are counted ahead. The gauge's reason, in the
  receipt and on the dashboard, names the runs served before the pass
  reaches the lock and the runs arriving after its first run that a later
  one waits behind, beside the runs ahead, which are whole runs still holding
  or waiting when the pass arrives, and its minutes are the pass's wait.

## [0.300.0] - 2026-11-21

### Added

- Pickup passes can wait for a pull request to merge or a tracker item to
  close. The dispatcher shows the dependency and resumes the pickup when
  it clears. A pull request that closes unmerged raises a need.
- Set a conditional pickup hold with `jig send … hold --until-merged` or
  `--until-closed`. Choosing a pickup's framed option to wait for a pull
  request to merge also places a hold.

## [0.299.0] - 2026-11-21

### Added

- The hub's storage: its tables, declared once with Drizzle and kept in
  partitions (one per repository, one per host, and one directory), and the
  one implementation of the storage port every adapter runs, over a
  synchronous SQLite database. Each change runs in one transaction with its
  statements prepared first, and the port gains an atomic batch of changes in
  one partition. The first tables hold the in-flight read row, so one unit at
  a time reads a target through, taken over 30 seconds after it was taken,
  and the job lease row, so two runs of one scheduled job never overlap.
  `drizzle-kit` generates the migrations from the schema; the hub has no
  command yet that opens the store.
- The hub's job helper and the trimming job's framework: a scheduled job runs
  its steps under a deadline and a lease that outlives it, storing its
  progress after each step, so a run that stops is resumed by the next one.
  The trimming job runs hourly and deletes, in chunks, the expired rows of
  each table that declares a retention rule. Only the in-flight reads have
  one so far; each later table declares its own as it arrives, by the
  periods [design/control-plane.md](design/control-plane.md#how-long-it-keeps-things)
  sets.
- The plugin vendors Drizzle (`drizzle-orm` 0.45.4, Apache License 2.0) under
  `plugin/shared/vendor/`, built from the pinned package and listed in
  `NOTICE`.
- The records registry gains the hub medium, whose kinds are its
  tables ([RECORDS.md](plugin/RECORDS.md#in-the-hub)).

### Fixed

- A follow-up of a merged pull request no longer waits on a person when a
  checkout the workspace runtime does not list still holds the merged
  branch and its commits are already in the squash merge. The idle check
  counts as unpushed only the commits whose change the remote's default
  branch lacks (by tree, by patch, or because merging the checkout into it
  would change nothing, with merge attributes and drivers neutralized or refused; the merge proof needs git 2.43), so such a checkout is detached, its
  local branch kept, and the follow-up's launch outcome names the checkout
  and the branch. A checkout that is still busy for its commits names them
  in its reason. On a host with git older than 2.43 a checkout whose commits only
  the merge proof can clear stays busy; the tree and patch checks work on any
  git. **Consumer action:** none.
- Drive rounds refresh dependencies before validating a base merge that
  changed a package manifest or lockfile. They use a frozen install and report
  its command and outcome, so an install failure is distinguishable from a
  validation failure.
- **Breaking:** The dispatcher no longer starts an item that has no priority, assigned or from the ready pool, which it used to place after every low-priority item. The line lists the item in its queue with the priority it lacks; once a person sets one, or the steward's `facet` record fills it for an assigned item, the next tick ranks and starts it. A repository that wants such items started anyway sets `dispatch.missing_priority: start` ([configuration](plugin/CONFIGURATION.md#dispatch)). **Consumer action:** advised at configuration. Give the items the dispatcher starts a priority, or set `dispatch.missing_priority: start` where the repository does not rank its items. **Detect:** `config:!dispatch.missing_priority`.
- A served batch no longer stops on a question about a member's priority. The dispatcher leaves an item with no priority out of the batches it forms, as `work-batch` already does, and a batch's pass leaves a member whose priority was cleared after the batch formed for its own pickup.
- The missing-priority hold is read again when a pickup launches and when a pending pickup is retried, so clearing an item's priority after planning no longer starts it. A Jira priority the configuration maps to none of Jig's is treated as ranked, not as missing, so list every priority the project uses under `issue_tracker.jira.priorities` to order its items. A pending batch pickup is checked for each member's priority too, and a batch that ends with no member claimed because priorities were cleared holds each member only until it changes.

## [0.298.0] - 2026-11-21

### Added

- `followup.ts deploy-run <run-id>` reads a workflow run a deploy arm waits
  for and says whether it will settle by itself: `finished`, `moving`, or
  `stuck` when the queue has waited on that holder past a bound (30 minutes, `--stuck-after`)
  and an older run of its workflow is still running while every run since
  ended cancelled, the sign of a held concurrency group; the reading names
  that holder. The follow-up records a stuck deploy as
  a step owed by a person and finishes its other arms, instead of waiting
  until the dispatcher hands the whole follow-up to a person.

### Fixed

- Drives stop promptly when the configured reviewer reports that it gave up
  on the current head. While a review is pending, the drive backs off its
  forge polls. After repeated reviewer failures on the same head, the
  dispatcher raises one need and waits for a review or a new head.
- A malformed optional reviewer-evidence field no longer makes an otherwise
  usable drive ledger unreadable during recovery.
- A requested drive restart stays queued while the dispatcher waits for capacity.
  Waiting requests get the next available slot ahead of automatic retries.
- A dispatched follow-up whose deploy arm stayed pending past
  `dispatch.followup_within` was raised for a person even when the deploy
  had since finished, because only release tags were read again. A pending
  arm that links to its deploy run
  (`https://github.com/<owner>/<repo>/actions/runs/<id>`) now has that run
  read again before a person is told: a run that finished, other than
  cancelled, runs the follow-up once more, and a pass naming a newer run
  starts a fresh window, as a newer release tag does.
- A drive whose review pass stops on an unreadable check-runs listing now records that stop as it records its own listing stop: the stop line names the pages the pass read (`pass reported CHECK_RUNS_UNREADABLE after <n> page(s) on round <r>; stopping`), and the handoff file and the ledger's stop event carry the class and the pages as a status probe stop. A page count in the pass's finish record that is not a whole number reads as unknown.
- `jig dispatch`: after a person answers **Release the claim** on a stalled
  pickup, the dispatcher releases it at the tick and the next launch is an
  ordinary fresh pickup. That launch is no longer handed the answer as an
  option to carry out, which could make it only re-confirm the release, end
  without claiming the item and raise the same card again.
- The ended-pickup card now says what holds the item: the named launch
  record ended and has not been released. It says the item is still assigned
  only when it is.
- A release answer an earlier version already kept for the next session is
  passed over, so that launch is an ordinary fresh pickup too.
- Conflict resolution keeps both sides' sequenced migrations when their numbers collide and checks the staged result for missing migrations and changes to the integration journal's applied entries.
- Configuration audit now rejects sequenced-migration settings that conflict resolution cannot read at runtime.
- An unfinished pull request conflict repair preserves pre-existing ignored files, clears new untracked files and reports unavailable inventory before cleanup.

## [0.297.0] - 2026-11-20

### Fixed

- A dispatched pickup whose push the repository's pre-push hook refused only
  because its wait for the host's test lock ran out no longer stops on a
  question for a person. The `do-item` skill tells that lock-wait timeout
  (the lock's own `could not acquire lock` message, no test having run) from
  a hook that ran and failed, and pushes again after a short, growing pause
  while it has time, never bypassing the hook. A dispatched pass that still
  cannot get through records `jig dispatch result <record> <token> waits --reason test-lock`;
  the dispatcher relaunches the pickup in its own tree to push and carry on,
  holding the relaunch while the host's validation capacity has no room,
  whether or not `load.enforce` is set. After three such waits in a row it
  raises one need for the steward or a person to find why the lock keeps
  running out.
- A converged drive retries when GitHub times out while verifying removal of the CI hold label. It keeps the removal record so the next read can verify the event and wait for full CI, then stops after the configured consecutive proof-read limit instead of retrying forever.
- CI hold release recovery now emits its retry marker once and refuses a proven ownership race before an unreadable confirmation can hide it.

## [0.296.0] - 2026-11-20

### Added

- `/jig:file-issue` hands a newly filed issue to the line when the filing
  names who takes it: `jig send pickup@<owner>/<name>#<KEY> assign` for the
  repository's factory identity, and the skill's `hand-off.ts` for a served
  person. Each writes the assignment only once the tracker's history records
  it, and the filing report says when the history confirmed it (`hand-off.ts`; the
  `jig send` route confirms the current assignee only and says so), or, when
  it was not, the command to run and the earliest time to run it. An issue already
  assigned is never changed. **Consumer action:** none.
- The dispatcher's `notify` stage works without Orca: a machine file can
  name notification channels under `notify.channels`, and a `webhook`
  channel posts each notification to an incoming webhook, an ntfy topic a
  phone subscribes to (`format: text`), a Slack channel (`slack`) or a
  Discord channel (`discord`). Each channel is sent once per cause, again
  after `dispatch.renotify_after`, and backs off in the failure ledger
  under `notice <channel> <key>` while its deliveries fail. The webhook's
  address is a credential: the machine file names the environment variable
  that holds it (`url_env`), and the address appears in no notification,
  receipt, log row or cost-ledger row
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
  A 429 holds the address in the host's budget record until its
  `Retry-After`, and every repository's notifications to it wait until
  then; a channel whose variable is unset is reported in each tick's
  receipt.
- A machine file with `runtime: process` now accepts `notify` among a
  repository's stages once it names a channel under `notify.channels`; the
  process runtime writes no Orca card. On `runtime: orca` a named channel is
  sent through beside the card, and with none named nothing changes.

### Fixed

- On Linear, an issue assigned within three minutes of its creation was
  never started: Linear leaves changes made in an issue's first three
  minutes out of its history, so the dispatcher found no assignment and
  refused the item on every tick. `jig send … assign` now waits until that
  window has passed before writing, and for an item already assigned to the
  factory identity whose history shows no assignment it refuses with the
  remedy (unassign it, then send again) instead of the bare "already
  assigned". The served-queue documentation and the operator skill say the
  same. **Consumer action:** advised at instructions. A runbook that assigns
  a Linear item to the factory identity or a served person right after
  filing it should wait three minutes, or unassign and assign it again
  after them.

## [0.295.0] - 2026-11-20

### Fixed

- The dispatcher's validation-capacity gauge (`load.validation`) no longer
  holds every pickup and drive on an idle test lock. Its wait window is now
  the wait a pass's test stage gives the lock: `LOCK_TIMEOUT` from the
  environment a pass is launched with (for a process launch, retained only where
  `process.env_keep` names it; an Orca launch is given the dispatcher's `LOCK_TIMEOUT`, and its lock root (made absolute) and name, always), or the test stage's hour
  when it is unset, rather than the bare lock's one-minute default. A pass's
  own runs, made one after another, no longer count as waiting behind each
  other, so a pass always fits a lock with nothing ahead of it. The runs
  still to come from passes in flight still count ahead of a new pass. The
  gauge's reason, in the receipt and on the dashboard, names the wait window
  and where it came from, and says when a window shorter than one run
  admits a pass only while a slot is free for its first run. A `LOCK_TIMEOUT` the lock
  refuses holds the pass, with the reason, rather than counting as an hour. The same environment
  places the lock's holders and waiters. A refused `LOCK_TIMEOUT` takes
  precedence over the lock's reading: the pass is held with the reason, and
  the refusal shows in the gauge's fill.
- A parked drive's review thread is now read with its pull request's
  repository named, by the dispatcher's tick and by `jig ask`. On a host
  where the GitHub account is chosen by the repository a call addresses, the
  read used to run as the default login and was answered `not-found` for a
  repository owned by another account, so every timer tick exited 1 for as long
  as such a drive stayed parked, and a person's answer to its park was never
  read.
- A parked drive's review thread that the forge answers `not-found`, such as
  one the credential cannot see, no longer fails the repository's turn or the
  tick. The item's row in the report still carries the class, the failure
  ledger counts nothing and nobody is told. Any other `not-found` read of one
  item, such as a base branch that is gone, and a `not-found` of a repository's
  own record, still fail the turn.
- The dispatcher backs off an account when the vendor refuses its sign-in,
  shows one sign-in request for the account, and lets another available
  account retry the work. Repeated startup failures also trigger account
  backoff so a recurring problem stops consuming new work.

## [0.294.0] - 2026-11-20

### Added

- A dispatcher tick's receipt records what started it (`startedBy`): `timer`, `wake` for Jig's wake waiter, `command` for the `jig` command, or the name another launcher sets in the new `JIG_STARTED_BY` variable ([CONFIGURATION.md](plugin/CONFIGURATION.md#environment-variables)). The launcher passes it to the dispatcher's job.
- `jig doctor` checks the dispatcher's tracker credential (`dispatch:tracker-credential`): it fails when ticks of the last 24 hours ran with no Linear key, naming each repository, how many ticks and which callers had no key, and what to set, and warns instead once the newest tick since read the repository with a credential. `jig doctor` checks may now warn (`WARN`), which does not fail the run.

### Fixed

- A process with no Linear key whose `linear` client is not logged in (or not installed) now learns it at its first call and asks Linear nothing more: every call fails as `unauthorized` with "no Linear key configured" and the variables it looked for. A dispatcher tick in that state names the missing key once on its receipt (`noCredential`) and its log instead of on every read, card and account; the issue preflight probes and holds no account for that tracker; no repository's turn fails for it; each repository the tracker serves keeps its tracker part of the line (its item cards and needs) from the last reading that had a credential, marked with that reading's time and the reason (`trackerKept`); and, when nothing else failed, the tick exits 9, the `unauthorized` class's status, with its own failure-ledger row told at once and naming the missing key, so a person hears of it. Calls through a client whose credential is not known yet go out one at a time, so concurrent reads ask it once, and the process asks again after five minutes. A tick whose client was logged in again part-way marks that incident `recovered` on its receipt, and it no longer sets the exit or keeps the line's tracker part, only when no repository's reading was cut before the login returned: a later login does not repair a reading already cut, so that tick still exits 9 and keeps the previous tracker part of those repositories alone, until a later tick reads them with a credential. A repository read before the credential was lost keeps its fresh reading. A caller waiting for the first call stops at one call's deadline and leaves no listener behind.
- `jig budget` no longer shows calls made with no credential as spending of a credential that keeps failing: they are kept under no credential, with no requests, and listed apart under "no Linear key configured" with their callers (`noCredential` in `--json`). A logged-in `linear` client's calls are labelled as the client's own login (`credentialLabel`) rather than a bare hash.

## [0.293.0] - 2026-11-20

### Added

- A drive end state, `CHECK_RUNS_UNREADABLE` (exit `25`), for a listing that still runs into a deadline or the page bound. Its reason, the drive's closing report and the stop recorded in the drive ledger name the pages read. `jig dispatch` re-drives it once per head commit and reports a second such stop on the same head to a person as a systematic read failure. A program that reads `drive-status.ts` or `drive.ts` exits sees the new code where it saw `1` for this failure.

### Changed

- With `JIG_FORGE_BUDGET=off`, a fresh check-runs listing or a fallback whole read is paged by `gh` itself, under the whole-read bound (four times `GH_CALL_TIMEOUT`) and no page bound, while a listing read through the cache still goes a page at a time; the configuration reference and the drive-pr README now say so. A listing past the page bound is read once, not asked again.

### Fixed

- Preserve check-run listing recovery when a review-pass wrapper does not return the finisher's exit status. **Consumer action:** none.
- A drive no longer stops on a pull request whose head has many check runs. Each page of the head's check-runs listing now has its own `GH_CALL_TIMEOUT`, and the whole listing has four times that, at most 100 pages. Before, every page shared one deadline, so a long listing read as unreadable and the drive exited `1`.

## [0.292.0] - 2026-11-20

### Added

- The hub's portable core (`plugin/hub/core/`): the ports through which
  the hub reaches its platform (storage, serving, scheduling, outbound calls
  and observability), each method returning an `Outcome`, and `runUnit`, the
  one defect boundary around a unit of work, which hands every port call the
  unit's deadline and its single `AbortSignal`. Nothing serves yet: the
  storage and scheduling implementations and the process adapter follow.
- `jig hub` is a command; for now it prints its help.
- A GitHub transport over `fetch` (`plugin/shared/outbound/github-fetch.ts`),
  beside the `gh` transport the dispatcher and the skills keep using. It
  follows the outbound calls' obligations: it asks the shared budget, bounds
  each call by its deadline, records what it cost, fails as one of the closed
  failure classes, and charges nothing for a conditional request answered
  "not modified". Nothing calls it yet.
- The cost ledger records which repository a call was for, in a table beside
  the hourly rows, so rows written before this release read unchanged.
  `jig budget` shows the spend by repository (`--json` adds a `repositories`
  array); spend that names no repository is grouped as `(no repository)`.

### Changed

- The outbound library's portable parts (the failure classes, retry,
  paging, the conditional request and the budget's arithmetic) are split from
  the parts that open the machine's budget database or run `gh`. The
  library's callers are unchanged and behave as before.
- `jig dispatch` now says why it refuses a Linear issue whose history holds no
  assignment: Linear omits property changes made in an issue's first three
  minutes, so the refusal names that window and says to wait until the issue is
  older than that, then unassign it and assign it again to start a pickup.

### Fixed

- The dispatcher's validation forecast (`load.validation`) no longer holds every pickup on an idle host. Runs at once is now the most runs that held the test lock together, which is what its admission allowed, instead of the holders counted only while a run waited. Runs per pass is now the median over finished passes, those that made no run included and never under one, measured per repository once it has three finished passes; a repository with no measure of its own, such as one whose lock records no samples, is charged every repository's median. **Consumer action:** none.
- A dispatched pickup stopped by a fault of its host rather than of its
  work (its result could not be written, the question it stopped on
  reports space or inodes run out or a file system or state directory that
  cannot be written, or its closing report gives the cause `environment`
  and it asked nothing else) no longer waits on a person. While the host's
  health check fails, the item is held with the fault named; once it
  passes, the tick relaunches the pickup in its own tree to resume the
  work, or picks the item up afresh when the pass never claimed it. A restart that stops on a host fault again raises
  one need for the steward or a person to diagnose, never a second restart.
- Waiting drives list pull request comments for takeover checks once a
  minute after a complete round-boundary read, reducing GitHub quota use.
  An unread listing is retried at the next checkpoint. Claim checks before
  dispatching a pass and writing the ledger still read fresh.

## [0.291.2] - 2026-11-20

### Fixed

- A waiting pull request status probe backs off when the pull request stays
  unchanged or the shared GitHub GraphQL balance is low. It pauses before
  spending the last of the balance, leaving room for the dispatcher and for
  review rounds, and still respects its wait deadline.

## [0.291.1] - 2026-11-20

### Fixed

- A pickup the host would hold no longer spends tracker reads. Before it reads the item from the tracker again, the dispatcher now checks whether any account has a free slot for it and, under `load.enforce`, whether the host's load holds it. A pickup that either check holds sends no request. A line held for many ticks no longer uses up the dispatcher's share of a Linear credential's request window. A pickup that passes both checks still reads the item, its relations and its assignment just before it starts. The Linear adapter now looks up the served person's user once for each repository's tracker in a tick, instead of once per candidate. **Consumer action:** none.

## [0.291.0] - 2026-11-20

### Added

- `jig dispatch attach <record>` follows a run on the process runtime: it
  prints the run's worktree, account, stage and how long it has run, then
  shows the run's output as it is written, until the run ends. Interrupting
  it leaves the run going.
- `jig dispatch attach <record> --take-over` takes such a run over: it holds
  the run's pull request or item in your name, as `jig send hold` does, so
  the dispatcher starts nothing on it; stops the run (a drive through
  `drives.ts --stop`, so its ledger reads stopped); records its end as
  yours (`by: person`), which frees the account's slot; and prints the
  command that resumes the Claude Code or Codex session in the worktree
  under the same account. Run again after an interruption, it finishes the
  take-over. Release the hold with `jig send <address> release` when you
  are done. Runs on Orca are refused: their tab already shows them.
  A drive taken over has a person's stop on its ledger, so releasing the
  hold does not re-arm it: restart the drive yourself. Taking over a drive
  or a follow-up needs the repository's dispatch hold label; where the
  labels are off, the hold is refused and the run is left going.

### Fixed

- `/jig:resolve-conflicts` no longer loses its concluding commit in a
  repository whose git hooks run longer than two minutes. Its commits, its
  merge and `git rebase --continue` run the repository's hooks under an
  hour's deadline instead of the command wrapper's 120 seconds, and Step 7
  now says how to finish from a command killed at its deadline (exit `124`):
  what it leaves, and the retry under a longer deadline that still ends a
  hook that hangs. `/jig:fix-ci`'s commit and the merge drive-pr prints for
  a conflicting base get the same deadline.
- Bound the test fixture registry when a registration is written and retire
  proven-dead registrations in bounded pages. A scheduled collector that can
  only report an over-limit store now fails with a receipt that gives the
  reason.
- Report fixture registry usage and free inodes in `jig doctor gc` and
  surface storage pressure as a host need in the dispatch dashboard.

## [0.290.0] - 2026-11-20

### Added

- The [epic closure sweep](plugin/skills/do-item/README.md#the-epic-closure-sweep)
  proposes closure for delivered scope, identifies unfinished work for the
  backlog, and records a person's reply as the waiver. It checks the plan
  and moves outstanding checks before closing an accepted epic.
  **Consumer action:** advised at configuration. To transfer person-only
  checks at epic closure, set `issue_tracker.person_checks` to the key of
  a standing open issue.

### Fixed

- `jig dispatch`: a person's hold on an epic nested inside another epic now stops the work under it even when the hold arrives after the tick read its holds. Before, the check made just before a pickup launches looked only at the item and its outermost epic, so a leaf under a held nested epic could still start, alone or in a batch. The served queue, its batches and the pickup's launch record now carry every epic above the item, and that last check refuses the launch when any of them is held. Launch records written by an earlier release are still read, and checked against the one epic they name.

## [0.289.0] - 2026-11-20

### Changed

- **Breaking:** The dispatcher orders ready pickups by overlap with work in flight and how long each pickup has waited. A free slot can take overlapping work. The retired `dispatch.epic_width` key is ignored and the dispatch receipt points to `dispatch.overlap`. **Consumer action:** advised at configuration, instructions. Remove `dispatch.epic_width` and update runbooks that use it. To require one child at a time, use execution plan dependency edges or a serialized area. Configure `dispatch.overlap` to tune shared-file admission. **Detect:** `config:dispatch.epic_width`.
- The advice to set an epic width of 1 is obsolete. **Consumer action:** retracts 0.244.0#b4855f8e.

## [0.288.2] - 2026-11-20

### Fixed

- `jig dispatch` counts every live driver on the host against the slots of
  the account its passes bill, whoever started it. A drive a pickup armed
  keeps the pickup's slot once the pickup ends instead of freeing it, and a
  drive a person or a repair session started or took over by hand holds a
  slot too, so admission no longer launches past `max_per_account` while
  such drivers run. A driver whose process is gone frees its slot on the
  next tick. `jig dispatch line --json` lists these drivers in
  `line.drivers`, with the account whose slot each holds and how it was
  started.

## [0.288.1] - 2026-11-20

### Fixed

- When a drive stops on an exit from its status probe, the driver log, handoff and drive ledger keep the probe's state and reason. Dispatch and `jig ask` can show what happened, and an indeterminate probe that reports a read failure or rate limit is classified accordingly.
- Fresh status evaluations clear an earlier failure classification, and an unreadable draft-skip comment is reported as a read failure. **Consumer action:** none.
- Dispatch overlap reports charge a match between different areas only when their globs can match a common path. Areas that share a directory but match different file extensions no longer add an overlap cost.

## [0.288.0] - 2026-11-20

### Added

- Dispatch receipts show when work already in flight would exhaust the host's test-lock capacity. The validation gauge learns from lock releases, reserves room for a drive pass, and follows the host's existing load enforcement setting.

## [0.287.2] - 2026-11-20

### Fixed

- Drives keep their cross-clone lease during the CI watch after writing the converged label. If the final ledger write fails, recovery can publish the same exit once the drive has released its lock.
- Drives retain a stopped-driver recovery record when the state-label configuration cannot be read, and retry the projection once it is available.

## [0.287.1] - 2026-11-20

### Changed

- The dispatch dashboard shows parked decisions on the face of Needs you cards. Open a card for the remaining options and use the check panel to confirm a guarded copy.

## [0.287.0] - 2026-11-20

### Added

- Select `runtime: process` in the machine dispatch file to run headless
  passes in Git worktrees without Orca on Linux and macOS. Jig launches each run through the
  host's service manager with an allowlisted environment and starts the
  pickup's first drive through the dispatcher.

### Fixed

- The plugin's instructions for adding a skill now say where a suite is listed: a POSIX-only suite in `POSIX_ONLY_SUITES`, a long-running one with `validation.separateSuite` in the change-area catalog.

## [0.286.4] - 2026-11-20

### Fixed

- `jig dispatch` no longer raises a stalled-pickup need for a claimed item
  whose open pull request's drive is parked on a person's question, stopped
  for a re-arm or a re-drive, or undecided for a tick while the forge
  computes its mergeability: the item is reported as carried by the pull
  request, with the drive's state, and the drive's own need is the only one a
  person sees. An item a pull request merged within the last day links is
  not raised as stalled either; its follow-up settles it.
- The dispatch retirement checks tolerate a busy CI runner while continuing to
  reject a worktree with uncommitted local content.
- A dispatched follow-up whose release arm stays pending past
  `dispatch.followup_within` no longer goes to a person while the release it
  waits for is minutes away. The window starts again when a pass names a
  newer release tag than the one it started on (up to three windows after
  the first pending pass), and before the follow-up is raised the tick reads
  the release tags its arm names once more, within 15 minutes of the pass's
  end: when they all exist, it runs the follow-up again instead. An arm
  still pending at that read is raised once, naming it, as before, and an
  arm a run already went past its window on is not read again.
- drive-pr: a required check whose workflow never runs on the pull request's
  head (an event or path filter excludes it, or the workflow failed to start)
  no longer keeps the drive waiting on `CI_HOLD_WAIT` until it stalls. Once no
  workflow run on the head is still to finish, 15 minutes have passed since
  the head's push and 5 since its last workflow run finished, `ci-hold.ts
  ensure` parks `missing-required-run` for a
  person, naming each such check and the workflow whose job reports it
  (`unknown` when the head's workflow files name none, or several), and the
  drive stops `HITL_PARKED`. A check whose run is queued or in progress still
  waits. A round whose own commits change `.github/workflows/` pushes without
  the hold, so a repair it carries can start the check.
- drive-pr: a stall whose passes all ended `finish-round.ts` on the same state
  names that state and its reason in the stop and its closing report, and
  takes its cause from it (`environment` for `CI_HOLD_WAIT`) instead of
  `unknown`.
- A launch record of this machine whose process nobody can show running,
  and that holds a drive past 30 minutes, is now raised to a person
  whatever the drive's class. Before, the hold of a finished, silent,
  refused or parked drive, or of a merged pull request, stayed silent
  while it kept a launch slot of its account taken. The need says the
  hold keeps the account's slot and that `jig dispatch clear` frees it,
  and `jig ask` names the hold instead of answering `waitsOn: none`. A
  merged pull request's hold counts from its merge, and a running drive's
  from the launch. A drive whose driver may still run (a running, silent
  or unread ledger) is raised only once every process of the record is
  proved gone (for every record that holds the drive, not only the
  newest), so a failed process read never raises a working drive; the
  hold is raised whether or not a launch is planned for the drive, and
  `jig ask` names a stranded launch ahead of a CI-hold diagnosis and
  never reads a ledger that did not read as an unarmed drive. The
  tick sees a merged pull request through the follow-up stage's listing,
  so it raises that hold where follow-ups are configured.

## [0.286.3] - 2026-11-20

### Fixed

- A drive's pass no longer reads its prompt as a request to arm or watch the
  drive. The pass command of each agent tool (Claude Code's
  `claude -p "/jig:drive-pr --bots-only <PR> …"` and Codex's
  `codex exec "Use the jig:drive-pr skill: …"`) now goes on, after the
  skill's invocation, to say it is one round of the drive already running on
  that pull request, that a drive the `drives.ts` listing marks `self` is its own driver, and
  that it must finish the round: commit, merge the base when told, push,
  reply or park, and name what it could not do. drive-pr's `SKILL.md` states
  the same role and duties in its first section, before the arm procedure.
  A Codex pass that settled its role from the opening words used to arm a
  second drive, stand down for its own driver or leave its edits unpushed,
  and the drive stopped as stalled (exit 14). Drives already running keep
  their old pass command until they are next armed.
  **Consumer action:** none.

## [0.286.2] - 2026-11-20

### Fixed

- Use `jig send` with `hold` or `release` at a pickup address to keep an item
  out of dispatch without changing its tracker state or assignee. The hold
  works without a tracker label, and the line shows who placed it and when.

## [0.286.1] - 2026-11-20

### Fixed

- drive-pr no longer re-runs a CI job that ran past its time limit (`timeout-minutes`) and then parks it as cancelled CI, recommending another re-run that stops at the same limit. The forge reports such a job as cancelled, so drive-pr now reads the annotation the runner leaves on its check run. A job the runner stopped at its limit is a timed-out job. drive-pr repairs it as a failing check, from the same CI-repair budget, and tells the repair pass the job, its limit and how long it ran. A cancellation it cannot attribute to a time limit keeps the cancelled-CI recovery. **Consumer action:** none.

## [0.286.0] - 2026-11-19

### Added

- Use `jig send … withdraw-rearm` to withdraw a pending rearm request.

### Changed

- **Breaking:** A rearm label without a stop-bound request expires. **Consumer action:** required at instructions. Replace steps that apply the rearm label directly with the rearm command in Jig Send. Re-send older pending requests that still need to run. **Detect:** `text:jig:rearm`.

### Fixed

- The dispatcher binds each rearm request to a particular drive stop and retires it when that stop is superseded or the pull request closes. A missing or reused worktree, or a request waiting beyond 30 minutes, raises a need.
- On a host whose `gh` picks its account by the repository's owner (a
  wrapper first on `PATH`, for a host that works for two forge accounts),
  the GitHub tracker read a private repository of the second owner as
  `NOT_FOUND`, so that repository's tracker record failed on every dispatcher
  tick. Each `gh api graphql` run of the GitHub tracker and the GitHub
  reflection store now names the repository its request is about in
  `GH_REPO`: the one its variables name, else the tracker's or the store's
  own repository.
  The dispatcher's merge-facts read and its count of a pull request's
  unresolved review threads name theirs too. The HTTPS transport
  (`JIG_GITHUB_GRAPHQL_URL`) is unchanged.

## [0.285.1] - 2026-11-19

### Fixed

- A woken dispatcher tick (from `jig send` or the change probe) now runs with
  the command and credential the timer's tick runs with. On systemd the wake
  waiter reads the installed unit as systemd runs it, its drop-ins applied, so
  a drop-in that replaces `ExecStart=` with a wrapper that resolves a tracker
  key gives the woken tick the same key. A drop-in the waiter cannot
  reproduce (an environment file, a credential, a command run first, a
  variable in the command) starts no tick: the waiter's log says why, and the
  request waits for the timer's next tick.
- The timer's sweep (`jig dispatch --apply` over the machine file's
  repositories) waits up to two minutes for a repository a woken tick holds,
  and reads it in the same tick, instead of leaving it out of the sweep on
  every run while wake-ups keep arriving.

## [0.285.0] - 2026-11-19

### Added

- **Serialized areas hold pickups.** The dispatcher no longer starts a
  pickup whose footprint reaches a serialized area of the change-area
  catalog while an open pull request, a pickup in flight or a pickup it
  plans ahead touches the area. The pickup is reported among the serialized
  holds as `held: serialized behind #N in <area>`, in the run's report and
  the dashboard's queue, and becomes eligible again when that work ends,
  subject to its other holds and the available capacity.
  A footprint that is unknown cannot rule an area out, on either side: such
  a pickup waits while any serialized area is occupied (`, footprint
unknown`), and such work occupies every serialized area (`, #N's
footprint unknown`) until its footprint is recorded or it ends. Every open
  pull request counts, a draft or a quiet one included, so a stale pull
  request in a serialized area holds new work there until it is closed.
- An account in the dispatcher's machine file (`~/.jig/dispatch.yaml`) can serve only some of the stages that launch a session: `stages: [pickup, followup]` under the account keeps re-arms, takeovers, re-drives and steward passes off it, while the other accounts take them by their weights and turns. Left out, an account serves every stage, so existing files behave as before. A takeover of a silent driver whose account no longer serves `rearm` starts on a free slot of an account that does. When no account serves a stage, its launches wait and say so. The receipt and the dashboard's account view show each account's stages when they are narrowed, and `jig dispatch` without `--apply` lists the accounts each planned launch could use. An unknown stage, a stage written twice, an empty list, or `notify` or `steer` is refused when the file loads. See `accounts[].stages` in the configuration reference.

### Changed

- In a run where the configured catalog or the open pull requests do not
  read, including a run whose budget skips the catalog read, no pickup is
  started: each is reported as `whether it reaches a serialized area cannot
be told this tick` and waits for the next run, as the drives already did;
  no pending pickup launch is replayed either.
  This holds whether or not the catalog marks an area `serialize: true`,
  since a run that did not read it cannot tell.

### Fixed

- A drive whose forge reads met the credential's spent rate limit no longer ends `INDETERMINATE` (exit `1`) for a person to read and re-arm. The attach and the status probe read the limit's reset from the outbound layer: a reset within `DRIVE_PR_RATE_LIMIT_WAIT` seconds (30 minutes by default) is waited for, sending nothing before it, and the drive goes on; one further off stops it with the new state [`FORGE_RATE_LIMITED`](plugin/protocol/drive-exits.md) (exit `24`), whose report and closing report name the reset, cause `environment`, the line as the owner of the next step. `jig dispatch` re-drives that stop after the reset its stop recorded, without a person, and `jig ask` names the state and the reset.

## [0.284.1] - 2026-11-19

### Fixed

- `jig ask` reports the local driver lock even if the CI-hold diagnosis times out. `jig send rearm` checks that lock without running the diagnosis and surfaces an unreadable lock as a dispatcher need. **Consumer action:** none.

## [0.284.0] - 2026-11-19

### Changed

- The Codex `sol` alias (the strategic tier) now names `gpt-6.2-sol` instead of `gpt-6.1-sol`. Routing, the drive-pr pass model and the dispatcher pick it up without configuration; a configuration that pins `gpt-6.1-sol` by its full name keeps that model.
- The dispatch dashboard's Running view shows every load gauge against its
  own line, with nothing to open. The headline names the load factor and the
  gauge that binds ("Load 150%, processors binds"), with one sentence saying
  the figure is the fullest gauge against its own line, not a sum. Under it
  each gauge has a row: its icon and name, a bar from 0 to 150% with its line
  marked at 100%, its percent, and what it read with its line. A gauge past
  its line turns the fill past the line to the alarm colour and shows an
  "over its line" warning, the gauge that binds is bold with a "binds" tag,
  and a gauge the host could not read shows an empty dashed bar and why. The
  launches the load held or would have held and each kind's memory
  reservation sit under the gauges in one fold titled with its count ("Would
  have held 2 launches · reservations"). On a phone what a gauge read moves
  under its bar.

### Fixed

- A drive that a dispatched session arms in an Orca terminal tab now knows it was dispatched. The tab's command carries the session's launch as `JIG_DISPATCHED_FROM`, and the driver hands it to every pass, so a repository's gate command can treat those passes as dispatched (Jig's own does, under `gates.dispatch_fast`). Before, the tab's login shell lost `JIG_LAUNCH`, and those passes ran the full gates. What a pass reports as its launch in round reports, closing reports and `jig send`'s refusals is still `JIG_LAUNCH`. A drive armed outside any dispatched session carries no launch record and keeps the full gates.

## [0.283.2] - 2026-11-19

### Fixed

- The dispatch dashboard shows one stale-read banner for repositories with the same refusal cause. It lists when each repository was last read, shows the latest known reset, and keeps individual failure details available on demand.

## [0.283.1] - 2026-11-19

### Fixed

- The dispatch dashboard's What needs you no longer pushes its cards out of
  view with one sentence per card a person's answer hid: those notes
  fold into one muted line, such as `6 cards hidden by answers · show`, that
  opens to the notes and closes again. Each act's group heading now reads as
  a heading with the group's count (`Decide · 3`) instead of repeating the
  act pill its first card opens with.

## [0.283.0] - 2026-11-19

### Added

- The dispatcher weighs each pickup it plans against the work in flight and
  says why one waits, without changing what it starts. Every open pull
  request counts by its changed files, and every pickup with no pull request
  yet by its footprint record, read through the tracker at most 20 items a
  tick. Each pickup gets its overlap cost (the conflict resolution rounds it
  is expected to bring), its tier and the overlap bound. A pickup that waits
  says so in the tick's receipt and report, on the dashboard's queue and in
  `jig ask pickup@…`: `waits on overlap: …` or
  `waits on the overlap bound: …`, with each pull request or pickup it waits
  on. A pickup whose footprint is unknown, or derived from its area labels
  alone, carries a `footprint unknown: …` note whether it waits or not. A
  file that keeps work over the bound in 3 ticks of a day gets a proposal to
  serialize it with `history.ts --propose-serialize`.
- `dispatch.overlap` in `.config/jig.yaml`, read from the default branch:
  `max_per_file`, `patience`, `file_rate`, `area_rate`, `unknown_cost`,
  `ignore`, `quiet_after` and `bound_patience`. An unknown key under it is
  refused, as the `dispatch` section refuses one, which stops the
  repository's dispatch until it is fixed.
- The state database gains `overlap_waits` and `overlap_hotspots`. They
  record how long each pickup has waited on overlap and how often a file
  kept work over the bound.
- The audit's configuration check validates the `dispatch.overlap` keys; its
  schema gains a `number` type for the rates, a fraction between bounds.

## [0.282.1] - 2026-11-19

### Added

- The [Jig Protocol](plugin/protocol/README.md) index says what happens to a chapter's earlier version: when a chapter's version is raised, the site withdraws the previous version's data file and schema addresses on its next deploy, without a redirect; the release notes mark the change breaking and say what a reader must change, and a reader that needs the old version keeps its own copy from the plugin release or the release's tag. No chapter has been raised past version 1. **Consumer action:** none.

## [0.282.0] - 2026-11-19

### Fixed

- Untagged releases of one repository that share a remedy now reach a person
  as one need instead of one card per version. The need lists every version,
  `jig ask --waiting` counts it once, and one answer on the tracker item it
  names covers them all. A version leaves the list when it gets its tag, and
  the need goes with the last one. Releases whose one re-run of the failed
  gates was requested form their own need, and any such release is offered
  only **Investigate** and **Tag it by hand**. Each release keeps its own
  record and tracker item.

## [0.281.0] - 2026-11-19

### Added

- The dispatch dashboard's Queue view can be filtered by repository, source, kind and group, each with its counts, and regrouped by repository or source, with the dispatcher's order one tap away. "Starts next" always leads, and a long "Will not start" group starts folded with its reasons counted in the heading. On a phone the groups fold the same way and repository stays the only filter.

### Changed

- [`followup`](plugin/skills/followup/README.md)'s preview of an open pull
  request now lists first the provisional decisions a drive took at the
  `wide` autonomy level, from the drive's report or its ledger, so the
  person merging reads the calls they may still reverse; a list with an
  unread part says so rather than passing for complete.

### Fixed

- The dispatcher shows a batch pickup's question on the item it concerns, or
  once for the batch when no member is named. A question clears when the
  relevant item moves on. **Consumer action:** none.
- `drive-pr`: one failed forge read in the cancelled-run recovery (the head's
  check runs, its workflow runs, or the pull request and its CI hold) no
  longer ends the drive with exit `1`. A timeout, a server error or a lost
  connection is read once more, and the recovery goes on when that answers.
  A read that still fails, or meets a rate limit, stops the drive with
  `NOT_SETTLED` (exit `4`), which `jig dispatch` re-arms, and the drive's log
  names the read and its failure class. When that read was the check just
  before a re-run, the head's one automatic re-run is given back, so the
  re-armed drive requests it instead of parking on a re-run that never left.
  A failure waiting cannot clear (a refused credential, an answer that does
  not read) is not retried and is not re-armed. The same holds when the drive
  loses the pull request between the claim and a request: the runs never sent
  go back to the next owner, and a run left unrequested by a partial send is
  requested while the runs already sent are still pending.
- GitHub calls: `gh`'s `error connecting to <host>` message now counts as no
  answer from the forge (`unreachable`), which waiting can clear, instead of a
  request the forge refused.

## [0.280.0] - 2026-11-19

### Added

- The dispatcher relaunches a stalled pickup once in its own tree to push
  and record its work. A claimed item idle past `dispatch.stalled_after`
  whose latest headless pickup left unpushed commits or uncommitted edits in
  its tree, or recorded no result, is started again in that same workspace,
  never a fresh one, with a fixed prompt to commit and push the work and
  record the pickup's result, making no second claim. It happens once per
  item and head: a second stall at the same head, a tree no open workspace
  on the host holds, or a batch's pickup is still raised to a person. A pass
  whose result the host could not write takes the same relaunch once the
  host's health check passes, instead of asking a person to settle or
  release the item. `dispatch.stalled_relaunch` in `.config/jig.yaml` is
  `finish-once` by default; `never` turns it off.
- Every dispatched pickup's prompt, and `do-item`'s dispatched-pass rules,
  now tell the pass to push its branch and record its result before it
  ends, whatever ends it.

### Fixed

- A drive held by a launch whose process nobody can show running no longer reads as waiting on nothing. `jig ask` names the hold, why its process is unknown and how long it has held the drive, and past 30 minutes the dispatcher raises a need for it, where a person can clear this machine's launch record once every process of it has been judged and none runs.

## [0.279.3] - 2026-11-19

### Fixed

- `jig dispatch` no longer reads every parked review thread on every tick.
  Each tick now asks whether the pull request's review comments changed, a
  request that costs no rate limit while they have not, and reads a parked
  thread again when they did, or once its last reading is an hour old. A
  reading is reused only when it was taken at least 2 minutes after the
  comments last changed and holds every comment the listing shows for its
  thread, so the first ticks after a change, and after a pull request is first
  seen, still read its threads. An answer on a thread is still seen by the
  next tick.
- A page size shrunk after the forge ran out of time now recovers after 5
  minutes rather than an hour. Each further shrink within two hours doubles
  that wait, up to the hour, so a forge that keeps timing out still gets small
  pages.

## [0.279.2] - 2026-11-18

### Fixed

- `jig dispatch`: one item a served person's queue could not read (an epic
  whose children did not read, an item no assigner was found for, a child
  read that failed) no longer turns off the watch on every claimed item of
  the repository. The claimed items the queue did read are still watched: a
  started pickup that stopped on a question raises its need, so it shows in
  `jig ask --waiting` and `jig send pickup@<repo>#<item> answer …` reaches
  it; a stall is reported; the idle clock runs. The same holds for a tick
  whose merge proof did not read. While the queue is read only in part, an
  ended pickup's record is released only when an item it claimed is back in
  the dispatch states, and the record of an item it never claimed is kept,
  since an item the read left out may still be wanted; the one exception is an
  ended batch that claimed some members and has no question, whose unclaimed
  siblings are released as before. A ready pool that was not read counts as
  a partial read too. Where a served queue's items in progress were not read at all (the
  queue failed, or the tracker's rate limit stopped it), the claimed items
  stay unknown and the tick says so in a row of its own, naming the person
  and what goes unchecked: stalls, double claims and the questions of
  started pickups.

## [0.279.1] - 2026-11-18

### Fixed

- `jig dispatch` read every issue an epic's execution plan names one request
  at a time when it re-checked a pickup just before launching it, and again
  when the claim checked it: about 40 requests for each pickup under a long
  plan, repeated for every pickup that waited on the workspace budget. That
  check now reads the plan's issues, and each parent's own row, together:
  on GitHub one `TrackerDispatchIssues` request for up to 20 issues, on
  Linear the batched pool read. It still reads them fresh, with nothing kept
  from the tick. A batch that names an issue the credential cannot see is
  read one issue at a time; a batch refused for the rate limit or left
  without an answer fails the check with that failure, as a single read did.

## [0.279.0] - 2026-11-18

### Added

- [M12's mappings](modules/M12-parallel-agent-ergonomics/mappings.md) map T3 Code as a workspace runtime: a `t3.json` script with `runOnWorktreeCreate` runs the worktree create hook once it is imported into the project's actions, and a wrapper runs the remove hook, since T3 Code has no point before a worktree is removed. A dated assessment says what T3 Code offers Jig's tooling and when Jig would add a launcher provider or a dispatcher session runtime for it.
- The audit's `M12/worktree-hooks-wired` criterion recognises T3 Code: a tracked `t3.json` whose worktree-create script runs the create hook, with a documented step that imports it, counts as wired creation, and removal counts as wired only when the repository tracks how the remove hook is reached and documents the project's automatic worktree cleanup as off. **Consumer action:** none.

## [0.278.1] - 2026-11-18

### Fixed

- A dispatched drive or headless pass now records how it ended even when the
  host upgrades Jig during the stage to a release whose state database
  refuses older readers. The tick logs the launch by its real exit instead of
  "its wrapper is gone without an exit". If the wrapper still cannot record
  the exit, it says the stage ran and exits with the stage's own code instead
  of reporting that nothing was started.
- The dispatcher no longer counts a pickup or follow-up that ended normally
  while waiting (a follow-up whose release or deployment is still pending), or
  that stopped on a decision for a person, as a failure. The outcome log
  records these as `arm pending` and `parked for a person`; a parked run names
  who answers it and what they must do; and the dashboard, the recurring
  classes and the steward stop counting them as failures.
- A follow-up outcome now preserves the question from its framed decision,
  including when that decision is recorded after the outcome row, so retained
  outcomes still show what needs a person's answer after their launch records
  expire.
- The dispatch dashboard says a repository the dispatcher paused for its
  GitHub quota in one short line: what paused it, when it resumes and how old
  the data shown is, with the full detail on expanding the card. A repository
  lookup held by a rate limit no longer reads as the forge not knowing which
  repository it is.

## [0.278.0] - 2026-11-18

### Added

- The dispatch dashboard offers shareable filters with matching counts and folding act headings on Needs you. On a phone, shared filters still apply and can be cleared.

## [0.277.3] - 2026-11-18

### Fixed

- A dispatched pickup or steward pass whose Claude Code session stops at
  startup on a usage-limit notice now walls its account, as a follow-up's
  already did; before, the pickup was logged as died, the account stayed
  admitted, and the item waited for a person to release it. The wall lifts
  at the reset the notice states, in both its time-of-day form
  (`resets 3:20am (Europe/Amsterdam)`) and its dated weekly form
  (`resets Nov 13, 11am (Europe/Amsterdam)`), and `dispatch.wall_backoff`
  applies only when that reset cannot be read. A pickup stopped this way is
  picked up again on another account, or on its own once the wall lifts,
  with no person asked. A pickup or steward pass that stops at startup with
  no usage notice now backs its account off for `dispatch.wall_backoff`, as
  a follow-up's already did. **Consumer action:** none.

## [0.277.2] - 2026-11-18

### Changed

- The sessions Jig's dispatcher starts on Jig itself run fast checks and
  targeted tests locally, leaving the full suites to required CI. **Consumer action:** none.

### Fixed

- `jig gc` collects finished Orca workspaces on a machine with more than 200
  of them. It read Orca's workspace registry without asking for more than
  Orca's default page of 200 rows, took the cut page for an incomplete
  registry and marked every Orca workspace unverified, so none was ever
  removed. It now requests up to 5,000 rows and continues to refuse
  collection when Orca reports that either registry response is truncated.

## [0.277.1] - 2026-11-18

### Changed

- Dispatch reads open pull requests' checks, threads and heads every tick.
  Between full repository reads it revalidates comments when it needs them,
  so unchanged comment pages use no GitHub primary rate-limit points.

## [0.277.0] - 2026-11-18

### Added

- A card shows the work it is linked to after its identity, from the
  line's links: the issues a pull request closes, or the open pull requests
  that close an issue, up to two and then "+N more". Its popover and the
  opened card list them all, or say "none found" or "not known for this
  read". **Consumer action:** none.

### Changed

- The dispatch dashboard's cards open and close from one place: a chevron
  in a fixed column at each card's left, the same on every view, History's
  rows and the tick strip included, or a tap anywhere on the card that is
  not a link, a button or a field. Enter and `o` open the focused card; a
  text selection or a scroll over a card leaves it as it is. The load
  breakdown, the accounts list, the repositories list and Help's folds open
  from the same column. **Consumer action:** none.
- A pull request and an issue are drawn the same way wherever a card names
  them: an icon that opens a popover (title, kind and product, standing,
  repository, linked work and one link out), the number or key as its link,
  and a Copy. A pull request's icon now shows only its standing on the
  forge; where the dispatcher holds it stays with the card's status mark and
  stage chip. **Consumer action:** none.
- The dashboard names each repository's tracker by its product (GitHub
  Issues, Linear, Jira) from the repository's configured adapter, and says
  "issues" where the line does not say; cards no longer repeat "Open the
  pull request" or "Open in the tracker" links their identity already
  gives. **Consumer action:** none.
- The dispatcher's own sentences that the dashboard and `jig dispatch`
  show (holds, waits, refusals and probe answers) name the issue service
  by its product, or say "the issue service" or "issues", instead of
  "tracker". **Consumer action:** none.

## [0.276.0] - 2026-11-18

### Fixed

- `jig dispatch` no longer asks a person about a claimed item as a stalled
  pickup while an open pull request of its repository carries it: one the
  line links to the item (its branch names the item's key, its description
  closes it, or the forge says it closes it), not from a fork, whose drive
  is live or has converged and waits for its merge. The tick reports the
  item as carried by that pull request, with its link and the drive's state,
  and the line the dashboard reads lists it under `carried`, whether or not the
  repository names a `pr_open` state; an item already in `pr_open`, or with a
  move to `pr_open` still to make, keeps its existing handling and is not
  listed as carried. A pull request with no drive or a
  stopped one still leaves the stalled need, which now names it; where the
  open pull requests or the drive did not read, the need says what could not
  be told.
- A drive that stops `CONVERGED` no longer leaves a pull request labelled
  `converged` while its own label write blocked CI. In a repository whose
  workflows run on label events, adding `converged` and removing `driving`
  starts runs on the head the drive just verified; those runs could cancel
  each other or fail a flaky test, and no drive was left to notice. The drive
  now watches that head's CI after the write, while it still holds the pull
  request: it re-runs a cancellation the write caused through the
  cancelled-run recovery, re-runs a failure in a run a label write started
  once, and when CI is still not green, or has not settled within
  `DRIVE_PR_CONVERGED_CI_MINUTES` (30 minutes by default, `0` turns the watch
  off), it parks `converged-ci` with the runs it saw, stops with
  `HITL_PARKED` and labels the pull request `parked`.

## [0.275.1] - 2026-11-18

### Fixed

- A person who shares a forge login or tracker user with their host's
  dispatcher can now answer its stopped-drive, follow-up and pickup cards with
  `jig send`. The dispatcher still ignores its own identity's comments, except
  one carrying the record `jig send` writes for that identity, the decision's
  key and current digest and the option chosen. `jig send` to a tracker item no
  longer refuses on the host that owns the repository: the comment carries that
  record. An answer typed by hand under the shared identity is still not read;
  on a tracker item the card says why.

## [0.275.0] - 2026-11-18

### Added

- `/jig:orchestrate` keeps each topic's record in an orchestration notebook,
  `~/.jig/orchestrate/<topic>/` (under `JIG_HOME` when set), outside every
  repository and the same for Claude Code and Codex: `state.md`, the current
  state with the decisions waiting on you and the acts owed, rewritten whole
  at each change, and `journal/<date>.md`, an append-only log of decisions
  and their reasons. A session started with `/jig:orchestrate <topic>` resumes
  from the state alone, and a handover hands the successor just the topic.

## [0.274.2] - 2026-11-18

### Fixed

- `jig send` names why it could not read the login it would write as: a
  spent allowance with the time it resets, a refused credential, or no
  answer from the forge or the tracker, and that nothing was sent. The
  refusal saying the forge or tracker named no login now appears only when
  it answered without one. `--as` is checked as before.

## [0.274.1] - 2026-11-18

### Fixed

- `jig dispatch` no longer stops a fixed batch on a question about a `medium` member. The most expensive batchable size is picked up on its own and the smaller items go on as the batch; with fewer than two left, each is its own pickup. A member whose size changes after the tick is left out by the batch's pass, through the proposal's new `--fixed` option. A person running `/jig:work-batch` is still asked for the verdict.

## [0.274.0] - 2026-11-18

### Added

- A shared workspace opener gives Orca and plain git worktrees the same branch and create-hook rules. Process worktrees carry owner records under shared collection admission; `jig gc` finds their runs root and collects them only after their launches and recorded processes have ended, preserving every existing Git and local-content check.
- Each field in a [Jig Protocol](plugin/protocol/README.md) data file now
  states `comparedAs`, what a stable chapter promises about its content within
  one version: `exact`, `prose` (may be reworded), `names` (a comma-separated
  list that may gain a name and never loses one) or `carriers` (what carries a
  value, each with `always` or `sometimes`). Rewording a command's `given`,
  adding a skill to its `runBy` or adding a new kind of mailbox line keeps the
  chapter's version.

## [0.273.1] - 2026-11-18

### Changed

- The dispatcher takes a follow-up's tick outcomes, and the state label each one ends with, from the follow-up marker's table (`plugin/shared/records/followup-values.ts`) instead of restating them, and a test holds the state database's outcome check to that table: an outcome added there fails the type check and the test rather than the tick's write.

### Fixed

- A dispatcher tick whose deadline passed while it read a repository's pull requests no longer starts a base branch's head read, a driver presence check or the forge login read after it: the forge's reading is cut as `unreachable`, and the receipt and locks are settled as before.
- Dispatched drives record Claude Code repair session IDs and Codex review
  and repair session IDs from startup output, so the corresponding
  transcripts can be found after a drive stops.

## [0.273.0] - 2026-11-18

### Added

- The session runtime interface has `endRun`: a tick with `--apply` asks
  the runtime, once for each run that ended, to end what a wrapper that died
  before closing its tab left. On Orca that closes the run's
  recorded tab while nothing runs in it; the dispatch report lists what it
  closed (`end run`), and a tab it leaves is `jig gc`'s `orca-terminals`
  kind's to collect. A run tab now records the launch record it runs; a tab
  recorded by an earlier release names none and is left to `jig gc`.

### Changed

- A run the dispatcher launches in an Orca terminal tab now closes its tab
  however it ended: a park, a failure, a deadline and a usage-limit stop
  close it too, since the run's closing report, or the cause recorded for
  it, keeps what the tab showed, and a drive's output stays in its driver
  log. A terminal someone typed a command into still stays open. A drive you
  arm in a tab yourself keeps its tab after a park or a failure, as before.

### Fixed

- A blocked release gets one decision per version in the dispatcher.
  Follow-ups record the owed tag and finish their remaining work. The release
  station refreshes its integration branch before locating the releasing
  commit, and cancels the bounded release-history inspection when the tick
  ends.

## [0.272.0] - 2026-11-18

### Added

- `resolve-conflicts`' `history.ts --rates` prints, for each path, how many
  merged pull requests of the range changed it and how many of those met a
  conflict before they merged (`merge-conflict-rates/v1` JSON). It reads the
  merged pull requests from the forge in one bounded listing, which
  `--cohort-cache` keeps for the next run, and leaves out a pull request
  whose conflicts it could not observe. `--out` writes the rates whole or not
  at all: a listing that fails or reaches its bound keeps the file already
  there, and the run exits 3.
- The dispatcher refreshes those rates for each repository it starts
  pickups in, at most once a day and one repository per tick, after its act phase and under a deadline,
  in `~/.local/state/jig/dispatch/conflict-rates/`. A refresh that fails,
  reads an incomplete listing or runs past its deadline keeps the previous
  rates and says why in the tick's error output. Nothing reads the rates to
  order work yet.

### Fixed

- The dispatcher's code and tests type-check and lint again: the forge
  read a time bound cuts short states once that its open pull requests
  were not listed. **Consumer action:** none.

## [0.271.1] - 2026-11-18

### Changed

- The dispatcher groups comment reads for pull requests with outstanding launch
  claims outside the open and merged listings. When the grouped answer is
  incomplete, the dispatcher reads the affected pull request's comments on
  their own. It still checks the forge before it writes a claim or launches work.

### Fixed

- A dispatch tick whose time bound ends its forge read now records that
  the open pull requests were not listed, as every other failed forge
  read does. **Consumer action:** none.
- A dispatch tick whose forge read the deadline cut short records its open
  pull-request listing as unread, so serialization treats the repository's
  changed files as unavailable for that tick.

## [0.271.0] - 2026-11-18

### Added

- Dispatch reads changed files for every open pull request, reuses comparisons
  whose head and base are unchanged, and reports the age of earlier results
  when a fresh read must wait.

### Changed

- The dispatcher's tick reads the forge and the tracker through one
  [world view](GLOSSARY.md): which repository a checkout is and its
  configuration on the default branch, the open pull requests with their
  drive ledgers, the merges with their follow-up markers, and the tracker's
  queues. A program that runs a tick in process can supply its own view, or
  wrap the direct one; `jig dispatch` and its scheduled job read through the
  direct view, which makes exactly the reads the tick made before, so
  nothing changes in what a tick reads, plans, launches or reports. Every
  fact the view returns carries its [freshness class](GLOSSARY.md):
  active (at most 10 minutes stale) for an open pull request whose drive
  runs or is armed, background (at most 75 minutes) for everything else. A
  fact a write depends on, such as a launch's fresh read of its pull
  request or a claim's read-back, is never served by the view: it is still
  read on the forge or the tracker at use. **Consumer action:** none.
- The observe phase keeps the [machine view](GLOSSARY.md) apart from the
  world view: it no longer writes the drives this host's launch records
  settle (a re-drive already made, a takeover already tried) into the
  forge's own read, but keeps them in a list of their own, which every
  later stage plans from. The plan, the labels, the line and the receipt
  read the same drives as before. **Consumer action:** none.

## [0.270.1] - 2026-11-17

### Fixed

- Dispatch releases an execution plan's merge conflict edge when the predecessor's linked pull request has merged into the integration branch and changed a declared conflict file. Direct merge evidence works before follow-up activation; unreadable evidence or a later open predecessor pull request keeps the edge held with a reason.

## [0.270.0] - 2026-11-17

### Added

- A host can let the declared priorities decide which pickups start first.
  With `priorities.enforce: true` in the machine file, the owner host's
  ranking places every pickup the tick plans to start, and each of a
  repository's starts the host's capacity allows goes to the next in its
  order: Urgent issues, then High bugs, then the weighted lanes by weight
  and the peripheral floor, then the unallocated work. Repositories still
  take their turns as before. Capacity stays the host's: the load factor, each
  account's free slots and walls and `max_per_account` still say how many
  start. A pickup that cannot start now passes its start to the next, and a
  lane out of rotation (weight 0, or a weights file that fails closed)
  starts nothing and its pickups are listed as quiet (`lane-paused`). The tick report names, for each start, the lane and
  objective it is charged to and why. The setting is off by default, and
  with it off nothing the dispatcher starts changes; a host turns it on
  after reading the ranking's reports
  ([CONFIGURATION.md § The machine's dispatch file](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
  **Consumer action:** none.

### Fixed

- The priorities shortlist ranks only the pickups the tick plans to start. A
  pickup a running session or launch record holds, or one waiting on a
  person, is listed as excluded with why, and no longer takes a place, and
  a lane's share, from the work that can start.
- `drive-pr`: after a person answers the `cancelled-ci` park with "Re-run
  safely", the drive no longer parks again on cancelled runs it never re-ran.
  The recovery now records the runs it re-runs and judges those: it waits
  while their new attempts are queued or running, for up to ten minutes for
  an attempt to appear (it was one minute), and parks only when a re-run run
  shows no new attempt or result, naming those runs and what it saw of each.
  A cancelled run of the same workflow that existed when the re-run was
  requested, such as one a label event started and the workflow's
  concurrency group cancelled, is answered by the re-run's result. A run
  cancelled after the request, or of a workflow the request did not cover,
  is re-run once on its own, and a later answer re-runs only what is still
  without a result. A re-run requested by an earlier plugin version recorded
  no runs, so it is still judged the old way once, with the longer window.

## [0.269.0] - 2026-11-17

### Added

- The cost ledger counts, per operation and caller, how many requests GitHub answered `304 Not Modified`, and `jig budget` shows the count beside each total, so a route's unchanged re-reads show apart from its other requests ([configuration reference](plugin/CONFIGURATION.md#outbound-cost-reports)). **Consumer action:** none.

### Changed

- A drive pass re-reads a pull request's REST resources (its issue comments, reviews, review comments, check runs, commit statuses and workflow runs) only when they changed. Within one evaluation, every part of the pass that asks for the same resource shares one reading; across evaluations, each page is asked again with the ETag of its last reading, so an unchanged pull request is answered `304 Not Modified`, which GitHub's primary REST limit does not count. Cached responses are owner-only and expire after 7 days. A page added after the last one is still seen, and a failed or unreadable answer falls back to reading the resource whole. Reads that authorize a write, a thread resolve, a CI-green proof or an announcement still read GitHub whole each time. **Consumer action:** none.

## [0.268.0] - 2026-11-17

### Added

- Declared priorities, reported only. A repository can state its objectives
  in `.config/priorities.yaml` (format `priorities/v1`: each objective's
  class, purpose, end state, owner, the epics or labels it covers and an
  optional share), checked by a schema that refuses unknown fields,
  duplicate ids, empty selectors, negative values and shares above one. A
  host sets how the weighted lanes share starts in its own
  `$JIG_HOME/weights.local.yaml` (`lanes:`; defaults `core` 50, `tactical`
  25, `peripheral` 10, `bug-other` 15), read again on every tick and failing
  closed for what it cannot read. Both files are optional
  ([CONFIGURATION.md § Priorities](plugin/CONFIGURATION.md#priorities)).
  **Consumer action:** none.
- The dispatcher ranks a shortlist from the record, the weights and a
  tracker snapshot with a pure, reproducible ranker: Urgent issues first,
  then High bugs, then the weighted lanes by fair allocation, with the
  peripheral lane's floor carried across a week boundary. An epic's rank
  reaches its children, and a disagreement between an epic's position and an
  issue's own Priority is reported, never edited. The tick report and
  `jig dispatch` show the shortlist, each lane's share and the floor owed
  beside what was actually started. What the dispatcher starts does not
  change.
- Each successful pickup claim records one allocation charge with its lane,
  its owner and the weights read; the first tick of a week records the
  completed week's counters and the next week's opening debt. Both are new
  tables in the dispatcher's state database, listed in
  [plugin/RECORDS.md](plugin/RECORDS.md).
- The `priorities` skill validates a priorities record and the weights file,
  prepares a record change as a pull request plan or a weights change as a
  local diff, shows how the dispatcher's shortlist would move, and asks
  `work-batch`'s eligibility mode which issues may be batched. It never
  starts work or edits a tracker's Priority.

## [0.267.1] - 2026-11-17

### Fixed

- A drive no longer parks `cancelled-ci` on the cancellations its own re-arm causes. Flipping the drive's state labels starts the workflows that listen for label events, and under a concurrency group with `cancel-in-progress` those runs cancel each other, and any run in flight on the head (a person's re-run of the parked run included), within seconds. Cancelled-run recovery now re-runs a cancellation a label write caused outside the head's once-per-head re-run, once per run attempt and claimed durably before the request, and waits for its result. Such a cancellation is a first attempt created within 30 seconds after a label other than the CI hold's was added or removed, or a run of its workflow whose latest attempt was still in flight when it arrived. A label-caused re-run still cancelled a minute after its request, or one that may not be replayed under the CI hold, counts against the head's budget as before.

## [0.267.0] - 2026-11-17

### Added

- The Jig Protocol has a provisional chapter on needs and structured
  answers
  ([plugin/protocol/needs-and-answers.md](plugin/protocol/needs-and-answers.md)):
  every field of the decision record (`parked-decision/v1`) a park, a
  dispatched session's result or the dispatcher's tick frames for a person,
  the `answer <key>:` and `note <key>:` lines an answer is written in, the
  forms `approve` and `choose <option>`, how an answer's text is normalized
  before it is compared, the limits on an answer, a digest and a decision,
  the act a need asks of a person and the act of each decision class Jig
  knows, and the keys and options of the dispatcher's own framings. Its data
  file, `plugin/protocol/data/needs-and-answers.json`, and the decision
  record's JSON Schema, `plugin/protocol/schemas/parked-decision.json`,
  carry them for a dashboard, a workspace app's panel or any program that
  shows a decision and writes an answer. The decision record's stored
  reader now checks a record against the same description the schema is
  generated from, and reads every record it read before.
  **Consumer action:** none.
- The Jig Protocol has a provisional chapter on steward records
  ([plugin/protocol/steward-records.md](plugin/protocol/steward-records.md)):
  the closed records a steward pass submits for the dispatcher's next tick
  to check and apply. It gives each kind (`rearm`, `resume`, `need`,
  `facet`, `order` and `cause`) with what the tick does with it, every
  field of each kind with its type, the causes a run's record may name, the
  bounds a submission is held to, and what a reader does with a record it
  does not know. Its data file, `plugin/protocol/data/steward-records.json`,
  and a JSON Schema per kind and for a whole submission (`steward-rearm.json`
  to `steward-cause.json` and `steward-submission.json` under
  `plugin/protocol/schemas/`) carry them for a program that submits records
  for a steward pass or reads the ones a host keeps. The steward's reader now
  checks each record against the same description the schemas are generated
  from, and reads every record it read before, except a `facet` record whose
  facet is given as a list (`["type"]`) rather than its name, which the tick
  could never apply.
  **Consumer action:** none.

### Changed

- With the chapters on needs and structured answers and on steward records,
  every chapter of the [Protocol design](design/protocol.md) is built, so
  the Protocol leaves the roadmap. Its open follow-ups are backlog issues
  [#1155](https://github.com/jig-harness/jig/issues/1155),
  [#1176](https://github.com/jig-harness/jig/issues/1176) and
  [#1250](https://github.com/jig-harness/jig/issues/1250).
  **Consumer action:** none.

### Fixed

- A dispatch tick no longer reads every waiting item of a GitHub tracker again
  when nothing about it changed. Who assigned an item is kept until the item's
  update time moves; whether that person can write is asked once per person
  and kept for 15 minutes, instead of once per item; an item's dependency
  links (blocked by, blocking), an epic's description and an issue's parent
  come with the queue read the tick already makes, instead of one issue read
  and one comment read per item at every full reading. A launch still asks the
  tracker again who made the assignment and whether they can write.
- A pull request's comments that the tick lists beyond its repository query
  are read page by page with conditional requests, each page revalidated
  against the copy an earlier tick kept: a page GitHub answers
  `304 Not Modified` costs no rate limit, and the tick report and `jig budget`
  record it as a request that cost nothing. The pages are kept in their own
  `comment-pages/` directory under `JIG_GH_CACHE_DIR` (up to 1,024 entries),
  and an entry a `304` reuses counts as used, so neither these pages nor
  `drive-pr`'s cached answers push the other out.

## [0.266.0] - 2026-11-17

### Added

- The dispatcher reads host-local account launch weights from
  `$JIG_HOME/weights.local.yaml` every tick. Set an account's weight to 0
  to pause new launches, or use relative weights to divide launches among
  eligible accounts. Receipts and the dashboard show configured and effective
  weights; a broken accounts section closes admission with a visible reason.

## [0.265.0] - 2026-11-17

### Added

- Pickups, scouts and issue filing record an item's predicted footprint.
  `do-item` writes the paths its change will touch after it reads the code
  and before it delegates; its scout form gains a footprint scout that
  records them without claiming the item; and `file-issue` records them when
  it files from a diff or from paths the person named, never from a
  description alone. The new `write-footprint.ts` adds the catalog areas the
  paths' files match and the base commit the prediction read, and a failed
  write never stops the work.

## [0.264.0] - 2026-11-17

### Added

- A dispatched follow-up whose pass finds an arm still pending (a release
  run still going, a deploy not started) records
  `jig dispatch result <record> <token> waits --until <time> --reason pending --arm <name>`.
  The dispatcher holds it until that time and starts it again, as it does a
  rate limit's wait, but never reports it as a rate limit and does not count
  it toward the rate limit's three waits in a row. A pass that still finds
  the arm pending once `dispatch.followup_within` has passed since the first
  pass that found it so is notified as a failed follow-up naming the arm.
  `--reason` absent is `rate-limit`, so existing callers keep their meaning.
  The follow-up pass's prompt says how to record it, and the `followup`
  skill's `settle` ends a dispatched run with a pending arm that way, the
  arm named.
- `dispatch.followup_command` defaults to `/jig:followup`, the plugin's
  follow-up skill, on a host whose machine file lists `followup` among the
  repository's `stages`. The stage stays opt-in per host: where it is off, a
  repository that names no command has no follow-ups, and its merged pull
  requests are not read for them.

## [0.263.1] - 2026-11-17

### Fixed

- A dispatcher tick that could not identify a repository, or read its
  dispatch section (the forge read was refused, for example while a rate
  limit held it), no longer drops that
  repository's needs, queue, sessions and Ready cards from the line. The
  line keeps what the tick that last read the repository found, and its
  entry names that tick beside the newest refusal; before, a tick that
  refused every repository wrote a line with no needs at all. Ticks that
  write out of order leave the newest attempt's refusal in place.
- `jig ask --waiting` says when the line it answers from is incomplete: the
  text lists each repository whose newest read was refused, why, and when
  its part was read (or that it never was), and `--json` carries the same
  list as `incomplete`, so an empty `waiting` from an incomplete line no
  longer reads as "nothing waits on a person". The operator skill's waiting
  card relays it as a **Not read** line.
- The dashboard's answer says "Nothing needs a person in what was read" and
  names the repositories not read, rather than "Nothing needs a person",
  when a repository's newest read was refused; its banner for an old part
  gives the refusal as the reason. The tick strip marks a tick that could
  read none of the repositories it reported on as **read nothing**, and one
  that could not read some with how many were refused.

## [0.263.0] - 2026-11-17

### Removed

- **Breaking:** `do-item` and `drive-pr` no longer rename the Orca or Herdr workspace they run in as the work moves from implementing to driving to ready. A workspace keeps the name it was created with, or the one a person gives it; where the work stands shows on the Orca board card, the workspace's comment, the pull request and the dispatch dashboard. The `workspace_name` section (`template`, `statuses`) has no effect: a file that still sets it loads as before, and the audit's configuration check notes it once. The `workspace-name.ts` script is gone. **Consumer action:** advised at configuration, instructions. Remove `workspace_name` from `.config/jig.yaml`, and any runbook step that expects a renamed workspace. **Detect:** `config:workspace_name`, `text:workspace-name.ts`.

### Fixed

- Dispatcher epic width limits now cover factory assignments and every parent of nested work. Factory epics start eligible children through an explicit inherited claim, while directly assigned children share the same width reservations as inherited work.

## [0.262.1] - 2026-11-17

### Fixed

- `jig gc`'s launch guard admission now names the repository whose
  collection took it and the worktree incarnation it was taken on (version 2
  of the `orca-guard-admission` record; version 1 still reads). Another
  repository that declares a common worktree root no longer releases a claim
  from a list of Orca's worktrees that cannot hold the worktree, and a
  worktree made again at a claimed path no longer inherits the old claim's
  block on agent launches: each run lists such a claim with
  `details.claim: superseded` and collecting it releases the claim. A gone
  claim another repository wrote, or one written by an earlier release,
  which names no repository, is reported unverified instead of being
  released. An earlier release of `jig gc` running on the same machine
  keeps a version 2 admission as one it cannot read.

## [0.262.0] - 2026-11-17

### Added

- A tracker footprint record and interface for predicted repository paths
  and change areas, with trusted comment selection on GitHub, Linear and
  Jira. Bounded, governed reads reuse unchanged predictions, batch comment
  requests where supported and retain an aged reading when a tracker does
  not answer.

## [0.261.1] - 2026-11-17

### Fixed

- drive-pr: answering the `cancelled-ci` park with "Re-run safely" (or
  approving it) now does what the option says. Once the head's automatic
  re-run is spent, the re-arm that consumes the answer grants that head one
  more re-run: the drive repeats the head and CI-hold checks, requests
  the re-run and waits for its replacement, instead of parking the same
  question again within a minute. The grant is for the head the park names,
  waits for a claim still inside the replacement window, is also made when
  the unpark's own write landed before an error, and an answer carrying a
  note is left to the pass. A park after a granted re-run says that
  re-run was spent. **Consumer action:** none.
- drive-pr: a cancelled check is no longer passed over when a later run of
  the same workflow reported it only under its matrix's expanded names
  (`tests (1/2)` for `tests`) and any of them has no result (skipped, say), judged within each
  replacing run.
  Such a run has not run the job, so the cancelled check stays unknown and the cancelled-run
  recovery re-runs it or parks; a later run whose every leg ran to a result
  still replaces it. **Consumer action:** none.

## [0.261.0] - 2026-11-17

### Added

- A repository adds its own arms to the [followup](plugin/skills/followup/README.md) skill with `followup.arms` in `.config/jig.yaml`: for each, the change areas it applies to and what settles it, as an instructions file read from the integration branch (never the pull request's tree), a read-only check command that reads the merge facts and prints a verdict, or a skill from the repository, the user's home or another plugin. Repository arms are listed with the core arms, settled under the same rules (a run still cannot end while one has no verdict) and act only within the fixed authority table. A check command runs from a copy of the integration branch's files, only where `followup.authority.read-only-checks` leaves it to the follow-up, without the tracker and forge tokens, within 60 seconds (`JIG_FOLLOWUP_CHECK_TIMEOUT_SEC`) and 64 KiB of output, and one that runs past its limit, fails or prints no verdict is recorded unread, never not owed. The field is documented in [CONFIGURATION.md](plugin/CONFIGURATION.md#followup), and the check command's contract in the [repository commands chapter](plugin/protocol/repo-commands.md).

## [0.260.1] - 2026-11-17

### Fixed

- A machine whose `gh` picks the GitHub account per repository from the
  stored logins (a wrapper that chooses the account by the repository a
  command addresses) no longer refuses every repository's GitHub calls when
  one account's rate limit is spent. The stored login's quota owner is now
  asked and kept per repository a call addresses (`-R`, a
  positional repository URL, `repos/<owner>/<repo>` route, `GH_REPO`, else
  the working directory's `gh repo set-default` or `origin` remote), with `GH_REPO` set for the question: one `GET /user` a
  day for each repository. A rate-limit refusal that names another user
  than the cached owner holds that user's allowance and makes the owner be
  asked again, and a call refused before sending names the account whose
  allowance is spent, as in `(the allowance of GitHub account alice)`.

## [0.260.0] - 2026-11-17

### Added

- The Jig Protocol has a provisional chapter on forge claims
  ([plugin/protocol/forge-claims.md](plugin/protocol/forge-claims.md)):
  the takeover claim a driver posts to take a drive over from another
  clone, the launch claim a dispatching host posts for each launch of a
  drive and writes its end onto, and the announcement that a head is safe
  to merge. It gives each claim's markers, version and key, every field of
  its record with its type and which claims carry it, the actions a launch
  takes and the states its end is in, and what a reader does with a claim
  that does not read. Its data file, `plugin/protocol/data/forge-claims.json`,
  and a JSON Schema per claim (`drive-takeover-claim.json`,
  `dispatch-launch-claim.json`, `drive-merge-ready.json` under
  `plugin/protocol/schemas/`) carry them for a program that reads who
  launched a drive, how the launch ended, or whether a head was announced.
  The three readers now check a claim against the same description the
  schemas are generated from, and read every claim they read before, except a takeover claim whose generation is above 9007199254740991, which no ledger reaches.
  **Consumer action:** none.

### Fixed

- `jig send <address> answer <key>` to a pickup's decision on a Linear or
  Jira item no longer posts an answer the dispatcher will never read. A
  send from the host that owns the repository is refused: its tick reads
  the item with the same tracker credential and never counts that user's
  comments. The refusal says to answer as another tracker user or give the
  dispatcher a tracker user of its own. From another host the writer is
  still checked against the factory identity (`dispatch.identity`); where
  the repository names none, or the machine cannot tell whether it owns the
  repository, the answer posts with a notice that the tick may not read it.
- When the only answers on such an item are by the dispatcher's own tracker
  user, the tick now reads the decision as unread and says why, and
  `jig ask pickup@…` shows that reason instead of a plain wait.

## [0.259.0] - 2026-11-16

### Added

- The [followup](plugin/skills/followup/README.md) skill (`/jig:followup`) runs the post-merge stage in any repository: after a merge it settles each class of obligation the merge can leave (the tracker item and epic, deferred review findings, out-of-tree steps, the release and its tags, temporary scaffolding and live drivers, live verification, the next step, and the workspace card in Orca) with one verdict and its evidence, carries out what its fixed authority table allows and files the rest; on an open pull request it previews what the merge will owe. Its script keeps the protocol the dispatcher expects: the claim checked before every outside write, and no run ended while an arm has no verdict. Name it in `dispatch.followup_command` to have the dispatcher start it after each merge.
- The configuration fields `followup.off` (core arms a repository does not run) and `followup.authority` (acts moved to a stricter level; a looser one is refused), documented in [CONFIGURATION.md](plugin/CONFIGURATION.md#followup).

### Fixed

- Native dispatcher queue preloading no longer lends its expired facet-read deadline to later issue reads in the same tick. Shared lazy reads keep the tick's deadline, while each caller retains its own cancellation and incomplete readings remain nonauthoritative.

## [0.258.0] - 2026-11-16

### Added

- A pickup's or a follow-up's run that ends without a closing report, and whose end its wrapper cannot explain, now has the end of its transcript copied to `~/.local/state/jig/dispatch/runs/<record>/` (at most 2 MiB, credentials redacted, readable only by you), found by the session id Claude Code was given or the one a Codex pass printed. The dashboard's run line and `jig ask`'s `last.run` name the copy's path. The copy is removed seven days after the steward records the run's cause, and at the latest after `receipts_days`; Jig keeps no copy of a reported run's transcript and never deletes the vendor's files. See [plugin/README.md](plugin/README.md#the-closing-report).
- The steward's digest lists those runs with an excerpt of each copy (the run's last assistant turns and the tool errors after its last success, as evidence), and the steward submits a new `cause` record for each: a cause from its closed list and a summary of what the run had got to. The next tick writes it onto the run's outcome row as its closing report, `by: steward`, redacted as a pass's report is. It writes no tracker state and starts no pass. See [the steward](plugin/skills/steward/README.md).
- When a pass leaves no report, its wrapper records what it saw as the report, `by: wrapper`: a pass that could not start (`startup`, or `usage-limit` on the vendor's notice), one it stopped at its deadline (`deadline`), and every steward pass, with the cause it saw, else `unknown`.

## [0.257.0] - 2026-11-16

The dispatch dashboard shows how many pull requests are ready to merge outside its own window.

### Added

- The dashboard puts the count its Merge tab carries in the browser tab's title (`(3) Dispatch`) and on its icon, and, in an installed app, on the app's icon where the browser has an app badge for it (desktop Chrome may provide one; Android does not support this API). The count clears when nothing is ready. It updates only while the page is open: its last badge can remain after closing, but cannot update until the page opens again; a notice that reaches a closed app needs web push, which the dashboard does not ship.

## [0.256.7] - 2026-11-16

### Fixed

- Jira: with a facet such as size kept in a custom field, an issue whose type
  has no context for that field (an Epic, a Bug or a Sub-task, where the field
  belongs to one work issue type) could not be read at all: `get_issue.ts`
  answered `read-failed`, so do-item could not read an item's parent epic and
  did not delegate the item. Jira leaves such a field out of the issue, and
  the issue now reads as having no value in it. The error that remains, for
  an issue read without asking for the field, names the field.

## [0.256.6] - 2026-11-16

### Fixed

- Keep tracker failures visible when the dispatcher reads claimed items, assignment authors and ready-pool evidence: temporary failures wait below the notification threshold, refused credentials are reported immediately, and a definite missing assignment remains an ordinary answer. **Consumer action:** none.

## [0.256.5] - 2026-11-16

### Changed

- `jig gc`'s tests now cover the worktree `HEAD.lock` it keeps while Orca's
  removal is unsettled. Two cases are new: a collection that takes over an
  ended run's lock and gets Orca's still-deleting answer again, and a step
  that throws after such a takeover. In both, the lock and the launch guard
  claim stay. The collector's behaviour does not change.
- The plugin's guides and skills link to the stable Jig Protocol chapters
  for shared contracts. Contract values needed within a skill's step remain
  beside the action and are checked against the code by the Protocol gate.

## [0.256.4] - 2026-11-16

### Fixed

- GitHub dispatch reads missing issues in bounded batches and reuses unchanged assigned queues between scheduled full refreshes, reducing repeated requests. An incomplete change probe refreshes the queue; failed reads retain their age and still require fresh checks before a pickup starts.
- `jig gc` now holds a worktree Orca manages to the commit and branch its final proof saw, and holds the worktree's `HEAD.lock` from the last comparison through `orca worktree rm`. A commit made on a detached head after the proof keeps the worktree, and one tried while Orca removes it fails with git's "cannot lock ref" error; before, either was lost with the worktree. While Orca's answer leaves the removal unsettled the lock stays in place, and the next collection takes it over; a `HEAD.lock` no ended gc run left keeps the worktree before its remove hook runs. A repository that keeps its refs in reftable now keeps its Orca worktrees, as it already kept an agent tool's. [plugin/gc/README.md](plugin/gc/README.md#worktrees-orca-manages) says what the collector guarantees.
- `jig gc` no longer reads Orca's answer that it is still deleting a worktree as a removal or a refusal: the launch guard claim stays until a later collection settles it.

## [0.256.3] - 2026-11-16

### Fixed

- Steward submissions reserve their database write before reading, so a
  concurrent dispatcher or session write cannot invalidate the submission's
  snapshot and reject its records.

## [0.256.2] - 2026-11-16

### Fixed

- `jig upgrade` reports a scoped Claude Code install as left behind when the
  update command succeeds but its record still differs from the user version.
  An incomplete scoped refresh now exits nonzero while preserving the report
  of the user install and installed jobs that succeeded.

## [0.256.1] - 2026-11-16

### Changed

- A label taxonomy may list a type in a group's `not_required_on`, so a
  repository that keeps its epics as an issue type (`issue_tracker.labels.epic_types`)
  lifts the size requirement on the type itself, with no `epic` flag beside it.
  The lint's message for an unknown id now says "neither a flag nor a type".

### Fixed

- Served pickups on Linear and Jira wait for delayed assignment history before standing down. A stand-down distinguishes a race from an unverifiable assignment, removes the pickup's lone assignment on timeout without conflict evidence, and asks for reconciliation when partial race history cannot establish whom to restore. **Consumer action:** none.
- Assignment verification now preserves a complete tracker history's ordering for tied timestamps and rechecks ownership inside cleanup operations, preserving a different owner that check observes. The tracker cannot prevent a change between that read and its mutation. **Consumer action:** none.

## [0.256.0] - 2026-11-16

### Added

- `orchestrate` now hands a long coordination over to a fresh session before
  its context fills. At a natural pause it suggests the handover to the
  person; once they agree it brings the durable record up to date (state,
  dated decisions, what waits on the person, owed acts, cautions and a first
  act for the successor). It then starts the successor in the surface the
  person works in with a short directive pointing at the record, or gives
  the person the exact command where the host cannot start one, confirms
  the successor is running and then stops acting
  ([procedure](plugin/skills/orchestrate/SKILL.md)).

## [0.255.1] - 2026-11-16

### Fixed

- Keep driver round-control regression checks reliable during parallel CI execution by sharing fixture pacing and allowing complete multi-round probes to finish. Only internal tests change. **Consumer action:** none.

## [0.255.0] - 2026-11-16

### Added

- `JIG_GITHUB_INSTALLATION_ID` declares the GitHub App installation an
  installation token (`ghs_`) belongs to. Whatever issues the token sets
  it, since the token cannot name its own installation: every token of one
  installation, a replacement after expiry included, then shares one
  budget record and its hold.
- The cost ledger names, for each GitHub row, the quota owner whose record
  it spent and the window it spent: core, GraphQL, search, none or unknown,
  from the answer's rate-limit header, the `gh api` route, or a table of
  the subcommands Jig runs (`gh pr view` spends GraphQL points). The tick
  report and `jig budget` show spending per window, and a low-quota need
  says when its spending includes estimates or spending in a window the
  ledger could not name.

### Fixed

- The machine's GitHub budget is kept per quota owner, not per token.
  Several processes with different personal tokens of one user, or the
  `gh` stored login and a token of the same user, reserve against one
  balance, and a limit one of them meets holds the others. Each credential
  is asked who it is once (`gh api user`), and the answer is kept for every
  process: a week for a token, a day for a stored login, 15 minutes before
  a failed question is asked again. A credential whose owner cannot be
  established shares one record per host with every other such credential,
  which can only make them spend less. Records an earlier release kept per
  credential stay readable, and seed the owner's record with any active
  hold kept.
- A `gh api --paginate` read was charged one request however many pages
  it sent, so a long read could pass the dispatcher's floor. When its
  output is captured, the forge client now sends it a page at a time, each
  page admitted and charged as a request of its own; the read stops as
  `rate-limited` at the floor, keeps one deadline for all its pages and
  fails as `too-costly` past 100 pages. A paged read the client cannot
  page itself (streamed output, GraphQL with `--jq`) reserves 10 requests
  before it starts and is charged them as an estimate.
- `gh pr view` and the other GraphQL subcommands were counted against the
  core requests in the low-quota forecast; they now count against the
  GraphQL window, as estimates.
- The stored login's key names the account `hosts.yml` makes active, so
  switching accounts with `gh auth switch` no longer inherits the previous
  account's budget, and cached GitHub answers are kept per credential, so
  two tokens of one user never read each other's.

## [0.254.0] - 2026-11-16

### Added

- A pickup's decision on a Linear or Jira item is answered on the item
  itself: the dispatcher's tick reads the item's comments under the same
  rules as a pull request's (an answer counts only from a member of the
  tracker's workspace who is not a guest, never from the user the
  dispatcher's tracker credential acts as, and only when it names the
  decision's current digest and every person's latest answer chooses the
  same option), and `jig send pickup@owner/name#KEY answer pickup --approve
  --decision <digest>` writes that answer on the item as the user the
  tracker's credential acts as on your machine, refusing when that user is
  the repository's factory identity. The tracker interface's comment facts
  now name each comment's author, its link and its last edit on the Linear,
  Jira and GitHub adapters, read in the request that already reads the
  comments; a tracker whose adapter cannot name an author is not read, and
  the need says why.

## [0.253.1] - 2026-11-16

### Fixed

- The dispatcher attributes test-lock waits to the launch running validation and reports how long it has waited. Drift, ended-pickup and stalled-pickup reasons retain the last observed wait, so a queued suite is visible when a pass reaches its deadline.
  Attribution currently works on POSIX; Windows announcements are neither attributed nor counted as waiters until process creation time can be verified there.

## [0.253.0] - 2026-11-16

### Added

- `jig budget` and the low-quota need show GitHub spending that no counted
  call explains. When the `rate_limit` endpoint reports a balance below what
  the machine's budget record had counted for the same window, the
  difference is recorded on an `(unattributed)` row of the cost ledger, in
  requests for the core limit and points for GraphQL, never on an operation.
  `jig budget` prints it as unattributed, and its `--json` groups carry
  `unattributed: true`.

### Fixed

- A GitHub GraphQL request sent over HTTPS (with `JIG_GITHUB_GRAPHQL_URL`
  set: the GitHub tracker adapter and the GitHub reflection store) now keeps
  to the machine's budget record as a `gh` run with the same token does. It
  is paced and admitted before it is sent, reserving a GraphQL point. It
  records the balance its answer reports. A refusal it meets holds the token
  for every process, and a refusal a `gh` run met holds it.
  `JIG_FORGE_BUDGET=off` leaves these requests out as well.
- A dispatched follow-up whose pass stopped on a question naming a rate
  limit no longer waits for a person. This covers a pass from before
  passes recorded `waits`, and one that asked instead of recording it. The
  dispatcher now treats it as a wait until an hour after the pass ended, then
  starts the follow-up again. A question that also carries a
  [routine question](GLOSSARY.md) tag keeps that class's handling.
  **Consumer action:** none.
- A person who restarts a follow-up that went to them after three
  rate-limit waits in a row now gets a fresh count. Deleting its marker, or
  choosing "Run it again", starts that count again. Before, the follow-up
  could come straight back to the person on its next wait.
  **Consumer action:** none.
- The extension guide, the mechanisms page, the glossary and the factory
  page no longer say the review skill's deferral step calls Linear directly:
  deferred findings file through the tracker interface on GitHub Issues,
  Linear and Jira.
- The audit now flags comment-only scheduled issue sweeps that omit `--position <file>`, explaining that issues past the read cap are never reached; a sweep that passes the flag certifies as before.

## [0.252.0] - 2026-11-16

### Added

- The dispatch dashboard shows each run's closing report. On the History view, every run's line says what it concluded, the next step it suggests and why it fell short, or that it ended without a report; the log filters on the report's cause and on who wrote it; and a row opens to all runs of its piece of work, newest first, each with its report and, where the report's suggested next step names another owner than the tick's own next owner, both side by side. *Needs you* shows a report's question and framed decision where it showed a pass's `Question:` line, with what the run concluded beside them. See [plugin/README.md](plugin/README.md#the-closing-report).
- `jig ask`'s answer gains a `last.run` line: the last run's stage, when it ended, what it concluded and the next step it suggests, or that it ended without a report. `--json` carries them as `last.stage` and `last.report`, and the operator skill's status card relays them.
- Where the `notify` stage runs, each of its ticks writes one `notices_read` event to the outcome log with the notices workspace's read state, the observation the stage's retirement measure reads. The dashboard's log leaves these rows out unless its class filter names `event: notices_read`, and the steward's digest leaves them out of the history it judges from; `jig dispatch log` lists them.
- `jig gc` has a machine kind, `orca-terminals`, that closes the Orca run tabs a killed run left behind and parked run tabs nobody returned to. It is planned when the user file's `gc` section names `orca.command`; a tab is closed only once its shell runs no command and it has been idle past `gc.orca.terminal_idle_hours` (24 by default). It closes the recorded terminal, never its whole tab, so a pane a person added beside it stays; `jig gc --kind orca-terminals` reports each tab with its proof and closes nothing.

### Changed

- Deferred review findings enter the backlog in one open issue per pull
  request and issue type on every supported tracker. Later findings append
  to the same issue, with the highest priority and union of categories;
  native related links preserve the originating issue and epic without
  adding children to their scope. **Consumer action:** advised at
  instructions. Replace runbook rules that parent deferred findings to an
  epic with backlog batches and related links. Existing follow-ups are not
  backfilled. **Detect:** `text:Parent the follow-up`,
  `text:Findings deferred while the epic is live still go to the epic`.
- M9 and the audit now distinguish delivered epic scope from person-only
  tails, place those checks on one standing person-checks list at closure,
  and allow a native Epic issue type without a separate kind. Closure wiring
  for that list remains planned.

### Fixed

- A dispatcher tick no longer fails when a read it makes for one item meets
  a rate limit or gets no answer from the forge or the tracker. Those reads
  are a pull request's comments (its drive ledger, launch claims and
  follow-up markers), a parked drive's thread answers, a conflicting
  drive's base branch head, and a claimed item's claim markers. The item's
  row now carries the failed call's
  [failure class](GLOSSARY.md), and the tick handles it as it already
  handles a repository's read: it exits 0 below `failures.notify_after`, and
  tells a person at once of a refused credential. A ledger or marker that
  does not parse still fails the tick. See
  [When an outside system refuses or does not answer](plugin/CONFIGURATION.md#when-an-outside-system-refuses-or-does-not-answer).
  **Consumer action:** none.

## [0.251.0] - 2026-11-16

### Added

- The Jig Protocol has a provisional chapter on tracker facets
  ([plugin/protocol/tracker-facets.md](plugin/protocol/tracker-facets.md)):
  the facts every issue carries beside its labels (type, priority and
  size), the number of each priority, the stores a facet may be kept in,
  which stores each tracker adapter holds for each facet and why it refuses
  the others, and the reasons `tracker.ts facet-stores` gives for the store
  in force. Its values are generated from the tables the tracker reads its
  configuration with, and its data file,
  `plugin/protocol/data/tracker-facets.json`, carries them for a program
  that reads an issue's facets or a repository's stores.

### Changed

- The verification record in `plugin/phone-access.md` now holds the results
  of the Tailscale Serve front's checks: the front and its version, tokenless
  HTTPS access, the `Host` allowlist, the QR code scanned on a phone and, in
  part, installing the page as an app on a phone. The phone browser's product
  and version, the installed app's behaviour, copy, clipboard-refusal, refusal,
  forged-header, Serve route and reverse-proxy rows are still not run.
- The `drive-pr` and `resolve-review-comments` skills say that the work to
  count scanner annotations as open work is now tracked as
  [#1316](https://github.com/jig-harness/jig/issues/1316). Before, they
  pointed to roadmap item 30, which has left the roadmap. What either skill
  does is unchanged. **Consumer action:** none.

### Fixed

- `jig gc` no longer loses a commit made on a detached agent tool worktree in
  the moment between its last check of the tree and `git worktree remove`.
  It now holds the tree's `HEAD.lock` from just before that check until the
  removal, so a commit, checkout, switch or reset in the tree then fails
  with git's own "cannot lock ref" error instead of moving the head. A lock
  a stopped run leaves behind names `jig gc`. In a repository that keeps its
  refs in reftable, where that lock holds nothing, every tree is kept
  before its remove hook runs
  ([plugin/gc/README.md](plugin/gc/README.md#worktrees-an-agent-tool-makes)).
- The drive-pr README now says plainly how forge send pacing works:
  processes that send with the same GitHub credential key are admitted to send
  at least 200 milliseconds apart (a delayed send can still start closer to
  another), and processes with different keys do not wait on one another.

## [0.250.1] - 2026-11-16

### Fixed

- The dispatch dashboard can send answers to pickup, follow-up and drive recovery decisions on GitHub, prompts for a token, confirms every send, and shows the tick's outcome. Answered holds stay visible and say the work remains undone; the earlier hold label still works in answers. Posted answers trigger bounded faster refreshes.

## [0.250.0] - 2026-11-16

### Changed

- Final-CI waiting backs off unchanged observations up to a sixty-second
  scheduling delay while keeping control checks responsive and witness
  expiry based on elapsed time. Forge callers sharing a credential space
  request starts through the shared budget record, with cancellation and
  deadline bounds and recovery after a caller crashes.

## [0.249.0] - 2026-11-15

Every configuration field that chooses something by an item's or a
change's facts is now decided by one rule matcher, specified in a new
Protocol chapter.

### Added

- One rule matcher decides every configuration field that selects by an
  item's or a change's facts (`pull_requests.base_rules`,
  `pull_requests.labels_from_issue`, `pull_requests.reviewers_from_issue`,
  `do_item.gates`, `do_item.guidance`, `do_item.agents.labels`,
  `do_item.agents.codearea_areas`, `do_item.agents.title_keywords`,
  `routing.complex_flags`, `routing.raise.flags`, `routing.raise.sizes` and
  `work_batch.solo_flags`). The new Protocol chapter *Rule matchers in
  configuration* (`plugin/protocol/rule-matchers.md`) says which facts a rule may test, how each is compared, how a rule
  combines its values and how each field's rules resolve, with a data file
  and a JSON Schema for a rule. Today's forms of every field keep working
  as written. **Consumer action:** none.
- `determine_agent.ts` reads `do_item.gates` and prints, under `gates`, the
  review gates an item meets and those only its planned paths could, with
  why each applies; do-item applies what it printed.
  **Consumer action:** none.

### Changed

- **Breaking:** The shared configuration reader refuses a rule that names
  an unknown fact or gives a value of the wrong kind in any of these
  fields, naming the field and the file that set it, before any skill acts
  on it, and the audit reports it. A malformed rule a skill never read
  (such as a `do_item.gates` entry) used to be ignored; now every skill,
  `jig gc` and `jig dispatch` stop on it. A `do_item.gates` entry do-item
  refuses (no labels or paths, no skill, an unknown field, a glob that does
  not compile) now also stops `determine_agent.ts`, `determine_route.ts`,
  work-batch and the dispatcher's batch planning, where before nothing read
  the field. An empty key in `do_item.agents.labels`, `codearea_areas` or
  `title_keywords` is refused too (an empty title keyword used to match
  every title). **Consumer action:** required at configuration. Run the
  audit's configuration fit and fix each rule it refuses: `rejected:every
  skill (rule matcher)` and `rejected:do-item (review gates)`.
- **Breaking:** `work_batch.solo_flags`, and the solo-only flags work-batch
  derives, match an item's labels ignoring case, as every other label rule
  does: an issue labelled `Privacy-Review` is now held out of a batch by
  `solo_flags: [privacy-review]`, where before it was batched. The
  dispatcher's batch grouping reads the same rule.
  **Consumer action:** advised at configuration. Check that no label you
  batch differs from a solo-only flag only in case; rename it if it should
  stay batchable. **Detect:** `config:work_batch.solo_flags`.
- A route's reasons name the configuration rule that matched in the
  matcher's wording: `tier: complex (routing.complex_flags, for the item's
  label has-migration)` and `effort: high (raised from medium:
  routing.raise.flags, for the item's label has-migration)`, where they read
  `flag has-migration` before. **Consumer action:** advised at instructions.
  Update a runbook or script that reads the old reason text.
  **Detect:** `text:raised medium`.
- Path globs are compiled by one shared module, so a glob in a configuration
  field and in the change-area catalog means the same.
  **Consumer action:** none.

## [0.248.2] - 2026-11-15

### Fixed

- Worktree collection keeps the forge diagnostic when a pull request lookup
  exceeds its deadline, alongside the deadline reason. The configuration guide
  links to one definition of the lookup timeout, and lookup tests remove their
  scratch directories. **Consumer action:** none.

## [0.248.1] - 2026-11-15

### Changed

- Tracker and forge reads share the outbound library’s caching, duplicate-read
  grouping and bounded batches. Quiet ticks reuse unchanged assignment answers,
  while failed reads are retried on the next tick. The change probe compares
  check-state totals instead of downloading each check. **Consumer action:** none.

### Fixed

- Review-finding deferrals use the tracker adapter’s governed transport, and
  issue children are read in bounded pages. Forge cost reports identify REST
  routes even when command flags precede the route. **Consumer action:** none.

## [0.248.0] - 2026-11-15

### Added

- A label taxonomy entry may carry `color`, the colour its label shows in the
  tracker, as six hex digits (`cfd3d7`, no `#`), so a colour that sets one
  label apart is recorded and does not drift. `check-label-taxonomy.ts` fails
  on a colour that is not six hex digits written as text; M9's template
  documents the field.
- `validate-labels.ts` reads an issue's own tracker type, from
  `--native-type` or the `nativeType` of the issue it is given. An issue
  whose type `issue_tracker.labels.epic_types` lists, such as Epic, is
  checked as if it carried the epic label: a `requires:` naming that label
  is met by it, and a group not required on the epic is not required on it.
  A `roadmap` issue typed Epic needs no `epic` label beside it.

## [0.247.2] - 2026-11-15

### Fixed

- Count conditional GitHub request headers in their joined flag forms and forecast unknown primary-quota spending conservatively. **Consumer action:** none.
- GitHub conditional reads answered unchanged now record request traffic with
  zero primary quota cost, including when the CLI exits nonzero or response
  headers are stripped. Budget reports retain that traffic separately, and
  low-quota forecasts use the charged cost rather than unchanged traffic.
- Finished worktrees are no longer kept just for the `.fallow` tool cache. Repositories can declare other rebuildable ignored paths with `gc.regenerable_paths`; undeclared content remains protected. Existing installations refresh the collector after upgrading, even without configuration changes, to confirm new default bounds. **Consumer action:** required at machine. After upgrading, review the preview and run `jig install gc --repo <repository> --yes` for every existing installation.

## [0.247.1] - 2026-11-15

### Fixed

- The dispatch dashboard page is built again from its current source, so its
  list of the files Jig keeps on a machine now includes the cursor where
  `jig gc` stopped reading the test-fixture registry.

## [0.247.0] - 2026-11-15

### Added

- The dispatch dashboard's Needs you cards can send a parked decision's answer: with a fine-grained GitHub token pasted under **Send from here**, a parked drive's card on github.com has **Send** beside Copy. Once an option is picked, it posts each decision's answer to the pull request from the browser, as the person: one comment per decision, the `drive-answer` record `jig send` writes, naming `dashboard (browser)` as its writer's host. The card then links the comments and says they were sent here. With nothing picked Send stays held back while Copy keeps its approval; a guarded pick sends on the second step; GitHub's refusals are explained; and a card no drive reads an answer comment for, or a page served over plain HTTP outside loopback, says why it has no Send. The token is tested against GitHub, kept in that browser alone and never reaches the host, whose server still has no route that writes ([ADR-0019](docs/adr/ADR-0019-the-dashboard-page-answers-as-the-person.md), [plugin README](plugin/README.md#the-dispatcher)).

### Security

- The dashboard page's content security policy lets the page connect to its own server and `https://api.github.com` alone; a page that runs no script connects to its server alone.

## [0.246.0] - 2026-11-15

### Fixed

- `jig gc`'s `scratch` kind no longer gives up on a test-fixture registry
  larger than one bounded read ("Fixture inventory is malformed or exceeded
  its bounded scan"). It reads the registry in bounded pages, resuming the
  next run where the last stopped, and reports a malformed registration as
  its own receipt line instead of failing the whole inventory.
- A test-fixture registration whose roots are all gone is now retired by a
  collecting run once every registered process has exited, under the same
  exclusive scratch admission, and the receipt names each registration it
  retired. Before, such a registration stayed for good, and the registry grew
  without bound.

## [0.245.0] - 2026-11-15

### Added

- A drive the dispatcher runs now leaves a closing report too, written by its driver. Every drive pass ends its round with a round report, the same fields as a closing report, through the new `round-report.ts`; it is kept in the drive's state directory, stamped with the pass's launch and round, and never in the handoff narrative. When `drive.ts` stops, it composes the closing report: the stop's own line followed by what the last round report of its launch concluded, within 600 characters, and the cause and next step the terminal-state table now gives each exit (printed in the protocol's chapter on the drive's exits). At a park it carries the first parked decision's question and framed options. The wrapper records the report under the launch record before the exit, and prints whatever report a run keeps as its last lines; a follow-up pass that could not start gets the wrapper's own report, with cause `startup` or `usage-limit`. See [plugin/README.md](plugin/README.md#the-closing-report).
- The launch record of a dispatched drive keeps each round's pass session id, so a run is found in its vendor's transcripts (dispatch database schema 35).
- The end the wrapper writes onto a shared claim, a drive's launch claim or a follow-up marker, now names who wrote the run's closing report (`by`) and its `cause`, never the report's text.
- The Jig Protocol has a provisional chapter on addresses and the verbs of
  `jig send` ([plugin/protocol/addresses.md](plugin/protocol/addresses.md)):
  the form of an address, the stations it names with what each one's key is,
  and every verb with the stations that take it, whether it is a person's
  command, its arguments and what it asks for. Its values are generated from
  the tables `jig ask` and `jig send` parse with, and its data file,
  `plugin/protocol/data/addresses.json`, carries them for a program that
  forms addresses or sends verbs.

## [0.244.2] - 2026-11-15

### Fixed

- A drive no longer stops on its own working files in a repository that
  does not ignore `.context/`. The handoff, mailbox and other files the
  drive writes there used to show up as untracked changes, and the attach,
  the push and the convergence check refused the tree until a person added
  an exclude by hand. The attach (`attach-pr.ts`, alone or under
  `drive.ts`) and `drive.ts` now add `.context/` to the clone's local
  exclude file (`info/exclude`, never committed) when the repository's
  ignore rules do not cover it, once, keeping the lines already there. A
  repository that already ignores `.context/` is left as it is, and every
  file outside `.context/` is judged as before.
- `drive-pr`: after review converges, the drive's final status re-read now judges the same view as its round gate (the drive's `--bots-only`, `--no-head-sync` and inherited head), so a person's open thread under `--bots-only` no longer makes the drive re-gate every half minute for as long as it lives. A re-read that still disagrees with the gate on one commit re-gates at most `DRIVE_PR_FINAL_REGATE_LIMIT` times in a row (default 3), then stops with exit `1`, naming what the re-read saw and the command that shows it.
- `drive-pr`: a CI-hold release that fails without printing an error now leaves its cause in the driver log: which step failed, whether it was stopped at its deadline or from outside, and the command that shows its own error.

## [0.244.1] - 2026-11-15

### Fixed

- `jig send … rearm` finds an existing pull request worktree from the
  dispatched pickup's result or its checked-out head branch when no drive
  record names one. It refuses ambiguous or incomplete searches and explains
  where it looked when no tree is found.

## [0.244.0] - 2026-11-15

### Added

- The stable Jig Protocol chapters ship draft 2020-12 JSON Schemas for
  mailbox lines, JSON comment records, follow-up claims and results, and
  repository command outputs. The schemas are generated from the shape
  descriptions the readers use, with writer round-trip checks and a gate
  against breaking a stable chapter's published shapes.

### Changed

- **Breaking:** the dispatcher starts an assigned epic's ready children in parallel when the epic has no execution plan, up to a per-epic width, instead of one child at a time. The width is the new `dispatch.epic_width` key of the repository's `dispatch` section, read from the default branch, and defaults to 4. A started child counts toward it while it still needs an agent, and so does a child that cannot be read; a child in `ops_pending` or waiting on a person does not. A child that waits on the width names the epic and the width. A repository that wants the old behaviour sets `dispatch.epic_width: 1`. An epic with an execution plan is unchanged, and an interactive `do-item` session still takes one child. The audit's configuration schema gains the key. Why: [ADR-0024](docs/adr/ADR-0024-epic-children-are-admitted-in-parallel.md). **Consumer action:** advised at configuration, instructions. A repository whose epics must run one child at a time sets `dispatch.epic_width: 1`; runbooks that say the dispatcher works an epic one child at a time say what is true now. **Detect:** `text:one child at a time`.

## [0.243.0] - 2026-11-15

### Added

- GitHub's limits join the machine's shared budget record. Every `gh` call
  Jig makes is admitted against the forge credential's record and tells it
  what its answer said: a `gh api` call reads the rate-limit headers of its
  answer (the headers are taken off the output its caller reads), a
  GraphQL answer that selects `rateLimit` gives the GraphQL balance, and
  the `rate_limit` endpoint gives every limit. A primary or secondary
  refusal seen by one process stops every process on the machine: a spent
  primary limit until its reset, a secondary limit until its
  `retry-after`, else for a minute, doubled for each refusal in a row up
  to fifteen; nothing is sent before that. The dispatcher's tick keeps to its
  share of GitHub's core, GraphQL and search windows as it does of a
  tracker's. The tick reads the forge's budget, and `load.forge_floor`'s
  gauge, from the record, asking `rate_limit` only when no answer reported
  the core window in the last minute, and its `outbound github` report line
  names the core and GraphQL balances
  ([configuration reference](plugin/CONFIGURATION.md)).
- `JIG_FORGE_BUDGET=off` leaves the forge's calls out of the budget record.

### Changed

- The machine file's `tracker_share` is now `outbound_share`, one setting
  for every system's windows. `tracker_share` still reads as its older
  name; a file that names both is refused. Keep `tracker_share` until
  every Jig copy on the host reads the new name: an older release refuses a
  machine file that names `outbound_share`.

## [0.242.0] - 2026-11-15

### Added

- Two more chapters of the [Jig Protocol](GLOSSARY.md), for a program
  that reads Jig's records on the forge and the tracker without reading its
  code, each with its values as JSON beside it in `protocol/data/`.
  [Hidden comment markers on the forge and the tracker](plugin/protocol/comment-markers.md)
  lists every hidden marker Jig writes or reads in comments and bodies, with
  the record it marks, its version, its key's shape, who writes it and what
  it means, and the fields of the record envelope.
  [The follow-up claim and its result](plugin/protocol/followup-claim.md)
  gives the follow-up marker's runs, each run's outcomes and the fields of
  its record. Both are generated from the records registry and the code that
  writes and reads the markers, and Jig's build fails when a chapter and the
  code disagree. Every kind in the records registry now says what it means
  to a reader, in a required `meaning`. **Consumer action:** none.

### Fixed

- The plugin's README and the features page said the steward runs every 20
  minutes when its digest changed. They now say it starts as soon as a
  repository's judgment backlog holds work no earlier pass judged.

## [0.241.0] - 2026-11-15

### Added

- drive-pr: `drive.ci_repair_rounds` (a whole number, `0` or more, default
  `2`) sets how many CI-repair passes a drive spends per head and failing
  check, so a repository states its own CI cost rather than taking the
  host's environment. `DRIVE_PR_CI_REPAIR_ROUNDS` still sets it for one run
  and wins over the file.

### Changed

- The steward now starts when a repository's judgment backlog holds work no
  earlier pass judged: a stalled pickup or failed follow-up with no running
  session, a stopped drive a re-arm could resolve, an ended pass that
  recommends a resume, a queued item missing a facet, or a need nothing has
  framed. It starts at once, within the host's three passes an hour, and an
  empty or already judged backlog starts no pass; the receipt and the
  dashboard say which. `steward.every` is still read and no longer changes
  anything. The digest lists framed needs apart from the needs the steward
  may frame, and a `need` record for a framed one is refused.

### Fixed

- drive-pr: an always-run aggregator check that failed only because a job it
  needs was cancelled, in a run nothing replaced, no longer spends a CI-repair
  pass and stops for `/jig:fix-ci`. When every failing check is a job of a
  workflow run that concluded `cancelled`, no commit status fails and a
  cancelled job is unreplaced, the drive recovers that run as it
  recovers a cancelled check: a grace period, then one re-run per head, and
  the `cancelled-ci` park when that does not recover it. A real failure comes
  back from the re-run and is repaired then.
- drive-pr: a failed read of the pull request or its label timeline while
  the drive releases the CI hold at convergence (a forge timing out) now ends
  the drive with `4`, wait and re-arm, instead of `1`, and the driver log
  keeps what the release printed, the forge's own error included.
- A repository's notices comment that reached its 16,000-character limit no
  longer holds back every later notice: the entries whose causes are settled
  (the pull request closed, the need answered) leave a comment only the
  dispatcher wrote to make room, and an entry whose cause still stands is
  never dropped. A notice that still finds no room counts as a failed
  delivery, so past `failures.notify_after` ticks a person is told through
  whatever destination still delivers. `jig ask` and the dashboard say which
  notices were held and why, and a notices workspace is counted as written
  only on a tick that wrote it, so one whose causes are all gone is retired.
- `jig dispatch` now proves a workspace it did not open itself before a
  drive runs in it: the workspace joined to the pull request, a stopped
  drive's tree it recovers, and the recorded workspace of a launch it
  replays must each be a checkout of the repository's clone, with its origin
  the pull request's head repository and its commit on the head's line of
  history. A stale checkout of an earlier branch of the same name, or one
  whose origin changed, is refused with its reason and nothing runs in it;
  the proof changes no work in the workspace.

## [0.240.0] - 2026-11-15

### Added

- The dispatcher runs a follow-up again once when its pass could not record
  its result on the host, as it already did for a pass that died: whatever
  the pass said and however long ago, and never with the question the pass
  asked about the dispatcher's database. `jig dispatch result` now exits `4`
  when the state database refuses the write, keeps the evidence of the
  attempt outside the database, and tells the pass to stop without asking a
  person; the wrapper keeps the same evidence when it cannot record the
  stage's exit. Both runs again, a death's and an unwritten result's, wait
  for the host's health check to pass (`jig doctor dispatch`'s last run):
  while it fails, every such follow-up that is not itself a run again is
  held, whatever its age, with nothing released or notified, and the host's
  own `host-failing` notice is what a person sees by default (`ticks-failing`
  or `repository-failing` when `failures.group` is `scope`).
  Once it passes, a death's 6-hour window applies again, and a plain death
  older than it goes to a person.
  It stays one run again per follow-up, counted against the pull request's
  recovery budget
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- `failures.rerun_died` in the machine's dispatch file (`1` by default, `0`
  or `1`): `0` hands a follow-up whose pass died or could not record its
  result to a person instead of running it again.

### Changed

- A pickup whose result the host could not write never raises the question
  its pass stopped on: its end is logged as a stage that ended without a
  result, the host's health check reports the cause while it fails, and once
  it passes a person is asked once to settle or release the item.

## [0.239.0] - 2026-11-15

### Added

- A dispatcher tick its launcher bounds now keeps every read of its observe
  phase to one bound: the launcher's deadline less the time its receipt
  needs. The tracker's assigner, mover, claimed-item and claim-marker reads
  and the session runtime's listings are given the bound's signal where
  their transport takes one, and held to it either way. A forge listing or
  query the bound ended before is not started, a paged forge query asks no
  page after the bound ends, and a comment listing gets no more time than
  the bound has left. A read the bound cut short is a failed read of class
  `unreachable`: a repository refused, a tracker, forge or runtime record
  not ok, or an item unplaced with "the tick's deadline passed before …".
  The tick still writes its receipt and lets its locks go, and the failure
  ledger tells a person when it keeps happening. A tick no launcher bounds,
  such as one run by hand without a machine file, reads as before. The
  tracker port's `assignedBy` and `stateChangedBy` and the session
  runtime's `sessions` take an optional `AbortSignal` on the GitHub, Jira
  and Linear adapters and on Orca. **Consumer action:** none.

### Changed

- The dispatcher's notices now go out through a notification channel, so a
  later release can add a team chat beside the Orca workspace comment. The
  Orca comment and unread mark are the `orca-card` channel, and what a
  person sees there does not change. Each channel keeps its own record of
  what it sent and backs off on its own, so a notice that one channel loses
  is tried again on that channel alone. The state database's `notices`
  table gains a `channel` column and an index for channel-qualified host
  notices. Existing rows read as `orca-card`; the migration requires the
  release that introduces channels before a dispatcher uses that state.
- A notice about a drive (parked, stopped, ready to merge) now also carries
  structured fields beside its text: the drive's address, the pull
  request's link, the commands its text names, and, for a park, each
  decision with its question, recommendation and options, with what each
  changes and costs. These fields appear in the tick's receipt; the text
  is unchanged.

### Fixed

- A draft skipped by CodeRabbit through its comment alone now finishes its
  own review round, marks Ready under the repository's policy and waits for
  the review. A Ready pull request still waits when only the old skip comment
  exists. **Consumer action:** none.
- A successful standalone Ready transition releases its session leases so a drive can start immediately in the same working tree. Calls inside a running drive keep its leases. **Consumer action:** none.
- `jig gc` no longer lets Orca launch an agent into a worktree whose removal
  may still be under way. When `orca worktree rm` times out, exits with an
  error, or prints something gc cannot read, gc now keeps its claim on the
  worktree, so Jig's plugin for Orca keeps refusing launches there. The next
  run checks again that the worktree is idle and calls `orca worktree rm`
  once more; the claim is released when that call answers, or when the
  worktree is gone from Orca's list and from the disk. The receipt says when
  a claim is kept and why
  ([the launch guard record](plugin/gc/README.md#the-launch-guard-record)).
  **Consumer action:** none.

## [0.238.7] - 2026-11-15

### Fixed

- `jig dispatch` no longer fails a repository's whole tracker record when one
  served item cannot be placed though no read of it failed: an item whose
  history holds no assignment of the served person, an item or child the
  tracker read cut short, or an epic whose description is missing. The item
  is reported as its own unplaced row with its reason, the record stays ok,
  and the claims stay unknown, so no ended pickup is released on that
  reading. A served queue whose listing failed, and an item whose read
  failed, still fail the record with the failure's class.
  **Consumer action:** none.

## [0.238.6] - 2026-11-15

### Fixed

- The worktree collector now honors `GH_CALL_TIMEOUT` for pull request lookups (30 seconds by default) and reports when a lookup exceeds its deadline.

## [0.238.5] - 2026-11-14

### Added

- Dispatcher regression coverage verifies that a live driver prevents a second pass from starting on the same ledger facts.

### Fixed

- On Jira, with type kept in the issue types (`issue_tracker.facets.type`
  `store: native`), changing an issue's type to an issue type of another
  workflow failed with Jira's bare `400 issuetype: The issue type selected is
  invalid`. The adapter now reads the issue's edit screen first and, when it lists
  the issue type choices without the new one, refuses the change before
  anything is written, naming the facet, both issue types
  and the remedies: move the issue in Jira, or keep type in labels or a
  field.
  When the edit screen omits the issue type choice list (or has no fields), the change still goes to
  Jira, and its 400 on `issuetype` is reported with the same explanation; an
  empty offered list refuses every target.

## [0.238.4] - 2026-11-14

### Fixed

- A follow-up held back by the tick deadline or another admission check now names what it waits on in the dispatcher receipt and dashboard queue, alongside its specific reason. **Consumer action:** none.

## [0.238.3] - 2026-11-14

### Fixed

- A steward `resume` record the tick can never apply (its pass framed a
  decision for a person, recommended no single option, ended done, or was
  already resumed) is now refused once, with its reason reported, instead of
  staying unapplied while the steward proposed it again on every run. The
  steward's digest no longer offers a pass that framed a decision, or one
  whose resume was already launched or refused for a fact its ended record
  fixes; a refusal that depends on the autonomy policy or on a wrongly named
  pass leaves the pass offered, and no refused duplicate blocks the replay of
  a resume that launched.
- The tick no longer resumes a dispatched pass that recorded a framed
  decision for a person: that decision is the person's to answer.

## [0.238.2] - 2026-11-14

### Fixed

- `jig gc`'s `worktrees` kind no longer keeps every worktree `unverified` on a machine where `lsof` warns about mounts it cannot read, such as a desktop's document portal or a container's mounts: a warning about a mount that neither holds the worktree nor lies inside it is set aside, while one about the worktree's own mount still keeps it unverified.

## [0.238.1] - 2026-11-14

### Fixed

- The mechanism map's entry for `jig gc` said every worktree outside Orca is
  only reported. It now says that the worktrees an agent tool makes under the
  clone's `.claude/worktrees/` are collected with git, and links the
  collector's section on them.

## [0.238.0] - 2026-11-14

### Added

- `jig gc`'s `worktrees` kind now finds the worktrees Claude Code's agent
  tool makes for isolated subagents under the clone's `.claude/worktrees/`,
  without a `gc.worktree_roots` entry, and collects them with
  `git worktree remove` once they are clean, idle past the guard, held by no
  process and covered by a merged or closed pull request (or hold no commit
  the base lacks). A tree it keeps on a branch names that branch and the
  `git -C <tree> switch --detach` command that releases it. Before this
  release those trees were never reported. A confirmed `worktrees` kind now
  covers that directory without reinstalling, and scheduled runs remove the
  trees that qualify on the collection day or under disk pressure: run
  `jig gc --kind worktrees` to see which those are.

## [0.237.2] - 2026-11-14

### Fixed

- `jig dispatch` opening an Orca workspace on this machine now runs the
  repository's create hook under the same supervisor the workspace tools use:
  the hook leads a process group of its own, and a hook that fails or
  outlives its limit is ended with every process it started before its claim
  is given back. Before, a failed hook's children (a dependency install, say)
  could keep changing the worktree while the next open ran the hook again.
  **Consumer action:** none.

## [0.237.1] - 2026-11-14

### Fixed

- A drive retries failed workflow jobs once before spending a CI-repair pass. Repair allowances now belong to each head and failing check, so an earlier failure cannot exhaust another check's budget. Set `ci.rerun_failed_once: false` to disable the retry independently of repairs. Infrastructure failures keep their existing recovery path. **Consumer action:** none.

## [0.237.0] - 2026-11-14

### Added

- The Jig Protocol has stable chapters on the drive mailbox and on the
  pull-request labels, each with its data file in
  `plugin/protocol/data/`. [The drive mailbox](plugin/protocol/mailbox.md):
  the messages and directives a person or a tool may write to a running
  drive and the acknowledgements it writes back, with every field of both
  files' lines. [The pull-request labels](plugin/protocol/pr-labels.md):
  the state labels a drive, a follow-up and the dispatcher's tick keep
  current and the command labels a person adds. Both are generated from the
  tables the mailbox's parser and the label projection read, so a program
  that writes to a drive or filters by its labels reads the values the code
  holds.
- A stable chapter on
  [the commands a repository supplies](plugin/protocol/repo-commands.md)
  lists every setting whose value is a command Jig runs: who runs it, what
  it is given and answers with, whether it runs under the command store's
  rules or through a shell, its deadline and what changes it, and the exits
  besides 0 its caller reads, with its data file. It is generated from one
  table in `plugin/shared/repo-commands.ts`, which the preflight, the CI-log
  read, code-stats' classify command, the changelog's `after_version` and
  the reflection store's client take their deadlines and exits from.

## [0.236.2] - 2026-11-14

### Fixed

- `tracker.ts claim` with `do_item.claim_marker`: a claim that met an earlier claim's marker only after it had assigned and started the item could stand down while the earlier attempt refused too, leaving the item started with nobody working on it. Each attempt now records how it ended in an outcome comment beside its marker (claimed, released or unresolved), and a marker whose attempt released holds nothing. A claim that stands down after its writes never undoes them: it keeps the item when its own marker still shows and every earlier attempt recorded a release (`"recovery": "reclaimed"`), stands down when one recorded its claim (`"held"`), and stands down `"unresolved"`, leaving the item for a person, when the outcomes cannot settle who holds it. Recovery reads for at most 90 seconds, keeps the outcomes it has seen across reads, starts from the earlier markers the read after the write listed, and before it keeps the item checks that its assignee and state are still the claim's. An outcome comment records which attempt ended how and no reason, so a refusal's text never stays on the item.

## [0.236.1] - 2026-11-14

### Fixed

- On Jira, a type or a size kept in a custom field whose field is not on the
  create screen of the issue type being filed (a Sub-task or a Bug screen
  without the size field, say) is now refused before anything is written,
  naming the facet, the field and the issue type, instead of reaching Jira
  and failing there. A change through an edit screen that lacks the field is
  refused the same way. The check now covers number, text and labels fields
  and clearing a value, not only an option's value.
- The audit's facet-store check on Jira reads the create screens of
  `issue_tracker.jira.issue_type`, the sub-task type, each issue type a type
  is kept as and `issue_tracker.jira.pool_issue_types`, and reports each one
  that lacks a facet's field, naming the issue types whose filing fails. An
  epic issue type (`issue_tracker.labels.epic_types`) is not checked for a
  size, which it is never asked. Such a gap does not stop `file-issue`'s
  weekly sweep, which changes existing issues.

## [0.236.0] - 2026-11-14

### Added

- `failures.group` in the machine's dispatch file: `cause`, the default,
  tells this host's own failing turns once per cause (the session runtime,
  the state database, the configuration, the tracker, the forge, other),
  naming every repository and tick scope that cause fails, so one host fault
  is no longer told once for each scope it touches; `scope` keeps one notice
  per scope. Each scope still counts and clears on its own.
  **Consumer action:** none.

### Fixed

- A batch pickup that ended after claiming some of its members no longer
  holds the members it never claimed: they are wanted again at the next
  tick, whether the pass recorded `done` or `failed`. A pass that ended on a
  question keeps them until a person answers it.
- A served epic without an execution plan no longer gives its one-child slot
  to a child this host's ended pickup record keeps from starting: its next
  startable child takes the slot, and the epic names the held child and why.
- An item an ended pickup record holds, with no question and no rule to
  release it, is now a need for a person, framed with its options (pick it
  up again, or leave it) and listed by `jig ask --waiting`, rather than a
  quiet `pickup-ended` line. **Consumer action:** none.

## [0.235.3] - 2026-11-14

### Fixed

- A dispatched pickup, follow-up or steward pass no longer ends, or runs out
  its deadline, waiting on a background task or agent. The dispatcher starts
  each with Claude Code's background tasks off
  (`CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1`), as the drive's passes already
  were, and each pass's prompt says to keep long steps in the foreground and
  bound every wait on another agent. A pickup's prompt also says to push
  committed work before a long validation step, unless the repository
  requires validation before every push. That cuts the chance a deadline or
  an interrupted gates run leaves finished commits on the host only; a push
  the pre-push hook refuses still waits for validation.
- A dispatched pickup that cannot arm its pull request's drive (the arm
  script answers `spawn`, which a pass with background tasks off cannot
  run) first checks for a drive already listed on it, and otherwise records
  the pull request as its result and says in its closing report that the
  drive is unarmed, with the command to run.

## [0.235.2] - 2026-11-14

### Fixed

- `jig install dispatch --repo <path>` and `jig dispatch labels` now list
  each dispatch label the repository already has whose description is not
  the one this release gives it, beside the missing ones, and with `--yes`
  update it (`gh label edit`), so a label whose meaning a release changed no
  longer keeps an earlier release's text. A label the signed-in account may
  not edit is listed with the command a person runs. The update sets the
  description alone: a color a person chose stays, and the marker labels
  (`manual-ops`, `automation`) keep the repository's own description.

## [0.235.1] - 2026-11-14

### Fixed

- Headless dispatch stages now run under a supervisor that stops the stage
  when its launch wrapper dies. Durable supervisor and child identities keep
  the account slot occupied while work survives, while a launch handoff is
  unresolved, or while cleanup cannot be confirmed. Interrupted drives keep
  their slots because their detached passes need a separate cleanup witness.
  The dispatch database upgrades automatically; older plugin copies refuse
  the upgraded database because they cannot account for these identities. Windows retains its
  existing limits for observing cooperative process trees.

## [0.235.0] - 2026-11-14

### Added

- Outbound calls now leave hourly cost totals per system, hashed credential,
  operation and caller in the shared budget database, retained for 7 days.
  `jig budget` reads spending by operation and caller with JSON output; tick
  reports show balances, this tick's spending and its costliest operations.
- A low-quota need names operations whose recent spending would empty a quota
  before refill, and clears when that projection recovers. Unknown costs and
  estimates are identified; an unavailable ledger never prevents a call.

## [0.234.2] - 2026-11-14

### Changed

- The shared process launchers in `plugin/shared` document, beside each
  launch, that by default they pass an argument vector, so no shell reads a
  path or argument. A caller that sets `shell: true` or names a shell itself
  (the configured POSIX commands run as `sh -c`, a Windows command as
  `cmd.exe /c`) opts into that shell's interpretation. On Windows, cmd.exe
  also reads a `.cmd` or `.bat` launcher, escaped. New tests hold the default
  for shell syntax in an argument. How a command runs does not change.
  **Consumer action:** none.

## [0.234.1] - 2026-11-14

### Fixed

- A served epic without an execution plan can start its next child while
  earlier children await a person in operations-pending or carry a person-hold
  label. When nothing can start, its Queue summary names a child waiting on
  a person. **Consumer action:** none.

## [0.234.0] - 2026-11-14

The plugin's scripts now read the clock, parse timestamps and do calendar
arithmetic with the Temporal API (Bun 1.4 and later, the version the plugin
already asks for) instead of `Date`.

### Changed

- The `github-actions` skill's caching example sets up Node 26, the current
  long-term-support line, where it set up Node 24.
- Timestamps Jig writes keep their form: ISO 8601 in UTC to the millisecond.
- Timestamps Jig reads must be ISO 8601 (`Z` or an offset, a space for the
  `T`, a date alone, or a date-time with no offset, which is UTC). A record
  in another shape, such as a date written in words, now reads as invalid where
  `Date.parse` guessed at it.
- The dispatcher's weekly and off-hours rules take their calendar fields
  from a named time zone rather than hand-computed offsets.

## [0.233.0] - 2026-11-14

### Added

- `ci.hold_sentinels` names additional checks whose intentional failures mean CI is held while the hold label is present. Held checks spend no repair pass and are judged normally after the hold is released. **Consumer action:** none.
- `ci.advisory_checks` lets a drive park once when only advisory checks fail, offering a repair, a person's waiver, or manual handling without spending a repair pass first. The configuration check warns when the repository disables the required `reviewer-posture` decision class. **Consumer action:** none.

### Fixed

- Jira updates can remove a leftover real label behind an
  `issue_tracker.jira.field_labels` prefix, including one with the same
  spelling as the field's current value, without changing the field.
  Adding such a label or removing a value represented only by the field
  remains refused.

## [0.232.0] - 2026-11-14

Every call to the forge and the issue trackers now fails as one of the defined failure classes, and the dispatcher waits out the ones that clear by waiting instead of failing a tick or asking a person.

The turn-budget guard no longer asks Codex for a new approval with every Jig release.

### Added

- The forge's and the trackers' failed calls are each one of a closed set of [failure classes](GLOSSARY.md): `rate-limited` (with the time it clears), `unreachable`, `too-costly`, `server-fault`, `unauthorized`, `not-found` and `invalid`. The shared library `plugin/shared/outbound/` defines the classes and classifies the forge's and GitHub's answers; the Linear and Jira transports classify their own responses into them. Every caller reads the class, never a status or a message. [The configuration reference](plugin/CONFIGURATION.md#when-an-outside-system-refuses-or-does-not-answer) has each class's policy.
- `tracker.ts` exits with one code per class: `5` for a spent rate limit, as before, with its `RATE-LIMITED until <time>` line, then `6` unreachable, `7` too costly, `8` server fault, `9` unauthorized, `10` not found and `11` invalid, the class named at the start of the error line. A failure no call to the tracker caused still exits `1`. [do-item's tracker operations](plugin/skills/do-item/SKILL.md#tracker-operations) list them. **Consumer action:** advised at instructions. A runbook or script that reads `tracker.ts`'s exit `1` as every failure reads `6` to `11` as failures too.
- A follow-up pass that meets the forge's or the tracker's rate limit records `waits --until <reset>` and asks nobody. The dispatcher leaves its marker until the reset, then starts the follow-up again as a first run; the third such wait in a row goes to a person as a failed follow-up, naming the rate limit.
- Every pickup, follow-up and steward pass the dispatcher starts now ends by writing a closing report: a short `closing-report/v1` record of what the run concluded, the next step and who takes it, a question with its framed decision when a person must decide, why it fell short when it did, and up to 10 references as evidence. The pass records it with the new `jig dispatch report <record> <token> <file>`, which its prompt names beside `jig dispatch result`. The command replaces email addresses, account identifiers and tokens or other credential-shaped values with `<redacted>`, checks the record and names everything wrong in one refusal; it may run more than once, before or after the result, the last report that passes standing, and it never changes the result. The launch record keeps the report whole, and the outcome log's `ended` row carries its fields and who wrote it (`by`), with `cause` and `by` as new columns of the log. A pickup now records its result as soon as its drive is armed and writes its report at the end. See [plugin/README.md](plugin/README.md#the-closing-report).
- `file-issue`'s weekly sweep keeps a read position between runs when it only
  comments (`file_issue.sweep.move: false`): `check-fields.ts check --yes
  --position <file>` saves where the run left off, oldest issue first, and the
  next run resumes there, going on from the oldest issue at the end. A
  population larger than one run's read of 20 pages of 100 is now reached in
  turn, and an issue whose missing facets changed is commented on again when
  the read comes round to it. Keep the file between scheduled runs (a file on
  the host, or a CI cache); without it every run reads from the oldest issue.
- **Documented: unattended Codex passes and hook trust.** The Codex notes and the host's opt-in to bypass say that a headless `codex exec` runs only approved hooks, to approve the guard once per Codex home, and that a host which vets every hook its Codex home loads may set `drive.codex_pass_args: [--dangerously-bypass-hook-trust]` for Jig-generated Codex passes.
- **`drive.codex_pass_args`: a host's extra arguments for a Codex pass.** A list of words in the host's user file (`~/.jig/jig.yaml`) or one run's environment (`JIG__DRIVE__CODEX_PASS_ARGS`), such as `[--dangerously-bypass-hook-trust]`, which lets an unattended `codex exec` run the hooks its Codex home loads without a person approving them. The words go after `codex exec` (after the bypass `drive.codex_bypass` adds) and before the prompt: an arm from a Codex session writes them into the pass command, the dispatcher records them on the launch record and every Codex pass it launches carries them, and `drive.ts` adds them to a Codex pass command with no arguments of its own, keeping one that carries its own as written. The driver log's `pass args:` line names the words and their source. It follows `drive.pass_args`'s rules: a repository's file that sets it stops the drive naming the field, and it refuses the words Codex would read as the model (`-m`, `--model`, `-c model=…`), the prompt or a subcommand, the bypass, and a list that ends in an option without its value. `drive.pass_args` stays Claude Code's, and `--pass-args ''` now also keeps `drive.codex_pass_args` out of a Codex drive. The audit warns about a user file that sets it to a value a drive would stop on. See [a host's opt-in to bypass](plugin/CONFIGURATION.md#a-hosts-opt-in-to-bypass): the flag skips Codex's review of every hook source, so vet the hooks your Codex home loads first.

### Changed

- One retry for every tracker read: a read the tracker did not answer, or answered with a 5xx fault, is sent once more after a backoff of about a second, within the call's deadline, honouring `Retry-After`. The Linear transport had no retry and now has it; the GitHub and Jira transports sent a read up to four times on HTTP 429 and 503, and now send it at most twice, and never again after a 429. A write is never sent twice.
- A tick no longer exits 1 for a repository whose every failed read clears by waiting. A rate-limited read is no failure before its reset and is not counted in the failure ledger; an unreachable, timed-out or faulting forge or tracker fails the tick only once the repository's failures in a row reach `failures.notify_after`. The report shows the forge's last reading of that repository with its time and its age. A refused credential is told to a person at once.
- A forge or tracker that did not answer receives no further request in the same tick, and the next tick sends it one request alone before it reads on. The holds outlive the tick in `~/.local/state/jig/dispatch/unanswered.json`, and the tick's receipt names each held system (`unanswered`).
- The steward digest's kept summary of a pass's output now also replaces JSON Web Tokens, using the same list of credential shapes as the closing report.
- **Codex: the turn-budget hook is registered by `jig upgrade`, not shipped by the plugin.** Codex re-reviews a plugin's hooks whenever any file of the plugin changes, and skips them until it is approved again. The Codex plugin now ships none. `jig upgrade` adds one `PreToolUse` entry to `$CODEX_HOME/hooks.json` (`~/.codex` by default) whose command never changes and runs the installed plugin copy's guard, so approving it once with `/hooks` stands across releases. After this release, approve the guard once in each Codex home; until then it does not run there. Run `jig upgrade --codex` with `CODEX_HOME` set to give another home the entry. `jig uninstall --machine --yes` removes it. Claude Code is unchanged. **Consumer action:** required at machine. Run `jig upgrade --codex` and approve the guard with `/hooks` in every Codex home that runs unattended passes.

### Fixed

- Codex drive arguments now reject the `--yolo` bypass alias, preserve an already recorded command when current settings cannot be read, and report attached sandbox options accurately. **Consumer action:** none.

## [0.231.0] - 2026-11-14

### Added

- The plugin ships the first chapter of the [Jig Protocol](GLOSSARY.md),
  [protocol/drive-exits.md](plugin/protocol/drive-exits.md): every end
  state and exit code of a drive, with what each one means, for a program
  that reads how a drive ended without reading Jig's code, and the same
  values as JSON in `protocol/data/drive-exits.json`. The chapter is
  generated from drive-pr's own table of states, and Jig's build fails when
  the two disagree. `guarded-push.ts`'s exit `17` (a `hold-push` directive
  in force) is now part of that table, so no other exit can take the code.
  **Consumer action:** none.

### Fixed

- `jig dispatch` no longer launches a drive again, tick after tick, when
  `drive.ts` refused the last launch as a usage error (exit `2`) and the
  pull request's drive ledger has not changed since. The drive becomes a
  person's: one notice says which launch was refused and carries the drive's
  own message, which the dispatcher now keeps from the drive's error output on
  that exit. The next launch happens once the ledger moves, or when a person
  asks for a re-arm.
- `drive.ts --take-over` now takes over a drive whose ledger still names this
  working tree's own driver as running though no driver holds its lock: that
  driver ended without writing its stop, so the takeover goes ahead as a dead
  driver's and stops nothing. When the ledger names this clone's driver in
  another working tree, the refusal now names that tree and says to re-arm
  from there.
- `drive.ts --take-over` reads the held batch again after startup and reopens
  each hold as it stands then; a batch it cannot read again stops the takeover
  with exit `1` instead of reconciling over the earlier one.
- `tracker.ts update` and `create` now refuse to add a type or size label
  where the repository keeps that facet outside labels (GitHub's issue type
  or a field, Linear's estimate, a Jira field). The message names the
  facet's value and where it is kept. Taking such a label off an issue stays
  allowed, except on Jira, whose adapter refuses removing a label that is a
  `field_labels` value. Where the facet is kept in labels nothing changes.
  A caller that added such a label by hand sets the facet instead.
  **Consumer action:** none.
- The plugin's file map, the mechanisms page and the drive-pr notes on the
  turn-budget guard no longer say that Codex registers the guard from
  `hooks/hooks.json`: Codex gets it from the entry `jig upgrade` writes into
  the Codex home.

## [0.230.1] - 2026-11-14

### Fixed

- Repositories sharing a tracker scope and served people reuse one queue reading even when their state maps or facet settings differ, reducing repeated dispatcher requests while preserving each repository's interpretation. **Consumer action:** none.

## [0.230.0] - 2026-11-14

The turn-budget guard no longer asks Codex for a new approval with every Jig release.

### Added

- A one-time archive for worktrees made before marking began: right before
  removing such a worktree, `jig gc` copies its unmarked ignored content into
  `~/.local/state/jig/gc/archives/`, checks the copy, and names the archive
  in the receipt. Content larger than the new machine setting
  `gc.archive_max_bytes` (64 MiB by default, 0 to archive nothing), or a copy
  that fails, keeps the worktree. The `receipts` kind removes archives past
  `gc.receipts_days`.
- **Documented: unattended Codex passes and hook trust.** The Codex notes and the host's opt-in to bypass say that a headless `codex exec` runs only approved hooks, to approve the guard once per Codex home, and that a pass command typed by hand may add `--dangerously-bypass-hook-trust` where the host vets every hook its Codex home loads. Jig's own pass commands do not add it.

### Changed

- Jig's procedures write the files they never need again under
  `.context/scratch/`, and the drive's mailbox, foreground waits and intent
  chains tag their directories, so a finished worktree holds only marked
  working files.
- **Codex: the turn-budget hook is registered by `jig upgrade`, not shipped by the plugin.** Codex re-reviews a plugin's hooks whenever any file of the plugin changes, and skips them until it is approved again. The Codex plugin now ships none. `jig upgrade` adds one `PreToolUse` entry to `$CODEX_HOME/hooks.json` (`~/.codex` by default) whose command never changes and runs the installed plugin copy's guard, so approving it once with `/hooks` stands across releases. After this release, approve the guard once in each Codex home; until then it does not run there. Run `jig upgrade --codex` with `CODEX_HOME` set to give another home the entry. `jig uninstall --machine --yes` removes it. Claude Code is unchanged.

### Fixed

- `jig gc` no longer keeps every finished worktree because of Jig's own
  working files and a tool's cache. The `worktrees` kind sets aside ignored
  content whose writer marked it disposable: a directory holding a
  `CACHEDIR.TAG` (cache directory tag), `.context/scratch/`, and a drive's
  handoff. Any
  other ignored path still keeps the worktree, and the reason names it. The
  receipt lists each path set aside with its rule (`details.setAside`). See
  [the collector's rule](plugin/gc/README.md#ignored-content).
- The steward's digest now includes each target's workspace state, bounded
  pass output, linked open and merged pull requests and failing-check
  history on the head and base commits. Unavailable reads remain explicit,
  and pass output is quoted as untrusted data.
- Dispatched passes retain output even without a question, and a steward
  that ends without submitting leaves a cause in the outcome log.
- The steward's durable digest keeps only a redacted, bounded summary of pass
  output, and the output fields of a digest are erased once launch retention
  has passed.

## [0.229.1] - 2026-11-14

### Fixed

- A served Linear item whose assignment history names no user assignment (it holds no assignment of the person, or the assignment was made by an integration or an automation) is no longer read again on every dispatch tick. The answer is kept with the item's update time and reported with the same reason until the item changes; a failed or rate-limited history read is still read again on the next tick. **Consumer action:** none.

## [0.229.0] - 2026-11-13

### Added

- The `orchestrate` skill turns a large, loosely bounded topic into recorded decisions, a reviewed plan and started issues. One session stays with the person while separate sessions survey the tracks, maintain the plan and file work. **Consumer action:** none.

## [0.228.1] - 2026-11-13

### Fixed

- On Jira, a native priority can now be written with a scoped API token or an
  OAuth access token that the gateway refuses on `priority/search`: the
  adapter reads the site's priorities from `GET priority` instead, so
  `tracker.ts create` and `update` set the priority.
- `tracker.ts facet-stores` and the audit's tracker check now report a Jira
  native priority store that cannot be used, naming the priority and the
  reason: a name the site does not have, or a create screen of an issue type
  Jig files without the priority field or without that value.
- The note about the classic `read:jira-user` scope now appears only when the
  account read (`myself`) is refused for its scope, not on any other request
  refused with `scope does not match`.

## [0.228.0] - 2026-11-13

### Added

- The dispatcher checks each account's tracker credential before it launches
  a follow-up or a pickup. Once per tick for each account and tracker, it
  reads the repository's tracker headless, in the repository's checkout and
  the environment a pass on that account runs in. An account the tracker
  refuses, or whose read gives no answer in time (an operating system
  keychain waiting for an approval, a lapsed connection), takes none of
  those launches: they go to another account or wait. The dashboard shows
  one need per account for the whole host, `tracker-unreachable`, act
  Authorize, naming every repository it holds and the tracker's answer,
  instead of a failed pass for every pull request. A rate limit, a server
  error, the network or a configuration that opens no tracker holds
  nothing: the stage's own handling of them applies. A later passing check
  clears the need and the launches start. `preflight` in the machine's
  dispatch file names the checks: `[tracker]` by default, and `[]` turns
  them off ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).

## [0.227.2] - 2026-11-13

The decision record for calls to outside systems is renumbered.

### Changed

- The decision record for the outbound-calls rule is now [ADR-0021](docs/adr/ADR-0021-outbound-calls-are-governed.md), so the number no longer collides with another record. The plugin instructions link to the new number.

### Fixed

- Release tagging retries failed required checks once before leaving a release untagged; configure `changelog.release.rerun_failed_gates` to change the budget or set it to `0` to disable retries.
- The tag plan and release status keep reporting every untagged release even after a newer version is tagged. Older releases remain listed for manual tagging without triggering retries or holding newer tags back.

## [0.227.1] - 2026-11-13

### Fixed

- On Jira, the drive-ledger projection now sends the `issue_tracker.jira.blocked_fields`
  the transition into the blocked status carries on its screen with the move itself, so a
  workflow whose transition requires the blocker reason accepts the move instead of refusing it
  before the fields were written. Fields not on the transition's screen are still written by an
  update after the move, and the return move is unchanged. A move Jira still refuses names the
  transition, Jira's message, and which fields went with it.

## [0.227.0] - 2026-11-13

### Changed

- The dispatch dashboard draws each word the records give a closed set with
  one icon, always beside its word: the acts, the stages, where a coming item
  came from and what will happen to it, the Ready to merge lanes, the load
  gauges, an account's state, why a need waits, the answer states and the
  page's own controls. A family keeps one shape, so it still reads in
  greyscale and in [forced colours](GLOSSARY.md), the operating system's
  high-contrast mode that replaces the page's colours with its own: an act is a filled pill, a stage an outlined chip
  (its icon replaces the glyph it had), a source a dashed chip, and the rest
  a bare icon beside the word. A word two sets share with the same meaning
  keeps one icon, and the Help view lists every icon with its word. An account
  whose wall was never recorded now says "wall not recorded" instead of
  "behind a wall". **Consumer action:** none.

## [0.226.2] - 2026-11-13

The dispatcher reads a repository's pull requests in pages as large as the forge answers in time.

### Fixed

- A repository whose open pull requests each carry many check results could not be read at all. GitHub ends a query it has worked on for about ten seconds (HTTP 502 or 504); the dispatcher asked for fifty pull requests a page, and its fallback listing asked for every pull request's checks at once. Such a repository's turn failed on every tick, so it got no re-arm, follow-up or pickup. A page the forge runs out of time on is now asked again at half the size, down to one pull request, and the size that read is kept for the repository, so later ticks start from it. The kept size is tried larger again once pages answer quickly and an hour has passed since it last shrank. The comments query over merged pull requests shrinks the same way. The fallback listing is asked once more without the checks, which then read as unknown. The forge record says the page size where it is under fifty, and names both failures when neither read answers.

## [0.226.1] - 2026-11-13

### Fixed

- Isolate drive test subprocesses from the developer checkout so local branch state does not break the tests. Released plugin behavior is unchanged. **Consumer action:** none.

## [0.226.0] - 2026-11-13

### Added

- The dispatcher tells a stalled pickup's finished work from abandoned work. When a claimed item has no running session and an open pull request whose head is the branch of this host's launch of the item links it (`Closes <KEY>` or `Refs <KEY>`, as `do-item` writes it), the tick on the host that owns the repository moves the item from its in-progress state to `pr_open`, never to done, and comments on it naming the pull request. An item already in `pr_open` is not reported as stalled while that pull request is open. Where the repository names no `pr_open` state, or the open pull requests did not read, nothing moves and the stall need says why, naming the pull request where there is one. The rule reads the open pull requests the tick already reads, so it makes no forge request of its own; `jig dispatch` lists each move under the repository, and with `--apply` what it did.

## [0.225.2] - 2026-11-13

Jig states one rule for every call it makes to a system it does not control.

### Added

- [ADR-0021](docs/adr/ADR-0021-outbound-calls-are-governed.md): every call to a forge, an issue tracker or a reflection store goes through that system's governed transport, which reuses an answer before it sends, asks a budget the whole machine shares, bounds what one call can cost, records what it spent and fails as one of a closed set of classes. The glossary gains the terms (governed transport, budget record, cost ledger, failure class, cost ceiling), and the roadmap gains the item that builds it. Nothing a repository configures changes with this release.

## [0.225.1] - 2026-11-13

### Fixed

- On GitHub Issues, where priority is kept in a field rather than in labels,
  `tracker.ts update` now removes a leftover `priority:` label named in
  `removeLabels` instead of refusing it. Adding one is still refused, and the
  message names the field priority is kept in. Where priority is kept in
  labels, both stay refused, so priority still changes only through
  `priority`. **Consumer action:** none.

## [0.225.0] - 2026-11-13

### Added

- `dispatch.stalled_scope` (`claimed` by default, or `assigned`) decides
  which of the factory identity's claimed items the stall watch reads as
  pickups.

### Fixed

- `jig doctor dispatch` no longer passes while every tick fails. A tick that
  a throw stops before its act phase, such as one whose state database is
  refused at the start, now writes a failed receipt, so `jig status` and
  `jig doctor` read that tick rather than an older successful one. The
  `dispatch:last-run` check names the latest tick's failure reason and, when
  more than one tick in a row failed, how many and since when.
- The stall watch no longer reads someone else's work as a stalled pickup.
  An item assigned to the factory identity in progress counts as a pickup
  only when a launch record of the host or a claim marker took it.
  `dispatch.stalled_scope: assigned` keeps the wider watch, for a repository
  whose identity nobody else uses. A double claim is still reported for any
  claimed item.
- An item a person held with `jig:hold` (or the human-in-the-loop or
  manual-operations label) in a served person's queue or the ready pool, and
  then released, is picked up again at the next tick. Before, the record of
  an earlier pickup that ended without claiming it kept holding it until the
  item left the dispatch states. A claimed item's record, and the record of
  a pickup that finished (`done`), still outlive a hold.

## [0.224.3] - 2026-11-13

### Fixed

- The audit now probes configured Jira and Linear facet stores and reports
  stores that cannot be used, including missing Jira fields or issue types
  and Linear size estimates disabled for the team. Configured GitHub store
  failures are also reported; a probe the tracker could not answer is a
  warning, not an error. Default-store detection advice remains specific to
  GitHub. The Jira probe also shows the open issue counts for the project and
  its configured pool issue-type scope, counted as the pool read counts.
  **Consumer action:** none.

## [0.224.2] - 2026-11-13

Reading who made a Linear assignment costs a tenth of the query complexity it did.

### Fixed

- The assignment-history and state-history reads asked Linear for each history entry's user together with the user's teams, with no limit on the team list. Linear prices an unlimited list at its default page of 50 for every one of up to 100 history entries, so one history read cost about 6,000 points of the credential's hourly complexity limit (3,000,000), where the same read with the list limited to the one team it is filtered to costs about 600, with the same answer. A served queue that re-reads a dozen assignment histories every tick therefore spent most of the complexity Linear refills in the tick interval, and the dispatcher's reads were held back at the `tracker_share` floor.

## [0.224.1] - 2026-11-13

### Fixed

- Test scratch can be collected after a killed runner when persistent fixture registrations prove its holders gone. Registrations survive removal and recreation of the scratch root, but a replacement legacy owner cannot claim an earlier registration. Unknown native child trees, incomplete launches and legacy scratch remain retained with their reasons. Declare the test directory prefix and refresh the collector's confirmed bounds to include it before collection.

## [0.224.0] - 2026-11-13

A repository's `ci.log_command` runs the program the default branch holds, not the copy in the pull request it repairs.

The dispatcher no longer waits an hour for Linear after spending its share of the rate limit.

A cold read of a served Linear queue no longer costs about three requests for each issue of an epic.

### Added

- `file-deferred.ts` (resolve-review-comments) files a deferred finding into a
  repository whose label taxonomy requires a group beyond the size, such as a
  `repo` group: it takes that group's label from the change-area catalog's
  areas covering the file the finding's review thread is on. A finding whose
  group it cannot derive with certainty (a summary finding, a file no area
  covers, or areas carrying none or several of the group's labels) stays in
  the pull request's `## Deferred` section for a person, the run's output
  naming the group, and the other entries are filed instead of the run
  stopping on the tracker's refusal (exit 3 rather than 1). A label taxonomy
  that fails its lint now stops the run before anything is filed, as no
  tracker can file (exit 3), rather than at the first filing (exit 1).

### Changed

- **Breaking:** the copy holds tracked files only. A `ci.log_command` that relied on something installed or generated in the working tree (`node_modules`, build output) no longer finds it, and the copy is not a git checkout, so `git` and `gh` do not find the repository from its working directory. **Consumer action:** required at configuration. Make the command self-contained, or have it install what it needs and give `gh` `-R <owner>/<repo>`; a script that imports only Bun's built-ins and files in the repository needs nothing. **Detect:** `config:ci.log_command`.

### Fixed

- Linear's request and complexity limits refill continuously, but the machine's request budget treated the dispatcher's share as spent until the reset Linear names, which is always an hour after the last answer. A tick that took the window down to its share floor (`tracker_share`, 50% by default), such as a cold read of a large queue, therefore stopped every tracker read of the dispatcher for an hour, though the refill brings the window back above the floor in seconds when it was only just below it. The budget now counts the refill of each window since it was last read, never past the window's limit, and the tick's reads resume as soon as the window is back above the floor, however long that takes for a larger deficit. A window that resets whole keeps waiting for its reset.
- The issues the served walk reads by key (an epic's children, blockers, a plan's steps) now come with their relations and parent in the same paged request (`queueIssuesByKey`, 25 issues a page), where the walk read each issue's relations in two requests of its own, and what a batch carried of a parent is kept for the next tick. After a plugin upgrade or a cleared cache, the first read of a large queue costs a request per 25 issues instead of three per issue; assignment history is still read once per assigned issue, and an issue with more relations than a page holds is still read on its own. An issue the batch does not hold is read on its own.

### Security

- `ci.log_command`'s text was already read from the default branch, but it ran with the pull request's checkout as its working directory, so a script the repository keeps (`bun scripts/ci-log.ts`) ran as the pull request's author had edited it. It now runs in a temporary copy of the default branch's files, made from the same commit its text was read from without touching the repository's index, working tree or branches, and removed when the read ends. A copy that cannot be made fails the read; the command never falls back to the working tree. The copy is made under `$JIG_HOME/tmp`, in a scratch repository that reads the clone's objects, so no hook, filter, replacement object or attribute of the working tree or the clone's configuration applies and the git calls carry no tracker or forge token, and one copy serves every failing status of one read.

## [0.223.5] - 2026-11-13

### Fixed

- The records inventory (`plugin/RECORDS.md`) says the drive ledger is written at version 2, envelope and `ledgerVersion` alike, when it records a person's stop, and at version 1 otherwise; and it names the tracker claim marker among the records that carry the record envelope.
- The mechanisms map (`plugin/MECHANISMS.md`) says what happens to a failed follow-up: one of this host's that stopped on a routine question runs once more with the class's standing answer, within the pull request's recovery budget and unless it was already a run again, and any other failure waits on a person, whose **Run it again** deletes its marker and **Record it done** marks it done and sets the followed-up label.
- The plugin README's `jig ask` field table lists every act a station can wait on a person for under `waitsOn`, as `jig ask` prints them, and a test fails when that list and the code's disagree.
- GLOSSARY.md has one entry for the files `jig gc` and Jig's plugin for Orca share, **Launch guard record**, which the documents now use throughout, and an entry for the **Line**, the row of stations a work item passes through.
- `jig gc` no longer leaves a worktree with a detached HEAD `unverified`
  on every run when no drive recorded it, such as an implementer's tree
  that `do-item` released or a checkout the dispatcher detached. gc now asks
  the forge for the pull requests that hold the HEAD commit and runs the
  same proof a branched worktree gets: a tree whose commit a merged pull
  request holds and that holds nothing else goes on to the later checks,
  and one with commits no remote branch and no merged pull request's head
  holds is kept. A drive's tree record still decides while it describes the
  head. The reason names the pull request and whether the record or the
  forge named it ([plugin/gc/README.md § Detached
  worktrees](plugin/gc/README.md#detached-worktrees)).

## [0.223.4] - 2026-11-13

### Fixed

- `jig ask --thread` shows `rearm` dispatch label requests alongside `drive` and `hold`, with who requested the restart, when, and when the label came off. **Consumer action:** none.
- The Jira adapter no longer names the account scopes a token needs when Jira
  refuses a dead, expired or invalid token. The scope hint now appears only
  when Jira's answer says a scope does not match; any other 401 or 403 gets
  the credential guidance alone.

## [0.223.3] - 2026-11-13

### Fixed

- A Codex drive pass no longer loses a long step between starting it and
  waiting on it. Codex's default Linux sandbox ends the processes a tool call
  started when the call returns, so drive-pr's foreground wait
  (`foreground-wait.ts`) now refuses to launch under Codex as a conservative
  policy, exit `4`, before starting anything, and names the
  way to run the step there: `exec_command`, then `write_stdin` on the same
  session until the command exits
  ([drive-pr § Driver pass](plugin/skills/drive-pr/SKILL.md#driver-pass-you-are-headless-and-one-shot)).
- A foreground wait whose runner was lost (exit `21`) now says so and shows
  at least the command's last 4 KiB of output, repeating what an earlier
  wait already showed, or says that the runner wrote no log at all.

## [0.223.2] - 2026-11-13

### Fixed

- The Jira token command's renewal is now covered by tests: after a renewed
  token is refused the adapter stops running the command, and it renews again
  once a renewed token has been accepted and later refused.

## [0.223.1] - 2026-11-12

### Fixed

- The dispatcher checks the steward's cadence and hourly cap before reading the queue for its digest, so a tick the cadence or the cap rules out reads nothing for it. The digest reuses the queued items the tick already read, and reads the rest only while the tick's deadline leaves room for the launch's preparation and the launch: when time runs out or a read fails, the steward waits for a later tick instead of holding up the tick.

## [0.223.0] - 2026-11-12

### Added

- The tracker interface attaches a file to an issue on every adapter:
  `tracker.ts attach "<KEY>" --input <file>` attaches it and, with
  `replace`, then removes the older attachments of the same file name or
  title once the issue lists the new one; `tracker.ts attachments` lists an
  issue's attachments and `tracker.ts fetch-attachment` saves one. Linear
  and Jira upload the file to their own file store. GitHub Issues has no
  file upload, so the file's text goes in a marked comment when it fits one,
  or the comment links a copy the caller already hosts; anything else is
  refused (exit `3`) with nothing written
  ([EXTENDING.md](plugin/EXTENDING.md#issue-tracker)).
- `reconcile_parent_status.ts` reads the tracker interface's answers for an
  epic and its children (`{ issue, parent, children, complete }`), so
  `do-item`'s parent-status reconciliation gives the same verdict on every
  adapter, on its native path too.

### Changed

- `/jig:decide` and `/jig:explain` attach their sheets through
  `tracker.ts attach` instead of Linear's tools, and say what happens when
  a tracker can only link a sheet or cannot hold it: the sheet stays a local
  file and the comment says so. The sheet renderers' `render` summary now
  carries the sheet's `path` and `replace: true`, and is what `attach`
  reads. `/jig:decide` regenerates a ruled sheet from the one `tracker.ts
  fetch-attachment` reads back.

### Removed

- `decision-sheet.ts stale-attachments`: `tracker.ts attach` removes the
  older sheet itself, and only once the issue lists the new one.

## [0.222.1] - 2026-11-12

### Fixed

- The Jira audit reach check verifies the credential before checking the project, so refused credentials report credential guidance and token commands can refresh a stale token.
- Jira token commands that exceed the request deadline report an unavailable broker with the variable name. Once Jira refuses a replacement token, the process stops renewing the command on later requests; a cancelled replacement request remains retryable. Audit tracker checks preserve the command-specific timeout guidance.
- `get_issue.ts` reports refused or unreachable tracker reads as unreadable, without key or team suggestions. Its JSON distinguishes `read-failed` from `not-found`, while both keep exit 2 and `found: false` for existing callers.

## [0.222.0] - 2026-11-12

### Added

- `do-item` resolves proposed commands from a `Verification` section, including code blocks, with a configurable `specs.verification_section` heading. The implementer reviews each command before running it and records selected commands as evidence.

## [0.221.2] - 2026-11-12

A Linear served queue no longer spends the tracker's whole hourly request budget on one read.

### Fixed

- The batch read of issues by key and the change probe asked Linear for `{ team, number }` groups inside an `or`, and Linear answers that by matching the team's every issue. Each batch then paged through the whole team (about 200 requests for a team of 10,000 issues) and the probe never found "nothing changed", so a tick after each reset spent the dispatcher's share, and the tracker stayed walled until the next reset. Each group is now `and: [team, number]`: a lookup of up to 50 keys is one request when Linear returns them all (a key it does not return, or one that is not a key of the team, is read on its own), and an unchanged queue costs one probe request.
- A batch read that pages past the pages its keys can fill now stops with an error instead of reading on, so a filter Linear stops honouring cannot walk a team again.

## [0.221.1] - 2026-11-12

### Fixed

- A repository that `jig dispatch` rarely wakes no longer keeps asking a
  person about failing ticks long after their cause is gone. A tick that
  read the repository and exited 0 now quiets that repository's wake-up row
  in the failure ledger: the row keeps its count, but nothing notifies it
  or lists it as escalated until a wake-up of that repository fails again,
  which counts on from where it stopped.

## [0.221.0] - 2026-11-12

### Added

- The workspace launcher supports GitHub Issues beside Linear, including issue numbers, keys and web addresses, with repository routing and separate context caches for each GitHub repository.

### Fixed

- Launcher cache files and Herdr kickoff claims use `issue-123` for a GitHub key such as `#123`, while preserving team keys.
- The Jira adapter's error when no credential is set says that
  `JIRA_BEARER_TOKEN`, and the token `JIRA_TOKEN_COMMAND` prints, may be an
  OAuth access token or an API token with scopes, as the configuration
  reference says. It said an OAuth access token only, so someone holding a
  scoped API token read it as the wrong kind of credential.
- When Jira refuses the adapter's read of the account it acts as, or says a
  token's scope does not match, the error now names the scopes a scoped or
  OAuth token needs for that read: the classic `read:jira-user`, or all of
  the granular `read:application-role:jira`, `read:group:jira`,
  `read:user:jira` and `read:avatar:jira`. Before, it said only to check the
  credential.

## [0.220.0] - 2026-11-12

### Added

- `issue_tracker.labels.epic_types` (optional, Jira and GitHub) lists issue
  types, such as `[Epic]`, whose issues are epics as if they carried the epic
  label: they need no size, a batch never takes them, a served claim walks
  their children and their closing waits for an acceptance verdict. A read
  of the issues carrying the epic label takes them too (on Jira
  `labels = "epic" OR issuetype in (…)`, on GitHub a second read by issue
  type), and the label is never written on them. `get_issue.ts` prints
  `isEpic` for every issue, and `tracker.ts labels` prints the list beside
  `epic`. Linear has no issue types, so there it marks nothing; unset, an
  epic is the label alone, as before.

### Changed

- Every skill now asks one test whether an issue is an epic, the tracker
  interface's `isEpic`, so the epic label matches ignoring case everywhere,
  as the filing check and the weekly sweep already did.

## [0.219.0] - 2026-11-12

### Added

- A change note's entry can say what the change asks of the people who use
  the release, as a **consumer action** after its description:
  `**Consumer action:** required at configuration. Rename the key.`, with
  the strength (`required` or `advised`), the levels (`machine`,
  `configuration`, `instructions`), an instruction of at most 400 characters
  and optional `**Detect:**` hints (`config:`, `text:`, `file:`,
  `plugin-source:`); `none.` says it asks nothing and `retracts <id>.`
  withdraws an earlier one. `/jig:changelog`'s check now refuses a malformed
  declaration in any note, and with the new `changelog.consumer_actions: true`
  it also requires one on every breaking entry a branch adds and refuses a
  near-miss marker or a `**Detect:**` with no declaration. The form is in
  the [changelog skill's guide](plugin/skills/changelog/README.md#consumer-actions).
  **Consumer action:** none.
- `changelog.consumer_actions_record` names a file the release step derives
  from the changelog's released sections in every release: each consumer
  action with its id, for a tool to read without the changelog.
  `consumer-actions-record.ts --check` fails when the committed file is not
  what the changelog derives, and `--write` regenerates it. The plugin now
  ships Jig's own record, `plugin/consumer-actions.json`, which lists the
  actions of every release from this one on. **Consumer action:** none.

### Fixed

- `/jig:jig`'s bug reporter now creates the Jig bug it files with the issue
  type Bug in the same call, instead of in an edit afterwards, and files it
  with no `bug`, size or priority label, which Jig's repository keeps in
  fields. A draft that carries such a label (a type, a priority or a size) has
  it dropped, and the reporter says which. Where the account cannot set issue
  types the report is still filed and the reporter says the type was not set.

## [0.218.1] - 2026-11-12

### Fixed

- An unattended review drive no longer reverses what a person decided in a
  review thread. A bot's finding that argued against a person's ruling
  could be accepted and fixed once the person's thread was resolved,
  since the triage only looked for an earlier outcome token, and a person's
  thread answered with a plain "done" carries none. Now a person's thread,
  open or resolved, binds every later round. A finding whose fix would
  undo, narrow or contradict it goes to the review arbiter. The arbiter
  rejects it when it re-argues what the person settled, and escalates it
  under `human-thread` when it raises something the person did not settle.
  `drive-pr`'s `triage-thread.ts` refuses (exit 5) a fresh `accepted` reply
  to a bot's thread on a file that carries a person's thread, printing the
  person's words, until the arbiter's `fix-now` ruling on that thread is
  recorded with the time its context was gathered (`contextAt`) and no person has spoken or edited a comment on the file since. The triage rubric, the arbiter and M7's human-in-the-loop
  registry template say so.

## [0.218.0] - 2026-11-12

### Added

- Every tracker value map takes a list of names per value, read in any of
  them and written as the first; a plain name keeps its meaning. A Jira site
  with more priorities than Jig's four reads each as one of them
  (`issue_tracker.jira.priorities: { urgent: [Blocker, Critical, Highest] }`),
  a closed state reads from any of its resolutions
  (`issue_tracker.jira.resolutions: { canceled: ["Won't Do", "Won't Fix"] }`),
  and a type, priority or size kept in issue types, fields or labels reads
  from several (`issue_tracker.facets.type.values: { feature: [Story, Improvement] }`),
  as do `issue_tracker.github.priority_labels`. A name listed for two values
  is refused when the configuration is read
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#issue_tracker)).

## [0.217.0] - 2026-11-12

### Added

- The dispatcher can pick up from a ready pool: set `dispatch.pool.states`
  and the unassigned open items in those states (inside
  `issue_tracker.jira.pool_issue_types` on Jira) are pickups beside the
  items assigned to `dispatch.identity`, ranked by the queue's rules. An
  item is picked up only when the latest move into its state was made by a
  person who can write to the repository (its creator, where it was created
  there; on Jira never an app's account, Jira Automation's included); an
  item anyone else made ready shows in the Queue view with who moved it and
  never starts. An item with an open blocker (on Jira, through any link type
  `issue_tracker.jira.link_types` configures), or one that cannot be read,
  waits, the Queue view naming the blocker, until the blocker closes. The
  pickup's claim assigns the item to the factory identity,
  so `do_item.preflight_command`, `do_item.claim_from` and the claim marker
  apply. A pool is refused without `dispatch.identity` and without
  `do_item.claim_marker: true`, the token that decides between hosts taking
  from the same pool. On GitHub, a pool state on a board needs the
  `Status` field, whose changes GitHub records.
- The tracker interface reads a ready pool on GitHub Issues, Linear and
  Jira: the open issues assigned to nobody in given states
  (`unassignedIssues`), and who made an issue's latest move into its
  current state (`stateChangedBy`), with that person's trust as
  `assignedBy` judges an assigner.
- The audit warns when `dispatch.pool.states` names a state
  `do_item.claim_from` refuses.

### Fixed

- The dispatcher reports a refused steward record only on the tick that refuses it and skips stored digest reads for settled records. Continuing needs keep their steward framing, and retained records still witness the decision.

## [0.216.0] - 2026-11-12

Every need on the dispatch dashboard's Needs you is now a framed decision a person answers in a word, and the dispatcher carries out the option they choose.

### Added

- A dispatched follow-up's or pickup's pass that stops for a person frames what it asks and records it with its result: `jig dispatch result <record> <token> failed --decision <file>` takes a `parked-decision/v1` record, checked as a drive's park is, and keeps it with the result and its digest. The need it raises carries that decision; a pass that cannot frame still ends on its `Question:` line, whose words still show ([Every need is a decision](plugin/README.md#every-need-is-a-decision)).
- For the needs the dispatcher finds itself it frames the decision from the facts that identify them, with options it can carry out: a failed follow-up (Run it again, Record it done), a stalled pickup or an unframed pickup question (Release the claim), a checkout an unlisted tree holds (Detach the checkout, only when it is idle), a drive handed to a person (Re-arm the drive), a stuck launch record (Clear the record), each with Leave it to me. The line's decisions name the station that answers them, its address and where the answer comment goes (`LineDecision.answer`), and `shared/decisions/station.ts` holds the answer format every surface imports.
- `jig send followup@…`, `pickup@…` and `drive@… answer <key> --approve|--choose <option> --decision <digest>` answer a need's decision with the same comment a person can type on the pull request or forge issue.
- The tick on the host that owns the repository reads those answers and carries out the chosen option once, after checking again that it still may (the stage is on, no hold label, the marker unchanged, no session holds the work, no open pull request carries the item, the checkout idle), and otherwise refuses with the reason the need shows. It counts only answers that name the decision's current digest, from authors the forge vouches for and never its own login. A session it starts on an answer is handed the option chosen, narrowed by the person's note. The state database gains the `station_answers` table and the launch record's `result_decision` column.
- `file-issue`'s weekly sweep can leave issues where they are: with
  `file_issue.sweep.move: false` in `.config/jig.yaml`,
  `check-fields.ts check --yes` posts its comment on each incomplete issue
  and moves none back to triage, for a lane where only a person may move a
  ready issue back. An issue that already carries the comment's marker is
  passed over before the run's budget of 50 is counted, so a second run
  neither comments on it again nor spends its budget on it. `file_issue` is
  a new configuration section, documented in CONFIGURATION.md and checked by
  the audit.

### Changed

- A need that carries a framed decision takes its act from the decision's class (the dispatcher's own framings read Decide), in place of the cause's act or a steward's proposed one.

## [0.215.0] - 2026-11-12

### Added

- Jira workflows can use state names per issue type through
  `issue_tracker.jira.states_by_type`. Each type overlays the repository's
  state map; `null` marks a state absent, so its move is skipped and reported.
  Parent roll-up uses each child's workflow and the parent's own target,
  and `tracker.ts states` prints every configured type's effective map.

## [0.214.2] - 2026-11-12

### Fixed

- `drive-pr`'s foreground wait (`foreground-wait.ts launch`) now returns only
  once its runner has started the command, or settled without starting it.
  It used to return while the runner was still starting up, so a
  cancellation of the pass's recorded runners that began right after the
  launch could end the runner just before it started the command, which then
  ran on with nothing supervising it. On Windows a drive cancels a pass's
  runners that way when the pass ends or is stopped; on other systems the
  stop signals the pass's process group, which the command is in.

## [0.214.1] - 2026-11-12

### Fixed

- Jira and GitHub tracker reads retry HTTP 429 and 503 responses up to three times, respecting Retry-After, cancellation and the original call deadline. Read-only searches can retry; writes never do. Credential rate-limit holds continue to prevent requests before their reset.
- GitHub tracker reads correctly parse headerless responses emitted with mixed line endings by the GitHub CLI.

## [0.214.0] - 2026-11-12

### Added

- `jig dispatch dashboard --access` prints the address of a private-network
  front, and a QR code of it, for opening the dashboard from a phone. Name the
  front's token-free HTTPS address as the new `dashboard.front` setting in the
  machine's dispatch file (accepted only with `require_token: false`, and
  never with a user name, password, query or fragment; it is printed as
  configured, so it must carry no token in its path either). `--access` then
  prints that address as text and, on a terminal wide enough to draw it, a QR
  code of the same address beneath it, black on white in colors it sets
  itself, or in plain characters under `NO_COLOR`. The code carries no token:
  the front still signs the viewer in. Without a front, `--access` prints the private URL as
  before, draws no code for it, and says on standard error how to set one up.
  The QR code is drawn by the plugin itself, with no program to install. See
  [CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)
  and [the phone-access guide](plugin/phone-access.md).

## [0.213.1] - 2026-11-12

### Fixed

- CONFIGURATION.md's `accounts[].vendor` now says a drive's pass on a
  `codex` account runs on the standard tier of `routing.models.codex` (by
  default `terra`, given as `gpt-5.6-terra`), the tier name routing uses,
  rather than the execution tier.

## [0.213.0] - 2026-11-12

### Added

- `do-item`'s `scripts/linked-pr.ts` reads whether each item's linked pull
  request merged, finding it through the pull-request link in the item's
  comments or the `Closes <KEY>` / `Refs <KEY>` line in a pull request's
  body. A read that fails answers `unreadable`, which never moves an epic.

### Changed

- A tracker with one review status, where `issue_tracker.states` gives
  `pr_open` and `in_review` the same name, no longer keeps its epics in
  progress after every child has merged. `do-item`'s parent roll-up (Step
  5a, which `work-batch after-merge` and the post-merge follow-up run too)
  reads each child under that name by its linked pull request: merged into
  the integration branch, it counts as `in_review`, merged and parked; open,
  missing, or unreadable, it counts as `pr_open` and keeps the epic in
  progress. With `do_item.post_merge_state: in_review`, an epic whose
  children have all merged now rolls up to `in_review`. Distinct names read
  nothing from the code host and behave as before.

### Fixed

- Require an explicit tracker-comment association when a pull request has no issue-link line, so unrelated pull request mentions cannot advance an item.
- Require trusted authors for explicit tracker-comment association markers, regardless of repository-name casing, and ignore quoted or code-example association evidence.

## [0.212.1] - 2026-11-12

### Changed

- The Jira adapter's documentation, after a run against a live Jira Cloud site: `JIRA_BEARER_TOKEN` and `JIRA_TOKEN_COMMAND` take an API token with scopes as well as an OAuth access token, so a credential broker can hand out scoped tokens; `issue_tracker.jira.api_base` distinguishes Atlassian's documented use of `tenant_info` for finding a cloud ID from the lack of a versioned REST API contract, and says that an OAuth app reads the cloud ID from `oauth/token/accessible-resources`; and `issue_tracker.jira.link_types` says that a link type whose outward side means "has to be done before" reads as `Blocks` does and takes no `inverted`.

### Fixed

- `jig dispatch` no longer reports every item a served person has in
  progress as a stalled pickup. A person moves their own work and epics to
  in progress too, so a served person's item is watched for a stall only
  when a pickup of this host claimed it; the rest read as
  `claimed-by-person` and stay off the dashboard's needs. A dispatched
  pickup's `tracker.ts claim` notes the claim on the pickup's launch record
  as it lands, so a pickup that claims and ends between two ticks is still
  watched. Items claimed
  through `dispatch.identity` are watched as before.

## [0.212.0] - 2026-11-12

A served person's blocked items and assigned epics now keep the line moving.

### Added

- The dispatch dashboard's line now says which work each row is linked to
  and which tracker each repository uses, for the page and for any program
  that reads `jig dispatch line --json`. A pull request's row carries the
  tracker items its branch names, its description closes (`Closes`, `Fixes`,
  `Resolves`) or GitHub says it closes; an item's row carries the open pull
  requests that do; each repository carries its configured tracker adapter.
  The tick reads them from the query of open pull requests it already makes,
  which now also asks for each pull request's closing issues: one more of
  the forge's rate points per page of 50 pull requests. A row the tick could
  not tell about carries no links rather than an empty list. The page shows
  nothing new yet.
- Dispatch starts the open blocker of a served item that nobody has assigned, so the item stops waiting on work no one is doing. A blocker qualifies when it is open, not started, unassigned, in this repository's scope, not an epic and free of `hitl`, `manual-ops` and `jig:hold`; blockers of blockers are followed to three links, and a pulled blocker is never batched. The blocked item reads "waiting on #N (picked up first)", and a blocker that does not qualify is named with its reason, for example "(assigned to sam)". `tracker.ts claim` takes `--blocking <item>` for such a pickup and re-reads the item's authority and the live `blocked_by` chain before it assigns the blocker to the served person. GitHub Issues adds the served person and checks that the resulting assignee list contains only that person, refusing when a concurrent assignee remains. Linear and Jira assign first, then verify from history that they replaced nobody; when they find a replaced concurrent assignee, they conditionally make a best-effort restoration and refuse the pickup.
- An epic none of whose open children can start reports one reason: how many children it has and the first one's hold.

### Changed

- An assigned epic without an execution plan works one child at a time, the top-ranked one, and none while a child of it is in progress, as `do-item` works an epic. An execution plan that lists several eligible steps keeps its parallelism.
- A served item held by an open blocker names the blocker's assignee or state in the Queue view instead of only its key.
- A pulled blocker's claim re-reads the epic execution plans of the item it blocks, the blocker itself and every item between, with the plan block named by the default branch's configuration. A tracker that cannot assign still names each blocker's own reason.
- **Breaking:** development checkouts refuse databases in the operating-system
  user's live Jig state directory. Run an installed release for live operations,
  or use an isolated home or explicit database path for development. A legacy
  database newer than a reader must first be opened by a plugin that knows its
  full schema before additive compatibility is available.

### Fixed

- Jira verifies the credential before reading fields, issues or searches, so
  anonymous reads cannot look like missing data. OAuth tokens need Jira's
  classic `read:jira-user` scope, or the granular scope alternative, for that
  identity check; add the applicable set before upgrading a token that only
  read issues. Any refused Jira request names the supported environment
  variables and where to create an API token, while a timed-out token broker
  remains a temporary-unavailability error.
- The dispatch dashboard now ignores closing-key examples in Markdown code,
  recognises complete comma-separated closing lists, and leaves links unknown
  when GitHub returns only part of a pull request's closing references.
- The dashboard now treats adapter names that match JavaScript inherited
  properties as unknown adapter names.
- SQLite state records each migration's identity and refuses conflicting
  histories at the same version. Legacy databases are structurally checked
  before a baseline is recorded, so a missing dispatch result column is
  reported before a result write; existing divergent state still needs an
  operator's repair.

## [0.211.0] - 2026-11-12

### Added

- The drive reads the findings a review-object reviewer puts only in its
  review's body, never in a thread: CodeRabbit's outside-diff, nitpick,
  duplicate and follow-up comments. Each is a summary-only finding, listed by
  `summary-findings.ts` and answered with `answer-summary-finding.ts`, so a
  drive no longer converges with one unread. Every CodeRabbit nitpick now
  needs an answer before the drive converges, so expect a round to answer
  them. Every review on the pull request is read, since a later review does
  not repeat an earlier one's entries. An entry Jig cannot read (a section
  that declares more entries, or an entry id no entry read took) is reported
  as a finding to answer. Only a format a built-in reviewer profile names is
  read; CodeRabbit's is the first.
- An optional `blocked` state in `issue_tracker.states`, for a board that
  shows stopped work as blocked. With it set and the pull request state
  labels on (`dispatch.labels.enabled`), a drive that stops with only parked
  work left (the `jig:parked` label) moves each item its pull request links
  with `Closes <KEY>` or `Refs <KEY>` to `blocked`, with a comment naming
  each park's class (`autonomy.park_classes`) and its reason, and a marker
  recording the state the item left. Once the park is answered and the drive
  runs again, the item returns to that state. The drive moves the items when
  it writes its own state label, and the dispatcher's `--apply` run corrects
  them, under the labels' rules: only where the tracker disagrees, best
  effort, never on a pull request carrying `jig:hold` or `jig:held`. A stop
  blocks an item once, so an item a person moves out of `blocked` stays
  where they put it. A claim refuses an item in `blocked`, a served queue
  never offers one, `work-batch` reads it as started, the parent roll-up
  reads it as work in progress, and `dispatch.states` may not list it.
  Unset, nothing is read or moved.
- `issue_tracker.jira.blocked_fields` (`reason`, `since`): on Jira, the
  fields a blocked item gets, written when it moves to `blocked` and cleared
  when it returns.

### Changed

- The planned page for watching and steering the line, which grows from the
  dispatch dashboard, keeps the name dispatch dashboard: its design is now
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md), and the
  [phone access guide](plugin/phone-access.md) links there. The glossary
  entry Hub becomes Dispatch dashboard, and the commands, settings and
  record the design plans are named `jig dashboard`, `dashboard.*` and
  `operator-conversation`. Nothing that is built changes.
- NOTICE lists the Lucide icons that the dispatch dashboard design prototype pages carry, with their ISC licence file beside the prototype's other vendored code.

### Fixed

- The dispatcher's park counts include final resolution receipts when a pull request that held parks merges or closes between ticks. Missing receipts remain uncounted, and failed final reads retry on a later tick.

## [0.210.2] - 2026-11-12

### Fixed

- The Jira adapter refuses a `JIRA_BEARER_TOKEN` or `JIRA_TOKEN_COMMAND`
  credential for an Atlassian Cloud site (`*.atlassian.net`) when
  `issue_tracker.jira.api_base` is not set, before it sends a request, and
  says the setting is needed. Before, the site answered a bare `Jira API HTTP
  403`. A self-hosted site named in `JIRA_ALLOWED_HOSTS` is left alone, and a
  403 on its first request now names the credential variable.

## [0.210.1] - 2026-11-12

### Changed

- The planned page for watching and steering the line, which grows from the
  dispatch dashboard, keeps the name dispatch dashboard: its design is now
  [design/dispatch-dashboard.md](design/dispatch-dashboard.md), and the
  [phone access guide](plugin/phone-access.md) links there. The glossary
  entry Hub becomes Dispatch dashboard, and the commands, settings and
  record the design plans are named `jig dashboard`, `dashboard.*` and
  `operator-conversation`. Nothing that is built changes.

## [0.210.0] - 2026-11-11

### Added

- `drive-pr` reads an AI reviewer that submits pull-request reviews instead of
  a summary comment with a reviewed-SHA stamp (`review.reviewer_evidence:
review_object`). A review naming the head, or the reviewer's check run
  completed on the head with no later review, is a review of the head; a run
  titled `Review paused…` or `Review skipped…` stops the drive with
  `REVIEW_SKIPPED` (`22`), the reason naming which and quoting the title. On
  a draft the reviewer skips, the draft converges on its own work, and the
  drive marks it Ready and waits for that review
  ([terminal states](plugin/skills/drive-pr/references/terminal-states.md#a-reviewer-that-submits-pull-request-reviews)).
- CodeRabbit is a built-in reviewer: `review.reviewer_app: coderabbitai`
  alone sets its check name (`^CodeRabbit$`) and its evidence, for the drive
  and for the dispatcher's merge-ready board.
- `review.draft_skipping_reviewers` names the reviewers that skip drafts; the
  merge-ready announcement waits (exit `4`) until each has run on the head
  since the pull request was last marked Ready; the list is read from the base
  branch's file, never the pull request's own
  ([fields](plugin/CONFIGURATION.md#review)).
- `arm-drive.ts` refuses a configuration whose reviewer evidence the drive
  cannot read (`review_object` without `review.reviewer_app` where a reviewer is expected, or `sticky` for
  CodeRabbit), and the audit reports it as an error, rather than a drive
  waiting in `AWAITING_REVIEWER` until its timeout.

### Fixed

- The merge-ready announcement no longer vouches for a head a reviewer that
  skips drafts has not looked at since the pull request was marked Ready,
  where `review.draft_skipping_reviewers` names that reviewer.

## [0.209.0] - 2026-11-11

### Added

- The Jira adapter signs in with more than an account's email and API
  token. `JIRA_BEARER_TOKEN` sends an OAuth access token as
  `Authorization: Bearer`, and `JIRA_TOKEN_COMMAND` names a command that
  prints one, as `gh auth token` does, so a credential broker or vault holds
  the token and the environment holds only the command: the adapter runs it
  once per process under a deadline, runs it once more when Jira answers
  401, and names the variable when it fails. The first set wins:
  `JIRA_BEARER_TOKEN`, then `JIRA_TOKEN_COMMAND`, then `JIRA_EMAIL` with
  `JIRA_API_TOKEN`
  ([environment variables](plugin/CONFIGURATION.md#environment-variables)).
- `issue_tracker.jira.api_base` sends the Jira adapter's requests through
  Atlassian's API gateway, `https://api.atlassian.com/ex/jira/<cloud id>`,
  which OAuth access tokens and API tokens with scopes require; a token with
  scopes goes in `JIRA_API_TOKEN` beside `JIRA_EMAIL`. Only that address
  shape is accepted, redirects are still never followed, and `site` still
  builds every issue's link
  ([`issue_tracker`](plugin/CONFIGURATION.md#issue_tracker)).

## [0.208.0] - 2026-11-11

The dispatch dashboard can be installed on a phone as an app.

### Added

- The dashboard's page names a web app manifest (`/manifest.webmanifest`) and
  its icons (`/icons/*`), and sets a theme colour for each colour scheme, so
  Chrome on Android offers **Install app** for it. The installed app opens in
  its own window at the dashboard's root address, with no token in any address.
  A dashboard that asks for a token refuses the manifest with every other
  request without the token, so only a dashboard served without a token, behind
  an HTTPS front, is offered for install. The
  [phone access guide](plugin/phone-access.md#install-it-as-an-app) has the
  steps and the check.

## [0.207.0] - 2026-11-11

### Added

- A served person's epic children now start on Linear and Jira too. An
  inherited claim (`claim --for <person> --ancestor <epic>`) assigns the
  unassigned child, then checks the item's history to confirm the
  assignment replaced nobody. If it did replace someone, it puts them back
  and stands down. Neither tracker offers a write that applies only to an
  unassigned item, so before this the claim refused there.

### Changed

- `do_item.claim_marker` now serializes claims across hosts. The claim
  posts its marker before it writes the item's assignee or state, then
  reads the item's markers back. Of the markers posted within 10 minutes of
  its own, the earliest wins. A claim that finds an earlier marker, or that
  cannot post or read back its own, removes its marker and refuses (exit 3,
  `"why": "marker"`), with nothing written to the item. A claim that finds
  an earlier marker only after writing stands down (exit 4). Turn the
  setting on wherever more than one host picks up from one queue; left
  unset, claims serialize on one host only.
- With `do_item.claim_marker` set, a marker that cannot be posted now
  refuses the claim, where it used to leave the claim standing. The claim's
  `"marker"` JSON now reports `confirmed`: whether the read after the write
  confirmed that the claim still holds the earliest marker.
- A served batch pickup that the repository's start rules
  (`do_item.preflight_command`) refused for one member now holds only that
  member. The pass records `jig dispatch result <record> <token> failed
  --refused <updated-at> --key <item> --reason <reason>`, repeating
  `--refused` and `--key` for each member refused. The dispatcher holds each
  named member until its own `updatedAt` moves, and picks the rest of the
  batch up again without them. A single-item pickup, and a refusal recorded
  without `--key`, are held as before: on one time for the whole pickup.

## [0.206.0] - 2026-11-11

### Added

- `pull_requests.base_rules` chooses a pull request's base from the item's
  labels, for a product whose fixes land on a maintained release line: the
  first rule one of whose labels the item carries names the base, and the
  integration branch is the fallback. `pr-plan.ts branch` prints the base
  to cut the branch from, `pr-plan.ts open` opens against it, names the rule
  that chose it and refuses a base the remote does not have, and do-item
  cuts the branch from it. A label may come from a Jira field through
  `issue_tracker.jira.field_labels`, such as `fixversion:2.4` from Fix
  versions.
- `issue_tracker.jira.field_labels` reads a version field (Fix versions,
  Affects versions, a version picker) as one label per version, by its
  name, and selects by it in JQL. The audit now resolves every entry
  against the site, and reports a field it does not name once or whose
  values do not read as labels.
- `pull_requests.title_format: pattern` with `pull_requests.title_pattern`
  (`{key}` and `{summary}`, such as `{key}: {summary}`) for a team whose
  tracker key leads every title: `pr-plan.ts open` prints the title rendered
  for the issue, and the audit checks the pattern against the titles of the
  last thirty merged pull requests.
- `pull_requests.commit_prefix` (such as `"{key}: "`, the key read from the
  branch name) for an organisation that refuses commits without a tracker
  key on its protected branches. `drive-pr/scripts/commit-prefix.ts` rewords
  each unpushed commit that lacks it, merge commits included, and reports a
  pushed one. drive-pr's `finish-round.ts` runs it before every round's
  push, before anything records the head, and refuses the push (exit `9`)
  when the check cannot run; fix-ci, resolve-conflicts and do-item run it
  before they push.
- The audit warns of a base `pull_requests.base_rules` names that the
  repository does not have.

### Changed

- `pr-plan.ts branch` prints the base on a second line
  (`base: <branch> (<source>)`), and `--json` adds `base` and `baseSource`;
  a caller that read its whole output as the branch name reads the first
  line. With `pull_requests.base_rules` declared, `branch` and `open` need
  `--issue-json`.

## [0.205.0] - 2026-11-11

### Added

- A drive repairs CI that reports as GitHub commit statuses rather than
  GitHub Actions runs (Jenkins through its GitHub Branch Source plugin, for
  one). Its CI-repair pass is told each failing status with the page it
  links to (`DRIVE_PR_ROUND_FAILED_STATUSES`, beside the failed runs), and
  `/jig:fix-ci --pr <n>` reads every failing status on the pull request's
  head. Two `ci` fields serve such a repository: `ci.log_command` prints a
  status's failed log (it reads `{context, target_url}` on stdin, and exits 3
  when the log is gone), a command the repository supplies, run as its
  default branch sets it, and `ci.repair_skill` names the skill the repair
  pass loads first. The audit reports a `ci.repair_skill` that resolves to no
  installed skill. See [CONFIGURATION.md](plugin/CONFIGURATION.md#ci).
- `jig dispatch log --acceptance` reports, per repository and decision class,
  how many parked decisions the outcome log counted, how many were answered,
  how many of those took the recommended option with no note, and the median
  wait for an answer, over the parks that have been settled (`--jsonl` prints
  one JSON object a line, `--since` limits the period by the time the log recorded the park's end: its
  resolution, or for a withdrawn park the tick that noticed it) It is evidence for deciding whether a class should stay a
  person's; nothing acts on it.

### Changed

- A commit status in state `error` whose description says the build was
  aborted reads as cancelled, as a cancelled check run does: the drive waits
  for a new status and spends no CI-repair pass on it, and `fix-ci` leaves it
  out of the failures it reports.

## [0.204.0] - 2026-11-11

### Added

- `pull_requests.title_format: pattern` with `pull_requests.title_pattern`
  states a pull-request title that leads with the tracker key, for
  repositories whose protected branches refuse a commit without one. The
  pattern has the placeholders `{key}` and `{summary}`, each once, such as
  `{key}: {summary}`. `pr-plan.ts open --issue ENG-12` prints the title as
  `ENG-12: <summary>`, and the audit warns when fewer than 80% of the
  integration branch's last 30 commit subjects follow the pattern. Leaving
  `title_format` unset keeps today's derived convention.

## [0.203.0] - 2026-11-11

The dispatcher stays within a tracker's rate limit: a served queue costs a
handful of requests a tick instead of one per blocker and parent, and a
spent limit stops every request on the host until the reset.

### Added

- A request budget per tracker credential, shared by every process on the
  host (`~/.local/state/jig/tracker/budget.sqlite`, keyed by a hash of the
  credential). The Linear transport reads the request and complexity
  windows from every answer; Linear's `RATELIMITED` refusal, and a Jira
  HTTP 429, mark the credential limited until the reset, and no request
  leaves the host before it: the call fails at once with the reset time.
- `tracker_share` in the machine's dispatch file: the share of each
  window the tick's own tracker reads may use (default `0.5`), leaving the
  rest to the passes it starts and to people.
- One query per served queue on Linear: the assignments with their
  relations (and each related issue's state) and their parent (with its
  description), and one batched lookup by key for the rest, such as an
  execution plan's steps.
- A tracker change probe on Linear: one request asks whether any issue the
  last reading depended on, a child of one, or a new assignment changed;
  when nothing did the reading is reused whole, and it is taken whole again
  every 15 minutes. Every repository naming the same tracker, team and
  person shares one reading per tick. A served queue of 50 assignments with
  blockers and parents costs one request on a quiet tick and two or three
  when an issue changed, where it cost about a hundred per repository.
- `jig dispatch result <record> <token> waits --until <time>`: a pickup
  pass the tracker's rate limit stopped before it claimed the item records
  it (after the claim it waits within its deadline or records `failed`),
  and the item starts
  again after the reset with no question for a person. Tracker scripts exit
  `5` (`RATE-LIMITED until <time>` on stderr) when the limit refuses them.

### Fixed

- A tick that meets a rate-limited tracker reports the tracker once as
  limited until the reset, keeps showing the queue it last read, and its
  pickups wait, where every served item was reported unplaced and every
  tick kept sending the refused requests.

## [0.202.1] - 2026-11-11

### Fixed

- The drive state reaper retires the displaced file-lock quarantine entries of
  the releases before the database (`<lock>.stale.<generation>`) with
  `--delete`, instead of only reporting them: once no lock of the earlier
  layout is present, none of its state, lease, driver or claim files was
  written in the last 24 hours, and no entry is younger than that. A clone
  that was never imported is covered too. The README's upgrade section says
  when they go.

## [0.202.0] - 2026-11-11

### Added

- A guide for opening the dispatch dashboard from a phone
  ([plugin/phone-access.md](https://github.com/jig-harness/jig/blob/main/plugin/phone-access.md)):
  a private HTTPS address through Tailscale Serve, or through an
  authenticated reverse proxy without Tailscale or Orca, with no token in the
  address; the private-HTTP fallback and what it costs; the owner-only
  boundary; how to undo it; and a verification record. The record's rows are
  marked not yet run until a person runs them on a phone.

## [0.201.0] - 2026-11-11

### Added

- `jig ask … --thread --json` shows what a parked decision offers and what each person chose: a `question` entry from a framed decision carries its `key`, its [decision digest](GLOSSARY.md) and its `options`, each numbered with the recommended option first, and an `answer` entry carries its `key` and the `choice` it made with its `note`, or `free: true` for an answer in the person's own words, or `stale` with the digest of the earlier framing it named. See [plugin/README.md § Asking a station](plugin/README.md#asking-a-station-where-it-stands).
- The dashboard's Needs you card says what the answers that keep a decision waiting chose, and whether they are stale or [disputed](GLOSSARY.md), with the same options and choices `jig ask` shows for that park.
- When a re-arm unparks answered items, it leaves a [resolution receipt](GLOSSARY.md) for each in the drive ledger (`resolvedParks`, the last 10, or every one a single re-arm wrote when it unparked more): the park's key, digest and the time it was parked, the answers it consumed, the outcome and the times. `drive-state.ts unpark --stdin` writes them in the same change that removes the parks.
- The outcome log counts how each park left its ledger, on the host that owns the repository: `park-answered` (with the class, the answers' form, whether the recommended option was chosen, whether a note narrowed it and how long the park waited), `park-provisional`, and `park-removed` for a park that left with no receipt. A park raised and answered between two ticks is counted, and none is counted twice. See [plugin/README.md § The dispatcher](plugin/README.md#the-dispatcher).

## [0.200.1] - 2026-11-11

### Fixed

- The manual-operations label (`manual-ops` by default) is created purple, and
  a test keeps it apart from the red `jig:parked` and `jig:followup-failed`:
  a pull request that owes a step outside the code is not stopped or blocked.
  A repository that created the label in red keeps that color until someone
  changes it (`gh label edit manual-ops --color 5319e7`).

## [0.200.0] - 2026-11-11

### Changed

- A dispatched follow-up no longer fails on a step only a person can take
  after the merge (a live check against a real service, a rollout to another
  repository, an organization's setting, an operational action, a failed
  release gate): its pass reports the step as owed, files it, and records
  done. Two routine question classes join `local-leftover`: `person-owed`,
  answered by reporting and filing the step, and `drafted-items`, answered by
  filing the follow-up items the pass drafted. A follow-up that stops on
  either is run again once with that answer instead of waiting for a person.

## [0.199.1] - 2026-11-11

### Fixed

- `jig` launcher stops a plugin lookup cleanly when it receives a termination signal during startup.

## [0.199.0] - 2026-11-11

### Added

- The dispatch dashboard shows a parked need as one short row per decision: its question, its act where it differs from the card's, how it bears on another decision, the recommended option and the [pick](GLOSSARY.md), with the other options folded and the count of decisions and picks on the card. On the focused card, `1` to `9` pick an option of the current decision (`1` is always the recommended one) and move to the next decision with no pick, `h` and `l` move between decisions, `u` clears the last pick, `r` writes a note beside a pick or an answer in your own words, and `Escape` leaves that field. On a phone each option is a row to tap, and every key has a button. See [plugin/README.md § The dispatcher](plugin/README.md#the-dispatcher).
- The card's Copy, its `c` key and the palette copy one comment that answers every decision picked: `answer <key>: approve [<digest>]` or `choose <option>` with the framing's [decision digest](GLOSSARY.md), any `note <key>:` line, and an answer in your own words with the digest after it. With nothing picked, a card of one decision under a class Jig's acts table lists as Decide copies its approval when its recommended option can be undone and no earlier answer of it was dropped; any other card copies the starting `answer <key>:` lines as before. A pick under any other class, or of an option marked as one that cannot be undone, copies only on the second step, which first shows what it changes and costs; that step ends when a pick changes, a digest changes or the card loses focus. A held `c` takes only the first step, and a palette that closes having run nothing on the card ends it too. An answer that could not be sent (a note past 500 characters, say) holds the copy back and the row says why, as do your own words when the drive's readers would count them as a choice (`approve`, `choose Drop`): the row says to pick that option instead, as `jig send` refuses such text.
- A decision whose record names no single recommended option takes answers in your own words only, since the drive reads every answer to it as free. Picks, notes and own words are kept in that browser only, for 30 days after their last change, by repository, pull request, decision key, digest and the time the item was parked. A note goes when you pick another option. A decision framed or parked again drops them and its row says so, and the card then copies no approval for it until you answer again. The tick's line carries each waiting park's time (`parkedAt`) beside its digest.

### Changed

- The reply drafts beside a parked decision are replaced by the rows' own answers: a draft written before this version is not shown and is forgotten 30 days after it was last edited.

## [0.198.0] - 2026-11-11

A repository can now state its own rules for starting work, and every claim honours them.

### Added

- `do_item.preflight_command`: a command `tracker.ts claim` runs before it takes the claim lock or writes anything, from the repository root, with the item's `get_issue.ts` JSON on standard input. Exit 0 goes on; exit 3 refuses the claim with the command's first line of output as the reason; any other exit, more than 64 KiB of output, or a run past 60 seconds (`JIG_DO_ITEM_PREFLIGHT_TIMEOUT_SEC` sets the bound), refuses too. The claim reads the command from the default branch, never from a working tree on another branch, and runs it without the tracker and forge tokens. `do-item` (each selected sub-issue included), `work-batch` (which drops a refused member and names it) and a dispatched pickup all claim through it, so none has to remember to call it. See [the configuration](plugin/CONFIGURATION.md#do_item).
- The dispatcher holds a pickup the preflight command refused, showing the reason, until the item's `updatedAt` moves past the one the command saw; the pass records it with `jig dispatch result <record> <token> failed --refused <updated-at> --reason <reason>`.
- `do_item.claim_from`: the canonical states a claim may start work from. An item in any other state, or in a status that maps to no canonical state, is refused with nothing written (`claim` exits 3 with `"why": "state"`), in `do-item`, `work-batch` and served claims alike. Read from the default branch, like the command. Unset, a claim keeps its rule and is not limited to `dispatch.states`; `/jig:audit` warns when both are set and differ.
- `do_item.claim_marker`: a successful claim posts a marker comment on the item, a `tracker-claim-marker` record naming the session, the host (as a digest) and the branch, so other tools reading the tracker can tell which session holds it. Read from the default branch as well.
- The repository-command runner (`plugin/shared/repo-command.ts`) these use: a setting read from the default branch, a scrubbed environment, a deadline, bounded output and a one-line reason for any failure, for the facets command store to reuse.

## [0.197.4] - 2026-11-11

### Fixed

- Opening a workspace for a branch that another checkout holds no longer
  reports that checkout as in use when the idle check ran out of time. A
  command that reached its deadline just as it exited could read as having
  succeeded with no output, so the check took it for a busy checkout and a
  person was told of it; such a command now reads as cut short, and the open
  fails as an ordinary refusal that the next open retries.

## [0.197.3] - 2026-11-11

### Fixed

- The dispatch dashboard now shows each tracker item's title beside its key
  and links the key, on every card (Needs you, Running, Queue) and every
  History row. The dispatcher keeps the link and title the tracker listing
  returned on items the walk could not place, on claimed items, and on the
  outcome log's rows. For a record that kept no link, such as a row written
  by an earlier version, the page works the link out from another item link
  of the same repository's tracker, and only when it cannot does it say so,
  naming what is missing and where to look, in place of the old text about
  a tracker base no setting provides.
- A tick that finds a repository held by another tick no longer freezes the
  dashboard's line. Each repository's part of the line (its needs, queue,
  sessions and Ready cards) now comes from the newest tick that read it, and
  each tick the timer runs updates the rest, so the page no longer reports
  that the timer has not ticked while it runs. A repository no tick has read
  for longer than the timer's interval and its longest recent tick gets a banner naming it, when it was
  last read and why (another tick held it busy).

## [0.197.2] - 2026-11-11

### Fixed

- `jig dispatch` no longer re-arms a stopped drive at every tick when each
  re-arm fails before the drive moves its ledger. A re-arm that ended on a
  failing exit (other than a second driver's refusal or a usage-limit wall)
  is not started again while the pull request's head, its branch's head and
  the ledger's generation are the ones it launched at: the receipt shows the
  drive as needing a person, with why, and a person is notified once rather
  than at every tick. A change of either head or of the ledger lets the next
  tick re-arm it. The hold needs the heads recorded at the launch and the
  branch's head readable now; when either is missing, the next tick launches
  again.
- A drive whose pull request is behind its branch (the forge kept an older
  head after a push) now says so: its attach names the pull request's head
  and the branch's head and asks for the pull request to be closed and
  reopened, which makes the forge take the branch's head, and the
  dispatcher's notification names both commits and that recovery.

## [0.197.1] - 2026-11-11

### Added

- The drive status summary shows `[REFLECT DUE]` when the round needs reflection before triage.

### Fixed

- Reset preserves a live Ready-mark lease, preventing a duplicate Ready transition while its outcome is pending. Stale leases can still be cleared by reset.
- Drive remote checks now require a supported transport on the forge host before fetching or pushing. SSH aliases are resolved through local SSH configuration; local filesystem paths and matching repository names on another host are refused.
- Drive state writes distinguish published content whose directory durability is still pending from a failed write. Retrying inbox repair flushes the directory even when its content is already repaired.
- Fleet-health reports unreadable re-arm history even when the pull request contributes no other facts, and stops before sampling when its deadline expires during that ledger read.
- Remote verification reads each checkout's SSH transport configuration, so a drive cannot validate one checkout and fetch with another checkout's SSH command.
- Fleet health counts re-arms from the pull request's drive ledger as ceremony, with the configurable `ceremony.weights.drive_rearms` weight (default `1`). Handoffs remain unmeasured because their narratives carry no dated history.

## [0.197.0] - 2026-11-11

### Added

- `jig send drive@… answer <key> --approve` takes a parked decision's recommended option, and `--choose '<option>'` the option of that name, matched as the drive's readers match it; `--note '<text>'` adds a condition beside either. The dry run shows the option in full with its [decision digest](GLOSSARY.md) and prints the command to send, which names it with `--decision <digest>` and repeats any `--as`: a real send must name it, and writes nothing when the drive has framed the question again since. The comment carries the digest and the choice in its `drive-answer` record, still version 1. An answer that names no option, or two forms, is a usage error; an option the park does not offer is refused; and a free answer the readers would count as a choice (`approve`, `choose Keep`) is refused and pointed to `--approve` or `--choose`, so no choice is written unbound to the framing you read. See [plugin/README.md § Telling a station what to do](plugin/README.md#telling-a-station-what-to-do).
- `jig send drive@… answer --all --approve` approves every open parked item whose class Jig's table of [acts](GLOSSARY.md) lists as Decide, one comment per item, and leaves out, saying why, other acts' classes (Authorize, Merge, Reply), a repository's own classes, items another person answered, and items with no recommendation or no digest. Its dry run prints a [decision set token](GLOSSARY.md) of the items and their digests, and the real send, naming it with `--decision-set <token>`, writes nothing when any of them changed. When a post fails part-way, it prints what it sent, wakes the re-arm's tick for those, names what it did not send and exits `1`.
- The `operator` skill turns "approve 456's parked question", "choose Keep" and "approve them all" into those commands, run with `--dry-run` first.

### Changed

- `jig send … answer` no longer refuses an item someone already answered. A person who answers again replaces their earlier answer, which the send shows first; another person's answer is shown too, with a reminder that differing answers leave the item disputed and that a stale answer keeps it waiting.

## [0.196.0] - 2026-11-11

### Added

- **`tracker.ts migrate-relations [--dry-run]`** converts each legacy GitHub
  `related` comment into a native related link and marks the comment
  superseded, then reports what it converted. Run it again after a failure; it
  only does what is left. Run it once on each repository that used the old
  form.
- **`tracker.ts sync-plan-blocks <epic-key> [--dry-run]`** writes the
  dependency edges of an epic's execution plan as native `blocks` relations the
  tracker lacks, so a planner states a dependency in both places.
- The rule behind both is recorded in ADR-0015: parent, blocks, related and
  duplicate live only in the tracker's own relationships.
- An optional `pr_open` state in `issue_tracker.states`, for a board that
  separates work being written from work waiting for review. Once an item's
  pull request opens, `/jig:do-item` and `/jig:work-batch` post the comment
  linking it, then move the item to `pr_open`, before the drive arms. The
  parent roll-up reads it as work in progress, never as merged; a claim
  refuses an item in it; the dispatcher's stall and double-claim watch counts
  it as claimed where it has a name of its own; and `dispatch.states` may not list it. It may share its name
  with `in_review` on a tracker with one review status, and that name then
  reads back as `pr_open`: with `do_item.post_merge_state: in_review` too,
  an epic stays `in_progress` after every child has merged, until a person
  closes the children. Unset, no item moves there and nothing changes.
- `do_item.post_merge_state` (`done`, the default, `ops_pending` or
  `in_review`) and `do_item.post_merge_closer`: where the post-merge rule
  stops, for a team whose `done` means merged and verified by someone else,
  and who closes the item, for the closing comment. It applies to an item, each
  sub-issue, an epic's roll-up, `/jig:work-batch after-merge` and the
  follow-up. A value other than `done` needs `pull_requests.issue_link: refs`,
  and the configuration reader refuses it otherwise.
- `tracker.ts transition <key> <state> --post-merge`, which refuses a move to
  `done` that `do_item.post_merge_state` forbids, and `tracker.ts post-merge`,
  which prints the policy. A transition to `pr_open` where it is unset prints
  `skipped` and writes nothing.
- Parent reconciliation and `/jig:work-batch` now describe the policy-dependent
  no-close path when `do_item.post_merge_state` stops short of `done`, so
  extractable tails are moved without claiming that their epic or batch rows
  automatically close.

### Changed

- **GitHub: `related` is GitHub's own related link.** `tracker.ts relate "#a"
  related "#b"` now writes GitHub's related link (`addRelatesTo`) and no
  comment, and `relations` reads it from the issue's `relatesTo`. The comments
  earlier versions wrote (`<!-- jig:related … -->`) are still read as related
  links until they are converted.
- **Execution plans: the tracker's `blocks` may not contradict a plan.** Pickup
  and the dispatcher refuse an epic's plan when the tracker's `blocks` makes an
  issue wait for another that the plan puts after it, and name both issues.
  Remove the wrong side, or re-run the planner. A dependency the plan states
  and the tracker lacks is not refused.

### Fixed

- The dispatcher's steward pass now runs on a Claude Code account. Its skill
  was hidden from the `/` menu, and Claude Code refuses a slash-command
  prompt for a skill hidden that way, so every steward pass on a Claude
  Code account ended before it read the digest.

## [0.195.0] - 2026-11-11

Served items that no repository label places are no longer started by every repository that shares their tracker team.

### Added

- `serve_defaults` in the host's dispatch machine file names, for each tracker namespace, the one repository that starts served items carrying none of the repository labels. A namespace is `linear:<team>` or `jira:<site>:<project>`, so trackers that reuse a project key remain independent. The other repositories of the namespace leave such an item alone, and the launch-time recheck refuses it there. Documented in [CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file).

### Fixed

- A served item with no repository label was launched by every pickup repository that read its Linear or Jira tracker, each pass racing the others for the claim. Now only the tracker's default repository starts it; a tracker with no default has the item reported once as needing a repository label, and no pass starts. Items that carry a repository label still go only to that repository, and a GitHub repository reading its own issues is unaffected. A Linear or Jira repository that has `review.repo_label` and `review.taxonomy.repos` set now needs its tracker namespace named in `serve_defaults` for its unlabelled served items to start; until then each is held with that reason in the Queue view.

## [0.194.2] - 2026-11-10

### Fixed

- Parked decisions now carry a decision digest in their ledger and notification answer lines. Answers copied from an earlier framing leave the item parked with a stale-answer explanation; re-arms also wait when the published ledger has not caught up with local framing. Answers without a digest and legacy parks keep their time-based binding.

## [0.194.1] - 2026-11-10

### Fixed

- Dispatch dashboard recommendations render emphasis, code and links instead of displaying raw Markdown, with the same link and image restrictions as the whole decision.

## [0.194.0] - 2026-11-10

### Added

- **Implementation guidance in `do-item`.** `do_item.guidance` lists skills
  and notes by issue label and path, in the shape of `do_item.gates`, and a
  change area's new `implementation: { skills, notes }` adds the same per
  area. `determine_agent.ts` prints the union of what matches, with the
  matched areas' own notes, and `do-item` hands it to the implementing agent
  under `## Implementation guidance`. A guidance skill that resolves to
  nothing installed is named in the status message, and `/jig:audit`
  refuses it.
- **Issue labels and reviewers on the pull request.**
  `pull_requests.labels_from_issue` and `pull_requests.reviewers_from_issue`
  map the issue's labels, in any case, to pull-request labels and to
  reviewers (logins or `org/team`); a change area's new
  `pr: { labels, reviewers }` does the same for the pull requests that touch
  it. `pr-plan.ts open --issue-json <file>` adds them to the plan, shows
  where each came from, and stops naming a mapped label the repository does
  not have; the audit reports a missing `labels_from_issue` label too.
  Reviewers requested on a draft are notified once it is marked Ready.

## [0.193.0] - 2026-11-10

### Added

- A drive labels its own pull request whenever it writes its ledger, with no dispatcher needed: `jig:driving` once it arms, before its first round (removing `jig:drive` in the same write), and at its stop the state one exit table gives both the drive and the dispatcher: `jig:converged` while the head is the one it verified, `jig:parked` for a park, a stop a person settles or made, and a stop the dispatcher re-drives (which a dispatcher turns into `jig:stale`). The write is best effort: a refused write is reported on the drive's output and never changes its exit, and a pull request carrying `jig:hold` or `jig:held` is left as it is. See [CONFIGURATION.md § dispatch](plugin/CONFIGURATION.md#dispatch).
- A follow-up sets `jig:followed-up` or `jig:followup-failed` when it ends, whether the dispatcher ran it or a person did: the dispatcher's wrapper writes it once the pass's exit is recorded, `jig dispatch marker done` writes `jig:followed-up`, and the new `jig dispatch marker failed <PR> --comment <id>` writes `jig:followup-failed`, leaves the run's marker claiming the follow-up, and exits `1` when that label is not written.
- `jig dispatch labels [--repo <path>]... [--yes]` creates the state labels, with the manual-operations label and `automation`, once, without installing the dispatcher's job, and says which labels it created and which a person must create, each with its command.
- An optional workflow template, drive-pr's `templates/github/state-labels.yml`, replaces `jig:converged` with `jig:stale` on a push to the pull request, without waiting for the dispatcher.

### Changed

- The pull request state labels are one projection in the plugin's shared code, which the drive, the follow-up and the dispatcher all write through; each of them reads `dispatch.labels` from the repository's default branch, so a repository that only drives pull requests can turn the labels on, and every writer uses one prefix. With `only_labeled` on, a drive armed by hand now comes into the dispatcher's scope through its own `jig:driving` label.
- The dispatcher reads a pull request's drive ledger again just before it writes its state label, and leaves the pull request to a later run when the ledger changed since it read it, so a drive's label for a newer ledger is not replaced from the older one the run planned from.

## [0.192.0] - 2026-11-10

### Added

- **Jira: pools limited to issue types.** `issue_tracker.jira.pool_issue_types`
  (such as `[Task, Bug]`) limits every candidate pool and population the Jira
  adapter reads (the pools `work-batch`, `jig dispatch` and the queues pick
  from, the issues assigned to an identity, and the open population the facet
  census and `file-issue`'s sweep count, and the fleet metrics' unlabelled
  window) to those issue types, so a team that shares a large project with
  other lanes reads only its own items. Reads by key, an issue's children and
  reads a label defines are not limited. A type the project lacks is refused
  by `tracker.ts reach`, the audit's tracker check and before the first
  limited read. Unset, every type is read as before.
- **Jira: several link types per relation.** Each relation in
  `issue_tracker.jira.link_types` may name a list of link types, each a name or
  `{ name, inverted }`, such as `blocks: [Blocks, { name: "Depends", inverted:
  true }]`, for a site whose planning app records dependencies on a link type
  of its own. Every listed type is read and each edge reported once; a new
  link is written with the first; `inverted: true` reads a type whose outward
  side means "is blocked by". Every name is resolved against the site's link
  types and refused when it matches none or several, and a name may appear
  only once across the relations. A plain name keeps its meaning.

## [0.191.0] - 2026-11-10

### Added

- Answer a parked decision with `approve` for its recommendation or
  `choose <option name>`, optionally followed by a `note <key>:` condition.
  The drive receives the chosen option and decision. Other wording remains
  a free answer, and `jig ask` labels how it was read.

### Changed

- **Breaking:** new parks refuse option names that become identical after
  answer normalization or change when the public ledger redacts them.
  Rename colliding options and remove email addresses and account identifiers
  from option names before parking them.

### Fixed

- Re-arm, dispatch, `jig ask` and `jig send` read the same conversation and
  thread answers, using each person's latest edit. Conflicting choices or
  notes leave the decision disputed and notify the people involved; no
  item with a person's answer is decided provisionally.
- Preserve readable partial park answers, accept a thread choice with its keyed note, and keep structured choice options selectable and bounded in drive notices.
- Keep answer parsing, redaction, and dispatch ordering safe for punctuation, notes, duplicate companion entries, and repeated partial evidence.

## [0.190.2] - 2026-11-10

### Fixed

- Dispatch no longer starts a served person's item in the wrong repository's
  checkout. Where several repositories share a tracker team, each one's tick
  read every item assigned to a served person, so an item labelled for one
  repository could be launched from another's. An item that carries another
  repository's label (a `review.taxonomy.repos` entry other than the
  checkout's `review.repo_label`) is now left to that repository, both when
  the queue is read and again at launch; an item with no repository label, or
  one that also carries this repository's, is unchanged. A checkout that sets
  no `review.repo_label` keeps today's behaviour.

## [0.190.1] - 2026-11-10

### Fixed

- A served-person pickup on GitHub Issues no longer stops with "Field 'id' doesn't exist on type 'Assignable'" when the item has no assignee: the inherited claim's assignment now selects only a field the `Assignable` interface declares, so the claim goes through.

## [0.190.0] - 2026-11-10

Fixes and additions to the `docs`, `adr`, `change-areas` and `jig` skills.

### Added

- `docs`: `docs.index` shapes the generated `INDEX.md`: a `preamble` file kept
  verbatim above the listing, a `descriptions` line per category (or each
  folder's `README.md` description, with `descriptions_from_readme`), an
  `order` (`name`, `count`, or categories listed first) and `frontmatter`,
  with `last_updated` stamped. An index with frontmatter is held to the
  schema like any page. With none of these set, the output is unchanged.
- `adr`: `validate-rules.ts` takes `--interpreter=yaml`, or reads a top-level
  `interpreter: yaml` field in the catalog, for a catalog enforced by an
  interpreter that parses YAML. The comparison with the reference
  interpreter's line reading is then not made, so double-quote escapes and a
  block-list `exclude` pass, and the checks that hold for either reader stay.
  A rule with an `implementation`, `detector` or `pattern_<name>` field is no
  longer reported for lacking `pattern`.
- `change-areas`: `runCheck` takes `invariants`, keyed by the generic
  invariants' names (`graph`, `output-names`, `workspace`, `generated`), to
  exempt one or replace it with the composer's own check; `checkCatalog`
  takes the same map. An unknown name is refused.

### Fixed

- `jig`: the manual copy layout in the plugin README now lists the
  plugin-root files the skill reads, and the skill says where to read them
  when they are missing.
- `docs`: the reader no longer assigns a loop index inside the loop or uses
  two regular expressions with super-linear backtracking (SonarCloud's notes
  on the docs reader); what it reads is unchanged.

## [0.189.3] - 2026-11-10

### Fixed

- `jig dispatch` no longer stops a repository's turn with "issue_tracker.facets.size names a store, but the repository's label taxonomy has no size group" when the repository names a size store. The pickup planner reads the size values from the repository's own label taxonomy, as the tracker already does.

## [0.189.2] - 2026-11-10

### Fixed

- Review passes disable background tasks in Claude Code and report unfinished held fixes before another round is spent.
- The standalone review loop waits for the configured reviewer's evidence on the current head before reporting convergence.
- Accepted findings require a recorded triage-ladder verdict for their round, and thread resolution requires a later reply from the resolving login.
- Code-scanning severity metrics read the linked alert, support repository-specific mappings and keep unreadable alerts unknown.

## [0.189.1] - 2026-11-10

### Fixed

- Dispatcher ticks remove Electron's Node mode and crash reporter environment
  before starting child programs, so an Electron host does not change how those
  programs run.
- Before opening a drive workspace, the dispatcher verifies the pull request's
  head repository and commit, refusing mismatched remotes and stale checkouts
  before repository setup hooks run. Merged follow-ups can still recreate a
  deleted branch from the base.
- Dispatcher-launched drives preserve the tick's configuration layers across
  fresh terminal shells, including a custom or relative `JIG_HOME`.

## [0.189.0] - 2026-11-10

### Added

- An owner-host steward inspects stopped work and the assigned queue when
  its input changes, at most three times an hour. It proposes bounded
  recoveries, one fixed resume for a routine question, missing issue facets,
  queue tie order and clearer human needs; the next dispatcher tick applies
  its records under existing holds, account admission and recovery budgets.
  Enable it in the machine dispatch file with `steward.enabled: true` and
  the repository's `steward` stage.

## [0.188.0] - 2026-11-10

### Added

- Dispatch labels: `jig:followup-failed` marks a merged pull request whose follow-up failed and waits for a person; a later follow-up that is done replaces it with `jig:followed-up`. With the dispatch labels on, the dispatcher also keeps marker labels on the pull requests it reads: the repository's manual-operations label (`issue_tracker.labels.manual_ops`, `manual-ops` by default) on a pull request whose `## Out-of-tree follow-ups` section lists a step not yet checked off, kept after the merge until the follow-up is done; and `automation` on a pull request a bot opened that carries no `automation:` label, unless the bot is one the adoption rule names (the host's own identity). Create the new labels with `jig install dispatch --repo <path> --yes`, which lists the ones the signed-in account may not create; until they exist, the dispatcher reports each refused write and tries again at the next run ([CONFIGURATION.md](plugin/CONFIGURATION.md#dispatch)).
- The audit's `config-fit` suggests labelling the workflow steps that open pull requests (`peter-evans/create-pull-request`, `gh pr create`) with an `automation:` label (`suggestion:automation-labels`).

### Changed

- The dispatcher drives an automation pull request (a bot's that `dispatch.adopt.authors` does not name, or one carrying `automation` or an `automation:` label) only while it needs work: a check on its head failed (a run cancelled on a superseded head, or one waiting for approval, is no failure), it conflicts with its base, or a review thread is unresolved. That holds for the adoption rule and for the re-drives, takeovers and re-arms the dispatcher starts of itself, such as a converged drive whose head moved. A healthy one is left for a person to merge; `jig:drive` or `jig:rearm` still starts one on request. A bot the adoption rule names is the host's own identity: its pull requests are adopted as before unless they carry an automation label.
- **Breaking:** `dispatch.labels.prefix` takes at most 35 characters (39 before), so every label of the set, `followup-failed` the longest, fits the forge's 50. A repository whose prefix is longer must shorten it to at most 35 characters in its `.config/jig.yaml` on the default branch before upgrading, or the dispatcher refuses its `dispatch` section.
- `dispatch.labels.prefix` may not start with `automation:`, the family workflows label their pull requests with; a prefix that does is refused like any other invalid one.
- The dispatcher's repository query reads each open pull request's description, its head's checks and its review threads, which costs two points of the forge's GraphQL budget per page of 50 pull requests instead of one.

## [0.187.0] - 2026-11-10

### Added

- Hosts can serve named people through `serve:` in their dispatch machine file. Their trusted assignments and unassigned epic descendants join a ranked queue, with blocked work and human checkpoints shown with a reason; claims preserve the served person as assignee. Served forge logins also join pull-request adoption.
- The dispatch dashboard can run through its own retry timer on Linux with systemd user lingering or cron, independently of the dispatcher and without Orca. Installation, status, explicit private URL access and uninstall commands keep one read-only reader available across failures, logout, reboot and installed-copy updates; service logs do not print its access token.

### Fixed

- The dispatcher record inventory now accurately describes pickup-read cache writes as independent upserts rather than one tick-wide transaction.

## [0.186.0] - 2026-11-10

### Added

- `jig dispatch --apply` counts what fails in a row: each pull request's
  dispatch label write, each notification's delivery, each nudge the
  runtime refused, and this host's claim ends and follow-up marker answers;
  each repository's turn (refused, stopped by a defect, or a record that did
  not read); and this host's ticks of one scope that exited 1. An action
  that failed twice in a row backs off, reported as waiting with its count
  and next try, from 2 minutes doubling to an hour, instead of being tried
  every tick. Once a row reaches 3 failures in a row a person is told, once
  and then on `dispatch.renotify_after`, with what failed, how many times,
  since when and the last reason (causes `action-failing`,
  `repository-failing` and `ticks-failing`). A success, or the action
  leaving the plan, clears the row and retires the notice. The machine
  file's new `failures` settings (`backoff`, `backoff_max`, `notify_after`)
  tune it, and each receipt lists the rows backing off and the rows at or past the
  notify threshold under `failures`. Launches are not counted: their
  launch records already count attempts.

### Changed

- **Breaking:** New drive parks accept checked `parked-decision/v1` JSON on stdin instead of Markdown. Update custom park writers to the JSON contract; existing parked Markdown decisions remain readable. Parks now retain structured options and their optional details across the ledger, dashboard and `jig ask`, support conversion from decision sheets, and refuse decisions above 8 KiB or beyond the ledger's comment budget.

### Fixed

- Test processes remove inherited Git hook repository variables before running,
  and the drive's conflict fixture explicitly uses a clean environment, so
  fixture Git commands cannot be redirected by those variables.

## [0.185.3] - 2026-11-09

### Changed

- Decision sheets build on a shared option, call and source checker, with
  one table for optional option details. Sheet validation and rendered output
  stay the same.

## [0.185.2] - 2026-11-09

### Fixed

- Ready to merge, the merge-ready announcement and `jig ask` use the latest
  ordinary check run by start time, then completion time. Superseded cancelled,
  failed or pending runs no longer hide a successful retry; a latest failed or
  cancelled required check still blocks merging and names the check.

## [0.185.1] - 2026-11-09

### Fixed

- The review drive recovers a cancelled workflow with no active replacement
  after a short grace period, requesting one re-run per head with a durable
  budget shared across re-arms. An unsafe or refused request, or another
  cancellation, parks with the run and recovery steps for a person instead of
  repeating the initial CI wait. The doctor names that recovery. A completed
  later attempt also replaces an old cancelled matrix template whose expanded
  jobs have different names.

## [0.185.0] - 2026-11-09

### Added

- The dispatcher measures its host each tick and reports its load factor.
  Under the act lock it reads the host's gauges: memory, the one-minute load per
  core, the test lock's holders and waiters, free disk on the workspaces'
  filesystems, the forge's budget and the accounts' free slots. Every
  receipt, the dashboard's line and the top of the Running view carry each
  gauge, the load factor as the fullest gauge's fill against its line
  ("82% · memory binds") and the launches the load factor would hold. A
  launch fits while every gauge stays under its line with its kind's memory
  reservation counted, and a pickup also keeps room for a drive or
  follow-up after it. On Linux each kind's reservation becomes the 90th
  percentile of its last 20 measured sessions once it has 5. The
  `load:` section of `~/.jig/dispatch.yaml` sets the lines and default
  reservations ([CONFIGURATION.md](plugin/CONFIGURATION.md)). It ships
  with `load.enforce: false`, so a launch a gauge refuses still starts and
  is reported; a person turns enforcement on after a week of receipts.
- A run waiting on the machine-wide resource lock announces itself beside
  the lock until it holds a slot or gives up, so another mechanism can count
  the waiters ([M12](modules/M12-parallel-agent-ergonomics/README.md)).
- `do-item scout <issue-key>` runs the configured scouts before a pickup and
  records findings in the format a later pickup reuses. `do-item scout --text
  <task>` gathers and prints context without contacting the tracker.
- The pull-request planner warns about merges that bring in commits outside the base and adds the changed areas' tracker labels and flags alongside fixed labels, without labels from implied areas.

### Changed

- Issue pickup verifies claims about third-party tools against the version in
  use before delegating, and stops for re-scoping when a claim is false.

### Fixed

- Workspace names follow pickup and drive stages in Herdr using the session's
  workspace id. A failed rename or missing id warns without blocking work.
- `do-item` releases a clean, pushed implementer's isolated worktree before arming the drive, so its branch is available to the pull request's workspace. Dirty trees, unpushed commits and unfinished git operations stay attached and are reported with inspection and release commands.

## [0.184.1] - 2026-11-09

### Fixed

- `report-bug` now includes the `jig` repository label alongside `bug`, removing the repository-label blocker for `/jig:work-batch`; reports still need the other eligibility requirements set during triage.

## [0.184.0] - 2026-11-09

The dispatch dashboard shows which card the keyboard is on and what its keys do.

### Changed

- The card j and k rest on is tinted with an accent bar at its edge, in place of the browser's outline.
- A bar at the foot of the screen names the focused card and lists only the keys it answers to: o for its details, p for its pull request or i for its issue, c for its command (named, such as the merge command or the answer line), and j and k to move. It shows with a mouse or trackpad and stays away on touch screens.
- The whole reason of a History row is rendered as Markdown, as a decision already was, instead of one block of monospaced text; supported web and mail links open in another tab, while images stay inert.

## [0.183.2] - 2026-11-09

### Fixed

- A reply left on an open human review thread now counts as progress for the
  drive’s stall check.
- Head mismatches now distinguish an unpushed local head, delayed API data,
  and diverged history, with the action each needs.
- A held summary finding re-emitted in a later drive review round now
  contributes to the repeated-file escalation signal.
- Held findings now retain their review-round currency when a previously
  reviewed head is revisited.
- Status now identifies unaddressed summary findings held without a push stamp
  and names the steps to verify and dispatch their answers.

## [0.183.1] - 2026-11-09

### Fixed

- `/jig:work-batch` no longer holds back an issue for lacking the repository
  label (`review.repo_label`) when the tracker is one GitHub repository's and
  `review.taxonomy.repos` names no repository besides that label. Every issue
  in such a tracker belongs to the repository, so a missing label said
  nothing, and the filers that do not add it (issue forms, `/jig:file-issue`)
  left their issues out of every batch. A tracker that holds several
  repositories' issues, and the Linear and Jira adapters, keep the check. The
  eligibility report's policy shows `repoLabel: null` (not checked) then.

## [0.183.0] - 2026-11-09

### Added

- Every need on the dispatch dashboard's Needs you view opens with what the
  person does: one act from a closed list, **Merge**, **Decide**,
  **Authorize**, **Reply**, **Do** or **Investigate**, taken from the park's
  decision class (a class with no act of its own reads Decide), then the ask
  in one sentence, the recommended option in bold with what it changes and
  costs, and the person it waits on. The other options, the steps for a
  person (as a checklist) and the evidence are folded. Needs you groups its
  cards by act and filters them by the person they wait on.
- `jig ask` names the same act as `needAct`, on a `person` wait and on each
  `jig ask --waiting` entry. A parked drive takes the act the newest tick's
  line names for it, so the answer and the card read one record.
- The line the tick keeps for the dashboard carries each need's `act`, and
  each parked decision's `options` (with their changes and costs and which
  one is recommended) and `steps`.
- The HITL registry template in M7 gains an Act column naming each class's
  act.

## [0.182.0] - 2026-11-09

### Added

- `dispatch.pickup_deadline` (3 hours by default): the deadline a pickup's
  pass runs under. The wrapper stops the pass when it runs past it.
- A pickup pass that cannot finish without a person does the work that
  does not depend on the answer, then stops on a `Question:` line. The
  tick notifies that question as a need (`pickup-question`) on the line,
  in `jig ask --waiting` and on the dashboard. It does not start the item
  again until the item leaves the dispatch states and comes back.
  `do-item`'s `SKILL.md` describes this unattended path under
  "Dispatched passes".

### Changed

- `jig dispatch --apply` now starts a pickup on Orca. Each item it picks
  up runs as a headless `do-item` pass, started by the same wrapper as a
  follow-up's pass and bound to an admitted account through that account's
  configuration directory. The identity is checked before the pass starts.
  The pass keeps the agent's own model and effort. Its prompt carries the
  line `route: rules`, on which `do-item` forwards the item's route to the
  implementer it delegates to, where the repository declares `routing`. On
  a Codex account a pickup starts only on a host that set
  `drive.codex_bypass`. Orca still cannot bind an interactive session to
  an account, so that refusal now covers interactive launches only, and
  none is started.

## [0.181.0] - 2026-11-09

### Added

- A drive whose converged head's failing checks all failed on the CI
  service's infrastructure (a lost runner, or a setup step's network failure
  such as a tool download answering 504, with no code error in the log) no
  longer spends its CI-repair passes on them. It re-runs the failed jobs
  (`gh run rerun <run> --failed`, `DRIVE_PR_CI_INFRA_RERUNS` per head, default
  2). Where a run cannot be re-run, as with a default-setup code scan, or
  the re-runs are spent, it moves the head: it merges the base when the branch
  is behind it, and otherwise pushes the empty commit `ci: re-run checks after
  an infrastructure failure` (`DRIVE_PR_CI_INFRA_HEAD_MOVES` per drive,
  default 2). Past both bounds it stops with the new exit `23`
  (`CI_INFRA_PERSISTED`).
- `jig dispatch` re-drives a drive stopped `23` once per stop, after a backoff
  that starts at 15 minutes and doubles with each such stop in a row, up to 4
  hours. It tells a person only once 7 such stops stand in a row. A tick inside
  the backoff launches nothing.
- `fix-ci`'s `parse-ci-log.ts` prints an `infrastructure` reading beside the
  errors: whether every failed job failed on the infrastructure, and why. It
  is the same rule the drive applies, from `shared/ci-infra.ts`.

### Fixed

- A drive no longer stops `21` (`CI_REPAIR_SPENT`) over checks no code change
  could fix. Before, the dispatcher left such a stop for a person once its
  head had been re-driven, and the head moved only when a person moved it.
- Recovery preserves each failing job's workflow-run identity and rejects
  missing provenance, mixed code failures and unreadable base-sync reports.
  Base merges pass through a validated review round before their push;
  retry budgets reject unsafe or excessive numeric values.
- Pytest collection errors remain code failures even when the runner also
  shuts down. Empty recovery commits verify their reviewed parent and tree
  under the worktree fence, and only that certified commit can be pushed.

## [0.180.0] - 2026-11-09

### Added

- Keys on the dispatch dashboard: j and k move between cards, Enter or o
  opens one, p and i open its pull request or issue, c copies its command,
  g then m, n, r, q or h goes to a view, / filters the view and ? lists the
  keys. ⌘K or Ctrl-K opens a palette that goes to a view, jumps to `#N` or
  an item, or copies a card's command. No key fires while you type in a
  field, and Tab still reaches every control.

### Changed

- The dispatch dashboard (`jig dispatch dashboard`) has one view per
  question, each a single column of cards with its count on its tab:
  **Merge**, **Needs you**, **Running**, **Queue** and **History**, then
  Help. Merge shows Ready to merge's three lanes (merge now, approve first,
  update next), each merge now card with its merge command pinned to the
  head the drive verified. The page opens on Merge while merge now holds a
  pull request, else on Needs you, and while merge now holds one every
  other view says so at its top until it is dismissed, which lasts until a
  pull request reaches merge now at a new head. An address that names the
  old Now view opens Needs you.

## [0.179.0] - 2026-11-09

### Added

- An implementer's route now has a complexity tier, `simple`,
  `standard` or `complex`, derived from the issue's type and size facets:
  bugs, improvements and features are standard up to M and complex from L,
  tasks are simple up to L and standard at XL, a spike is complex, and an
  unknown size reads as M. A label in the new `routing.complex_flags`
  (by default `has-migration`, `api-change` and `dpa-relevant`), on the
  issue or declared by an area it seeds, makes an item complex at any size.
  `determine_route.ts` prints the tier, what decided it and, as
  `runtime_model`, the model the runtime is given
  ([CONFIGURATION.md § `routing`](plugin/CONFIGURATION.md#routing)).
- Claude's and OpenAI's model families are known out of the box, in one
  list a release updates (`plugin/shared/model-families.ts`): `haiku`,
  `sonnet`, `opus`, `fable`, and `luna` (`gpt-6-luna`), `terra`
  (`gpt-5.6-terra`), `sol` (`gpt-6.1-sol`), `astra` (`gpt-6-astra`).
  `routing.models` defaults both runtimes: simple and standard on `sonnet`
  or `terra`, complex on `opus` or `sol`, and a cell a row leaves out
  keeps its default. Codex is given the model id the family names.
- `routing.family_tiers` declares a family's M0 tier where a repository's
  differs, with a reason. The audit reports each entry, and each tier a
  repository maps to a Judgment family (`fable`, `astra`).

### Changed

- **Breaking:** the routing loader refuses a tier mapped to a Scout family
  (`haiku`, `luna`), which no `family_tiers` entry waives; an alias outside
  a runtime's known families; and a row whose stricter tier runs on a
  cheaper family than a lighter one. A repository whose
  `routing.models.codex` names a model id outside the list (`gpt-…`)
  names its family alias instead (`terra`, `sol`), or declares the model in
  `routing.family_tiers.codex` with its tier and a reason.
- A Codex drive pass with no model of its own runs on the standard tier's
  Codex model, `gpt-5.6-terra` by default, rather than Codex's own default.
- The tier names `execution` and `strategic` keep working as `standard`
  and `complex`, in `routing.types`, `routing.models` and
  `drive.pass_model`; a legacy `execution` model also serves the simple
  tier unless the row names `simple`, and a row that names a legacy key
  and its new key with different models is refused.

## [0.178.0] - 2026-11-09

### Added

- `plugin/shared/host-load.ts`: one reading of the host's load, cores and
  available memory, and the rule that says whether one more run fits, for
  every Jig mechanism that asks.

### Changed

- The machine-wide resource lock (M12's `with-resource-lock.ts`, which
  `jig gc --collect` and Jig's own suite run under) now admits runs into
  slots by the machine's load instead of one run per machine. Slot 0 is the
  lock's own name, so an earlier version still excludes and queues with it;
  slots 1 and up are `<name>-slot-<n>`. A free slot 0 is taken at once; any
  other slot only while the predicted load (the one-minute load average plus
  one run's cost for each run started in the last minute) leaves room for one
  more run under the cores times a target, and the available memory stays
  above a floor. The first run is always admitted, and a reading of the host
  that fails admits, so the slot ceiling decides. On Windows, which keeps no
  load average, memory and the ceiling decide. New settings beside
  `LOCK_NAME` and `LOCK_TIMEOUT`: `LOCK_SLOTS` (the ceiling, default 64),
  `LOCK_STATIC_SLOTS=1` (a static count, default 8), `LOCK_TARGET_UTIL`
  (0.85), `LOCK_RUN_COST` (4) and `LOCK_MIN_MEM_GB` (8). A waiting run says
  what it waits on (every slot held, the load, the memory, an exclusive
  holder) and who holds the slots. **Breaking** for a lock that guards a
  resource only one user may have at a time (a fixed port, a shared
  database): set `LOCK_SLOTS=1` for it, which restores the single mutex
  exactly.
- `jig gc --collect` takes the heavy-run lock exclusively (the new
  `--exclusive`): it announces itself so no new heavy run starts, waits for
  every slot in a fixed order, and holds them all while it collects. It no
  longer runs beside heavy runs held in slots other than the first.

### Fixed

- Drive reports check the local driver's process before calling a recent ledger running, and the CI-hold doctor's recovery refuses a hold transition that changed after diagnosis.
- Admission documents and tests invalid session errors, and thread triage requires a confirmed human starter to leave a review thread open and settles old bot-thread markers, including non-hold `moot` replies, on retry and during automatic reconciliation.
- Usage-limit detection includes bounded subagent transcript searches and continues sibling scans after recoverable I/O failures. On Linux, pass detection reads actual argument boundaries to distinguish helpers from passes in checkouts with ambiguous names.

## [0.177.0] - 2026-11-09

Jira and Linear repositories can keep an issue's type and size in their trackers' own fields: Jira's issue types and custom fields, and Linear's estimate. A repository that names no store files and reads exactly as before.

### Added

- Jira's issue types as the type's store (`issue_tracker.facets.type: { store: native }`, with `values` where names differ, such as `feature: Story`): a new issue is filed as the standard issue type of its type's name. A type with no such issue type, an issue created under an Epic, and a sub-task keep the type in its label beside `issue_tracker.jira.issue_type` or the sub-task type; a type label wins over that fallback issue type, and any other two different values read as no type, which the weekly sweep reports. A change of type changes the issue type in the same write and takes the type's labels off ([CONFIGURATION.md](plugin/CONFIGURATION.md#issue_tracker)).
- A Jira custom field as the store of a type or a size (`{ store: field, field: Size }`, by its name or its id, `customfield_10016`): read in the request that reads the issue, written in the one that files or changes it, a select field's option checked against the create or edit screen's options before anything is written. A name several fields of the site share is refused, naming each one's id.
- Linear's estimate as the size's store (`issue_tracker.facets.size: { store: native }`): the sizes map in order onto the team's estimate scale, or onto the points `values` names; a team with estimates off, or a scale with fewer points than the sizes, is refused before anything is written. `tracker.ts facet-stores` reports each of these stores' health.
- Shell and PowerShell bootstrap entry points from a reviewed source checkout preview prerequisites and marketplace installation, require explicit opt-in for provisioning and plugin writes, check authentication and source selection, and keep plugin updates with the agent marketplace. Authenticated validation across macOS, Linux and Windows remains open.

### Changed

- On Jira, an `issue_tracker.jira.field_labels` entry whose labels are a facet's values (a `Size` field behind `size:` where the label taxonomy's sizes are `size:S`, `size:M`, `size:L`) is now that facet's field store: filing or changing the size writes the field, where the previous release refused it, and its values still show as labels. A label behind such a prefix among the labels of a filing is refused, pointing at the facet.
- `check-fields.ts move` refuses to move Jira's type from its labels into the issue types, since the issue types keep a sub-task's type, and a type with no issue type of its own, in those labels; naming the store needs no move, since a type label wins over the fallback issue type.

## [0.176.0] - 2026-11-09

### Added

- `jig dispatch` places every converged pull request in **Ready to merge**
  at each tick: **merge now**, with a `gh pr merge` command pinned to the
  head the drive verified and built only from values of a strict form;
  **approve first**, naming the reviewers asked, or that nobody is, and
  saying the repository's other protection rules are not read; or **update
  next**, one pull request per repository behind its base. One that fails a
  condition is placed where its reason says, with the act that settles it.
  Merge now never rests on the drive's ledger alone: the forge must witness
  a review of the head (the `review.reviewer_app` check run, or a person's
  approval where no app is named), and a pull request from outside the
  repository needs a person's approval. The facts come from a board read of
  its own in the tick's observe phase, under a 30-second deadline and a
  floor on the forge's budget; a board read that fails changes nothing the
  tick launches. The receipt carries it as `board`, the dashboard's line as
  `ready`, and a pull request entering merge now or approve first is
  notified once per head (cause `ready`).

### Changed

- `announce-merge-ready.ts` asks the same predicate on top of its own gates:
  it refuses a head the forge does not witness a review of, and words
  approve first as "an approval is still required", updating that warning
  when a standing announcement's lane changes at the same head.
- `jig ask` names a converged drive's lane and act (merge now with its
  pinned command, approve first, update next, or what settles it) in place
  of saying the approval and the branch were not read. It reads the review
  rules and enabled hold labels from the default branch, including away
  from a checkout, and reports when the repository's update order cannot
  be read. Bounded line lists include counts of omitted cards and checks.

## [0.175.0] - 2026-11-09

### Added

- **`docs.promoted_statuses`**: the `docs` skill's scar lint scans documents whose `status` is `approved`, or any of the statuses the repository lists here (list `approved` too when both are in use), so a corpus whose lifecycle ends in another status (`active`, say) can use the lint as its gate. It is read from the configuration by the lint itself, by `/jig:docs`, and, for one run, from the `PROMOTED_STATUSES` environment variable. A repository that sets nothing scans `approved` alone, and the `OK` and `NOT SCANNED` lines read as before ([configuration](plugin/CONFIGURATION.md#procedure-skills)).
- **Two more scar shapes**: a reviewer attribution in a table's first cell (`| Reviewer: … |`) or opening a plain paragraph (`Reviewer: …`), and a review bot's account name (`coderabbitai[bot]`, or any `…review…[bot]`). A bold tool name that heads a line (`**CodeRabbit**: …`), a reviewer named without a colon, and anything in frontmatter are not scars.

### Changed

- The lint's reports name the promoted statuses (`OK — no scars in approved or active docs`); with only `approved` they are unchanged. The scar lint's README now says why an allowlist entry matches a fragment of a path: `docs/review/` exempts the whole folder.
- Resolution phrasing is matched at the opening of a list or quote item (`- Addressed: …`), with word boundaries, so prose such as `- Requests to unaddressed hosts fail.` is no longer a scar. A promoted status carries no surrounding space, and a `docs` section that is not a mapping is refused by the standalone lint too.

## [0.174.0] - 2026-11-08

### Added

- The dispatcher runs follow-ups in a lane of their own. A follow-up opens
  its workspace from the machine file's new `followup_opens_per_tick` (2 by
  default), never from the drive launches' `opens_per_tick` or the notices
  workspace's reserved open, and no more than `followup_concurrency` (2)
  follow-up passes run on the host at once; both are documented in
  CONFIGURATION.md. The lane's opens count in the tick's budget, so the
  tick's deadline grows with them, and a value whose opens take that budget
  past the longest a timer holds (about 24.86 days) is refused, naming the
  field. Follow-ups still share the accounts' slots. A waiting follow-up's
  receipt entry and dashboard queue entry say what it waits on (`waitsOn`):
  the lane's budget, the lane's cap or the accounts. A recorded stuck launch
  (notified to a person) stops counting toward `followup_concurrency` only
  while the runtime shows no session running on its target; one whose
  session runs, or cannot be read, keeps its place.
- **The installed tick deadline grows.** The default lane adds two workspace
  opens to the tick's budget, so `jig upgrade` lengthens the installed tick's
  deadline from its six-hour minimum to about 8h50m at the default
  `workspace_timeout` (six opens of 87 minutes and eight runtime calls). No
  setting needs to change.
- A follow-up whose pass stops on a routine question is run again once with
  the question's standing answer instead of waiting for a person. The routine
  classes are a fixed list in the dispatcher (today `local-leftover`: a local
  branch or worktree the pass may not delete without asking, answered keep
  it, list it, finish the rest and record done); the pass tags its own
  question (`Question: [local-leftover] …`). A follow-up that failed before
  this release is run again once, with every class's standing answer; once
  the dispatcher has kept an outcome's retry evidence the launch record is no
  longer needed, and an outcome from before that is run again only while its
  launch record is still on the host (`receipts_days`), else it waits for a
  person. An untagged question, a question the outcome
  record cannot read back, or a failure of the run again waits for a person
  as before, and a follow-up is never run again more than once by a death
  and a routine question together, within the pull request's recovery
  budget. Unlike a death's run again, which waits at most six hours, a
  routine run again has no age limit.

## [0.173.0] - 2026-11-08

An issue filed through the tracker scripts without a type, a priority or a size is now refused, before anything is written. `/jig:file-issue` gains a weekly sweep for the issues filed around those scripts, and a move that carries a repository's type, priority and size from one store to another.

### Added

- `/jig:file-issue check`, the weekly sweep ([file-issue](plugin/skills/file-issue/README.md#the-weekly-sweep)): `check-fields.ts check` lists, by issue key, every open issue outside triage that lacks a type, a priority or a size (an epic needs no size) or carries the label of a facet the configuration keeps in the tracker's own field, and with `--yes` moves each one not yet started back to triage with a comment naming what it lacks, listing the started ones without moving them. It shares one census, bounded to a minute, across at most 20 listing pages of 100 incomplete issues, and moves at most 50 a run, paces its writes at 30 a minute, waits out a `Retry-After` up to 3 times a run, and stops at a refused write, reporting what it moved and what remains. A store that fails closed, or more than half of the issues that must carry a facet lacking it, moves nothing. Schedule it weekly with a credential that may comment on issues and move them to triage; on GitHub Issues, set `JIG_GITHUB_GRAPHQL_URL` for it to see GitHub's `Retry-After`.
- `/jig:file-issue move` ([file-issue](plugin/skills/file-issue/README.md#moving-to-another-store)): `check-fields.ts move` carries type, priority and size from one store to another (labels to the tracker's own fields, back again, or one field to another) for every open issue, in a preview that writes a move record, a copy, the person's commit of the new `issue_tracker.facets` section, and a retire; `--restore` puts back every value the record says it changed. Nothing is written without `--yes`; each run writes at most one update per open issue, is paced as the sweep is, and is resumed by running it again; closed issues keep their labels.
- The audit's configuration check suggests the sweep to a repository that keeps its issues' facets on a tracker and runs the sweep from no workflow, systemd unit or crontab (`suggestion:issue_tracker.sweep`).
- The tracker interface reads every open issue with its facets (`Tracker.openPopulation`); `incompleteIssues` lists the started issues apart (`started: true`), and on GitHub Issues sees a retired `priority:` label, which an issue's labels leave out.

### Changed

- **Breaking**: `tracker.ts create`, and every other filing through the tracker interface, refuses an issue without a type, a priority (1 to 4) or a size (an issue carrying `issue_tracker.labels.epic` needs no size), or without a label of another required group of the label taxonomy, before anything is written, naming what it lacks (exit 2); the previous release filed it with a warning. Give `"type"`, `"priority"` and `"size"` in every issue `tracker.ts create` reads, and a label of each required group. A deferred finding `file-deferred.ts` files carries the follow-up label alone, so in a repository whose taxonomy requires another group it stays in its pull request's section for a person to file through `/jig:file-issue`.
- Migration refuses cross-facet store collisions and ambiguous destination labels, preserves edits on resumed copies and unmapped values on restore, and keeps its record lock until an in-flight write settles after cancellation. Read-only tracker operations remain available when the taxonomy is malformed. Sweeps can use `--retired-from` with the former facets section to find custom retired labels and distinguish issues changed during pacing from pending work. The audit recognizes scheduled default-branch guards and the shipped status wrapper without treating comments as executable commands.
- Retirement checks the destination's complete representation before copying or clearing a source, and move admission refuses destinations that share a physical field. Sweep cancellation reaches comment and transition requests across the adapters. Malformed taxonomies leave recovery reads available even with explicitly configured stores. Audit schedule evidence requires a validated daily or weekly cadence and an independent job; dependency chains, preceding step chains and other cron expressions remain advisory. Cancellation and deadlines cover the prerequisite reads as well as the writes; restore compares the original labels even when the canonical value has returned to its starting value.
- Process inspection recognizes both missing-file and missing-process errors when a process exits while its `/proc` directory is being read, so a vanished process does not leave an otherwise idle worktree indeterminate.
- Audit sweep evidence permits redirection only in the complete status wrapper with its fixed output and summary destinations; standalone redirected commands remain advisory.

## [0.172.0] - 2026-11-08

### Changed

- A defect in one stage of the dispatcher's `--apply` for a repository (its
  re-arm, pickup or follow-up launches, its nudges, its notifications, or the
  close that projects its labels) now stops that stage only: the
  repository's other stages still launch in the same tick. The receipt lists
  it under the repository's `stageDefects` with its code `defect`, its phase,
  its stage and a sentence; the outcome log gets an event row `defect` under
  that stage; its stack goes to the tick's error output; and the tick exits 1,
  as a defect that stops a whole turn makes it. `jig dispatch receipts` and
  the dashboard's tick strip count these defects too.
- A resource collection run whose configuration cannot be read still
  collects nothing and exits as before, and now writes a receipt that names
  the failure: a `failure` field with its `code` and `reason`, which
  `jig receipts gc` shows. Receipts written before it read as they did.
- The plugin's code now follows
  [ADR-0012](https://github.com/jig-harness/jig/blob/main/docs/adr/ADR-0012-failures-as-values.md):
  a failure a caller handles is returned as a value with a stable code and a
  reason, and anything still thrown is a defect or one error class built on
  one base. Messages, exit codes and receipts are otherwise as they were.

## [0.171.0] - 2026-11-08

### Changed

- A drive reads `autonomy.max_level` and `autonomy.park_classes` from the
  branch the pull request targets, not from the pull request's own checkout,
  so an edit to either applies to a pull request's drive once it is on that
  branch, never through the pull request that makes it; for a stacked layer
  that branch is the layer below, bounded by the integration branch's
  policy (the lower ceiling, the union of the park classes). The ceiling's fallback comes from the base too: the
  base's `max_level`, else the base's `level`, else `attended`; a
  `JIG_OVERLAY` redirect no longer moves either field in a drive. The driver
  resolves the base's commit at its start and before every round and hands
  it to its passes in `DRIVE_PR_POLICY_BASE`; the line it prints each round
  names that commit. A session with a person in it reads both fields from
  the working tree, as before
  ([configuration](plugin/CONFIGURATION.md#autonomy)).

### Security

- When the base branch's policy cannot be read (its commit is not in the
  clone, git fails, or the file does not parse or names an invalid ceiling
  or class list), a drive fails closed: it runs at `attended`, the only park
  classes are `escalated`, `human-decision` and `human-thread`, and the pass
  parks every decision under `human-decision` until the policy reads.

## [0.170.0] - 2026-11-08

The dispatch dashboard says where each pull request stands, can run without a token behind a front on the host, and stacks its panels in one column.

### Added

- Each pull request on the dashboard is an icon in the colour of its state: driving, following up after the merge, waiting, needs a person, queued, held, merged or closed. Hovering or tapping the pull request opens its state, round, unresolved thread count, how long it has waited and the dispatcher's own reason. The state comes from the newest tick's line, so a dashboard served without a GitHub login still shows it.
- `dashboard.require_token: false` in the machine file serves the dashboard with no token. It is accepted only with a loopback `dashboard.listen`, so the only way in from another machine is a front on the host, such as Tailscale Serve, that authenticates the person first. A tokenless dashboard answers only `localhost`, `127.0.0.0/8` and `::1` as the request's `Host`, plus the names `dashboard.allowed_hosts` lists for the front, and refuses any other with 403. See [the machine's dispatch file](plugin/CONFIGURATION.md).

### Changed

- The dashboard's Now view, running slots and legend no longer sit side by side at any width: one column keeps vertical scrolling the same on a phone and a desktop.

### Fixed

- Every pull request on a dashboard whose server could not call the forge showed "Unknown" with no popover content; its icon now opens the state the line holds.

## [0.169.0] - 2026-11-08

### Added

- A drive reads the reviewer's skip notice: a block in its sticky comment,
  marked `review.skip_notice_marker` (default `ai-review-skip-notice`,
  `DRIVE_PR_SKIP_NOTICE_MARKER` overrides it), saying it did not review a
  pushed head. A skipped head whose pull-request diff equals the diff at the
  head the reviewer last reviewed, such as a merge of the base branch, is
  judged on that review: the report names the earlier head as the reviewed
  one (`reviewedShaSource: "skip-notice"`) and the skip as the reason, and
  the drive can converge
  ([terminal states](plugin/skills/drive-pr/references/terminal-states.md)).
- A new terminal state, `REVIEW_SKIPPED` (exit `22`): the reviewer skipped
  the head, and its earlier review does not cover it because the pull
  request's diff changed: the diffs are compared with their context, exactly
  where the base did not move and, for the files it did move, without hunk
  positions. A moved file whose hunk repeats elsewhere in it, or whose patch
  is not valid UTF-8 or cannot be read, is reported as different. A merge that moved or edited
  the change's lines differs. A commit the comparison needs that the clone lacks is
  fetched once; still missing, the evaluation is `INDETERMINATE` (exit `1`)
  and runs again. The stop quotes the
  notice and says what a person does next; `jig dispatch` hands it to a
  person, labelling the pull request parked where dispatch labels are enabled,
  rather than re-arming it at the same head. A harness that reads the drive's exit codes should treat `22`
  as a stop for a person.

### Fixed

- A drive no longer waits as `STALE_REVIEW` (exit `4`) for as long as a head
  stands when the reviewer has said it will not review that head; a
  dispatcher re-armed such a drive at the same head indefinitely.

## [0.168.2] - 2026-11-08

### Added

- The install guide names the planned common setup path and the conditions for considering an own Homebrew tap, while keeping plugin installation and updates with the agent tool's marketplace.

## [0.168.1] - 2026-11-08

### Fixed

- `jig dispatch` no longer refuses a pull request's re-arm on every tick while a worktree Orca does not list (an agent's leftover isolation worktree, or one another tool made) holds its head branch. When that worktree is idle (a clean tree, no unfinished git operation, no commit the remote's branch lacks, no live driver or session lease, and no process working in it), the open detaches it at its commit and creates the workspace on the branch. When it is in use, the launch is refused and a person is notified once, through the repository's notices workspace, with the worktree's path and what keeps it busy (cause `needs-person`), instead of the refusal being repeated in the log every tick. The idle test is shared code (`plugin/shared/idle-holder.ts`) for any step that takes a branch from another checkout.

## [0.168.0] - 2026-11-08

### Changed

- `drive-pr`: a driver whose process is confirmed gone and whose working tree no longer exists (the directory is gone) is now a dead holder with nothing left: `drives.ts --doctor` reads it `DEAD`, a new verdict also given to a gone holder whose tree is clean, and `drive.ts --take-over` admits it with no person needed, as the plain arm's lock recovery already did. The takeover records the missing tree in its `takeovers` entry (`vanishedTree`, kept off the ledger); its first pass's `TAKEN OVER` notice directs it to inspect branch refs and reflogs in shared Git storage for recoverable commits before redoing work. A holder is confirmed gone by its recorded identity (its pid answers no signal, or now belongs to a process with another start time on POSIX, or another boot; Windows refuses a PID that still answers when its identity cannot be verified), the rule the lock's own recovery uses. A tree that exists but cannot be inspected stays `UNKNOWN` and is refused.
- `jig dispatch`: a drive whose ledger fell silent past the lease window and whose driver no launch record of this machine and no launch claim of another host started is now taken over by the `rearm` stage when the repository clone's drive doctor (`drives.ts --json`, read only in a tick where a drive fell silent) reads its holder `DEAD` or `WEDGED`; `drive.ts --take-over` checks it again before anything is stopped. A holder that is alive and making progress, or a driver in a clone this host cannot read, is reported with the doctor's reading, as is any pull request a person's `hold` label is on.

## [0.167.0] - 2026-11-08

On GitHub Issues, a type, priority or size whose store `issue_tracker.facets` does not name now waits on detecting where the repository keeps it before its first read or write: a repository whose credential cannot read its organization's issue types and fields (a workflow's `GITHUB_TOKEN`, a repository-scoped token), or whose issue forms or people set GitHub's issue types or fields beside its type, priority or size labels, names each store in `issue_tracker.facets` before upgrading (`bun plugin/skills/do-item/scripts/tracker.ts facet-stores` prints the line to add). A facet no issue of an organization's repository carries a label of, with no store named and no label declared for it (`issue_tracker.github.priority_labels` counts as a declaration), moves to the organization's matching field on upgrade when the organization has a qualifying one: in such a repository whose issues carry no `priority:` label, every filing from then on sets the organization's Priority field instead of a label, and reads it from there. Without a qualifying field the facet stays in labels. To keep such a facet in labels, name `store: label` for it before upgrading. A repository a person owns has no issue types or fields and keeps every facet in labels. The release after this one refuses an issue filed without a type, a priority or a size; this one files it and warns.

### Added

- Every issue filed through the tracker scripts is checked inside the write ([CONFIGURATION.md](plugin/CONFIGURATION.md#issue_tracker)): one filed without a type, a priority (1 to 4) or a size (an epic needs none), or without a label of another required group of the label taxonomy, is filed with a warning naming what it lacks. The next release refuses it, so give `type`, `priority` and `size` to every `tracker.ts create`.
- A GitHub repository with no labels for a facet, none declared in `issue_tracker.github`, and no store named for it, now keeps it in its organization's matching field when the organization has a qualifying one: the issue type matched by name, the Priority field, and an Effort field whose options are the taxonomy's sizes. A repository that keeps a facet in labels keeps filing and reading those labels; one whose issues carry both the facet's labels and its native values is in conflict, and its reads and writes of issues fail, naming both stores, until `issue_tracker.facets` names one. Detection's answer is cached on the machine for an hour (`JIG_FACET_CACHE_DIR`, or `JIG_FACET_CACHE=off`).
- `tracker.ts facet-stores` reports why each facet is in its store (`configured`, `kept in labels`, `detected`, `default` or `conflict`) and the field a facet kept in labels could move to.
- The dispatcher's tracker record shows each facet's store and the assigned items that lack a facet, read within the tick's deadline.
- A label taxonomy's group can be spared on an issue carrying a flag (`not_required_on: [epic]`), and [M9](modules/M9-tasks-memory/README.md)'s taxonomy template spares an epic its size.
- A Jig bug reported through `/jig:jig` or Jig's issue forms gets GitHub's issue type (Bug, or Feature for a change request) beside its label, where the account may set issue types.

### Changed

- The skills read an issue's type, priority and size as its facets, never the labels behind them: `do-item` types an item from its type facet, `work-batch` pools by the size facet and lists an issue that lacks a priority or a size as a labelling gap, and `routing.raise.sizes` and the size lists work-batch reads take a size value or the label of one.
- **Breaking**: a type, priority or size label among the labels `tracker.ts create` files or `update` adds is refused, pointing at the facet: give `"type"`, `"priority"` or `"size"` instead.
- `/jig:file-issue` asks for a priority, and `validate-labels.ts` checks the type, size and priority as facets (`--type`, `--priority`, `--size`, or the issue `tracker.ts create` takes on standard input).
- A review finding deferred into its pull request records its type, severity and category (`defer-in-pr.ts --type --severity --category`), and `file-deferred.ts` files it with a type, a priority from its severity and a size (`small` unless the entry names one). An entry written before stays in the pull request for a person to file through `/jig:file-issue`.
- A finding of unknown severity files as medium on every deferral path, and a priority weaker than medium is raised to it.
- A facet read (`facetStores`, `incompleteIssues`) takes a cancellation signal and a deadline, and starts no further request once either stops it.

## [0.166.0] - 2026-11-08

### Changed

- `jig dispatch` reads each repository in one GraphQL query per tick: the
  repository and its default branch, the dispatch configuration on that
  branch, and the open pull requests with their labels, heads,
  mergeability and comments, 50 pull requests to a page at one point of
  the forge's GraphQL budget each. It replaces the repository view, the
  configuration file read, the pull request listing and one comment
  listing per open pull request, so a sweep of many repositories makes a
  few calls per repository instead of one per pull request. A pull request
  with more than 100 comments is listed on its own, in full. The merges
  whose follow-up markers a tick reads again have their comments read in
  one query too, 50 to a page. Where a query fails, the tick reads each of
  these on its own as before. The reads just
  before a launch, a claim or an end still go to the forge one by one. The
  forge record says how the open pull requests were read, and what the
  query cost.

## [0.165.1] - 2026-11-08

### Fixed

- The dispatcher's change probe job (`jig-dispatch-probe`) is now installed
  with the same Orca command configuration (`ORCA_CLI_COMMAND`,
  `ORCA_CLI_BIN_DIR`) as the tick's job. Before, only the tick's job took
  these from the installing shell. `jig upgrade` keeps whatever the installed
  probe job already holds. A probe job installed before this release gets the
  values from the next `jig install dispatch --yes`.

## [0.165.0] - 2026-11-08

### Fixed

- `jig doctor` and `jig upgrade` now see Claude Code's project- and
  local-scope installs of `jig@jig`, not only the user-scope one. The doctor
  lists each with its directory and version in a new `plugin:claude:scopes`
  check, which fails one older than the user-scope install or whose
  directory no longer exists. `jig upgrade` refreshes each from its
  directory, removes from Claude Code's install record each whose directory
  is gone, and names any it leaves as it was; `bun tools/plugin/setup.ts`
  does the same. The plugin README says which copy Claude Code loads where
  both exist.

## [0.164.0] - 2026-11-08

### Added

- `jig send drive@<owner>/<name>#<PR> rearm` requests another attempt for a
  stopped drive on an admitted account in its existing worktree. Running
  drives and stops recorded by a person are refused.

### Fixed

- The dispatcher gives a drive stopped on an unclean worktree (exit `12`)
  one recovery pass per head in the same tree, with instructions to settle
  its edits. A repeated exit `12` waits for a person and names the `rearm`
  command, with a manual drive alternative when dispatch labels are disabled.
- Rearm requests remain reserved across hosts until their label removal is
  acknowledged, including after a lost runtime receipt or launch-record
  retention. An explicit request can retry an ended admission refusal or a no-cause
  stop whose automatic recovery allowance is spent. A missing original
  exit-12 tree produces a person notification instead of repeated launch waits.
  Every acknowledgment leaves requests pending unless the process probe and
  forge call can settle before the time reserved for the tick receipt.

## [0.163.0] - 2026-11-08

### Changed

- `jig dispatch` re-drives a parked pull request that comes to conflict with
  its base. The drive attempts to merge the base in, then parks on unanswered
  questions if repair succeeds. While the re-drive is owed, the pull request carries
  `jig:stale` in place of `jig:parked`. It is re-driven once for each pair of
  its head and its base branch's head. When that re-drive leaves the conflict
  in place (for example two requirements that contradict each other), the
  drive stops `PR_CONFLICTING` and needs a person to resolve it; if it remains
  parked, the park notice says it also conflicts with its base.

### Fixed

- Changelog checks compare an open merge against its resulting ancestry, so
  releases imported from the base branch do not prevent validation before
  the merge is committed. Branch edits to release versions remain errors.
- The drive-pr driver-lock tests that ran against the caller's checkout now
  use scratch repositories with their own remotes and isolated spawn
  environments. They pass on a branch with commits not yet pushed or just
  amended, and inside an active drive, where they used to fail.

## [0.162.0] - 2026-11-08

### Changed

- `jig dispatch` reads every repository at once, then acts on them one at a
  time. The read phase keeps at most six reads in flight, and reads a
  repository's tracker and forge side by side. The act phase plans each
  repository in turn, then runs every repository's launches and writes its
  labels, in the same rotated order as before, so the same launches are
  admitted. On a host with eleven
  repositories, a sweep that took about 42 seconds now takes about 8.
- A tick for one repository (the Orca plugin's wake-up, or `jig send`'s) no
  longer waits for a full sweep's reads. Each repository is read and acted on
  under its own lock (`~/.local/state/jig/dispatch/observe/`), and acting is
  under `tick.lock`, the lock earlier versions take for their whole run, so a
  tick of this version and one of an earlier version never act at once. A
  tick waits up to two minutes for another tick's act phase, and leaves a
  repository another tick is reading to that tick, listing it under `busy` on
  its receipt. Two checkouts of one repository count as one repository.
- The forge's rate limit is now read once, as the tick starts. While less
  than a tenth of it is left, the tick skips the running drives' thread
  samples and serialization's reads. Without serialization's reads, no
  re-arm starts in a repository with a change-area catalog for that tick. The
  receipt lists what was skipped (`lowBudget`). A receipt's tick phases are
  now `start`, `observe`, `wait`, `act` and `close`.

## [0.161.0] - 2026-11-08

### Added

- Parked questions name the person they wait on: the question's change-area owner, else `dispatch.person`, else the pull request's author. Notifications and `jig ask` carry that person, and `jig ask --waiting --person <login>` filters the line by named recipients without changing who may answer.

### Fixed

- The dispatch dashboard shows current PR state separately from historical drive outcomes, with direct PR and repository links, hover context, and copy controls that copy only IDs. Merged or closed drive decisions leave What needs you after a successful forge refresh; follow-up failures remain visible.
- Copy controls use Lucide icons with accessible labels and feedback. Disclosure controls use rotating chevrons and keep their position when expanded.
- Merged PRs show whether their follow-up is awaiting a slot, starting, running, waiting, blocked, or needs attention, with a summary above the panels.
- Changelog checks during an open base merge allow imported releases while continuing to reject branch edits to release versions and sections.

## [0.160.0] - 2026-11-08

The installed timers now keep the plugin current: a machine that runs the dispatcher stays on its channel's newest version with nobody at the keyboard. On a machine whose jobs an earlier release installed, run `jig upgrade` (or `jig upgrade --jobs-only`) once: it refreshes each job's launcher copy, and only a launcher copy from this release on runs the upgrade.

### Added

- The dispatch dashboard's History view opens with **How the ticks ran**:
  one compact row per recent tick, the newest first, with how long it took,
  its own phases as a bar scaled to the longest retained tick, the slowest
  single phase and the repository it was in, the forge's rate budget it
  read, and a chip for a tick with a defect or one that ended with a failure.
  Low-budget and busy-repository chips require a tick producer that records
  those signals; the current producer does not. Each row opens to the time of
  every phase and every repository. The line carries the last 48 ticks,
  and a tick that reads only some repositories, such as a wake-up, adds
  its row without replacing the rest of the line. A tick whose closing steps
  fail also adds its health while preserving the previous snapshot; failed
  history reads are reported on the receipt.
- Before collection's run and each dispatcher tick (`jig gc --scheduled`, `jig dispatch --apply`), the job's launcher runs the installed plugin copy's new `jig upgrade --scheduled`, then runs the job on the copy now installed. It updates the plugin on the channel each agent tool follows and refreshes the launcher copies and the `jig` command, at most once per `upgrade.every` (an hour) whichever timer fires first. A failed upgrade is not tried again inside the interval, and the job still runs on the copy that is there. A machine pinned to a tag or ref receives nothing, and a plugin Claude Code loads in place from a local marketplace folder is skipped and that folder left untouched. The `jig` command, a woken dispatcher tick and the dispatcher's change probe never upgrade first ([automatic updates](plugin/README.md#automatic-updates)).
- The user file's `upgrade` section: `upgrade: off`, or `every` and `enabled`; `jig install --no-upgrade` writes `upgrade.enabled: false` ([CONFIGURATION.md](plugin/CONFIGURATION.md#upgrade-user-file-only)).
- Each timer run's receipt carries an `upgrade` line (withheld, skipped, unchanged, `0.114.0 -> 0.115.0`, or failed with the agent tool's error), shown by `jig receipts gc` and `jig receipts dispatch`; the drive morning report lists the updates and the failures since the last report, under `upgrades` in its JSON.
- `jig doctor`'s `upgrade` check fails while the latest scheduled upgrade failed, or its process died before it finished, naming it and the agent tool's error; a successful `jig upgrade` clears it.

### Changed

- On a machine whose timers upgrade the plugin, a drive's rounds may span plugin versions: the driver keeps the copy it started with, and each pass runs the copy installed when it starts.
- A scheduled refresh leaves a loaded launchd job's file as it is, since rewriting it stops the job; `jig upgrade` run by a person rewrites it.
- An install, a refresh or `jig install --no-upgrade` takes over the install lock from a process that died holding it, instead of refusing until a person removes the file; collection's own locks are still never taken over.

### Fixed

- The turn-budget guard recognizes Codex task and response records, avoiding hook errors and counting responses within each task. It rescans older parser checkpoints and reports malformed response records that would otherwise freeze the count.

## [0.159.0] - 2026-11-08

### Added

- `jig dispatch` [re-drives](GLOSSARY.md) the stops whose next step is
  mechanical, rather than listing them for a person:
  - a drive that stopped `15` (a pass reached its deadline again after the
    driver spent its restarts) is re-armed once per head commit, on any
    admitted account. Its stop now records, as a stall's does, whether it
    left work in its tree; one that did is re-armed only in that tree, and
    the re-armed drive takes the edits as its own to finish;
  - a drive that stopped `1` while its pull request conflicts with its base
    is re-armed once per pair of its head and its base branch's head, so its
    conflict-resolve round runs;
  - a silent drive whose driver no launch started, armed by hand or by
    another tool in any clone, is taken over when the driver ran on this host
    and this host shows its run ended, on the evidence drive-pr's own
    recovery accepts (`drive-pr/scripts/driver-presence.ts`, read-only);
    `drive.ts --take-over` still decides. A driver on another host, or one
    whose run this host cannot show ended, is notified once. The takeover of
    a driver a launch started does not draw on the recovery budget;
  - a follow-up whose pass died during its work with no result and no
    question, within the last 6 hours, is run again once: the tick releases
    the marker it left, even one already answered failed, and a later tick
    starts it again. On the first tick after upgrading, a follow-up that died
    in the 6 hours before has its marker released and runs again; an older
    death stays a failed follow-up, notified, its marker kept. A
    follow-up a person asks for again by deleting a failed marker starts as a
    new one.

  A second stop at the same change (the same head, the same pair of heads,
  the same ledger facts, the same follow-up) is a person's, with the stop's
  handoff.
- One [recovery budget](GLOSSARY.md) per pull request bounds these re-drives
  together with
  the re-arms of stops with no recorded cause: 3 in a rolling hour, across
  accounts and hosts. A launch that draws on it says so in its ledger facts
  (`recovery: `, beside the existing `no-cause: `); once it is spent, a person
  is told the re-drives repeated.
- `jig ask` says when a silent drive's driver is shown gone and a dispatcher
  may take it over, and reads a conflicting failure's base branch head as the
  dispatcher does.

## [0.158.1] - 2026-11-07

### Fixed

- `jig dispatch` no longer leaves a launch the session runtime answered as started, but whose wrapper never claimed its launch record, holding its stage and an account slot with no notice. Once the machine file's new `unclaimed_after` (default `15m`) has passed since that answer, the record is reported as stuck: notified to a person as needing them (cause `needs-person`, once, then on `dispatch.renotify_after`), shown on the dashboard as needing a person, and released with `jig dispatch clear <record>`. A record claimed within `unclaimed_after` is never flagged. When the runtime reports a session joined to the record's target, the notice says so, since that wrapper may have started its stage without claiming the record; the slot is never freed automatically.

## [0.158.0] - 2026-11-07

### Added

- The tracker interface carries every issue's type, priority and size, its [issue facets](https://github.com/jig-harness/jig/blob/main/GLOSSARY.md), wherever the tracker keeps them. A repository that sets nothing keeps each in the store it has always used and files, reads and pools exactly as before: type and size as labels on every adapter, priority as labels on GitHub Issues and in the priority field on Jira and Linear. The type and size values are the types and size group of the repository's label taxonomy (`issue_tracker.taxonomy`); with no taxonomy, the work types are the types and there is no size facet.
- `issue_tracker.facets` names where a facet is kept: `label`, with its labels or a prefix, on every adapter; on GitHub Issues also the issue type (`type: { store: native }`), the organization's Priority field (`priority: { store: native }`) and any issue field of the organization (`size: { store: field, field: Effort }`), with a `values` map where names differ. A store is refused when the configuration is read if the adapter cannot hold it, and a value that names nothing in its store is refused before anything is written ([CONFIGURATION.md](https://github.com/jig-harness/jig/blob/main/plugin/CONFIGURATION.md#issue_tracker)). The skills still read type and size from labels in this release, so name a store other than `label` for them only to try it.
- `do-item`'s `tracker.ts create` and `update` take `type`, `priority` and `size` and write each to its store (`update` removes one with `null`), and `tracker.ts facet-stores` prints each facet's store and why it is in force, a named store's health, and, on GitHub Issues, what the default would select from the labels and field values the repository's issues carry and what its organization offers. That report chooses nothing, and a read it could not make (denied, rate limited, timed out) is shown as an error naming the read and the credential, never as "no field".
- Launch outcomes name the next owner, and `jig ask` shows the handoff as
  `last.next`: a station address, a person and their act, or nobody with a
  reason. A converged drive hands to a maintainer to merge, and a completed
  follow-up has no next owner. Older records remain readable. Late pickup
  results refresh the outcome and its text archive; malformed stored
  handoffs, including addresses without a full repository, remain unknown.
  Late failures preserve the recorded question,
  and archive refreshes read revisions in bounded batches.

### Changed

- **Breaking:** a completed pickup must report `jig dispatch result <record>
  <token> done --pr <number>`, or `done --none "<reason>"` when no pull request
  was needed. Update commands that report a pickup's result; new launch
  prompts include these arguments. Follow-up and failed-result commands keep
  their existing form.

## [0.157.1] - 2026-11-07

### Fixed

- A dead drive whose worktree was removed can be taken over from the remote head. The doctor reports `DEAD` for a missing tree; existing trees that cannot be inspected still refuse takeover.

## [0.157.0] - 2026-11-07

### Added

- The dispatcher's change probe: `jig install dispatch` now also writes a
  timer that runs `jig dispatch probe --apply` every minute. It makes one
  search on the forge over every repository the machine file dispatches
  (on GitHub one GraphQL call for a single page of results, 1 point of the 5,000 an hour; further pages add calls and points) and wakes the
  tick of each repository where a pull request was reviewed, commented on,
  labelled, pushed to, merged or closed, or its checks changed, since the
  last probe, so such a change starts that repository's tick within about a
  minute rather than at the next sweep. A minute with no change starts no
  tick, and a probe that cannot read the forge wakes nothing and says why.
  `jig dispatch probe` without `--apply` says what it would wake and writes
  nothing. Turn it off with `change_probe: false` in
  `~/.jig/dispatch.yaml`. `jig upgrade` keeps and refreshes the probe's
  timer; on a machine whose dispatcher timer is already installed, run
  `jig install dispatch --yes` once to add it.
- Each wake of a repository's tick now records who asked and why
  (`send: …` or `probe: …`), and the wake's `last-run.log` names them
  beside the tick it ran.
- `/jig:drive-pr` stops with its own exit, `21` (`CI_REPAIR_SPENT`), when the
  review converged but CI still fails after its CI-repair passes, so a caller
  can tell that CI repair from a crash (`1`). A harness that reads exit `1`
  as "CI still red" reads `21` for a spent budget now; repair disabled
  (`DRIVE_PR_CI_REPAIR_ROUNDS=0`) still stops `1`.
- `jig dispatch` re-drives a stall (exit `14`) and a spent CI-repair budget
  (exit `21`) once per head commit, on any account, and tells a person when
  the same head stops the same way again. A stall that left work in its tree,
  or whose stop never measured it, is re-driven only in that tree; with no open workspace holding it, a person
  is told. The re-armed drive's first pass is told the stop and, after a
  stall, what its passes recorded last, and it takes the edits the stall left
  as its own to finish, only when it is armed in the tree that stalled.
- A stop the dispatcher hands a person says so when the pull request also
  conflicts with its base.

### Changed

- The `jig:converged` label is created green and `jig:parked` red, so a pull request ready for a person to merge, or stopped on something only a person settles, stands out from one the dispatcher still drives. A repository that already has these labels keeps their colors until someone changes them (`gh label edit jig:converged --color 0e8a16`, `gh label edit jig:parked --color d93f0b`).

### Fixed

- A drive round that inherits a base merge an earlier pass left open, with its
  conflicts resolved but not committed, can now finish instead of stalling:
  `round-plan.ts` plans an open merge against the merge base its commit will
  have, so the pass can validate the merge before concluding it, and
  `/jig:drive-pr` tells the pass to finish what the tree holds (validate,
  commit, then sync the base and push) before the round's own work. A merge
  with a conflict still unresolved, and any other unfinished git operation,
  is still refused.
- The [ratchet](modules/M1-gates-enforcement-ladder/reference/ratchet/README.md)
  measures a working tree in the middle of a merge against the merge base the
  merge commit will have, so a finding the target branch gained and the change
  merged in no longer counts as the change's.
- A stalled drive (exit `14`) tells its extra round what the tree holds, and
  its stop prints what that round's pass recorded: the refusal that stops the
  round now, not an earlier pass's. When that pass recorded nothing, the stop
  says the lines it prints predate it. A pass that ends a round without
  pushing names the step that refused and what would unblock it.

## [0.156.4] - 2026-11-07

### Fixed

- The drive state reaper reports obsolete file-lock quarantine entries with
  their count and bytes, independently of the clone's import retention. It
  keeps them even after 24 hours without a write: neither an unchanged
  snapshot nor the database mutex excludes suspended legacy writers.
- The dispatcher backs off a Claude account when a headless follow-up exits
  before starting a session, and releases that attempt's marker so another
  admitted account can retry automatically. Its outcome distinguishes a
  recognized quota notice from an unknown startup failure; a session with a
  transcript still counts as a pass that died.

## [0.156.3] - 2026-11-07

### Fixed

- The dispatcher now reports silent drives through notifications, `jig ask --waiting` and a parked state label. With re-arms enabled, it recovers a confirmed-dead local driver from a released witness or persisted pass observations before planning a retry within the no-cause budget, including hand-armed drives killed abruptly. Pending launches, surviving work, unreadable liveness and legacy acquisitions without termination evidence still require inspection.
- Doctor and stop recovery use a temporary session and release their own PR and tree leases, so a diagnostic cannot leave the calling session blocking the replacement driver.
- Persisted pass observations recognize Windows locks without creation timestamps, preserve uncertainty across timezone changes, and retire confirmed-dead process history during sampling.

## [0.156.2] - 2026-11-07

### Fixed

- `jig dispatch` no longer leaves a pending launch record that no tick will launch again looking like an ordinary pending launch. A record whose two launches both went unanswered is now notified to a person (cause `needs-person`, once, then on `dispatch.renotify_after`) and shown on the dashboard as needing a person, with why and the `jig dispatch clear <record>` that releases its slot.
- A follow-up whose marker was posted but whose launch never ran, because the tick stopped before the runtime answered, is launched again at the next tick under the same launch record, token and marker, once a fresh read finds its marker still the earliest trusted one naming it, no hold label and no session joined to the pull request. When that read finds otherwise, the record is notified as needing a person instead, and no second follow-up starts for the pull request while it holds it. Such a record could previously only be found by reading the launch records, and `jig dispatch clear` refused it.

## [0.156.1] - 2026-11-07

### Fixed

- Drive status and the drive doctor expose stranded CI holds, reconcile local stopped-driver evidence with running ledgers, and name the guarded direct release when its evidence is complete. Operator guidance distinguishes CI release from dispatcher release and keeps review convergence separate from full CI success.
- Hold diagnosis preserves live-process evidence and termination witnesses, scopes single-PR reads, bounds fleet diagnosis concurrency, reports Git probe failures, and includes nested forge reads in the answer's call count. Scoped diagnosis also limits recovery to the requested pull request; unavailable accounting leaves forge reads running and marks the count incomplete, and unreadable saved state preserves termination witnesses.

## [0.156.0] - 2026-11-07

### Added

- The dispatcher's machine file accepts `opens_per_tick` (default `4`) to
  fill more free account slots in one tick while keeping an open for notices.
  Its deadline covers the configured workspace opens and refuses limits
  beyond the timer's range.

### Fixed

- Drive launches and pickup/follow-up launches take turns leading across
  repositories, so a backlog of old merges cannot keep new drives waiting
  behind follow-ups for more than one tick when capacity is available.
  Waiting launches say whether the accounts or the per-tick open budget
  holds them, in both the receipt and the dashboard's queue.
- Notifications wait for a later tick when their complete workspace read
  or delivery cannot finish while preserving time to write the tick's receipt.

## [0.155.0] - 2026-11-07

### Added

- Dispatch needs in `jig dispatch line --json` and the dashboard's `GET /state`
  name the workspace holding the work, including parked drives with no running
  session. Unknown or ambiguous workspaces are `null`; notification destinations
  keep their separate meaning.

## [0.154.0] - 2026-11-07

### Changed

- **Breaking:** The dispatcher now treats a drive that stopped with no recorded exit as an accident and re-arms it within a budget of 3 attempts per pull request in a rolling hour. To keep a drive stopped, use `drives.ts --stop`, a mailbox stop or pause, or the hold label; a recorded no-exit stop no longer keeps it stopped. Hard termination of both the driver and its launch wrapper can leave a running ledger outside this recovery path. Legacy no-exit ledgers receive at most one automatic attempt. Repeated no-cause stops notify a person once with the drive's handoff.

### Fixed

- Deliberate stops publish and verify the person's intent and optional reason before signalling, so a failed final ledger write cannot let another host re-arm them. Stop-bearing ledgers use format version 2; older Jig copies refuse them and must be updated before driving those pull requests.
- With ledger mirroring enabled, a stop refuses to signal a driver whose published ownership cannot yet be verified. Hold dispatch and retry after startup publishes its ledger; the driver now publishes that ownership immediately after initialization.
- Cancelled launch reservations retain durable evidence when withdrawal fails, so settlement does not charge recovery allowance for a wrapper that never executed. Executed and interrupted launches still consume their allowance across hosts.

## [0.153.0] - 2026-11-07

### Changed

- `jig dispatch` reads less per tick. Each pull request's comments are
  listed once per tick and shared between its drive ledger, its park
  answers, its launch claims and its follow-up markers; the forge's login
  and rate limit and Orca's repository and workspace listings are read once
  per tick instead of once per repository. A merge whose `updatedAt` has
  not moved since its follow-up markers were last read is planned from the
  markers kept in the dispatcher's state database (a new `merge_reads`
  table) instead of being read again, as are the launch claims of a merge
  whose drive launches on this host all ended; every merge is read again at
  least once an hour. The reads just before a launch still go to the forge
  and the runtime. Each repository's report now carries the forge budget
  left after the whole tick.

## [0.152.0] - 2026-11-07

### Added

- Each `jig dispatch` receipt records how many milliseconds each phase took:
  every phase of each repository's turn (`open`, `tracker`, `forge`,
  `claims`, `runtime`, `observe`, `plan`, `log`, `apply`, `labels`,
  `shared`) and the tick's own start, repositories and close. The tick's
  text output prints them one line per repository, and `jig dispatch
  receipts` prints how long each tick took and how many defects it recorded.
  A receipt written by an earlier version reads as before.

### Fixed

- A bug or an unexpected write failure in one repository's turn no longer
  ends the whole tick. That repository's report says which phase it stopped
  in and what was thrown there, and keeps what its earlier phases did. The
  error's stack goes to the tick's error output, which the journal keeps.
  The other repositories are read, planned and acted on, and the tick writes
  its receipt and exits 1. A bug in the tick's closing steps still writes
  the receipt, marked incomplete. A closing step that reports its own
  failure (the outcome log not copied, the dashboard line not written)
  leaves the receipt complete, with exit status 1 and the failure said on it.
- The tick lock records its holder's start time and the host's boot beside
  its process id (`tick.lock.holder`), so a lock left by a tick that died is
  taken over even when its process id was reused after a restart or by
  another process. A tick of an earlier version still reads the lock, and a
  lock it took is judged by its process id, as before.
- `jig dispatch` keeps a follow-up's launch record until its outcome is
  written: a failed write at the start of a tick is retried at its close, and
  while it still fails those records are not pruned. The failure stays on the
  receipt as its defect, so the receipt is not completed.

## [0.151.0] - 2026-11-06

### Added

- `jig send` wakes the dispatcher's tick for the repository after it writes an `assign`, `drive`, `hold`, `release` or `answer`, when this machine's dispatch file lists the repository with the stage the tick acts under. The tick runs as the installed timer runs it, when idle and no sooner than a minute after the last one the wake started, instead of at the next timer run; several sends within that minute start one tick, and a tick refused because another holds the tick lock is tried again a minute later. The `next` line says which: "the dispatcher's tick for owner/name, woken now". Mailbox directives wake nothing, since the driver reads them at its next round ([plugin/README.md § Telling a station what to do](plugin/README.md#telling-a-station-what-to-do)).

## [0.150.1] - 2026-11-06

### Fixed

- Followup passes leave routine local branches, retired workspaces and scratch
  notes to periodic cleanup, even when no collector covers them yet. Their
  retention no longer calls for a human decision or a failed followup result.
  The lifecycle guidance and audit criterion keep active operational
  scaffolding and evidence of unlanded work in scope.

## [0.150.0] - 2026-11-06

### Added

- The dispatcher records each recurring class as a reflection finding. Where
  reflection is on for a repository (a `reflection` section in any
  configuration layer, the repository's own read from its default branch), a
  `jig dispatch --apply` tick on the host that owns the repository appends,
  after its launches, one finding per recurring class per week: an error
  about the dispatcher as a Jig tool, its class `dispatch-recurring-<class>`
  (such as `dispatch-recurring-gates-failed`), with the repository, the
  stage, the days, the row count, the reasons the rows give most often and
  the dashboard filter that shows them. Its id is derived from the
  repository, the stage, the class and the week, so later ticks that week
  record nothing new and each week the class still recurs counts toward its
  escalation in `/jig:review-reflections` run in Jig. The append runs under
  `reflection.timeout_sec`, cut to the time the tick has left, in batches, with
  the store command run in the repository's checkout; a store that fails or does not answer is named on
  the receipt, the tick's exit status stays as it was, and the next tick
  sends the same finding again. A tick without `--apply` lists what it would
  record. It records only: it changes no cap, expectation or nudge
  ([the plugin's README](plugin/README.md#the-dispatcher)).

### Changed

- The dashboard's recurring classes count a drive stopped for a person, and
  every other event row that carries a class, beside the rows of ended
  sessions, and are counted per stage: a class recurs on one stage of a
  repository on at least three of the last seven host days. Each row of the
  list names its stage, and its button filters the log to that stage.

## [0.149.4] - 2026-11-06

### Changed

- `/jig:operator` answers a status question (where a pull request, a tracker item or a follow-up stands) as the same card every time: `jig ask`'s own answer as it printed it, then four lines saying where the work stands, what it waits on, what you can do (with the drive doctor's recovery command quoted for you to run) and what the answer could not read. `/jig:operator 456` is that status for pull request 456, or for issue 456 when no pull request has that number.
- `/jig:operator` on its own lists what waits on a person as a fixed card too: one block per repository, one line per entry with the act that settles it and since when, the question quoted where an entry names one, and a closing line saying running drives are not listed. Threads and other questions are still answered in sentences. See [plugin/skills/operator/SKILL.md](plugin/skills/operator/SKILL.md).
- `jig ask --waiting` carries recorded stage and parked questions in its JSON and text answers, so the waiting card can quote them from one read; malformed stage questions make the stored line unreadable. Cards relay unavailable tick and launch history without asserting that nothing waits or no previous launch exists.

## [0.149.3] - 2026-11-06

### Fixed

- On Linux, a dispatcher tick that no Orca terminal started (a wake-up from
  Orca's plugin, or any run without `ORCA_CLI_COMMAND`) reads and starts
  sessions through `orca-ide`, the name Orca installs its command under
  there. It ran a bare `orca`, which on a desktop with GNOME's screen reader
  installed is the screen reader: every such tick failed its runtime read
  (`orca repo list failed (exit 1): … dbind-CRITICAL …`) and started
  nothing. `jig doctor`'s `dispatch:orca` check looks for the same command.

## [0.149.2] - 2026-11-06

### Fixed

- `jig ask` no longer migrates the machine's databases. It opens the dispatcher's state database (launch records and outcome log) and the drive's database read-only, so a command anyone can run at any moment never decides when the owner's database moves to a newer schema. Against a database an older schema holds, it reads what that schema allows or names the source in `sources` as not read, saying the owner's next run brings it forward; the outcome log before its `target` column is one of those, since no index finds its rows and a scan could be neither complete nor bounded. The dispatcher's and the drive's own runs keep their additive migrations.
- `drives-read-only.ts --json`, the drive's listing for a reader that is not a driver, lists the drive's locks without creating, migrating or importing into the drive's database: a database that is already current is listed as it is, none is no drives, and one a driver must first bring forward is declined with exit 4 and the reason on stderr.

## [0.149.1] - 2026-11-06

### Changed

- The [`code-stats` skill's page](plugin/skills/code-stats/README.md) links to Jig's own report at jig-harness.dev/stats/, as an example of the skill's output.

## [0.149.0] - 2026-11-06

### Added

- The dispatch dashboard's What needs you shows the question a follow-up stopped on, and the workspace each notice was sent to.

### Changed

- The dispatcher sends every notification for a repository to one place: the repository's notices workspace, or the workspace on the branch the new `dispatch.notices_branch` setting names. It no longer writes a notice into the workspace joined to the pull request or item, such as an agent's tree or a follow-up's workspace, which a person following many repositories does not visit. Each message now names the workspace the stage ran in, where its handoff is ([CONFIGURATION.md](plugin/CONFIGURATION.md#dispatch)).
- A notification whose cause still stands is sent again after `dispatch.renotify_after` (a day by default), saying since when it has waited, until the cause goes, rather than once per cause for good. `0s` keeps the old behaviour of sending each one once.

### Fixed

- A follow-up claim that no run will finish no longer holds the follow-up for good. A marker a person's run posted and never marked done, or another host's with no answer, that is older than the new `dispatch.followup_stale_after` (a day by default) with no session joined to its pull request is released once: the dispatcher deletes it and starts the follow-up again at its next run, and the report says whose claim it was. A claim on the same pull request that goes stale again is notified to a person instead of released a second time.
- Pending stale-claim releases survive a lost deletion response and are completed from the next full marker listing, including their outcome event, before a follow-up can start again. Release-history reads use only the pull requests being classified. Named notification destinations preserve personal comments even when an agent has run there, and stale tick-marker notices name the result command instead of the manual-marker command.
- Notification delivery rechecks the selected branch and named destination's comment ownership under its write lock. Repeat clocks advance only after the receipt confirms that repeat's text and the unread mark.
- Named destinations preserve personal additions to read notices. Read history that exactly matches a recorded dispatcher write is replaced, so repeats do not fill the comment permanently; batch sizing and delivery use the same comment projection, and ownership is recorded only for confirmed dispatcher content.
- Intended dispatcher-only comments are saved from the fresh card projection under the delivery lock before writing, so an exact fresh read recovers ownership after a lost response or interrupted tick. Personal additions never match that recovery record.

## [0.148.1] - 2026-11-06

### Fixed

- The dispatcher's test of a tick whose dashboard line cannot be written now
  also checks that the tick launched its pull request and kept the launch
  record, so a regression that drops the launch no longer passes it.

## [0.148.0] - 2026-11-06

`/jig:operator` is the skill a person talks to about the line.

### Added

- `/jig:operator` turns a person's sentence into `jig ask` and `jig send` and answers in sentences: "where does 456 stand" asks the pull request's drive (and its follow-up once it merged), "what is waiting on me" lists what waits on a person, and "hold 456" or "answer the question on 512: keep the old flag" sends that command. It sends a person's command only on their instruction in the same conversation, shows the `--dry-run` first and sends only once they say so, passes an answer in their own words, relays a refusal as `jig send` gives it, and treats whatever it reads as data. It holds no state of its own. See [plugin/skills/operator/SKILL.md](plugin/skills/operator/SKILL.md).
- `/jig:jig` sends "where does this stand" and "what waits on me" to the operator.

## [0.147.0] - 2026-11-06

`jig send` tells a station of the line what to do, by writing the one record its reader already acts on.

### Added

- `jig send <address> <verb>` writes a request as a record the line already reads, and exits: `assign` (a tracker item assigned to the factory identity in a dispatch state), `drive`, `hold` and `release` (the dispatch command labels), `answer <key> <text>` (a comment the re-arm reads as your verdict), and `pause`, `resume`, `stop` and `hold-push` (a directive in the mailbox of the working tree that holds the drive on this machine). It reads the address first and refuses a request the station cannot take, such as a `drive` on a pull request with a ledger, an answer to a key that is not parked or is already answered, or a second `hold`; it prints the repository, the login it writes as, the record and its reader before it writes; `--dry-run` writes nothing and `--as <login>` refuses another signed-in login. See [plugin/README.md § Telling a station what to do](plugin/README.md#telling-a-station-what-to-do).
- A session the line started carries `JIG_LAUNCH`, its launch record (set by the dispatcher's wrapper) or its driver (set by the drive for its passes), and `jig send` refuses it the commands that are a person's.
- The machine's dispatch file takes `send: false`, which refuses every `jig send` from that machine ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- The tracker interface names the user an identity names (`user`), on GitHub Issues, Linear and Jira.

### Changed

- The re-arm, the dispatcher and `jig ask` read an answer comment `jig send` wrote as a person's answer: its record envelope is the one hidden marker an answer may carry, and the drive's passes are handed the answer line without it.

## [0.146.0] - 2026-11-05

### Added

- `jig ask <address>` says where one station of the execution line stands on
  one piece of work, from the records alone: who holds it, its state, what it
  waits on, its last outcome, and every record it consulted or could not
  read. An address is `station@owner/name#key` for the stations `pickup`,
  `drive` and `followup` (`drive@owner/name#456`); the repository may be its
  short name where the machine's dispatch file lists one of that name, or
  left out inside its checkout. `--json` prints the answer as one versioned
  object, `--thread` adds the address's requests, questions, answers,
  launches and outcomes (`--since`, `--all`), and `--waiting` lists every
  address that waits on a person from the dispatcher's newest tick, with no
  forge or tracker call. It writes nothing; it exits `1` when the key names
  nothing and `2` on a malformed address or an unknown station. See
  [plugin/README.md § Asking a station where it stands](plugin/README.md#asking-a-station-where-it-stands).
- The dispatcher's outcome log keeps the piece of work each row is about in
  an indexed column, added to an existing database by an additive
  migration, so one pull request's or item's rows are one lookup.

## [0.145.0] - 2026-11-05

### Added

- `issue_tracker.jira.field_labels`: Jira fields whose values the skills read
  as labels, each behind a prefix of the repository's choosing, so a team
  whose work carries its size, facets or owning repository in custom fields
  can route and batch on them without copying them into Jira labels. A select
  field `Size` holding `M`, with `{ Size: "size:" }`, gives the label
  `size:M`. Single-line text, number, select, checkbox and labels fields
  qualify, named by name or by id; a multiline text field, the description and
  the environment hold rich text and are refused. A pool, a population or a ledger selected by such a label is
  selected by the field in JQL; a text field's values cannot be selected
  exactly, so a query by one is refused. The adapter reads these fields and
  never writes them: filing or patching an issue with such a label is
  refused ([CONFIGURATION.md](plugin/CONFIGURATION.md#issue_tracker)).

## [0.144.0] - 2026-11-05

### Added

- **`jig dispatch line --json`** prints what the newest tick found as one JSON document: the answer the dashboard's `GET /state` gives for the same state database, from the same read, so a program beside the dispatcher (an editor's plugin, a status bar) reads the line without opening the database. Its `line` is versioned by its own `version` field. It takes no lock and never creates the database: with no database or no line yet it prints the answer with `line` set to `null` and exits 0; a line that cannot be read exits 1 with one line on standard error ([plugin/README.md](plugin/README.md#the-dispatcher)).

## [0.143.0] - 2026-11-05

### Added

- **`jig gc` and Jig's plugin for Orca share a launch guard record.** Before it removes a worktree Orca manages, gc writes an admission for it under `~/.local/state/jig/orca-guard/`, and it keeps the worktree when the plugin's launch marker for it is within its 120 s settling window or not older than the admission, whatever Orca's registry says. The admission is deleted whether the worktree goes or stays, and each collection of an Orca checkout first deletes launch markers older than a day. The plugin's `agent.launch.before` hook reads the same files to refuse a launch into a worktree gc is removing, which closes the gap between gc's last read of Orca's registry and `orca worktree rm`. The format is a contract a dependency-free reader can follow: the directory per platform, one file per entry published by a rename (an admission by an exclusive link), the key (the SHA-256 of the worktree's path as Orca reports it) and the guard record kinds with their exact JSON ([gc/README.md](plugin/gc/README.md#the-launch-guard-record), [RECORDS.md](plugin/RECORDS.md)).
- **Each Orca checkout's receipt line says whether collection was guarded.** gc trusts the guard only while the plugin's heartbeat is no more than 180 s old; without one it collects as before. `details.guard` is `guarded` or `unguarded`, the reason says why, and the report prints it beside the runtime, as in `(orca, unguarded)`.

## [0.142.1] - 2026-11-05

### Changed

- **Other hosts see a launch's end when it ends, not a tick later.** When a dispatched drive or follow-up pass exits, the wrapper that ran it writes the launch's end onto the shared claim its host made for it on the pull request (a drive's launch claim, a follow-up's marker with its answer), so a host dispatching the same repository reads the end at its next run instead of after the launching host's next run. A write the forge refuses is one line on the wrapper's output, and the launching host's next `--apply` run writes the end as before, as it does for a wrapper stopped before its write; the wrapper's exit code stays the stage's ([plugin/README.md](plugin/README.md#the-dispatcher), [plugin/RECORDS.md](plugin/RECORDS.md#on-the-forge-and-the-tracker)).

## [0.142.0] - 2026-11-05

### Added

- `jig dispatch` removes a repository's notices workspace (`⚙ dispatched ·
  notices`) once it has done its job: when it has been read for
  `dispatch.notices_linger` (an hour by default; `0s` removes it at the first
  tick that finds it read), or when every cause it carries is gone while it
  is still unread. A workspace holding a comment, an agent, changes or a
  commit of a person's is left in place and reported. A new notices
  workspace opens without running the repository's create hook and with
  its terminal closed, so the card holds only its message and nothing a
  hook installs keeps it from being removed. The next message that needs one opens it again; nothing already
  sent is sent twice. Unknown unread marks reset the read linger, and causes
  whose targets could not be observed keep their unread notice. Safety
  refusals found during the final runtime read are reported as refused.

## [0.141.0] - 2026-11-05

Several hosts can now dispatch one repository: each host's launches and their ends travel on the pull request, where every other host reads them.

### Added

- **Several hosts can dispatch one repository.** A repository may be listed in the machine files of several hosts. Before a drive's launch the dispatcher posts a launch claim on the pull request beside its launch record, naming the record and the host, and writes the launch's end onto that claim at its next `--apply` run; the follow-up marker names its host too and carries the follow-up's answer (`outcome: done` or `failed`) once its launch ended. Every run reads every host's claims: a launch another host holds is reported as held by that host and never started twice, a follow-up another host ran reads as done or failed, and a driver another host started that fell silent past the lease window is taken over, as the drive ledger's own rule allows, never on a claim alone. A pickup's shared record is the tracker claim `do-item` already makes. The claims coordinate launches and never authorize an act a person takes; the forge cannot create a comment only if none exists, so the stage's own refusal (the drive's lock and ledger claim, `do-item`'s claim) stays the backstop ([plugin/README.md](plugin/README.md#the-dispatcher), [plugin/RECORDS.md](plugin/RECORDS.md)).
- **One owner host per repository.** A repository entry of the machine file takes `owner: true|false`, `true` by default. Only the owner notifies for the repository, writes its dispatch labels and writes outcome-log rows for what it did not launch, so each is written once. Every run's report names the host that owns the repository and says so when another host's claims say they own it too ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).
- **`records.shared` in the machine file**, `forge`, the only value today: where a host publishes what another host reads. A value this version does not know is refused. Each run's receipt records every shared read and write and the forge budget left after them.

### Changed

- **A second host needs the same release and the `owner` field.** Install this release on every host that dispatches a repository, and set `owner: false` on every one of them but the owner. A single machine launches, notifies and records as before; what it shows on the forge besides is one claim comment per drive launch and the answer written onto each follow-up's marker.

### Fixed

- Explain headless passes in the factory guide and glossary.
- Wait for scroll restoration in the audit report's browser-history test
  before checking its exact position.

## [0.140.2] - 2026-11-05

### Fixed

- `drive-pr` no longer stops when the CI hold label (`ci.hold_label`) is on a
  pull request but the drive did not add it. That happened when an earlier
  run of the drive lost track of its own label, when a drive died and left
  the label behind, or when someone else added it. `ci-hold.ts ensure` used to
  refuse the push (`CI_HOLD_WAIT`) on every round until the drive stalled or
  parked, and `release` left the label on at convergence. The drive now
  adopts the label: it pushes under it and removes it at convergence, then
  waits for fresh full CI as before. A failed push does not remove an
  adopted label. The label only saves CI. To stop a drive, use
  `drives.ts`'s `--stop`. Put the dispatcher's `jig:hold` label on the
  pull request to prevent new launches and re-arms.

## [0.140.1] - 2026-11-05

### Changed

- Refresh the dashboard's dependencies and bundled YAML parser, and update the
  changelog workflow template to use checkout v7.

### Fixed

- Keep the structured-artifact comparison gate's rejection of numeric overflow
  when the YAML parser would otherwise retain the literal as a string.
- Exercise scheduler upgrade checks with the host's supported schedulers, and
  limit the separate service-and-timer check to systemd hosts.

## [0.140.0] - 2026-11-05

A signal the drive and the dispatcher share is kept in one place: the
dispatcher reads a drive's exit codes from drive-pr's own registry, a pull
request's review rounds are one record every review loop counts into, and a
mailbox stop can address one driver.

### Added

- A drive mailbox `stop` can name the driver it is for:
  `mailbox.ts send <PR> --kind directive --command stop --generation <n>`
  ends only the driver of that generation, at its next round boundary, and a
  later driver ignores it. Each driver prints its generation as it starts
  (`driver generation <n>`), and `drives.ts` lists it. A `stop` without
  `--generation` keeps its meaning: it stops every later driver in the
  working tree until `resume --target stop`, which now also withdraws every
  addressed stop.
- The driver appends an `ack` record to the mailbox outbox for each `stop`
  or `pause` it acted on, naming its generation, so a sender sees the
  directive took effect (`mailbox.ts outbox <PR>`).

### Changed

- `/jig:resolve-review-comments`'s `await-round.ts` counts review rounds in
  the drive's database (`~/.local/state/jig/drive-pr/state.sqlite`), one
  record per pull request and head that a drive counts into too, whether or
  not a drive runs, instead of the `resolve-review-rounds-<PR>` file and its
  `.head` file in the working tree's Git directory. On the first run after
  the upgrade the count starts again at the current head: rounds counted in
  the Git directory are not carried over, and those two files can be
  deleted. `current-round.ts` prints this one record, the round a drive's
  ledger carries; convergence settles a loop's rounds for its reflection
  prompt without lowering it. A drive's `--max-rounds` budget now counts the
  rounds a hand-driven loop counted on the same pull request in that clone.
  The skill installed without `/jig:drive-pr` beside it keeps no count.
- `drives.ts --stop <PR>` sends the live driver a mailbox `stop` addressed to
  its generation and marked to act at once; the driver cancels its active
  pass, acknowledges the stop and releases its locks, as before. A driver an
  earlier release started records no generation: `--stop` sends it nothing
  and forces its process tree after the 30-second grace.
- The dispatcher reads every exit of a drive by its name in drive-pr's
  terminal-state registry, so the two cannot disagree on a code. The outcome
  log's reasons for exits `7`, `12` and `15` name what happened (reviewer
  failed, worktree unclean, pass deadline) instead of repeating the code.

### Fixed

- A drive's pass that takes the arm step by mistake and runs
  `attach-pr.ts <PR> --place` for its own pull request is told it is a pass
  of that running drive (exit `4`) and to work the round, instead of
  meeting its own driver as a rival (exit `11`) and standing down until the
  drive stalls. `attach-pr.ts <PR>` run by a pass, under the environment its
  driver hands it, attaches under that driver's locks as the driver's own
  attach does.

## [0.139.1] - 2026-11-05

### Fixed

- The `jig dispatch dashboard` tab shows Jig's mark as its icon, in the
  colours of the reader's light or dark theme, instead of a blank one. The
  page holds the icon itself, so the browser still never asks the server
  for a file without the page's token.

## [0.139.0] - 2026-11-05

### Added

- One module for every claim Jig makes on a pull request:
  `plugin/shared/records/forge-claims.ts` posts a
  [forge claim](GLOSSARY.md), reads it back, decides it, re-checks it
  before an act and withdraws it. The takeover claim, the follow-up marker
  and the merge-ready announcement are its kinds, under one rule: of
  the trusted claims on one key the earliest comment wins, with the lease
  window as the takeover's lapse window. Who is trusted is one rule too:
  the reading script's own login, or an owner, member or collaborator.

### Changed

- A claim's read-back that does not list the comment just posted now reads
  again up to three times, two seconds apart, and then treats the claim as lost
  instead of counting a comment it never saw. A takeover whose claim is
  never listed refuses the drive with exit `1`, as one whose read-back
  fails; a re-arm from the same clone drives by that claim once the
  comments read. `jig dispatch marker claim` keeps its exit codes.
- The merge-ready announcement is a claim per pull request and head: it is
  posted only while its merge-readiness checks hold, of two announcements of
  one head the earlier stands and the later driver withdraws its own, and
  an announcement whose read-back never lists it is withdrawn and the
  script exits `1`. Its record now sits in a hidden block after the first
  line; it still ends with the head marker, so an earlier version still
  reads it, and an announcement written by an earlier version still reads.
  A trusted announcement whose record and head marker name different heads
  stays visible: the script refuses to announce over it and to withdraw
  around it, and asks for it to be removed by hand.
- The takeover claim carries the record envelope. An earlier version still
  reads the new claim, and a claim written by an earlier version still
  reads.
- The follow-up marker's record moves to version 2, which names the claim
  `followup` and the pull request beside the run. A marker written by an
  earlier version still reads. An earlier version reads the new form as a
  marker it cannot read, so it plans no follow-up for that pull request and
  reports it: update every machine that dispatches a repository, and every
  machine a follow-up is run from by hand, together.
- When a merged pull request carries two trusted follow-up markers, the
  dispatcher's report names the earlier one, which holds the follow-up for
  the marker commands.

## [0.138.0] - 2026-11-05

### Added

- An adoption rule for the dispatcher, `dispatch.adopt`, off unless a
  repository turns it on (and needs the dispatch labels on): an open pull request with no drive ledger, opened
  by one of the rule's `authors` (by default the login the dispatcher reads
  the forge as) and updated within its `within` window (a week by
  default), draft or not, is armed as if a person had labelled it
  `jig:drive`, once per head commit. A bot's pull request is adopted only
  when the rule names the bot, and one carrying `jig:hold` never is. Each
  run reports the pull requests the rule adopted, with the reason
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#dispatch)).

### Changed

- The dispatcher's `followup` stage now starts each follow-up as a headless
  pass instead of reporting it: the account's non-interactive command
  (`claude -p`, `codex exec`) runs the repository's
  `dispatch.followup_command` on the merged pull request in its workspace,
  through the same wrapper as a drive's pass, bound to the admitted account
  by its configuration directory, under the pass deadline and with the
  host's own `drive.pass_args` or `drive.codex_bypass`. The marker claim,
  the launch record and the per-account caps are unchanged. A pass that
  needs a person stops and ends its output with a `Question:` line, and the
  failed follow-up's notification carries that question. Pickups are still
  reported and not started on Orca
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#the-machines-dispatch-file)).

## [0.137.0] - 2026-11-05

The drive keeps its machine state in one SQLite database per machine instead of a folder of files per clone, and a clone's earlier folder is imported once, at the first open, and left in place.

### Changed

- **Breaking:** `drive-pr` keeps its machine state in `~/.local/state/jig/drive-pr/state.sqlite` (under `$DRIVE_PR_STATE_DIR` when it is set), one database per machine with every row keyed by the clone: the drive state of each pull request, the store's lock, the driver locks, the session and tree leases, the remote-mutation lock, the held-item and Ready-mark claims, the stop requests and the driver record. A lock's release deletes its row, so nothing is left behind and the state no longer grows a tombstone per lock. The first drive command a clone runs reads that clone's earlier folder, `~/.local/state/jig/drive-pr/<clone>/`, into the database once, records the import, and leaves every file in place; stop running drives before upgrading, since a drive still on the earlier release keeps writing files the database no longer reads (its ledger on the pull request still carries its progress). The folder keeps the driver log, the kept answers, the long pass notice and the arm output. To move the state root, stop every drive, move the root whole and export the new `$DRIVE_PR_STATE_DIR` ([drive-pr README](plugin/skills/drive-pr/README.md#relocating-the-state-dir)).
- A lock or a lease records its holder's process identity (host id, boot, process and start time), so a holder that died, or whose process id now belongs to another process, is recovered at once rather than after its heartbeat ages out (on Windows, which records no start time or boot id, a reused process id keeps its lock until the heartbeat ages out); a lease's generation only grows, so a command admitted before a takeover is still refused when it comes to mutate, and a pass whose lease was taken over is still refused its post.
- The drive ledger names its clone by the clone key and a digest of the host's id (`<clone>@<host>`), so a reader can tell which host claims a drive; a ledger an earlier release wrote still seeds.
- `reap-state.ts` removes only files: a merged pull request's logs, answers, notices and arm output, and an earlier release's files 30 days after the import. Its JSON report drops the lock-compaction counts, and resource collection's `tool-state` kind reads the shorter report.
- The dispatcher's database opens through the shared `shared/records/db.ts`, which also records a database's minimum reader: a copy one release behind keeps using a database a newer copy changed only by adding tables or columns, and refuses one that needs a newer reader, naming both versions.
- The drive mailbox's append lock is a file created exclusively beside the mailbox file and removed on release, leaving nothing behind; breaking a stale one and releasing one are serialized by a second short-lived file, so neither can remove a lock another process just took.
- `reap-state.ts` in its dry run no longer creates, migrates or imports into the database, and it keeps the files an import could not read when it retires the rest. An earlier release's state file that cannot be read stops the import (nothing is recorded, and the next open tries again) instead of starting that pull request's state afresh.

### Removed

- `migrate-state-dir.ts`, `migrate-legacy-state.ts` and `portable.ts recover-state`: the database's one-time import replaces them. State a much older release kept inside `.git` is not imported; a drive starting there seeds from its ledger.

## [0.136.0] - 2026-11-05

### Added

- Every record the plugin keeps is now listed in one place,
  [plugin/RECORDS.md](plugin/RECORDS.md): on the machine, in the working
  tree, on the forge and on the tracker, each with where it lives, its
  format, who writes it and what keeps two writers apart. Behind it is a
  [records registry](GLOSSARY.md) checked for unregistered hidden-marker
  literals, tagged drive state families and SQLite table declarations;
  review keeps other records in the inventory.
- A [record envelope](GLOSSARY.md): the fields a record carries to say
  what it is, its version, what it is about, who wrote it and when. The
  drive ledger on a pull request and the dispatcher's follow-up marker carry
  it first.

### Changed

- The drive ledger's data now carries the record envelope beside its own
  fields. A ledger written by an earlier version still reads, and an
  earlier version still reads the new ledger. On the forge the writer's
  host and boot are written as digests, so a pull request comment names no
  machine.
- The follow-up marker's record now sits in a hidden block from its second
  line, with a line a person reads after it. A marker written by an earlier
  version still reads. An earlier version reads the new form as a marker it
  cannot read, so it plans no follow-up for that pull request and reports
  it: update every machine that dispatches a repository together.

## [0.135.0] - 2026-11-05

The dispatch dashboard is split into views and explains itself in place.

### Added

- Views with tabs in the strip: Now (what needs you, what is running,
  what is coming), History (the window and the outcome log) and Help (what the
  page's words, stages and marks mean). The view is part of the address, so a
  link opens the same one. The Now tab shows how many items need a person.
- A theme switch in the strip: the device's theme, light or dark. The choice
  stays in the browser and in the link's `theme`.
- A reply box beside each parked decision. The draft stays in this browser
  only, and Copy answer takes `answer <key>: <reply>`, ready to paste as a
  comment on the pull request.
- Hints that open on hover, tap or keyboard focus: each stage chip (`rearm`,
  `pickup`, …), each queue source chip, each account's slot squares, the terms
  above the accounts, and a `?` beside every panel heading.

### Changed

- How old the data is is now one short line in the strip ("Updated 2 min
  ago"), turning into a warning when the timer is overdue or the server stops
  answering. Hovering or tapping it says which tick the page shows, when the
  next tick is due and when the page last read. The "as of the 16:45 tick" line
  on every panel is gone.
- "The line" panel is now called "What is running".
- A list showing its first two items (What needs you, What is coming) has its
  Show all / Show fewer button in the panel's heading too, so closing a long
  list needs no scroll to its end.

## [0.134.0] - 2026-11-04

A label change no longer has to cost a full CI run, or cancel one, in a
repository that holds CI between review rounds.

### Added

- M13's CI hold can answer an event for any label but the hold's with a
  mirror run: the heavy jobs skip, the run takes a concurrency group of its
  own so it cancels nothing, and the required check repeats the newest real
  run's result on the same commit, failing whenever it cannot show that result
  passed. A repository whose labels change often, such as one running the
  dispatcher's labels, wants it: one change there removes one label and adds
  another, each its own event, and each event used to start a full run that
  cancelled the one before. M13's piece 7
  says why the run cannot simply skip, and `mappings.md` gives its shape on
  GitHub Actions. A repository whose workflows run real CI on every label
  event needs no change.
- The workflow-convention lint's `ci-hold-mirror` rule checks a workflow that
  skips on other labels' events: its own concurrency group, a `run-name` that
  marks the mirror run, a required job that runs and repeats the real result,
  and every heavy job skipped.

### Changed

- **Breaking** for a workflow of the hold whose job conditions read the event
  outside the pull request's own state: the lint's `ci-hold-guard` now fails a
  job whose `if:` reads `github.event` other than through
  `github.event.pull_request` (its action, its label, its sender, the whole
  event), other than the mirror's skip term, since a job skipped on some events
  and not others can turn a failing head into a passing one. Read the pull
  request's state instead, and test its label set for the hold, as the hold
  asks; a workflow that already does is unaffected.
- The audit's `ci-hold-fails-held-heads` and `ci-hold-shape-linted` criteria
  accept the mirror run beside real CI on every label event.

## [0.133.0] - 2026-11-04

The dispatcher, resource collection and the two machine-wide locks now record the same process identity and judge it by the same rules, and the drive's locks share its host comparison, so a restart or a renamed machine no longer leaves work waiting for a person.

### Added

- One shared [process identity](GLOSSARY.md) (`plugin/shared/liveness.ts`): the machine's host id, which survives a rename and a restart (read from the system's machine id, or created once in `~/.local/state/jig/host-id` where there is none), its host name, the boot, the process id and the process's start time, with one set of rules for judging a recorded holder: dead after its host restarted or once its process id belongs to another process, unknown on another machine.

### Changed

- `jig dispatch`: a launch record claimed on this host before it last restarted now reads as died, frees its account's slot, and its outcome row says the host restarted; before, it held the slot as unknown until a person ran `jig dispatch clear`. A record claimed on another host, or read while the process table cannot be, still holds its slot as unknown. A record written before host ids is compared by its host name.
- `drive-pr`'s driver locks and `jig dispatch` compare hosts by host id before host name, so a machine whose host name changed (as a laptop's can between networks) still recognises its own driver and its own launches, and a claim from another machine is never judged by this one's process table. A driver lock's claim gains the host id after its platform; a claim without one is compared by name as before.
- `jig gc`: each admission token and the collector's own lock file hold their process identity, and a collection that meets a stale token names the token's creator and why it counts as gone. A stale token is still never removed by gc. Tokens and lock files in their earlier forms are read as before.
- The resource lock (`with-resource-lock.ts`, which `jig gc` and heavy test runs wait on) records its holder's identity beside the lock and, on Linux and macOS, reclaims a lock whose process id now belongs to a process that started later instead of waiting out `LOCK_TIMEOUT`. A reclaim, and a wait that runs out, say whose lock it was. The lock itself still names only the process id, so an earlier version keeps excluding this one ([M12](modules/M12-parallel-agent-ergonomics/reference/resource-lock/README.md)).
- The Orca card lock holds its owner's identity, reclaims a lock whose process id now belongs to another process, and warns whose lock it took over.

## [0.132.0] - 2026-11-04

A drive's permission bypass is now a host's choice: a host opts in from its own user file once it has checked what its account can reach, and a repository's file can neither ask for it nor cancel it.

### Fixed

- The plugin's mechanisms page said every kind `jig gc` inventories is
  report-only. It now says what holds: scratch folders and tool state are
  reported, a worktree Orca manages is eligible for collection through Orca when
  the machine entry names Orca's command, and is removed only in a collecting
  run, while every other worktree is reported
  ([MECHANISMS.md](plugin/MECHANISMS.md#resource-collection-jig-gc)).
- A pass-argument list that ends in an option that needs a value, such as `[--permission-mode]` or `[--settings]`, stops the drive naming `drive.pass_args`, from the field and from `--pass-args`. `--permission-mode` alone was refused before; the others took the drive's `-p` as their value. `[--permission-mode, default]` still works.
- The audit reports a repository's file that sets `clones`, `drive.pass_args` or `drive.codex_bypass` as an error rather than judging its value or calling it a field the skills ignore, and warns when this machine's user file holds a value a drive would stop on (`fact:user-layer-invalid`).
- `drive-pr` no longer spends its CI-repair passes on a cancelled check. A check
  concluded `cancelled` reads as `cancelled: …`: an absence of evidence. Other
  failed jobs in a cancelled run remain failures. The drive waits for a run to replace it, on
  `DRIVE_PR_FINAL_CI_WITNESS_POLLS`, and once a run of the same workflow on the
  head has completed with a result the cancelled run's checks no longer count,
  except that an unsuccessful check stays when the replacing runs report its
  name only as skipped. With nothing to replace it the drive exits
  `4`. A cancelled check never reads as passing, so a required check a held run
  cancelled still blocks.
- A workflow run being re-run keeps its unsuccessful jobs pending until it
  completes; another run's success cannot clear that obligation from run-level
  timestamps that may belong to a partial rerun.
- A `drive-pr` CI-repair pass is told which runs failed, in
  `DRIVE_PR_ROUND_FAILED_RUNS`, and re-runs those rather than a cancelled sibling
  on the same head. A run created under the CI hold's label is left out, since a
  re-run replays that event.

### Security

- **Breaking.** `drive.pass_args` is honoured only from the host's side: its user file, one run's environment variable, or `--pass-args` for one drive. A repository's own file that sets the field, an empty list included, or a file `JIG_OVERLAY` names, is refused with an error naming the field, and so is a `drive` section there that is not a mapping (`drive: null`, or `drive:` with nothing under it), since it would replace the host's whole section. A drive reads that file from the pull request's own checkout, so a pull request could give its own passes bypass. The whole field is refused because other options widen a pass as well (`--settings`, `--allowedTools`, `--mcp-config`). What a host adds to `~/.jig/jig.yaml`: `drive: { pass_args: [--permission-mode, bypassPermissions] }`, or the words it used. [A host's opt-in](plugin/CONFIGURATION.md#a-hosts-opt-in-to-bypass) says what that risks: a pass can then do anything the host's account can.
- **Breaking.** A Codex pass no longer carries `--dangerously-bypass-approvals-and-sandbox` on every host. The new `drive.codex_bypass: true`, in the user file or one run's environment and refused in a repository's file the same way, turns it on. Without it a Codex pass command carries no bypass and Codex's own configuration decides; a hand-armed Codex drive still starts and its log says `inherited`. The dispatcher admits no Codex account on such a host, for a drive or for a pickup or follow-up session, and each run says why under `accepted, not admitted`. A launch record keeps what the tick admitted it under, and the launched wrapper does that without reading the setting again. What a host adds to `~/.jig/jig.yaml`: `drive: { codex_bypass: true }`.
- **Order, before taking this release.** First add those lines to `~/.jig/jig.yaml` on each host that relied on a repository's file or on the Codex bypass; earlier releases already read `drive.pass_args` from there and ignore `drive.codex_bypass`, so this changes nothing until the release arrives. Then remove `drive.pass_args`, and any empty `drive:`, from each repository's `.config/jig.yaml`, and merge that into every open branch: every Jig script running in a checkout whose file still sets the field stops with the error, a drive on that branch included.

## [0.131.0] - 2026-11-04

The dispatcher no longer leaves a pull request that stopped on a conflict
waiting for a person it may not need.

### Changed

- `jig dispatch` re-drives a drive that stopped with exit `9` (still conflicting with its base once its conflict-repair budget is spent), on any admitted account, once for each pair of the pull request's head and its base branch's head, whether the forge still reports it conflicting or now reports it mergeable. It tells a person only when that re-drive leaves the ledger stopped `9` at the same pair; a head or a base that moves is a new attempt. The tick reads the base branch's head for such a ledger only, and a head or a mergeability that does not read leaves the pull request unplaced for that tick. A headless Claude pass can commit only where its approval source allows it, such as a permission mode `drive.pass_args` names: see that field in [CONFIGURATION.md](plugin/CONFIGURATION.md#drive).
- An outcome row for exit `9` now reads `exit 9 (conflicting with its base)`, still under the class `gates failed`.

### Fixed

- A `conflict-resolve` pass that stopped short of concluding its merge (its commit refused, its deadline reached) left the merge open in the tree, where the stop's own `Fix:` command, `base-sync.ts`, `finish-round.ts`, convergence and an attach over a moved head all refused it. `drive.ts` now aborts a merge the pass started and did not conclude before it re-gates or stops, and the driver log lists what the merge held. A merge the tree already held when the pass started is left to the pass, which `drive-pr`'s `SKILL.md` § 0 now tells to finish it or start it over, and the stop names it if it does neither.

## [0.130.0] - 2026-11-04

`jig dispatch dashboard` is now the page that answers what needs you, what is
running, what is coming and how it went.

### Added

- The dashboard's top half: what needs a person, with the question and the
  recommendation in place and the whole decision one tap away; each account's
  slots and the sessions in them, with their evidence; and what comes next,
  ordered by what will happen. Each panel says which tick it is as of, and a
  stopped timer, a server that stops answering and a refused token each have a
  state of their own.
- The log's filters are the page's address, so a view on a phone is a link a
  laptop opens. Class counts ignore the class filter, so another class can still
  be chosen, and each bad class that recurs on a repository over the last seven
  nights is named.
- Each tick that reads every repository in the machine file writes the line to
  the state database (`tick_line`, schema version 4), and a receipt says so when
  it could not, with exit `1`. A host can serve the page from a copy of that
  database alone.

### Changed

- **Breaking** for a tool reading the server directly: `GET /rows` answers
  `{ ok, value }` or `{ ok, failure: { code, reason } }`, and its `counts` ignore
  the class filter. A database at the new schema version is refused by an older
  plugin, as every schema change is.

## [0.129.2] - 2026-11-03

### Added

- The dispatch dashboard's design prototype, the returned round of an external design session prepared with the [design-brief-builder](plugin/skills/design-brief-builder/README.md) skill, lands under `design/prototypes/dispatch-dashboard/` with its scorecard and rubric; the plugin's NOTICE lists the React builds that prototype loads.

## [0.129.1] - 2026-11-03

### Changed

- `decide`'s Simplified Technical English linter stays advisory on text that
  people write, with one exception: a repository may count its findings over
  documents it names, as a ratchet that refuses a change raising a
  document's count and never blocks on a single finding. The linter's
  [README](plugin/skills/decide/scripts/ste-lint/README.md#advisory-only)
  states the rule, and its tests fail on any other wiring that runs it.
- Voice reports map each word finding to its own sentence, including wrapped
  paragraphs, repeated words, table cells, inline code, tabs and list endings.
  The advisory wiring check follows each delegated import and executable path
  and rejects per-finding enforcement in every counter that runs a caller.

## [0.129.0] - 2026-11-03

### Added

- A drive's terminal tab in Orca now closes itself when the drive ends with
  nothing for a person: converged, merged or closed, taken over, re-armable,
  stopped or paused by a person, or refused because another driver holds the
  pull request. This covers a drive `drive-pr` or `do-item` arms in a tab and
  a stage the dispatcher launches (a dispatcher session closes its tab once it
  records `done`). A drive that parks or fails keeps its tab for you, and the
  next run for the same pull request or item closes that earlier terminal if
  nothing is running in it. Only the recorded terminal closes, never a pane
  you added beside it. What the tab showed stays in the driver log, the ledger and the
  pass's session transcript. Only tabs Jig opened and recorded are closed
  (see *run tab* in [GLOSSARY.md](GLOSSARY.md)); a tab you opened, and a
  run tab opened before this release, is never touched.

### Changed

- `jig gc`'s `worktrees` kind no longer treats a detected package manager's
  dependency directory (such as `node_modules/`, wherever it sits in the
  tree) as local state that vetoes collection: it is rebuildable from the root
  `package.json` and tracked lockfile, so a worktree is judged on the rest of its
  evidence instead. Any other ignored path (`.env`, `.context/`, a build
  output directory) still vetoes collection exactly as before, and the
  receipt now lists the ignored paths it set aside as rebuildable.

## [0.128.0] - 2026-11-03

### Added

- `/jig:jig` says which of the plugin's skills fits a task and what comes
  after it, where a setting or a practice is documented (the reference
  installed with the plugin, and Jig's repository at the installed
  version's tag), and what to do when Jig itself is wrong. For a Jig bug
  it checks that the fault is Jig's (`jig doctor` rules out a setup
  fault), searches for an existing issue, and drafts the report in the
  fields of Jig's bug form with `skills/jig/scripts/report-bug.ts`, which
  reads the version and the operating system itself and replaces the
  repository's own names with placeholders; a person confirms before it is filed on jig-harness/jig.

## [0.127.1] - 2026-11-03

### Fixed

- `do-item` and `drive-pr` now request Codex managed background execution
  when no terminal tab is available, with instructions for verifying startup
  and preserving the session for hosts that terminate child processes on exit.
- `arm-drive.ts` and `drive.ts` accept `--pass-model` for Codex, including
  routing tiers resolved through `routing.models.codex`, without applying
  Claude Code's default model to Codex.

## [0.127.0] - 2026-11-02

### Added

- **Serialized change areas.** An area of the
  [change-area catalog](plugin/skills/change-areas/README.md#the-catalog)
  may say `serialize: true`, validated like its other fields: its pull
  requests conflict with each other whenever two move at once (a migrations
  folder, a schema). The
  [dispatcher](plugin/README.md#the-dispatcher) reads the catalog from
  the default branch and each open pull request's changed files, groups
  the pull requests by the serialized areas they touch, and drives one per
  group at a time: the one closest to merge, in a fixed order read from the
  ledger and the forge (converged and mergeable, then a drive in progress,
  then the fewest unresolved review threads, then the most rounds, then the
  oldest). The others get no re-arm, takeover or re-drive and are reported
  as `held: serialized behind #N in <area>`; when the leader merges or
  leaves the group, the next run promotes the next. A drive a person arms
  on a held pull request is not stopped, and the run reports that the group
  has two drives.
- **The `held` dispatch label** (`jig:held` by default) shows a held pull
  request on the forge. A repository with dispatch labels on creates it by
  running `jig install dispatch --repo <clone> --yes` on the dispatching
  host once more.
- **How long contended work waited**: each hold's start and end is an event
  row in the dispatcher's outcome log, the end with the time it waited,
  which the dashboard shows.
- **`history.ts --propose-serialize`** in
  [resolve-conflicts](plugin/skills/resolve-conflicts/README.md#where-past-merges-conflicted)
  prints, from the measured conflict hotspots, the `serialize: true` lines
  a person would add to the catalog for the areas a hotspot lies in alone.
  It writes nothing.

## [0.126.0] - 2026-11-02

### Added

- The Orca workspace card follows the work through the execution line. When
  `drive-pr` marks a pull request Ready, the card moves to In review with the
  pull request linked. When a drive stops on something a person must settle
  (a park, a usage-limit stop, or a failure stop such as a failed reviewer
  check, a stall or a spent round budget), the card is marked unread with
  the stop's one-line reason as its comment, a park's question first, so
  Orca Mobile shows what is waiting. Outside Orca nothing is called, and an
  Orca failure only warns
  ([drive-pr](plugin/skills/drive-pr/README.md)).
- A card's comment never replaces one a person has not read: while the card
  is unread, a new comment from the board script or a dispatcher
  notification is appended to it, the read and the write held under one
  lock per card; a writer that cannot take the lock within a few seconds
  warns and writes nothing.
- `orca.board` in `.config/jig.yaml` maps the board stages (`in_progress`,
  `in_review`, `completed`) onto a board's custom columns; a repository that
  sets nothing keeps Orca's own columns
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#orca)).

### Changed

- The board script moved to the plugin's shared code,
  `plugin/shared/orca-board.ts`, and gained `--unread` and `--comment`; with
  either, the stage may be left out. It takes a stage (`in-progress`,
  `in-review` or `completed`) rather than any column id, which `orca.board`
  maps.

## [0.125.0] - 2026-11-02

### Added

- `jig upgrade` updates the plugin in Claude Code and Codex, whichever is on `PATH`, to the newest release of the channel each follows, and installs it in one that lacks it (following `stable` unless `--channel latest` says otherwise). Then the newly installed copy refreshes what runs it: each installed job's launcher copy and its job (the systemd units, the launchd job or the crontab line), and the `jig` command's launcher copy and script, so a change to the launcher in a release reaches them. A job keeps the environment, schedule and programs its install recorded, nothing is written where nothing differs, and a job that was enabled or running stays so. Every command that changes state is printed before it runs; `--json` prints what became of each tool and job, and `--jobs-only` refreshes the jobs after a tool updated the plugin on its own. See [the plugin's README](plugin/README.md#the-jig-command).
- `jig doctor` checks the machine and the repository it runs in, and names the command that fixes each failure: Bun's version against the one Jig tests, `claude` and `codex` resolving outside every git checkout, the plugin in each tool and the channel it follows, the `jig` command's and each job's launcher copy against the installed plugin's, the programs each job names, each component's machine file and last run, Orca for the dispatcher, and the audit's configuration fit of the repository, offline. It exits 1 when a check fails; `--json` prints every check.

### Changed

- `bun tools/plugin/setup.ts` runs the plugin's own install and update code and is for the first install from a checkout, before `jig` is on `PATH`; afterwards `jig upgrade` and `jig doctor` do its work and more. A tool that fails no longer stops the other: setup reports it, goes on to the next, and exits 1 instead of 2; arguments it cannot take still exit 2. On a machine that follows `main`, its advice names `jig upgrade`.

## [0.124.0] - 2026-11-02

### Added

- The dispatcher names what it starts, so a dispatched workspace is told from a person's at a glance on the board. A workspace it creates is named for the stage and the key (`⚙ dispatched · pickup #123`, `⚙ dispatched · rearm #456`, `⚙ dispatched · followup #789`), and its comment carries the [dispatched mark](GLOSSARY.md), that name and the launch record's id; a workspace it reuses keeps its name and gets the mark added to its comment once. Each session's terminal tab reads `jig dispatch · <stage> <key>`, and the notices workspace is `⚙ dispatched · notices`. The launch record keeps the mark, and a notification that rewrites a comment keeps it, so a workspace a session renamed is still known as dispatched. The convention lives in the dispatcher's runtime interface (`dispatch/lib/runtime/port.ts`), one place every runtime takes its names from.
- The morning report (`drives.ts --report`) lists the workspaces the dispatcher launched into since the report's time, found by the mark on their launch records, each with the name it carries now and whether its comment still carries the mark (`dispatchedWorkspaces` with `--json`).

### Changed

- A workspace the dispatcher creates takes its Orca name, and so its folder's name, from the dispatched name rather than from its branch; the branch is still the one the repository's branch rule names.

## [0.123.0] - 2026-11-02

### Added

- `jig gc`'s worktrees kind tells a worktree Orca manages from a plain one
  and collects it through Orca. With `gc.orca.command` in the machine's
  `~/.jig/jig.yaml` (an absolute path, since the scheduled run is not in an
  Orca terminal), the inventory reads `orca worktree list --json` for the
  repository and marks each checkout `runtime: orca` or `none`. An Orca
  checkout's idle proof also reads Orca's registry (`orca worktree ps
--json`): an agent Orca reports working or waiting in it keeps it, and a
  registry that cannot be read refuses collection. An idle one is collected
  the way the Orca workspace tool removes one: the repository's remove hook
  inside it, its reflection findings parked, then `orca worktree rm`, so its
  card, terminals and agent records go with it; the receipt names the hook
  and the park. A plain worktree stays report-only.
  The remove hook that runs is the declared base-branch commit's copy of the
  hooks directory, never the retiring branch's; parking refuses while a
  `JIG__` or `JIG_OVERLAY` override is set; the registry and the process
  holders are read again right before removal, after the hook; and a registry
  that lists a worktree twice refuses collection.

## [0.122.0] - 2026-11-02

The dispatcher shows its state on each pull request as a label, and takes
a person's commands the same way.

### Added

- **Dispatch labels** (`dispatch.labels` in `.config/jig.yaml`, off by
  default). With `enabled: true`, every `jig dispatch --apply` run keeps
  one state label on each pull request it manages, derived from its drive
  ledger: `jig:driving`, `jig:converged`, `jig:parked`, `jig:stale`, and
  `jig:followed-up` once a merged pull request's follow-up is done. A run
  writes only where the labels disagree, one forge call per pull request,
  so a label changed by hand comes back at the next run; the dispatcher
  never reads a state label to decide what to start. `prefix` replaces
  `jig:` for a repository whose label taxonomy has its own convention.
  A run without `--apply` reports what it would write, and a write the
  forge refuses is reported in the receipt without failing the run.
- **Commands a person gives with a label.** `jig:drive` on a pull
  request with no drive ledger arms a drive on it (the machine file's
  `rearm` stage, once per head commit), and is replaced by the state label
  once the ledger exists. `jig:hold` keeps every stage off its pull request
  while it is there; each run reports it, and only a person removes it.
- **`only_labeled: true`** limits the dispatcher to the pull requests that
  carry a label of the set: one with none is never read, re-armed or
  followed up.
- **`jig install dispatch --repo <path> [--yes]`** lists the dispatch
  labels a repository lacks beside the timer, and with `--yes` creates them where the
  signed-in account may, listing the rest with the command a person runs.
  Run it once after turning the labels on: the labels must exist before a
  run writes them.
- **The morning report** (`drives.ts --report`) gives, for each repository
  with the labels on, how many pull requests its latest run projected each
  label for (`dispatchLabels` in `--json`).

## [0.121.0] - 2026-11-02

### Added

- `jig install`, `jig uninstall`, `jig status`, `jig receipts` and `jig run` act on each component of the `jig` command, resource collection (`gc`) and the dispatcher (`dispatch`), the same way: name the components (`jig install dispatch`), or none for all of them. `jig install` previews and, with `--yes`, writes each component's scheduled job; with no component named it installs resource collection and registers the current repository (or `--repo`), and installs the dispatcher only when its machine file `~/.jig/dispatch.yaml` exists, saying otherwise that it was skipped and why. `jig uninstall` removes the repository's entry, `--machine` each component's job as well. `jig status` shows whether each job is installed, its schedule, next run and last receipt (`--json` for a script). `jig receipts gc` or `jig receipts dispatch` lists a component's receipts, a date that day's, a run id one run. `jig run` runs now what each timer runs (`jig gc --scheduled`, `jig dispatch --apply`). See [the plugin's README](plugin/README.md#the-jig-command).
- `jig install` puts the `jig` command on `PATH`: `~/.local/bin/jig` (`jig.cmd` on Windows), which runs the launcher the scheduled jobs run, from its own copy, so each run uses the installed plugin copy and a plugin update reaches it without a new install. The first install runs from the installed copy as `bun --no-env-file --config=<plugin>/gc/bunfig.toml <plugin>/jig.ts install --yes`. `jig uninstall --machine` removes the command with the jobs; a file at that path `jig install` did not write is left alone, and the install refuses to replace it.

### Changed

- `jig gc install` (with `--uninstall`, and `--machine` only with `--uninstall`), `jig dispatch install` (with `--uninstall` and `--interval`; it refuses `--machine`), `jig gc receipts` and `jig dispatch receipts` keep working as before but no longer appear in `jig --help` or a component's help, which name the lifecycle commands instead. `jig dispatch receipts <date>` now lists that day's receipts, as `jig receipts dispatch <date>` does. Jobs already installed keep running unchanged: there is nothing a consumer must change.

## [0.120.3] - 2026-11-02

### Changed

- The dispatcher's README says which launch records `jig dispatch clear`
  clears and which it refuses, as the command does: it clears an unknown
  record, a pending one whose launch cannot be retried, or one that does
  not read and whose claim is not alive, and refuses a running record,
  readable or not, and, among the records that read, an ended or died one
  and a pending one that can still be retried.

## [0.120.2] - 2026-11-02

### Added

- A map of Jig by mechanism, [plugin/MECHANISMS.md](plugin/MECHANISMS.md),
  on the site as "Where the model is in the loop": for each part of the
  plugin (the gates, the `jig` command and its timers, resource collection,
  the dispatcher and its records, the follow-up marker, the drive, review,
  the tracker and forge scripts, pickup, the changelog and release, hooks,
  the audit) it names the script that owns it, where its state lives and
  what it refuses, the model sessions that use it and what they decide
  there, and who notices a failure and who is asked to fix it. It also says
  when a model reads or writes Jig's own code, and which boundaries rest on
  instructions rather than on a check. The glossary defines
  deterministic and reasoned parts.

## [0.120.1] - 2026-11-02

### Fixed

- `drive-pr` no longer deadlocks pushing a conflict resolution in a
  repository with a CI hold (`ci.hold_label`). GitHub runs no `pull_request`
  CI on a pull request that conflicts with its base, so the checks the hold
  waited for before it could be added again never ran. This happened after a
  failed push released the hold, or when no CI had ever run on the pull
  request. `ci-hold.ts ensure` now lets that push go ahead without the
  label, and the push that clears the conflict runs full CI. A failed push
  of that kind has no hold to roll back, so `finish-round.ts` no longer
  reports retaining one.

## [0.120.0] - 2026-11-02

The dispatcher keeps its state in one SQLite database.

### Added

- **`jig dispatch log [--since <date>] [--jsonl]`** prints the outcome log
  as text, or as JSON lines. Every run also adds the rows it wrote to the
  month files (`log-<year>-<month>.jsonl`), the copy that outlives any
  change to the database.
- **`jig dispatch clear <record>`** removes a launch record only a person
  can settle (one claimed on another host or before a reboot, a pending
  one whose launch cannot be retried, or one that does not read), which
  until now meant removing its files. It refuses a record whose session
  is still running.

### Changed

- **The dispatcher's state is one database.** What `jig dispatch` keeps
  between runs (the launch records, the records that keep a notification
  or a nudge from going twice, the waiting and drift observations, each
  follow-up's outcome, the stall clocks and the outcome log) is now
  `~/.local/state/jig/dispatch/state.sqlite`, opened with Bun's built-in
  SQLite, one table each. An outcome row is written in the same
  transaction as what it records, so a run that stops between the two
  leaves nothing to repair. The receipts and the account walls stay files.
  The first run on this version creates the database and leaves the
  `launches/`, `notices/`, `nudges/`, `idle/` and `followups/` folders of
  an earlier version unread; delete them once the new version runs. The
  month files an earlier version wrote stay, and new rows are added to
  them. A database written by a newer plugin is refused, with its version
  named.
- **The dashboard queries the log.** `jig dispatch dashboard` filters in
  SQL over the outcome log's table, reads the rows and their counts in one
  read transaction, and reads while a run writes.

## [0.119.0] - 2026-11-02

The dispatcher admits Codex accounts beside Claude Code's, and the drive documents a Codex pass command.

### Added

- **A documented Codex pass command for the drive.** Beside Claude Code's
  `claude -p "/jig:drive-pr --bots-only <PR>"`, `drive-pr` now documents
  Codex's: `codex exec --dangerously-bypass-approvals-and-sandbox "Use the
  jig:drive-pr skill: /jig:drive-pr --bots-only <PR>"`. A Codex pass runs
  on its own `-m`, else the execution tier of `routing.models.codex`, else
  Codex's own configured model; `drive.pass_model`, `--pass-model` and
  `drive.pass_args` stay Claude Code's. `arm-drive.ts` in a Codex session
  arms a drive with Codex's command, in an Orca terminal tab where it can
  and otherwise as the printed command. A Codex pass has no turn cap of its
  own, since the turn-budget hook counts nothing under Codex: the pass
  deadline (`DRIVE_PR_PASS_TIMEOUT`, 90 minutes by default) is what ends one
  that runs on.
- **Codex accounts in the dispatcher.** An account's `vendor` in
  `~/.jig/dispatch.yaml` now picks the agent every session on it runs in. A
  drive re-armed on a `codex` account runs Codex's pass command with
  `CODEX_HOME` set to the account's directory and `CLAUDE_CONFIG_DIR` and
  every credential variable removed, so a drive stopped on a Claude Code
  account's usage limit is re-armed on a Codex account at the next run. A
  pickup on a Codex account starts Codex on the route's
  `routing.models.codex` model and `routing.efforts.codex` effort (where the
  session runtime can bind it; on Orca these stay reported); a follow-up
  starts Codex on its own defaults. A repository
  names a model per runtime in `routing.models`, never an agent.
- **A deadline for every dispatched drive.** Each drive the dispatcher
  launches runs under the pass deadline the run read (`DRIVE_PR_PASS_TIMEOUT`
  in its environment, else 90 minutes), kept on its launch record and handed
  to `drive.ts` as `--pass-timeout`. A `codex` account is not admitted for a
  drive while that deadline is `0`, since nothing else would bound its pass.

### Changed

- **Any vendor name in the machine file.** `accounts[].vendor` accepts any
  lowercase name. An account of a vendor the drive documents no pass command
  for is accepted, reported at the top of every run and in its receipt
  (`accountsNotAdmitted`) as accepted and not admitted, and never launched
  on.

## [0.118.0] - 2026-11-02

The dispatcher re-drives a converged pull request that went stale.

### Added

- **Re-drive of a stale converged pull request.** `jig dispatch` now reads
  each open pull request's mergeability and head commit with the pull
  request. A drive that converged (`drive.ts` exit `0`) whose pull request
  the forge now reports conflicting with its base, or whose head moved past
  the head the drive verified, is classed `stale`, and the `rearm` stage
  re-arms it on any admitted account, once per change (the pull request's
  head, conflicting or not): the drive merges the base in through its
  conflict-resolve round, or reviews the new head in its ordinary rounds.
  A pull request its base merely moved past, still mergeable at the
  verified head, is left alone, and one whose mergeability the forge is
  still computing is reported unplaced for that run, with nothing launched.
  The re-drive's row in the outcome log ends like any re-arm's, with a
  reason that names why the drive was stale.

## [0.117.0] - 2026-11-02

The dispatcher shows how the stages it started went, and sends its one
nudge.

### Added

- **The outcome log.** Every session `jig dispatch` launched gets one row
  when it ends, in `~/.local/state/jig/dispatch/log-<year>-<month>.jsonl`,
  which nothing removes: the stage, repository, item or pull request,
  account, model, duration, a drive's rounds, and an outcome class from a
  closed list (converged, merged, quota wall, parked for a person, stalled,
  died, refused, gates failed, double claim, unknown) with the stage's own
  answer as its reason. A stop no class fits is logged as `unknown` with its
  last state. Each cause the dispatcher notifies on a stage it did not
  launch, and each nudge, is an event row beside them.
- **`jig dispatch dashboard [--port <n>]`**: one page over the log, filtered
  by time (today, yesterday, a range), repository, stage, account, class and
  reason, with the count of each class. It listens on the machine file's new
  `dashboard.listen`, an address in the private or loopback ranges, behind a
  token in the URL it prints, reads the log when the page asks and writes
  nothing.
- **Stage drift.** A drive the dispatcher launched whose unresolved review
  threads do not fall over `dispatch.drive_rounds_flat` recorded rounds (3),
  a pickup with no pull request after `dispatch.pickup_within` (2h), and a
  follow-up still running after `dispatch.followup_within` (1h) are reported
  as drifting with the evidence and notified once; the dispatcher never acts
  on drift.
- **The `steer` stage.** An interactive session the dispatcher launched now
  starts with a session id the dispatcher chose, so a usage-limit wall it
  meets is read from its own record and closes its account to admission
  like a drive's. Once that wall has reset and the session still waits at an
  empty prompt, the dispatcher types `Your usage limit has reset. Continue`
  into it once, after re-reading the screen; a session still waiting after
  that is notified, never nudged again. Enable it with `steer` in a
  repository's machine-file stages.

## [0.116.1] - 2026-11-01

### Fixed

- The docs skill's frontmatter gate no longer checks every document against a schema section it has already rejected. When the schema cannot be used as written (a section of the wrong shape, or a path rule that cannot be evaluated), the gate reports only the schema's own errors and exits 2, so `/jig:docs` shows the `frontmatter` check as `failed` instead of listing thousands of invalid-value findings that bury the real ones.

## [0.116.0] - 2026-11-01

`review` runs review lenses: single checks, one Markdown file each, selected by what the diff adds or removes and run with fresh context in its semantic tier. The first seed lens, `jig.swallowed-failure`, checks a change against M15's rules on failures.

### Added

- **Review lenses in `/jig:review`'s semantic tier.** A [review lens](GLOSSARY.md) is one check held in one file: its id and version, the module rules it enforces, the trigger that selects it, the evidence every finding must give, and what is and is not a finding ([the lens step](plugin/skills/review/references/lenses.md)). `select-lenses.ts` runs each lens whose paths and line patterns the diff matches and says why it skipped the others; each selected lens runs as its own reviewer with fresh context (a subagent, else the harness's agent command inside the base snapshot, else the same session, said so in the summary). Every lens is comment-only for now: a finding's effective severity is at most `WARNING`, and `INFO` when its evidence field is empty. Tier 3's line gains `⚠️ WARNINGS` and `⏭️ N/A`, the summary a `Lenses:` line, and `APPROVED WITH WARNINGS` admits lens warnings. `--lens=<id>` runs a lens whatever its trigger says; `--quick`, `--tier=1`, `--tier=2` and `--skip-t3` run none.
- **`jig.swallowed-failure`**, the first [seed lens](GLOSSARY.md): a failure turned into a value or silence, a fallback that hides the fault, a wrapper that drops the cause, work nobody waits for, a removed check, and a branch on an error's message text ([M15](modules/M15-contracts-errors/README.md) pieces 1 and 3). Its eval fixtures, a diff it must flag and one it must stay quiet on, passed live.
- **`review.lenses`** in `.config/jig.yaml` ([CONFIGURATION.md](plugin/CONFIGURATION.md)): `dir` for the repository's own lens files, `off` for lenses not to run, `triggers` for patterns appended to a lens's trigger. Read from the base branch; an id that names no lens, a pattern that is not a regular expression or a repository lens with the `jig.` prefix stops the review and is named.
- **The lens step in `/jig:do-item`'s pre-PR gate**, from a base snapshot of its own, skipped with the other tiers under the small-change threshold; lens warnings go under Review Notes.
- **`review.ts setup --base <branch>`** names the base branch directly, and **`--remote <name>`** the git remote it fetches and compares with (default `origin`).
- **`/jig:audit` checks `review.lenses`** the way review reads it: an `off` or `triggers` entry that names no seed or repository lens is reported as a refusal.

### Changed

- **`review`'s setup writes the effective diff** beside the effective file list, with every Git setting that could change what either shows fixed on the command line and attributes read from the merge base, so neither the caller's Git configuration nor a clean filter a change assigns in its own attributes file can hide an edit. **Breaking:** setup needs Git 2.41 or later and stops, naming the requirement, on an older Git; and a path named with `--files` that does not exist in the reviewed tree, or that reaches outside it through a linked folder or contains a `..` segment, stops setup.
- [M7](modules/M7-pr-lifecycle-review/README.md) leaves out only a lens catalogue beyond the seed lenses, and its `review-config.yaml` may reference a lens file (`file:`) or a seed lens's `id` instead of restating it.

## [0.115.0] - 2026-11-01

### Added

- `jig dispatch` follows up a merge: with the `followup` stage enabled in the
  machine file, each pull request merged since the stage started gets one
  session running the repository's `dispatch.followup_command` on it, in its
  workspace. A hidden-marker comment on the merged pull request claims the
  follow-up before the session starts, and an earlier marker makes a later
  run stand down. A follow-up whose session failed, or whose marker names a
  launch record the machine no longer has, is notified once and never started
  again; deleting its marker makes it wanted again. The session is an
  interactive one, so with Orca, which cannot yet bind one to a chosen
  account, each follow-up is reported and nothing is posted or started, as a
  pickup is.
- `jig dispatch marker claim|check|done <PR>`: how a follow-up command a
  person runs by hand claims the merge with a marker of its own, checks before
  each act outside the pull request that no earlier marker appeared (exit
  `3` when one did), and marks its marker done once it succeeded.
- `jig dispatch` reaches a person: with the `notify` stage enabled, each stop
  only a person settles is notified once per cause, through the session
  runtime: a drive parked with a decision unanswered (carrying the drive's
  framed decision and how to answer it, `answer <key>: …` on the pull
  request, which the next tick re-arms on), a drive stopped on an exit only a
  person settles or with no exit, a failed follow-up, a stalled pickup, a
  double claim and a session waiting past `dispatch.blocked_after`. With Orca
  the message becomes the workspace's comment and the workspace is marked
  unread, which Orca's phone app shows; a target with no workspace that can
  take it goes to the repository's notices workspace
  (`jig-dispatch-notices`). A message counts as sent only once the comment,
  read back, carries it, and is appended rather than written over while the
  workspace is still unread.
- `drives.ts --report`, the morning report, lists what the dispatcher
  launched, refused and notified on the machine since the last report, beside
  the drives.

### Changed

- A drive's notification is planned whatever session runs in its pull
  request's workspace: telling a person never competes with a session.

## [0.114.0] - 2026-11-01

### Added

- `do-item` claims the issue it picks up: `tracker.ts claim <key>` assigns
  it to the identity the tracker's credential acts as and moves it to
  `in_progress`, refuses an issue already in progress or assigned to anyone
  else (exit `3`, nothing written), and stands down when reading it back
  shows another claim landed first (exit `4`). `do-item` and `work-batch`
  stop on either instead of starting beside another session. The tracker
  interface gains `viewer`, `assignees` and `assign` on GitHub Issues,
  Linear and Jira.
- `jig dispatch` plans pickups with the stage's whole guard: an item a
  launch record or a running session holds is reported as running, one
  whose last session ended without claiming it waits until it leaves the
  dispatch states and comes back, an item more than one running session
  joins to is reported as a double claim, a claimed item idle past
  `dispatch.stalled_after` is reported as a stalled pickup and never
  relaunched, and a session it started that waits past
  `dispatch.blocked_after` is reported (both `30m` by default; see
  [CONFIGURATION.md](plugin/CONFIGURATION.md#dispatch)).
- The machine file's `pickup` stage starts a `do-item` session per pickup,
  once, where the session runtime binds the session to the account it
  bills: the fresh read just before the launch, admission and the identity
  check, a workspace on the item's own branch with its issue linked, the
  route's model and effort, and a launch record holding its slot while the
  agent works or waits. The session records how it ended with
  `jig dispatch result <record> <token> done|failed`. Orca cannot bind an
  agent launch to a chosen account yet, so with Orca each pickup is
  reported with that reason and nothing is started
  ([the dispatcher](plugin/README.md#the-dispatcher)).

### Changed

- **Breaking:** `dispatch.states` no longer accepts `in_progress`, the state
  `do-item`'s claim moves an item to, so a claimed item is never a pickup. A
  repository whose `dispatch` section lists it must remove it first: the
  section is refused with an error, and the tick plans nothing for that
  repository, re-arms included.
- A tick's launches stop at the deadline the installed launcher gives the
  whole tick (planning included, less the time its receipt needs), not at the
  smaller budget of its launches.
- A dispatch tick opens at most two workspaces, the opens its timer's
  deadline covers; a launch that needs another waits for the next tick.
  Which repository, stage and target comes first rotates by one each
  applying tick, counted in the state directory rather than read off the
  clock, so a target whose open fails every time cannot keep the others
  waiting whatever interval the timer was installed with.
- An agent Orca reports as `blocked` (on a permission prompt) now holds its
  stage, as a working or waiting one does.

## [0.113.0] - 2026-11-01

A repository can let a drive decide more during the hours nobody is there to ask, and a person reads one report in the morning. Both are built behind the opt-in and documented as not yet validated.

### Added

- `autonomy.off_hours`: `level`, the level a drive's pass decides at inside one of the windows of `schedule` (in the machine's local time zone, such as `Mon-Fri 20:00-07:00` and `Sat-Sun`; a window may cross midnight. Once the level is set the default schedule is `Mon-Fri 20:00-07:00`, `Sat-Sun` and `Mon 00:00-07:00`, so Sunday night is covered), capped by `max_level`. Unset, off-hours is off. The round header and `bun <plugin>/shared/autonomy.ts [--at <instant>]` print `wide (off_hours)` inside a window and the base level outside. See [`autonomy`](plugin/CONFIGURATION.md#autonomy).
- The `wide` level, which until now acted as `unattended`: a review thread the arbiter rules `escalate` with the class `escalated` and no recorded human decision behind it gets a **provisional** reply outcome (`rejected`, `wont-fix` or `deferred`, never a fix) through drive-pr's `provisional-reply.ts`, which checks the level and the recorded ruling, posts, resolves and records it in one call; `decide`'s last-row escalation, with no sensitivity flag, stakeholder category, persisted-data or published-contract consequence, is decided and recorded as `decide-provisional`. A re-arm after `HITL_PARKED` with items unanswered hands the `escalated` ones to the first round to decide provisionally, and refuses when one is any other class. `wide` and `off_hours` are documented as available only once a working repository has run them for a month with fewer than one in ten provisional decisions reversed before the merge.
- A provisional reply carries `**provisional**` after its outcome token and a hidden marker only `provisional-reply.ts` may post. `reconcile-replied-threads.ts` and `triage-thread.ts` skip a thread that stands on one, and the round gate does not count it as work even when a person unresolved it. A comment from an owner, member or collaborator on the thread (or `answer <key>: …` on the pull request for a `decide` ruling) reverses it: at the next round boundary the drive records the reversal and parks the item under `human-thread`. An unresolve alone reverses nothing. `human-thread` is kept among the park classes whatever `autonomy.park_classes` lists, beside `escalated` and `human-decision`.
- `drives.ts --report [--since <time>] [--json]`, the morning report: for every pull request this clone's state has news of and every open one the signed-in account authored or drove (through the drive ledger, which falls back for `loop-metrics.ts` too when this clone holds no state), since the last report (remembered in the state directory) or `--since`: the terminal state and what it means, provisional decisions first and whether a person reversed them, takeovers and re-arms, parked decisions framed in full, issues filed and deferred entries not yet filed.
- The drive state records the driver's exit, and the self-restarts and re-arms, as events the ledger carries, so the morning report reads how a drive ended from this clone's state or from the ledger.
- `loop-metrics.ts` counts, per pull request, the self-restarts by cause, the re-arms by cause and the takeovers (from this clone's drive state, which now records them), the provisional decisions and how many a person reversed before the merge, with that share, and the review bots' transparent chat acknowledgements.
- The drive ledger's `## Decisions taken unattended` lists provisional decisions first, with their key, outcome and reversal, and the ledger carries the drive's self-restarts and re-arms.

## [0.112.0] - 2026-11-01

### Added

- `jig --help`, `jig help <command>` and `--help` after any command (`jig gc --help`, `jig dispatch install --help`) print help generated from the command line's own definitions, with a plain description of every option; `jig completion bash`, `zsh`, `fish`, `pwsh` or `nu` prints a shell completion script for the `jig` command. The command line is parsed with [Optique](https://optique.dev), vendored in the plugin (`shared/vendor/optique.mjs`, MIT License). Every existing form of `jig gc` and `jig dispatch`, and the jobs `install` wrote, keeps its meaning and exit code: there is nothing a consumer must change.

### Changed

- A refused `jig gc` or `jig dispatch` command line prints Optique's error with the command's usage on standard error, still with exit 2. A repeated value option (`--interval`, `--followup-since`) still takes the last one given. A switch given twice (`jig dispatch --json --json`) is now refused there as it already was for `jig gc`, and `jig --help` exits 0 with the help instead of 2.

## [0.111.0] - 2026-11-01

The skills can work on a Jira Cloud project as their issue tracker, beside
GitHub Issues and Linear.

### Added

- A Jira Cloud tracker adapter, chosen with `issue_tracker.adapter: jira`:
  `do-item`, `drive-pr`, `file-issue`, `work-batch`, `reflect`, the
  dispatcher and the audit's reachability check work on the issues of one
  Jira project. `issue_tracker.team` names the project key (`ENG` for
  `ENG-123`). How states, priorities, issue types, fix versions, labels,
  parents and issue links map onto Jig's tracker interface is in
  [plugin/EXTENDING.md](plugin/EXTENDING.md#issue-tracker).
- Its credentials, `JIRA_EMAIL` and `JIRA_API_TOKEN` in the environment: an
  Atlassian account's email address and an API token made for it.
- The `issue_tracker.jira` configuration section, whose unknown fields are
  refused: `site`, the Jira Cloud site's `https://` address (required; an
  `*.atlassian.net` host, or one `JIRA_ALLOWED_HOSTS` in the environment
  names, so a repository's configuration cannot send the credential
  elsewhere);
  `issue_type` (default `Task`) and `subtask_type` (default the project's
  one sub-task type), the types new issues get; and `priorities`,
  `resolutions` and `link_types`, which name the Jira priorities,
  resolutions and issue link types Jig's priorities, closed states and
  relations map to
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#issue_tracker)).
- On Jira, `issue_tracker.states` names are matched to status names ignoring
  case, a status no name matches is read by its status category, and
  `done`, `canceled` and `duplicate` may share one status when their
  resolutions differ.
- `dispatch.identity` on Jira: an Atlassian account id, or an email address
  or display name that matches exactly one user. An assignment starts a
  pickup only when a person's Atlassian account made it, not a guest, that
  can be assigned issues in the project.

## [0.110.0] - 2026-10-31

### Added

- `jig dispatch --apply` restarts stopped drives without a person: each
  re-arm of a drive stopped on a usage limit or an answered park, and each
  takeover of a wedged driver the machine started, runs in a terminal tab
  of the pull request's Orca workspace (opened from the pull request when
  none holds it), billed to an account the new machine file
  (`~/.jig/dispatch.yaml`) lists, within that account's cap and outside
  any usage-limit wall it recorded. A launch record written before each
  launch keeps a lost answer from starting a second pass, and a refusal
  `drive.ts` gives is not fought. See the plugin README's "The dispatcher"
  and CONFIGURATION.md's "The machine's dispatch file".
- `jig dispatch install [--interval 5m] [--yes] [--uninstall]` previews and
  writes the timer that runs `jig dispatch --apply`, on the same scheduler
  code as `jig gc install`.

## [0.109.0] - 2026-10-31

### Added

- `drive.pass_args`, a list of words, gives a drive's Claude Code pass
  command extra arguments, written before `-p` in the command `arm-drive.ts`
  builds for `/jig:drive-pr` and `/jig:do-item`; `--pass-args "<words>"`
  on `arm-drive.ts` and `drive.ts` overrides it for one drive. Set it to
  `[--permission-mode, bypassPermissions]` to let unattended passes write
  under protected paths such as `.claude/skills/**`, which a pass without a
  terminal is otherwise denied in a prompting mode, at the cost of skipping
  its permission prompts;
  the default is empty
  ([configuration](plugin/CONFIGURATION.md#drive)). The driver log and
  `drives.ts` name the permission mode each pass runs in, re-arm and
  takeover commands carry the arguments, a pass command that is not Claude
  Code's ignores the field and says so, and a value that is not a list of
  words stops the drive.

## [0.108.0] - 2026-10-31

### Changed

- The default `workspace_name.template` now ends with the pull request: `{id} {status} {title} {pr}` (for example `<item-id> [D] Rename workspaces #<number>`). The suffix appears once the work has a pull request, so the name at pickup is unchanged. [`workspace_name.template`](plugin/CONFIGURATION.md#workspace_name) sets another name, and `""` turns the renaming off.

## [0.107.0] - 2026-10-31

### Added

- `drive-pr` checks, before it announces merge-readiness, that the Orca
  workspace it drove the pull request in is linked to that pull request, and
  corrects the link when it is missing or names another one
  (`scripts/workspace-pr-link.ts`). Outside Orca it does nothing.

## [0.106.0] - 2026-10-31

### Changed

- `do-item` and `drive-pr` now rename the Orca workspace they run in by default, to `{id} {status} {title}` (for example `#12 [D] Rename workspaces`). [`workspace_name.template`](plugin/CONFIGURATION.md#workspace_name) changes the name, and setting it to `""` turns the renaming off.

## [0.105.0] - 2026-10-31

### Added

- `jig dispatch`, the dispatcher's tick as a report: for each repository it
  reads the items assigned to the repository's factory identity, each open
  pull request's drive ledger and the sessions Orca runs, and prints every
  pickup, re-arm, follow-up and notification it would start, each with the
  record that wants it and the evidence, starting nothing. A stage a running
  session holds is listed as running, and a record it cannot read is
  reported, never planned. Each run writes a receipt that
  `jig dispatch receipts` lists; `--apply` is refused in this version. See
  [the dispatcher](plugin/README.md#the-dispatcher) and the
  [`dispatch` section](plugin/CONFIGURATION.md#dispatch) of
  `.config/jig.yaml` (`identity`, `states`, `followup_command`), which is
  read from the default branch only.
- The tracker interface reads the issues assigned to one user in given
  states (`assignedIssues`) and who made an issue's current assignment
  (`assignedBy`), on GitHub Issues and Linear.

## [0.104.1] - 2026-10-31

### Changed

- `drive-pr`: the stops for a usage limit (exit `16`, and exit `6` when the
  limit is met on the last round) and for a pass that found the pull request
  no longer open (exit `5`) now list what the pass left in the tree, as a
  failed pass's stop does: the uncommitted paths and the commits on top of the
  head branch's remote ref, or that there are none, instead of advice to run
  `git status` and `git log` yourself.

## [0.104.0] - 2026-10-31

### Added

- `do-item` and `drive-pr` can rename the workspace they run in after the work and its stage, in Orca, when the repository sets [`workspace_name.template`](plugin/CONFIGURATION.md#workspace_name). The name can use `{id}`, `{status}`, `{title}` and `{pr}`; the status text is `[I]`, `[D]`, `[R]` and `✅` by default, and `workspace_name.statuses` overrides each. Nothing is renamed without the template.

## [0.103.0] - 2026-10-31

A drive stops for a person only on a decision the repository's human-in-the-loop registry reserves, and hands it over framed; every other decision it takes is recorded where a person can reverse it, and a repository can let it decide more while nobody is there.

### Added

- A configuration section, `autonomy`: `level` (`attended`, the default and today's behaviour, or `unattended`), the repository's ceiling `max_level`, which a person's user file or the environment may choose a level up to and never above, and `park_classes`, the decision classes a drive may park on (by default the registry template's rows plus `escalated` and `human-decision`); only the repository's file sets `max_level` and `park_classes`. A session a person runs reads `attended` unless that person chose a level. `wide` is accepted and acts as `unattended` until its column is built. `bun <plugin>/shared/autonomy.ts` prints the effective level and where it came from, and the drive prints the same line at the start of every round. See [`autonomy`](plugin/CONFIGURATION.md#autonomy).
- Under `unattended`, `file-issue` files an issue another skill needs without asking, and its body says which skill filed it, from which pull request and why (`scripts/confirm-step.ts` decides and prints that line); `decide` gathers the evidence an underdetermined call lacks within the round's budget, then applies its ladder, escalating a call it still cannot settle.
- Deferral without a tracker: where the deferral batch step cannot file (the repository's adapter is not Linear, or no Linear credential is set), `resolve-review-comments`' `defer-in-pr.ts` records the finding in a `## Deferred` section of the pull request body, by read-modify-write against the body's update time so a person's edits survive, and the thread resolves with `**deferred**` linking the section. `file-deferred.ts <PR>` files each entry through the configured tracker adapter, reusing an issue the tracker already holds for that entry (its source and fingerprint) unless the entry was corrected after that issue was filed, and replaces it with its issue; it names any `**deferred**` answer from an owner, member or collaborator, linking this pull request's own section, whose entry the body lost (a resolved thread's reply, or a summary finding's answer by its fingerprint), and exits `4`, and it fails rather than passing a thread whose comments run past one page; run it from a post-merge step or on a pull request closed without merging. See [the deferral protocol](plugin/skills/resolve-review-comments/references/deferral-protocol.md#deferral-without-a-tracker).
- `drive-state.ts record-decision` records a decision the agent took without a person, with the autonomy level (in force when it runs, or the optional `level` the caller captured), its class, its record's link and how to reverse it; the handoff file and the drive ledger list them under `## Decisions taken unattended`, and count one with no record as a defect.
- The review arbiter's `escalate` ruling carries a `class:` field (`human-decision` for a value the pull request records as a person's decision, else the registry row, else `escalated`) and a `human-decision:` answer. `drive-state.ts rule` records the arbiter's ruling with the thread's state: an `escalate` ruling needs its class, and one that touches a person's decision is always `human-decision`. A park of that thread then takes the recorded class and no other, and a thread ruled any other way is not parked.
- `review.bots` entries may be a login or `{login, confirmation_marker, chat_marker}`. A comment after a held reply is transparent, resolving with the hold and never triaged or answered, when it carries no outcome token and either its author's confirmation marker (the measured marker of a built-in reviewer applies whether or not it is listed) or, for a bot `review.bots` lists, its chat marker and no severity line. A bot the list leaves out, or one without a severity format known to be its own (declared in `review.severity_formats`, or built in; Jig's format, assumed for the configured reviewer, does not count), gets no transparent chat follow-ups. A built-in reviewer's chat marker is built in; turning its chat replies off in that reviewer's own configuration removes them at the source.
- M7's HITL registry template gives each row its class name and gains a row reserving parking to the registry's classes; the audit's `hitl-registry-published` criterion looks for that row. [ADR-0010](docs/adr/ADR-0010-parking-is-reserved-for-registry-classes.md) records the decision.

### Changed

- **Breaking:** `drive-state.ts park` requires `--class <one of autonomy.park_classes>` and a decision record on stdin (`## Question`, `## Options`, `## Recommended`, `## Class`, `## Steps for a person`, `## Already done`), and no longer takes `--reason`. A park without a class is refused with "decide and record it". A consumer whose own procedures or scripts call `park` must pass the class and the record ([drive-pr § 4](plugin/skills/drive-pr/SKILL.md#4-park-what-needs-a-human)).
- `HITL_PARKED` prints each parked decision in full, and the handoff file and the ledger carry them; `drives.ts --doctor`'s `NEEDS_HUMAN` row names the parked questions instead of their count.

## [0.102.0] - 2026-10-30

### Added

- `/jig:do-item` and `/jig:drive-pr` arm a drive in a terminal tab of the
  pull request's workspace, titled `drive #<PR>`, when the session runs in
  an Orca workspace. The drive then outlives the session and shows its
  passes there, and the session that implemented the item ends without a
  drive running beside it. Elsewhere the drive starts in the session's
  background as before. Both skills arm through drive-pr's new
  `arm-drive.ts`, which prints the command, what to do next, the pass model
  and the commands that list and stop the drive. It opens no tab while a
  drive already holds the pull request, and confirms that `drives.ts` lists
  the drive it started. The tab is a fresh login shell of the user's, so
  `bun`, `claude` and the Claude account come from it; the session's
  configuration reaches it as the `JIG__` overrides and the layer
  selectors `JIG_HOME`, `JIG_OVERLAY` and `JIG_USER_LAYER`, a blank selector
  kept blank; a selector the session leaves unset, and any `JIG__` field the
  shell's profile exports, are unset in the tab. A Windows host opens
  no tab: Orca's tab there can run `cmd.exe` or PowerShell, and the command
  is quoted for a POSIX shell.
- `do_item.arm_drive` says how a drive is armed: `auto` (the default: a tab
  where the session can open one, else the background, falling back to the
  background when Orca refuses the tab or the tab's drive is not listed in
  time), `tab`, `background` or `print` (the command only). Both skills read it
  ([configuration](plugin/CONFIGURATION.md#do_item)).
- `drive.pass_model` names the model each pass runs on: a model id, a
  Claude Code alias, or a routing tier resolved through `routing.models`.
  The default is `sonnet`, Claude Code's alias for the latest Sonnet.
  `drive.ts --pass-model` overrides it for one run, as does `arm-drive.ts
  --pass-model` for one arm
  ([configuration](plugin/CONFIGURATION.md#drive)).

### Changed

- Each pass of a drive whose pass command is `claude` now runs
  `claude --model <model>`: `drive.ts` adds the configured model when the
  pass command names none, so a drive with no setting runs on `sonnet`
  instead of Claude Code's default model. The driver log's `pass model:`
  line and the `drives.ts` listing name the model, and the re-arm and
  takeover commands the driver prints carry it. A pass command that is not
  `claude` chooses its own model as before.
- `/jig:work-batch` arms its drive through the same script.

## [0.101.1] - 2026-10-30

### Fixed

- `drive-pr`: work nobody pushed no longer stalls a drive in a `HEAD_LAG`
  wait that cannot end, or ends it over a dirty tree. When a pass ended its
  turn after committing without pushing and still exited `0`, or a drive
  was armed over local commits, the next status check read local HEAD ahead
  of the pull request's head as GitHub lagging behind a push and polled for
  its whole timeout (30 minutes by default) before stopping; meanwhile
  replies promised fixes that were not on the pull request and CI stayed on
  the old head. A pass that ended after editing without committing could let
  the drive converge and then stop with exit `12`. The driver now measures
  the tree afresh before every round's status check, the commits local HEAD
  has on top of the head branch's remote ref and the edits the last pass left
  uncommitted, compared by content (a symbolic link by its target), inside
  submodules and untracked nested repositories too (a commit in one
  included), however large an untracked file, and without a stalled
  filesystem holding up the driver (a tree dirty at arm still stops at
  convergence), hands
  the round out over that head as it already did after a pass killed at its
  deadline, and tells the round's pass to push them (a notice opening
  `UNPUSHED COMMITS`, or `UNCOMMITTED EDITS` for edits alone). Commits that
  do not build on that ref, which no round could push, stop the drive at once
  with exit `1`, naming them; the attach's refusal of a diverged tree at arm
  time names them too. A head that was pushed and that GitHub has not caught
  up with is still waited for. A failed pass still stops the drive, to be
  re-armed; its stop now lists the paths it
  left uncommitted, untracked files and modified submodules included, and the
  commits it left unpushed.
- `drive-pr`: the drive's filesystem probes (the tree measurement above, the
  check for an unfinished merge or rebase, and the status check's comparison
  of the driven tree with the tree it measures) run under the plugin's own
  empty Bun configuration and without `.env` files, so a consumer
  repository's own Bun configuration (a `bunfig.toml` preload, say), or one
  in the temporary directory, can no longer fail them or write into their
  output.

## [0.101.0] - 2026-10-30

### Added

- `/jig:changelog lint` (`lint.ts` in the `changelog` skill) checks the whole
  changelog against the rules of its own format and of no other, Keep a
  Changelog 1.1.0 or Common Changelog, as `changelog.format` names it or the
  file says: the title and the text above the releases, release headings and
  their order, dates written year-month-day, change types and their order
  where the format sets one, link references, and a section for every version
  the version files or the tags name. Each finding gives the file, the line,
  the rule and what to change, with the section of the format's specification
  that states the rule; what a format allows, such as a yanked release or an
  Unreleased section without a date, is never a finding. The check reads the
  file through Bun's CommonMark parser, so it judges what the file renders
  as: a link is one that renders, and text in a comment or a code block is
  not read as structure. The skill's GitHub
  Action runs it as `command: lint`, after a checkout with `fetch-depth: 0`:
  in a shallow clone the tags are not the whole history, so coverage is not
  checked and the command exits 2. The rules per format are in the
  [skill's README](plugin/skills/changelog/README.md#checking-the-whole-changelog).

### Changed

- The Common Changelog template is now the title alone, since the format
  allows nothing but releases after it, and setup writes `changelog.format:
  common-changelog` for that format, which a file holding only its title and
  releases cannot name. A Common Changelog file whose opening paragraph names
  its format keeps working; `lint` reports the paragraph, and once it is
  removed the repository sets `changelog.format`.

## [0.100.0] - 2026-10-30

### Added

- `do-item` shows, after it fetches an item, the requirements, acceptance
  criteria and tasks the item carries: its `## Spec`, `## Requirements` and
  `## Acceptance criteria` sections, with the ids the text gives them
  (`FR-001`, `AC-1`, a numbered checkbox) or, for an item with none, an id
  derived from its text, and each reference it did not read with the reason.
  The resolver behind it (`plugin/shared/spec/resolve.ts`) reads only inside
  the repository: an absolute path, a `..` that leaves the root, a symbolic
  link out of it, a file Git ignores, such as `.env`, and a pipe or device
  are refused before anything reads them, each file in a referenced folder
  is checked on its own and reported when refused, and no web link is
  fetched. A reader that does not answer within 30 seconds is given up on.
  Nothing else in the pickup changes. New fields, `specs.adapters` and
  `specs.body_section`, set which readers run and the spec section's heading
  ([configuration](plugin/CONFIGURATION.md#specs)).

## [0.99.0] - 2026-10-29

A pull request's drive resumes from the pull request itself: a drive started in another clone or on another machine picks up where the last one stopped, and a stuck driver in another clone can be taken over.

### Added

- `drive-pr` mirrors the resumable part of its state into one comment on the pull request, the drive ledger (`<!-- drive-pr-ledger -->`): its version and generation, the round, attempt and deadline-restart budgets and the phase, the last counted and verified heads, the Ready mark, every parked item with its decision, every held item with its outcome, answer and pushed commit, the takeovers, the driver's working tree and heartbeat, and the last twenty lines of the handoff narrative. No account hash is posted, and email-shaped text and account identifiers in the narrative, the parked decisions and the held answers are replaced with `<redacted>`. The driver writes it at every round boundary, park and takeover, through a usage-limit sleep or a mailbox pause (as the wait starts, then every quarter of the shortest lease window any clone applies; a write that does not land is retried within minutes, and a newer takeover claim from another clone ends the wait with `TAKEN_OVER`), and when it stops. `drives.ts --stop` marks it stopped once the driver and its pass are witnessed gone, and `--stop` or `--doctor` against the driver record a driver marks released as it releases its locks does the same after a signal stop, each only while the ledger still names that driver. A driver that kept its locks, or was killed outright, may have left its pass running, so its ledger stays running. A ledger too long for one comment loses the held items' outcomes first and the narrative second, never a parked decision. Only a ledger written by the drive's own login or by an owner, member or collaborator is trusted; any other comment carrying the marker is ignored and reported. See [where its state lives](plugin/skills/drive-pr/README.md#where-its-state-lives).
- A drive that starts with no state for the pull request, or with state older than the ledger's generation, seeds its state and its handoff narrative from the ledger; a ledger version it does not read, comments it cannot read, or a handoff file it cannot write the narrative into stop it with exit `1`, seeding nothing. `DRIVE_PR_LEDGER=off` drives without the ledger.
- `drive.ts --take-over` reaches a driver in another clone: it is admitted once that driver's ledger heartbeat is older than the lease window (the doctor's stall threshold), and claimed with a takeover claim on the pull request (`<!-- drive-pr-takeover-claim -->`). Any drive that does not continue its own clone's ledger claims the same way, so two clones arming at once do not both drive. Of two clones claiming at once the earlier comment wins; a claimant that cannot read the claims back does not take over; a claim whose clone never got the drive going lapses after the lease window. See [picking up a stopped drive](plugin/skills/drive-pr/README.md#picking-up-a-stopped-drive).
- A new terminal state, `TAKEN_OVER` (exit `20`): a driver that finds another clone's takeover claim newer than its own at a round boundary, or just before it spawns a review or repair pass, stops without another pass, and a claimant whose claim lost to an earlier one stands down. A driver resuming its own clone's ledger measures claims against the position that ledger records, so a claim another clone posted while it was away is arbitrated rather than adopted. A driver that exits with its locks retained, over a pass whose end could not be witnessed, leaves the ledger naming it running. The arbitration holds once every driver of a pull request runs a version that reads the ledger.

### Changed

- Arming a drive while the ledger names a running driver in another clone is refused with exit `13`, naming that driver's heartbeat and, once it is past the lease window, printing the `--take-over` command. Before, a second clone could drive the same pull request beside the first.

## [0.98.0] - 2026-10-29

A drive recovers by itself from the stops that need no decision, and a stopped or stuck drive can be picked up from another session of the clone.

### Added

- `drive-pr` restarts from a pass killed at its deadline: it reports what the pass left uncommitted and unpushed, leaves both in the tree, tells every pass what it inherits until one completes and starts the next round, which the drive does not converge without, uncommitted edits alone included, up to `drive.pass_deadline_retries` times per drive, counted in the drive state so a re-arm or a takeover does not reset it, and cleared when the drive converges or the PR closes, or else ending the drive with exit `1` and the command that clears it (default 2, [configuration](plugin/CONFIGURATION.md#drive)); past that it stops with exit `15` and says the budget is spent. See [a stopped drive restarts itself](plugin/skills/drive-pr/README.md#a-stopped-drive-restarts-itself).
- A stalled drive runs one more round with the stall's diagnostics in the pass's notice before it stops with exit `14`, and the stop prints what the passes recorded deciding at the end of the handoff narrative.
- A quota park records the billing account the wall belongs to (hashed), as the pass that met it was spawned, and the exit names it and prints the re-arm command. While the wall is in effect, a re-arm is admitted from a pass that bills a different account and refused with exit `16` on the same account or an unknown one, which includes one known only by a token or API-key fingerprint; `--window-reopened` lets a person re-arm once a window whose reset was never known has reopened. See [picking up a stopped drive](plugin/skills/drive-pr/README.md#picking-up-a-stopped-drive).
- A park records when it was made, and a re-arm of a drive stopped `HITL_PARKED` unparks every item once each has an answer from an owner, member or collaborator later than the park (on its thread, or in a pull-request comment with a line `answer <key>: …` outside any code block), in one state change that unparks all or none, and hands the answers to its passes as human verdicts, kept in the drive's state directory until a pass completes so a drive that stops first hands them on at its next re-arm; a kept file that cannot be read stops the re-arm and stays in place. A park replaced under the same key, or added, while the answers are read keeps every item parked, and the re-arm is decided on the drive state read again once the drive's locks are held. A pass notice too long for one environment variable is written to a file the variable names, and a notice that cannot be written whole stops the drive before the pass.
- `drive.ts <PR> --take-over` replaces a driver that holds the drive's locks when `drives.ts --doctor` calls it `WEDGED`, stopping it with the identity check `--stop` makes and only the acquisition its verdict was read from (`drives.ts --stop <PR> --expect-started <ISO>`, which exits `3` for any other holder), or when its process is confirmed gone and its tree holds nothing unpushed; the checks that need no lock, and this tree's own lock, run before the holder is stopped, and a refusal that can only come after the stop (attaching the tree, the PR lock) says the holder was stopped and prints the re-arm command; it records the takeover in the drive state, reconciles replied threads before the first triage, resumes at the same round, and reopens a held thread whose promised fix is not verified as pushed by holding it again as unconfirmed on its reply, so it is not resolved until a pass confirms the fix or replies afresh; a hold it could not reopen is recorded and reported apart. Against any other holder it refuses with exit `11`.

### Changed

- An exit-`11` refusal names the holder's `--doctor` verdict and, when the holder is `WEDGED`, prints the `--take-over` command. The rule for a live driver is now "do not stop a driver that is making progress; take over one that is wedged or dead", in `drive-pr` and `do-item` alike.
- Every re-arm command a stop or refusal prints carries the drive's own pass command after `--`, so a drive whose passes run another agent tool is re-armed with that tool; the Claude Code pass is printed only when the pass command is not known, as for a holder driving another pull request.

### Fixed

- Attaching a pull request no longer refuses a working tree with uncommitted changes that it leaves where it is: a tree detached at or past the head under the pull request's record while another tree holds the branch, or with commits of its own past the head. Re-arming a detached drive after exit `15` or `16` keeps what the killed pass left for the drive to handle, as it already did for a tree on the head branch.

## [0.97.2] - 2026-10-29

### Fixed

- **audit:** `gc.worktree_roots` and `gc.scratch_prefixes` name places that
  exist on some machines only, so a root that is missing where the audit runs
  is no longer reported as a finding.
- **gc:** `jig gc install` run from a linked worktree registers the clone's
  primary checkout, and resolves the declaration's relative roots from it,
  rather than registering the linked worktree. An entry an earlier version
  registered for a linked worktree is replaced on the next install, and
  removed by uninstall; `jig gc --collect --repo` from a linked worktree
  collects under the primary checkout's entry, while a report from it still
  reads that worktree's own declaration. A checkout Git fails to read there
  fails the collection's inventory (exit 1) rather than reading as a
  repository with no entry. A directory inside a checkout is none of the
  clone's checkouts: collection from it finds no entry, and install and
  uninstall refuse it. Paths compare with symbolic links
  resolved, so an entry naming the clone through another path is the same
  clone's.

## [0.97.1] - 2026-10-29

### Fixed

- `drive-pr` with `DRIVE_PR_ATTACH=off`: the advice for counting unpushed
  commits after a review quota stop or a pass deadline no longer names
  `@{u}..HEAD` where the tree has no upstream. It reads the same sources the
  leftovers check reads: the upstream when it exists, else the attach
  record's remote ref, else it says no range can be named and gives
  `git log HEAD --branches --not --remotes` to check by hand.

## [0.97.0] - 2026-10-29

### Added

- `/jig:red-team` reviews a requirements document (a PRD) or an architecture
  document adversarially, by persona: a critical chief technology officer, a
  security auditor, a performance engineer and a cost optimizer read both
  kinds, and a requirements document is also read by a reader who knows no
  engineering terms, a scope cutter, an acceptance tester and a
  day-in-the-life walker. Each persona reads in fresh context (a subagent,
  else a fresh run of the agent command, else this session, which the report
  then says), and one report gives each persona's verdict and every finding
  with the quoted passage, the risk and the question the author must answer.
  It never edits the document, and the report ends with the line the
  accepted document's stage-review record cites it with. It is the runnable form of
  [M6](modules/M6-feature-delivery-pipeline/README.md)'s per-stage
  adversarial review for the requirements and architecture stages, and the
  [greenfield guide](adoption/greenfield.md)'s critical-analysis phase
  points at it ([the skill](plugin/skills/red-team/README.md)).

## [0.96.0] - 2026-10-29

A pull request can be driven from any working tree of its clone, from the clone's primary checkout, or from a session in another repository.

### Added

- `drive-pr` attaches the pull request to the working tree once it holds both the tree's lock and the pull request's (`plugin/skills/drive-pr/scripts/attach-pr.ts`, also runnable alone): it checks that the drive's remote (`repository.remote`, else `origin`) is the pull request's repository, fetches the head branch from it and checks it out when no other working tree of the clone holds it, or checks out the head commit detached when one does, and never creates a second branch with a suffixed name. It refuses, naming what is in the way, a tree it would move that has uncommitted changes or an unfinished git operation (a tree already on the head branch, at or past the head, is not moved), a tree holding the branch that is dirty or has commits the head lacks, a detached head with commits no branch or remote holds, the clone's primary checkout on another branch, and a pull request from a fork, and it moves no tree a live driver or an interactive session holds; run alone, it holds both driver locks while it moves the tree. `DRIVE_PR_ATTACH=off` drives the tree as it stands, and placement then attaches nothing. See [which working tree drives it](plugin/skills/drive-pr/README.md#which-working-tree-drives-it).
- A detached tree records its pull request, head branch and attached commit in its own git directory, read while its head descends from that commit and the branch is on the remote; on a detached head every script that reads the branch name, counts unpushed commits or resolves the pull request from the current branch reads that record, so base sync, the intent-chain pin, the handoff's issue key, the round's base, `drives.ts --doctor`'s leftover check, `resolve-conflicts`' side labels, `resolve-review-comments`' thread and annotation listings and `fix-ci`'s log parser work in a detached tree. The drive state keeps a copy as `drivenBranch` for the handoff file.
- `/jig:drive-pr <PR>` from the clone's primary checkout arms the drive in the tree that holds the pull request, or creates one with git's `worktree add --detach` under the first root `gc.worktree_roots` names (read as the new tree is driven, without this session's `JIG_OVERLAY` or `JIG_CONSUMER_ROOT`), after checking that that clone's remote is the pull request's repository, and records it at once, so an attach there that fails is retried in the same tree; resource collection's `worktrees` kind reads a detached tree's record to report it once its pull request merges or closes.
- `/jig:drive-pr owner/name#N` or a pull request URL arms the drive of a pull request in another repository, in the clone the new user-file field `clones` maps it to, checking its human checkpoint against that repository's tracker, or prints the command to run in a checkout of that repository when none is mapped ([`clones`](plugin/CONFIGURATION.md#clones-user-file-only)). The placed tree's configuration is read, and its attach, checkpoint and driver run, without the variables that would select this session's repository, configuration, tree or drive state; `attach-pr.ts --place` names them in its output.

### Changed

- `do-item` never creates a branch or a second pull request for an item whose pull request is already open: it stops before delegating and hands the item to `/jig:drive-pr <PR>`, which places the drive in a working tree on the pull request's head.
- `drive.ts` refuses a pull request number written with leading zeros (`042`), which GitHub reads as the number without them, so its locks, state and log are always keyed by the number GitHub uses.
- Resource collection's `worktrees` kind reads a worktree's pull requests and its integration branch through `repository.remote` instead of always `origin`, and a detached tree's pull request through the remote the tree's record names; `jig gc install` proposes that remote, its URL and its integration branch for confirmation. A detached tree whose head another remote branch holds (a stacked pull request's work) is not reported by the pull request its record names.
- The recovery advice after a stopped pass counts unpushed commits against `refs/remotes/<remote>/<head-branch>` instead of `@{u}`, which a detached tree does not have.

## [0.95.0] - 2026-10-29

### Added

- The [`docs` skill](plugin/skills/docs/README.md) (`/jig:docs`), the runnable form of [M4](modules/M4-docs-governance/README.md): one pass over a repository's docs tree that runs the frontmatter check, the index freshness check, the `last_updated` check over the branch, the scar lint and the deferral check, prints the findings by file (or as JSON), warns of drafts not updated for longer than `docs.stale_after_days` (180 days by default), and lists the documents the project's type calls for and the tree lacks: an index, the wiki schema, an activity log and decision records for every project, runbooks for a service, a reference for a library. It detects the docs tree, the schema and the project type; the new `docs.root`, `docs.schema` and `docs.stale_after_days` fields correct it ([configuration](plugin/CONFIGURATION.md#procedure-skills)).

### Changed

- **Breaking** for a repository that runs one of M4's reference gates from a Jig checkout: the gates moved from `modules/M4-docs-governance/reference/` into the skill, at `plugin/skills/docs/scripts/` (`frontmatter-check/`, `index/`, `stale-last-updated/`, `stamp/`, `scar-lint/`, `deferral-references/`, and the shared reader at `lib/docs.ts`). Each keeps its command line, variables and exit codes, so a hook or CI job changes only the path; the scar lint's self-test is now `plugin/skills/docs/__tests__/check-descarring-scars.test.ts`. The frontmatter check reads its schema with the plugin's vendored js-yaml, so a vendored copy keeps the plugin's layout (`skills/docs/` beside `shared/`) instead of Jig's `lib/`. M4's [mappings](modules/M4-docs-governance/mappings.md) and the `deferral-liveness.yml` template name the new paths.
- The audit's configuration-fit check runs the `docs` skill's own validation of the `docs` section, so it reports what `/jig:docs` refuses: a root or schema outside the repository, including through a symbolic link, and a `stale_after_days` that is not a whole number of days.
- `descar` runs the `docs` skill's scar lint when the repository has none of its own, instead of reading every page by hand.

## [0.94.2] - 2026-10-29

### Changed

- The [`resolve-conflicts`](plugin/skills/resolve-conflicts/SKILL.md) test that proves the history replay runs no configured filter no longer deletes its marker file before the replay, since no filter is configured until after the merge is recorded, and it says why the merge comes first. The skill itself is unchanged.

## [0.94.1] - 2026-10-29

### Changed

- The values a repository already implies for its configuration (the gate
  command, review bots, the repository the forge names, stacked pull
  requests, the issue-tracker team, the change-area catalog, the integration
  branch and the package manager) are read by one detector the skills share,
  `plugin/shared/detect.ts`, which returns each value with the evidence it
  was read from and drafts the starter configuration. The audit's
  configuration fit and `fix-ci`'s package-manager detection call it; what
  they report is unchanged.

## [0.94.0] - 2026-10-29

### Added

- `repository.remote` names the git remote the delivery skills push to and fetch from, `origin` by default ([CONFIGURATION.md](plugin/CONFIGURATION.md#repository)). `drive-pr` fetches the pull request's base from it, diffs against `<remote>/<base>`, derives the integration branch from its `HEAD`, pushes through it, and refuses when its addresses do not name the pull request's repository; `do-item`'s `pr-plan.ts open` measures against it and prints it (`remote:`); `fix-ci`'s `probe-base.ts` uses it when `--remote` is not given; `resolve-conflicts` and `work-batch` fetch and merge through it; the GitHub Issues adapter derives its repository from it. A clone whose remote is called `upstream`, or a fork setup where `origin` is the fork, sets it once, in the repository's file or a person's user file. The name may hold ASCII letters, digits, `.`, `_`, `-` and `/` and must make a valid ref prefix; any other value, `null` included, is an error naming where it was set, and so is a `repository` section that is `null` or not a mapping. The audit's configuration-fit check reports both `null`s as errors.

### Changed

- The review-triage file's `severity_mapping.<severity>.linear_priority` is now `priority`, the tracker interface's name; `linear_priority` is accepted as an alias, and a row may not set both.
- `fractal-metrics.ts --skip-linear` is now `--skip-tracker`; `--skip-linear` is accepted as an alias.

## [0.93.0] - 2026-10-29

### Added

- `/jig:code-stats` reads the repository's test-runner configuration, so a
  repository whose tests only its test runner names counts them as tests
  with no `code_stats` section: jest's `testMatch`, `testRegex` and `roots`,
  vitest's `test.include` and `test.exclude`, pytest's `testpaths` and
  `python_files`, Gradle's `test` source set folders and Maven's
  `testSourceDirectory`. The files are read as text and never run; a
  configuration that exists only when it runs is reported as
  `unreadable: <path> (<why>)` and nothing is claimed from it. The layer
  sits between built-in detection and the `code_stats` configuration,
  `--explain` names the reader, file and key behind a test it found, and
  `--json` lists the configurations read and those that could not be under
  `testRunners`
  ([README](plugin/skills/code-stats/README.md#test-runner-configuration)).

## [0.92.0] - 2026-10-28

### Added

- `do-item` now says which [route](GLOSSARY.md) the agent that
  implements an item would run on: the agent, the model tier (Execution or
  Strategic), the effort and the runtime's model, each with the rule behind
  it, in the status message, such as
  `Route: execution, high, sonnet (type bug: medium; flag has-migration raised medium)`,
  for the item and again for each sub-issue it moves on to. The
  base comes from the item's work type; a flag label, an area with a
  mandatory review, a size too large to batch and the human-in-the-loop
  label each move the effort up one step, never past `max`; an item whose
  type is `unknown` takes the strictest row. The new `determine_route.ts`
  script derives it. Nothing is forwarded to the implementer in this
  version, so no repository's model changes. See
  [do-item's README](plugin/skills/do-item/README.md#the-implementers-route).
- A `routing` section in `.config/jig.yaml` holds the rules as data: each
  work type's base tier and effort, which flags and sizes raise the effort,
  whether a mandatory review does, and each runtime's family alias per tier
  and spelling per effort (by default Claude Code's `sonnet` for Execution
  and `opus` for Strategic). Without the section the route is still derived
  and reported; `routing: {}` opts in with every default. A section the
  loading rules refuse stops the pickup before the item or sub-issue is
  started or assigned, naming the field at fault, and the audit's
  configuration check reports it, along with a raise list naming a label the
  label taxonomy does not declare, judged as the pickup judges it, or a label
  taxonomy it cannot read. See the
  [configuration reference](plugin/CONFIGURATION.md#routing).

### Changed

- `do-item` stops the pickup when the work-type settings
  (`issue_tracker.types`, `do_item.work_types`) are refused, where it used
  to report the refusal and go on: the route reads the same settings, so
  going on would start and assign the item before the route refused it.

## [0.91.3] - 2026-10-28

### Fixed

- The replied-thread sweep and `triage-thread.ts` keep declined code-scanning findings open until their alerts are confirmed dismissed, and a `moot` open until its alert is fixed, closed or dismissed; `triage-thread.ts` exits `4` while one is not. A code-scanning `moot` is never held for a push, so a retry after its alert settles resolves it, and a thread GitHub's code scanning account opened whose alert cannot be identified stays open. A retry or `--cleanup-only` on a resolved code-scanning thread whose `moot` superseded an `accepted` reply releases that stale hold. `finish-round.ts` no longer refuses the push for such a thread, answered and waiting on its alert, so a `moot` resting on the round's own fix can be pushed, including when a trusted bot's automated confirmation follows the reply. A code-scanning `moot` held before this release no longer resolves when the round drains it: `resolve-held-thread.ts` reads its alert and, unless it is fixed, closed or dismissed, drops the hold and leaves the thread open for the sweep, and `finish-round.ts` reports that item `left-open` rather than `resolved`. The alert is read before the drain's last comment and head checks, so a comment or push landing during the alert reads still stops the resolve.

## [0.91.2] - 2026-10-28

### Added

- [M14](modules/M14-testing-strategy/README.md) ships a fixed-delay gate,
  [`reference/fixed-delay/`](modules/M14-testing-strategy/reference/fixed-delay/README.md):
  it fails a fixed delay (by default `Bun.sleep(`, `setTimeout(`, `sleep(`
  and `time.sleep(`; `--pattern` names others) without a
  `fixed-delay: <reason>` token on its line or the line above, a token
  without a reason, and a token with no delay on its line or the line below.
  It has no imports beyond Bun's and Node's built-ins, so it can be copied as
  it is.
- The audit's M14 criteria gain `test-exemptions-prune-themselves` and
  `fixed-delay-tokens-prune-themselves`: a check that passes an exemption
  matching no file, or a suppression token with no reason or no delay
  beside it, scores convention at most on them. `tests-come-with-changes`
  and `fixed-sleeps-banned` keep their bars, so a re-audit reports the two
  as added by Jig rather than as a regression.

### Changed

- M14's tests-with-changes gate fails an exemption whose glob matches no file
  in the tree it reads (`HEAD` with `--base`, the `--root` tree with
  `--changed`), with exit 1 and the line to delete, whatever the change
  touched. A repository whose exemptions file still holds a line for deleted
  code sees that line fail on its next change; an exemption whose only file a
  change deletes fails in that change.

## [0.91.1] - 2026-10-28

### Changed

- A CI hold's held-head check, when it sits in the required job itself, may
  cancel its own run instead of failing it
  ([M13 § Hold](modules/M13-pipeline-economy/README.md#7-hold)). A
  cancelled required check blocks the merge as a failed one does, but once
  the release passes, the head the merge waits for lists the held run as
  cancelled rather than as a red failed check. The shape, with the
  `actions: write` permission it needs and the failure it falls back to, is
  in [M13's mappings](modules/M13-pipeline-economy/mappings.md#hold);
  drive-pr's CI-hold setup, the audit's `ci-hold-fails-held-heads` probe and
  the workflow-convention lint accept it.

## [0.91.0] - 2026-10-28

### Added

- Conflict hotspots enter the learning loop. `reflect.ts hotspots <report.json>` in the [`reflect` skill](plugin/skills/reflect/README.md) reads the merge-conflict history report (`history.ts --json` of [`resolve-conflicts`](plugin/skills/resolve-conflicts/SKILL.md#hotspots-into-the-learning-loop)) and notes one reflection finding per hotspot: the path as its target, its most frequent cause (`append`, `tally`, `overlap`, …) as its class, and the report's remedy as its fix, with what the measurement could not see (skipped merges, the cause's hand-checked accuracy, the report's limits). It refuses a report whose values the history report could not have written, one whose totals, paths, hotspots or limits are not the ones its own merges give, or whose times carry no offset, and notes nothing from it. A cause that recurs across files therefore escalates to one tracker issue through `reflect`'s existing plan and `/jig:review-reflections`, with no second escalation path. Measuring again revises a finding the journal still holds rather than adding one, and adds nothing for a hotspot the store already records until its fix is implemented and a later range measures it again. With reflection off it says so and writes nothing.
- [M12](modules/M12-parallel-agent-ergonomics/README.md)'s merge-conflict practice says how measured hotspots reach the learning loop, and its audit criterion counts a hotspot's reflection finding as planned work once escalated or approved, and as a keep decision only once dismissed with a reason that keeps the cause on purpose and names when to revisit it.

## [0.90.0] - 2026-10-28

### Added

- The evidence record, `shared/evidence.ts` in the plugin: `run -- <command>` runs a check under a deadline and keeps one record of it on the machine, tied to the hash of the exact tree it ran against (tracked files with their staged and unstaged changes, and untracked files Git does not ignore), with its exit, the test counts per suite from the JUnit report it wrote in this run, and the first and last lines of its output. A tree that changed during the run, a report left by an earlier run, a report that is a symbolic link, a report that failed a case, a suite that ran no case and a run that hit its deadline are each recorded as what they are, never as a pass. `--expect-fail` records a test seen to fail, and a command ended by a signal is not one. `list` finds the newest record of each command that vouches for a tree. The records are readable by their owner alone, and the short block it prints names the command without its arguments and gives the report's counts without its suite or case names. Its settings are the new `verify` section ([CONFIGURATION.md](plugin/CONFIGURATION.md#verify)): `store`, `output_lines`, `timeout_minutes` and `retention_days`.

## [0.89.0] - 2026-10-28

### Added

- `do-item` now says what kind of work an item is when it picks it up: its
  [work type](GLOSSARY.md) (`bug`, `feature`, `improvement`, `task` or
  `spike`) and how it knows, in the status message, such as
  `Type: bug (label type:bug)`. The new `determine_type.ts` script derives it
  from the first of a type label, the tracker's own issue type (GitHub's
  issue types) and a Conventional Commits title prefix such as `fix:` where
  the repository's titles follow that convention; an item none of these
  identifies is `unknown`. Nothing else about the pickup changes in this
  version. See [do-item's README](plugin/skills/do-item/README.md#the-items-work-type).
- `issue_tracker.types` names a repository's work types and the labels that
  mark each (by default `bug` from `issue_tracker.labels.bug`, and
  `<type>` or `type:<type>` for the others), and `do_item.work_types`
  overrides single fields of the depth table: how much each delivery station
  does for each type, with `unknown` always taking the strictest value of
  every field. A type outside the default list needs a complete row. A
  label listed under two types is refused, and so is a label the GitHub
  adapter uses for a workflow state or a priority. Both fields are in the
  [configuration reference](plugin/CONFIGURATION.md#the-depth-table), and
  the audit's configuration check refuses what `do-item` refuses and reports
  a type's labels that the label taxonomy does not define.
- `get_issue.ts` prints the tracker's own issue type as `nativeType`: the
  GitHub issue type's name, or `null` when the issue has none and always on
  Linear, which has no issue types.

## [0.88.0] - 2026-10-28

### Changed

- `resolve-review-comments` runs with only `gates.command` configured.
  `review.bots` and `review.deferral_team` are optional: without
  `review.bots` every reviewer's threads are worked, as they already were
  whatever the list named, and without `review.deferral_team` a deferral
  names its team with `--team`. A repository with no `review` section no
  longer stops at the configuration step.

## [0.87.2] - 2026-10-27

### Fixed

- drive-pr and resolve-review-comments now read the severity in CodeRabbit's
  newer comment layout (`**<icon> Major** · **Category** · **Effort**`), which
  was reported as `unknown`. The new `icon-fields` shape is also available in
  `review.severity_formats`.

## [0.87.1] - 2026-10-27

### Changed

- `/jig:do-item` tells an agent in an Orca worktree not to run Orca's own
  Linear completion flow beside it, which would post a second comment and
  move the ticket twice.

## [0.87.0] - 2026-10-26

### Added

- `resolve-review-comments` and `drive-pr` now see the findings a static-analysis app reports as check-run annotations rather than review threads, as SonarQube Cloud's pull request decoration does. `list-scanner-annotations.ts` lists the warnings and failures on the head commit, and the round triages each as a finding. The apps read are `review.scanner_apps`, default `sonarqubecloud`. Annotations with the same text in one file, from any of the app's runs, are one finding that lists every place it is reported, and its fingerprint stays the same when an edit moves or removes one of those places, so a deferred finding keeps one backlog entry, which names it by file, title and message rather than by line.

## [0.86.0] - 2026-10-26

### Added

- The workspace launcher's configuration takes `defaults`: the settings every
  repository label starts from, `{label}` read as the label, so a machine
  that opens every repository the same way (one Orca server, say) needs an
  entry only for a label that differs from its repository
  ([tools/launcher](tools/launcher/README.md#configuration)).
- The Orca workspace tool clones a repository Orca does not have yet, adds
  it to Orca and opens it, once however many launches reach it at the same
  time, when given `--clone-url` and `--clone-root`; the launcher's Orca
  setting `clone: {url, root}` passes them
  ([tools/orca](tools/orca/README.md#a-repository-orca-does-not-have)).
- `do-item` shows its work on [Orca](https://www.onorca.dev)'s workspace
  board when it runs in an Orca worktree: the card moves to In progress at
  pickup, and to In review with the pull request linked once the pull
  request opens. Outside Orca nothing changes and no Orca call is made
  ([plugin/shared/orca-board.ts](plugin/shared/orca-board.ts)).

## [0.85.3] - 2026-10-26

### Fixed

- The tests of the plugin's conditional GitHub reads, of drive-pr's
  single-instance lock and of
  [M10](modules/M10-environments-deploy/README.md)'s external
  preconditions deadline no longer fail on a slow or loaded machine. The
  deadline tests give a request a budget no stall can use up and wait for
  the deadline to pass when it must; the lock tests wait for a drive's pass to
  start for as long as native Windows needs, and keep the pass running until
  the test has finished what it does while the pass is active; and the
  conditional-read tests start a throwaway child process first, because Bun's
  test runner can lose the events of the first child process a test file
  starts.

## [0.85.2] - 2026-10-26

### Added

- **Orca as a workspace runtime.** The [workspace launcher](tools/launcher/README.md)
  gains an `orca` provider: a tracker issue opens as an
  [Orca](https://www.onorca.dev) worktree, in Orca on this machine or on a
  paired Orca server, with the issue's branch named as the repository names
  it, the repository's create hook run once, and the agent started with its
  first prompt once per issue. The [Orca workspace tool](tools/orca/README.md)
  behind it also opens and removes such worktrees by hand, and says how to run
  Orca's headless server on a host.
- `reflect` records Orca as the session's wrapper when Orca started the
  harness (`ORCA_…` in the environment), as it does Herdr and Conductor.

## [0.85.1] - 2026-10-25

### Fixed

- On Windows, `jig gc` no longer fails every run with `EPERM` when it writes a
  collection receipt. Windows refuses to flush a directory, so there a
  receipt's directory entry is not flushed: a power loss just after a receipt
  is written or updated can lose that write.
- On Windows, a configured shell command (`code_stats.classify_command`,
  `resolve_conflicts` obligation commands, the changelog's `after_version`)
  reaches `cmd.exe` as written, so a quoted program path such as
  `"C:\Program Files\tool.exe" args` runs instead of failing as an unknown
  command.
- On Windows, a repository reached through an 8.3 short path (such as
  `C:\Users\RUNNER~1\…`) is recognized as the repository git reports: the
  migration-immutability and interface-surface gates, the deferral check's
  `--config` and `--states`, `/jig:reflect`'s journal check, `/jig:decide`'s
  other-repository clones and `resolve-conflicts`' `record.ts` no longer
  call a path inside it outside.
- `resolve-conflicts` treats a staged link to an absolute Windows path
  (`C:/…`) as leaving the repository, as it treats one to `/…`.
- On Windows, the audit's configuration fit reads a gate script's executable
  bit from the git index, so a shell script the index does not mark
  executable is suggested as `bash <path>`, as on other platforms, rather
  than as `./<path>`.
- The audit's label-taxonomy finding names the configured file with forward
  slashes on every platform, and the audit reads the taxonomy the way
  `/jig:file-issue` does, so a Windows network share path
  (`\\server\share\…`) is checked rather than reported unreadable.
- The audit's configuration fit reads a file a configured command names the
  way the platform resolves it: on POSIX it follows a link before a `..`,
  on Windows it collapses `..` first. It warns that a fresh clone lacks the
  file unless both the file it reaches and every link on the way, including
  a link inside another link's target, are tracked. On a case-insensitive
  file system, a command that spells a tracked file in another case
  (`scripts/CHECK.ts` for `scripts/check.ts`) counts as tracked, and a hard
  link of another name never stands in for the entry the command reaches.
  The tracked name is the one the file system itself reports for the entry
  its lookup reached, so any spelling it treats as the same name (final
  sigma `ς` for `σ`, for one) counts, and the audit never compares names by
  hand. A symbolic link with several names in one directory (hard links of
  the link itself) cannot be asked which name the lookup reached: it counts
  as tracked when every name is, and when only some are, the audit warns
  that it cannot tell whether a fresh clone holds the one reached.
- A relative `JIG_TRACE_FILE` now records the spans of the process that set
  it on Windows too.
- The design-brief renderer waits for Chromium's debugging endpoint while
  Windows still holds the file open, instead of failing with `EBUSY`.

## [0.85.0] - 2026-10-23

### Changed

- **Breaking.** `resolve-review-comments`' deferral batches are now looked up
  by a marker in the issue **description** — `<!-- defer-batch-key: repo=…
  pr=… type=… -->`, written as the description's first line — instead of by
  the issue title. The title becomes display-only, so a batch can be retitled
  to say what it actually contains; previously the title *was* the key, matched
  by exact equality with create-on-miss, so renaming a batch whose pull request
  could still run a round minted a duplicate. The key now carries the
  repository as well, so another consumer's pull request of the same number and
  Type no longer collides: the `repoVerdict` Repo-label triage that used to
  disambiguate them is gone, and the Repo label is reconciled like Type and
  Size instead — absent is repaired, a label contradicting the marker is
  refused rather than restamped.

  **What a consumer changes:** any batch issue that is still *live* — its pull
  request still open, so a later round will look it up — needs the marker added
  as the first line of its description, or that round files a second issue beside it.
  Batches on merged pull requests need nothing: no round will look them up
  again. Only the first line counts: a marker anywhere else in a description
  is ignored, so an issue that merely quotes one is never appended to. The marker is exactly
  `<!-- defer-batch-key: repo=<your repo label> pr=<number> type=<type> -->`,
  with the repository label and Type as they appear in
  `review.taxonomy.repos` / `.types`. Once added, stop editing that line:
  rewriting or deleting it makes the batch unfindable, and so does blanking the
  description.

  Repo and Type labels used in the key must now match
  `letters, digits, . _ : @ + / -` with no whitespace — a label that cannot be
  embedded in an HTML comment on one line is refused before anything is
  written, rather than producing a malformed key. Rename any such label in
  `review.taxonomy`. The audit's configuration check flags such a label in
  `review.repo_label`, `review.taxonomy.repos` or `review.taxonomy.types`.

## [0.84.0] - 2026-10-23

GitHub Issues is now the tracker the skills use when a repository does not choose one; Linear stays one setting away.

### Changed

- **Breaking:** `issue_tracker.adapter` defaults to `github` instead of `linear`. A repository that uses Linear and leaves the adapter out must add `adapter: linear` under `issue_tracker` in `.config/jig.yaml`; until then the skills refuse its configuration, naming the field, rather than reading `issue_tracker.team` and ignoring it. A repository on GitHub Issues needs no `issue_tracker` section at all: the tracker is the `origin` remote's repository, and the skills use the signed-in `gh` client.
- The audit's starter configuration offers `issue_tracker.adapter: linear` along with the team it finds in a repository's history (an empty `adapter:` counts as unset, and the draft says to replace that line rather than add a second), and its tracker-unreachable finding names GitHub when no adapter is set. The audit probes the tracker the skills select in every configured repository, the default one included (the repository's file merged with the machine's user file and `JIG__*` environment, as the skills read it, so configuration layers the skills refuse, an adapter included, are an error rather than an unchecked tracker, and the audit's user-file and environment facts say the tracker check reads them), by asking whether its team or repository answers rather than reading an issue, and derives a GitHub repository from the audited repository's `origin` remote rather than the working directory's; every other skill derives it from the repository it reads its configuration from (`JIG_CONSUMER_ROOT` when set).
- The review skill's deferral step still files through Linear only ([EXTENDING.md](plugin/EXTENDING.md#issue-tracker) lists what still assumes Linear), so deferring a review finding on the default tracker waits for the roadmap's item 10.

## [0.83.2] - 2026-10-23

### Added

- A toolchain-pin exception can name the `toml:`, `json:` or `yaml:` path
  of one pin site, and then excuses only the pin read through it, so a
  file's other pins holding the same value stay checked.

### Changed

- Jig tests with Bun 1.4.4, and the `changelog` skill's GitHub Action
  installs it. Bun 1.4.4's glob matcher reads `?(…)`, `*(…)`, `+(…)`,
  `@(…)` and `!(…)` as pattern groups and expands `{1..3}` as a range, so a
  glob in a repository's own configuration that `code-stats` or `changelog`
  reads (a module's or tool's paths, the changelog's files) and that holds a
  literal `(` or `{1..3}` in those forms now matches differently: escape the
  parenthesis as `[(]` and the range as `\{1..3\}` to keep matching them
  literally. Parentheses without one of those prefixes stay literal.

## [0.83.1] - 2026-10-23

### Fixed

- The scheduled `jig gc` job no longer stores the path of the plugin release that installed it, which a plugin update leaves behind. The job runs a small launcher that `jig gc install` keeps under `~/.local/state/jig/gc/launcher/`; at each run it asks `claude plugin list --json` (or `codex plugin list --json`) for the installed plugin and runs that copy, so an update reaches the job without reinstalling. Run `jig gc install --repo <repository> --yes` once to replace a job written by an earlier release.
- `jig gc install --uninstall` for one repository, while others remain, now changes only the machine entry and leaves the scheduled job as it is.
- A scheduled `jig gc` run that stalls is now stopped: the launcher ends the collector after the heavy-run lock's wait (`LOCK_TIMEOUT`, which install now carries into the job) and two hours more, and when the scheduler stops the launcher; a stopped run reports failure. An agent tool that does not answer the launcher's plugin lookup within 30 seconds, or prints more than 4 MiB, is killed with its process group and that lookup fails; the run fails only when no other recorded agent tool names an installed copy. An agent tool still answering when the scheduler stops the launcher is killed the same way, and the run fails. A descendant that starts its own session leaves the process group and is not stopped.

## [0.83.0] - 2026-10-22

### Added

- A resource collection command, `jig gc`, with report-first runs, durable receipts, confirmed repository bounds, daily scheduler installation and drive-pr state reports across configured clones. Tool-state collection awaits coordinated creator admission. Scratch scopes record captured owner identities and remain report-only until fixture registration is available; worktree reports retain a collection veto until the session opener coordinates with the collector.
- An M12 audit criterion for repositories to declare the machine-local resource kinds their tools create and their ownership boundaries.

## [0.82.0] - 2026-10-22

GitHub Issues is a supported issue tracker beside Linear: picking up, filing,
planning and reporting work on the issues of a repository, and keeping
session reflections there.

### Added

- A GitHub Issues tracker adapter: set `issue_tracker.adapter: github`, and
  `do-item`, `file-issue`, `work-batch`, `reflect`'s escalation and the
  fleet metrics work on the issues of the repository the `origin` remote
  points to (or `issue_tracker.github.repository`), through the signed-in
  `gh` command line. Issue keys are `#123`; a bare number or the issue's web
  address is read as the same key. An open issue's workflow state is a label
  per state, or with `issue_tracker.github.states_from: project` the option
  of a Projects board's Status field; a closed one is the reason it was
  closed. Priority is a label per level, a project is a milestone, children
  are sub-issues, and `blocks` and `duplicate` use GitHub's own dependency
  and duplicate links
  ([configuration](plugin/CONFIGURATION.md#issue_tracker),
  [how it maps](plugin/EXTENDING.md#issue-tracker)).
- A `github` reflection store: with `reflection.store: github` and
  `reflection.github.repository: owner/name`, session reflections are kept
  as issues of that repository, one per change, each finding a record in a
  comment; only comments by people who can write to the repository count
  ([the GitHub store](plugin/skills/reflect/README.md#github-store)).
- An [issue key](GLOSSARY.md) now has the shape its tracker gives it
  wherever the skills read or write one: in branch names (`123-fix-login`
  under the default `{key_lower}-{slug}`), commit and pull-request trailers
  (`Closes #123`), file names (`issue-123`), decision and explainer sheets,
  and the fleet metrics. The skills' procedures quote every key on a command
  line, since an unquoted `#` starts a shell comment.

### Changed

- The issue a branch names is read under the configured
  `pull_requests.branch_name` pattern, with one leading `<word>/` segment
  allowed before a team key, by both the drive's intent-chain handoff and
  `reflect`, including a pattern that puts the key after the slug
  (`{slug}-{key}`); the handoff previously recognised only
  `feature/<KEY>-…` branches, and `reflect` a team key anywhere in the name.
- `pull_requests.branch_name` refuses a pattern whose placeholders touch
  (`{slug}{key}`), that puts a digit beside the key (`{slug}1{key}`) or that
  uses `{slug}` twice: no branch rendered from it tells where the key begins
  and ends. A branch rendered from a title with no Latin letters or digits
  (an empty slug) is read back too.

## [0.81.2] - 2026-10-22

### Fixed

- Reduce process startup in the drive-pr test fixtures while preserving the
  fixture queries and responses used to check the driver on Windows.
- Keep exact state-directory identities in the triage fixture so Windows
  inode values cannot lose precision before the posting fence checks them.
- Name the remaining Windows fixture throughput limits for multi-round,
  long-CI drive and large post-retirement census tests; their
  existing deadlines remain in place while native optimization is pending.

## [0.81.1] - 2026-10-22

### Fixed

- The reaper's entry-count regression fixture creates and backdates files with
  bounded concurrency, reducing setup time on macOS while preserving coverage
  of the real warning threshold and the count after cleanup.

## [0.81.0] - 2026-10-22

### Added

- Shell-independent commands for pickup, pull request drives and their
  sibling skills, including PowerShell. File arguments replace shell pipes
  and redirections, and the review skill computes its file set and trusted
  policy snapshot in Bun.

### Changed

- **Breaking:** `fix-ci` setup commands run through Bun's native shell on
  every platform. Before upgrading, replace shell-specific setup syntax with
  a Bun script or commands that Bun's shell supports.

### Fixed

- Recovery commands preserve paths containing shell punctuation without
  requiring a Bash shell. A repository gate checks skill instructions for
  shell-dependent commands.
- File-output commands can explicitly save complete diagnostic reports from
  a finding exit status while preserving existing reports on runner failures,
  reported signal termination or truncated output. Explicit trace environment
  edits survive child execution.

## [0.80.0] - 2026-10-22

### Added

- [M11](modules/M11-process-observability/README.md) defines scheduled-failure
  triage with one issue per stable cause, recovery-based closure, and an
  announced per-cause flood breaker. GitHub Issues, Linear and Jira mappings
  explain adoption; new audit criteria check the lifecycle and breaker. The
  reusable reconciler remains future work.

## [0.79.1] - 2026-10-22

### Fixed

- Drive listings identify each drive's repository in human output and JSON rows, so identical pull request numbers across clones can be distinguished.

## [0.79.0] - 2026-10-22

### Added

- The [Herdr workspace tool](tools/herdr/README.md) opens a branch as a
  Herdr worktree workspace, on the machine or on a remote host over SSH, with
  its agent started and its first prompt sent once per piece of work.
  Opening the same work again reattaches instead of creating a second
  worktree, and does not prompt an agent that already has the work. `remove`
  runs the repository's remove hook and parks the worktree's reflection
  findings before removing it.
- The launcher's `herdr` provider opens a tracker issue through that tool;
  set `provider: herdr` and `repos.<label>.herdr` in the launcher
  configuration ([launcher](tools/launcher/README.md#providers)).
- [M12](modules/M12-parallel-agent-ergonomics/mappings.md)'s worktree
  lifecycle runs in Herdr: a repository's `.config/worktree-hooks/create` runs
  in each new worktree, through a Herdr plugin, before an agent starts there,
  and `.config/worktree-hooks/remove` runs before a worktree is removed.

### Changed

- The launcher takes the branch the tracker suggests, read with the issue,
  when the launch itself names none; the prompt's branch hint and the
  provider both use it.

### Fixed

- `/jig:reflect`'s journal gives each git call a minute and fails when one
  takes longer, instead of waiting on a stalled repository for ever or reading
  a stalled call as "no answer".

## [0.78.0] - 2026-10-22

### Added

- [M0](modules/M0-instruction-architecture/README.md#invariant) states new invariants. Instructions are portable: one that relies on a capability only some runtimes have (a slash command, a built-in tool, a tool the host injects, a permission rule) names its fallback, and a host-injected tool is never a dependency. Rules declare their scope: each standard names the artifact classes it governs, and standing review stances point to their one source instead of restating it.
- M0's [mappings](modules/M0-instruction-architecture/mappings.md#runtime-specific-capabilities-and-their-fallbacks) list each runtime-specific capability with its fallback per runtime: how to run a skill without its slash command, the order for asking the user, the deny-list formats of Claude Code and Codex with the command forms each cannot match, and tools the host injects.
- A [skill-invocation fallback lint](modules/M0-instruction-architecture/reference/skill-invocation-fallback/README.md), an M0 reference gate that fails a `/<skill>` with no fallback for that skill beside it.
- The AGENTS.md skeleton gains *Standards scope by artifact class* and *Standing review stances* sections.
- M0 audit criteria at Standard: `runtime-capabilities-name-fallbacks`, `deny-lists-per-runtime`, `standards-declare-scope` and `review-stances-are-pointers`; at Strict: `skill-invocation-fallback-gated`. A re-audit reports them as added by Jig.

### Changed

- `do-item`, `file-issue` and `work-batch` ask in plain text wherever `AskUserQuestion` cannot be used, a Claude Code permission mode that denies it included, and say what to do when nobody is there to answer a question: stop and state it. `do-item` names a fallback for delegating where the harness has no Task tool, and `fix-ci` for tracking errors where it has no task list.

## [0.77.0] - 2026-10-21

### Added

- [M11](modules/M11-process-observability/README.md) registers conflict
  events and merged-pull-request conflict share. The `drive-pr` scoreboard
  combines replay and clone-local resolutions, states its coverage and
  withholds a verdict when unknown pull requests could change it.
- [M12](modules/M12-parallel-agent-ergonomics/README.md) asks repositories
  to measure conflict hotspots and remove their causes or record a decision
  to keep them. The audit runs the replay as read-only evidence and scores
  whether the repository follows the practice.

## [0.76.0] - 2026-10-21

Documents that defer work to the tracker can no longer rot silently: M4 gains a static gate for deferrals that name no item and a scheduled check for deferrals whose items have closed.

### Added

- [M4](modules/M4-docs-governance/README.md) states a new practice, deferrals name live items: a document that defers work to the tracker ("tracked to closure", "a follow-up will be filed") names the item that carries it, and the item stays open. [`reference/deferral-references/`](plugin/skills/docs/scripts/deferral-references/README.md) is the gate. Its static half is offline and judges the lines a change adds (`--staged` for a hook, `--range` for a pull request), or every document with `--all`. A block of prose with a configured marker phrase and no item reference is a finding, a waiver needs a stated reason, and a configuration or range it cannot read is exit 2. Its live half (`--all --list-keys`, then `--all --states <file>`) takes the tracker's answers as a file, so the check never holds a credential: a deferral fails when none of the items it names is open, and an item with no recorded state fails the run instead of passing.
- [`templates/deferral-references.yaml`](modules/M4-docs-governance/templates/deferral-references.yaml) (item patterns, marker phrases, scope) and [`templates/deferral-liveness.yml`](modules/M4-docs-governance/templates/deferral-liveness.yml), a scheduled workflow that holds the tracker credential in one step, on the default branch only. The [mappings](modules/M4-docs-governance/mappings.md#deferral-references) give the hook, CI and per-tracker provider recipes.
- `tracker.ts issue-states` in the `do-item` skill reads item keys on standard input and prints each one's state as `open`, `closed` or `not_found` through the tracker interface; it is the provider the liveness check uses for Linear. A lookup that fails, or an issue the tracker reports without a state category or with one that is neither open nor closed, fails the command.
- The audit scores new M4 criteria: `deferrals-name-items` (Standard, mechanical) and `deferral-liveness-scheduled` (Strict, mechanical). Each is `expected-absent` for a repository whose documents defer no work to a tracker. A re-audit reports them as added since the prior audit, not as regressions.

## [0.75.0] - 2026-10-21

### Added

- Skill-authoring rules in [M0 § Skills](modules/M0-instruction-architecture/README.md#skills): a description leads with the trigger that sets the skill apart and carries its negative triggers, `SKILL.md` names every reference, a reference over 100 lines opens with a table of contents, instruction bodies carry no incident history or time-sensitive phrasing, and discovery controls do what they are for. [What each runtime offers](modules/M0-instruction-architecture/mappings.md#skill-discovery-controls) is in M0's mappings.
- M0's [skill-authoring check](modules/M0-instruction-architecture/reference/skill-authoring/README.md) counts the rules a script can see, per rule and per skill file, and prints them as a counter for the ratchet.
- The [ratchet gate](modules/M1-gates-enforcement-ladder/reference/ratchet/README.md) reads any counting command's JSON (`format: "json"`). With `per: "file"`, each file's count is its own ceiling. It runs the command with `RATCHET_HISTORICAL=1` when it measures the merge base, so a repository can add a counter and the files it counts in one change.
- Two M0 criteria for the audit: `skill-authoring-rules` (Standard) and `skill-authoring-ratcheted` (Strict). Both are expected-absent in a repository with no skills.

## [0.74.0] - 2026-10-21

### Fixed

- **Breaking:** `drive-pr` now preserves clone isolation under `DRIVE_PR_STATE_DIR`: the override names a root with one `<clone-key>/` subdirectory per clone. Same-numbered PRs in different repositories no longer share state, logs, leases or driver locks. Stop all participants before upgrading an existing flat override, establish each artifact's owner and explicitly relocate complete state into the appropriate clone directory as described in the skill's README. Unscoped legacy artifacts cause a refusal and remain untouched. Run state-using commands, including the reaper, in the owning Git clone; an override alone outside Git no longer identifies state.
- Directory identity checks tolerate device-number changes only with matching inode, nonzero directory birth time, canonical target path and a freshly confirmed macOS volume UUID. Snapshot and non-writable views supply no drift proof. Without volume proof, device comparison stays strict. Replaced directories and redirected targets still refuse. Older inherited identity tokens remain strict; re-arm an older driver to establish the stronger baseline.

## [0.73.0] - 2026-10-21

The delivery loop can now be published as one stage map, with a gate that
keeps every owner it names real.

### Added

- **A lifecycle map template** in M6, `templates/LIFECYCLE.md`: one table of
  the delivery loop's named stages (steer, spec, file, plan the epic, pick up,
  implement, pre-PR gates, draft and drive, review rounds, merge, post-merge,
  ops drain, epic close), each with the skill, command or document that owns
  it and the artifact it hands on. M0's `AGENTS.md` skeleton links it, so the
  stage that comes next is one hop from the instructions every session loads.
- **A lifecycle map gate** in M6, `reference/lifecycle-map/`, with a
  self-test: it fails a map whose owner is a skill, script, file or link that
  does not exist, a numbered, unowned or placeholder stage, an instruction file
  that does not link the map, and, with `--cover`, a skill that owns no stage
  and is not in the map's table of skills outside the loop. With
  `--scan` it fails any document that names a plugin skill that does not exist.
- **Audit criteria** for M6 (`lifecycle-map-published`,
  `lifecycle-owners-resolve-gated`, `lifecycle-skills-on-the-map`), scored
  in Jig's record and the calibration record.
- The skills table in the plugin README points to the lifecycle map for the
  order in which the skills are used.

## [0.72.0] - 2026-10-21

`resolve-conflicts` now keeps a record of the conflicts it resolves.

### Added

- `events.ts` in `resolve-conflicts` appends one `merge_conflict` event for
  each conflicted path to `$(git rev-parse --git-common-dir)/jig/conflict-events.jsonl`
  when a merge, rebase, cherry-pick or revert concludes: the path, why it
  conflicted, the decision and reason, how long the resolution took, and
  whether a `drive-pr` conflict-resolve round started it. It covers the
  rebases, cherry-picks and reverts that the merge-history report cannot
  replay, and the file is shared by every worktree of the clone and never
  committed. The skill's conclude step runs it, and mapping the next stop of a
  rebase records the earlier stop first; when that record cannot be written,
  the earlier stop's snapshot is kept and the next `events.ts` records it.
- The `Conflicts resolved:` section of a commit message names each path's
  cause (`[cause: append]`) after its decision.

## [0.71.0] - 2026-10-21

### Added

- M10 external-precondition registry, pluggable reference checks bounded by a deadline and a branch-protection checker with expiring waivers and bot-write checks. M11 defines one current issue per registry with automatic closure after recovery; the audit includes criteria for live checks and reconciliation.
- `resolve-review-comments` works the review threads GitHub opens for code
  scanning alerts, from CodeQL, SonarQube Cloud or any other tool that reports
  to GitHub code scanning. The thread listing attaches each thread's alert,
  whose severity and security category feed the decline ladder, and the new
  `dismiss-alert.ts` dismisses the alert when the finding is rejected,
  declined or deferred, so a resolved thread no longer leaves an open alert
  failing the tool's check
  ([code scanning alerts](plugin/skills/resolve-review-comments/README.md#code-scanning-alerts)).

### Fixed

- The changelog skill's release-access check no longer counts a `pull_request`-mode bypass of a `non_fast_forward` or `deletion` rule as freeing the release App: such a bypass admits merges only, so force pushes and deletion stay blocked for it.

## [0.70.2] - 2026-10-21

### Changed

- Consolidate shared command-line and GitHub helpers and fleet-health reporting internals; plugin commands keep their existing paths and behavior.

## [0.70.1] - 2026-10-20

### Added

- M1's reference ratchet can count source and test lines above a configured
  file-size limit, preventing total excess from growing while existing files
  are split. A scope that matches no file in the working tree is a
  configuration error rather than a pass; a merge base with no matching file
  yet counts zero excess.

### Changed

- The review driver's implementation and large test suites are split by
  responsibility, preserving the commands skills invoke from the plugin cache.

## [0.70.0] - 2026-10-20

### Added

- `design-brief-builder` owns returned design bundles: it stages a three-way merge against the recorded raw export, reports lost repository fixes, and checks every scenario before landing. Configure `design_brief.handback` with viewport widths, a Chrome or Chromium executable, rubric and scorecard paths, and any forbidden terms; each bundle supplies its scenario manifest, with a ready selector per scenario, the scorecard names the export base it reviewed, and delivered screenshots are non-interlaced PNG files. Brief data-facts tables are generated from source commands with their command and timestamp recorded.

## [0.69.0] - 2026-10-20

A decision sheet or an explainer sheet can now cite a fact of another
repository, and the freshness guard checks it against that repository.

### Added

- **Qualified citations.** `beta:ADR-0002` and `beta:apps/api/auth.ts#check`
  name a file or an ADR of the repository `beta`. Each is checked against a
  clone of `beta` at the commit recorded for it in the new
  `verifiedAt.repositories` of the sheet source (`{ "beta": "<commit>" }`). To
  use the form, a consumer configures the clone in `.config/jig.yaml` (or
  the user file, for a name the repository file leaves out) as
  `sheets.repositories: { beta: ../beta }`, a map from the name to the
  clone's folder.

  A qualified citation whose name has no recorded commit, or a malformed
  qualifier, makes the source invalid (`validate` and `render` exit `1`). One
  whose clone is not configured, not a git clone's top, or lacks the
  recorded commit fails `validate` (exit `1`) and `render --require-fresh`
  (exit `3`). Each names the missing piece instead of being skipped.

### Fixed

- A citation of another repository's ADR was only expressible as a bare
  `ADR-NNNN`, which the guard resolved in this repository: when both number
  their ADRs from `ADR-0001`, it checked the wrong file and reported the
  citation as checked. A bare `ADR-NNNN` still means this repository; cite
  the other one with its name.

## [0.68.0] - 2026-10-20

### Added

- Git Bash requirements and Windows validation limits for do-item and drive-pr, with explicit Bun script commands and native process-control guidance. PowerShell support and the complete Windows pickup, pull request, round and stop smoke remain pending.

### Fixed

- Windows process runners resolve executable extensions and launch batch shims with arguments preserved, allowing npm-installed agent commands to start. A bare command name is searched in the working directory before the executable search path, as native Windows spawning does, unless `NoDefaultCurrentDirectoryInExePath` is set; empty search-path entries never add the working directory back. Only executable and batch extensions are tried. Batch arguments containing line breaks or null bytes, and batch launches longer than cmd.exe's 8,191-character command line, measured after an npm wrapper expands its own variables, are refused; pass such content through a file or standard input.
- fix-ci runs setup commands under sh on Windows so POSIX shell syntax works with Git for Windows.

## [0.67.0] - 2026-10-20

### Added

- The `file-issue` skill (`/jig:file-issue`) files a tracker issue from the discussion, or plans an existing one (re-labels it, splits it into sub-issues, records its relations). It writes a durable issue body, derives the labels from the change-area catalog's tracker labels of the areas a diff touches directly (else from the description), searches for a duplicate, checks every label set against the repository's label taxonomy and asks before it writes, all through the tracker scripts ([README](plugin/skills/file-issue/README.md)).
- `validate-labels.ts` in the `file-issue` skill checks one issue's labels against the label taxonomy: an unknown label, no type or two, two labels of one group or none of a required group, and a facet without the label it requires are refused; `--check-tracker` also refuses a label the tracker lacks or has more than one of, matching names exactly as the tracker adapter does. A label is checked as it will be written: an empty one or one with whitespace around its name is refused, not trimmed.
- The label taxonomy schema gains optional `groups` (single-select families such as a size or a repository, optionally required) and `categories` (prefixed multi-select families, optionally open to any slug matching a pattern, with `max`, `recommended` and `requires`), and a flag may declare `requires_category`. [M9's template](modules/M9-tasks-memory/templates/label-taxonomy.yaml) shows one of each.
- The [tracker interface](GLOSSARY.md) gains creating, updating and searching issues, listing the labels an issue can carry, and reading and recording relations; the Linear adapter implements them, and `do-item`'s `tracker.ts` exposes them as `create`, `update`, `search`, `available-labels`, `relations` and `relate` ([EXTENDING.md](plugin/EXTENDING.md#issue-tracker)).
- `issue_tracker.taxonomy` names the label taxonomy (default `label-taxonomy.yaml`); the audit's configuration check reads the file it names, counts group and category labels as defined, and checks `issue_tracker.labels.batch_sizes` against the group labels alone.

### Changed

- **Breaking:** `resolve-conflicts` requires Git 2.41 or newer, up from 2.40: it reads attributes with `git --attr-source`. Upgrade Git before updating the plugin; with an older Git, `conflict-map.ts` and `check-resolution.ts` stop with an error naming the version.
- **Breaking** for a repository that runs M9's label-taxonomy lint from a Jig checkout: it moved from `modules/M9-tasks-memory/reference/label-taxonomy-lint/` to `plugin/skills/file-issue/scripts/check-label-taxonomy.ts` and no longer needs `lib/`; point the CI step at the new path ([mappings](modules/M9-tasks-memory/mappings.md)).
- **Breaking** for a label taxonomy whose entries carry a key the schema does not list (anything but `notes` beside the documented fields): the lint now refuses it, so a misspelt rule is never read as absent. Remove or rename the key. The lint also refuses a type, flag or group label that begins with a category's prefix.

### Fixed

- `resolve-conflicts` classifies the conflicted paths from what the commit will carry, not from the working tree: `conflict-map.ts` and `check-resolution.ts` read `.config/jig.yaml` (or the file `JIG_OVERLAY` names inside the repository) and the change-area catalog from the git index (following the symbolic links the index holds, with `/` the only path separator; a link whose target leaves the repository is refused, never read from disk) and every attribute (classification and the reconstruction of git's automatic merge) from the index's regular `.gitattributes` files alone (`git --attr-source`): `$GIT_DIR/info/attributes`, the file `core.attributesFile` names and the system's attributes file decide nothing either, and the automatic merge is reconstructed under no configuration but the repository's rename-detection settings, its renormalization (`merge.renormalize`, `core.autocrlf`) and `core.useReplaceRefs`, so a merge driver configured for the repository, the user, the system or the environment does not run, while everything else in the repository's git directory (its references, replace refs among them, `HEAD`, the index, `shallow`, `info/grafts` and its submodules' repositories) is still read, in a linked worktree too, so a submodule git fast-forwarded is not reported as a conflict, whether or not `.gitmodules` is in the working tree. The conflict-marker scan of staged changes reads every added line whatever an attribute says the file is, skipping only content git would call binary (a zero byte in its first 8000 bytes, counted as bytes). A path's marker size is taken from the markers git wrote into it when it is first mapped, so it holds after the attribute that set it is gone, and markers are also looked for at the size the index declares. An index link with an empty target cannot be read through. A filename that holds a literal backslash, a link retargeted only on disk, an untracked or ignored `.gitattributes` file, and a staged link named `.gitattributes` no longer let a resolution pass that the committed catalog or attributes would reject. A change to the configuration or the catalog takes effect once it is staged. `check-resolution.ts` no longer reports a declaration whose working tree differs from the index, since the working tree decides nothing. A relative `JIG_OVERLAY` is taken from the working directory, as every other configuration reader takes it, and a configured path that names a directory, or ends in `/` after a file, cannot be read. While `.config/jig.yaml` itself is unmerged, `conflict-map.ts` still records the conflicts and marks the map incomplete, so `check-resolution.ts` refuses until the file is staged and the conflicts are mapped again.

## [0.66.1] - 2026-10-19

### Fixed

- `drive-pr` and `do-item` retry Windows sharing violations during atomic state writes and lock moves, preserve directory lock fences on Windows, and identify worktrees by their canonical filesystem paths. Pickup records retain their no-symlink protection when Windows lacks Unix open flags, and unsupported state volumes report how to relocate `$DRIVE_PR_STATE_DIR`.
- Existing drives must finish held work and stop before the worktree identity upgrade. The `drive-pr` README documents clearing old leases with the old plugin before upgrading participants together.

## [0.66.0] - 2026-10-19

### Added

- `resolve-conflicts` reports where a repository's merges conflicted, and
  why: `bun <skill-dir>/scripts/history.ts` replays every merge commit of the
  last 30 days (`--days`, `--since`/`--until` or `--all` for another range)
  with `git merge-tree`, which changes nothing in the repository, and lists
  the conflicted paths most often first, each with a cause (a lockfile, a
  release version, a count, a list every change adds to, two changes to the
  same lines, …) and the change that removes it. It also names the
  [conflict hotspots](GLOSSARY.md), shows each week's conflicted merges by
  cause so the effect of a fix shows, reads the decisions earlier
  resolutions recorded in their `Conflicts resolved:` sections, and says how
  often each cause was right when a sample was checked by hand. `--json`
  prints it as a versioned `merge-conflicts/v1` object. It reads git only, never fetches, and keeps today's attributes out of the past
  merges, running none of the repository's merge drivers or filters; it needs git 2.43 or later (2.45 in a
  partial clone), and in a shallow clone it skips the merges whose history
  the clone cuts and says the report is partial. See the skill's
  [history report section](plugin/skills/resolve-conflicts/SKILL.md#where-past-merges-conflicted-the-history-report).
- `resolve_conflicts.hotspot_min_merges` in `.config/jig.yaml`: how many
  merges in the report's range a path must conflict in to count as a
  hotspot (3 by default).

## [0.65.1] - 2026-10-19

### Changed

- The Windows support table in EXTENDING.md no longer lists finding and stopping a pass's processes as missing: `drive-pr` does that on Windows now, and state, locks and the skills' instructions under Git Bash remain.

## [0.65.0] - 2026-10-19

### Added

- `decide`: a document decision sheet lets the reader write a note on each
  pick in the My picks tray. The note belongs to that option, shows under its
  pick line in the copy text, and is kept in the browser with the pick.

## [0.64.0] - 2026-10-19

### Added

- `resolve-conflicts` reads the `generated:` entries of the change-area catalog (`drive.change_areas_catalog`): a conflicted path listed in an entry's `outputs` is mapped as a generated file and regenerated with that entry's `command`, so a generator declared in the catalog is not copied into `resolve_conflicts.generated`. A path is classified by `resolve_conflicts.generated` first, then the catalog, then the built-in lockfile table. Catalog `outputs` are literal file paths, matched exactly. A catalog entry with no `command`, one whose `outputs` are not literal file paths, and a catalog that cannot be read are reported as warnings by `conflict-map.ts` instead of being skipped; in the last two cases `check-resolution.ts` refuses until the map runs again and reads every entry. Running `conflict-map.ts` again classifies every mapped path afresh, a staged one included, and clears a recorded decision whose path's class or regeneration command has changed. `check-resolution.ts` classifies every mapped path again from the configuration and catalog as they stand when it runs, and refuses a path whose class or regeneration command differs from the map's until the map runs again. It also refuses while the configuration, the catalog (or any symbolic link, file or directory, that reading either passes through, or the file it finally reads) or a `.gitattributes` file differs between the working tree and the index, whatever its assume-unchanged or skip-worktree flag and whether or not it is ignored, since the commit carries what is staged; after obligation commands run, it reads the catalog again. A path keeps the conflict-marker size it was first mapped with for the whole operation, and the check also looks for markers of the size its attribute gives at check time. The snapshot's `regenerate.source` can now be `catalog`, and the snapshot records `catalogIncomplete`.

### Fixed

- Drive cancellation, foreground command deadlines, and process diagnostics use native Windows process snapshots. `drives.ts --stop` requests an orderly shutdown on Windows, and claims distinguish operating systems sharing a worktree.
- Foreground waits report failure when the process tree cannot be confirmed stopped, preserving the command's exit status and preventing a new launch from discarding unresolved work.
- Foreground supervisors establish ownership before executing commands, and cooperative stops preserve generation-bound completion proof through registry cleanup.
- A foreground wait no longer reports a finished launch as still running, and a new launch is no longer refused, when Windows has reused one of the finished launch's process numbers.

## [0.63.0] - 2026-10-19

### Added

- **Release channels for the plugin.** Machines now install `jig` from a
  channel: `stable`, which receives a version once it has spent 72 hours on
  `latest` with its gates green and no open regression, or `latest`, which
  receives every version once it is tagged. Install with
  `claude plugin install jig --marketplace https://github.com/jig-harness/jig.git#stable`
  or `codex plugin marketplace add https://github.com/jig-harness/jig.git --ref stable`;
  `bun tools/plugin/setup.ts` follows `stable` on a fresh machine and takes
  `--channel latest|stable`. A channel holds the plugin without its tests
  and development notes, so the install is smaller. A machine added without
  a ref, or at `#main`, still follows `main`, which receives each version before its gates
  pass; to move it to a channel, remove the marketplace and add it again at
  the channel, as
  [Release channels](plugin/README.md#release-channels) shows. The plugin's
  id stays `jig@jig`, so repositories need no change.

## [0.62.0] - 2026-10-19

### Added

- Conflict resolution accepts repository obligations over the whole resolved
  diff, including automatically merged files and hunks, with optional
  validation commands. Each command runs only while every tracked file on
  disk matches the staged tree, including submodules and files Git is told
  not to compare, and a command that changes either stops the commands after
  it and invalidates the run.

### Changed

- **Breaking:** Conflict resolution requires Git 2.40 or newer to reconstruct
  the automatic merge result. Upgrade Git before using the skill. Picking or
  reverting a merge commit with `-m` requires manual resolution and validation
  because Git does not reliably retain the selected parent.

### Fixed

- Conflict resolution rejects staged paths outside the operation and manual
  changes without recorded decisions, so unrelated staged work cannot ride
  into its commit.

## [0.61.1] - 2026-10-18

### Changed

- The `drive-pr` and `do-item` test suites now run on Windows in the nightly
  workflow, the `drive-pr` suite as its own sharded job and `do-item` inside
  the gate set. The tests that need work the skills do not have yet (finding
  and stopping a pass's processes without `ps` and POSIX signals, state and
  locks for Windows file systems, the skills under Git Bash) skip on Windows
  and name the piece of work that lifts each skip. Neither skill's behaviour
  changes.

## [0.61.0] - 2026-10-18

### Added

- Any code reviewer's finding severities can be read now, not only the ones
  Jig knows. `review.severity_formats` in `.config/jig.yaml` describes a
  reviewer by login: the shape of its severity field (`bold-token`, `badge`,
  `html-badge` or `pipe-fields`) and how its words map to Jig's `blocker`, `high`,
  `medium` and `low`. The decline ladder of `resolve-review-comments` then
  works on that reviewer's findings. CodeRabbit, the Codex connector and
  Jig's own finding format are still built in, and Greptile's `P0`–`P2`
  badges now are too
  ([severity formats](plugin/EXTENDING.md#severity-formats)). The
  bullets of a reviewer's summary comment are read with the formats of the
  login that posted it, Jig's own format among them.
- The audit's configuration check reports a `review.severity_formats` entry
  the review skills would refuse: an unknown shape, a word mapped to
  something other than Jig's severities, an empty or duplicated word list.

### Changed

- A severity is read only from comments posted by the login its format
  belongs to. Before, a bold severity word (`**high**`) or a `P0`–`P3` badge
  was read from any author. **Breaking** for a repository whose reviewer
  writes a bold severity word but is not its configured reviewer
  (`review.reviewer_app`, else `review.bots`), or writes badges under a
  login other than the Codex connector's: that reviewer's findings now read
  `unknown`, which leaves the ladder inert for them where `severity` is
  listed under `fail_open.inert_when_unknown`. Add an entry for the
  reviewer to `review.severity_formats`. The loop-metrics warning for a
  reviewer whose findings all read `unknown` now says so and names that
  field.

## [0.60.0] - 2026-10-18

Jig prepares to publish: the documents a public project needs, the
address of the `jig-harness` organization the repository moves to, and CI
on the runners a public repository gets.

### Added

- [GOVERNANCE.md](GOVERNANCE.md): one maintainer decides, what stays with
  a person, how a contribution gets in, and that the licence will not
  change. [SECURITY.md](SECURITY.md): how to report a vulnerability
  privately, and what the skills run with your credentials.
  [TRADEMARK.md](TRADEMARK.md): what anyone may do with the name and the
  logo. [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Issue and pull request
  templates.
- [ADR-0006](docs/adr/ADR-0006-home-copyright-and-brand-held-apart.md):
  the repository's home, the copyright holder, the holder of the name, and
  what happens to each if its holder can no longer carry it.
- [CONTRIBUTING.md § Outside contributions](CONTRIBUTING.md#outside-contributions)
  says which contributions are welcome as a pull request, which need an
  issue first, which are not taken, and how a fork's pull request is run
  and reviewed.

### Changed

- The project's full name is Jig Harness; the documents say Jig for short.
  The plugin's name and id do not change.
- **Breaking:** every address in the documents, the manifests and the
  install commands is `https://github.com/jig-harness/jig`. Once the
  repository is there, re-add the marketplace at the new address
  ([plugin/README.md § Install](plugin/README.md#install-the-plugin));
  the plugin's name and id (`jig@jig`) do not change, and installing no
  longer needs a GitHub login.
- NOTICE names the licensor, and the origin-reference gate reads the
  licensor's name from NOTICE and allows it only where the pattern file
  says.
- CI runs on GitHub-hosted runners, which a public repository gets without
  charge; the nightly macOS and Windows runs use the standard images.
- [ADR-0003](docs/adr/ADR-0003-a-person-merges.md) is amended: a person
  merging is also the supply-chain control of a public `main`.

## [0.59.0] - 2026-10-18

### Added

- [M16 Releases & versions](modules/M16-releases-versions/README.md), a
  module for software released in versions for others to install, embed or
  consume, as [M10](modules/M10-environments-deploy/README.md) is for a
  deployed service. Each released artifact gets one changelog, written for the
  people who use it, so changes only the maintainers notice (CI, the
  repository's own tooling, its website) stay out of it. A repository that
  releases several artifacts keeps a changelog and a version for each. The
  version is chosen once, after the merge, by one release run at a time. A
  version is tagged only on its releasing commit once that commit's checks
  pass, and the release identity gets only the access it needs. The module's
  [mappings](modules/M16-releases-versions/mappings.md) cover Changesets,
  release-please, semantic-release, towncrier, scriv, changie, Nx Release and
  release-plz, with tools for several artifacts in one repository.
- M16's audit criteria. Every one is expected-absent for a repository
  that releases no versioned artifact. Team/Standard targets M16 Lite and
  Regulated/Strict targets M16 Standard, each only where the team says the
  repository releases versioned software.
- Glossary terms *released artifact* and *semantic versioning*.

### Changed

- `/jig:changelog` tells the agent more plainly when a change needs a note:
  only when someone who uses the released artifact would notice it. A
  refactor, a CI tweak, the repository's own scripts and instructions,
  internal design documents and a project website get none, unless the
  branch check asks for one or the repository's own written rule says
  otherwise.
- The changelog skill's branch check lets a branch correct or remove an entry
  already under Unreleased, such as a link the branch's own change broke, and
  names the lines it changes, removes or adds for the reviewer. Adding a
  line or a section there is still refused, whatever the line is: a list
  item, a paragraph, a quote or a line of code. A corrected line stays where
  it was, under the same heading and with the same indentation and marker, so
  an entry moved to another section, a continuation line turned into an entry
  or a line rewrapped onto two is refused. A heading added again, or moved to
  another depth, counts as a new section.
- M10's note on libraries now points at M16. M12 keeps the part of change
  notes that is about parallel work, and its change-note tool table moved to
  M16.

## [0.58.1] - 2026-10-18

### Changed

- The [`resolve-review-comments`](plugin/skills/resolve-review-comments/README.md#outcomes) page now has a table of the review outcomes: when each applies, whether code changes, when the thread resolves, what it leaves behind and what it says about the reviewer, and how the outcomes feed planning, reviewer scoring and the learning loop. [FACTORY.md](FACTORY.md), [M7](modules/M7-pr-lifecycle-review/README.md) and [M8](modules/M8-learning-loop/README.md) name every outcome and link the table.

## [0.58.0] - 2026-10-18

### Added

- The `changelog` skill runs in CI: a GitHub Action
  (`plugin/skills/changelog`, with `command: check`, `release` or `tag`) and
  a workflow template, `templates/github/changelog.yml`, that checks every
  pull request, releases on every push to the integration branch and tags
  each version. The release either pushes straight onto the integration
  branch as a GitHub App the branch's rules let past (`changelog.release.push:
  direct`) or opens a release pull request a person merges (`pull-request`).
  The release step and `after_version` run in a job that holds no key; the
  job that pushes runs nothing from the repository. The action starts Bun
  outside the checkout, so a repository's `bunfig.toml`, `.env` or
  `tsconfig.json` cannot change what it runs.
- Versions are tagged only once the commit that released them has passed its
  required checks. `tag.ts` prints which versions can be tagged now, re-runs a
  cancelled check once with `--rerun`, and leaves a commit whose checks failed
  untagged. Only versions newer than the newest release tag on `origin` are
  owed a tag (with none, only the newest), so an untagged history is never
  tagged on adoption; `status.ts` now lists the versions still waiting for their tag and
  exits 1 for a failed one.
- `release-access.ts` checks that the release App can reach the integration
  branch in the configured mode while force pushes and deletion stay blocked
  for it, reading every ruleset and the classic branch protection together.
- `/jig:changelog setup` walks a person through turning the skill on, one
  checked step at a time: the configuration and the changelog (from a new
  Keep a Changelog or Common Changelog template), the GitHub App from a
  prefilled App manifest, its environment, the branch rules, the workflow and
  the conversion of open pull requests. It changes no setting itself.
- The branch check passes a release pull request when re-running the release
  step on its merge base gives exactly its change; `check.ts --head-ref`
  names its branch where the checkout does not.

### Changed

- `ci.required_checks` also sets the checks a releasing commit must pass
  before its tag, read from the integration branch's own `.config/jig.yaml`.
  Name only checks that run on the integration branch.
- `status.ts` reads the last release run of the workflow named `release` or
  `changelog` (the template's name), and counts only its push and manual runs,
  so a tag or branch-check run of the same workflow cannot hide a failed
  release.
- `release.ts --json` also prints the changelog's path and the
  `changelog.release` settings.
- Jig's own releases run on the skill's action, and a release is tagged once
  `gates` passes on its release commit rather than in the push that made it.

## [0.57.0] - 2026-10-18

Several small issues from one area of the code can now be closed in one pull request, from the plugin.

### Added

- `/jig:work-batch` ([plugin/skills/work-batch/](plugin/skills/work-batch/README.md)) groups several small, independent issues from one area of the code into one pull request, one commit per issue, and drives it once. Its proposal takes an area, a path, an epic or one issue as the anchor, reads the open issues through the tracker interface, holds back every issue that may not join (solo-only flags, an area the catalog flags, an urgent priority, truncated labels, missing size, type, repository or context labels, a state it cannot read, ownership), ranks the rest and fills a point budget and an item limit. It claims the batch, trims it when it outgrows its budget, opens the pull request under `do-item`'s pull-request policy and arms `drive-pr`. After the merge it closes out every issue the batch closed, moves each parent epic forward and records the batch's close/open ratio.
- The solo-only flags are derived from the repository's configuration: `issue_tracker.labels.hitl` and its facets, `issue_tracker.labels.manual_ops`, and every flag in the change-area catalog. `work_batch.solo_flags` adds to them; no setting removes one.
- `candidates.ts --eligibility` reads issues on standard input, reads no tracker, and prints one versioned JSON document: the effective policy and each issue's verdict, decided by the same rules the proposal uses. A dashboard or a planning view asks it instead of keeping its own copy of the rules; the format is in the skill's SKILL.md.
- A `work_batch` section in `.config/jig.yaml` (`point_budget`, `size_points`, `max_items`, `solo_flags`, `sizes`, `ranking`), documented in [CONFIGURATION.md](plugin/CONFIGURATION.md#work_batch). A repository whose `issue_tracker.labels.batch_sizes` differ from `xs`, `small`, `medium` sets `work_batch.size_points` for its own sizes; `work_batch.sizes` (every size label) turns on the report of issues with no size label.
- `do-item`'s `intent-chain.ts --clear-session` removes the current session's intent-chain copy, so Refocus stops putting work in front of an agent that gave it up.
- The audit's configuration check knows the `work_batch` section and reports `work_batch.size_points` that do not price exactly `issue_tracker.labels.batch_sizes`.

### Changed

- `do-item`'s batch check runs `/jig:work-batch`'s proposal for a small issue and suggests the batch it finds, instead of asking for a batching skill of the repository's own. It still never batches silently.

## [0.56.1] - 2026-10-18

### Added

- The plugin guide opens with [Set up from an agent session](plugin/README.md#set-up-from-an-agent-session):
  a prompt to paste into Claude Code or Codex in the repository you want
  to adopt Jig in. The agent checks whether the plugin is installed and runs
  the first audit if it is; otherwise it checks the requirements, gives you
  the install command to run, and stops.
- Website: a getting-started page at `/adopt/` hands the setup to your agent,
  or walks you from nothing installed to a first audit, then to the guide
  for your repository. The home page links to it, and the root `llms.txt`
  lists it first, under "Start here".

### Changed

- Website: everything about adopting Jig is one section under **Adopt**,
  with a switch between its pages. The existing-repository guide moved to
  `/adopt/existing/`, and the plugin's pages moved from `/plugin/` to
  `/adopt/plugin/`, `/adopt/configuration/` and `/adopt/extending/`. The
  "Install" navigation item is gone, and `/plugin/llms.txt` is merged into
  `/adopt/llms.txt`.

## [0.56.0] - 2026-10-18

### Added

- A finding's `kind` can be `unhelpful-content`: instruction text that cost
  context without helping. `/jig:reflect` accepts it and the stores keep it
  like the other kinds. **Breaking**: a machine on an earlier plugin version
  cannot read a shared store once it holds such a finding, so update every
  machine that shares a store first.
- The reflection store conformance suite checks that `list` is exhaustive: it
  appends a bulk of events (250 by default, `--bulk` to change it) under a
  change each and as many again under one change, with every kind of finding,
  and requires every event the store holds back, with and without a `since`,
  once and byte for byte. A store whose listing is capped or paged below the
  bulk now fails the suite.

### Changed

- `/jig:reflect` tells the agent that the classes it names a finding from are
  the store's complete list after a successful read, so a class missing from
  it does not exist.
- The [reflection stores design](design/reflection.md) states what every
  store holds to: an exhaustive `list` and the kinds of finding.

## [0.55.0] - 2026-10-18

The audit records the profile a team chose, keeps a first narrowed re-audit
readable, and reads more of a repository's deploy and gate setup.

### Added

- `score.ts --draft --profile <id> --declare` records the profile, with
  `--conditions` and `--heading-to`, as the team's declared choice, so a
  profile the person already chose is no longer set by hand in the record.
- Report source drift entries take `status: "applied"` and `applied_in`, as
  recommendations do: drift fixed in the same run shows on the
  [audit sheet](plugin/skills/audit/references/report-sheet.md) as fixed.
- Configuration fit names an alternative profile in two more cases: the
  suggested profile when the record declares another, and Regulated/Strict
  when compliance documents sit beside Team/Standard.
- Deploy signals come from tracked files as well as CI: systemd service and
  timer units, a top-level deploy or infrastructure directory, a Procfile, a
  hosting platform's configuration, and workflows that run on a release or a
  pushed tag. Tests and their data, templates and vendored copies are left
  out, and a unit, Procfile or platform configuration that cannot be read is
  named as unchecked.
- `gates.command` suggestions find a gate script (`scripts/gates.sh` and
  similar names), preferring one that a CI command runs. When every CI run
  of it is one command a configuration can repeat, interpreter and
  arguments included, that is the suggestion; otherwise the suggestion names
  how CI runs it for a person to settle. An environment the workflow, job or
  step sets leaves the command to settle, and a `run` block with a
  here-document or a `cd`, or one that only mentions either, shows no run
  at all.
- The comparison of `gates.command` with CI names, as unchecked, the jobs
  whose `run` steps it does not read (a compound command, a here-document,
  a change of folder, another folder or shell), instead of passing over them.

### Changed

- With a profile, the sheet's headline counts the criteria within the
  target; criteria scored beyond it are counted on their own line, and
  criteria within it that the record left unexamined are counted as not
  judged.
- `record.ts compare` against a prior record that examined every criterion
  counts the criteria a narrower profile leaves unexamined in one line
  instead of listing each; the draft keeps their prior scores as comments.
- `do-item`'s `pr-plan.ts` leaves `.config/jig-audit.yaml` out of a pull
  request's size and says so.
- `M2/hand-editing-forbidden` accepts an inventory entry saying a file is
  not edited by hand where its format cannot carry a header. A practice
  that covers part of its scope scores its weakest part, as the
  [criteria README](plugin/skills/audit/criteria/README.md) now shows with
  an example.
- The audit skill saves the prior record before step 6 overwrites it,
  leaves paths a repository's CODEOWNERS or protected-path inventory guards
  to a person in unattended runs, makes worktrees under the real path, and
  reads the prior record and the history before it at the audited commit. The snapshot `--at` makes is
  under its real path.

### Fixed

- `record.ts check` no longer reports as missing paths code identifiers,
  the audit's own scratch files, files the evidence proposes or says are
  missing, slash-joined alternatives, and the plugin's own scripts where
  every citation calls them the plugin's or Jig's. File names in capitals
  (`README.MD`) are still checked, and `add` or `create` passes over only
  the paths it proposes, a list joined by commas, `and` or `or` included.
- The sheet's alternative-profile line tells modules short on examined
  criteria from those it cannot judge because their criteria were not
  examined.
- An unprotected branch is reported as unprotected, apart from a protected
  one that requires no checks.
- The unnamed-reviewer warning says whether the default reviewer check
  pattern matches the check it saw;
  [CONFIGURATION.md](plugin/CONFIGURATION.md) says the pattern matches
  without regard to case.
- Counts on the sheet agree in number ("1 quick win").

## [0.54.0] - 2026-10-18

### Added

- `/jig:changelog` can convert a branch that edited the changelog or the version itself into one with a change note. `convert.ts` moves the branch's entries into a note, puts back the integration branch's open sections and version, sets a version placeholder the branch filled back to its text, and leaves the result uncommitted for review. A branch stacked on another converts against that branch with `--base`.
- `do-item` writes the change note before it opens the pull request and runs the branch check with the other gates; `drive-pr` and `resolve-review-comments` update the note in the round whose accepted fix changes what it says; `resolve-conflicts` converts a branch's changelog edits into a note before merging, so they cannot conflict. Each asks the changelog skill first, reading the configuration the integration branch holds rather than the branch's own, so a repository that did not set `changelog.file` is never asked for a note and a branch that predates its adoption still is.

### Changed

- A change note's file name keeps at most the first 64 characters of the branch's name before its eight digits, so a long branch name stays within what a file system allows.

### Fixed

- `/jig:changelog`'s status report answers with a release run still going before a newer one that ended, and reads only the release workflow's own runs, so other workflows' runs can no longer hide a release in progress. Its runs are listed back to the point past which none can still be going, split by when each was created rather than by its status, so newer runs that ended cannot hide one and a run whose status changes between listings is still seen; a listing `gh` may have cut short at its limit reads as unknown rather than as an answer.

## [0.53.0] - 2026-10-18

### Added

- The [`change-areas` skill](plugin/skills/change-areas/README.md)
  (`/jig:change-areas`) resolves a change against the repository's
  change-area catalog (`drive.change_areas_catalog`): which areas it
  touches, and what it owes — the checks to run before a push, the mandatory
  reviews, the tracker labels and flags, the steps after a deploy. It prints
  JSON with the validation plan that `drive.validation_plan_command`
  expects, GitHub Actions outputs (`<area>=` for the closure, `<area>-seed=`
  for the direct match), a dorny/paths-filter spec, a post-deploy checklist
  and a review-gate table, and checks the catalog: its schema, the
  `impliedBy` graph, the workspaces and each generator's outputs and
  sources. A push resolves every commit it carried (the event's `before`,
  or `--before`), `--files -z` reads paths separated by null bytes, and a git command
  has a deadline. A repository whose catalog needs more than the generic schema
  runs it through a [composer](GLOSSARY.md), its own short script that
  adds its fields, outputs and validation policy.
- `review` resolves the catalog with the `change-areas` resolver when the
  repository declares a catalog but no `drive.validation_plan_command`
  (`--no-validation`, so a catalog without validation profiles still routes
  its reviews), and reports any resolver failure, an unknown field included,
  as a blocking catalog finding.

### Changed

- [M3](modules/M3-change-area-catalog/README.md) states the corrected
  design the resolver implements. Tracker flags are read from the seed
  areas, like tracker labels; mandatory reviews (`review.skills`) are read
  from the closure. A change to a generator's `generated[].source` seeds its
  owning area for every projection, not only the freshness check.
  Validation profiles are declared in the catalog under `profiles:`,
  shallowest first, and an area without one, like a file no area matches,
  gets the deepest, which must list at least one check. Every file of a
  workspace is matched by its own area's paths, not some other area's; a
  workspace with no files yet is covered when one of those paths could
  match a plainly named file in it (letters, digits, `_`, `-` and `.`,
  neither starting nor ending with `.`, and no Windows device name such as
  `CON`), and a workspace is written as git lists paths
  (`apps/web`).
  Closed value lists for `category`, `deployTier`,
  `agent`, tracker flags, post-deploy environments and profiles are declared
  under `vocabularies:`; without one a field takes any text.
- **Breaking:** the catalog field `validation.needsSandbox` is removed. A
  catalog that declares it fails the `change-areas` schema check: remove
  the field, or, where agents must run some changes on a CI-identical remote
  machine, declare the field in the repository's composer and compute that
  requirement in its validation plan, from the seeds' closure.

## [0.52.1] - 2026-10-17

### Changed

- Jig names its creator, Ophir Radnitz: the copyright line in `NOTICE` and
  `LICENSE-MIT-0`, the plugin's author in its Claude Code and Codex
  manifests, and a "Created by" line in the website's footer.

## [0.52.0] - 2026-10-17

M7 now covers what happens after the merge.

### Added

- M7's lifecycle template gains a post-merge stage, "what does the merge still
  owe?": after every merge, each class of residual obligation (the tracker
  state, deferred findings, out-of-tree actions, temporary scaffolding, live
  verification and the next step) is settled as owed, and filed or done, or as
  not owed, with the evidence that settled it. A deferred reply is checked
  against the tracker, since the unresolved-threads gate can see that a reply
  names a reference but not that the item behind it exists. The next step is
  picked with a bias toward closure.
- Both human-in-the-loop registry templates (M7's and M0's) gain two rows:
  picking the next item from the computed ranking, and reopening on a
  rejecting verdict or waiving a missing acceptance review, which needs an
  approver other than whoever runs the sweep.
- A criterion in the audit's M7 file, `post-merge-obligations-settled`, at the
  Standard level. A repository that has the practice scores it from its
  lifecycle document and its recent merges; one that does not gains a
  recommendation.

## [0.51.1] - 2026-10-17

### Changed

- A template or a gate that a skill uses now lives in that skill, not in the
  module it came from: the module contract no longer requires `templates/` and
  `reference/` in every module, and the licence gate lists templates under
  `plugin/skills/*/templates/` in `NOTICE` like those under `modules/`. Nothing
  moves yet; the `kickoff` and `docs` skills bring their assets in when they
  arrive.

## [0.51.0] - 2026-10-17

The audit costs what the profile asks for, runs unattended, and splits its
scoring across agents with tools to put the parts together.

### Added

- `score.ts --draft --profile <id>` leaves the criteria beyond that profile's
  target *not examined*: a new score that meets no bar, is never a gap, and
  shows on the [audit sheet](plugin/skills/audit/references/report-sheet.md)
  as not examined. On a re-audit the prior record's profile is the default;
  `--examine-all` scores everything; a `--profile` other than the prior
  record's adds its targets to the declared profile's. `--at <rev>` scores a
  commit from a temporary worktree while the checkout has changes, and keeps
  it for the surveys to read until the record is done.
- `record.ts fill` writes answers (`M1/<id>: <score> | <evidence>`, or JSON)
  into a draft, and `record.ts merge` combines copies of a draft that several
  agents scored; both refuse unknown criteria, a probe's score changed, and
  answers that disagree. The survey prompts return their modules' answers in
  that form, read step 1's host facts instead of querying the host again,
  and leave drift to one pass.
- `record.ts summary --profile <id>` and `report.ts validate|render --profile
  <id>` show a record under another profile without changing it.
- The report source gains `left_on_purpose` (gaps the auditor chose to
  leave, with the reason), a recommendation's `status: "applied"` with
  `applied_in` (shown as done, asking no decision) and `needs: "host-admin"`.
  The sheet shows the other profile the facts could support near a
  boundary, with how many modules would be at target under it.
- Configuration fit reports a checkout behind its integration branch, a
  leftover `groundwork` overlay or references to the old plugin, `.context/`
  not ignored, an `issue_tracker.file_command` that resolves nowhere, a
  `gates.command` that runs less than CI, a gate tool an agent would need
  permission for, and an AI reviewer posting without being named in
  `review.reviewer_app` (or named and never posting).
- `record.ts check` warns of evidence naming a path or line the audited
  commit does not have.
- The audit skill says what to do unattended: never block on a question, and
  apply, without the team's decisions, only drift fixes and written rules.
  It names a private scratch folder per audit (`mktemp -d`, or one under `.context/jig-audit/`).
- New criterion `M0/instruction-file-stays-small`, split from
  `M0/universal-instruction-file`, which now asks only that the file exists
  and is vendor-neutral. Many more criteria carry probes, and probe lists
  cover more CI providers, hook managers and dependency updaters. A probe
  can cap a criterion's rung instead of ruling it out (`mechanical: <probe>`):
  without CI, a check run only locally still scores `advisory`. The draft
  records the ceiling as the entry's `at_most`, and `record.ts fill`, `merge`
  and `check` refuse a score above it.

### Changed

- **Breaking**: `record.ts check`, `compare` and `summary`, and `report.ts
  validate` and `render`, refuse a record (a prior or older one included)
  whose commit the repository does not hold, and a report whose repository
  name, owner included, none of its remotes names; run the audit from a full
  clone of the audited repository. `report.ts --other-repository` renders
  another repository's audit on purpose.
- With the forge readable, the integration branch is the forge's default
  branch, and a local `origin/HEAD` that disagrees is reported. With at most
  one person committing in the last year, the suggested profile is Solo/Lite
  even where CI deploys. The tracker team suggestion counts issue keys in
  branch names and commit subjects too.
- The criteria say when to score `expected-absent` (the shape rules the
  practice out for good) and when to score what the repository does without
  the module a practice presupposes; a
  check only in a local hook is `advisory`; a host plan that cannot require
  checks is scored advisory with a local hook as the ceiling; shapes include
  `infrastructure`.

## [0.50.0] - 2026-10-17

### Added

- [`/jig:code-stats`](plugin/skills/code-stats/README.md) measures what a
  repository is made of. It classifies every tracked file by area (what it is
  for: scaffolding, CI, build, database, ops, tools, docs, repository
  configuration, production), kind (code, test, docs, config, data,
  generated, fixture, asset, vendored), language and module, counts its lines
  of code, and reports in the terminal, as versioned JSON (`--json`) or as a
  self-contained interactive HTML report (`--html`). It needs no setup: test
  conventions for JavaScript and TypeScript, Python, Go, Java and Kotlin,
  Rust, Ruby, PHP, C#, Elixir and shell, the `linguist-*` attributes in
  `.gitattributes`, generator banners, lockfiles, a table of build tools and
  one of database tools, and the workspace manifests of pnpm, npm, Go, Cargo,
  Gradle and uv. Vendored files are left out of the totals unless
  `--include-vendored` is given. Every output shows the unclassified share,
  so a layout the defaults do not fit is visible, and `--explain <path>`
  names the rule behind each value of one file. A new
  [`code_stats`](plugin/CONFIGURATION.md#code_stats) section of
  `.config/jig.yaml` sets the areas, the default area, kind globs and module
  folders, and `code_stats.classify_command` lets a repository classify files
  with a command of its own.

## [0.49.0] - 2026-10-17

`/jig:drive-pr` no longer assumes every repository has an AI reviewer.

### Changed

- **Breaking**: `/jig:drive-pr` waits for an AI reviewer only where the
  repository names one, with `review.reviewer_app` or
  `review.reviewer_check_pattern` in `.config/jig.yaml` (or the
  `DRIVE_PR_REVIEWER_APP` and `DRIVE_PR_REVIEWER_CHECK` overrides). Before, a
  repository that set neither was held in `AWAITING_REVIEWER` until the
  timeout, looking for a check named `AI review`. Now it converges on zero
  unresolved threads, zero unaddressed summary findings and green CI, and a
  check that only looks like a reviewer's counts as an ordinary check. A
  repository whose AI reviewer relied on the built-in check name must set
  `review.reviewer_app` (its GitHub App slug) to keep waiting for it;
  `review.bots` alone no longer makes the drive expect one.

## [0.48.1] - 2026-10-17

### Changed

- The plugin's README says a release run writes the waiting changes that ask
  for a release as one version, the largest bump any of them asks for. A test covers notes
  from several merges becoming one version and one changelog section.

## [0.48.0] - 2026-10-17

`fix-ci` attributes a test failure on a freshly fetched base before it fixes
anything, and M14 gains the practices around it: the skip tripwire, stale-test
triage, behaviour pins, a runtime canary, one toolchain version source, and
exit-code assertions that print the child's output.

### Added

- M14 skip tripwire
  (`modules/M14-testing-strategy/reference/tests-executed/`): a gate that
  fails a CI job whose suites executed zero tests, counted from the runner's
  JUnit report as the test cases not skipped, per suite where asked; a
  missing or unreadable report, one that is not well-formed XML, or one
  with a suite or case outside its place in the JUnit tree fails closed.
  The report is read by `plugin/shared/junit-report.ts`, a strict XML
  parser that reads the document in order against the XML grammar
  (predefined entities only, line ends normalized, a `DOCTYPE` read by its
  grammar and without an internal subset), shared with
  `fix-ci`'s probe so the two gates cannot read one report differently. Core piece 11 states the rule,
  the mappings give the report flag per runner (Bun, Vitest, Jest, pytest,
  gotestsum, Surefire and others), the template carries it, and the audit
  scores the Standard criterion `M14/provisioned-suites-executed`.
- `fix-ci` stale-test triage: `plugin/skills/fix-ci/scripts/probe-base.ts`
  reproduces a failing check on a freshly fetched base in a throwaway
  worktree (never a stash, never a checkout in the working tree), with the
  repository's install command run there first (`--setup`), and says
  whether the failure is the change's, pre-existing, or undecidable. For a
  test, the verdict is the named case's own result in the JUnit report the
  command writes on the base (`--expect` the test's name, `--junit` the
  report), so another case failing beside a passing one is not read as the
  same failure. An exact case name is read before a partial one, a skipped
  case beside a run one is no answer, and a report already at that path on
  the base is removed before the command runs, so only the report the
  command writes is read; a check with no per-case report counts as pre-existing only
  when the base's output shows the error message CI showed. A fetch, an
  install, a git call, setup or command past its own `--timeout`, a report with no answer for the
  case, or a different failure on the base is no answer. `SKILL.md`'s test-failure step runs it in
  place of the pointer to a procedure the repository was assumed to have.
  M14 core piece 12 states the rule (fix a stale test inline when cheap,
  otherwise delete it with a tracker item recording what it covered;
  regenerate a test only when its premise is obsolete) and links M13's
  unscoped run on the integration branch; the glossary defines *stale test*
  and *fresh-base probe*; the audit scores the Lite criterion
  `M14/stale-test-triage-written`.
- M14 behaviour pins and the runtime canary: every workaround for a defect
  in a dependency has a test beside it that asserts the defective behaviour
  against the real dependency and names the workaround (core piece 13), and
  `modules/M14-testing-strategy/templates/runtime-canary.yml` is a scheduled
  workflow that blocks nothing, runs the suites with pins and the
  integration tier against the runtime's next release, smokes the compiled
  binary, and records the build it used (core piece 14). The mappings give
  the shape of a pin per runner and the next-release channel per runtime;
  the audit scores `M14/dependency-workarounds-pinned` (Standard) and
  `M14/next-release-canary` (Strict).
- M2 one version source
  (`modules/M2-generated-artifact-freshness/reference/toolchain-pins/`): a
  toolchain version is declared in one place, and the gate fails when a pin
  site (a CI setup step, a container build argument, a package-manager
  field, a type package) differs from it. A CI setup step is read from the
  parsed workflow (`step:` with its version input), so a comment is no step
  and a step without its version is caught; every file a structured path
  names must hold the pin, every glob must match a file, and an empty
  version is no version. A setup step that reads the version from a file
  agrees only when that file is the source and the action's own reader,
  which the gate mirrors for `actions/setup-node` and `oven-sh/setup-bun`,
  takes the source's value from it; any other action, and a file the action
  reads in a way the gate does not follow (`package.json`, `mise.toml`),
  sets its version explicitly. Exceptions carry a reason and prune themselves. Jig declares its own pins in `.config/toolchain-pins.yaml`
  and runs the gate as `bun run pins` in the fast gates; the audit scores
  `M2/toolchain-pins-one-source`.
- M14 exit-code assertions that print the child's output: a test that
  asserts a spawned process's exit status asserts it through a helper that
  prints the child's captured output when the assertion fails
  (`lib/test-helpers/expect-spawn-exit.ts`, with `expectSpawnExited` for a
  child whose exit is awaited), since a bare assertion reports
  two numbers and a genuine regression then reads like a process killed
  under load. Core piece 7, the Standard level, the template and AGENTS.md
  state the rule, the mappings give the helper and the lint per ecosystem,
  and the audit scores the Standard criterion
  `M14/spawn-exit-assertions-print-output`. Jig's own lint rule
  `tools/quality/grit/no-bare-exit-code-assertion.grit` flags the bare shape,
  synchronous or awaited, in test files at `warn`, so the ratchet lets its count only fall. Outside
  drive-pr no test asserts either shape the rule matches, and the
  resource-lock suite's own wrappers (an array of awaited exits, a helper's
  returned code) assert through the helper too; a wrapper that renames the
  field is outside what the rule sees. The drive-pr suite keeps 1,002 bare
  assertions to burn down.

### Changed

- `@types/bun` moves to the runtime's version (1.4.3), which the toolchain
  pins gate found a patch behind.

## [0.47.0] - 2026-10-17

Jig's gate set runs cheapest first and to the end, M1 covers the supply chain of application dependencies and secrets, and the enforcement ladder gains the agent-runtime rung, with a plugin hook on it: the turn-budget guard.

### Added

- M1 core piece 7 states the practice for application dependencies and
  secrets: a [release cooldown](GLOSSARY.md) held by the updater and by
  every package manager at install time, with exact-name exemptions; an
  [install-script allowlist](GLOSSARY.md) whose packages the updater never
  auto-merges; one policy file every installer and the updater repeat, held
  in step by a lockstep gate that runs before any install could run a script
  ([`reference/supply-chain-lockstep/`](modules/M1-gates-enforcement-ladder/reference/supply-chain-lockstep/README.md),
  with fixtures and a self-test); the updater's self-check; and layered
  secret scanning, where the CI layer scans exactly the change's commits
  and fails on an empty range. The templates
  [`supply-chain-policy.yaml`](modules/M1-gates-enforcement-ladder/templates/supply-chain-policy.yaml)
  and [`secret-scan.yml`](modules/M1-gates-enforcement-ladder/templates/secret-scan.yml)
  ship with it;
  [`mappings.md`](modules/M1-gates-enforcement-ladder/mappings.md) maps
  each value onto Renovate, Dependabot, Bun, pnpm, npm and yarn, and the
  secret scanners per layer. The gate requires Bun's `trustedDependencies`
  even when empty and never `null` (omitted, Bun trusts its own built-in
  list), refuses every
  pnpm setting besides `onlyBuiltDependencies` that can grant a build (in
  `.npmrc` too), reads the cooldown from
  `pnpm-workspace.yaml` (an `.npmrc` only beside it), and holds Renovate's
  exemption and guard rules to package names alone. Jig states its own
  policy in `.config/supply-chain-policy.yaml`, runs the gate first among
  the repository checks in `bun run gates` and before CI's install, sets
  an empty `trustedDependencies` in each install root's `package.json` and
  the cooldown in each install root's `bunfig.toml`,
  and installs with scripts off in every CI install.
- M1 core piece 8 names [agent-runtime hooks](GLOSSARY.md) as the rung
  between convention and git hooks, with their rules: local files only,
  bounded cost, three outcomes that fail open loudly, one registration in
  every runtime, and a self-test per hook that one runner discovers in CI.
  [`mappings.md`](modules/M1-gates-enforcement-ladder/mappings.md#agent-runtime-hooks)
  maps the rung onto Claude Code's and Codex's hook systems, and
  [`templates/hook-self-tests.sh`](modules/M1-gates-enforcement-ladder/templates/hook-self-tests.sh)
  is the runner, self-tested beside it.
- The plugin ships an agent-runtime hook, the turn-budget guard
  ([`hooks/turn-budget-guard.ts`](plugin/hooks/turn-budget-guard.ts),
  registered by `hooks/hooks.json` before every tool call): it counts the
  session's agentic turns off the transcript and hands the agent a wrap-up
  instruction within 50 turns of the runtime's cap of 1000, so an unattended
  session writes its handoff before the runtime aborts it. `JIG_TURN_BUDGET`
  (`0` turns it off), `JIG_TURN_BUDGET_MARGIN` and `JIG_TURN_BUDGET_REFIRE`
  change the thresholds
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#environment-variables)).
  Codex runs a plugin's hooks only once trusted, and its transcript is not
  in the format the guard reads
  ([plugin/README.md § Codex notes](plugin/README.md#codex-notes)).
- New M1 criteria, `since: next`: `dependency-release-cooldown`,
  `install-scripts-allowlisted`, `supply-chain-policy-lockstep`,
  `updater-self-checked`, `secret-scan-blocks-in-ci`,
  `secret-scan-local-and-forge-layers` and
  `agent-runtime-hooks-self-tested`; Jig's audit record scores them against
  the commit it audited.

### Changed

- `bun run gates` runs its cheap stages first (the context budget, format,
  lint, types and the repository checks) and runs to the end: every stage
  reports, the run closes with the list of what failed, each line the
  command that reruns that stage alone, and it exits 1 when a stage found
  violations and 2 when the only failures could not check (a stage that
  cannot start included). Each stage's name quotes its arguments and its
  status follows as a shell comment, so the line pastes into a shell as it
  is. `--fast` keeps
  its meaning. [CONTRIBUTING.md](CONTRIBUTING.md#quality-gates) lists
  the stages in the new order, and M1 core piece 1 states the practice.
- drive-pr's reference on the turn budget and its `SKILL.md` say the plugin
  ships the counter, instead of asking each repository to install one.

## [0.46.0] - 2026-10-17

### Added

- Herdr is the workspace runtime Jig's tooling targets first
  ([ADR-0005](docs/adr/ADR-0005-herdr-is-the-primary-workspace-runtime.md)):
  the launcher's Herdr provider and checks of the skills inside Herdr are
  [ROADMAP.md](ROADMAP.md) item 19, and
  [M12](modules/M12-parallel-agent-ergonomics/mappings.md)'s mappings say
  where the worktree lifecycle hooks wire in Herdr: the create hook in the
  created worktree, the remove hook in a wrapper that parks before removing.
- `reflect` records `herdr` as the session's wrapper when the session runs
  in a Herdr pane.
- [M12](modules/M12-parallel-agent-ergonomics/README.md) states the
  control channel into an unattended agent as a practice: binding
  directives are a closed set enforced by code that fails closed, and notes
  only advise. `drive-pr`'s drive mailbox is its runnable form, and
  [mappings.md](modules/M12-parallel-agent-ergonomics/mappings.md#control-channels)
  compares it with what agent runners offer. The audit scores it as a new
  Standard criterion, `unattended-agent-control-channel`, expected-absent
  where no agent runs unattended; the drive mailbox meets it only with its
  push-hold recheck wired as the last pre-push hook command. The worktree
  ergonomics template carries it as rule 9.
- [The memory tiers](modules/M9-tasks-memory/templates/MEMORY-TIERS.md)
  name the machine-local store: a per-clone folder outside every worktree
  for what the worktrees of one machine share, which must hold no work state
  the tracker lacks, and the review-loop record that does not meet that yet. They also say how the several agents of one worktree share its
  scratch directory. The M9 audit criterion `memory-location-designated`
  observes where shared state lives.
- Glossary entries for the control channel and the machine-local store; the
  worktree scratch entry names `.context/`.

### Changed

- The glossary defines *workspace runtime*, and its launcher and workspace
  provider entries no longer present one runtime as the one Jig uses.
- The documents the site shows say what Jig supports and plans rather than
  what its maintainers happen to use: tracker, design-tool, CI and agent-tool
  bindings are named as the current implementation, configuration examples
  use neutral values, and notes on how Jig itself is built and released
  moved to [CONTRIBUTING.md](CONTRIBUTING.md).
- The roadmap is split: [ROADMAP.md](ROADMAP.md), which the site shows,
  says in a few sentences what each item gives a team, and
  [design/plan.md](design/plan.md) holds the detail and the work only
  Jig's maintainers need, under the same numbers; `bun run gates` checks
  that every roadmap item is in the plan in the same group and order, and
  that the documents the site shows cite only roadmap items.
- `resolve-review-comments` says which severity formats it reads from any
  reviewer and which only from CodeRabbit.
- The plugin README is written for teams that use the plugin: adding a
  skill to Jig and releasing it are in [CONTRIBUTING.md](CONTRIBUTING.md).
- `review`'s interface-surface check asks for M15's upper bound on every
  published request input: a type, plus a maximum length, pattern or format
  on a string, a maximum on a number, a maximum item count on an array and a
  closed shape on an object.

## [0.45.0] - 2026-10-17

M11 now watches whether scheduled automation is still running, not only how it last finished.

### Added

- M11 process observability: **heartbeat**. Every scheduled job declares the cadence it must produce a result at, in a cadence registry ([`templates/scheduled-jobs.yaml`](modules/M11-process-observability/templates/scheduled-jobs.yaml)). A job whose last result is older than its cadence plus grace, or that has produced none, is **stale** unless its failures in a row already make it red, and stale is never green; a job is exactly one of green, degraded, red, stale or running, with the number of failures in a row that make it red set per job. The watcher reports to an external monitor on success and on failure, so a watcher that itself stops is an incident (a dead-man's switch). The module README states the doctrine; its mappings list the monitor products, a run-history collector per provider and the watcher workflow for GitHub Actions and GitLab CI.
- M11 reference gates in [`reference/heartbeat/`](modules/M11-process-observability/reference/heartbeat/README.md): `classify-heartbeat.ts` classifies each declared job from a run history and exits non-zero for a red or stale job, and fails closed on a history or registry it cannot trust (an impossible date, one run listed twice, an empty history makes every job stale, and the job that runs the classifier is declared with `watcher: true` and left out of the classification); `check-schedules-declared.ts` fails a scheduled workflow missing from the registry. Both have self-tests and fixtures.
- Audit criteria `scheduled-jobs-staleness-watched` (Standard) and `heartbeat-reports-to-external-monitor` (Strict) in M11. The `heartbeat` event gains optional `red_jobs`, `stale_jobs` and `red_or_stale_jobs` counts, and the metrics registry template a `scheduled-jobs-red-or-stale` metric.
- Jig declares its own scheduled workflow in `.config/scheduled-jobs.yaml`, and `bun run gates` fails a scheduled workflow that is not in it.

## [0.44.0] - 2026-10-17

The `changelog` skill: a repository turns change notes on with one section of its own configuration, and the release step and branch check read it.

### Added

- M2's [generated-file inventory](GLOSSARY.md): every derived file is
  declared once, with its outputs, its source, its regenerate command and
  its check, and one generic runner
  (`modules/M2-generated-artifact-freshness/reference/inventory/`) runs
  every declared check as the only CI step the practice needs, reporting
  every result and failing closed on an inventory it cannot read or a check
  that cannot start; each check runs in a process of its own with a
  deadline (`$JIG_COMMAND_TIMEOUT_SEC`, `lib/bounded-shell.ts`); a copyable
  inventory starter in M2's `templates/`.
- M3's catalog `generated:` block is the list of M2 inventory entries an
  area owns, which the runner reads straight from the catalog; Jig's own
  derived files are declared there and `bun run gates` runs their checks
  through the runner (`scripts/check-generated-files.ts`).
- Regeneration after merge through a pull request: the GitHub Actions
  skeleton `modules/M2-generated-artifact-freshness/templates/regenerate-after-merge.yml`
  (one pull request per generator on a fixed branch, merged by a person, no
  CI-skip marker on any commit, a credential of its own), with the
  steps for other providers in M2's `mappings.md`.
- Generator coverage (`reference/generator-coverage/`): the inputs a
  generator reads are the inputs that exist; and one-way derivation with
  structured artifacts compared as parsed data (`reference/compare-as-data/`).
- Numbers in prose: the constraint-versus-tally test in M2's README and in
  M0's `AGENTS-skeleton.md`; a facts registry checked exactly by
  `reference/prose-facts/check-registered-facts.ts` (each fact derived from
  globs or a command, every registered phrasing of a stated copy compared);
  and the advisory lint `reference/prose-facts/lint-derivable-counts.ts` over
  tallies nobody registered, with the `<!-- measured -->` escape.
- Audit criteria, each `since: next`: M2 `regeneration-after-merge-via-pull-request`,
  `generator-reaches-every-input`, `derivation-one-way-compared-as-data` and
  `numbers-in-prose-rule-stated`.
- `/jig:changelog` ([README](plugin/skills/changelog/README.md)): when a change needs a change note, how to write one a reader of the changelog can use, and `check.ts`, `status.ts` and `release.ts`, each printing the plugin version it ran as. It is on only in a repository whose own `.config/jig.yaml` sets `changelog.file`; elsewhere every command says `not configured` and writes nothing.
- The `changelog:` configuration section (`file`, `format`, `notes_dir`, `version`, `release_paths`, `note_paths`, `placeholders`, `after_version`, `unreleased`, `authors`, `tag_prefix`, `release.push`, `release.branch`), documented in [CONFIGURATION.md](plugin/CONFIGURATION.md#changelog) and listed in the audit's configuration schema. It is read from the repository's own file alone: a user file or a `JIG__CHANGELOG__*` variable that sets a field is refused, never merged. The audit refuses what the skill refuses: it resolves the section against the repository, so a changelog, format, version file or version key that is missing, or version files that disagree, are reported.
- The branch check holds a branch to the `changelog:` section its base holds (`git show <base>:.config/jig.yaml`), so a pull request cannot weaken its own check. A branch that edits the section is also checked against the section it proposes, and the check prints the change.
- Common Changelog beside Keep a Changelog: format detection, its change types, no Unreleased section, references to the pull request or commit and the authors taken from git alone, one notice per release, `**Breaking:**` entries listed first and tied to `release: major`, a link definition per version.
- Versions kept in JSON, TOML or YAML files at a key, in a plain `VERSION` file, or only in tags; derived from `package.json`, `pyproject.toml` and `Cargo.toml` when the repository names none. Only the value at the key changes, and the file is parsed again to confirm it.
- `after_version`, a command the release step runs after it moves the version, for files that repeat it. Inside a CI job (`CI`, `GITHUB_ACTIONS` or another service's marker set) it runs only when the job sets `JIG_AFTER_VERSION_IN_CI=1`. Its output goes to standard error, and after `JIG_AFTER_VERSION_TIMEOUT_SEC` seconds (1800 by default) it is stopped with every process it started.
- `changelog.unreleased: wait` for Keep a Changelog, and a first-release link that points at the version's own tag.
- A structural check of each note with `Bun.markdown` for the format's change types; a Bun without it fails with the version it needs (1.4.3).

### Changed

- M2's Strict criterion `artifact-inventory-generated-and-gated` now asks
  for the declared inventory and the one runner, so it can be met;
  `prose-facts-ci-checked` asks for the registry and its phrasings.
- M3's graph-validated criterion and reference follow the inventory's field
  names (`generated[].source`), and the catalog checker validates `generated:`
  entries with the runner's own validation.
- CONTRIBUTING's derived-files section points at the catalog as the one
  source instead of carrying its own table.
- The shared `lib/files.ts` lists only files present on disk (a tracked file
  deleted from the working tree no longer counts), with forward slashes on
  every platform, and blanks code with CommonMark's fence grammar, now shared
  with `check-referenced-paths.ts`.
- **Breaking:** `check.ts` and `release.ts` under `plugin/skills/changelog/scripts/` no longer take `--notes`, `--changelog`, `--version-file`, `--release-path` or `--stamp*`; they read the `changelog:` section of `.config/jig.yaml`. A repository that called them by hand moves those values into that section.
- Jig's own release step and changelog gate read the `changelog:` section of Jig's `.config/jig.yaml` instead of constants in `scripts/`.

## [0.43.0] - 2026-10-16

### Added

- Opt-in drive timing traces with child-process context and command
  durations. Enable them with `JIG_TRACE=1` or choose a file with
  `JIG_TRACE_FILE`; `reap-state.ts` removes trace days older than 14 days.

### Changed

- Share retry and polling policies across the runtime (a retry takes a
  required classifier and rethrows any error it does not name as transient
  at once), and release live resources in reverse acquisition order through
  one process-wide cleanup registry on normal completion, errors and
  termination signals.

## [0.42.0] - 2026-10-16

M15 Contracts and error handling, a practice module for the failures and interfaces that callers and stored data depend on.

### Added

- [M15 Contracts and error handling](modules/M15-contracts-errors/README.md):
  a failure keeps its cause and travels on one of three declared channels (a
  result type for an expected outcome, a typed domain error with a registered
  code across a module boundary, one defect primitive for a bug), callers
  branch on type or code and never on message text, errors reach callers
  through one boundary with a fixed response shape that sends no internal
  detail on a server-side failure, and telemetry is keyed on code and type.
  With a copyable error contract
  ([`templates/ERROR-HANDLING.md`](modules/M15-contracts-errors/templates/ERROR-HANDLING.md)),
  a detached-work helper and unhandled-rejection listener
  ([`reference/detached/`](modules/M15-contracts-errors/reference/detached)),
  and the lint rules below.
- The GritQL rules against swallowing a failure (a default-returning catch,
  discarded child error output, an unchecked parse cast) are now the module's
  reference lint rules
  ([`reference/lint-rules/`](modules/M15-contracts-errors/reference/lint-rules)),
  joined by two more: a thrown native error outside the typed family, and a
  branch on an error's message text. Jig runs all of them on its own code
  under the ratchet.
- One error-code registry as the single source of truth: every code declared
  once with its metadata, every other copy generated under M2's freshness
  triad, no code constructed elsewhere, and the registry and the code audited
  both ways. A neutral template registry
  ([`templates/error-codes.yaml`](modules/M15-contracts-errors/templates/error-codes.yaml))
  and two gates with fixtures and a self-test
  ([`reference/error-registry/`](modules/M15-contracts-errors/reference/error-registry)):
  no inline code outside the registry, with an allowlist by identity; orphans
  against a baseline by identity, and reverse orphans in hand-written
  documents.
- Migration discipline: a merged migration is never edited, renamed or
  deleted (held at merge time by a gate over the diff against the merge base,
  and at apply time by the runner's hash), the ledger and the files match one
  to one in strictly increasing order, a migration changes structure only
  with a data change's exception in an allowlist outside the file, and a
  migration's commit carries M1's review marker. A copyable contract
  ([`templates/MIGRATIONS.md`](modules/M15-contracts-errors/templates/MIGRATIONS.md)),
  the merge-time gate with a self-test over scratch repositories
  ([`reference/migration-immutability/`](modules/M15-contracts-errors/reference/migration-immutability)),
  and mappings per migration tool and database parser.
- Published interface surface: an operation is internal unless a named
  external consumer justifies publishing it, with the published and the
  internal contract documents generated from one source; every request input
  declares a bound, and the count of unbounded fields only falls; an
  operation declares every failure status its code can produce. A copyable
  policy ([`templates/INTERFACE-SURFACE.md`](modules/M15-contracts-errors/templates/INTERFACE-SURFACE.md))
  and two gates over the contract document with fixtures and a self-test
  ([`reference/interface-surface/`](modules/M15-contracts-errors/reference/interface-surface)):
  no internal operation in the published document, and the unbounded-input
  count held against the merge base or a ceiling.
- M15's criteria at Lite, Standard and Strict in the audit
  (`since: next`), the module's targets in the Team/Standard and
  Regulated/Strict profiles, its place in the survey map, and its scores in
  Jig's own record and the calibration record. Glossary entries for the
  module's terms: failure channel, result type, domain error, defect, error
  boundary, correlation id, detached work, error-code registry, orphan code,
  migration ledger, fix forward, structure-only migration, published
  interface, bounded input.
- The `review` skill's contract tier asks, for an operation a change adds to
  the published contract, who its external consumer is, that every input it
  declares carries a bound, and that its declared failure statuses cover what
  its handler and the error boundary can produce.
- A shared GritQL fixture harness (`lib/test-helpers/grit-fixtures.ts`) that
  runs a directory of rules against its `good`/`bad` fixtures, used by Jig's
  own rules and the module's.

### Changed

- M1's ratchet names a Biome plugin by its file rather than its path, so a
  rule moved to another directory under the same name keeps its strictness
  and is not reported as a loosening.
- M1's gate-authoring example and its commit-msg marker reference point at
  M15's migration discipline for the migration rules; M2's README points at
  M15 for the registry practice an error-code catalog is generated from.

## [0.41.0] - 2026-10-16

Jig now teaches keeping the areas that no gate covers under a known audit cadence.

### Added

- An audit catalog template in [M8](modules/M8-learning-loop/README.md#the-audit-catalog-areas-no-gate-covers): one row per drift-prone area with its owner, cadence, tooling, last-audited date and open work, where an area audited only by hand is tracked as a gap in tooling. [M4](modules/M4-docs-governance/README.md) links to it from its wiki-lint cadence, and the module's mappings say where the reminder for each cadence lives.
- An optional deep-review tracker template that versions the dimensions of a deep review and queues a re-review of every area last reviewed under an older version.
- The audit scores one new criterion, `M8/audit-catalog-maintained` (Standard), which a repository without such a catalog scores as absent, unless a gate fully covers every one of its areas (then the criterion is expected to be absent and counts as met); Jig's own record and the example audit carry it. The glossary defines audit catalog, drift-prone area and deep-review tracker.

## [0.40.0] - 2026-10-16

### Added

- `/jig:audit` scores a new Standard criterion for
  [M0](modules/M0-instruction-architecture/README.md),
  `model-pins-are-family-aliases`: every model an agent or skill pins is a
  family alias in its metadata (or, for a judgment pass inside a skill, in
  that skill's configuration), never a versioned model id (or, where the
  runtime has no aliases, the vendor's most general model name or one
  centrally mapped name), a CI check over that metadata enforces it, and any
  committed roster of assignments is generated and drift-checked. A
  repository whose agents and skills pin no model meets it.
- The [glossary](GLOSSARY.md) defines model tier, Judgment tier, decision
  layer, family alias, A/B baseline, cost per completed task and model roster.

### Changed

- M0's [model routing policy](modules/M0-instruction-architecture/reference/model-routing-policy.md)
  gains a narrow Judgment tier beside Strategic, Execution and Scout, admitted one decision layer at a time by an admission test that
  runs before the cost ladder, with containment against creep, a mandatory
  A/B baseline, a one-line downgrade and a compliance rule for scheduled
  sends. Moving a pin on cost grounds needs a measured cost per completed
  task in either direction; pins are family aliases, never version strings;
  and a roster, where kept, is generated from metadata and drift-checked.
  [mappings.md](modules/M0-instruction-architecture/mappings.md#model-tiers-per-vendor)
  gains the Judgment row, Claude Code's family-alias mechanics and dated
  observations on Judgment-tier data retention, usage credits and
  enablement.

## [0.39.0] - 2026-10-16

The fleet-health sensor now reports an epic census beside its stuck-epic signal.

M5 names the split between skeleton files, which hold the architecture's contracts and which agents treat as read-only, and tissue, which agents may change freely, and ships the gate that enforces it.

### Added

- `fleet-health.ts` reports read-only signals about started epics: `finished-but-open` (every child closed, the epic still open), `tail-blocked` (at least 80% delivered with one or two children open) and `orphan-risk` (no children, project, owner or repository label). None is commented on an epic, and each reminds that closing an epic requires an accepting acceptance verdict or a waiver. Configuration: `signals.tail_blocked.*` and `labels.repositories` in the [fleet-health file](plugin/CONFIGURATION.md#the-fleet-health-file); both are optional, so an existing file keeps loading.
- M5 ADR practice: a skeleton-file inventory template (`templates/skeleton.yaml`) and a reference gate (`reference/skeleton-gate/check-skeleton-adr.ts`, with fixtures built in its self-test). A change to a listed file merges only when it edits the inventory or a `Decision-Record: ADR-NNNN` trailer names a record that resolves to one file and has an approved or amended status that nothing superseded. The gate runs as a `commit-msg` hook and, over a pull request's range, as the CI authority; it fails closed on an inventory entry that matches no file (a renamed or deleted skeleton file), on a skeleton file renamed out of a listed directory, and on input it cannot read. It extends M1's commit-msg marker, and M5's mappings give the hook, CI and code-owner wiring per host.
- The M0 AGENTS template gains a "read before modifying" line for the skeleton inventory.
- Audit: the M5 criterion `skeleton-changes-need-recorded-authority` (Strict, mechanical), scored in Jig's own record and the calibration record. The glossary gains "Skeleton file / tissue".

### Changed

- The tracker port's `startedIssueActivity` now also returns each child's state and the epic's project, assignee and labels. A custom tracker adapter must supply them.
- A finished-but-open epic is no longer also reported as `stuck-epic`.

## [0.38.0] - 2026-10-16

M13 Pipeline economy is complete: the CI hold, caches, runner sizing, one
authoritative leg and measured cost join the module, with the reference
checks and criteria that score them; the github-actions skill reviews
concurrency keys, dispatch refs and expression injection; and gate output for
agents, classified retries and a gated pipeline index reach M12, M1 and M10.

### Added

- [M13](modules/M13-pipeline-economy/README.md) states the CI hold as
  a practice (core piece 7): a required check fails on every held head from
  the instant the label is applied, only the hold's own label transitions
  skip work, releasing the hold reruns every required check, and the driver
  certifies only results that started after the release. The
  [workflow-convention lint](modules/M13-pipeline-economy/reference/workflow-conventions/README.md)
  gains a `ci-hold-events` rule for the trigger types beside its guard and
  held-head rules; [M1's CI skeleton](modules/M1-gates-enforcement-ladder/templates/ci-pr-gates.yml)
  carries the wiring as an opt-in block; M7's review-round piece links the
  practice; criteria score it at Standard and Strict.
- M13 core piece 8, caches: complete keys (environment values included),
  one shared namespace where an empty credential fails the job, bounded
  retention with a hit rate reported each run, and a trust boundary where
  only trusted contexts write. The new
  [cache-mount-coverage](modules/M13-pipeline-economy/reference/cache-mount-coverage/README.md)
  check fails a container build whose dependency store is on a cache mount
  that a reading step does not carry or carries as a different cache, or
  that is pinned by a per-command flag, and stops on any shell spelling it
  does not read; the mappings cover the task runners, build tools and both CI
  providers; M11's registry template gains `ci-cache-hit-rate`; criteria
  score the piece's key, namespace, hit rate, retention, wiring and trust
  boundary.
- M13 core pieces 9 to 11: a job's runner class follows its measured work
  and a machine's parallelism is one bounded product; CI is the single
  authority for each check and every leg before it selects no more than CI
  does, with a costly extra leg an opt-in under reopen conditions; and cost
  is measured on a cadence, each decision recorded before and after with
  the threshold that reopens it. The
  [cost ledger template](modules/M13-pipeline-economy/templates/ci-cost-ledger.yaml)
  and the [cost-ledger check](modules/M13-pipeline-economy/reference/cost-ledger/README.md)
  carry it; M11's registry gains `ci-runner-minutes`,
  `ci-sandbox-minutes-share`, `ci-cost-per-change` and `ci-queue-wait`;
  criteria score the runner class, the one authority
  and the ledger.
- The [github-actions](plugin/skills/github-actions/SKILL.md) skill
  checks concurrency keys (the ref, the event and the dispatch inputs; one
  pending run per group survives; group names compare case-insensitively),
  which workflow file a dispatch or a `workflow_run` executes, queue time
  outside `timeout-minutes`, a workflow expression inside `run:` in favour
  of `env:`, the identity that writes a machine-advanced ref, and coverage
  as a scheduled trend; the glossary defines expression injection.
- [M12](modules/M12-parallel-agent-ergonomics/README.md) core piece 8,
  agent-facing gate output: a quiet mode condenses a green run and prints a
  red one in full, keeps the gate's own exit status, and ends each part
  with one named verdict line, where a missing line means did not run. The
  [quiet-run](modules/M12-parallel-agent-ergonomics/reference/quiet-run/README.md)
  wrapper carries it, spooling the output to temporary files and passing a
  cancellation on to the command; the mappings give the runners' flags and the
  command-rewriting hook's safety model; criteria score the named quiet
  invocation (Lite), the scripted quiet form and the verdict line, and apply
  to single-checkout repositories too, since only the module's worktree
  practices are expected-absent there. Jig's own `scripts/gates.ts` does not yet run in the
  quiet form (M12's Future).
- [M1](modules/M1-gates-enforcement-ladder/README.md) gate-authoring
  rule "classify before retrying": a step retries only an error its pattern
  list marks transient, aborts at once on any other with the original
  message, and the classifier is tested against recorded messages. The
  [retry-classified](modules/M1-gates-enforcement-ladder/reference/retry-classified/README.md)
  wrapper runs a command under that rule, with an optional permanent list
  that wins over a transient-looking line and a doubling delay, and answers
  for one message in its classify mode; the mappings place it per provider; a Strict criterion
  scores it.
- [M10's architecture template](modules/M10-environments-deploy/templates/CI-ARCHITECTURE.md)
  states that a page listing the pipelines is dropped, checked or generated
  by M2's ladder, never hand-kept; a Standard criterion scores it.
- Glossary entries for the CI hold's held head, cache namespace, expression
  injection, quiet mode, verdict line, error classifier and pipeline index.

### Changed

- [drive-pr](plugin/skills/drive-pr/README.md)'s CI-hold contract now
  requires the workflow to run on the hold label's own `labeled` event and
  to skip on no other label event.
- M13's placement piece and mappings carry the run-definition rule for a
  dispatch and a `workflow_run` on both providers.
- `plugin/CONFIGURATION.md`: `ci.hold_label` points at the M13 practice.

## [0.37.3] - 2026-10-16

### Fixed

- The decision sheet's browser tests no longer fail now and then on a busy machine. After a reload they counted the restored picks at once, before the sheet had shown them; they now wait, up to five seconds, for the first restored pick to appear.

## [0.37.2] - 2026-10-16

### Changed

- The skills list (the plugin README's table and the website's Skills page)
  is grouped into families (deliver a change, review a change,
  understand, decide and record, learn from the work, inspect and analyse),
  each in the order its skills are used: `do-item` before `drive-pr`,
  `reflect` before `review-reflections`.
- Every skill row has a "Works with" column saying what starts it, what it
  runs and what it hands over to, for example `drive-pr` with
  `resolve-review-comments` and `resolve-conflicts`. The Skills page
  and each skill's page show it.

## [0.37.1] - 2026-10-16

### Fixed

- Drive-pr's quota tests now exercise both acceptance and rejection of the legacy
  `EST5EDT` zone independently of the runtime's zone database, so local gates
  pass on runtimes that reject it. Unsupported reset zones continue to park the
  drive rather than guessing a reset time.

## [0.37.0] - 2026-10-16

M10's verified-pointer watchdog decides by cause, and the environment kit gains its hygiene rules: every created resource has a reaper, the promotion gap is read from git ancestry, and a check confirms an environment's currency before judging it; M12 gets per-worktree data namespaces with their reaper.

### Added

- M10 doctrine for [environment hygiene](modules/M10-environments-deploy/README.md#environment-hygiene): every resource the pipeline creates has an owner-keyed reaper that reads an expiry written at creation, reports by default, acts only on an explicit opt-in and refuses production; the promotion gap between two environments is computed from git ancestry, never kept by hand in tracker fields; and a scheduled check against an environment that is deliberately behind first confirms the environment's currency, with the floor derived from history, and drops the cell rather than skipping it. The [`CI-ARCHITECTURE.md`](modules/M10-environments-deploy/templates/CI-ARCHITECTURE.md) template carries the rules, and [mappings.md](modules/M10-environments-deploy/mappings.md#environment-hygiene) wires them per provider.
- [`reference/promotion-gap/`](modules/M10-environments-deploy/reference/promotion-gap) in M10: a report that takes two environment pointers (or a collected log), extracts work-item keys from commit subjects and trailers by a configurable pattern, refuses a pair that is not on one line, and offers a bound and a JSON form; its count is the `promotion-gap-items` metric in M11's [registry template](modules/M11-process-observability/templates/metrics-registry.yaml).
- [`reference/worktree-namespace/`](modules/M12-parallel-agent-ergonomics/reference/worktree-namespace) in M12: the data namespace a worktree derives from its identity, and the reaper's decision over one owner's namespaces (expired, orphaned, unlabelled, production refused). Every namespace name ends in a 64-bit digest of the raw identity, so identities that differ only in case or punctuation get their own; the reaper reads `git worktree list --porcelain` as its live census, refuses any record that is not complete porcelain, and refuses to run while any worktree is detached or two branches derive one name; the drop decides each name again under a per-name lock the create also takes, waited for within a bound, in a working directory of its own run, and stops on the first failure; where several clones create namespaces, each takes its own prefix so a reaper judges only what its census can see; and `--production` is required; M12's README, [`WORKTREE-ERGONOMICS.md`](modules/M12-parallel-agent-ergonomics/templates/WORKTREE-ERGONOMICS.md) template and [mappings](modules/M12-parallel-agent-ergonomics/mappings.md#per-worktree-data-namespaces) carry the rule and the per-database commands.
- Criteria `created-resources-have-reapers`, `promotion-gap-from-ancestry` and `environment-currency-checked` in M10, `worktree-namespaces-keyed-and-reaped` in M12, and `watchdog-decides-by-cause` in M10, each scored in Jig's own audit record and the calibration record.
- Glossary entries for reaper (symmetric teardown), promotion gap, environment currency, worktree namespace, code-bearing change, dropped trigger and back-merge.

### Changed

- M10's [verified-pointer watchdog](modules/M10-environments-deploy/reference/verified-pointer) decides why the pointer lags instead of judging a threshold: lag counts only code-bearing commits; a running or failed verification is fine; a success that left the pointer behind fails for a person and is never re-run; no conclusive run past a grace window is a dropped trigger, the one cause it heals by dispatching verification at the tip, up to a budget of dispatches at that tip (`--max-heal-attempts`, default 3, against the observed `HEAL_ATTEMPTS`) past which it fails as `heal-exhausted`; the grace window ages from when the forge recorded the oldest unverified code-bearing change reaching the branch; a run that has waited for a runner past a bound is cancelled and fails; a pointer that diverged from the integration branch fails and names a back-merge as the recovery. The threshold mode stays for a repository that collects no run state. Verification covers the whole range from the pointer to the tip, which the template, the example spine and the per-provider collectors now say, with M13's bound and supersede rules and its queue-stall check cross-linked.

## [0.36.0] - 2026-10-16

The plugin gains a home for the code its skills share, and a failing script
can now say why it failed.

### Added

- `plugin/shared/`, beside `skills/`, holds the code more than one skill
  uses. New there: type guards and `decodeJson()`, which names the input and
  the field that did not have the expected shape; `swallow()` and
  `errnoCode()` for errors; an injectable clock; and a logger that writes to
  standard error.
- `JIG_LOG` (`error`, `warn`, `info`, `debug`; default `warn`) and
  `JIG_LOG_FORMAT` (`text` or `json`) set what the scripts' diagnostics say
  ([configuration reference](plugin/CONFIGURATION.md#environment-variables)).
  Under `JIG_LOG=debug` a failing script also prints the stack of the
  failure and its causes; a failed `gh` call in `resolve-review-comments`
  adds the last 4,096 bytes of its error output, which a timed-out or
  oversized call now prints by default too.
- Each line of drive-pr's driver log starts with its time and a level, and
  the log moves to `drive-pr-<PR>.log.1` before it grows past 10 megabytes.

### Changed

- **Breaking** for repository code that imports one of the plugin's shared
  modules from the installed copy: `cli.ts`, `proc.ts`, `consumer.ts`,
  `config-layers.ts`, `yaml.ts`, `gh-conditional.ts`, `tracker-labels.ts` and
  the vendored YAML parser moved from `skills/resolve-review-comments/scripts/lib/`
  to `shared/`, beside `skills/`. Import them from there. Scripts run by
  path, such as `jig-config.ts`, have not moved.
- **Breaking** for a skills folder copied by hand (a container image's
  `/etc/codex/skills/`, or `~/.claude/skills/` for a tool without plugin
  support): the skills' scripts now import from `shared/`, so copy
  `plugin/shared/` into a `shared/` folder beside the skills folder as well
  ([where it works](plugin/README.md#where-it-works)). A plugin install
  needs nothing.

## [0.35.2] - 2026-10-16

### Changed

- The plugin's code comments and tests state each rule directly instead of
  pointing at an unnamed earlier change, and the tests no longer carry the
  placeholder issue keys a mechanical scrub left behind. No behaviour
  changes.
- The origin-reference gate (`scripts/check-no-tracker-refs.ts`) reads the
  organization's name and tracker team key from the repository's own
  `.config/jig.yaml` (`review.repo_slug` and `issue_tracker.team`), so its
  pattern file spells out neither. A pattern that names a value the
  configuration does not supply makes the gate fail rather than pass. The
  gate also catches a tracker key folded into a name (`eng1234-main`,
  `PRE_ENG_1234_ACCOUNT` for a team `ENG`).

## [0.35.1] - 2026-10-16

### Changed

- Ship the change-note release and branch-check scripts inside the plugin, so they run from its installed cache with the same behavior.

## [0.35.0] - 2026-10-16

Merges that wait for one release run now ship together, change notes are
read by a Markdown parser, and the branch-protection audit combines every
rule that applies to `main`.

### Changed

- The release step releases every waiting change note as one version: the
  largest bump any of them asks for, with all of their notes. A run releases
  the tree it checked out, which already holds the code of every merge that
  landed before it started, so a version numbered and described for the
  earliest merge alone could ship a later breaking change under a patch
  number. [ADR-0002](docs/adr/ADR-0002-the-plugin-is-its-directory.md) and
  [ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md) are
  amended; `.github/workflows/release.yml` runs the step once.
- Change notes are parsed with Bun's Markdown parser, and a note may hold only
  headings, list items, paragraphs, inline links, code spans and emphasis. A
  code block, raw HTML, quote, table, image or task list is refused wherever
  it sits, not only where a hand-written check expected it. An email address
  is written as `<mailto:…>`, since the parser cannot tell a bare one from a
  relative link the release step would move.
- `scripts/check-branch-protection.ts` reads every page of the rules that
  apply to the branch and combines them with classic protection, as GitHub
  does: a required check or a thread-resolution rule counts whichever
  ruleset holds it. It reports each ruleset's bypass actors with their mode
  instead of one administrator-enforcement flag, and says `unknown` where
  GitHub omits the list. Offline input lists bypass actors under
  `rulesets[]`, and a rule without its ruleset's id or a ruleset with an
  unknown enforcement mode is refused rather than counted as active.
- `/followup` judges whether a merge's release ran by that merge's own notes
  and release run, renamed and edited notes included, so a note a later merge
  added no longer reads as a failed release.

### Removed

- **Breaking**: `release.ts` in
  [change-note scripts](plugin/skills/changelog/scripts/README.md)
  no longer has `--per-merge`, and its `--json` output no longer has
  `remaining`. A caller that looped until none remained runs it once.

### Fixed

- A change note no longer fails the gate for a code span of three backticks on
  a line of its own, or for `]:` inside a link's title. A note no longer
  passes the gate with a comment opener in a list item that follows an item
  holding a lone pair of backticks, or with raw HTML behind two backslashes.
  Whether text sits in a list item, and which links the release step
  rewrites, is checked against the parser, and a declaration or footnote
  definition is refused only where a renderer would read one, not inside a
  code span. The release step writes a note's links only when the parser
  reads the rewritten text as the original with each relative link moved.
- The release step refuses to write several notes from a shallow clone, whose
  history cannot tell the order they merged in.

## [0.34.0] - 2026-10-15

### Fixed

- Reflection no longer attaches a finding to another owner's class issue. The
  `pattern:<class>` label is shared by every repository filing into the same
  tracker team, so two repositories reviewing the same class used to land on the
  first one's issue. The `plan` of `/jig:reflect` and `/jig:review-reflections`
  now carries an `owner_marker` (`Jig owner: <owner>`, the owner
  percent-encoded): the issue filed for a
  class must carry it as a line of its own in the description, and the lookup
  attaches only to open issues that carry the asking owner's marker. A class
  issue filed before this change has no marker and is not attached to: the next
  escalation files a new one. The tracker port's `labelledIssues` can now return
  descriptions, and refuses an issue whose requested description is missing or
  neither a string nor an explicit null, rather than reading it as unmarked; an
  explicit null is an empty description and so carries no marker.

## [0.33.1] - 2026-10-15

### Fixed

- The drive-pr test that checks `RunHandle.stop()` empties the process group
  counts a zombie as gone, as `stop()` itself does. It reads the group from
  `/proc` where that answers and from `ps` otherwise, so on a host whose
  PID 1 reaps orphans late, a killed descendant still holding its
  process-table slot after `stop()` returned no longer fails the test.

## [0.33.0] - 2026-10-15

### Added

- `drive.max_rounds` sets a repository's default round budget for `drive-pr`
  (default `10`, as before). `--max-rounds` still overrides it for one run.
  Jig's own configuration sets it to 30.

### Changed

- Integer settings accept only whole numbers that can be represented exactly
  (up to 2⁵³ − 1). This applies to `drive.max_rounds`, `--max-rounds`,
  `pull_requests.size_budget`, `pull_requests.max_stack_depth`,
  `pull_requests.mark_ready`, and the audit's configuration check. A larger
  value used to be read as a rounded number and is now refused.
  **Breaking** for a `.config/jig.yaml` that sets one of these
  `pull_requests` values above 2⁵³ − 1: `drive-pr` reads the whole policy
  when it starts and stops with exit 1, and `do-item`'s pull-request plan
  refuses it too. Before upgrading, lower the value to 9007199254740991 or
  less, or delete it to use the default.

## [0.32.1] - 2026-10-15

Prose fixes to the PR review loop's skills. No configuration changes and no
script changes.

### Changed

- The triage rubric's guardrail on human-decided text also covers a fix that
  adds or changes a normative rule inside such a span while leaving the decided
  value as recorded. An unattended loop that accepted such additions one
  finding at a time extended a decision over several rounds until one addition
  contradicted the recorded amendment. A finding whose fix does this is never
  an ordinary accept: it is parked or escalated, or only wording that leaves
  the rule unchanged is accepted. The review arbiter's `fix-now` restriction
  says the same.
- `/jig:drive-pr` and `/jig:resolve-review-comments` say that `--tier` is the
  finding's rank in the rubric's priorities, taken from the kind of file the
  finding sits on and not from the PR's overall kind. The
  `resolve-review-comments` README states the same rule for human readers.
- `/jig:resolve-review-comments`' pre-reply checks include that each behaviour
  a reply asserts is in the staged diff, and that a temporal claim is tested
  after the boundary it names.
- `/jig:drive-pr` states that a drive likely to outlast the harness's
  background ceiling must start outside the harness, because the harness
  stops the command's whole process group at the ceiling.
- `/jig:drive-pr` tells the agent to close each reply-template heredoc on its
  own delimiter when batching calls (a mismatch posts the next command to the
  PR as the body), to stop and report when the worktree's branch is not the
  PR's head branch instead of renaming or checking out branches, to run each
  emitted plan check as its own command (a `set -e` script skips the checks
  after a failed non-last member of an `&&` list), and to re-read an
  inherited held thread reply against its thread before treating it as settled.
  That re-read comes before `finish-round.ts`, which drains every hold, and a
  mismatch is dispatched through `triage-thread.ts` after the fresh reply;
  `--cleanup-only` stays reserved for a human thread left open. An inherited
  summary-finding hold, which has no posted reply, has its held reason re-read
  against the finding before `finish-round.ts` too. On a mismatch the stale
  hold is released first, because parking leaves it in the held batch and the
  drain would post it, then re-held with the correct reason or parked.
- `/jig:drive-pr` names a separate terminal pane or a new session for a drive
  started outside the harness, because `nohup` alone leaves the command in the
  harness's process group.
- The glossary defines a human-decided span and its normative rules.

## [0.32.0] - 2026-10-15

### Changed

- M13's job timeouts are generous and capped. Every job has a timeout of about
  two to three times its slowest healthy run, because its work is to stop a
  hang, not to police a slow day; the workflow-convention lint's `job-timeout`
  rule now also fails a job above 60 minutes (a job that cannot be sharded
  carries a reasoned exception), where it accepted anything below the
  provider's six-hour default. The module, the copyable pipeline-economy page
  and the M1 workflow skeleton say the same.
- M14 enforces a tight tier budget on the suite's own command or step; the
  job timeout around it is M13's generous backstop and enforces a budget
  alone only when the budget is that loose.
- **Breaking** for a repository audited at Strict on M13: `/jig:audit` adds
  `M13/job-timeout-ceiling-linted`, which requires the CI-configuration lint
  to fail a job timeout written as a number above an hour unless a reasoned
  exception covers that job. A lint that accepts any value below the
  provider's default does not meet it; the comparison with an earlier audit
  reports it as added by Jig, not as a regression. To meet it, enforce the
  ceiling in the lint (M13's reference lint does) and register a reasoned
  exception for each job that cannot be sharded below an hour.
- `/jig:audit`: `M14/tier-budgets-enforced` observes that the bound
  enforcing a declared tier budget is no looser than it; a job timeout well
  above the budget is a backstop, not its enforcement.

## [0.31.1] - 2026-10-15

### Changed

- The plugin's update guide says a merge that changes `plugin/` is released
  as a new version by the release step on `main`, from the pull request's
  change note, instead of the pull request bumping the version itself.

## [0.31.0] - 2026-10-15

Pull requests stop conflicting over the changelog and the version: each adds
a change note, and the release is written after the merge.

### Added

- Change notes, [M12](modules/M12-parallel-agent-ergonomics/README.md)'s
  new core piece: a pull request records its changelog entry and the release
  it needs in a file of its own instead of editing the changelog and the
  version that every pull request edits, so merging one no longer puts the
  others in conflict. The portable form is
  [change-note scripts](plugin/skills/changelog/scripts/README.md):
  `release.ts` writes the notes into a Keep a Changelog file after the merge
  (Unreleased for a note that asks for no release, the next version's
  section otherwise), moves the version files to the largest bump asked for,
  moves the comparison links and fills in a placeholder for the version,
  with `--per-merge` one merge at a time; `check.ts` fails a note it could not read, a branch that edits what the
  release step writes, and a change to a released path without a note that
  asks for a release. M12's mappings compare Changesets, towncrier, scriv and
  changie, and say why a union merge driver or a changelog generated from
  commits is not the same.
- `/jig:audit` scores two new M12 criteria:
  `M12/change-records-one-file-per-change` (Lite) and
  `M12/change-records-assembled-after-merge` (Standard). Jig's record scores
  both absent at its audited commit, which predates them.
- [ADR-0004](docs/adr/ADR-0004-change-notes-released-after-the-merge.md):
  a pull request adds a change note, and the release is written after the
  merge. ADR-0002 is amended to match.

### Changed

- Jig's own pull requests add a change note under
  [changes/](changes/README.md) instead of editing CHANGELOG.md or the plugin
  manifests. After every merge, `.github/workflows/release.yml` runs
  `scripts/release.ts` on main, one run at a time and one merge at a time: it
  writes the notes into CHANGELOG.md, and when a note asks for a release it
  moves both manifests, commits and tags `v<version>`, so each merge that
  changes `plugin/` is still a version of its own. The workflow pushes as the
  `jig-release` GitHub App, the one actor main's ruleset lets push past the
  pull-request and check rules, with a token minted per run from a key only
  main's `release` environment holds. `bun run gates` holds branches to it
  (`scripts/check-changelog.ts`).
- A criterion's or a configuration field's `since:` may be `next` until its
  release: the audit reads it as newer than any released version, and Jig's
  release step replaces it with the version it releases.
- `/followup` checks that the release workflow wrote the merge's notes before
  it checks the tags, and `/website-update` records a site change as a change
  note.
- `main`'s rules (a pull request with `gates` green and its threads
  resolved, no force push, no deletion) move from branch protection to a
  repository ruleset, the only form that can let the release App past them;
  repository administrators keep their bypass. `scripts/check-branch-protection.ts`
  reads a ruleset as well as branch protection and lists its bypass actors
  ([ADR-0003](docs/adr/ADR-0003-a-person-merges.md) is amended to match).

## [0.30.0] - 2026-10-15

### Added

- The [Notion store](plugin/skills/reflect/README.md#notion-store) for
  session reflection (`reflection.store: notion`): reflections in a Notion
  database people browse, filter and sort, from two settings, the
  integration's secret in `NOTION_TOKEN` and `reflection.notion.database`.
  `notion-store.ts init --parent <page>` creates the database with its
  properties and views and prints the setting. Each change gets one page
  (its issue key, else its branch, per repository), where every reflection
  adds a section with the session and its findings as readable text, and a
  decision adds a review note under its finding. Each event is kept on the
  page as a JSON code block in a collapsed toggle, which is all `list`
  reads; the page properties (Status, Severity, Classes, Repository and the
  rest) are recomputed from the events after every write, and
  `notion-store.ts repair` recomputes them after a failed write. A Status a
  person changed by hand is kept, and `diagnose` reports it until a decision
  agrees. `list` caches pages that have not changed since the last read, and
  requests keep to Notion's rate limit. The store passes the conformance
  suite against a local fake of the Notion API; a run against Notion itself
  is an opt-in test (`notion-live.test.ts`).
- `store-contract.ts`'s `runConformance` and the store client's `runStore`
  take the environment the store command runs in.

### Changed

- [design/reflection.md](design/reflection.md) now describes only the future
  Jira store; the Notion store is documented in the reflect skill's README,
  and roadmap item 7 holds only its run against Notion itself.

## [0.29.0] - 2026-10-15

M13's workflow conventions are checked by a gate instead of left to prose.

### Added

- [M13's workflow-convention lint](modules/M13-pipeline-economy/reference/workflow-conventions/README.md),
  the reference gate behind M13's Strict level. It reads the parsed GitHub
  Actions workflows and composite actions and fails a job without a timeout
  below the provider's default, a pull-request workflow without a cancelling
  concurrency group, a path filter on a workflow holding a required check, a
  required aggregator not on exactly `!cancelled()`, a heavy job without
  the CI hold's guard or a hold without a reachable sentinel that fails a
  required check, a
  heavy suite with a per-change trigger, differing environments across jobs
  that share a cache, a `uses:` not pinned to a commit SHA (or an image to a
  digest), push and pull-request path filters that differ or sit on only one
  of the two, and trigger paths
  that are not whole areas of the change-area catalog. Required checks come
  from `ci.required_checks`, or are derived as the jobs that need every
  other job of their workflow; heavy suites and cache groups are declared
  in its own configuration. Every
  exception carries a reason, one that suppresses nothing fails the lint, and
  input it cannot parse or that is malformed (a repeated key, an empty
  `jobs:`, an action without `runs:` included) exits 2. Whether GitHub
  accepts a value, such as a cron expression or a Node runtime, stays
  GitHub's check and a workflow linter's. Jig's workflows
  pass it in `bun run gates`, with `nightly.yml` declared heavy and no
  exception.
- `lib/workflows.ts`: the one reader of workflow files, shared by M7's
  PR-target safety lint and the workflow-convention lint.

### Changed

- `/jig:audit`: `M13/workflow-conventions-linted` now requires the lint to
  fail closed on a file it cannot parse, to accept only reasoned exceptions,
  and to fail on one that suppresses nothing; it names the cancelling
  pull-request concurrency group among the conventions instead of a
  concurrency key that drops runs, which a lint cannot judge. Jig's record
  keeps its scores; the next audit re-scores it, with this change targeting
  `M13/workflow-conventions-linted` and
  `M13/no-required-pipeline-path-filtered`.
- `/jig:github-actions` names a workflow-convention lint among the checks a
  repository may already run.

## [0.28.1] - 2026-10-15

### Fixed

- The audit sheet keeps the reader's place when Back or Forward comes while
  the smooth scroll of a link just followed is still running: the page no
  longer keeps part of that scroll and ends a few pixels (up to a few
  dozen) from where the entry was left. The browser check for a position
  scrolled to just before Back, which failed about one run in five, now
  waits for that smooth scroll to end before it scrolls, and a second check
  covers following a link and going Back at once. The corrected jump never
  overrides a later move: following another link before it is made, or
  scrolling on purpose, drops it. Only a jump made before the input is
  dropped: Escape leaving the guide keeps the way back it makes itself.

## [0.28.0] - 2026-10-15

### Added

- Session reflection, as two skills with a pluggable store.
  [`/jig:reflect`](plugin/skills/reflect/README.md) records what a session
  learned about the repository's scaffolding: findings are captured in a
  per-worktree journal as they happen (`journal.ts note`), and at a natural
  end the skill merges duplicates, names each finding's class, escalates a
  class that recurs `reflection.escalate_after` times to one tracker issue
  labelled `pattern:<class>`, and contributes the rest to a store every
  repository on the machine (or in the team) shares.
  [`/jig:review-reflections`](plugin/skills/review-reflections/README.md)
  reads the findings the repository it runs in would fix (in Jig, every
  finding about Jig's skills from every repository), reconciles approved
  fixes with what merged, groups what recurred, proposes a change per group,
  and records each decision once a person approves. The records are an
  append-only log of findings and decisions, each with the session that
  wrote it (Jig version, skills, harness, model, and which of those the agent
  stated), and a finding's status and a class's recurrence are computed from
  it. A store is any command that answers the store contract (`check`,
  `append`, `list`, `diagnose`); `store-contract.ts` is its conformance
  suite, and the plugin ships a filesystem store (a folder of JSONL files,
  one per write, so synced or shared folders merge without conflicts).
- The `reflection` configuration section
  ([CONFIGURATION.md](plugin/CONFIGURATION.md#reflection)): its presence in
  any layer turns reflection on, normally in `~/.jig/jig.yaml`.
- M8's invariant now says reflection records are append-only, carry an id,
  and have their state computed; its mappings list the reflection stores.
  M12's worktree-remove hook parks a worktree's unsent findings for the next
  reflection, and refuses the removal when it cannot.

- The plugin's requirements name git 2.36 as the minimum, the first version
  with both options the scripts use: `--path-format` and
  `git worktree list -z`.

### Changed

- **Breaking:** `/jig:drive-pr`'s `reflectDue` and `$DRIVE_PR_REFLECT_DUE`,
  and `/jig:resolve-review-comments`' wind-down prompt after a long review,
  fire only when reflection is on, and ask for `/jig:reflect` rather than a
  repository's own `/reflect`. The wind-down also notes the round count in
  the reflection journal. A repository that relied on that nudge to run its
  own `/reflect` stops being nudged until a configuration layer has a
  `reflection` section: add one (`reflection: {}` uses the defaults) to keep
  it.
- The Linear tracker's requests can be cancelled. `labelledIssues` and
  `postComment` take an `AbortSignal`; a cancelled signal ends the request in
  flight and starts no further page. The `linear` command-line client now
  runs without blocking, so a caller's timer fires while it runs, and the
  client is stopped when the signal is cancelled or the calling process is
  terminated.

## [0.27.1] - 2026-10-15

What can be adapted in Jig, and how, in one place. No behaviour changes.

### Added

- [plugin/EXTENDING.md](plugin/EXTENDING.md), and its page on the site
  (`/plugin/extending/`): the ways a repository adapts Jig (a value, a
  command of its own, an implementation behind an interface, a row in a
  module's mappings); the commands a repository supplies, with their
  contracts; the tracker interface and how to add an adapter, with what
  still assumes Linear; reflection stores; AI reviewers; what depends on
  GitHub as the forge and on GitHub Actions as the CI system; the agent
  tools; the launcher's providers; which parts run on which operating
  system; and how an extension is contributed. Each limit names the roadmap
  item that would lift it.
- The roadmap's later work gains a forge interface, a CI provider for
  `fix-ci`'s log download, and Windows support for `drive-pr` and `do-item`;
  item 12 names the operations the tracker interface needs before a second
  adapter works end to end, and item 10 the fields named after Linear.

### Changed

- The plugin's [requirements](plugin/README.md#requirements) give minimum
  versions: git 2.36, the GitHub command line 2.48, Claude Code 2.1.285 for
  a drive's long background commands, and say that `do-item` is not tested
  on Windows.
- [Where it works](plugin/README.md#where-it-works): a tool without plugin
  support takes every skill folder side by side, since skills import
  scripts from their siblings.


## [0.27.0] - 2026-10-14

A new module, [M14 Testing strategy](modules/M14-testing-strategy/README.md),
and the audit criteria that score it. Nothing a consumer has configured stops
working; a re-audit reports the new criteria as added since the prior audit.

### Added

- [M14 Testing strategy](modules/M14-testing-strategy/README.md): test tiers
  with a trigger and a time budget, the full end-to-end sweep kept off the
  per-change path by a check, honest test doubles proven by a mutation check,
  an injected clock with a lint rule, polling with a deadline instead of
  fixed sleeps, isolation predicates tested against the real engine, typed
  test-data builders, type-checked tests, tests with every change, tests kept
  off the developer's real state, and coverage as a scheduled trend rather
  than a per-file gate. It ships a testing-strategy template, a
  tests-with-changes gate (base ref, source globs, test-path templates and an
  exemptions file as arguments) and a polling helper, each with a self-test,
  and per-ecosystem mappings for TypeScript, Python, Go, the JVM and .NET.
- AGENTS.md § Rules for every change states Jig's own testing rules: tests are
  type-checked, a test that needs another home directory, working directory
  or environment spawns a subprocess, waits poll with a deadline, and a new
  test is seen to fail first; M14 has the rest.
- `/jig:audit` scores M14's criteria (`since: 0.27.0`); its
  automation survey asks about tiers, budgets and the other testing rules.
  Team/Standard targets M14 Lite and Regulated/Strict M14 Standard; M14 comes
  after M7 in the adoption order.

### Changed

- `score.ts --check` checks the modules listed in `MODULE_IDS` rather than a
  contiguous `M0`…`M<n>` range, so a planned module number can stay open
  while that module is written.
- The execa calibration record scores M14's criteria against the same
  commit, so the website's audit example renders a complete record.
- M1 lists M14's `fixed-delay:` token and tests-with-changes exemptions file
  as suppressions for its registry; M10 tells its test-data factory apart
  from M14's typed builders.

## [0.26.0] - 2026-10-14

### Added

- M3 catalog rules for seeds versus dependency closure, agent gate depth,
  generated-output coupling, externally corroborated code-bearing anchors,
  and an independent catalog self-check trigger. The auditor's M3 criteria
  now cover these facts; shortcut-only criteria use `expected-absent` where
  the repository has no shortcut.
- A brownfield coverage-gate adoption pattern with frozen exceptions,
  partial-coverage pins and a live owner, also shown on the site's adoption
  page.

## [0.25.0] - 2026-10-14

A new practice module, M13 Pipeline economy: spend CI only where it changes
a merge decision, and never let a saving turn a failure into a pass.

### Added

- [M13 Pipeline economy](modules/M13-pipeline-economy/README.md): six
  sub-invariants (honest signal first, select, supersede, bound, order and
  parallelize, place), their GitHub Actions and GitLab CI mappings, a
  copyable policy page with the placement table, and a queue-stall watchdog
  (a reference check with its self-test and a scheduled workflow), because
  job timeouts do not count time spent waiting for a runner.
- `/jig:audit` scores M13's nine criteria (Lite: superseded pull-request
  runs cancelled, a timeout on every job, no required pipeline filtered by
  paths at its trigger; Standard: a catalog resolver drives selection, one
  aggregated required check, slow suites nothing waits for on a schedule;
  Strict: the conventions linted, CI cost measured, a queue-stall watchdog).
  Team/Standard and Regulated/Strict aim for M13 Lite, so a re-audit reports
  M13's criteria as added by Jig.

### Changed

- The execa calibration record scores M13's criteria against the same
  commit, so the audit's tests read a complete record.
- `/jig:github-actions`' performance checks name M13 as the practice they
  apply, and collect coverage on a schedule unless a coverage threshold
  gates the merge.
- M10's CI-ARCHITECTURE template links to M13's placement table instead of
  carrying its own copy; M1, M3, M7, M10 and M11 link to M13 where they
  touch it.

## [0.24.0] - 2026-10-14

The plugin reads the change-area catalog through one reader.

### Added

- `drive-pr/scripts/lib/change-areas-catalog.ts` is the plugin's one reader
  of the consumer's change-area catalog (`drive.change_areas_catalog`). It
  matches a path to the areas whose own `paths` (and `generated[].source`)
  match it, and returns each area's `tracker.labels` (alone, and joined to
  the area's own `labels`) and `tracker.flags`, reading `linear.labels` and
  `linear.flags` as the older spelling. It is step 3 of the `work-batch`
  build order (`design/work-batch.md`): the batching
  skill will read area flags through it.

### Changed

- `fleet-health`, `verification-fit.ts`, `determine_agent.ts` and
  `resolve-conflicts` use that reader and its one path-glob matcher instead
  of their own. `resolve_conflicts.generated` globs now also understand
  `{a,b}` and `[...]`, as catalog globs always did; `[!...]` and `[^...]`
  both negate a class, and a `]` first in a class is one of its members. A
  `[...]` class no longer matches `/`, so it stays within one path segment
  as `*` and `?` do, and `**` now also matches a path whose name contains a
  newline.
- **Breaking** for a catalog with a malformed area (for example `paths:`
  that is not a list of strings, or a glob such as `src/{a,b` that compiles
  to no pattern): `verification-fit.ts` now stops on it with the field at
  fault, and `determine_agent.ts` routes by labels alone and prints
  `Catalog unavailable, routing by labels only: <reason>` on stderr.
  `resolve-conflicts` refuses such a glob in `resolve_conflicts.generated`
  with exit 2. Fix the field the message names.
- **Breaking** for the fleet-health sensor, which already refused a catalog
  whose `paths`, `generated` or `labels` were malformed: it now also refuses
  one whose `tracker.flags` or `linear.flags` is not a list of strings, and
  compiles every glob when it loads the catalog rather than only the globs a
  path reaches. A catalog it refuses leaves merged PRs unclassified, so no PR
  counts as product progress and the delivery-system share is not measured.

## [0.23.0] - 2026-10-14

### Added

- M4's stale `last_updated` gate
  ([reference/stale-last-updated/](plugin/skills/docs/scripts/stale-last-updated/README.md)):
  a diff that changes a document's body must advance `last_updated`, or leave
  it at today's UTC date. It runs over a CI diff range (old side at the merge
  base for `A...B`) or the staged changes in a pre-commit hook, skips a file
  a merge carries unchanged from one side, and prints a `SKIP` note in CI when
  no range is given. It compares the two sides' bodies and their dates as the
  shared frontmatter reader parses them, never a patch. A renamed document is
  compared with its old path and only an added one is exempt. Frontmatter
  removed, left unclosed or unreadable on the new side fails, so does a
  document that is not a regular file on both sides (replaced by a symlink),
  and only a calendar date counts as a bump. Two cases have no date to hold:
  a document with no frontmatter on either side passes, and an old side the
  reader rejects has no date, so the commit that corrects it passes on any
  calendar date. A side it cannot read, an unresolvable, one-sided or doubled
  range (in every mode), `--staged` with `--range=`, a named path outside the
  repository, or an unknown option exits 2. A body line starting
  `last_updated:` or a comment added to the date is not a bump.
- Sticky UTC stamping for generators
  ([reference/stamp/](plugin/skills/docs/scripts/stamp/README.md)):
  a generator writing into the docs tree advances `last_updated` only when its
  output changed, so it neither breaks the stale gate nor churns dates. It
  reads the date through the shared reader and refuses frontmatter that
  never closes or that reader reports an error in, with or without a
  `last_updated` line, or a `last_updated` whose value continues past its key
  line, rather than stamping it half-replaced.
- M4's index generator writes an orphan report, `.orphans.md`, beside
  `INDEX.md`: the documents no other document lists under `related:`. It is a
  warning, never a failure; `--check` fails when either file is stale, and
  the report's date is sticky so the check gives the same answer on any day.
  A `related:` entry starting with `/` resolves from the repository root,
  report links resolve from the report's own directory, and the report's
  frontmatter values can be set through `ORPHANS_*` variables.
- Path-scoped frontmatter rules: `path_rules:` in the schema adds required
  fields, narrowed values and forbidden body text (outside code fences) for
  the documents under a path prefix. A rule that cannot be evaluated, or
  whose prefix matches no document in the tree, fails the check. The schema
  template carries neutral examples, commented out for adopters to adapt.
- M4's adoption steps say to bring existing docs into line with a codemod
  (survey, plan, then apply, one commit per mapping family, singletons to a
  triage list) before tightening a validator.
- `/jig:audit` scores new M4 criteria: `frontmatter-subset-declared`,
  `generators-stamp-sticky-utc`, `orphan-report-generated` and
  `path-rules-enforce-subtree-vocabulary` (expected-absent where no subtree
  needs rules of its own). `stale-doc-gate` names what its check must
  observe.
- The glossary defines *path-scoped rule*, *orphan document*, *sticky
  stamping* and *codemod*.

### Changed

- M4's frontmatter reader reads an explicit YAML subset and reports each
  construct outside it (tabs in indentation, anchors, tags, explicit or
  quoted keys, flow mappings, nested mappings, multi-line plain values,
  duplicate keys, unterminated quotes, values starting with a character YAML
  reserves, escapes YAML does not define in a double-quoted value, characters YAML
  does not allow such as control characters) as a violation with its line,
  instead of guessing. Whitespace is YAML's (space and tab, so U+00A0 is
  content) and a carriage return on its own ends a line, in every M4 script
  that reads a document: the stale gate, sticky stamping and the scar lint
  find the same frontmatter and lines the reader does. Block scalars keep YAML's indentation, folding and
  chomping. The self-test checks block scalars and one-line values (plain,
  quoted, in a list) against a YAML parser over every combination of a set of
  line shapes and characters. Trailing comments are cut
  quote-aware, `null`, `~` and blank
  values count as absent for a required field, and `tags` may be a block
  sequence as well as `[a, b]`. The subset is listed in the checker's
  README and the `WIKI-SCHEMA.md` template. **Breaking** for docs using a
  construct outside the subset: rewrite it inside the subset (the README
  lists both sides).
- M4's frontmatter checker parses the whole schema with js-yaml from
  `lib/vendor/` and reads every section from the result, so any YAML spelling
  counts (`required: [title]` included) and a section of the wrong shape fails
  the check instead of dropping its checks. **Breaking** for a copy of
  `reference/` without Jig's `lib/vendor/` beside the `modules/` folder that
  holds it (Jig's own layout): the checker exits 2 there; vendor `lib/` or run
  it from a pinned Jig checkout. `last_updated` and `decision_date` must be
  calendar dates, not only `YYYY-MM-DD` in shape. A section set to `null`
  is a schema error, not an omitted one, and a schema that cannot be read
  exits 2. The generated `INDEX.md`, which has no frontmatter, is left out:
  the file at the generator's index path (`$OUT`, else `INDEX.md` in
  `$DOCS_DIR`) that opens with its marker; the marker exempts nothing at any
  other path. A schema section
  must be a mapping where one is expected: a date
  or binary value is an error. `NEW_DOCS` lists one path per line, and an
  entry naming no checked file fails the check. **Breaking** for a
  space-separated `NEW_DOCS` of more than one file: put one path per line.
- M4's CI recipes ([mappings.md](modules/M4-docs-governance/mappings.md))
  pass the base branch and file names as data, never into the shell program;
  check renamed documents at their new path; check every document when the
  schema changes; select their own work instead of filtering the GitHub
  trigger, so the check reports on every pull request; and name the scripts
  under `<m4>`, a Jig checkout or a copy that keeps Jig's layout. File lists
  come from `git diff -z` through a file, so names with spaces or non-ASCII
  characters survive and a failing `git diff` stops the step; the pathspec
  `'docs/*.md'` covers documents directly under `docs/`, which
  `'docs/**/*.md'` misses; and a vendored checker's paths (`VENDORED`) feed
  both the work selector and the whole-tree comparison.
- M4's index generator and scar lint refuse a document whose frontmatter is
  present but outside the subset (exit 2) rather than reading part of it. The
  index leaves out only the generated index and report (a nested `INDEX.md`
  is a document), writes each title and description as one table cell,
  rejects an unknown argument, and refuses `OUT` and `ORPHANS` naming one
  file. An ADR's `decision_date` needs a value; only `supersedes` and
  `superseded_by` may be `~`, and a blank one is missing.
- M4's scar lint reports a named file it did not scan (not `status:
  approved`): `NOT SCANNED` when none of the named files is promoted, and a
  `NOTE` listing the skipped files beside `OK` or the scar report. A run over
  the whole tree still prints plain `OK`. `/jig:descar` says so.

## [0.22.0] - 2026-10-14

M0 states that instructions must reach each runtime, and that what every
session loads is a budget. Nothing a consumer has configured stops working.

### Added

- [M0](modules/M0-instruction-architecture/README.md) gains the invariants
  **delivery is observed** (a rule reaches a runtime by an import or a file it
  reads natively, the load model is recorded with dated evidence and a way to
  re-check it, precedence is a written convention, and parity is judged by
  what each runtime receives) and **always-loaded context is a budget** (the
  chained instruction files, unscoped rules, skill and agent discovery
  metadata and MCP server instructions are measured against the smallest
  consumer's budget, and text past it counts as undelivered). Its
  [mappings](modules/M0-instruction-architecture/mappings.md) list each
  runtime's and reviewer's budget with the date it was checked, where the
  always-loaded surface lives per runtime, and a CI recipe that runs before
  dependencies are installed.
- M0's [context-budget checks](modules/M0-instruction-architecture/reference/context-budget/README.md):
  `check-instruction-chain.ts` fails any root-to-directory `AGENTS.md` chain
  over the smaller of the configured `project_doc_max_bytes` and the
  consumer budget (32,768 bytes by default), and `check-discovery-budget.ts`
  checks skill and agent descriptions against the 1,024-character cap, the
  512-character soft target and the 1,536-character combined cap, and the
  skill listing against 8,000 characters, path-scoped skills included. Both
  use only Bun's built-ins.
- `/jig:audit` scores the new M0 criteria `load-model-recorded` (Standard)
  and `context-budget-gated` (Strict, mechanical).
- `bun run gates` runs the context-budget checks over Jig first (the plugin's
  skills must meet the 512-character soft target), and CI runs them before
  installing dependencies.

### Changed

- `/jig:audit`'s description is shorter (471 characters, within the soft
  target); the detail it dropped is in the skill's body.
- A pointer line no longer counts as bringing in the universal instruction
  file. M0's layers and `/jig:audit`'s `tool-deltas-are-pointers` criterion
  accept an import or the runtime's native read; where a runtime has
  neither, the delta is generated from it and checked for freshness (a
  projection, not a hand-kept copy), or the gap is recorded in the load
  model. A repository whose tool file only points to `AGENTS.md` scores
  lower on that criterion at its next audit.
- [plugin/README.md](plugin/README.md) § Add or change a skill states the
  512-character description target and the 1,024-character hard limit.

### Fixed

- The audit sheet owns history scroll restoration: each history entry keeps
  its own position under a key in its history state, recorded as the reader
  scrolls and when they leave, so Back, Forward and a reload return the reader
  to where they were in that entry, in the report and in its guide alike. Only
  the most recently used positions stay in memory; an older entry restores from
  its history state, and a position not yet written there is kept in
  preference to one that is, within the same bound.
- A re-audit reports a criterion whose `since` is newer than the prior
  audit's plugin version as added by Jig even when the prior record carries a
  score for it, so a criterion filled in after the fact is not reported as a
  long-standing gap.

## [0.21.0] - 2026-10-14

### Added

- M1 states that a gate has three outcomes: passed, found violations, or
  could not check (exit 0, 1 and 2). A gate never turns input it could not
  find or read into a pass, and a skipped or stale result is never evidence
  that a change passed. An input empty where its format requires content
  fails closed; one whose format allows zero entries may pass empty, and the
  gate says it examined zero. The glossary defines *fail closed*, *could not
  check*, *mutation testing* and *shadow job*.
- M1's gate-authoring rules (core piece 3, which replaces "a grep with a
  self-test outlives an AST analyzer"): fail closed on a missing or empty
  section, an undecodable row, a repeated key or a failed command; count the
  population read; answer a question about whether code runs or a value binds
  with a real parser or an exact pinned text, never a guessed pattern; keep a
  self-test's recognizer broader than the gate's; mutation-test every fixture,
  each clause of a fail-closed chain alone; state the verdict's scope on green
  runs too; and give each finding its rule, place, problem and fix, written
  as an annotation in CI. [mappings.md](modules/M1-gates-enforcement-ladder/mappings.md#actionable-findings-in-ci)
  maps GitHub's `::error` command and GitLab's Code Quality report.
- M1's exceptions prune themselves: every suppression token and allowlist
  entry carries a reason the gate checks, and one that suppresses nothing
  fails the gate. The suppression-registry template gains a "Stale when"
  column, and its allowlist row requires a checked reason.
- M1's gate lifecycle: a recurring syntactic review finding becomes a
  fixture-tested lint rule under the ratchet, with bulk rewrites by a tool that
  never gates; a replacement tool runs in a non-blocking shadow job with
  published parity counts before it takes over; a retired gate records what
  replaced it and the coverage lost; unused code and duplication are measured
  on every change from entry points declared one by one.
- `/jig:audit` scores new M1 criteria: `gate-outcomes-distinguish-could-not-check`
  and `stale-exceptions-fail` (Standard), and
  `gate-self-tests-cover-empty-input` (Strict).
- `lib/findings.ts`: the shared finding format, GitHub annotations with the
  workflow-command escaping, the could-not-check report, and the reasoned
  exception-list reader.

### Changed

- M1's grep-gate reference exits 2 when its scan root is missing or holds no
  text file (it passed before), states its scope on green runs, prints each
  finding with its rule, file and line, problem and fix, writes `::error`
  annotations under GitHub Actions, and fails on a `todo-exempt:` that
  suppresses nothing. It counts each TODO on its own, so a TODO citing an
  issue no longer clears a bare TODO on the same line, and a TODO inside a
  cited issue key is part of that citation. **Breaking** for a copy of the gate run on a folder
  that may not exist: point `SRC_DIR` at a folder with source in it.
- Jig's own gates follow the rules: the Markdown, glossary, origin-reference,
  instruction-path, workflow-safety, licence, change-area and audit-fit checks
  exit 2 when they read nothing, and every check states its scope when it
  passes.
  The Markdown, glossary and origin-reference checks write findings in the
  shared format with annotations. The glossary allowlist and the
  origin-reference allow patterns need a reason per group and fail on an
  entry that suppresses nothing (20 stale glossary entries are gone). The
  change-area and review-risk checks and M7's PR-target safety lint, which
  Jig's workflow-safety check runs, reject a repeated YAML key. The ratchet
  exits 2 in CI without a merge base, and the gates M1 does not yet bring in
  line are listed in [M1 § Jig's own gates](modules/M1-gates-enforcement-ladder/README.md#jigs-own-gates).
- `/jig:fix-ci` reads a gate's "could not check" (exit 2) as a problem with
  the gate's input or environment, not with the code, and applies the fix a
  finding names.

## [0.20.0] - 2026-10-14

### Added

- M10 states how a promotion executes
  ([README § Promotion execution](modules/M10-environments-deploy/README.md#promotion-execution)):
  the gated commit is the shipped commit (the first job resolves the
  `verified` pointer once and every later job takes the commit from its
  output; promotions to one environment never drop a queued request and wait
  for every earlier one, refusing a re-run and checking again before the
  migration; the promotion
  and its gate code run from the trusted ref, the only ref the production
  environment admits);
  build once (the verified artifact is promoted by digest, with
  per-environment settings supplied at deploy time); post-deploy identity (a
  deploy is complete only when the live environment reports the promoted
  identity, its rollouts are ready and a readiness check of its critical
  dependencies passes, each under a deadline, and downstream work reads a
  manifest of what deployed); and release state off the source line (release
  pointers only fast-forward, after the identity check, and refuse a gated
  commit older than themselves; rendered
  deployment state lives on its own ref written by one machine identity that
  branch protection admits). The CI-architecture and pipeline templates gain
  the gate's commit output, a verify-identity step and a deploy manifest after
  every deploy, and advance the release pointer last;
  `mappings.md` maps digest pinning, runtime configuration, Argo CD and Flux,
  GitHub's concurrency semantics, rollout checks and the identity check.
- M10's promote-safety lint gains rule (c): a production deploy job fails when
  it selects its commit by name (a `ref:` or `--ref` naming a branch or a
  branch-shaped expression such as `inputs.branch`, or a run step's `git
  fetch`, `pull`, `checkout`, `switch`, `reset`, `merge`, `rebase` or
  `rev-parse` of a name) instead of an upstream job's output. The `verified`
  pointer by name is accepted only in a job with no upstream job (in GitLab,
  a later stage is upstream unless the job says `needs: []`), resolved
  there once, and a `git fetch` of a ref the job pushes to (its rendered-state
  ref) is not a selection when a publishing push from the same repository to
  the same remote writes it. Git commands are recognized however git is
  spelled, after global options and inside nested substitutions; only a
  command at a command position, outside quoted text and heredoc bodies, in a
  repository its own text establishes, can grant an exemption; a remote
  `HEAD`, an ancestor such as `HEAD~1`, and a `FETCH_HEAD` of unknown origin
  count as names. The shapes a line matcher still misses (a command that may
  not run, a verb spelled with quotes, a fetch that keeps `FETCH_HEAD`, a
  control word used as an argument) are
  listed under its Known limits. Option arity follows the git verb, ref names keep
  their case, and a `#` inside a quoted string does not start a comment.
- `/jig:audit` scores new M10 criteria: `artifacts-built-once-promoted-by-digest`
  (standard), `promotions-serialized-from-trusted-ref`,
  `deploy-verifies-live-identity` and `release-state-off-source-line`
  (strict). `deploys-verified-artifacts-only` also observes that later jobs
  of a promotion take the commit from an upstream output.
- The glossary defines *digest*, *build once*, *GitOps*, *rendered state* and
  the *post-deploy identity check*.

### Changed

- `/jig:github-actions` describes the deploy and promotion stages with the
  digest, the trusted ref, one promotion at a time and the identity check.

## [0.19.1] - 2026-10-14

### Changed

- The plugin's README says a suite too long for the gate job gets its own
  sharded job in both the gates workflow and the nightly workflow.

## [0.19.0] - 2026-10-13

### Added

- M9 states the work-item rules
  ([README § Work-item rules](modules/M9-tasks-memory/README.md#work-item-rules)):
  an epic closes on an accepted verdict or a recorded waiver, never on its
  count of open children, and hands off its tails with a link back; a flag
  that fires a gate goes on the item that ships the change; labels carry
  durable classification only; every filing path sets priority and category
  at birth, the priority from one severity mapping and the category checked
  against one category list; copies of the taxonomy's key sets are
  checked for exact equality; prioritization is computed and a person picks.
- `/jig:audit` scores new M9 criteria: `gate-flags-scoped-to-shipping-item`,
  `epic-closure-requires-acceptance` and `issues-prioritized-at-creation`.
  A declared flag scope counts as convention, and a ranker that is only
  planned is not credited.
- `/jig:audit`'s configuration check compares the explicitly configured
  `issue_tracker.labels` (and the older `review.taxonomy.epic_label` and
  `provenance_label`) and `review.taxonomy.types` with the repository's
  `label-taxonomy.yaml`, when it has one. A taxonomy whose sections are
  malformed leaves the labels unchecked rather than reading as empty.

### Changed

- M9's label-taxonomy lint requires every flag to declare its `scope`
  (`shipping-item` or `container`) and `apply_when`, and accepts
  `do_not_apply_when` and `requires` (labels a flag may only appear with).
  **Breaking** for a taxonomy copied from the template: add `scope` and
  `apply_when` to each flag. The lint now parses the file as YAML with
  js-yaml, vendored in `lib/vendor/`, so every spelling of an entry is
  checked, a repeated key is rejected, and a field that is not text (a null
  list member, a list-valued id) is reported rather than read as absent.
  A copy of `lib/` must now include its `vendor/` folder.
- M9's taxonomy template gains an `epic` flag, and its statuses are
  `do-item`'s canonical states (`backlog`, `ops-pending`, `canceled` and
  `duplicate` added; `blocked`, a relation between items, removed).
- `/jig:do-item` closes an epic only on its newest verdict accepting it, or
  on a waiver while that verdict is not a rejection, including when every
  sub-issue is done; without either it moves the epic to `in_review`. An
  extracted tail gets its backlink and a comment naming the epic before it
  leaves the epic.

## [0.18.3] - 2026-10-13

### Fixed

- A drive armed from an unattended Claude Code session (`claude -p`, the Agent
  SDK, a cloud or scheduled session) was stopped after 30 minutes (10 in a
  `claude -p` run whose prompt is passed as text), partway through a round,
  because the harness limits background commands to that unless the agent
  passes a `timeout`, and to 2 hours at most. `/jig:drive-pr`
  and `/jig:do-item` now tell the agent to spawn the driver with a `timeout` of
  8 hours. The ceiling is the machine's to raise: set `BASH_MAX_TIMEOUT_MS` to
  `28800000`. A drive longer than 8 hours (a long quota sleep, many rounds)
  is still stopped there and resumes when re-armed. [drive-pr's README](plugin/skills/drive-pr/README.md#the-background-time-limit)
  explains the limit, what a stopped drive leaves behind and how to resume it,
  and [CONFIGURATION.md](plugin/CONFIGURATION.md#environment-variables) lists
  the variable.

## [0.18.2] - 2026-10-13

The work from Jig's audit of 2026-10-13, a lean AGENTS.md (it keeps the
rules every session needs and points to [CONTRIBUTING.md](CONTRIBUTING.md)
and [docs/](docs/README.md) for the detail), and Jig's licence. No consumer
change.

### Added

- Jig is licensed under the Apache License 2.0 ([LICENSE](LICENSE)), with the
  module templates under MIT No Attribution ([LICENSE-MIT-0](LICENSE-MIT-0))
  so a repository can copy them without a notice. [NOTICE](NOTICE) names the
  licensor, the template files and the vendored third-party code with its
  licences; the plugin carries copies of LICENSE and NOTICE, and
  `package.json` and both plugin manifests declare the licence.
  `scripts/check-licences.ts` in the gates keeps NOTICE complete and the
  plugin's copies identical. Outside contributions sign off under the
  Developer Certificate of Origin.
- [CONTRIBUTING.md](CONTRIBUTING.md): how a change to Jig is made: one
  cohesive pull request per piece of work, the parallel-workspace rules, the
  pull-request lifecycle, the toolchain, the gates and the ratchet, local
  hooks, the derived files with their regenerate commands and drift checks,
  and keeping the auditor current.
- [docs/README.md](docs/README.md): Jig's own documents: their kinds, how
  each changes, which one wins when two disagree, and how decision records
  change. [docs/dispositions.md](docs/dispositions.md) lists Jig's defaults,
  each with the condition that changes it.
- [docs/adr/](docs/adr/): Jig's first decision records: the Bun and
  TypeScript toolchain, the plugin as its directory shipped in versions, and
  a person merging every pull request.
- [design/README.md](design/README.md) maps Jig's delivery stages to M6,
  requires a fresh-context review of a design before it is built, and gives
  the skeleton a new design starts from.
- New repository checks in `bun run gates`: M7's PR-target safety lint over
  Jig's workflows (`scripts/check-workflow-safety.ts`); the paths the
  instruction files and CONTRIBUTING.md name in code spans exist
  (`scripts/check-instruction-paths.ts`); and the AI reviewer's high-risk
  paths match the change-area catalog (`scripts/review-risk.ts`).
- The change-area catalog's optional `reviewRisk: high` marks the areas whose
  paths `scripts/review-risk.ts --write` writes into `.config/ai-review.yaml`.
  New narrow areas carry those paths, and `module-reference` splits from
  `module-templates`.
- Local git hooks (`lefthook.yml`, lefthook pinned in `mise.toml`): a commit
  formats its staged files, a push runs `bun scripts/gates.ts --fast`.
- `.config/ai-review.yaml` states that every automated reviewer only
  comments, and the measured precision a reviewer must reach before it may
  block.
- GLOSSARY.md names the words to avoid: **Consumer repository** and
  **Issue** are defined, and terms with rival words carry an *Avoid* line.

### Changed

- `/jig:audit apply` takes several recommendations and groups them into as
  few pull requests as possible, one unless part of the work needs its own
  decision; it leaves the audit record's scores to the next audit.
- M7's PR-target safety lint reads each workflow as parsed YAML: checkout
  inputs in any letter case and only under `with:`, the trigger from the
  parsed `on:`, and any reference outside the base side counts as untrusted.
  A workflow that does not parse fails with exit 2.
- M2's referenced-paths check skips slash commands, quoted shell text and
  fenced code written with tildes or indented, and resolves a bare folder
  name against the folders git lists.
- `decide`'s worked example against Jig's own corpus expects the approved
  toolchain decision record as the precedent.
- The plugin test checks the vendored YAML parser's licence, and the
  freshness test checks M2's committed example index.
- `scripts/check-branch-protection.ts` checks Jig's branch policy: the
  `gates` check required, every review thread resolved before merging, no
  force-push or deletion. An approving review, administrator enforcement and
  an up-to-date branch are reported, not required, and remediation keeps them
  as they are. CONTRIBUTING.md states the policy; `main` now requires
  resolved threads.

## [0.18.1] - 2026-10-13

### Changed

- `/jig:audit`'s M0 criteria follow the module: `tool-deltas-are-pointers`
  observes an import of the universal file where the runtime supports one,
  and `per-directory-instructions` observes that nested files extend their
  parent rather than a closest-file-wins policy.
- `/jig:audit` observes the practices M9 and M10 now teach: M9's
  `memory-location-designated` looks for one authoritative work-state store
  and handoffs on the tracker item (a resumption file for the same
  worktree may stay in its scratch), and M10's
  `verification-separated-from-pr-gates` looks for suites placed per change
  only when a merge or the `verified` pointer waits for them.

## [0.18.0] - 2026-10-13

The groundwork for batching several small issues into one pull request
(`design/work-batch.md`, [ROADMAP.md](ROADMAP.md) item
13). Nothing a consumer has configured stops working.

### Added

- The tracker interface reads candidate pools: `openIssues` (a team's open
  issues by label conditions, including "carries none of these"),
  `openChildren` (the team's open children of one of its issues) and
  `poolIssue`. Each issue comes with its priority, creation time, state and
  assignee ids, labels, whether it has open children, and which nested lists
  were truncated. The Linear adapter implements them, refuses an empty label
  condition, which would read every open issue, and fails a read whose
  priority or children page it cannot read.
- `design/work-batch.md`: the design of a `work-batch`
  skill, moved from a working repository that uses it.

### Changed

- The change-area catalog's tracker block is `tracker:` (`tracker.labels`,
  `tracker.flags`), no longer `linear:`, in
  [M3](modules/M3-change-area-catalog/README.md)'s specification, example
  and template. `drive-pr`'s fleet-health sensor reads `tracker.labels` and
  still reads the older `linear.labels`, so a catalog can be renamed at any
  time. In the fields the sensor reads (`paths`, `generated` and its
  sources, `labels`, and the `tracker:`/`linear:` blocks with their
  `labels`), a value
  that is present but not the expected shape, `null` included, is refused;
  only an omitted field reads as empty. Other catalog fields are not
  validated by the sensor.
- The Linear adapter's `getIssue` fails a response that leaves out the
  issue, instead of reporting the issue as missing.

## [0.17.0] - 2026-10-13

The audit learns from its first live re-audit of Jig: it gathers the facts a
profile suggestion needs, shows the trend across past records and the gaps no
recommendation covers, and warns when a session runs an older plugin than the
one installed.

### Added

- `config-fit.ts` reports profile facts (human contributors in the last 90
  days and year, CI files that name deploy, release or publish work,
  compliance documents) and a `suggested_profile` with its reasons, lightest
  first: Solo/Lite for one person and no such CI file, Team/Standard
  otherwise, Regulated/Strict never on its own. The starter configuration
  gains `review.repo_slug` and `pull_requests.stacking` where the repository
  host proves them: stacking only from open pull requests based on another
  open pull request's branch.
- `config-fit.ts` warns (`fact:newer-plugin-installed`) when a newer version
  of the plugin is installed beside the one running (a version folder whose
  manifest names it): a session keeps the version it started with, so an
  update reaches the next session.
- The audit sheet:
  - **Trend**: `report.ts render --prior <record> --history <record>…` shows
    each module's level across past records, each measured against today's
    criteria without those added after its plugin version (a changed pass
    bar is read as it is now).
  - **Uncovered gaps**: a criterion within the target that no recommendation
    names and no held decline covers is marked in the map and listed;
    `report.ts validate` warns about each.
  - **Profile signals**: the report source's `profile.signals` lists facts
    worth revisiting the profile for, shown beside the profile.
  - "Decided by a probe" only for a score the probe wrote (`probe: `
    evidence).
  - **Conditional targets**: the profile's conditional targets, and those of
    the profile it is heading to, are checkboxes beside the profile
    selector, copied as `profile_conditions`; `apply-feedback` sets them in
    the record.
  - **Flag a score**: any criterion's score can be marked wrong with a note,
    copied as `scores:`; `apply-feedback` prints it as a calibration note and
    never changes the score.
  - With a profile, "Since the last audit" counts and lists the criteria
    still open within the target apart from those beyond it.
  - **A guide inside the sheet**: what Jig and the audit are, the
    enforcement ladder, the modules, the profiles with each one's
    target per module, how the audit works and how to read the report. It
    opens as its own view from the top bar (`#guide`), and is the last
    section without a script and in print. A first audit opens with a
    welcome that points to it.
  - **Icons and explanations**: each criterion in the maturity map is an
    icon for its rung (Lucide icons, inlined with their ISC licence, no
    network request) with a popover giving the criterion, its score and
    where it stands against the profile; every module ID is one chip with a
    popover naming the module and what it solves.
  - "Since the last audit" is a table with colour-coded changes and count
    badges.

### Changed

- `record.ts apply-feedback` ranks the accepted work as the sheet's Start
  here does (leverage × effort, then a quick win, then the report's order),
  no longer configuration first and in adoption order.
- A module the plugin added after an earlier audit reads as incomplete at
  that audit, in the comparison and the trend, no longer as Strict.
- M3's `consumer-view-generated` criterion accepts a view derived from the
  catalog on every run, as CI area flags are, besides a committed copy with a
  freshness gate, as the module's reference already did.

## [0.16.1] - 2026-10-13

Faster tests and a CI that runs only what a pull request's changes need.
Nothing in a consumer's configuration or a skill's behaviour changes.

### Added

- Jig's own change-area catalog, `.config/change-areas.yaml`
  ([M3](modules/M3-change-area-catalog/README.md)), resolved by
  `scripts/change-areas.ts`. CI selects its jobs from it: the drive-pr suite
  runs when the drive-pr skill or something it depends on changed, and macOS
  and Windows run the gate set when anything outside documentation changed;
  Linux always runs the whole gate set, and a push to `main` runs everything.
  `bun run gates` fails when the catalog is malformed or a file belongs to no
  area. `.config/jig.yaml` names the catalog in `drive.change_areas_catalog`.

### Changed

- `bun run test` runs test files in parallel, one per processor core.
- The longest test files of `drive-pr` and `resolve-review-comments` are
  split into several shorter ones, so parallel runs and CI shards are no
  longer held up by one file.
- Fixed waits in the skills' scripts (final-CI polling, kill grace periods,
  lock heartbeats and waits, polling intervals) can be shortened through
  environment variables the test suites set; the production values are
  unchanged and a variable can only lower its wait. They are internal test
  settings, not configuration.

### Fixed

- The drive-pr test harness kept its own lock pacing out of the scripts it
  spawned, so those tests waited at the production lock interval.

## [0.16.0] - 2026-10-13

The audit's result becomes an **audit sheet**: a polished HTML report a team
reads, decides on and hands back to the agent. A repository declares the
profile it aims for, and the audit recommends toward that target and no
further.

### Added

- The audit sheet ([format](plugin/skills/audit/references/report-sheet.md)):
  `report.ts render` turns the report source an audit writes, the record and
  the configuration-fit report into one self-contained HTML file and the same
  report as Markdown. It opens with the summary and a maturity map against the
  target, then the moves that matter most, what changed since the last audit,
  the recommendations grouped as *now*, *as you grow* and *optional*, every
  criterion with how it was decided and its evidence, configuration fit with a
  starter configuration, drift, and what was examined and what could not be
  checked. Each recommendation can be accepted, taken in its lighter form,
  refined, declined with a reason and a revisit condition, or marked *this is
  wrong*; **Copy decisions** writes them as one block for the agent.
  `report.ts validate` and `extract` check a source and recover everything a
  sheet was rendered from.
- [`profiles.yaml`](plugin/skills/audit/profiles.yaml): each profile's
  target level per module, conditional targets (M12 when agents work in
  parallel workspaces, M3 when a change's implications stop being obvious)
  and the order to adopt modules in. The record gains `profile:` and
  `profile_conditions:`; `record.ts check` refuses an unknown profile or
  condition, and `record.ts summary` shows the target and the gap.
- Each module's criteria file states its `purpose` in one sentence.
- Proportion: the record's `heading_to` names the profile a project is
  growing toward, and a recommendation may name a `lighter` option. The audit
  recommends toward the declared profile and no further; without one it
  suggests the lightest profile the repository's facts support.
- `record.ts apply-feedback <file|-> --report <source.json|sheet.html>`
  records the decisions copied from the audit sheet: it refuses a block written for
  another repository, commit or report (and an option it does not know, and
  accepted or refined work on a criterion the record holds declined), adds
  each decline to the record's `declined` list, or renews the entry that
  already declines the same refs, with every comment in the file and every
  other key of the entry kept (two declines of the same refs in one block must
  agree; a kept key's value must be one JSON can hold, so a date in one is
  quoted), sets the
  profile when
  the team changed it, and prints the accepted and refined work in adoption
  order, after the report's drift, and each *this is wrong* as a calibration
  note.
- `config-fit.ts --draft` prints a starter `.config/jig.yaml` (or the
  additions to an existing one) from the values the repository implies, each
  with the evidence it came from, never a default (a review bot whose
  account type cannot be read is reported unchecked, not suggested); an addition to a section
  the file already has says to merge it there. `--json` carries it as
  `draft`. The configuration schema gains `default`.

### Changed

- **Breaking:** a key of a `declined` entry in `.config/jig-audit.yaml`
  beyond `refs`, `reason`, `revisit_when` and `revisit_after` is now kept, so
  its value must be text, a finite number, `true`, `false`, `null`, or a list
  or mapping of those, and no list or mapping may appear twice among one
  entry's kept keys (a YAML alias to one does that; an alias to text or a
  number is fine); every `record.ts` command refuses the record otherwise.
  Before updating, quote a date in such a key (`reviewed_on: "2026-10-01"`),
  replace an infinite number, and write out a repeated list or mapping.
- `/jig:audit` ends with the audit sheet instead of a report written from
  `references/report-template.md`, which is gone: the sheet's Markdown copy is
  the text form. The skill asks for the team's profile on a first audit and
  records the decisions pasted back from the sheet.

## [0.15.0] - 2026-10-12

The auditor becomes a plugin skill, `/jig:audit`, that a repository runs again
and again. Nothing in a consumer's configuration changes.

### Added

- `/jig:audit` ([audit skill](plugin/skills/audit/README.md)): checks the
  repository's `.config/jig.yaml` against the repository, scores every
  module's maturity criteria with file-path evidence, writes the result to
  `.config/jig-audit.yaml`, and on a re-run reports what was fixed, regressed,
  is still open or was added by Jig since, without repeating a recommendation
  the team declined until its revisit condition holds. Read-only unless asked
  to apply one recommendation, which opens one pull request through
  `do-item`'s pull-request policy. `/jig:audit portfolio` compares several
  repositories' records.
- `config-fit.ts`: unknown, refused, deprecated and mistyped fields, what the
  skills' own validation rejects, commands and paths that do not exist, an
  unknown integration branch, required checks that never ran on recent merged
  pull requests, missing pull-request labels, an unreachable tracker, declared
  values the repository contradicts (`stacking: none` with stacked pull
  requests open, a declared reviewer that reviews nothing), and settings the
  repository suggests (a gate command, a change-area catalog, reviewers, the
  issue-key prefix). A command is checked as a shell would run it: a line
  the shell refuses, every `make` target, a bare `yarn`, `pnpm` or `bun`
  script, a program file that is missing, not executable or not tracked; what
  runs after a `cd` or in another directory, through `env` or `exec` with an
  option, or on a line using shell syntax beyond plain words, quotes and
  `&&`, `||`, `;` and `|` (a line break, an escape, a comment, an expansion,
  a glob, a tilde, a redirection) is reported unchecked, unless that line is
  one the shell refuses anyway. Without
  forge access the forge questions are unchecked, never passing. A decline in
  the audit record never hides an error, nor, from `check-audit-fit.ts`, an
  unknown key. It judges the repository's file alone, never the user file
  or `JIG__*` variables of whoever runs it, and reports what those add on
  that machine.
- A machine-readable configuration schema,
  [`config-schema.yaml`](plugin/skills/audit/config-schema.yaml), listing every
  field with its type, readers, deprecation and whether only a repository may
  set it. Tests fail when it and
  [CONFIGURATION.md](plugin/CONFIGURATION.md) list different fields or
  readers, or when its value sets differ from the reading skills' own.
- Optional `probe`s on maturity criteria (a necessary condition a file search
  can rule out, which scores the criterion `absent` when it does not hold, and
  leaves it unchecked when a file was too large to search) and
  `since:` markers on criteria and configuration fields, so a re-audit tells
  what Jig added from what the repository lost.
- M1 criterion `existing-findings-ratcheted` (Strict): a rule that still has
  findings is ratcheted against the merge base and promoted at zero.
- Jig's own audit record, [`.config/jig-audit.yaml`](.config/jig-audit.yaml),
  and a [calibration run](plugin/skills/audit/calibration/2026-10-12-execa.md)
  of the skill against an external library.

### Changed

- The modules' maturity criteria moved from `modules/M<n>-<name>/maturity.yaml`
  to [`plugin/skills/audit/criteria/`](plugin/skills/audit/criteria/README.md),
  and the auditor's method, survey prompts, templates and calibration run from
  `audit/` into the skill; `audit/score-modules.ts` is now the skill's
  `score.ts`. Each module README links its criteria file.
## [0.14.0] - 2026-10-12

### Added

- **Configuration layers.** Below the repository's `.config/jig.yaml`, every
  skill now reads `~/.jig/jig.yaml` (`JIG_HOME` moves the folder) for a
  person's or a machine's own values, and above it `JIG__<SECTION>__<FIELD>`
  environment variables for one run. Sections merge field by field; other
  values replace. The user file refuses the fields that describe one
  repository (`gates.command`, `repository.base_branch`, `issue_tracker.team`,
  `review.repo_slug`, `review.repo_label`, `ci.required_checks`). A layer (a
  file, or the environment variables together) may not hold a `__proto__`
  key, a value that contains itself, or more than 10,000 values once its
  aliases are expanded. A user file
  alone does not make a repository adopted. `JIG_USER_LAYER=off` leaves the
  user file out, and the independent review sets it so that its policy comes
  from the base branch alone. See
  [configuration layers](plugin/CONFIGURATION.md#configuration-layers).
- `resolve-review-comments/scripts/jig-config.ts` prints every field set in
  any layer, its value and the file or variable that set it; a key that
  holds a dot is written in quotes.

### Changed

- Every skill reads its configuration through one shared reader. Errors about
  a field name the file or variable that set it, not always the repository's
  file. An empty `.config/jig.yaml` is read as no values instead of being
  refused.
- `github-actions`, `promote-memory`, `design-brief-builder` and `descar`
  have the agent read their values with `jig-config.ts` rather than from
  `.config/jig.yaml`, so the user file and the environment apply to them too.

## [0.13.0] - 2026-10-12

The plugin's scripts run on Bun only, and Jig's own code now passes a
ratchet: the findings it already has are tolerated, new ones fail the gates.

### Changed

- **Breaking:** the plugin's scripts run on Bun only. They were also
  documented to run with `node <script>.ts` on Node 22.18 or later; that is
  no longer supported or tested. A machine that started a script with `node`
  starts it with `bun`. Jig tests with Bun 1.4.3. `programmatic-execution`,
  whose analysis scripts run with whatever runtime a machine has, accepts Bun
  or Node 24 or later (was Node 22.18).
- Scripts recognise their own entry point with `import.meta.main`, so a script
  started through a symlinked path (a symlinked checkout, a skills directory
  of links) still runs.
- `review` lists every `Ratchet-Loosen` commit trailer in its summary for a
  person to confirm.
- do-item's scripts exit 1 with the error and its stack when an unexpected
  error escapes them, instead of leaving it to the runtime's unhandled
  rejection.

### Added

- M1's **ratchet gate**
  ([`reference/ratchet/`](modules/M1-gates-enforcement-ladder/reference/ratchet/README.md)):
  counts findings per rule in the working tree and in the merge base, fails
  when a count grows or a configuration loosens a rule without a
  `Ratchet-Loosen: <rule>: <reason>` commit trailer, and reports rules ready
  to become errors. A loosening includes an override or a narrowed file
  scope, a reordered include list or override, any change to a setting it
  does not rank in a configuration file it already compares, a counter,
  configuration file or support path dropped or changed in the ratchet's own
  wiring, and a support path added there. M1's README places it between advisory and blocking.
- Jig's gates gain Biome rules (floating promises, misused promises,
  parameter properties, enums and namespaces as errors; empty blocks
  ratcheted), GritQL rules in `tools/quality/grit/` with their own
  fixtures (unchecked `JSON.parse` casts, `catch` blocks that drop the error
  and return a default, discarded child-process error output, local copies of
  record guards, `process.exit` where the command-line boundary sets the exit
  code, ad hoc
  process signal handlers), fallow (unused files, exports and dependencies;
  complexity and duplication of the changed files against the merge base),
  and stricter compiler settings (`erasableSyntaxOnly`, `noImplicitOverride`,
  `noImplicitReturns`, `noUnusedLocals`, `noUnusedParameters`), with
  `exactOptionalPropertyTypes` ratcheted.

### Fixed

- This repository's own `.config/jig.yaml` labels its follow-ups `jig`
  (was `groundwork`, a label the tracker no longer has) and names `sourcebook`
  among the repository labels; the follow-up and epic labels move to
  `issue_tracker.labels`, and agents file issues through the Linear tool.
- `bun run typecheck` ran TypeScript 6, not the pinned TypeScript 7: a second
  package's `tsc` shadowed it. Type checking now uses `bun check`, which
  reports TypeScript 7's errors, and TypeScript 6 is no longer installed; the
  terminal-states consistency check uses TypeScript 7's compiler API.

## [0.12.0] - 2026-10-12

Groundwork is renamed **Jig**. Every machine and every repository that uses
the plugin follows the steps in
[Moving from the `groundwork` plugin](plugin/README.md#moving-from-the-groundwork-plugin):
on each machine, stop the drives, run `bun tools/plugin/setup.ts`, remove the
old plugin and rename the `GROUNDWORK_*` variables; in each repository, rename
the configuration file and the `/groundwork:` commands. **There is no
transition period: no old name is read, so nothing falls back and nothing
warns.**

### Changed

- **Breaking:** the plugin and both marketplaces are `jig@jig` (were
  `groundwork@groundwork`), and every command is `/jig:<skill>` (was
  `/groundwork:<skill>`); the review arbiter agent is `jig:review-arbiter`.
  `tools/plugin/setup.ts` installs `jig@jig` and does not touch
  `groundwork@groundwork`; remove that and the `groundwork` marketplace by
  hand. A repository that enables the plugin by id in `.claude/settings.json`
  changes the id.
- **Breaking:** the repository moves to `https://github.com/docomply/jig`;
  install commands, marketplace sources and links use the new address.
- **Breaking:** the configuration file is `.config/jig.yaml`
  (was `.config/groundwork-overlay.yaml`); the old file is not read, and a
  repository that still has only the old one is reported as unconfigured.
- **Breaking:** environment variables are `JIG_*` (were `GROUNDWORK_*`); the
  old names are not read. Variables only this repository's own tests and
  gates read (`JIG_GATES_SKIP_SEPARATE_SUITES`, `JIG_TEST_TMPDIR`,
  `JIG_BASH_PARITY`, `JIG_REQUIRE_BROWSER`, `JIG_MARKETPLACE`,
  `JIG_SETUP_TIMEOUT_SECONDS`) are renamed the same way.
- **Breaking:** default locations move from `groundwork` to `jig`, and nothing
  is read from the old ones: the drive state
  (`~/.local/state/jig/drive-pr/`, so a drive starts from empty state unless
  `migrate-state-dir.ts --from ~/.local/state/groundwork/drive-pr` moved it),
  the fleet-health snapshot folder (`~/.local/state/jig/dashboard`), the
  verification-fit log, the GitHub answer cache (`~/.cache/jig/gh-cache`) and
  the `resolve-conflicts` snapshot (`<git-dir>/jig/conflicts.json`). A
  machine that sets `DRIVE_PR_STATE_DIR` is not affected by the first.
- The roadmap queues the rename, the licence, skill assets in the plugin, the
  kickoff family of skills and a changelog skill ahead of the auditor skill.

### Added

- The Jig logo: a horizontal lockup heads the README, and the round mark is
  the plugin's icon in both tools (`assets/brand/`, `plugin/assets/`).

## [0.11.0] - 2026-10-12

### Added

- `resolve-conflicts` skill: resolves the conflicts a merge, rebase or
  cherry-pick stopped on. `conflict-map.ts` names each side by its role (the
  branch or the upstream, so a rebase's reversed "ours" and "theirs" cannot
  mislead), classifies every conflicted path (text, lockfile, generated,
  binary) and lists the commits on each side that changed it.
  `check-resolution.ts` refuses a resolution that leaves conflict markers or
  unmerged paths, lacks a recorded decision, or drops lines either side added
  without saying why, and prints the decisions for the merge commit message.
  Configuration: `resolve_conflicts.generated`.
- `drive-pr` hands a conflicting pull request to `resolve-conflicts` in its
  conflict-repair round.
- [Recommended third-party skills](plugin/RECOMMENDED-SKILLS.md) that work well
  with Groundwork, and credits for the outside work Groundwork's own skills
  build on.
- This changelog, and a gate that requires an entry for the current plugin
  version.
- Nested agent instructions: [plugin/AGENTS.md](plugin/AGENTS.md) and
  [modules/AGENTS.md](modules/AGENTS.md).
- [CONFIGURATION.md](plugin/CONFIGURATION.md) documents the review-triage file
  (`.config/review-triage.yaml`) and every environment variable the skills
  read; the drive-pr README lists its tunable limits and every exit state.

### Changed

- Groundwork's content no longer names the organization it was extracted from,
  and code comments, test names and documents no longer carry review
  provenance (reviewer names, pull-request numbers and review rounds of the
  original repository). The rationale they annotated stays. The
  issue-tracker reference gate now also rejects the organization's name outside
  the repository's own address and publisher fields. An allow pattern exempts
  only the text it matches, not the rest of its line.
- M10's verified-pointer watchdog measures `AGE_SECONDS` as how long the
  oldest commit not yet verified has waited (`0` when the pointer is at the
  tip), not the age of the verified commit, which read a quiet branch as
  stalled. Copied recipes change their `AGE_SECONDS` line to the one in
  [mappings.md](modules/M10-environments-deploy/mappings.md).
- M11's `heartbeat` event requires the `emitter` it speaks for.
- The roadmap lists only work that is still open; finished phases are recorded
  here and in git history.
- Module READMEs end in a **Status** section (what the module provides, what
  it leaves out and why, what is future) and link the plugin skills that run
  their practice; the skills link back.
- The plugin README's installer-migration section is cut to the steps a
  repository still on a `v0.1.x-review-pilot` tag needs.

### Fixed

- M7's thread-state exporter reads the `wont-fix` verdict
  `resolve-review-comments` writes as `rejected`, instead of `unclassified`,
  which failed the unresolved-threads gate on correctly settled threads.
- Documentation that named files, flags, exit codes or configuration fields
  that do not exist, or described defaults wrongly, across the modules, the
  plugin and its skills.

### Removed

- The founding charter (`docs/founding-charter-2026-07-18.md`). It analysed the
  original repository's practices; what Groundwork took from it lives in
  [principles/](principles/), [modules/](modules/README.md) and
  [audit/](audit/README.md).

## [0.10.0] - 2026-10-12

### Added

- `decide` skill: settles a technical dilemma against the repository's existing
  decisions, then rules or escalates to a human with a cited decision sheet.
  Includes a TypeScript port of a Simplified Technical English linter
  (`ste-lint`), whose output matched the original Python implementation's on
  874 files.
- `explain` skill: writes a cited, commit-dated explainer sheet (HTML and
  Markdown) of how part of a system works today.

## [0.9.1] - 2026-10-11

### Fixed

- `drive-pr` on stacked pull requests: a round's validation plan and change set
  use the pull request's own base, so an upper layer's plan covers that layer
  alone, and a stacked layer's required checks are its base's plus those of the
  branch the stack's bottom layer targets.

## [0.9.0] - 2026-10-11

### Changed

- **Breaking:** the `do-issue` skill is renamed `do-item`
  (`/groundwork:do-item`), and its configuration section `do_issue` is renamed
  `do_item`. A `do_issue` section is no longer read; the skill stops and names
  the rename. Update instructions and configuration before machines update.

## [0.8.0] - 2026-10-11

### Added

- `issue_tracker.labels`: the label each role the skills act on maps to (epic,
  human-in-the-loop flag and facets, manual operations, review follow-up, bug,
  pattern prefix, batch sizes, the tails an epic may hand off).
- `issue_tracker.states`: the tracker's own state names, read by the
  parent-status reconciliation.

## [0.7.0] - 2026-10-11

### Added

- `pull_requests`: a declared policy for how agents open pull requests
  (stacking, stack depth, branch names, draft or Ready, when the drive marks a
  draft Ready, issue link, size budget, labels), applied by `do-issue`'s
  `pr-plan.ts`.
- [plugin/CONFIGURATION.md](plugin/CONFIGURATION.md): every configuration field
  in one reference.

### Changed

- **Breaking:** a repository that stacks pull requests must declare
  `pull_requests.stacking`; without it the skills refuse to stack.

## [0.6.0] - 2026-10-11

### Added

- Procedure skills: `review`, `fix-ci`, `github-actions`, `adr`, `descar`,
  `promote-memory`, `programmatic-execution` and `design-brief-builder`. Their
  shell and Python helpers are Bun scripts with tests.

## [0.5.0] - 2026-10-11

### Changed

- **Breaking:** the CI checks a drive waits for come from
  `ci.required_checks`, or by default from the base branch's protection, and
  the CI hold is opt-in through `ci.hold_label`. A repository that relies on
  the hold sets both before its machines update; a drive that still owns a hold
  label without that configuration stops and names the missing setting.
- The AI reviewer's check name and comment markers are `review.*` fields.

## [0.3.0] - 2026-10-10

### Added

- `drive-pr` skill: runs a pull request's review rounds unattended until it
  reaches one named end state, including its fleet-health and loop-metrics
  reports.
- `do-issue` skill: picks up a tracker item and carries it to a driven pull
  request, through a tracker interface with a Linear adapter.
- `review-arbiter` agent: rules on contested review findings.

## [0.2.0] - 2026-10-09

### Added

- The `groundwork` plugin for Claude Code and Codex, installed once per
  machine, with `resolve-review-comments` as its first skill. A repository
  commits only its values, in `.config/groundwork-overlay.yaml`.

### Removed

- The per-worktree installer (pinned release, host cache, rendered adapters,
  links and a git hook). The `v0.1.x-review-pilot` releases stay tagged for
  repositories that have not migrated.

## [0.1.1-review-pilot] - 2026-10-06

### Fixed

- The packaged review skill keeps its TypeScript type contracts.

## [0.1.0-review-pilot] - 2026-10-06

### Added

- First packaged release of the `resolve-review-comments` skill, installed per
  worktree from a pinned release.

[Unreleased]: https://github.com/jig-harness/jig/compare/v0.388.1...HEAD
[0.388.1]: https://github.com/jig-harness/jig/compare/v0.388.0...v0.388.1
[0.388.0]: https://github.com/jig-harness/jig/compare/v0.387.1...v0.388.0
[0.387.1]: https://github.com/jig-harness/jig/compare/v0.387.0...v0.387.1
[0.387.0]: https://github.com/jig-harness/jig/compare/v0.386.1...v0.387.0
[0.386.1]: https://github.com/jig-harness/jig/compare/v0.386.0...v0.386.1
[0.386.0]: https://github.com/jig-harness/jig/compare/v0.385.1...v0.386.0
[0.385.1]: https://github.com/jig-harness/jig/compare/v0.385.0...v0.385.1
[0.385.0]: https://github.com/jig-harness/jig/compare/v0.384.0...v0.385.0
[0.384.0]: https://github.com/jig-harness/jig/compare/v0.383.0...v0.384.0
[0.383.0]: https://github.com/jig-harness/jig/compare/v0.382.0...v0.383.0
[0.382.0]: https://github.com/jig-harness/jig/compare/v0.381.1...v0.382.0
[0.381.1]: https://github.com/jig-harness/jig/compare/v0.381.0...v0.381.1
[0.381.0]: https://github.com/jig-harness/jig/compare/v0.380.2...v0.381.0
[0.380.2]: https://github.com/jig-harness/jig/compare/v0.380.1...v0.380.2
[0.380.1]: https://github.com/jig-harness/jig/compare/v0.380.0...v0.380.1
[0.380.0]: https://github.com/jig-harness/jig/compare/v0.379.1...v0.380.0
[0.379.1]: https://github.com/jig-harness/jig/compare/v0.379.0...v0.379.1
[0.379.0]: https://github.com/jig-harness/jig/compare/v0.378.2...v0.379.0
[0.378.2]: https://github.com/jig-harness/jig/compare/v0.378.1...v0.378.2
[0.378.1]: https://github.com/jig-harness/jig/compare/v0.378.0...v0.378.1
[0.378.0]: https://github.com/jig-harness/jig/compare/v0.377.7...v0.378.0
[0.377.7]: https://github.com/jig-harness/jig/compare/v0.377.6...v0.377.7
[0.377.6]: https://github.com/jig-harness/jig/compare/v0.377.5...v0.377.6
[0.377.5]: https://github.com/jig-harness/jig/compare/v0.377.4...v0.377.5
[0.377.4]: https://github.com/jig-harness/jig/compare/v0.377.3...v0.377.4
[0.377.3]: https://github.com/jig-harness/jig/compare/v0.377.2...v0.377.3
[0.377.2]: https://github.com/jig-harness/jig/compare/v0.377.1...v0.377.2
[0.377.1]: https://github.com/jig-harness/jig/compare/v0.377.0...v0.377.1
[0.377.0]: https://github.com/jig-harness/jig/compare/v0.376.0...v0.377.0
[0.376.0]: https://github.com/jig-harness/jig/compare/v0.375.0...v0.376.0
[0.375.0]: https://github.com/jig-harness/jig/compare/v0.374.1...v0.375.0
[0.374.1]: https://github.com/jig-harness/jig/compare/v0.374.0...v0.374.1
[0.374.0]: https://github.com/jig-harness/jig/compare/v0.373.0...v0.374.0
[0.373.0]: https://github.com/jig-harness/jig/compare/v0.372.5...v0.373.0
[0.372.5]: https://github.com/jig-harness/jig/compare/v0.372.4...v0.372.5
[0.372.4]: https://github.com/jig-harness/jig/compare/v0.372.3...v0.372.4
[0.372.3]: https://github.com/jig-harness/jig/compare/v0.372.2...v0.372.3
[0.372.2]: https://github.com/jig-harness/jig/compare/v0.372.1...v0.372.2
[0.372.1]: https://github.com/jig-harness/jig/compare/v0.372.0...v0.372.1
[0.372.0]: https://github.com/jig-harness/jig/compare/v0.371.3...v0.372.0
[0.371.3]: https://github.com/jig-harness/jig/compare/v0.371.2...v0.371.3
[0.371.2]: https://github.com/jig-harness/jig/compare/v0.371.1...v0.371.2
[0.371.1]: https://github.com/jig-harness/jig/compare/v0.371.0...v0.371.1
[0.371.0]: https://github.com/jig-harness/jig/compare/v0.370.1...v0.371.0
[0.370.1]: https://github.com/jig-harness/jig/compare/v0.370.0...v0.370.1
[0.370.0]: https://github.com/jig-harness/jig/compare/v0.369.2...v0.370.0
[0.369.2]: https://github.com/jig-harness/jig/compare/v0.369.1...v0.369.2
[0.369.1]: https://github.com/jig-harness/jig/compare/v0.369.0...v0.369.1
[0.369.0]: https://github.com/jig-harness/jig/compare/v0.368.4...v0.369.0
[0.368.4]: https://github.com/jig-harness/jig/compare/v0.368.3...v0.368.4
[0.368.3]: https://github.com/jig-harness/jig/compare/v0.368.2...v0.368.3
[0.368.2]: https://github.com/jig-harness/jig/compare/v0.368.1...v0.368.2
[0.368.1]: https://github.com/jig-harness/jig/compare/v0.368.0...v0.368.1
[0.368.0]: https://github.com/jig-harness/jig/compare/v0.367.4...v0.368.0
[0.367.4]: https://github.com/jig-harness/jig/compare/v0.367.3...v0.367.4
[0.367.3]: https://github.com/jig-harness/jig/compare/v0.367.2...v0.367.3
[0.367.2]: https://github.com/jig-harness/jig/compare/v0.367.1...v0.367.2
[0.367.1]: https://github.com/jig-harness/jig/compare/v0.367.0...v0.367.1
[0.367.0]: https://github.com/jig-harness/jig/compare/v0.366.1...v0.367.0
[0.366.1]: https://github.com/jig-harness/jig/compare/v0.366.0...v0.366.1
[0.366.0]: https://github.com/jig-harness/jig/compare/v0.365.0...v0.366.0
[0.365.0]: https://github.com/jig-harness/jig/compare/v0.364.2...v0.365.0
[0.364.2]: https://github.com/jig-harness/jig/compare/v0.364.1...v0.364.2
[0.364.1]: https://github.com/jig-harness/jig/compare/v0.364.0...v0.364.1
[0.364.0]: https://github.com/jig-harness/jig/compare/v0.363.1...v0.364.0
[0.363.1]: https://github.com/jig-harness/jig/compare/v0.363.0...v0.363.1
[0.363.0]: https://github.com/jig-harness/jig/compare/v0.362.2...v0.363.0
[0.362.2]: https://github.com/jig-harness/jig/compare/v0.362.1...v0.362.2
[0.362.1]: https://github.com/jig-harness/jig/compare/v0.362.0...v0.362.1
[0.362.0]: https://github.com/jig-harness/jig/compare/v0.361.1...v0.362.0
[0.361.1]: https://github.com/jig-harness/jig/compare/v0.361.0...v0.361.1
[0.361.0]: https://github.com/jig-harness/jig/compare/v0.360.1...v0.361.0
[0.360.1]: https://github.com/jig-harness/jig/compare/v0.360.0...v0.360.1
[0.360.0]: https://github.com/jig-harness/jig/compare/v0.359.0...v0.360.0
[0.359.0]: https://github.com/jig-harness/jig/compare/v0.358.0...v0.359.0
[0.358.0]: https://github.com/jig-harness/jig/compare/v0.357.0...v0.358.0
[0.357.0]: https://github.com/jig-harness/jig/compare/v0.356.0...v0.357.0
[0.356.0]: https://github.com/jig-harness/jig/compare/v0.355.0...v0.356.0
[0.355.0]: https://github.com/jig-harness/jig/compare/v0.354.1...v0.355.0
[0.354.1]: https://github.com/jig-harness/jig/compare/v0.354.0...v0.354.1
[0.354.0]: https://github.com/jig-harness/jig/compare/v0.353.2...v0.354.0
[0.353.2]: https://github.com/jig-harness/jig/compare/v0.353.1...v0.353.2
[0.353.1]: https://github.com/jig-harness/jig/compare/v0.353.0...v0.353.1
[0.353.0]: https://github.com/jig-harness/jig/compare/v0.352.1...v0.353.0
[0.352.1]: https://github.com/jig-harness/jig/compare/v0.352.0...v0.352.1
[0.352.0]: https://github.com/jig-harness/jig/compare/v0.351.1...v0.352.0
[0.351.1]: https://github.com/jig-harness/jig/compare/v0.351.0...v0.351.1
[0.351.0]: https://github.com/jig-harness/jig/compare/v0.350.2...v0.351.0
[0.350.2]: https://github.com/jig-harness/jig/compare/v0.350.1...v0.350.2
[0.350.1]: https://github.com/jig-harness/jig/compare/v0.350.0...v0.350.1
[0.350.0]: https://github.com/jig-harness/jig/compare/v0.349.1...v0.350.0
[0.349.1]: https://github.com/jig-harness/jig/compare/v0.349.0...v0.349.1
[0.349.0]: https://github.com/jig-harness/jig/compare/v0.348.0...v0.349.0
[0.348.0]: https://github.com/jig-harness/jig/compare/v0.347.0...v0.348.0
[0.347.0]: https://github.com/jig-harness/jig/compare/v0.346.0...v0.347.0
[0.346.0]: https://github.com/jig-harness/jig/compare/v0.345.3...v0.346.0
[0.345.3]: https://github.com/jig-harness/jig/compare/v0.345.2...v0.345.3
[0.345.2]: https://github.com/jig-harness/jig/compare/v0.345.1...v0.345.2
[0.345.1]: https://github.com/jig-harness/jig/compare/v0.345.0...v0.345.1
[0.345.0]: https://github.com/jig-harness/jig/compare/v0.344.1...v0.345.0
[0.344.1]: https://github.com/jig-harness/jig/compare/v0.344.0...v0.344.1
[0.344.0]: https://github.com/jig-harness/jig/compare/v0.343.0...v0.344.0
[0.343.0]: https://github.com/jig-harness/jig/compare/v0.342.2...v0.343.0
[0.342.2]: https://github.com/jig-harness/jig/compare/v0.342.1...v0.342.2
[0.342.1]: https://github.com/jig-harness/jig/compare/v0.342.0...v0.342.1
[0.342.0]: https://github.com/jig-harness/jig/compare/v0.341.0...v0.342.0
[0.341.0]: https://github.com/jig-harness/jig/compare/v0.340.0...v0.341.0
[0.340.0]: https://github.com/jig-harness/jig/compare/v0.339.0...v0.340.0
[0.339.0]: https://github.com/jig-harness/jig/compare/v0.338.1...v0.339.0
[0.338.1]: https://github.com/jig-harness/jig/compare/v0.338.0...v0.338.1
[0.338.0]: https://github.com/jig-harness/jig/compare/v0.337.1...v0.338.0
[0.337.1]: https://github.com/jig-harness/jig/compare/v0.337.0...v0.337.1
[0.337.0]: https://github.com/jig-harness/jig/compare/v0.336.3...v0.337.0
[0.336.3]: https://github.com/jig-harness/jig/compare/v0.336.2...v0.336.3
[0.336.2]: https://github.com/jig-harness/jig/compare/v0.336.1...v0.336.2
[0.336.1]: https://github.com/jig-harness/jig/compare/v0.336.0...v0.336.1
[0.336.0]: https://github.com/jig-harness/jig/compare/v0.335.0...v0.336.0
[0.335.0]: https://github.com/jig-harness/jig/compare/v0.334.0...v0.335.0
[0.334.0]: https://github.com/jig-harness/jig/compare/v0.333.3...v0.334.0
[0.333.3]: https://github.com/jig-harness/jig/compare/v0.333.2...v0.333.3
[0.333.2]: https://github.com/jig-harness/jig/compare/v0.333.1...v0.333.2
[0.333.1]: https://github.com/jig-harness/jig/compare/v0.333.0...v0.333.1
[0.333.0]: https://github.com/jig-harness/jig/compare/v0.332.0...v0.333.0
[0.332.0]: https://github.com/jig-harness/jig/compare/v0.331.1...v0.332.0
[0.331.1]: https://github.com/jig-harness/jig/compare/v0.331.0...v0.331.1
[0.331.0]: https://github.com/jig-harness/jig/compare/v0.330.3...v0.331.0
[0.330.3]: https://github.com/jig-harness/jig/compare/v0.330.2...v0.330.3
[0.330.2]: https://github.com/jig-harness/jig/compare/v0.330.1...v0.330.2
[0.330.1]: https://github.com/jig-harness/jig/compare/v0.330.0...v0.330.1
[0.330.0]: https://github.com/jig-harness/jig/compare/v0.329.1...v0.330.0
[0.329.1]: https://github.com/jig-harness/jig/compare/v0.329.0...v0.329.1
[0.329.0]: https://github.com/jig-harness/jig/compare/v0.328.1...v0.329.0
[0.328.1]: https://github.com/jig-harness/jig/compare/v0.328.0...v0.328.1
[0.328.0]: https://github.com/jig-harness/jig/compare/v0.327.2...v0.328.0
[0.327.2]: https://github.com/jig-harness/jig/compare/v0.327.1...v0.327.2
[0.327.1]: https://github.com/jig-harness/jig/compare/v0.327.0...v0.327.1
[0.327.0]: https://github.com/jig-harness/jig/compare/v0.326.0...v0.327.0
[0.326.0]: https://github.com/jig-harness/jig/compare/v0.325.1...v0.326.0
[0.325.1]: https://github.com/jig-harness/jig/compare/v0.325.0...v0.325.1
[0.325.0]: https://github.com/jig-harness/jig/compare/v0.324.1...v0.325.0
[0.324.1]: https://github.com/jig-harness/jig/compare/v0.324.0...v0.324.1
[0.324.0]: https://github.com/jig-harness/jig/compare/v0.323.3...v0.324.0
[0.323.3]: https://github.com/jig-harness/jig/compare/v0.323.2...v0.323.3
[0.323.2]: https://github.com/jig-harness/jig/compare/v0.323.1...v0.323.2
[0.323.1]: https://github.com/jig-harness/jig/compare/v0.323.0...v0.323.1
[0.323.0]: https://github.com/jig-harness/jig/compare/v0.322.0...v0.323.0
[0.322.0]: https://github.com/jig-harness/jig/compare/v0.321.0...v0.322.0
[0.321.0]: https://github.com/jig-harness/jig/compare/v0.320.0...v0.321.0
[0.320.0]: https://github.com/jig-harness/jig/compare/v0.319.0...v0.320.0
[0.319.0]: https://github.com/jig-harness/jig/compare/v0.318.0...v0.319.0
[0.318.0]: https://github.com/jig-harness/jig/compare/v0.317.1...v0.318.0
[0.317.1]: https://github.com/jig-harness/jig/compare/v0.317.0...v0.317.1
[0.317.0]: https://github.com/jig-harness/jig/compare/v0.316.0...v0.317.0
[0.316.0]: https://github.com/jig-harness/jig/compare/v0.315.0...v0.316.0
[0.315.0]: https://github.com/jig-harness/jig/compare/v0.314.3...v0.315.0
[0.314.3]: https://github.com/jig-harness/jig/compare/v0.314.2...v0.314.3
[0.314.2]: https://github.com/jig-harness/jig/compare/v0.314.1...v0.314.2
[0.314.1]: https://github.com/jig-harness/jig/compare/v0.314.0...v0.314.1
[0.314.0]: https://github.com/jig-harness/jig/compare/v0.313.4...v0.314.0
[0.313.4]: https://github.com/jig-harness/jig/compare/v0.313.3...v0.313.4
[0.313.3]: https://github.com/jig-harness/jig/compare/v0.313.2...v0.313.3
[0.313.2]: https://github.com/jig-harness/jig/compare/v0.313.1...v0.313.2
[0.313.1]: https://github.com/jig-harness/jig/compare/v0.313.0...v0.313.1
[0.313.0]: https://github.com/jig-harness/jig/compare/v0.312.3...v0.313.0
[0.312.3]: https://github.com/jig-harness/jig/compare/v0.312.2...v0.312.3
[0.312.2]: https://github.com/jig-harness/jig/compare/v0.312.1...v0.312.2
[0.312.1]: https://github.com/jig-harness/jig/compare/v0.312.0...v0.312.1
[0.312.0]: https://github.com/jig-harness/jig/compare/v0.311.3...v0.312.0
[0.311.3]: https://github.com/jig-harness/jig/compare/v0.311.2...v0.311.3
[0.311.2]: https://github.com/jig-harness/jig/compare/v0.311.1...v0.311.2
[0.311.1]: https://github.com/jig-harness/jig/compare/v0.311.0...v0.311.1
[0.311.0]: https://github.com/jig-harness/jig/compare/v0.310.0...v0.311.0
[0.310.0]: https://github.com/jig-harness/jig/compare/v0.309.3...v0.310.0
[0.309.3]: https://github.com/jig-harness/jig/compare/v0.309.2...v0.309.3
[0.309.2]: https://github.com/jig-harness/jig/compare/v0.309.1...v0.309.2
[0.309.1]: https://github.com/jig-harness/jig/compare/v0.309.0...v0.309.1
[0.309.0]: https://github.com/jig-harness/jig/compare/v0.308.3...v0.309.0
[0.308.3]: https://github.com/jig-harness/jig/compare/v0.308.2...v0.308.3
[0.308.2]: https://github.com/jig-harness/jig/compare/v0.308.1...v0.308.2
[0.308.1]: https://github.com/jig-harness/jig/compare/v0.308.0...v0.308.1
[0.308.0]: https://github.com/jig-harness/jig/compare/v0.307.0...v0.308.0
[0.307.0]: https://github.com/jig-harness/jig/compare/v0.306.4...v0.307.0
[0.306.4]: https://github.com/jig-harness/jig/compare/v0.306.3...v0.306.4
[0.306.3]: https://github.com/jig-harness/jig/compare/v0.306.2...v0.306.3
[0.306.2]: https://github.com/jig-harness/jig/compare/v0.306.1...v0.306.2
[0.306.1]: https://github.com/jig-harness/jig/compare/v0.306.0...v0.306.1
[0.306.0]: https://github.com/jig-harness/jig/compare/v0.305.0...v0.306.0
[0.305.0]: https://github.com/jig-harness/jig/compare/v0.304.5...v0.305.0
[0.304.5]: https://github.com/jig-harness/jig/compare/v0.304.4...v0.304.5
[0.304.4]: https://github.com/jig-harness/jig/compare/v0.304.3...v0.304.4
[0.304.3]: https://github.com/jig-harness/jig/compare/v0.304.2...v0.304.3
[0.304.2]: https://github.com/jig-harness/jig/compare/v0.304.1...v0.304.2
[0.304.1]: https://github.com/jig-harness/jig/compare/v0.304.0...v0.304.1
[0.304.0]: https://github.com/jig-harness/jig/compare/v0.303.1...v0.304.0
[0.303.1]: https://github.com/jig-harness/jig/compare/v0.303.0...v0.303.1
[0.303.0]: https://github.com/jig-harness/jig/compare/v0.302.0...v0.303.0
[0.302.0]: https://github.com/jig-harness/jig/compare/v0.301.5...v0.302.0
[0.301.5]: https://github.com/jig-harness/jig/compare/v0.301.4...v0.301.5
[0.301.4]: https://github.com/jig-harness/jig/compare/v0.301.3...v0.301.4
[0.301.3]: https://github.com/jig-harness/jig/compare/v0.301.2...v0.301.3
[0.301.2]: https://github.com/jig-harness/jig/compare/v0.301.1...v0.301.2
[0.301.1]: https://github.com/jig-harness/jig/compare/v0.301.0...v0.301.1
[0.301.0]: https://github.com/jig-harness/jig/compare/v0.300.4...v0.301.0
[0.300.4]: https://github.com/jig-harness/jig/compare/v0.300.3...v0.300.4
[0.300.3]: https://github.com/jig-harness/jig/compare/v0.300.2...v0.300.3
[0.300.2]: https://github.com/jig-harness/jig/compare/v0.300.1...v0.300.2
[0.300.1]: https://github.com/jig-harness/jig/compare/v0.300.0...v0.300.1
[0.300.0]: https://github.com/jig-harness/jig/compare/v0.299.0...v0.300.0
[0.299.0]: https://github.com/jig-harness/jig/compare/v0.298.0...v0.299.0
[0.298.0]: https://github.com/jig-harness/jig/compare/v0.297.0...v0.298.0
[0.297.0]: https://github.com/jig-harness/jig/compare/v0.296.0...v0.297.0
[0.296.0]: https://github.com/jig-harness/jig/compare/v0.295.0...v0.296.0
[0.295.0]: https://github.com/jig-harness/jig/compare/v0.294.0...v0.295.0
[0.294.0]: https://github.com/jig-harness/jig/compare/v0.293.0...v0.294.0
[0.293.0]: https://github.com/jig-harness/jig/compare/v0.292.0...v0.293.0
[0.292.0]: https://github.com/jig-harness/jig/compare/v0.291.2...v0.292.0
[0.291.2]: https://github.com/jig-harness/jig/compare/v0.291.1...v0.291.2
[0.291.1]: https://github.com/jig-harness/jig/compare/v0.291.0...v0.291.1
[0.291.0]: https://github.com/jig-harness/jig/compare/v0.290.0...v0.291.0
[0.290.0]: https://github.com/jig-harness/jig/compare/v0.289.0...v0.290.0
[0.289.0]: https://github.com/jig-harness/jig/compare/v0.288.2...v0.289.0
[0.288.2]: https://github.com/jig-harness/jig/compare/v0.288.1...v0.288.2
[0.288.1]: https://github.com/jig-harness/jig/compare/v0.288.0...v0.288.1
[0.288.0]: https://github.com/jig-harness/jig/compare/v0.287.2...v0.288.0
[0.287.2]: https://github.com/jig-harness/jig/compare/v0.287.1...v0.287.2
[0.287.1]: https://github.com/jig-harness/jig/compare/v0.287.0...v0.287.1
[0.287.0]: https://github.com/jig-harness/jig/compare/v0.286.4...v0.287.0
[0.286.4]: https://github.com/jig-harness/jig/compare/v0.286.3...v0.286.4
[0.286.3]: https://github.com/jig-harness/jig/compare/v0.286.2...v0.286.3
[0.286.2]: https://github.com/jig-harness/jig/compare/v0.286.1...v0.286.2
[0.286.1]: https://github.com/jig-harness/jig/compare/v0.286.0...v0.286.1
[0.286.0]: https://github.com/jig-harness/jig/compare/v0.285.1...v0.286.0
[0.285.1]: https://github.com/jig-harness/jig/compare/v0.285.0...v0.285.1
[0.285.0]: https://github.com/jig-harness/jig/compare/v0.284.1...v0.285.0
[0.284.1]: https://github.com/jig-harness/jig/compare/v0.284.0...v0.284.1
[0.284.0]: https://github.com/jig-harness/jig/compare/v0.283.2...v0.284.0
[0.283.2]: https://github.com/jig-harness/jig/compare/v0.283.1...v0.283.2
[0.283.1]: https://github.com/jig-harness/jig/compare/v0.283.0...v0.283.1
[0.283.0]: https://github.com/jig-harness/jig/compare/v0.282.1...v0.283.0
[0.282.1]: https://github.com/jig-harness/jig/compare/v0.282.0...v0.282.1
[0.282.0]: https://github.com/jig-harness/jig/compare/v0.281.0...v0.282.0
[0.281.0]: https://github.com/jig-harness/jig/compare/v0.280.0...v0.281.0
[0.280.0]: https://github.com/jig-harness/jig/compare/v0.279.3...v0.280.0
[0.279.3]: https://github.com/jig-harness/jig/compare/v0.279.2...v0.279.3
[0.279.2]: https://github.com/jig-harness/jig/compare/v0.279.1...v0.279.2
[0.279.1]: https://github.com/jig-harness/jig/compare/v0.279.0...v0.279.1
[0.279.0]: https://github.com/jig-harness/jig/compare/v0.278.1...v0.279.0
[0.278.1]: https://github.com/jig-harness/jig/compare/v0.278.0...v0.278.1
[0.278.0]: https://github.com/jig-harness/jig/compare/v0.277.3...v0.278.0
[0.277.3]: https://github.com/jig-harness/jig/compare/v0.277.2...v0.277.3
[0.277.2]: https://github.com/jig-harness/jig/compare/v0.277.1...v0.277.2
[0.277.1]: https://github.com/jig-harness/jig/compare/v0.277.0...v0.277.1
[0.277.0]: https://github.com/jig-harness/jig/compare/v0.276.0...v0.277.0
[0.276.0]: https://github.com/jig-harness/jig/compare/v0.275.1...v0.276.0
[0.275.1]: https://github.com/jig-harness/jig/compare/v0.275.0...v0.275.1
[0.275.0]: https://github.com/jig-harness/jig/compare/v0.274.2...v0.275.0
[0.274.2]: https://github.com/jig-harness/jig/compare/v0.274.1...v0.274.2
[0.274.1]: https://github.com/jig-harness/jig/compare/v0.274.0...v0.274.1
[0.274.0]: https://github.com/jig-harness/jig/compare/v0.273.1...v0.274.0
[0.273.1]: https://github.com/jig-harness/jig/compare/v0.273.0...v0.273.1
[0.273.0]: https://github.com/jig-harness/jig/compare/v0.272.0...v0.273.0
[0.272.0]: https://github.com/jig-harness/jig/compare/v0.271.1...v0.272.0
[0.271.1]: https://github.com/jig-harness/jig/compare/v0.271.0...v0.271.1
[0.271.0]: https://github.com/jig-harness/jig/compare/v0.270.1...v0.271.0
[0.270.1]: https://github.com/jig-harness/jig/compare/v0.270.0...v0.270.1
[0.270.0]: https://github.com/jig-harness/jig/compare/v0.269.0...v0.270.0
[0.269.0]: https://github.com/jig-harness/jig/compare/v0.268.0...v0.269.0
[0.268.0]: https://github.com/jig-harness/jig/compare/v0.267.1...v0.268.0
[0.267.1]: https://github.com/jig-harness/jig/compare/v0.267.0...v0.267.1
[0.267.0]: https://github.com/jig-harness/jig/compare/v0.266.0...v0.267.0
[0.266.0]: https://github.com/jig-harness/jig/compare/v0.265.0...v0.266.0
[0.265.0]: https://github.com/jig-harness/jig/compare/v0.264.0...v0.265.0
[0.264.0]: https://github.com/jig-harness/jig/compare/v0.263.1...v0.264.0
[0.263.1]: https://github.com/jig-harness/jig/compare/v0.263.0...v0.263.1
[0.263.0]: https://github.com/jig-harness/jig/compare/v0.262.1...v0.263.0
[0.262.1]: https://github.com/jig-harness/jig/compare/v0.262.0...v0.262.1
[0.262.0]: https://github.com/jig-harness/jig/compare/v0.261.1...v0.262.0
[0.261.1]: https://github.com/jig-harness/jig/compare/v0.261.0...v0.261.1
[0.261.0]: https://github.com/jig-harness/jig/compare/v0.260.1...v0.261.0
[0.260.1]: https://github.com/jig-harness/jig/compare/v0.260.0...v0.260.1
[0.260.0]: https://github.com/jig-harness/jig/compare/v0.259.0...v0.260.0
[0.259.0]: https://github.com/jig-harness/jig/compare/v0.258.0...v0.259.0
[0.258.0]: https://github.com/jig-harness/jig/compare/v0.257.0...v0.258.0
[0.257.0]: https://github.com/jig-harness/jig/compare/v0.256.7...v0.257.0
[0.256.7]: https://github.com/jig-harness/jig/compare/v0.256.6...v0.256.7
[0.256.6]: https://github.com/jig-harness/jig/compare/v0.256.5...v0.256.6
[0.256.5]: https://github.com/jig-harness/jig/compare/v0.256.4...v0.256.5
[0.256.4]: https://github.com/jig-harness/jig/compare/v0.256.3...v0.256.4
[0.256.3]: https://github.com/jig-harness/jig/compare/v0.256.2...v0.256.3
[0.256.2]: https://github.com/jig-harness/jig/compare/v0.256.1...v0.256.2
[0.256.1]: https://github.com/jig-harness/jig/compare/v0.256.0...v0.256.1
[0.256.0]: https://github.com/jig-harness/jig/compare/v0.255.1...v0.256.0
[0.255.1]: https://github.com/jig-harness/jig/compare/v0.255.0...v0.255.1
[0.255.0]: https://github.com/jig-harness/jig/compare/v0.254.0...v0.255.0
[0.254.0]: https://github.com/jig-harness/jig/compare/v0.253.1...v0.254.0
[0.253.1]: https://github.com/jig-harness/jig/compare/v0.253.0...v0.253.1
[0.253.0]: https://github.com/jig-harness/jig/compare/v0.252.0...v0.253.0
[0.252.0]: https://github.com/jig-harness/jig/compare/v0.251.0...v0.252.0
[0.251.0]: https://github.com/jig-harness/jig/compare/v0.250.1...v0.251.0
[0.250.1]: https://github.com/jig-harness/jig/compare/v0.250.0...v0.250.1
[0.250.0]: https://github.com/jig-harness/jig/compare/v0.249.0...v0.250.0
[0.249.0]: https://github.com/jig-harness/jig/compare/v0.248.2...v0.249.0
[0.248.2]: https://github.com/jig-harness/jig/compare/v0.248.1...v0.248.2
[0.248.1]: https://github.com/jig-harness/jig/compare/v0.248.0...v0.248.1
[0.248.0]: https://github.com/jig-harness/jig/compare/v0.247.2...v0.248.0
[0.247.2]: https://github.com/jig-harness/jig/compare/v0.247.1...v0.247.2
[0.247.1]: https://github.com/jig-harness/jig/compare/v0.247.0...v0.247.1
[0.247.0]: https://github.com/jig-harness/jig/compare/v0.246.0...v0.247.0
[0.246.0]: https://github.com/jig-harness/jig/compare/v0.245.0...v0.246.0
[0.245.0]: https://github.com/jig-harness/jig/compare/v0.244.2...v0.245.0
[0.244.2]: https://github.com/jig-harness/jig/compare/v0.244.1...v0.244.2
[0.244.1]: https://github.com/jig-harness/jig/compare/v0.244.0...v0.244.1
[0.244.0]: https://github.com/jig-harness/jig/compare/v0.243.0...v0.244.0
[0.243.0]: https://github.com/jig-harness/jig/compare/v0.242.0...v0.243.0
[0.242.0]: https://github.com/jig-harness/jig/compare/v0.241.0...v0.242.0
[0.241.0]: https://github.com/jig-harness/jig/compare/v0.240.0...v0.241.0
[0.240.0]: https://github.com/jig-harness/jig/compare/v0.239.0...v0.240.0
[0.239.0]: https://github.com/jig-harness/jig/compare/v0.238.7...v0.239.0
[0.238.7]: https://github.com/jig-harness/jig/compare/v0.238.6...v0.238.7
[0.238.6]: https://github.com/jig-harness/jig/compare/v0.238.5...v0.238.6
[0.238.5]: https://github.com/jig-harness/jig/compare/v0.238.4...v0.238.5
[0.238.4]: https://github.com/jig-harness/jig/compare/v0.238.3...v0.238.4
[0.238.3]: https://github.com/jig-harness/jig/compare/v0.238.2...v0.238.3
[0.238.2]: https://github.com/jig-harness/jig/compare/v0.238.1...v0.238.2
[0.238.1]: https://github.com/jig-harness/jig/compare/v0.238.0...v0.238.1
[0.238.0]: https://github.com/jig-harness/jig/compare/v0.237.2...v0.238.0
[0.237.2]: https://github.com/jig-harness/jig/compare/v0.237.1...v0.237.2
[0.237.1]: https://github.com/jig-harness/jig/compare/v0.237.0...v0.237.1
[0.237.0]: https://github.com/jig-harness/jig/compare/v0.236.2...v0.237.0
[0.236.2]: https://github.com/jig-harness/jig/compare/v0.236.1...v0.236.2
[0.236.1]: https://github.com/jig-harness/jig/compare/v0.236.0...v0.236.1
[0.236.0]: https://github.com/jig-harness/jig/compare/v0.235.3...v0.236.0
[0.235.3]: https://github.com/jig-harness/jig/compare/v0.235.2...v0.235.3
[0.235.2]: https://github.com/jig-harness/jig/compare/v0.235.1...v0.235.2
[0.235.1]: https://github.com/jig-harness/jig/compare/v0.235.0...v0.235.1
[0.235.0]: https://github.com/jig-harness/jig/compare/v0.234.2...v0.235.0
[0.234.2]: https://github.com/jig-harness/jig/compare/v0.234.1...v0.234.2
[0.234.1]: https://github.com/jig-harness/jig/compare/v0.234.0...v0.234.1
[0.234.0]: https://github.com/jig-harness/jig/compare/v0.233.0...v0.234.0
[0.233.0]: https://github.com/jig-harness/jig/compare/v0.232.0...v0.233.0
[0.232.0]: https://github.com/jig-harness/jig/compare/v0.231.0...v0.232.0
[0.231.0]: https://github.com/jig-harness/jig/compare/v0.230.1...v0.231.0
[0.230.1]: https://github.com/jig-harness/jig/compare/v0.230.0...v0.230.1
[0.230.0]: https://github.com/jig-harness/jig/compare/v0.229.1...v0.230.0
[0.229.1]: https://github.com/jig-harness/jig/compare/v0.229.0...v0.229.1
[0.229.0]: https://github.com/jig-harness/jig/compare/v0.228.1...v0.229.0
[0.228.1]: https://github.com/jig-harness/jig/compare/v0.228.0...v0.228.1
[0.228.0]: https://github.com/jig-harness/jig/compare/v0.227.2...v0.228.0
[0.227.2]: https://github.com/jig-harness/jig/compare/v0.227.1...v0.227.2
[0.227.1]: https://github.com/jig-harness/jig/compare/v0.227.0...v0.227.1
[0.227.0]: https://github.com/jig-harness/jig/compare/v0.226.2...v0.227.0
[0.226.2]: https://github.com/jig-harness/jig/compare/v0.226.1...v0.226.2
[0.226.1]: https://github.com/jig-harness/jig/compare/v0.226.0...v0.226.1
[0.226.0]: https://github.com/jig-harness/jig/compare/v0.225.2...v0.226.0
[0.225.2]: https://github.com/jig-harness/jig/compare/v0.225.1...v0.225.2
[0.225.1]: https://github.com/jig-harness/jig/compare/v0.225.0...v0.225.1
[0.225.0]: https://github.com/jig-harness/jig/compare/v0.224.3...v0.225.0
[0.224.3]: https://github.com/jig-harness/jig/compare/v0.224.2...v0.224.3
[0.224.2]: https://github.com/jig-harness/jig/compare/v0.224.1...v0.224.2
[0.224.1]: https://github.com/jig-harness/jig/compare/v0.224.0...v0.224.1
[0.224.0]: https://github.com/jig-harness/jig/compare/v0.223.5...v0.224.0
[0.223.5]: https://github.com/jig-harness/jig/compare/v0.223.4...v0.223.5
[0.223.4]: https://github.com/jig-harness/jig/compare/v0.223.3...v0.223.4
[0.223.3]: https://github.com/jig-harness/jig/compare/v0.223.2...v0.223.3
[0.223.2]: https://github.com/jig-harness/jig/compare/v0.223.1...v0.223.2
[0.223.1]: https://github.com/jig-harness/jig/compare/v0.223.0...v0.223.1
[0.223.0]: https://github.com/jig-harness/jig/compare/v0.222.1...v0.223.0
[0.222.1]: https://github.com/jig-harness/jig/compare/v0.222.0...v0.222.1
[0.222.0]: https://github.com/jig-harness/jig/compare/v0.221.2...v0.222.0
[0.221.2]: https://github.com/jig-harness/jig/compare/v0.221.1...v0.221.2
[0.221.1]: https://github.com/jig-harness/jig/compare/v0.221.0...v0.221.1
[0.221.0]: https://github.com/jig-harness/jig/compare/v0.220.0...v0.221.0
[0.220.0]: https://github.com/jig-harness/jig/compare/v0.219.0...v0.220.0
[0.219.0]: https://github.com/jig-harness/jig/compare/v0.218.1...v0.219.0
[0.218.1]: https://github.com/jig-harness/jig/compare/v0.218.0...v0.218.1
[0.218.0]: https://github.com/jig-harness/jig/compare/v0.217.0...v0.218.0
[0.217.0]: https://github.com/jig-harness/jig/compare/v0.216.0...v0.217.0
[0.216.0]: https://github.com/jig-harness/jig/compare/v0.215.0...v0.216.0
[0.215.0]: https://github.com/jig-harness/jig/compare/v0.214.2...v0.215.0
[0.214.2]: https://github.com/jig-harness/jig/compare/v0.214.1...v0.214.2
[0.214.1]: https://github.com/jig-harness/jig/compare/v0.214.0...v0.214.1
[0.214.0]: https://github.com/jig-harness/jig/compare/v0.213.1...v0.214.0
[0.213.1]: https://github.com/jig-harness/jig/compare/v0.213.0...v0.213.1
[0.213.0]: https://github.com/jig-harness/jig/compare/v0.212.1...v0.213.0
[0.212.1]: https://github.com/jig-harness/jig/compare/v0.212.0...v0.212.1
[0.212.0]: https://github.com/jig-harness/jig/compare/v0.211.0...v0.212.0
[0.211.0]: https://github.com/jig-harness/jig/compare/v0.210.2...v0.211.0
[0.210.2]: https://github.com/jig-harness/jig/compare/v0.210.1...v0.210.2
[0.210.1]: https://github.com/jig-harness/jig/compare/v0.210.0...v0.210.1
[0.210.0]: https://github.com/jig-harness/jig/compare/v0.209.0...v0.210.0
[0.209.0]: https://github.com/jig-harness/jig/compare/v0.208.0...v0.209.0
[0.208.0]: https://github.com/jig-harness/jig/compare/v0.207.0...v0.208.0
[0.207.0]: https://github.com/jig-harness/jig/compare/v0.206.0...v0.207.0
[0.206.0]: https://github.com/jig-harness/jig/compare/v0.205.0...v0.206.0
[0.205.0]: https://github.com/jig-harness/jig/compare/v0.204.0...v0.205.0
[0.204.0]: https://github.com/jig-harness/jig/compare/v0.203.0...v0.204.0
[0.203.0]: https://github.com/jig-harness/jig/compare/v0.202.1...v0.203.0
[0.202.1]: https://github.com/jig-harness/jig/compare/v0.202.0...v0.202.1
[0.202.0]: https://github.com/jig-harness/jig/compare/v0.201.0...v0.202.0
[0.201.0]: https://github.com/jig-harness/jig/compare/v0.200.1...v0.201.0
[0.200.1]: https://github.com/jig-harness/jig/compare/v0.200.0...v0.200.1
[0.200.0]: https://github.com/jig-harness/jig/compare/v0.199.1...v0.200.0
[0.199.1]: https://github.com/jig-harness/jig/compare/v0.199.0...v0.199.1
[0.199.0]: https://github.com/jig-harness/jig/compare/v0.198.0...v0.199.0
[0.198.0]: https://github.com/jig-harness/jig/compare/v0.197.4...v0.198.0
[0.197.4]: https://github.com/jig-harness/jig/compare/v0.197.3...v0.197.4
[0.197.3]: https://github.com/jig-harness/jig/compare/v0.197.2...v0.197.3
[0.197.2]: https://github.com/jig-harness/jig/compare/v0.197.1...v0.197.2
[0.197.1]: https://github.com/jig-harness/jig/compare/v0.197.0...v0.197.1
[0.197.0]: https://github.com/jig-harness/jig/compare/v0.196.0...v0.197.0
[0.196.0]: https://github.com/jig-harness/jig/compare/v0.195.0...v0.196.0
[0.195.0]: https://github.com/jig-harness/jig/compare/v0.194.2...v0.195.0
[0.194.2]: https://github.com/jig-harness/jig/compare/v0.194.1...v0.194.2
[0.194.1]: https://github.com/jig-harness/jig/compare/v0.194.0...v0.194.1
[0.194.0]: https://github.com/jig-harness/jig/compare/v0.193.0...v0.194.0
[0.193.0]: https://github.com/jig-harness/jig/compare/v0.192.0...v0.193.0
[0.192.0]: https://github.com/jig-harness/jig/compare/v0.191.0...v0.192.0
[0.191.0]: https://github.com/jig-harness/jig/compare/v0.190.2...v0.191.0
[0.190.2]: https://github.com/jig-harness/jig/compare/v0.190.1...v0.190.2
[0.190.1]: https://github.com/jig-harness/jig/compare/v0.190.0...v0.190.1
[0.190.0]: https://github.com/jig-harness/jig/compare/v0.189.3...v0.190.0
[0.189.3]: https://github.com/jig-harness/jig/compare/v0.189.2...v0.189.3
[0.189.2]: https://github.com/jig-harness/jig/compare/v0.189.1...v0.189.2
[0.189.1]: https://github.com/jig-harness/jig/compare/v0.189.0...v0.189.1
[0.189.0]: https://github.com/jig-harness/jig/compare/v0.188.0...v0.189.0
[0.188.0]: https://github.com/jig-harness/jig/compare/v0.187.0...v0.188.0
[0.187.0]: https://github.com/jig-harness/jig/compare/v0.186.0...v0.187.0
[0.186.0]: https://github.com/jig-harness/jig/compare/v0.185.3...v0.186.0
[0.185.3]: https://github.com/jig-harness/jig/compare/v0.185.2...v0.185.3
[0.185.2]: https://github.com/jig-harness/jig/compare/v0.185.1...v0.185.2
[0.185.1]: https://github.com/jig-harness/jig/compare/v0.185.0...v0.185.1
[0.185.0]: https://github.com/jig-harness/jig/compare/v0.184.1...v0.185.0
[0.184.1]: https://github.com/jig-harness/jig/compare/v0.184.0...v0.184.1
[0.184.0]: https://github.com/jig-harness/jig/compare/v0.183.2...v0.184.0
[0.183.2]: https://github.com/jig-harness/jig/compare/v0.183.1...v0.183.2
[0.183.1]: https://github.com/jig-harness/jig/compare/v0.183.0...v0.183.1
[0.183.0]: https://github.com/jig-harness/jig/compare/v0.182.0...v0.183.0
[0.182.0]: https://github.com/jig-harness/jig/compare/v0.181.0...v0.182.0
[0.181.0]: https://github.com/jig-harness/jig/compare/v0.180.0...v0.181.0
[0.180.0]: https://github.com/jig-harness/jig/compare/v0.179.0...v0.180.0
[0.179.0]: https://github.com/jig-harness/jig/compare/v0.178.0...v0.179.0
[0.178.0]: https://github.com/jig-harness/jig/compare/v0.177.0...v0.178.0
[0.177.0]: https://github.com/jig-harness/jig/compare/v0.176.0...v0.177.0
[0.176.0]: https://github.com/jig-harness/jig/compare/v0.175.0...v0.176.0
[0.175.0]: https://github.com/jig-harness/jig/compare/v0.174.0...v0.175.0
[0.174.0]: https://github.com/jig-harness/jig/compare/v0.173.0...v0.174.0
[0.173.0]: https://github.com/jig-harness/jig/compare/v0.172.0...v0.173.0
[0.172.0]: https://github.com/jig-harness/jig/compare/v0.171.0...v0.172.0
[0.171.0]: https://github.com/jig-harness/jig/compare/v0.170.0...v0.171.0
[0.170.0]: https://github.com/jig-harness/jig/compare/v0.169.0...v0.170.0
[0.169.0]: https://github.com/jig-harness/jig/compare/v0.168.2...v0.169.0
[0.168.2]: https://github.com/jig-harness/jig/compare/v0.168.1...v0.168.2
[0.168.1]: https://github.com/jig-harness/jig/compare/v0.168.0...v0.168.1
[0.168.0]: https://github.com/jig-harness/jig/compare/v0.167.0...v0.168.0
[0.167.0]: https://github.com/jig-harness/jig/compare/v0.166.0...v0.167.0
[0.166.0]: https://github.com/jig-harness/jig/compare/v0.165.1...v0.166.0
[0.165.1]: https://github.com/jig-harness/jig/compare/v0.165.0...v0.165.1
[0.165.0]: https://github.com/jig-harness/jig/compare/v0.164.0...v0.165.0
[0.164.0]: https://github.com/jig-harness/jig/compare/v0.163.0...v0.164.0
[0.163.0]: https://github.com/jig-harness/jig/compare/v0.162.0...v0.163.0
[0.162.0]: https://github.com/jig-harness/jig/compare/v0.161.0...v0.162.0
[0.161.0]: https://github.com/jig-harness/jig/compare/v0.160.0...v0.161.0
[0.160.0]: https://github.com/jig-harness/jig/compare/v0.159.0...v0.160.0
[0.159.0]: https://github.com/jig-harness/jig/compare/v0.158.1...v0.159.0
[0.158.1]: https://github.com/jig-harness/jig/compare/v0.158.0...v0.158.1
[0.158.0]: https://github.com/jig-harness/jig/compare/v0.157.1...v0.158.0
[0.157.1]: https://github.com/jig-harness/jig/compare/v0.157.0...v0.157.1
[0.157.0]: https://github.com/jig-harness/jig/compare/v0.156.4...v0.157.0
[0.156.4]: https://github.com/jig-harness/jig/compare/v0.156.3...v0.156.4
[0.156.3]: https://github.com/jig-harness/jig/compare/v0.156.2...v0.156.3
[0.156.2]: https://github.com/jig-harness/jig/compare/v0.156.1...v0.156.2
[0.156.1]: https://github.com/jig-harness/jig/compare/v0.156.0...v0.156.1
[0.156.0]: https://github.com/jig-harness/jig/compare/v0.155.0...v0.156.0
[0.155.0]: https://github.com/jig-harness/jig/compare/v0.154.0...v0.155.0
[0.154.0]: https://github.com/jig-harness/jig/compare/v0.153.0...v0.154.0
[0.153.0]: https://github.com/jig-harness/jig/compare/v0.152.0...v0.153.0
[0.152.0]: https://github.com/jig-harness/jig/compare/v0.151.0...v0.152.0
[0.151.0]: https://github.com/jig-harness/jig/compare/v0.150.1...v0.151.0
[0.150.1]: https://github.com/jig-harness/jig/compare/v0.150.0...v0.150.1
[0.150.0]: https://github.com/jig-harness/jig/compare/v0.149.4...v0.150.0
[0.149.4]: https://github.com/jig-harness/jig/compare/v0.149.3...v0.149.4
[0.149.3]: https://github.com/jig-harness/jig/compare/v0.149.2...v0.149.3
[0.149.2]: https://github.com/jig-harness/jig/compare/v0.149.1...v0.149.2
[0.149.1]: https://github.com/jig-harness/jig/compare/v0.149.0...v0.149.1
[0.149.0]: https://github.com/jig-harness/jig/compare/v0.148.1...v0.149.0
[0.148.1]: https://github.com/jig-harness/jig/compare/v0.148.0...v0.148.1
[0.148.0]: https://github.com/jig-harness/jig/compare/v0.147.0...v0.148.0
[0.147.0]: https://github.com/jig-harness/jig/compare/v0.146.0...v0.147.0
[0.146.0]: https://github.com/jig-harness/jig/compare/v0.145.0...v0.146.0
[0.145.0]: https://github.com/jig-harness/jig/compare/v0.144.0...v0.145.0
[0.144.0]: https://github.com/jig-harness/jig/compare/v0.143.0...v0.144.0
[0.143.0]: https://github.com/jig-harness/jig/compare/v0.142.1...v0.143.0
[0.142.1]: https://github.com/jig-harness/jig/compare/v0.142.0...v0.142.1
[0.142.0]: https://github.com/jig-harness/jig/compare/v0.141.0...v0.142.0
[0.141.0]: https://github.com/jig-harness/jig/compare/v0.140.2...v0.141.0
[0.140.2]: https://github.com/jig-harness/jig/compare/v0.140.1...v0.140.2
[0.140.1]: https://github.com/jig-harness/jig/compare/v0.140.0...v0.140.1
[0.140.0]: https://github.com/jig-harness/jig/compare/v0.139.1...v0.140.0
[0.139.1]: https://github.com/jig-harness/jig/compare/v0.139.0...v0.139.1
[0.139.0]: https://github.com/jig-harness/jig/compare/v0.138.0...v0.139.0
[0.138.0]: https://github.com/jig-harness/jig/compare/v0.137.0...v0.138.0
[0.137.0]: https://github.com/jig-harness/jig/compare/v0.136.0...v0.137.0
[0.136.0]: https://github.com/jig-harness/jig/compare/v0.135.0...v0.136.0
[0.135.0]: https://github.com/jig-harness/jig/compare/v0.134.0...v0.135.0
[0.134.0]: https://github.com/jig-harness/jig/compare/v0.133.0...v0.134.0
[0.133.0]: https://github.com/jig-harness/jig/compare/v0.132.0...v0.133.0
[0.132.0]: https://github.com/jig-harness/jig/compare/v0.131.0...v0.132.0
[0.131.0]: https://github.com/jig-harness/jig/compare/v0.130.0...v0.131.0
[0.130.0]: https://github.com/jig-harness/jig/compare/v0.129.2...v0.130.0
[0.129.2]: https://github.com/jig-harness/jig/compare/v0.129.1...v0.129.2
[0.129.1]: https://github.com/jig-harness/jig/compare/v0.129.0...v0.129.1
[0.129.0]: https://github.com/jig-harness/jig/compare/v0.128.0...v0.129.0
[0.128.0]: https://github.com/jig-harness/jig/compare/v0.127.1...v0.128.0
[0.127.1]: https://github.com/jig-harness/jig/compare/v0.127.0...v0.127.1
[0.127.0]: https://github.com/jig-harness/jig/compare/v0.126.0...v0.127.0
[0.126.0]: https://github.com/jig-harness/jig/compare/v0.125.0...v0.126.0
[0.125.0]: https://github.com/jig-harness/jig/compare/v0.124.0...v0.125.0
[0.124.0]: https://github.com/jig-harness/jig/compare/v0.123.0...v0.124.0
[0.123.0]: https://github.com/jig-harness/jig/compare/v0.122.0...v0.123.0
[0.122.0]: https://github.com/jig-harness/jig/compare/v0.121.0...v0.122.0
[0.121.0]: https://github.com/jig-harness/jig/compare/v0.120.3...v0.121.0
[0.120.3]: https://github.com/jig-harness/jig/compare/v0.120.2...v0.120.3
[0.120.2]: https://github.com/jig-harness/jig/compare/v0.120.1...v0.120.2
[0.120.1]: https://github.com/jig-harness/jig/compare/v0.120.0...v0.120.1
[0.120.0]: https://github.com/jig-harness/jig/compare/v0.119.0...v0.120.0
[0.119.0]: https://github.com/jig-harness/jig/compare/v0.118.0...v0.119.0
[0.118.0]: https://github.com/jig-harness/jig/compare/v0.117.0...v0.118.0
[0.117.0]: https://github.com/jig-harness/jig/compare/v0.116.1...v0.117.0
[0.116.1]: https://github.com/jig-harness/jig/compare/v0.116.0...v0.116.1
[0.116.0]: https://github.com/jig-harness/jig/compare/v0.115.0...v0.116.0
[0.115.0]: https://github.com/jig-harness/jig/compare/v0.114.0...v0.115.0
[0.114.0]: https://github.com/jig-harness/jig/compare/v0.113.0...v0.114.0
[0.113.0]: https://github.com/jig-harness/jig/compare/v0.112.0...v0.113.0
[0.112.0]: https://github.com/jig-harness/jig/compare/v0.111.0...v0.112.0
[0.111.0]: https://github.com/jig-harness/jig/compare/v0.110.0...v0.111.0
[0.110.0]: https://github.com/jig-harness/jig/compare/v0.109.0...v0.110.0
[0.109.0]: https://github.com/jig-harness/jig/compare/v0.108.0...v0.109.0
[0.108.0]: https://github.com/jig-harness/jig/compare/v0.107.0...v0.108.0
[0.107.0]: https://github.com/jig-harness/jig/compare/v0.106.0...v0.107.0
[0.106.0]: https://github.com/jig-harness/jig/compare/v0.105.0...v0.106.0
[0.105.0]: https://github.com/jig-harness/jig/compare/v0.104.1...v0.105.0
[0.104.1]: https://github.com/jig-harness/jig/compare/v0.104.0...v0.104.1
[0.104.0]: https://github.com/jig-harness/jig/compare/v0.103.0...v0.104.0
[0.103.0]: https://github.com/jig-harness/jig/compare/v0.102.0...v0.103.0
[0.102.0]: https://github.com/jig-harness/jig/compare/v0.101.1...v0.102.0
[0.101.1]: https://github.com/jig-harness/jig/compare/v0.101.0...v0.101.1
[0.101.0]: https://github.com/jig-harness/jig/compare/v0.100.0...v0.101.0
[0.100.0]: https://github.com/jig-harness/jig/compare/v0.99.0...v0.100.0
[0.99.0]: https://github.com/jig-harness/jig/compare/v0.98.0...v0.99.0
[0.98.0]: https://github.com/jig-harness/jig/compare/v0.97.2...v0.98.0
[0.97.2]: https://github.com/jig-harness/jig/compare/v0.97.1...v0.97.2
[0.97.1]: https://github.com/jig-harness/jig/compare/v0.97.0...v0.97.1
[0.97.0]: https://github.com/jig-harness/jig/compare/v0.96.0...v0.97.0
[0.96.0]: https://github.com/jig-harness/jig/compare/v0.95.0...v0.96.0
[0.95.0]: https://github.com/jig-harness/jig/compare/v0.94.2...v0.95.0
[0.94.2]: https://github.com/jig-harness/jig/compare/v0.94.1...v0.94.2
[0.94.1]: https://github.com/jig-harness/jig/compare/v0.94.0...v0.94.1
[0.94.0]: https://github.com/jig-harness/jig/compare/v0.93.0...v0.94.0
[0.93.0]: https://github.com/jig-harness/jig/compare/v0.92.0...v0.93.0
[0.92.0]: https://github.com/jig-harness/jig/compare/v0.91.3...v0.92.0
[0.91.3]: https://github.com/jig-harness/jig/compare/v0.91.2...v0.91.3
[0.91.2]: https://github.com/jig-harness/jig/compare/v0.91.1...v0.91.2
[0.91.1]: https://github.com/jig-harness/jig/compare/v0.91.0...v0.91.1
[0.91.0]: https://github.com/jig-harness/jig/compare/v0.90.0...v0.91.0
[0.90.0]: https://github.com/jig-harness/jig/compare/v0.89.0...v0.90.0
[0.89.0]: https://github.com/jig-harness/jig/compare/v0.88.0...v0.89.0
[0.88.0]: https://github.com/jig-harness/jig/compare/v0.87.2...v0.88.0
[0.87.2]: https://github.com/jig-harness/jig/compare/v0.87.1...v0.87.2
[0.87.1]: https://github.com/jig-harness/jig/compare/v0.87.0...v0.87.1
[0.87.0]: https://github.com/jig-harness/jig/compare/v0.86.0...v0.87.0
[0.86.0]: https://github.com/jig-harness/jig/compare/v0.85.3...v0.86.0
[0.85.3]: https://github.com/jig-harness/jig/compare/v0.85.2...v0.85.3
[0.85.2]: https://github.com/jig-harness/jig/compare/v0.85.1...v0.85.2
[0.85.1]: https://github.com/jig-harness/jig/compare/v0.85.0...v0.85.1
[0.85.0]: https://github.com/jig-harness/jig/compare/v0.84.0...v0.85.0
[0.84.0]: https://github.com/jig-harness/jig/compare/v0.83.2...v0.84.0
[0.83.2]: https://github.com/jig-harness/jig/compare/v0.83.1...v0.83.2
[0.83.1]: https://github.com/jig-harness/jig/compare/v0.83.0...v0.83.1
[0.83.0]: https://github.com/jig-harness/jig/compare/v0.82.0...v0.83.0
[0.82.0]: https://github.com/jig-harness/jig/compare/v0.81.2...v0.82.0
[0.81.2]: https://github.com/jig-harness/jig/compare/v0.81.1...v0.81.2
[0.81.1]: https://github.com/jig-harness/jig/compare/v0.81.0...v0.81.1
[0.81.0]: https://github.com/jig-harness/jig/compare/v0.80.0...v0.81.0
[0.80.0]: https://github.com/jig-harness/jig/compare/v0.79.1...v0.80.0
[0.79.1]: https://github.com/jig-harness/jig/compare/v0.79.0...v0.79.1
[0.79.0]: https://github.com/jig-harness/jig/compare/v0.78.0...v0.79.0
[0.78.0]: https://github.com/jig-harness/jig/compare/v0.77.0...v0.78.0
[0.77.0]: https://github.com/jig-harness/jig/compare/v0.76.0...v0.77.0
[0.76.0]: https://github.com/jig-harness/jig/compare/v0.75.0...v0.76.0
[0.75.0]: https://github.com/jig-harness/jig/compare/v0.74.0...v0.75.0
[0.74.0]: https://github.com/jig-harness/jig/compare/v0.73.0...v0.74.0
[0.73.0]: https://github.com/jig-harness/jig/compare/v0.72.0...v0.73.0
[0.72.0]: https://github.com/jig-harness/jig/compare/v0.71.0...v0.72.0
[0.71.0]: https://github.com/jig-harness/jig/compare/v0.70.2...v0.71.0
[0.70.2]: https://github.com/jig-harness/jig/compare/v0.70.1...v0.70.2
[0.70.1]: https://github.com/jig-harness/jig/compare/v0.70.0...v0.70.1
[0.70.0]: https://github.com/jig-harness/jig/compare/v0.69.0...v0.70.0
[0.69.0]: https://github.com/jig-harness/jig/compare/v0.68.0...v0.69.0
[0.68.0]: https://github.com/jig-harness/jig/compare/v0.67.0...v0.68.0
[0.67.0]: https://github.com/jig-harness/jig/compare/v0.66.1...v0.67.0
[0.66.1]: https://github.com/jig-harness/jig/compare/v0.66.0...v0.66.1
[0.66.0]: https://github.com/jig-harness/jig/compare/v0.65.1...v0.66.0
[0.65.1]: https://github.com/jig-harness/jig/compare/v0.65.0...v0.65.1
[0.65.0]: https://github.com/jig-harness/jig/compare/v0.64.0...v0.65.0
[0.64.0]: https://github.com/jig-harness/jig/compare/v0.63.0...v0.64.0
[0.63.0]: https://github.com/jig-harness/jig/compare/v0.62.0...v0.63.0
[0.62.0]: https://github.com/jig-harness/jig/compare/v0.61.1...v0.62.0
[0.61.1]: https://github.com/jig-harness/jig/compare/v0.61.0...v0.61.1
[0.61.0]: https://github.com/jig-harness/jig/compare/v0.60.0...v0.61.0
[0.60.0]: https://github.com/jig-harness/jig/compare/v0.59.0...v0.60.0
[0.59.0]: https://github.com/jig-harness/jig/compare/v0.58.1...v0.59.0
[0.58.1]: https://github.com/jig-harness/jig/compare/v0.58.0...v0.58.1
[0.58.0]: https://github.com/jig-harness/jig/compare/v0.57.0...v0.58.0
[0.57.0]: https://github.com/jig-harness/jig/compare/v0.56.1...v0.57.0
[0.56.1]: https://github.com/jig-harness/jig/compare/v0.56.0...v0.56.1
[0.56.0]: https://github.com/jig-harness/jig/compare/v0.55.0...v0.56.0
[0.55.0]: https://github.com/jig-harness/jig/compare/v0.54.0...v0.55.0
[0.54.0]: https://github.com/jig-harness/jig/compare/v0.53.0...v0.54.0
[0.53.0]: https://github.com/jig-harness/jig/compare/v0.52.1...v0.53.0
[0.52.1]: https://github.com/jig-harness/jig/compare/v0.52.0...v0.52.1
[0.52.0]: https://github.com/jig-harness/jig/compare/v0.51.1...v0.52.0
[0.51.1]: https://github.com/jig-harness/jig/compare/v0.51.0...v0.51.1
[0.51.0]: https://github.com/jig-harness/jig/compare/v0.50.0...v0.51.0
[0.50.0]: https://github.com/jig-harness/jig/compare/v0.49.0...v0.50.0
[0.49.0]: https://github.com/jig-harness/jig/compare/v0.48.1...v0.49.0
[0.48.1]: https://github.com/jig-harness/jig/compare/v0.48.0...v0.48.1
[0.48.0]: https://github.com/jig-harness/jig/compare/v0.47.0...v0.48.0
[0.47.0]: https://github.com/jig-harness/jig/compare/v0.46.0...v0.47.0
[0.46.0]: https://github.com/jig-harness/jig/compare/v0.45.0...v0.46.0
[0.45.0]: https://github.com/jig-harness/jig/compare/v0.44.0...v0.45.0
[0.44.0]: https://github.com/jig-harness/jig/compare/v0.43.0...v0.44.0
[0.43.0]: https://github.com/jig-harness/jig/compare/v0.42.0...v0.43.0
[0.42.0]: https://github.com/jig-harness/jig/compare/v0.41.0...v0.42.0
[0.41.0]: https://github.com/jig-harness/jig/compare/v0.40.0...v0.41.0
[0.40.0]: https://github.com/jig-harness/jig/compare/v0.39.0...v0.40.0
[0.39.0]: https://github.com/jig-harness/jig/compare/v0.38.0...v0.39.0
[0.38.0]: https://github.com/jig-harness/jig/compare/v0.37.3...v0.38.0
[0.37.3]: https://github.com/jig-harness/jig/compare/v0.37.2...v0.37.3
[0.37.2]: https://github.com/jig-harness/jig/compare/v0.37.1...v0.37.2
[0.37.1]: https://github.com/jig-harness/jig/compare/v0.37.0...v0.37.1
[0.37.0]: https://github.com/jig-harness/jig/compare/v0.36.0...v0.37.0
[0.36.0]: https://github.com/jig-harness/jig/compare/v0.35.2...v0.36.0
[0.35.2]: https://github.com/jig-harness/jig/compare/v0.35.1...v0.35.2
[0.35.1]: https://github.com/jig-harness/jig/compare/v0.35.0...v0.35.1
[0.35.0]: https://github.com/jig-harness/jig/compare/v0.34.0...v0.35.0
[0.34.0]: https://github.com/jig-harness/jig/compare/v0.33.1...v0.34.0
[0.33.1]: https://github.com/jig-harness/jig/compare/v0.33.0...v0.33.1
[0.33.0]: https://github.com/jig-harness/jig/compare/v0.32.1...v0.33.0
[0.32.1]: https://github.com/jig-harness/jig/compare/v0.32.0...v0.32.1
[0.32.0]: https://github.com/jig-harness/jig/compare/v0.31.1...v0.32.0
[0.31.1]: https://github.com/jig-harness/jig/compare/v0.31.0...v0.31.1
[0.31.0]: https://github.com/jig-harness/jig/compare/v0.30.0...v0.31.0
[0.30.0]: https://github.com/jig-harness/jig/compare/v0.29.0...v0.30.0
[0.29.0]: https://github.com/jig-harness/jig/compare/v0.28.1...v0.29.0
[0.28.1]: https://github.com/jig-harness/jig/compare/v0.28.0...v0.28.1
[0.28.0]: https://github.com/jig-harness/jig/compare/v0.27.1...v0.28.0
[0.27.1]: https://github.com/jig-harness/jig/compare/v0.27.0...v0.27.1
[0.27.0]: https://github.com/jig-harness/jig/compare/v0.26.0...v0.27.0
[0.26.0]: https://github.com/jig-harness/jig/compare/v0.25.0...v0.26.0
[0.25.0]: https://github.com/jig-harness/jig/compare/v0.24.0...v0.25.0
[0.24.0]: https://github.com/jig-harness/jig/compare/v0.23.0...v0.24.0
[0.23.0]: https://github.com/jig-harness/jig/compare/v0.22.0...v0.23.0
[0.22.0]: https://github.com/jig-harness/jig/compare/v0.21.0...v0.22.0
[0.21.0]: https://github.com/jig-harness/jig/compare/v0.20.0...v0.21.0
[0.20.0]: https://github.com/jig-harness/jig/compare/v0.19.1...v0.20.0
[0.19.1]: https://github.com/jig-harness/jig/compare/v0.19.0...v0.19.1
[0.19.0]: https://github.com/jig-harness/jig/compare/v0.18.3...v0.19.0
[0.18.3]: https://github.com/jig-harness/jig/compare/v0.18.2...v0.18.3
[0.18.2]: https://github.com/jig-harness/jig/compare/v0.18.1...v0.18.2
[0.18.1]: https://github.com/jig-harness/jig/compare/v0.18.0...v0.18.1
[0.18.0]: https://github.com/jig-harness/jig/compare/v0.17.0...v0.18.0
[0.17.0]: https://github.com/jig-harness/jig/compare/v0.16.1...v0.17.0
[0.16.1]: https://github.com/jig-harness/jig/compare/v0.16.0...v0.16.1
[0.16.0]: https://github.com/jig-harness/jig/compare/v0.15.0...v0.16.0
[0.15.0]: https://github.com/jig-harness/jig/compare/v0.14.0...v0.15.0
[0.14.0]: https://github.com/jig-harness/jig/compare/v0.13.0...v0.14.0
[0.13.0]: https://github.com/jig-harness/jig/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/jig-harness/jig/compare/v0.11.0...v0.12.0
[0.11.0]: https://github.com/jig-harness/jig/compare/v0.10.0...v0.11.0
[0.10.0]: https://github.com/jig-harness/jig/compare/v0.9.1...v0.10.0
[0.9.1]: https://github.com/jig-harness/jig/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/jig-harness/jig/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/jig-harness/jig/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/jig-harness/jig/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/jig-harness/jig/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/jig-harness/jig/compare/v0.3.0...v0.5.0
[0.3.0]: https://github.com/jig-harness/jig/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/jig-harness/jig/compare/v0.1.1-review-pilot...v0.2.0
[0.1.1-review-pilot]: https://github.com/jig-harness/jig/compare/v0.1.0-review-pilot...v0.1.1-review-pilot
[0.1.0-review-pilot]: https://github.com/jig-harness/jig/releases/tag/v0.1.0-review-pilot
