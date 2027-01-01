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
deployed, open to every reader and to search engines. The new site is being
built under item 52, in the [build order](#build-order) below. The accepted
[Relay prototype](prototypes/relay-website/README.md) sets how it looks and
moves.

## How it works

### The message: the delivery line

Many changes go from issue to merge at the same time. A coding agent takes
each one to a pull request that is ready to merge, or stops with a question. A
person decides what to build, answers the question and merges. The home page
opens on these words, and says beside them what a reader can install:

> **Many changes at once, from issue to merge.**
>
> Jig is a system for running many coding agents on a team's repositories.
> They build, check and repair several changes at the same time. A person
> answers their questions and decides when to merge.
>
> You can install the part for your own session, a plugin for Claude Code and
> Codex. The server that hands work to many machines has no public release.

A page calls Jig a plugin only where it speaks of the part a reader installs.

A team runs Jig in one of these ways, and the site keeps the order
([ADR-0016, v1.17](../docs/adr/ADR-0016-an-optional-hub-for-hosts-that-keep-authority.md#2026-12-22--two-steps-in-your-session-and-with-a-hub-v117)):

> **In your session.** You start an agent on your own machine. It follows the
> rules your team keeps in the repository, so every colleague's agent works
> the same way. It builds the change and works through review. No server runs.
>
> **With a hub.** A server your team runs hands out the work, on one machine
> or many. It starts work by itself and asks you when a change needs a
> decision.

A page may describe what the hub does on `main`. Wherever it does, it
carries the hub's status:

> The hub runs Jig's own development and has no public release. The version
> you can install, v0.442.6, runs Jig in your session.

The published build reads the version in that sentence from the `stable` channel
([one source, in two versions](#one-source-the-repositorys-documents)); nobody
types it into a page. The status stands once on a page, in ordinary text.
Another section that shows something of the hub says in its own words that
the installable version does not have it. What is not built stays marked as
planned.

These rules bind every page:

- "Software factory" stands neither in the headline nor in the opening.
- No page claims savings, returns, customers, compliance, or
  self-improvement without a person.
- An outcome has one primary explanation. Other pages link to it.
- The opening describes the default, where a person merges. An eligible
  repository can [delegate a merge at a certified
  head](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md).
- A figure explains the steps themselves. No page carries an invented running
  example through its sections, and none sends a reader to a bare pull request
  on GitHub as the example: its many comments explain little to a newcomer.
- The dashboard's sample data is labelled as sample data wherever it stands.
- A section says what it has to say without the one before it.
- No page lists what Jig lacks or says how a statement was checked, such as a
  test that does not exist. Those notes go to the maintainer. A limit the
  reader has to act on stands inside the sentence it limits.
- [The voice](../docs/VOICE.md) binds headings, captions and labels too.

### The site map

| Menu | Pages | Reader and question |
|------|-------|---------------------|
| **Home** `/` (the logo) | The steps from issue to merge, how a team runs it, the dashboard, the audit | Evaluator: what is Jig, and who merges? |
| **How it works** `/factory/` | Overview, Why Jig `/factory/why/`, The line, Safeguards `/factory/safeguards/`, With a hub, Architecture `/factory/architecture/` | Evaluator: what problem is this, what catches an agent's mistake, what runs where, and who decides? |
| **Dashboard** `/dashboard/` | The dashboard itself, running on sample data | Evaluator: what will I see and do? |
| **Security** `/security/` | One page | Head of information security (CISO): what can an agent reach, what does installing the plugin do on a developer's machine, and who may do what? |
| **Models** `/models-and-learning/` | One page, titled Models and learning | Evaluator: which model does which work, what does it cost, and how do Jig's rules change? |
| **Adopt** `/adopt/` | Getting started, the guides, the plugin, configuration, extending, mechanisms | Adopter: how do I start? |
| **Docs** `/docs/` | Index of all reference pages, modules, skills, principles, glossary, the Protocol, what's new, statistics | Adopter, agent: where is the exact rule? |

- **Published together.** The pages of the first table go live in one
  release, so no visitor meets a page in the old look beside one in the new.
- **Menu.** The entries keep the order of the table. An entry or a page joins
  the menu in the change that makes it live.
- **Addresses.** Every page keeps its address, the ones under `/factory/`
  included. "With a hub" is at `/factory/unattended/`.
- **Places.** The overview says briefly what comes before the line, what
  agents share and what happens after a merge. The long texts on those
  subjects, and What Jig includes, are reference under Docs. The ways to use Jig
  are in Adopt.
- **Retired.** No page shows the pictures or text of the retired dispatch
  dashboard.
- **Must not break.** Forwards from old factory addresses, the Markdown
  copies, `llms.txt`, `/search.json`, `/glossary.json` and the Protocol's
  data addresses.

### The home page

The first screen answers what Jig is, what it does and who merges. The page
has these sections, in this order, and fits in about four screens at 1440 by
900 pixels:

1. **The opening.** The headline and the text under it, with "Install Jig" as
   the main action and a plain link to How it works. One line under them says
   what Jig costs: its license, and that it uses the coding agent and the
   account the team already has. Beside them a scene shows
   the stations Issue, Build, Check, Repair, Review and Merge. A light carries
   a change from one to the next. Where it stops, the station is lit and the
   sentence under the scene says what happens there and who does it. The
   sentences are in `website/src/lib/steps.ts` and state
   [FACTORY.md](../FACTORY.md)'s facts. On a phone the sentence stands over
   the scene and both fit on one screen. The scene follows the buttons there,
   so the first screen of 390 by 844 pixels shows the stations from Issue to
   Merge; the line about the license comes after it.
2. **How a team runs it.** In your session and with a hub, each with a small
   figure, its text from the README and the hub's status.
3. **The dashboard.** A desktop and a phone picture in frames, and a link to
   the Dashboard page. On a phone only the phone's picture stands there.
4. **Start with an audit.** What the audit compares, what it writes, and the
   command to run once Jig is installed.

| Material | Where it lives |
|----------|----------------|
| Feature problems, feature grid and the whole capability list | `/features/` |
| Full station table and handoffs | `/factory/line/` shows them station by station; `/docs/how-it-works/` holds the table |
| The running dashboard, and what a person can do in it | `/dashboard/` |
| Hub operation, accounts, restarts, notices and operating limits | `/factory/unattended/`, with status labels from the inventory below |
| Scaffolding jobs, module map and enforcement ladder | `/docs/how-it-works/`, `/modules/` and the principles pages |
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

The two ways to run Jig order the inventory. What works in your session also serves
work a hub hands out; the rows under "With a hub" need the hub, or name the
release whose standalone dispatcher did the same.

| Runs | Capability | Status and evidence or open work |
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
| In your session | Gates with tests, an enforcement ladder, generated-file checks, pipeline economy and testing tiers | Shipped: M1, M2, M13 and M14; [reference gates](../FEATURES.md#gates-that-come-with-their-own-tests) |
| In your session | Context, verification and knowledge supplied by instructions, glossary, decisions, change areas and task records | Shipped: M0, M3, M4, M5, M6, M7, M8, M9 and M10; [scaffolding](../FACTORY.md#what-it-stands-on) |
| In your session | Configuration read in layers, extension interfaces and a skill finder | Shipped: [configuration](../plugin/CONFIGURATION.md), [extensions](../plugin/EXTENDING.md), `jig`; remaining assumed values planned: item 10; `init` planned: item 26 |
| In your session | Tracker adapters for GitHub Issues, Linear and Jira | Shipped: [tracker interface](../plugin/EXTENDING.md#issue-tracker) |
| In your session | An installed, readable account of the factory's operating rules: the Jig Protocol | Shipped: [the Jig Protocol](../plugin/protocol/README.md), rendered at `/protocol/` |
| With a hub | Dispatcher pickup, re-arm after a usage limit or answered question, re-drive of a stale pull request, and repository follow-up | The timer-driven [dispatcher](../plugin/README.md#the-dispatcher) belongs to `v0.442.5`. For hosted pickup and pull-request work, see the [Hub operator guide](../packages/hub/README.md). The [`followup`](../plugin/skills/followup/README.md) skill still ships. |
| With a hub | Accounts and caps, guarded recovery proposals, notifications, dispatch labels, serialized areas, outcome log | The standalone implementation shipped in `v0.442.5`. For the hosted controls, see [runner limits and host setup](../packages/hub/README.md#run-work-on-a-host). |
| With a hub | Mechanically held pass boundaries and each need settled at its source | Planned: item 50 (pass trust boundary mechanisms shipped; accepted risks in [MECHANISMS.md](../plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions)) |
| With a hub | One place to watch and steer the line | Relay serves Work, Merge, Inbox, Topics, Queue and Health on the Hub. Item 42 tracks the remaining work. |
| With a hub | Hub across machines and dispatchers | Designed in [control-plane.md](control-plane.md) and [hosted-hub.md](hosted-hub.md) (retired plan item 49). |
| With a hub | Delegated merge | Opt-in [policy](../plugin/CONFIGURATION.md#delegated-merge) available. Enabling it on Jig is separate work under item 9 |
| With a hub | Plain-process sessions, independent of a workspace runtime | Shipped in the standalone dispatcher of `v0.442.5` ([dispatched-sessions.md](dispatched-sessions.md)); on `main` the host dispatcher runs isolated harness attempts directly |

The features page links to the pages that explain pickup and the hub
instead of retelling them. Module detail, including deployment, security and
process measurement, stays in the module catalog.

### The accepted design

The [Relay prototype](prototypes/relay-website/README.md) is the standard for
the site's look and motion: its scenes, proportions, glow and spacing. A page
put beside it reads as the work of the same designer. The prototype decides
nothing else:

- **Interaction** follows [the control rules](#controls).
- **Facts** come from the repository's documents. The prototype's text
  describes a Jig without a hub, and a diagram or screenshot does not
  establish that a capability ships.
- **The story** of a broken export that the prototype tells stays in the
  prototype.

Where the prototype and this document differ, this document decides. External
links are opened and checked in the pull request of each page that carries
them, since the build checks only links within the site.

The site is one, with shared navigation and search. A reader can move from a
review example to the configuration field that limits review rounds and back.
The prototype's interactive guides and its
[configuration builder](prototypes/relay-website/builder/README.md) come
after the pages above, under
[#231](https://github.com/jig-harness/jig/issues/231).

### The parser contract

The copy and the parsers that consume it change together, in one pull
request. The visitor-page work must:

- Read the README's opening as the bold headline and the paragraph that says
  what Jig is, starting "Jig is". A README that opens in another shape fails
  the build.
- Read the ways to run Jig from the README's "How a team runs it", each with
  its bold lead. The home page has a figure for each lead and fails on one it
  does not know.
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

The published site reads the files in two versions, chosen in one place
(`website/src/lib/repository.ts`):

- `plugin/`, `modules/` and `profiles/`, which people install or adopt by
  version, come from the tag that `stable` carries, since the README's install
  commands follow that channel. Their pages name the version and link to its
  release notes.
- Every other file comes from the commit being built: it describes Jig's
  development, the hub or the site. The agent prompt on `/adopt/` is one of
  these, because it runs before anything is installed.
- A link from one version into the other whose document or heading is not in
  the version the site shows opens on GitHub instead, in the version it was
  written against. A skill that only `main` has also opens there.
- `scripts/check-version.ts` fails the build when a page for users asks for the
  standalone harness and the installable version does not have it, and when
  nobody has read Security, Safeguards, and Models and learning against that
  version (`READ_AT` in `security.ts`).

`JIG_SITE_VERSION` says which version a build describes:

| Value | The three folders come from | Used by |
|-------|-----------------------------|---------|
| unset | the commit being built | the gates of every pull request that reaches the site, and `bun run dev` |
| `oldest` | the oldest version the site supports, `OLDEST` in `repository.ts` | the gates of every pull request that reaches the site |
| `stable` | the version `stable` carries | the deployment |
| `v0.442.6` | that tag | a person, to see the site as it will be after a promotion |

So no pull request fails because of what `stable` carries, and a broken link or
heading in a plugin document shows in the pull request that writes it. A build
refuses a version older than `OLDEST`. When `stable` carries one, or a check of
the build fails, nothing deploys and the published site stays as it is.

A parser reads both `main` and the installable version, so a pull request that
changes a document's shape keeps the parser able to read the released one.
Raise `OLDEST` when that is no longer worth it and `stable` carries a later
version.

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
- **Rendering**: Astro's content collection (`src/content.config.ts`) lists the
  skills and agents that have a page; documents and fragments (an invariant, a
  table cell) are rendered by `src/lib/markdown.ts`, with these plugins:
  - `remark-repo-links.ts` resolves every link from the document's own
    path (`routes.ts`): a file the site has a page for links to that page, a
    glossary link to the term its text names (as a term whose definition
    opens in place), anything else to the file on GitHub. An anchor alone
    links to the heading on its own document's page, under the id that page
    gives it. A link whose text is a bare file name reads as the page's name.
  - `rehype-blocks.ts` gives code blocks a language label and a Copy button,
    and makes tables scroll on a narrow screen.
- **Build**: `bun run build` builds the site, checks its scripts against the
  [security policy](#hosting-and-access) and runs `scripts/check-links.ts`, which
  reads each page's links and ids with an HTML parser, resolves every link
  against its page, and fails on any site link to a missing page or anchor,
  and on a built file that sets its own base URL, whose links it does not
  resolve.

### Page types

| Route | Source | What the page adds |
|-------|--------|--------------------|
| `/` | README.md, FACTORY.md | [the home page](#the-home-page): the scene that explains the steps, a figure for each way to run Jig, the dashboard's pictures and the audit command |
| `/dashboard/` | `packages/app`, the [hub operator guide](../packages/hub/README.md) | [the dashboard, running on sample data](#the-dashboard-page) on a desktop and a phone; what a person with a grant can do, and the hub's status |
| `/docs/` | the route and document indexes | the front of the documentation: the audit command, rows to every guide and reference page, every module and skill by name, and the copies made for agents |
| `/features/` | FEATURES.md, the plugin README's skill tables, ROADMAP.md, FACTORY.md | reference under Docs: what a team gets, a section per feature with its problem, its prose, the skills that run it, the modules that state the practice, its stations and what is on the roadmap |
| `/modules/` | modules/README.md, profiles.yaml | every module at three levels, in id order, with a profile switch, scaffolding jobs and the skills that run each |
| `/modules/<Mn>/` | the module README, its criteria YAML, its mappings.md | the rule, what each level asks with the criteria the audit checks, how to adopt it, the mechanics, a link to its mappings, and at the top the commands, scaffolding job, target per profile and adoption order |
| `/modules/<Mn>/mappings/` | mappings.md | the whole file, for links that name it |
| `/factory/` | FACTORY.md | the overview, many changes: several on their lanes at once with what every mark on a lane means, the stages that decide what to build, what all agents share, and a missed mistake that becomes a check. Its former anchors forward (`website/src/lib/factory-anchors.ts`) |
| `/factory/why/` | FACTORY.md, GOVERNANCE.md, ROADMAP.md item 63, the audit skill, adoption/brownfield.md | an essay: why changes by agents pile up at the review, what people stay accountable for, what Jig does not solve, when to wait and where to start. Its one figure compares two roads to a person with 1, 4 or 8 agents at work; its numbers are assumptions (`website/src/lib/why.ts`), and the page says that nothing was measured |
| `/factory/line/` | FACTORY.md | the line, its stations: a map with the repair loop and what the hub can start, a panel per station (what arrives, what it hands on, who acts), and what must hold before a person merges; `/factory/execution/`, its address before, forwards to it |
| `/factory/safeguards/` | plugin/skills/drive-pr/README.md and the scripts beside it, packages/hub/README.md, the audit criteria | what an agent's mistake meets on its way to the main branch: a figure whose rows are mistakes, with the program, agent or person that catches each; what to leave to which of them; the same risks with a hub; and every practice module by what it protects, with one thing it asks. `website/src/lib/safeguards.ts` holds the words and the source of each statement. What an agent can reach is the Security page's subject |
| `/factory/unattended/` | FACTORY.md, packages/hub/README.md | who starts the work: a hub, two machines and three issues in steps (a question waits, a machine disappears, another takes over), and one issue whose situation the reader sets to see what the hub does with it |
| `/factory/architecture/` | docs/architecture/hub.md, the hub's tests | what runs where: the parts of a session and of a hub with what each may do, what one issue leaves behind, why a new commit needs a new review, and what happens when a part is out of reach |
| `/models-and-learning/` | plugin/CONFIGURATION.md § routing, packages/hub/README.md, the review-reflections skill, M8 | which model does which work: an issue whose kind, size and risk the reader sets, with the level Jig's default rules give it (`model-choice.test.ts` compares them with do-item's own); two accounts of a machine in steps, one of them at its limit; the report that compares models in its empty form; and how a mistake becomes a rule that can be taken back. `website/src/lib/models.ts` names the source of each statement and `models.test.ts` fails when one is gone |
| `/docs/how-it-works/` | FACTORY.md | the document in full, with an anchor per heading. `/factory/design/`, `/factory/scaffolding/` and `/factory/learning-loop/` forward to its sections |
| `/docs/evidence/` | website/src/lib/architecture.ts, website/src/lib/safeguards.ts, website/src/lib/security.ts | the tests, proofs, documents and code that hold what the architecture, safeguards and security pages say; `architecture.test.ts` fails when one is gone |
| `/adopt/` | plugin/README.md for the commands and the agent prompt | the visitor's page: the install commands per agent tool, what happens during an audit as a station map, the parts of its report drawn with sample data, and what to do next in an existing repository or a new project |
| `/adopt/existing/`, `/adopt/greenfield/` | adoption/*.md, profiles | the guides with a profile choice: the chosen profile's level for every module in adoption order, and a hand-over link that opens on that profile (`?profile=`) |
| `/adopt/plugin/`, `/adopt/configuration/`, `/adopt/extending/`, `/adopt/mechanisms/` | plugin/README.md, CONFIGURATION.md, EXTENDING.md, MECHANISMS.md | each document whole, with its sections beside it |
| `/skills/`, `/skills/<name>/`, `/skills/<name>/skill/` | plugin README tables, each skill's README or SKILL.md | what each skill runs (stations and modules), the stations no skill runs, each skill's own page, and its agent contract where the page is its README |
| `/protocol/`, `/protocol/<chapter>/` | the Jig Protocol's index and generated chapter Markdown in `plugin/protocol/`; existing chapter filename stems are the agreed slugs | reference under Docs: the index links to each chapter; each chapter has a status badge, prose and tables with a link target per value. Data is published at `/protocol/<chapter>/v<version>/data.json`, and schemas at `/protocol/<chapter>/v<version>/schemas/<filename>.json`, for the current version only (an earlier version is withdrawn), as the Protocol maintainer reference's rendering overview defines |
| `/principles/`, `/principles/<n>/` | principles/ | the index shows each principle's statement and the first paragraph of its why, with a link to where it is visible on the site; each principle's page has its statement, why and consequences; principle 4 draws the ladder |
| `/glossary/` | GLOSSARY.md | every term in its group, an anchor per term, a find filter |
| `/whats-new/`, `/whats-new/earlier/` | changes/ and the commits that brought each note, CHANGELOG.md, ROADMAP.md | what changed in each part of Jig in the 14 days before the newest commit, the newest four of a part with a link to all notes, from the first sentence of each entry under Added (`website/src/lib/data/moving.ts` decides the part and leaves out code, internal names and what is switched off), then the latest releases, then the open roadmap with each item anchored (`#rm-item-<n>`), then every earlier version by month, linked to its notes on the second page |
| `/stats/` | the code-stats skill's `--json` report, run by the build on the commit it builds | what Jig's own repository is made of, for transparency and as an example of the skill: headline figures (files, lines of code, the test-to-code ratio, the unclassified share), then a table per dimension with a bar per row: the areas in their rule order, the kinds, the languages with the most lines of code, and every module (each skill, plugin component, practice module and tool), sortable and filtered by the folder that holds it, a skill or a practice module linked to its page; the commit and date it counted. Totals only: no file path and no HTML report |
| `/glossary.json`, `/search.json` | the same data | term definitions for the popovers, and the search index |

### The design system

Follow [Relay](prototypes/relay-website/language.html). Keep Jig's existing
jaws, square and wordmark. Use Relay's typography, theme tokens and station
symbols on every page, reference pages included. Pair color with a shape and
words. No page carries an engraved plate or a box figure.

**Motion.** These rules bind every figure:

- Opening scenes and maps move by themselves. A figure that explains
  something plays once when it comes into view, and can be replayed.
- Motion explains something: what travels, what waits, what comes back.
- Anything that moves for longer than five seconds has a visible Pause
  control. One press pauses the whole page.
- With reduced motion, and without JavaScript, the finished still shows and
  every text of the figure can be read. A figure's plain style is that still,
  and its animation leads to it.
- Only transforms, opacity, the offset along a path and the offset of a
  dashed line are animated, so a phone keeps 60 frames a second.
- Text and shapes meet [WCAG](../GLOSSARY.md) 2.2 AA contrast in both themes,
  measured also over moving parts.

#### Controls

These rules bind everything a reader can press:

- **A control changes only its own figure.** Pressing a station, a mark or a
  tab changes the explanation inside that figure. The headline, the opening
  text and everything around the figure stay.
- **The answer shows where the reader presses.** On a laptop's window of 1440
  by 790 the first figure of a page and its explanation are in view before
  anyone scrolls, and a later figure fits the window whole. At 1280 by 720 the
  chosen station and the beginning of its explanation are. On a phone (390 by
  700) a page under How it works opens with its figure: every control and what
  it says are in view before anyone scrolls, and the page's first sentence
  stands after the figure. A drawing in steps may run on below its text, and a
  part's named facts below what it says. In any other figure the explanation, or
  the first 160 pixels of a longer one, is in view from the moment its control
  can be pressed: it stays at the window's edge while the figure passes.
  Where the height is short on a wide window, the explanation stands beside the
  drawing. `bun run check-figures`, in `website/` after a build, presses every
  control and measures this and the next two rules.
- **An explanation does not cover its choices.** On a phone no choice lies
  under the figure's own explanation when the page opens or when the choice is
  scrolled to the middle of the window. An explanation taller than about a third
  of the window follows its choices directly, before the drawing, and does not
  stick. Where the choices themselves are too tall for that, as in the form on
  `/models-and-learning/`, the result sticks and leaves the first group free.
- **Nothing moves on the page.** The place for an explanation is as tall as
  its longest text at that width. The page's height and scroll position are
  the same before and after a press, and what was pressed stays under the
  pointer. No script scrolls the page.
- **Buttons act, links go.** What looks like a button never leaves the page,
  except a call to action whose words name the place, such as "Install Jig".
  A link looks like a link, says where it goes and stands outside the figure.
  No whole card is a link. An arrow stands only on a link that leaves.
- **The address stays.** A press adds nothing to the browser's history, so
  Back goes to the page before. An address with an anchor may open a figure at
  a station.
- **The answer is visible.** The pressed control shows that it is chosen, and
  the change appears beside it in the same view. Motion stops when the reader
  takes over, and does not start again by itself.
- **Few controls.** A figure that explains itself by moving needs Pause and
  its stations. A control that adds nothing goes.
- **Every control works by keyboard**, and what it shows reaches a screen
  reader.

The shared scripts keep these rules, so a page uses them instead of its own:
`website/src/scripts/motion.ts` plays, pauses and replays;
`website/src/scripts/pick.ts` shows the text of the chosen control. The
[dashboard demo](#the-dashboard-page) keeps them inside its frames.

- **Palette**: the tokens at the top of `website/src/styles/global.css`, dark
  and light. The site opens in dark, whatever the system setting; a switch in
  the header gives light and is remembered. Every color on the site is a
  token, and every text pair meets the [WCAG](../GLOSSARY.md) 2.2 AA contrast
  minimum in both themes.
- **Type**: the bundled Manrope font for headings and text, and the mono
  stack for commands, ids and paths.
- **Shared components** (`website/src/components/`): the level glyph (three
  rising bars), the status mark (a key
  cap holding the actor's glyph: `/` a skill, `@` an agent, `>` a tool; a
  silhouette for a person; a dashed cap for work on the roadmap), the actor
  chip (the same glyph before the actor's name, opening what it does on
  hover; a link to a skill, the agent or a tool in rendered Markdown opens
  the same popover and draws the glyph when its text is the bare name),
  module chips, the actor line, the module map, the profile plan, the
  ladder, the isometric scene, the station map,
  the lanes, the device frame.
  Each closed set (levels, rungs, actors, scaffolding jobs) has one mapping
  site-wide and is never told apart by color alone.
- **Navigation**: the header stands at the top of the page and scrolls away
  with it. A section with pages of its own lists them under its entry in
  `NAV` (`website/src/lib/site.ts`); the header opens that list under the
  entry on hover or keyboard focus. On each of the section's pages the list
  stands in a line below the header, the current page marked. The menu leaves
  out an entry whose page the site does not have.
  [The site map](#the-site-map) sets the entries and their order. The pages of
  How it works run from the many to the detail, the architecture last, because
  it uses words the others explain. An address
  a factory page or anchor had before forwards to where that part is now
  (`website/src/lib/factory-anchors.ts`).
  A reference page (`website/src/layouts/Reading.astro`) holds the
  documentation's tree on its left (`website/src/lib/docs-nav.ts`, with the
  pages of the family the reader is in) and the page's own sections on its
  right; on a narrow window the two open over the text from the row above it.
  A list taller than the window scrolls within it. Sticky lists and anchor
  jumps keep the distance `--sticky-top` (`global.css`) from the window's top.
- **Marks**: the frame mark (`public/brand/jig-frame-*.svg`, inlined in the
  header so it follows the theme), and the square marks without letters for
  favicons and avatars (`public/brand/jig-mark-{light,dark,accent,adaptive}.svg`,
  with 512-pixel PNGs of the first three; the adaptive one, which follows the
  reader's theme, is the favicon, and the accent one on a square background
  is `public/apple-touch-icon.png`).
- **Dashboard pictures**
  (`website/public/dashboard/{desktop,phone}-{dark,light}.webp`): one desktop
  and one phone view in both themes, for the home page and as the still of
  [the demo](#the-dashboard-page). Each stands in a device frame with its alt
  text and the words "sample data".

### The dashboard page

The page runs Jig's real dashboard, the app of `packages/app`, in the
reader's browser. A desktop and a phone stand beside each other and show the
same invented team, and what the reader does on one shows on the other.

- **The app is unchanged.** `scripts/build-demo.ts` builds it into
  `public/dashboard/demo/app/` before every build of the site; the output is
  not in Git.
- **A stand-in for the hub** (`src/demo/hub.ts`) answers the app's calls in the
  page around the frames, so both show one team. It is typed against the app's
  protocol, so a protocol change that breaks the demo fails a check. It shows
  only states the hub can send.
- **The demo asks for nothing but its own files.** `src/demo/frame.ts` runs in
  each frame before the app. It hands the app's calls to the stand-in, keeps
  storage in memory, and removes push, the service worker and the install
  prompt. There is no sign-in. A link of the app that would leave answers
  inside the frame that this is sample data.
- **"Sample data" is always in view**, and Reset starts the demo again.
- **It loads when the reader comes near it.** Until then, and without
  JavaScript, the picture stands in the frame.
- **The things to try** beside it act on the frames and do not scroll the page.
- **Its own address** is `/dashboard/demo/`. Search engines, the site's search
  and `llms.txt` leave it out.

`bun run check-demo`, in `website/` after a build, presses the controls of the
built page in Chromium. It fails on a request for anything but the site's own
files and on a press that moves the page. `bun run dashboard-stills` takes the
pictures from the demo, and a check fails when the sample team has changed
since. Whoever changes a pictured view looks at the pictures and remakes them
where they no longer fit. Before changing what the page says a person can do,
check the [operator guide](../packages/hub/README.md) and the views in
`packages/app/src`.

Every page names a picture for the chats and networks that show one beside a
link: the home page's opening, without the menu and the buttons. `bun run
preview-picture` in `website/` takes it from the built site. The site's tests
fail when README.md no longer opens with the words the picture shows.

### Interactions

[The control rules](#controls) bind these too. Every page reads fully
without JavaScript; scripts in `website/src/scripts/`
only enhance it: the theme switch, Copy buttons, term definitions beside a
term, search (an index filtered in the browser), the map's profile switch
and the adoption guides' profile choice.

### Hosting and access

- **Worker**: `website/wrangler.jsonc`, a Worker on the custom domain
  `jig-harness.dev` that serves the built files; its `workers.dev` and
  preview addresses are off, so the domain is the only way in.
- **Open**: every reader is served, search engines included.
  `website/worker/index.ts` answers with the built page or file, or a
  page's Markdown twin for a reader that prefers Markdown. The site sets no
  `robots.txt` or `X-Robots-Tag`. Only an address that forwards and the
  dashboard demo's own address carry `noindex`.
- **Headers**: `website/worker/headers.ts` gives every answer a content
  security policy that allows the site's own files only, `nosniff`, a referrer
  policy and a rule on framing: the site may frame the app of its dashboard
  demo, and nothing else may be framed by anyone. A script written into a page
  is named there by its hash; the build runs `scripts/check-policy.ts`, which
  fails when a page has one that is not. The browser checks serve the site with
  the same headers and fail on whatever they block.
- **Deploy**: `.github/workflows/website.yml` deploys every push to `main`
  (the site renders the documents, so most changes reach it), and again when a
  `channels` run moves `stable`. It needs the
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
  pages that belong to no section (what Jig includes, what's new, the code statistics). Its first
  link, under "Start here", is installation, where an agent asked to set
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
| The repository, read at each build | installable version, modules, skills, glossary, roadmap, statistics |
| A test | addresses, links, the document parts each page needs, the dashboard's section names |
| A hand | the sentences of the home page's scene, figures, the demo's sample team, the dashboard's pictures, Security, Safeguards, Models and learning, Why Jig |

Each new page records its sources and the date they were checked, so the
review after a merge can flag it.

## Build order

### The new site: item 52

The [epic](https://github.com/jig-harness/jig/issues/1019) holds the work.

1. **This contract** ([#4952](https://github.com/jig-harness/jig/issues/4952)).
2. **The shared look and motion, home, menu and Docs**
   ([#1067](https://github.com/jig-harness/jig/issues/1067)). README.md,
   FACTORY.md, FEATURES.md and ROADMAP.md change with their parsers and tests,
   and with `website/src`.
3. **How it works** ([#4953](https://github.com/jig-harness/jig/issues/4953)),
   **Dashboard** with its demo
   ([#4954](https://github.com/jig-harness/jig/issues/4954)), and Adopt and the
   reference pages in the new look, all on the shared parts.
4. **Security**, **Models and learning** and **Why Jig**, in one pull request.
   Before merging it, the maintainer checks that every code-scanning alert has
   a verdict and that no confirmed serious one is open.

Every merge to `main` publishes the site, so items 2 and 3 reach `main` in one
merge. Their branches are joined on one branch first, and the pull request of
that branch is the one a maintainer merges. This contract changes no page and
can merge before it.

The site does not wait for a public release of the hub.

**Preview, then publish.** Merging to `main` publishes the site. The pull
requests stay drafts until a maintainer has seen the whole built site on a
private preview. A maintainer's merge is the confirmation; no agent or
automation merges a website page. After the merge, check the live site, and
prepare a pull request that undoes the change if something is wrong.

When all these pages are live, remove item 52 from the plan and the roadmap.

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
   run. Until then the adoption page draws the sheet's parts small, labelled
   as sample data. The sheet rests inert so the page keeps its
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
  anywhere; the theme it remembers stays in the browser.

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

