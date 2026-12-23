# The jig-harness.dev website: design

**What problem this solves.** Jig's practices, skills and adoption paths live
in a few hundred Markdown files. A reader evaluating Jig for a team, or a
maintainer adopting it in a repository, has to find their way through the
repository to learn what Jig is, how far to take it and what to do first.
The site gives both readers a way in: a short path for the evaluator (what
Jig is, what it never does, how far a team should go) and dense, linkable
reference pages for the maintainer (every module, skill, principle and
term), all rendered from the repository's own documents so they cannot
disagree with them.

This is the design of [plan](plan.md) items 18 and 52. The site is built and
deployed, open to every reader and to search engines. A maintainer accepted
the [Relay design](prototypes/relay-website/README.md) and approved the
contract below on 2026-12-23. The new site is being built under item 52, in
the [build order](#build-order) below.

## How it works

### The message: the delivery line

A coding agent takes an issue to a pull request that is ready to merge, or
stops with a question. A person decides what to build, answers the question
and merges. The site says so in these words, and the home page opens on
them:

> **From issue to merge.**
>
> Give a coding agent an issue. Jig puts your team's rules, tests and review
> to work on every change. The agent can fix a failed check, or stop and ask
> you a question. You decide when to merge.

Two steps are the spine of the site
([ADR-0016, v1.17](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)):

> **In your session.** You start an agent on your own machine. It follows
> your repository's rules, builds the change and works through review. No
> server runs.
>
> **With a hub.** A server your team runs hands out the work, on one machine
> or many. It starts work by itself and brings you the decisions that are
> yours.

A page may describe what the hub does on `main`. Wherever it does, it
carries the hub's status:

> The hub runs Jig's own development and has no public release. The version
> you can install, v0.442.6, runs Jig in your session.

The build reads the version in that sentence from the repository; nobody
types it into a page. What is not built stays marked as planned.

These rules bind every page:

- "Software factory" stands neither in the headline nor in the opening.
- No page claims savings, returns, customers, compliance, or
  self-improvement without a person.
- An outcome has one primary explanation. Other pages link to it.
- The opening describes the default, where a person merges. An eligible
  repository can [delegate a merge at a certified
  head](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md).
- An example authorizes no action, and does not promise that work finishes
  without help.

### The site map

| Menu | Pages | Reader and question |
|------|-------|---------------------|
| **Home** `/` | One change from issue to merge, two steps, audit link | Evaluator: what does Jig do, and who merges? |
| **How it works** `/factory/` | Overview, Architecture (new, `/factory/architecture/`), The line, With a hub, Deciding what to build, What it stands on, What you get, Why Jig (new, wave 2) | Evaluator: what runs where, and who decides? |
| **Dashboard** `/dashboard/` (new) | Pictures; in wave 2 a demo and Today | Evaluator: what will I see and do? |
| **Models and learning** `/models-and-learning/` (new, wave 2) | Overview, The learning loop | Evaluator: how is a model chosen, and how does Jig improve? |
| **Security** `/security/` (new, wave 2) | One page | Head of information security (CISO): what can an agent reach, and what is missing? |
| **Adopt** `/adopt/` | Getting started, the guides, the plugin, configuration, extending, mechanisms | Adopter: how do I start? |
| **Docs** `/docs/` (new) | Index of all reference pages, what's new and statistics | Adopter, agent: where is the exact rule? |

- **Waves.** Wave 1 brings home, the menu, Docs, Architecture and the
  Dashboard page with its pictures. Wave 2 brings the Dashboard's demo and
  Today, Models and learning, Security, and Why Jig.
- **Menu.** The entries keep the order of the table, and the logo leads
  home. An entry or a page joins the menu in the change that makes it live.
- **Addresses.** Every page keeps its address, the ones under `/factory/`
  included. "With a hub" is at `/factory/unattended/`.
- **Places.** Features is "What you get" under How it works. Modules,
  Skills, Principles, Glossary and the Protocol are under Docs. The learning
  loop is under How it works until Models and learning is live, then there.
  The ways to use Jig are in Adopt.
- **Retired.** No page shows the pictures or text of the retired dispatch
  dashboard.
- **Must not break.** Forwards from old factory addresses, the Markdown
  copies, `llms.txt`, `/search.json`, `/glossary.json` and the Protocol's
  data addresses.

### The home page

The home page shows one change from issue to merge, the two steps, the hub's
status and a visible **"Start with an audit"** link to the adoption page's
audit instructions. The first screen answers what Jig does and who merges.

The change is a single export. A comma in a name creates an extra field.
The reader sees the failed check, the repaired row and the review of the new
revision, then the decision to merge. A new commit needs fresh evidence. The
[station mapping](prototypes/relay-website/README.md#one-change) connects
each frame to the complete line. The steps are illustrative and labelled as
such. A recorded run used as evidence carries its source and date and lives
on the line page. It is no evidence of unattended starts unless the recording
shows them.

| Material | Where it lives |
|----------|----------------|
| Feature problems, feature grid and the whole capability list | `/features/` |
| Recorded run, full station table, actor matrix and handoffs | `/factory/line/`; the factory overview links the other factory pages |
| What the dashboard shows, and what a person can do in it | `/dashboard/` |
| Hub operation, accounts, restarts, notices and operating limits | `/factory/unattended/`, with status labels from the inventory below |
| Scaffolding jobs, module map and enforcement ladder | `/factory/scaffolding/`, `/modules/` and the principles pages |
| Profile comparison, ways to adopt, setup instructions and audit example | `/adopt/` and its guides; the home page keeps the direct audit link |
| Full list of limits and platform requirements | `/factory/` and the relevant adoption reference; home keeps that a person merges and that decisions can stop the work |

### Capability placement and claim status

The inventory is the site's truth boundary. **Shipped** means the
named tooling or practice exists; it is not a claim that all of its open
extensions are built. A shipped row names its source rather than inventing
an open plan item. **Planned** rows name their open [plan](plan.md) item, or
its Later group. The page work checks these against the checkout it
builds and keeps each planned addition in its feature's **On the roadmap**
field.

The two steps order the inventory. What works in your session also serves
work a hub hands out; the rows under "With a hub" need the hub, or name the
release whose standalone dispatcher did the same.

| Step | Capability | Status and evidence or open work |
|------|------------|----------------------------------|
| In your session | Agents file issues after duplicate search and label validation; a person starts pickup; agents build, open, review, repair CI or conflicts, and stop ready or for a decision | Shipped: `file-issue`, `do-item`, `work-batch`, `drive-pr`, `resolve-review-comments`, `resolve-conflicts`, `fix-ci`; [delivery lifecycle](../docs/LIFECYCLE.md) |
| In your session | Apply the item's model route to its implementer and record it on the pull request | Planned: recording it on the pull request, [#1319](https://github.com/jig-harness/jig/issues/1319); deriving and reporting the route, and applying it in a dispatched pass behind declared rules, are shipped |
| In your session | The drive's CI-repair round invoking `fix-ci` | Planned: Later; the drive's own repair round and the standalone `fix-ci` skill are shipped |
| In your session | Launch guard and a view inside Orca of what waits for a person | Shipped: the [Jig plugin for Orca](orca-integration.md#the-jig-plugin-for-orca) (launch guard, status bar, inbox panel); planned: item 34's answer picks (the panel merge button is retired; Relay covers pinned merges) |
| In your session | An audit of where it stands, and repository code statistics | Shipped: `audit`, `code-stats`; planned additions: items 8 and 20 |
| In your session | Review in tiers and an arbiter for contested findings | Shipped: `review`, `change-areas`, `github-actions`, `review-arbiter`; more lenses planned: item 23; catalog-derived drive and CI checks planned: Later |
| In your session | Lessons kept and significant misses turned into checks | Shipped: `reflect`, `review-reflections`, `promote-memory`, M8; Notion live verification planned: item 7; Jira reflection store planned: Later |
| In your session | Decisions recorded, found and turned into rules; sourced explanations | Shipped: `adr`, `decide`, `explain`, M5 |
| In your session | Design and planning grounded in the repository | Shipped: M6 templates, `red-team`, `design-brief-builder`; greenfield kickoff planned: item 3; epic planning on the tracker planned: Later |
| In your session | Change notes and releases without shared changelog edits | Shipped: `changelog`, M16; several artifacts and other CI templates planned: item 21 |
| In your session | Workspaces for concurrent agents, and bounded cleanup | Shipped: M12, workspace tools and `jig gc`; Herdr live checks planned: [#1310](https://github.com/jig-harness/jig/issues/1310); collection extensions planned: item 24; other runtime lifecycles planned: Later |
| In your session | Documents that state what is true | Shipped: `docs`, `descar`, `programmatic-execution`, M4 |
| In your session | Practices as tool-independent rules, modules, adoption guides, observable maturity levels and profiles | Shipped: [module catalog](../modules/README.md), [profiles](../profiles/README.md); a team adopts one module at a time |
| In your session | Gates with tests, an enforcement ladder, generated-file checks, pipeline economy and testing tiers | Shipped: M1, M2, M13 and M14; [reference gates](../FEATURES.md#gates-that-ship-with-their-tests-each-on-a-named-rung) |
| In your session | Context, verification and knowledge supplied by instructions, glossary, decisions, change areas and task records | Shipped: M0, M3, M4, M5, M6, M7, M8, M9 and M10; [scaffolding](../FACTORY.md#what-it-stands-on) |
| In your session | Configuration read in layers, extension interfaces and a skill finder | Shipped: [configuration](../plugin/CONFIGURATION.md), [extensions](../plugin/EXTENDING.md), `jig`; remaining assumed values planned: item 10; `init` planned: item 26 |
| In your session | Tracker adapters for GitHub Issues, Linear and Jira | Shipped: [tracker interface](../plugin/EXTENDING.md#issue-tracker) |
| In your session | An installed, readable account of the factory's operating rules: the Jig Protocol | Shipped: [the Jig Protocol](../plugin/protocol/README.md), rendered at `/protocol/` |
| With a hub | Dispatcher pickup, re-arm after a usage limit or answered question, re-drive of a stale pull request, and repository follow-up | The timer-driven [dispatcher](../plugin/README.md#the-dispatcher) belongs to `v0.442.5`. For hosted pickup and pull-request work, see the [Hub operator guide](../packages/hub/README.md). The [`followup`](../plugin/skills/followup/README.md) skill still ships. |
| With a hub | Accounts and caps, guarded recovery proposals, notifications, dispatch labels, serialized areas, outcome log | The standalone implementation shipped in `v0.442.5`. For the hosted controls, see [runner limits and host setup](../packages/hub/README.md#run-work-on-a-host). |
| With a hub | Mechanically held pass boundaries and each need settled at its source | Planned: item 50 (pass trust boundary mechanisms shipped; accepted risks in [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)) |
| With a hub | One place to watch and steer the line | Relay serves Work, Merge, Inbox, Queue and Health on the Hub. Item 42 tracks the remaining work. |
| With a hub | Hub across machines and dispatchers | Designed in [control-plane.md](control-plane.md) and [hosted-hub.md](hosted-hub.md) (retired plan item 49). |
| With a hub | Delegated merge | Opt-in [policy](../plugin/CONFIGURATION.md#delegated-merge) available. Enabling it on Jig is separate work under item 9 |
| With a hub | Plain-process sessions, independent of a workspace runtime | Shipped in the standalone dispatcher of `v0.442.5` ([dispatched-sessions.md](dispatched-sessions.md)); on `main` the host dispatcher runs isolated harness attempts directly |

The features page links to the pages that explain pickup and the hub
instead of retelling them. Module detail, including deployment, security and
process measurement, stays in the module catalog.

### The accepted design

A maintainer accepted the [Relay design](prototypes/relay-website/README.md)
on 2026-12-23, recorded on
[#1066](https://github.com/jig-harness/jig/issues/1066). There is no further
prototype round. The [scorecard](prototypes/relay-website.scorecard.md)
leaves two checks to the page work. Contrast over moving parts is an
acceptance criterion of
[#1067](https://github.com/jig-harness/jig/issues/1067). External links are
opened and checked in the pull request of each page that carries them, since
the build checks only links within the site. Where the prototype
and this document differ, this document decides. A diagram or screenshot
does not establish that a capability ships.

The site is one, with shared navigation and search. A reader can move from a
review example to the configuration field that limits review rounds and back.
The prototype's interactive guides and its
[configuration builder](prototypes/relay-website/builder/README.md) come
after wave 2, under
[#231](https://github.com/jig-harness/jig/issues/231).

### The parser contract

The copy and the parsers that consume it change together, in one pull
request. The visitor-page work must:

- Replace `readme.ts`'s statement-then-bold-tagline assumption with an
  explicit opening: the headline and the text under it. Adjust
  `ReadmeOpening`, the `index.astro` consumer and `data.test.ts` together.
  A missing promise fails the parser; the old tagline is not retained just
  to satisfy a test.
- Replace the old factory-first shape, its colon-ended jobs lead and its
  scaffolding list with the message and its two steps.
  Tests assert the work item, reviewed pull request, possible decision stop
  and human merge, rather than the previous heading or paragraph count.
- Move “Ways to use” out of home's contract. Remove the four-entry assertion
  and `WAY_PLATES`' positional dependency when those choices move to
  adoption. Preserve any remaining reader of those fields explicitly.
- Update `factory.ts` and its tests if the accepted FACTORY.md headings or
  ordering change. They locate sections by heading prefix and paragraphs
  by starting phrases. Keep the station ids, actor mappings, handoffs,
  roadmap links and existing anchor redirects valid; do not weaken tests
  to accept missing factory data.
- Keep FEATURES.md's problem, skills, practice and On the roadmap fields
  parseable, extending `features.ts` and its tests if a feature's step needs
  a field. The On the roadmap field holds what is not built. A feature that
  describes the hub carries the hub's status.
- Update navigation, search, Markdown twins, `llms.txt`, repository-link
  routing and anchor tests for moved content, so human and agent readers
  receive the same message. The [Protocol maintainer reference's rendering
  overview](../tools/protocol/README.md#how-the-site-renders-the-chapters)
  defines its renderer's source paths, and [Page types](#page-types) defines
  the chapter slugs; preserve those contracts when adding route mappings.
- Run the parser tests, site types and build/link checks as well as
  `bun run gates`. `scripts/check-voice.ts` holds the visitor documents;
  review holds the copy in `website/src`. Advance the site's sync record
  only through the website-sync procedure; the existing
  [sync-record fix](https://github.com/jig-harness/jig/issues/989) remains
  separate from this design.

### One source: the repository's documents

`website/` is an Astro project of its own (its own `package.json` and
lockfile). Every page is rendered at build time from the repository's files;
nothing the site states is typed twice. Those documents are therefore the
site's copy, and are written for its readers rather than for Jig's
maintainers ([AGENTS.md § Writing conventions](../AGENTS.md#writing-conventions-mandatory)).

- **Parsers** in `website/src/lib/data/` read each kind of document into the
  parts its page lays out: a module README into its problem, invariant,
  three levels, adoption steps, status and mechanics sections; the criteria
  YAML; `profiles.yaml` with the profiles README; FACTORY.md into its jobs,
  levels and stations; FEATURES.md into a feature per section with its
  skills, modules and roadmap items; the plugin README's skill tables; the glossary; the
  changelog and roadmap; M8's flywheel. `website/src/lib/data/index.ts`
  loads each once per build. The one figure no document holds, Jig's own
  code statistics, comes from running the code-stats skill's script with
  `--json` on the checkout being built (`code-stats.ts`): nothing is
  committed, so no snapshot goes stale or conflicts between pull requests,
  and a failed run or a report shape other than `code-stats/v1` fails the
  build. The parsers are pure functions over text, and
  `data.test.ts` runs them against the real files, so a document whose
  structure a page relies on cannot change shape unnoticed.
- **Rendering**: whole documents go through Astro's content collection
  (`src/content.config.ts`); fragments (an invariant, a table cell) through
  `src/lib/markdown.ts`, with the same plugins:
  - `remark-repo-links.ts` resolves every link from the document's own
    path (`routes.ts`): a file the site has a page for links to that page, a
    glossary link to the term its text names (as a term whose definition
    opens in place), anything else to the file on GitHub. An anchor alone
    links to the heading on its own document's page, under the id that page
    gives it. A link whose text is a bare file name reads as the page's name.
  - `rehype-blocks.ts` gives code blocks a language label and a Copy button,
    and makes tables scroll on a narrow screen.
- **Build**: `bun run build` builds the site and runs `scripts/check-links.ts`, which
  reads each page's links and ids with an HTML parser, resolves every link
  against its page, and fails on any site link to a missing page or anchor,
  and on a built file that sets its own base URL, whose links it does not
  resolve.

### Page types

| Route | Source | What the page adds |
|-------|--------|--------------------|
| `/` | README.md, FACTORY.md | one change from issue to merge, the two steps, the hub's status and the audit link |
| `/dashboard/` (wave 1) | the dashboard on `main` | pictures of Work, Merge, Inbox, Queue and Health on desktop and phone, in both themes, under the hub's status; what a person with a grant can do |
| `/docs/` (wave 1) | the route and document indexes | the index of all reference pages, what's new and statistics |
| `/models-and-learning/` (wave 2) | to be named by the page's pull request | how a model is chosen and how Jig improves, each point with its gap |
| `/security/` (wave 2) | to be named by the page's pull request | what an agent can reach and what is missing, each point with its gap |
| `/features/` | FEATURES.md, the plugin README's skill tables, ROADMAP.md, FACTORY.md | what a team gets: the intro beside its plate, an at-a-glance card per feature (its plate, its problem line, number, title and skill chips) linking to its section, then one section per feature: its problem line as a quotation, its prose beside its plate, the skills that run it as actor chips, the modules that state the practice as chips, the factory stations its skills run linked into `/factory/`, and what is on the roadmap as roadmap chips beside each entry |
| `/modules/` | modules/README.md, profiles.yaml | the full map: every module at three levels, in id order, with a profile switch, scaffolding jobs and the skills that run each |
| `/modules/<Mn>/` | the module README, its criteria YAML, its mappings.md | three numbered parts (the idea, the practice by level with the audit's criteria, the mechanics folded), the CI-provider switch for the mappings, and a rail: commands, scaffolding job, target per profile, adoption order |
| `/modules/<Mn>/mappings/` | mappings.md | the whole file, for links that name it |
| `/factory/` | FACTORY.md | the overview: the problem in three sentences, figure 1 (stations on the scaffolding, above the platform, with the dispatcher's rail under the line), the factory's pages one card each, figure 2 (every station, who runs it and what it hands on, inside the learning loop, with the line's two rails: a person merges, and the dispatcher starts stations), figure 3 (every actor by every station, the dispatcher's row among them), the two parts side by side, what stays with a person and what the platform supplies |
| `/factory/architecture/` (wave 1) | [hub architecture](../docs/architecture/hub.md), its flows and the hub's tests | what runs where and who decides: the two steps side by side, then stepped figures |
| `/factory/line/` | FACTORY.md | the line: its stations as a row with handoffs and its two rails, the pull-request loop in text, the station table, and what is on the roadmap; `/factory/execution/`, its address before, forwards to it |
| `/factory/unattended/` | FACTORY.md | with a hub: the hub's status, what the hub starts and what it brings to a person, what it never does, and what is on the roadmap |
| `/factory/design/` | FACTORY.md | deciding what to build: the stages as a row with handoffs, the stages in text, and the skills that run them |
| `/factory/scaffolding/` | FACTORY.md, CONFIGURATION.md | what it stands on: the jobs with the modules that build each, when each verification module acts along a session, running many agents at once, and what Jig provides: the configuration layers and the tracker interface |
| `/factory/learning-loop/` | FACTORY.md, M8's README | the loop that sharpens it: the miss-to-lens flywheel step by step, its two companion cycles, and what triggers reflection |
| `/adopt/` | plugin/README.md | getting started: the prompt that hands the setup to an agent, then the stations from nothing installed to a first audit, then the guides for an existing repository and a new project |
| `/adopt/existing/`, `/adopt/greenfield/` | adoption/*.md, profiles | the guides with the plan rail: the chosen profile's modules in order, linked to their levels, and a hand-off link that keeps the profile (`?profile=`) |
| `/adopt/plugin/`, `/adopt/configuration/`, `/adopt/extending/`, `/adopt/mechanisms/` | plugin/README.md, CONFIGURATION.md, EXTENDING.md, MECHANISMS.md | the plugin README's sections getting started does not render; the configuration reference; the extending guide; the map of the deterministic and reasoned parts |
| `/skills/`, `/skills/<name>/`, `/skills/<name>/skill/` | plugin README tables, each skill's README or SKILL.md | what each skill runs (stations and modules), the stations no skill runs, each skill's own page, and its agent contract where the page is its README |
| `/protocol/`, `/protocol/<chapter>/` | the Jig Protocol's index and generated chapter Markdown in `plugin/protocol/`; existing chapter filename stems are the agreed slugs | reference under Docs: the index links to each chapter; each chapter has a status badge, prose and tables with a link target per value. Data is published at `/protocol/<chapter>/v<version>/data.json`, and schemas at `/protocol/<chapter>/v<version>/schemas/<filename>.json`, for the current version only (an earlier version is withdrawn), as the Protocol maintainer reference's rendering overview defines |
| `/principles/`, `/principles/<n>/` | principles/ | the index shows each principle's statement and the first paragraph of its why, with a link to where it is visible on the site; each principle's page has its statement, why and consequences; principle 4 draws the ladder |
| `/glossary/` | GLOSSARY.md | every term in its group, an anchor per term, a find filter |
| `/whats-new/` | CHANGELOG.md, ROADMAP.md | every release beside the roadmap, each item foldable and anchored (`#rm-item-<n>`) |
| `/stats/` | the code-stats skill's `--json` report, run by the build on the commit it builds | what Jig's own repository is made of, for transparency and as an example of the skill: headline figures (files, lines of code, the test-to-code ratio, the unclassified share), then a table per dimension with a bar per row: the areas in their rule order, the kinds, the languages with the most lines of code, and every module (each skill, plugin component, practice module and tool), sortable and filtered by the folder that holds it, a skill or a practice module linked to its page; the commit and date it counted. Totals only: no file path and no HTML report |
| `/glossary.json`, `/search.json` | the same data | term definitions for the popovers, and the search index |

### The design system

Follow [Relay](prototypes/relay-website/language.html). Keep Jig's existing
jaws, square and wordmark. Use Relay's typography, theme tokens and station
symbols on every page. Pair color with a shape and words.

**Motion.** These rules bind every figure:

- A figure moves only when the reader steps it. Nothing loops and nothing
  plays by itself.
- With reduced motion a step changes without movement.
- Every figure reads as a still, and all its steps read in order without
  JavaScript.
- Each step works by keyboard, and its sentence reaches a screen reader.
- Text and shapes meet [WCAG](../GLOSSARY.md) 2.2 AA contrast in both themes,
  also over moving parts.

The conventions below describe the deployed site, including its plates and
model. They hold for a page until its Relay version replaces it; where they
differ from Relay or the motion rules, a new page follows those.

- **Palette**: the tokens at the top of `website/src/styles/global.css`,
  light and dark; the site follows the reader's system setting and a switch
  in the header overrides it. Every color on the site is a token, and every
  text pair meets the [WCAG](../GLOSSARY.md) 2.2 AA contrast minimum in both
  themes.
- **Type**: the system serif for headings and the system sans for text, no
  web font; the mono stack for commands, ids and paths.
- **Shared components** (`website/src/components/`): the level glyph (three
  rising bars), the rung mark (half or full square), the status mark (a key
  cap holding the actor's glyph: `/` a skill, `@` an agent, `>` a tool; a
  silhouette for a person; a dashed cap for work on the roadmap), the actor
  chip (the same glyph before the actor's name, opening what it does on
  hover; a link to a skill, the agent or a tool in rendered Markdown opens
  the same popover and draws the glyph when its text is the bare name),
  module chips, the actor line, the station box, the cross-section figure,
  the station-by-actor matrix, the module map, the plan rail, the side
  index, the ladder, the section head, the plate.
  A page that opens with a plate beside its intro uses `.intro-row` and
  `.intro-plate` (`global.css`); the plate drops out below 1000 pixels.
  Adding `bleed` to the row makes the plate a
  [bleed](../GLOSSARY.md) hero: larger, behind the
  intro, its frame reaching past the window's right edge and feathered on
  its left, right and lower edges so the drawing eases into the page from
  beyond it (the factory overview and What you get use it). A plate that
  fills more of its own frame sets a smaller `--bleed-w` (its width) and
  `--bleed-shift` (the share of it past the window's edge) on the row, so
  its drawing still ends inside the window. The home page's hero sets its
  figure beside the text instead of bleeding it, and that figure is the
  [jig model](../GLOSSARY.md) (`JigModel.astro`, `scripts/jig-model.ts`):
  the model in `public/models/doweling-jig.glb`, drawn by three.js as paper
  faces with ink edges and silhouettes in the page's own tokens, so it
  follows the theme like a plate; the first stretch of scrolling
  (`--seq-len`, from the top of the document) scrubs its `close` clip, and
  a fine pointer swivels it a few degrees. The still `jig-still` plate, the
  model's own first frame captured by `website/scripts/jig-still.ts`,
  stands in its place until the first frame is drawn, so the model takes
  over unseen, and stays under reduced motion, without WebGL or JavaScript,
  and in a window narrower than 1000 pixels, where the script does not
  load; it loads on that page alone. The model's sources
  and how to rebuild it are in `website/models/doweling-jig/`. The page's foot is the
  mirror of the hero: the `slab` plate rising from the lower edge of the
  closing band, feathered on its upper and left edges and cut by the
  footer, so the page stands on it.
  Each closed set (levels, rungs, actors, scaffolding jobs) has one mapping
  site-wide and is never told apart by color alone.
- **Navigation**: the header stays at the top of the window. A section with
  pages of its own lists them under its entry in `NAV`
  (`website/src/lib/site.ts`); the header opens that list under the entry on
  hover or keyboard focus, and on each of the section's pages holds it as a
  bar below itself, the current page marked, so the reader sees where they
  are among the section's pages however far they scroll.
  [The site map](#the-site-map) sets the entries and their order. An address
  a factory page or anchor had before forwards to where that part is now
  (`website/src/lib/factory-anchors.ts`).
  A page's own index of its sections or of its family's pages (the skills,
  the principles) is the side index, one design wherever it appears; a
  list taller than the window scrolls within it. Sticky rails and anchor
  jumps stop below the header through `--sticky-top` (`global.css`).
- **Marks**: the frame mark (`public/brand/jig-frame-*.svg`, inlined in the
  header so it follows the theme), and the square marks without letters for
  favicons and avatars (`public/brand/jig-mark-{light,dark,accent,adaptive}.svg`,
  with 512-pixel PNGs of the first three; the adaptive one, which follows the
  reader's theme, is the favicon, and the accent one on a square background
  is `public/apple-touch-icon.png`).
- **Plates** (`public/plates/*.webp`, drawn by `Plate.astro`): line drawings
  in the manner of a 19th-century patent engraving, one subject each, no
  text. Each file is an alpha mask, black ink on transparent, and the
  component masks it onto the ink token at a set tone, so a plate follows
  the theme like text does and needs no light and dark pair. Plates
  decorate: every fact beside one is in the text, so they are hidden from
  assistive technology. [§ Drawing a plate](#drawing-a-plate) has the recipe.
  Which plate stands beside which feature is the site's choice, kept in
  `FEATURE_PLATES` (`website/src/lib/data/features.ts`) by the feature's
  heading id; the tests check every feature has one and every plate is drawn.
- **Shots**: pictures of the dashboard, for the Dashboard page. One command
  remakes all of them from the real app with invented data, never a person's,
  on desktop and phone in both themes. Each carries its date, its alt text
  and the label "Jig's dashboard on `main`, sample data."

### Drawing a plate

A plate is generated by an image model from a fixed style preamble and a
one-sentence subject, then converted to a mask. The preamble, verbatim:

> A monochrome technical illustration in the style of a 19th-century patent
> drawing: clean black ink lines on a pure white background, fine
> cross-hatching for shading, no color, no gradients, no shadows, no
> background scene. No text, letters, numbers, labels or captions anywhere
> in the image. Flat orthographic view, centered, with wide empty margins
> around the subject.

Set the aspect ratio in the model's options, not in the prompt, and keep the
style across plates by passing an accepted plate as the reference image. The
subjects:

| Plate | Where | Subject |
|-------|-------|---------|
| `jig-still` | the home page's hero, the still in the model's place, 9:10 | not drawn by the image model: the jig model's own first frame, captured from the running site by `website/scripts/jig-still.ts` (`bun run jig-still <url>` in `website/`, after any change to the model, its camera or its engraving) and converted as a plate |
| `hall` | the factory page's intro, 16:9 | a side-elevation cross-section of a small industrial hall: seven identical workbenches on a mezzanine, the mezzanine on a lattice of scaffolding, a foundation slab with pipes below |
| `map` | the Context job, 1:1 | a surveyor's map unrolled on a table, held flat by two brass weights, a compass rose on the map and a folding ruler beside it |
| `gauge` | the Verification job, 16:9 | a pair of steel vernier calipers measuring a small machined part, next to a cylindrical go/no-go plug gauge standing upright |
| `catalog` | the Knowledge job, 1:1 | a wooden card-catalog cabinet of twelve drawers in three rows of four, one drawer pulled open to show index cards with tabs, label holders empty |
| `drafting` | deciding what to build, 16:9 | a drafting table tilted toward the viewer with a T-square, compasses, a set square and a half-finished mechanical drawing pinned at the corners |
| `line` | the line, 3:1, and the unattended page's intro until `escapement` is drawn | a straight conveyor line in side elevation with seven small work stations along it, each a bench with a different hand tool, and a return belt underneath running back to the first station |
| `flywheel` | the loop that sharpens it, 16:9 | a large cast-iron flywheel on a bearing stand, belt-driven, with a centrifugal ball governor beside it |
| `lever` | what stays with a person, 16:9 | a human hand gripping a tall lever on a cast-iron control stand, the lever set to one of three notched positions |
| `slab` | what the platform supplies, 16:9 | a building foundation in section: a concrete slab on driven piles, with service conduits and a drainage pipe passing through it |
| `engine` | the 404 page, 16:9 | the preamble alone, with no subject |
| `lattice` | behind sunk bands, a 1:1 tile | a seamless repeating tile of a faint isometric scaffolding lattice: thin poles, ledgers, diagonal braces and couplers in thin even lines, continuing across all four edges |
| `toolwall` | the features page's intro, 16:9 | a pegboard tool wall with tools hung above their painted outlines, two outlines empty |
| `theodolite` | feature 1, an audit of where you stand, 1:1 | a surveyor's theodolite on a tripod with a folded measuring staff |
| `crate` | feature 2, a work item carried from pickup to merge, 1:1 | a tagged wooden crate on a roller conveyor |
| `sieves` | feature 4, review in tiers with an arbiter, 1:1 | three stacked sieves over a tray, a balance scale beside them |
| `ratchet` | feature 5, a learning loop built into the process, 1:1 | a ratchet wheel with its pawl engaged |
| `ledger` | feature 6, decisions recorded, found again, turned into checks, 1:1 | an open bound ledger with a ribbon, a hand stamp and ink pad |
| `pantograph` | feature 7, design and planning grounded in the repository, 1:1 | a pantograph copying a small drawing larger on a drawing board |
| `stepladder` | feature 8, gates that ship with their tests, 1:1 | a five-rung stepladder with a plug gauge on its top step |
| `spindle` | feature 9, change notes and a changelog, 1:1 | a desk spindle holding a stack of impaled notes, one note waiting |
| `bays` | feature 10, workspaces for many agents on one machine, 1:1 | a long bench divided into four bays, each with a vise and a lamp |
| `stencils` | feature 11, one configuration file read in layers, 1:1 | three stacked stencil plates with offset openings |
| `scraper` | feature 12, documents that say what is true now, 1:1 | a drawing board with an erasing knife and its shavings |
| `wrenches` | feature 13, adopt one module at a time, 1:1 | three sizes of one wrench on a pegboard, a hand taking the middle one |
| `footing` | not yet drawn: the home page's foot, 3:1, in place of `slab` | a wide cross-section of the ground under a building: a concrete slab on driven piles, service pipes and conduits running the width of the drawing beneath it, and a scaffolding lattice standing on the slab at the right, cut by the drawing's upper edge |
| `escapement` | not yet drawn: the unattended page's intro, 16:9, in place of `line` | a clockwork escapement driving a long shaft through three bearing stands |
| `timer` | not yet drawn: feature 3, a line that runs with nobody at the keyboard, 1:1, in place of `numberer` | a wall-mounted clockwork timer switch, its dial marked in hours, a lever beside it |
| `numberer` | feature 3 until `timer` is drawn; drawn for FEATURES.md's section on change notes and the `changelog` skill, 16:9 | an automatic numbering stamp on a stack of slips, one stamped slip on a booklet |

#### The jig's model

The hero's figure is a model rather than a plate because its motion has to
be exact: a self-centering doweling jig (two jaws on guide rods close on a
board when the T-handle turns, drill bushings drop into the guide block on
top, a bit descends through the centre bushing), built in Blender from
`website/models/doweling-jig/` (`parameters.json` holds the parts' sizes and
positions, `build.py` builds the parts and bakes the `close` clip; its README
has the commands and what stays in `build.py`) and compressed with meshopt into `public/models/doweling-jig.glb`.
The page draws it as a drawing, not a render: every part gets a
paper-coloured face, its sharp edges as ink lines, and an
[inverted hull](../GLOSSARY.md) in ink for the silhouettes the edges miss (a
slightly enlarged copy of the part with only its inside faces drawn, which
shows past the part's curving sides as an outline), all from the tokens; the GLB's own
materials are unused. The engraving's shade is drawn too, in a shader from
each part's UV map (one unit per 100 mm, U along the board and around the
cylinders): on the jaws and the guide block a face turned from one fixed
light is hatched in ink, and cross-hatched when turned away; the board
carries its grain along its length, hatched where it turns away; the round
parts (rods, screw, handle, bushings, bit) stay plain, their edges and
silhouettes being enough. Every line is about a pixel wide and fades out
where lines would pack closer than three pixels.
The screw keeps no UV map: its thread draws itself through its edges, and
its UVs would be most of the file. An image model is the wrong tool for a figure that
moves: a series of edited images drifts in style and in parts between
frames, where a model moves by a number.

The conversion, from the image the model returns to the mask (ImageMagick and
`cwebp`; the width is the plate's largest rendered size, 640 for a spot
plate and 1600 for a hero):

```sh
magick in.jpeg -resize 1600x -colorspace Gray -level 12%,90% \
  \( +clone -negate \) -alpha off -compose CopyOpacity -composite \
  -fill black -colorize 100 -background none png32:plate.png
cwebp -q 60 -alpha_q 70 -exact plate.png -o website/public/plates/<name>.webp
```

The lattice uses `-level 0%,85%` so its faint strokes survive, and `-q 50`.
`website/src/lib/plates.ts` lists every drawn plate with its
width-to-height ratio, and `Plate.astro` draws from it; a new plate is added
there. The lattice is a tile rather than a drawing, so it is
not in that list: `global.css` lays it behind sunk bands and
`CrossSection.astro` behind its scaffolding band, each at its own tile size.

### Interactions

Every page reads fully without JavaScript; scripts in `website/src/scripts/`
only enhance it: the theme switch, Copy buttons, term definitions beside a
term, search (an index filtered in the browser), the module page's level
tabs and CI switch, the map's profile switch, the adoption guides' profile
choice.

### Hosting and access

- **Worker**: `website/wrangler.jsonc`, a Worker on the custom domain
  `jig-harness.dev` that serves the built files; its `workers.dev` and
  preview addresses are off, so the domain is the only way in.
- **Open**: every reader is served, search engines included.
  `website/worker/index.ts` answers with the built page or file, or a
  page's Markdown twin for a reader that prefers Markdown. The site sets no
  `robots.txt`, `noindex` or `X-Robots-Tag`.
- **Deploy**: `.github/workflows/website.yml` deploys every push to `main`
  (the site renders the documents, so most changes reach it). It needs the
  `CLOUDFLARE_API_TOKEN` secret of the `website` environment: a token
  limited to the account's Workers scripts and the zone's routes and
  domain-name records. To deploy from a machine instead, log in with
  `wrangler login`: `cd website && bun run deploy`.
- **CI**: the `website` change-area turns on the website steps of the
  `gate-set` job in `gates.yml` (type check, parser tests, build, link
  check) for any change to the site or to a document it renders; the
  required `gates` check waits for that job.

### Text for agents: Markdown and `llms.txt`

A coding agent that is sent to Jig's site reads HTML poorly: navigation,
scripts and layout surround the content. The site gives it the content as
Markdown, and an index to find it by.

- **A Markdown twin of every page.** The build converts the `<main>` of each
  page at a directory address to Markdown and writes it beside the page
  (`modules/M2/index.html` gets `modules/M2/index.md`,
  `scripts/markdown-twins.ts`); the not-found page is not one, and has none. Converting the built
  page, not the document it renders from, gives a page that combines several
  documents or hand-written copy a twin as well, and a twin carries what the
  page shows (the criteria beside a module's levels). What exists only for a
  reader at a screen (navigation, buttons, tabs, the language label of a code
  block, hidden elements) is left out, but a choice the page offers (an
  adoption profile) is kept with the text shown for each option. What the
  page says only through a label or an attribute is said in text: a mark
  with only a label (a criterion's rung), a link whose marks are hidden
  glyphs (a station box: who runs it), and a module-map cell's state under
  each profile. A legend that keys those marks is left out, since the twin
  says them in words, but the text it shows for each choice is kept. Code keeps every character and its language. A styled
  section label becomes a heading, with its note as a paragraph after it. A
  link to a page of the site, under any of the page's addresses, points at
  that page's twin and keeps its `#anchor`; the twin carries
  each anchor a twin links to as `<a id="...">` where that part begins, so
  the anchor lands in the twin as it does on the page. A page whose layout the
  converter reads badly is fixed by a rule in `markdown-twins.ts` or by
  using the element that says what it is.
- **Negotiation in the Worker.** A request that names `text/markdown` and
  prefers it to `text/html` (a higher quality, or listed first at equal
  quality; `*/*` does not count) gets the twin of the page it asks for
  (`worker/markdown.ts`): `Content-Type: text/markdown; charset=utf-8`,
  `Vary: Accept`, `X-Markdown-Tokens` (an estimate: characters divided by
  four) and `Content-Signal: ai-train=yes, search=yes, ai-input=yes`, the
  policy for the content once the site is open. Every page response carries
  `Vary: Accept`, so a cache keeps the two apart. A twin can also be asked
  for by its address, and gets the same headers. The Worker reads the twin
  whole whatever the request's method or conditions, so a `HEAD` gets the
  token estimate a `GET` would, and only a missing twin falls back to HTML. Cloudflare's own conversion setting is not used: the
  Worker serves the twin, which is built from the page and checked.
- **`llms.txt` at the root and in each section.** `/llms.txt` says what Jig
  is, from the README, and links to the file of each section:
  `/modules/llms.txt`, `/skills/llms.txt`, `/principles/llms.txt`,
  `/factory/llms.txt` and `/adopt/llms.txt`, plus the
  pages that belong to no section (what you get, what's new, the code statistics). Its first
  link, under "Start here", is getting started, where an agent asked to set
  Jig up in a repository finds the steps it follows. Each section
  file lists its pages, its overview and the skills' agent contracts
  included, each linked as its twin, with a line on it. The glossary has no
  file: it is long, and most of it is not about Jig. See
  [`llms.txt`](../GLOSSARY.md).
- **Derived where a document holds the list.** The modules, skills and
  principles come from the same parsers as their pages, so a document change
  reaches the files on the next deploy. The few fixed pages of the factory
  and adopt sections are named in `website/src/lib/llms.ts`, with the
  description their page carries, as the search index names its pages.
- **Links resolve.** `scripts/check-links.ts` parses each built `llms.txt`
  and twin as Markdown in the dialect the twins are written in
  (GitHub-flavoured: inline, reference and automatic links, bare addresses,
  images; not code), reads the HTML the file carries as it reads a page, and
  fails the build on a link to a missing page or twin, or to an anchor the
  page or twin does not have, as it does for a page.
- **Served like any page.** Any reader, agent or crawler can fetch it.

### Working on the site

```sh
cd website
bun install --frozen-lockfile   # and `bun install` at the root, for the audit renderer
bun run dev                     # http://localhost:4321
bun run build                   # what CI runs
bun run check                   # types
```

The parser tests run in CI's website steps of the `gate-set` job, and locally with
`bun run test ./website/` from the repository root once `website/` has its
dependencies.
Building writes Astro's generated types into `website/.astro/` and the site
into `website/dist/`; delete both before `bun run gates`, whose formatter and
linter would otherwise report them.

### Keeping it current

A document change reaches the site on the next deploy, but the site's
hand-written copy, a parser that finds a section by its heading, a page
that lists modules or skills by hand, and FEATURES.md, which describes the
skills and the roadmap, do not follow it. The
[`website-update`](../.claude/skills/website-update/SKILL.md) skill, run
with `/website-update`, reviews every commit to `main` after the one
recorded in `website/content-sync.yaml` (`bun scripts/website-sync.ts`
lists them by what they touched and their size), fixes what the site now
gets wrong in one draft pull request, files a follow-up for a change too
large to review in one session, and moves the record forward. A site
update is not a plugin release.

What a statement rests on decides who keeps it true:

| Kept true by | Statements |
|--------------|------------|
| The repository, read at each build | version, modules, skills, glossary, roadmap, statistics |
| A test | addresses, links, the document parts each page needs, the dashboard's section names |
| A hand | the home page's story, figures, Security, Models and learning, Why Jig, the dashboard's pictures |

Each new page records its sources and the date they were checked, so the
review after a merge can flag it.

## Build order

### The new site: item 52

The [epic](https://github.com/jig-harness/jig/issues/1019) holds both waves.

1. **This contract** ([#4952](https://github.com/jig-harness/jig/issues/4952)).
2. **Home, menu and Docs** ([#1067](https://github.com/jig-harness/jig/issues/1067)),
   the first release. README.md, FACTORY.md, FEATURES.md and ROADMAP.md
   change with their parsers and tests, and with `website/src`.
3. **Architecture** ([#4953](https://github.com/jig-harness/jig/issues/4953))
   and **Dashboard** ([#4954](https://github.com/jig-harness/jig/issues/4954)),
   on the shared layout of the first release. They complete wave 1.
4. **Wave 2**: the Dashboard's demo and Today, Models and learning, Security,
   and Why Jig. Security goes live once every code-scanning alert has a
   verdict and no confirmed serious one is open.

The site does not wait for a public release of the hub.

**Preview, then publish.** Merging to `main` publishes the site. Each page's
pull request stays a draft until a maintainer has seen the built page on a
private preview. A maintainer's merge is the confirmation; no agent or
automation merges a website page. After the merge, check the live site, and
prepare a pull request that undoes the change if something is wrong.

When both waves are live, remove item 52 from the plan and the roadmap.

### Remaining site work: item 18

The site, CI and deployment from `main` are built, open to every reader and
to search engines. These additions remain open, each its own pull request:

1. **Contrast gate.** A check, run in CI after the build, that every text
   pair and every hover and focus state on every page meets the contrast
   minimums in both themes.
2. **Search on a phone.** The header search shows only at desktop widths;
   the design opens it as a full-width field under the header on a phone.
3. **The plugin page's agent switch.** One choice (Claude Code or Codex),
   remembered on the device, showing only that agent's install and use
   steps; the README's sections need a split by agent first.
4. **Skill page summary cards.** "It never" and "Runs on" for each skill,
   once the skills' READMEs state their limits and platforms in a form a
   page can read.
5. **The live audit example returns, showing Jig's own audit.** No page
   shows an audit sheet until a committed run of the audit skill on this
   repository exists. Then a build step renders it with the audit skill's
   renderer, and the adoption page embeds it with a caption naming that
   run. The home page links directly to the adoption page's audit
   instructions and example. The sheet rests inert so the page keeps its
   scroll, usable after a click, in full screen or in its own tab.
6. **A comparison page.** One page that sets Jig beside the other
   frameworks a team evaluating it will have met, on the dimensions the
   [spec ecosystems](spec-ecosystems-research.md) note uses, says plainly
   where Jig is behind (time to first value, the product-facing layer,
   tracker breadth) and where it is not, and carries the date and the
   versions it was checked against. It is rendered from a document in the
   repository like every other page, so it is checked and dated with them.

## Left out

- **Pages for templates and reference code**: they link to GitHub, where
  the source is the page.
- **Comments, analytics, accounts**: nothing on the site sends anything
  anywhere; the choices it remembers (theme, CI provider) stay in the
  browser.

## Review

These reviews predate the two-step contract approved on 2026-12-23.

An independent Codex reviewer reviewed the Relay prototype and build order
on 2026-12-15 against commit `760af669d64643a486cc4315aa521cc6b83f3087`
plus this change. The review covered the opening, guide discovery, keyboard
use, host authority and the order of the static and interactive work.
The [scorecard](prototypes/relay-website.scorecard.md) records the scope
and limits of the checks.

Reviewed on 2026-11-13 by the independent fresh-context `critique_design`
subagent, against commit `d268b8205ddb5e7722bb5c73dd1743d5b9ea68f6` and the
amendment's working diff. The review covers the factory message, capability
inventory and claim boundaries, page contract, build order and parser
migration.

