# Designs

[The plan](plan.md) lists Jig's open work in priority order, and the
public [roadmap](../ROADMAP.md) says the same items for teams that use Jig.
This folder also holds the designs of items too large to describe in the
plan itself. A plan item says what will be built and when it is done; its
design here says how it works, so the pull requests that build it share one
plan.

A design describes work that is not built yet. When its plan item is
finished, the design leaves this folder in the same pull request: what it
describes moves to the skill or module that implements it (a skill's README,
a module's README and `mappings.md`), and the parts that were not built go
back to the plan or are dropped.

For the Hub, [compare released behavior, integration code and proposals](../docs/architecture/hub.md)
before using a design as an operating procedure.

## Stages

Jig runs [M6](../modules/M6-feature-delivery-pipeline/README.md)'s feature
pipeline in a smaller form. Each stage hands one artifact to the next, with
one exception: research is done when a plan item or its design hangs on an
open question, and what it finds goes back into that item or design.

| M6 stage | Jig's artifact | Starts from |
| --- | --- | --- |
| Research spike | a research note in this folder, `<topic>-research.md`, when a plan item or its design hangs on an open question; it leaves when its item is finished | M6's [research-note template](../modules/M6-feature-delivery-pipeline/templates/research-note-template.md) |
| [PRD](../GLOSSARY.md) (product requirements document) | the plan item: what will be built, for whom, and when it is done, with its short form on the roadmap | the items in [plan.md](plan.md): a summary, what the item builds, and a "Done when" line |
| Architecture | the design in this folder | the skeleton in [§ Starting a design](#starting-a-design) |
| Design-prototype loop | for a browser interface, a design brief for an external design session, whose result may reopen the design; the returned round lands under [`prototypes/`](prototypes/rubric.md) with its scorecard, and `tools/design/unpack-export.ts` writes the pages the landing check renders | [`/jig:design-brief-builder`](../plugin/skills/design-brief-builder/SKILL.md) |
| Epic decomposition | the design's build order, one pull request per step | the design's Build order section |

Small items skip the design: their plan item goes straight to pull
requests.

## Review before building

Every artifact is critiqued before the next stage builds on it, by a
reviewer with fresh context (one that did not write it: a new session, a
subagent, or the reviewers on a pull request) acting as an adversary would:
it looks for gaps, ambiguities, unstated assumptions and risks, and the
author settles every point in the text. The artifact is then
[de-scarred](../GLOSSARY.md): the findings live in the pull request, and the
artifact states only the result.

A plan item or a research note gets that critique from the review of its
pull request; a design brief gets it before it goes to the design session. A
design and its build order get a critique of their own before the first pull
request that builds them, and the design records it in a closing `## Review`
section: the date, the commit reviewed, and who reviewed it. A design without
that section has not been reviewed yet, and its next pull request starts
with the review.

## Current designs

| Design | Plan items |
|--------|---------------|
| [Declared priorities, a progress review and the overview](priorities-and-overview.md) | 58; Later: the overview |
| [Jig Procedures](procedures.md) | Later: replay maintenance checks |
| [Jig Exchange](exchange.md) | Later: discover shared extensions |
| [Scheduled-failure reconciliation](scheduled-failure-reconciliation.md) | Later: reusable M11 reconciler |
| [Reflection stores](reflection.md) | Later: the Jira store |
| [The audit experience](audit-experience.md) | 8 |
| [The jig-harness.dev website](website.md) and its [Relay prototype](prototypes/relay-website/README.md) | 18; 52 |
| [Merge conflicts, measured](merge-conflicts.md) | 22 |
| [Review lenses](review-lenses.md) and [technical review research](technical-review-research.md) | 23 |
| [Resource garbage collection](resource-gc.md) | 24 |
| [Setting a repository up for Jig](init.md) | 26 |
| [Work types](work-types.md) | 27 |
| [Evidence before claims, and a debugging protocol](verify-and-debug.md) | 28 |
| [The spec a work item links](spec-link.md), with its [research note](spec-ecosystems-research.md) | Backlog: #1311 to #1315 |
| [Routing work to an agent, a model and an effort](agent-routing.md) | Backlog: #1319 to #1321 |
| [The dispatcher, a tick that starts the execution line's stages](dark-factory-dispatch.md) | 33 |
| [Jig in the Orca ecosystem](orca-integration.md) | 34 |
| [One look for Jig's pages, and a theme a repository can set](ui-theming.md) | 38; Later: a repository's theme |
| [The dispatch board, what is driven and what is ready to merge](dispatch-board.md) | 36 |
| [Threads for the dispatch dashboard](addresses.md) | 42 |
| [The dispatch dashboard, including required phone access](dispatch-dashboard.md) and the [approved Hub and Dispatch prototype](prototypes/relay-dashboard/README.md) | 42 |
| [The hub, a shared control plane for many dispatchers](control-plane.md) | 49 |
| [The hosted hub](hosted-hub.md), with chapters on [interfaces and integrations](hub-interfaces.md), [protocol examples](hub-protocol-examples.md), [communication protocol (Stage 2)](hub-protocol/README.md), [Stage 3b dashboard inputs](hub-protocol/dashboard-ux-inputs.md), [data and deployment](hub-data.md), [reliability](hub-reliability.md) and [verification](hub-verification.md), with its [test-only controller inventory](hub-controllers/README.md) | 33, 42, 49, proposed extension |
| [Topics, decisions, tasks and the shelf](topics-and-decisions.md), with [their schema](topics-and-decisions-schema.md) | 66, proposed |
| [Expanding the hosted Hub after activation](post-hub.md), with [operations](post-hub-operations.md), [policy](post-hub-policy.md), [merge rules](post-hub-merge.md), [accounts and shared tools](post-hub-providers.md) and [notebooks](post-hub-experience.md) | 33, 42, 49, 59, 60 and 63, proposed extensions |
| [Rolling upgrades after Hub activation](hub-rolling-upgrades.md) | 49, proposed extension |
| [Installing the hub on one machine with one command](hub-install.md) | 64, proposed extension |
| [Releases: versions, builds and upgrades](releases.md) of the plugin, `jig` and the hub | 21, 45 and 64, proposed |
| [Working without a hub](work-without-a-hub.md): how `jig` looks for a hub before each write, and how a hub shows itself | 45 and 64, proposed |
| [Hosted hub technology choices and experiments](hub-stack/README.md) covering [observability](hub-observability.md), [resilience](hub-resilience.md) and [application boundaries](hub-application.md) | 33, 42, 49, proposed extension |
| [Mobile access and notifications for the hosted Hub](hub-mobile.md) | 33, 42, 49 and 63, PWA shell built; Web Push proposed |
| [Delivery Units and delivery economics](hub-delivery-units.md) | 49, proposed measurement study |
| [Merging from the dashboard](merge-from-dashboard.md), with [every state and its words](merge-from-dashboard-words.md) | 33, 42, 49, proposed extension |
| [Managed review](hub-managed-review.md) | 49 and 60, proposed integration |
| [One repository of shared agent scaffolding](shared-scaffolding.md) for all of an organization's code repositories | 49 and 59, proposed extension |
| [Verification of a change](hub-verification-assessment.md) | 49, proposed assessment study |
| [Quality of a change](hub-quality-assessment.md) | 49, proposed assessment study |
| [Sharing one account's slots across hosts](hub-slot-pools.md) | 49, proposed extension |
| [Hosts as capacity, which host takes work and who sees it](hub-hosts-as-capacity.md) | 49, proposed extension |
| [Enterprise hub authentication and per-contributor dispatch](hub-enterprise-auth.md), with the [acceptance scenarios for two people on one repository](hub-two-people.md) | 63 |
| [Jira Cloud as a source of the hosted Hub](hub-jira.md) | 65 |
| [Analytics, what came of the work](analytics.md), with its [pictures](prototypes/analytics/README.md) | 67 |
| [Workload identity and isolated execution](hub-workload-identity-research.md) | 49 and 63, research for after cutover |
| [The line in a team's chat](chat.md) | 54 |
| [Event-driven reactive remediation, watched workflow failures to draft fix or framed runbook](reactive-remediation.md) | 62 |
| [Consumer actions, which Jig changes a repository must act on](consumer-actions.md) | 43 |
| [Distribution channels](distribution.md) | 45 |
| [Command store for tracker facets](tracker-facets.md) | Later: the command store |
| [The classes of need, and where each is settled](need-classes.md) | 50 |
| [What a dispatched session leaves and where it runs](dispatched-sessions.md) | 51 |
| [Outbound calls, one governed transport for every system Jig calls](outbound-calls.md) | 55 |
| [The epic planner, every epic planned and its plan kept current](epic-planner.md) | 56 |
| [Epic delivery, acceptance review and line-steering for one epic](epic-delivery.md) | 61 |
| [A follow-up skill for every repository](followup.md) | Backlog: #305 |
| [Overlap-aware admission, each item's footprint weighed against all work in flight](overlap-aware-admission.md) | 57 |
| [Carrying a delivery goal to an outcome check, a study for a change with a measurable goal](outcome-check-study.md) | Backlog: #3317 |
| [Review capacity and new pickups](review-capacity-study.md): a study before any [start limit](../GLOSSARY.md#start-limit) | Backlog: #3315 |
| [Provider accounts and an agent-harness interface, a host's own model providers and a choice of agent program](provider-accounts.md) | 59 |
| [Blind reading of the diff, and misleading pull request descriptions](blind-reading-study.md) | Backlog: #3316 |
| [Pre-PR simplification and fresh-reader comprehension, a study before any live lens](pre-pr-simplification-study.md) | Backlog: #3335 |
| [Investigation and repair costs against review finding evidence](review-finding-cost-study.md) | Backlog: #3337 |

## Starting a design

Copy this skeleton into `design/<topic>.md`, add a row to the table above,
and fill in each section; drop a section that has nothing to say.

```markdown
# <Topic>: design

**What problem this solves.** <What goes wrong today, and for whom, in plain
language. What it looks like with this built.>

This is the design of [plan.md](plan.md) item <n>. <What is built
so far, if anything, and where it is documented.>

## How it works

<The mechanism, one section per part. Name the files, commands and
configuration it adds.>

## Build order

<The pull requests that build it, in order, each one shippable alone.>

## Left out

<What this design deliberately does not do, and why.>
```
