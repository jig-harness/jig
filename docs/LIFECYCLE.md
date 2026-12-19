# Jig's delivery lifecycle

Where a piece of work goes next, and who takes it there. Without one page that
says so, a session designing the process finds the skills it already knows and
misses the ones it does not; this page answers "what comes next?" for every
stage, the post-merge pass and the epic close included.
This is Jig's own form of the
[lifecycle map](../modules/M6-feature-delivery-pipeline/README.md#the-lifecycle-map)
of M6, over the plugin's skills.

The stages are named, never numbered. Each names the skill, command or
document that owns it and the artifact it hands on; the detail is in the
owner's own document, not here. The last stage feeds the first. The same
system by mechanism, which parts are scripts and which are a model deciding
at each stage, is
[plugin/MECHANISMS.md](../plugin/MECHANISMS.md); by station, it is
[FACTORY.md](../FACTORY.md).

| Stage | Owner | Hands on | Detail |
|-------|-------|----------|--------|
| steer | [the plan](../design/plan.md), with the proposals of `/jig:audit` and `/jig:review-reflections`; `/jig:priorities` keeps the priorities record and the host's lane weights the dispatcher ranks its shortlist from | a ranked list of open work | [design/README.md](../design/README.md), [priorities](../plugin/skills/priorities/README.md) |
| shape a topic | `/jig:orchestrate` | recorded decisions, a reviewed plan when work spans several pull requests, and started issues | [orchestrate](../plugin/skills/orchestrate/README.md) |
| spec | [the design skeleton](../design/README.md#starting-a-design), `/jig:explain`, `/jig:decide`, `/jig:adr`, `/jig:red-team` and `/jig:design-brief-builder` | a reviewed design and the decision records it settles | [M6](../modules/M6-feature-delivery-pipeline/README.md), [M5](../modules/M5-adr-practice/README.md) |
| file | `/jig:file-issue` | a labelled tracker issue | [M9](../modules/M9-tasks-memory/README.md) |
| plan the epic | `/jig:file-issue` splits an issue into sub-issues and their relations; `/jig:plan-epic` orders them, and is run again whenever the epic's shape moves | an epic of ordered, labelled sub-issues whose dependencies are native relations, with its execution plan | [plan-epic](../plugin/skills/plan-epic/README.md), [M9](../modules/M9-tasks-memory/README.md) |
| dispatch | `jig dispatch`, the plugin's dispatcher, which reports the pickups, re-arms and follow-ups the tracker, the drive ledgers and the running sessions want; told to apply, or run by the timer `jig install` writes, it restarts the drives the machine file enables, within each account's cap, starts a pickup's `/jig:do-item` session and a merge's follow-up session where the session runtime binds them to their account, and tells a person, in one place per repository and again (daily by default) while it stands, about each stop only a person settles (a park, with its framed decision; a failed follow-up; a follow-up claim it already released once that went stale again; a stalled pickup or a double claim; a stage drifting from its expectation, told once), releases once a follow-up claim no run will finish, and sends a session waiting after its account's usage limit reset the one "continue" nudge where the machine file enables its steer stage | a report of what is idle and why, the drives it restarted, the sessions it started, the notifications and nudges it sent, its receipt, and a row per ended launch and observed cause in the outcome log, which `jig dispatch dashboard` filters | [the dispatcher](../plugin/README.md#the-dispatcher) |
| pick up | `/jig:do-item`, or `/jig:work-batch` for several small issues from one area; both claim each issue, and stop on one another session already holds | a claimed issue and a working branch | [do-item](../plugin/skills/do-item/README.md) |
| implement | `/jig:do-item`, through the agent its routing names | a validated change on the branch | [plugin/AGENTS.md](../plugin/AGENTS.md), [modules/AGENTS.md](../modules/AGENTS.md) |
| pre-PR gates | `bun run gates`, `/jig:review`, `/proof-review` for proof obligations, `/jig:change-areas`, `/jig:github-actions`, `/jig:docs` and `/jig:changelog` | a green gate run, a reviewed diff and a change note | [CONTRIBUTING.md](../CONTRIBUTING.md#quality-gates) |
| draft and drive | `/jig:do-item` opens the pull request, `/jig:drive-pr` drives it | a draft pull request with its review loop armed | [CONTRIBUTING.md](../CONTRIBUTING.md#pull-request-lifecycle) |
| review rounds | `/jig:resolve-review-comments` and `/jig:resolve-conflicts`, run by the drive; `/jig:fix-ci` when a person repairs a red run by hand | every thread resolved with a declared outcome, and green required checks | [drive-pr](../plugin/skills/drive-pr/README.md) |
| merge | a person, or the dispatcher for a [delegated merge at a certified head](adr/ADR-0030-delegate-merges-at-the-certified-head.md) | the merged commit | [M7](../modules/M7-pr-lifecycle-review/README.md) |
| post-merge | `/jig:followup`, by hand or started by the dispatcher, which claims the merge with a marker comment first, so one run settles it; Jig adds its website, status-page, glossary-and-audit and consumer-repository arms as repository arms, declared in `.config/jig.yaml` | a settled tracker item and epic, filed deferred findings and out-of-tree steps, the release tag, settled scaffolding and live verification, Jig's own arms settled, and the next step; routine local leftovers wait for periodic cleanup | [followup](../plugin/skills/followup/README.md), [Jig's arms](../.config/jig.yaml) |
| ops drain | `/jig:followup`, whose out-of-tree arm files each step a person takes with its owner, and whose Jig arms file what the website, the status pages and the consumer repositories owe; Jig keeps no separate ledger of out-of-tree work | every out-of-tree action the merge owed, done or filed with its owner | [followup](../plugin/skills/followup/README.md) |
| epic close | `/jig:accept-epic` records the acceptance verdict once the epic's sub-issues are settled; a person confirms closure of an accepted epic through do-item's epic sweep (`plugin/skills/do-item/scripts/epic-sweep.ts`), after settling any follow-ups it names and a fresh verdict | an epic closed on an accepted verdict, its tails handed off | [accept-epic](../plugin/skills/accept-epic/README.md), [epic sweep](../plugin/skills/do-item/references/epic-sweep.md), [M9](../modules/M9-tasks-memory/README.md#an-epic-closes-on-an-accepted-verdict) |

Handing a measurable delivery goal to a later outcome check, recorded once
in the Procedures outcome record, is proposed and not built: `/jig:followup`
records no delivery goal today. Under the proposal, normal delivery closure
does not wait for that measurement, which may take weeks
([the outcome check study](../design/outcome-check-study.md)).

Skills outside the loop: they serve any stage, or keep the scaffolding true
between loops.

| Skill | Used when |
|-------|-----------|
| `/jig:jig` | an agent needs to know which skill fits, where the plugin's reference is, or how to report a Jig bug |
| `/jig:operator` | a person asks where a piece of work stands on the line or what waits on them, or tells a station to hold, release, drive or take an answer; it reads with `jig ask` and writes the one record with `jig send` |
| `/jig:reflect` | a session learned something about the instructions, skills or gates |
| `/jig:promote-memory` | an agent's private lesson has become knowledge the team should share |
| `/jig:descar` | a document is about to be promoted, or its history has piled up |
| `/jig:docs` | the docs tree needs a health check, or a plan for the documents it lacks |
| `/jig:code-stats` | the repository's size and makeup is needed as evidence |
| `/jig:capacity` | a dispatch host's account mix is being planned: what its accounts, stages and models spent, and what development throughput another mix of plans would carry |
| `/jig:steward` | an owner-host dispatcher pass inspects stopped work and the assigned queue and proposes guarded recovery records for the next tick |
| `/jig:programmatic-execution` | an analysis reads ten or more files, to run as one script |
| `/website-update` | the site's sources changed since its last check |

## Keeping it true

`bun run gates` resolves every owner named above and every skill Jig ships,
the plugin's and its own in `.claude/skills`, against this page
([M6's lifecycle map gate](../modules/M6-feature-delivery-pipeline/reference/lifecycle-map/README.md)):
a skill that no stage and no row of the second table names, a skill, script
or link that does not exist, and a page this one stops being linked from
[AGENTS.md](../AGENTS.md) all fail it. A new skill is added here in the same
pull request that adds it.

Whether the stages are in the right order is a review question. When the
process changes, a reviewer reads the table top to bottom and asks of each row
whether the artifact it hands on exists and the next stage consumes it.
