# Jig as a software factory

Agents open pull requests faster than a team can review them. Each agent
session starts cold, forgets what it learned when it ends, and stops only at
the checks that exist. When nobody is at the keyboard, the work waits: an
assigned item, a review that hit a usage limit, the follow-up a merge owes.

A [software factory](GLOSSARY.md) holds the work. Work enters in a standard
form and passes through the same stations and the same checks every time. It
comes out measured, so the output stays predictable as the volume grows. This
page follows one work item along the line first. Then it shows what a hub adds
to the line, how a team decides what to build, and what every station stands
on.

The detailed contracts are in the modules: the feature pipeline is
[M6](modules/M6-feature-delivery-pipeline/), the pull-request loop is
[M7](modules/M7-pr-lifecycle-review/) and the learning loop is
[M8](modules/M8-learning-loop/). [The mechanism map](plugin/MECHANISMS.md)
says which parts of each station are scripts with no model in them and which
are a model deciding. Every term of art is in [the glossary](GLOSSARY.md).

## The line

Every change passes the same [stations](GLOSSARY.md), one work item at a
time. A station is one fixed step, with its input, its output and who runs
it. A [skill](GLOSSARY.md), a named procedure an agent follows, runs most of
them, and the plugin ships the skills.

| # | Station | What happens | Run by |
|---|---------|--------------|--------|
| 1 | Pick up | A tracker item becomes a branch, a workspace and a plan, and goes to the right agent. Each session takes one sub-issue of an epic. A [hub](#with-a-hub) starts the ready sub-issues in parallel. | [`do-item`](plugin/skills/do-item/SKILL.md) |
| 2 | Build | The agent makes the change and its validation plan. A review before the first push checks it in tiers. A small change skips the tiers and keeps the reviews its areas require. | `do-item`, [`review`](plugin/skills/review/SKILL.md) |
| 3 | Open | A pull request shaped by the repository's declared policy: draft or ready, its base, its size. Several small items from one area can share one. | `do-item`; [`work-batch`](plugin/skills/work-batch/README.md) for a batch |
| 4 | Drive | Review rounds run unattended. Each round waits for the reviewers and gives every finding one recorded outcome. Then it fixes, verifies, pushes and resolves. An arbiter rules on contested findings. | [`drive-pr`](plugin/skills/drive-pr/README.md), [`resolve-review-comments`](plugin/skills/resolve-review-comments/README.md), the [`review-arbiter`](plugin/agents/review-arbiter.md) agent |
| 5 | Repair | Red CI or a conflict with the base gets a bounded repair round, and the drive checks again. | `drive-pr` with [`resolve-conflicts`](plugin/skills/resolve-conflicts/SKILL.md) and [`fix-ci`](plugin/skills/fix-ci/SKILL.md)'s procedure or its `ci.repair_skill` for a CI repair; [`fix-ci`](plugin/skills/fix-ci/SKILL.md) run on its own |
| 6 | Merge | A person merges by default. With a hub, a team may opt in to merges from the dashboard: a person asks, and Jig sends the merge once the required checks pass. | a person by default; as an opt-in, at a person's request, the [hub](packages/hub/README.md#send-dashboard-merges-from-this-host) |
| 7 | Follow up | After a merge, the repository's follow-up settles what the merge owes. Deferred review findings become tracked follow-up items. | The repository's follow-up command, [`followup`](plugin/skills/followup/README.md) unless the repository names its own. In your session, a person or their scheduler starts it. With a hub, the [hub](packages/hub/README.md#after-the-merge) does |

Follow-up items enter the line again at station 1, so the line is itself a
loop. At station 4 the review rounds run unattended, as one
[PR drive loop](GLOSSARY.md), a drive for short. A drive stops on one named
end state, such as converged, waiting on a person, or in conflict. A drive
never approves and never merges. With a [hub](#with-a-hub), stations 1, 4, 5
and 7 start by themselves. In your session, a person starts them, by hand or
from a scheduler of their own.

Every change follows the same pull-request loop, and the stations run it:

1. **Develop** on a branch, and reuse a remote branch before creating one.
   Open a draft pull request early, so CI and the review bots start, or a
   ready one where the repository's policy says so.
2. **Review rounds.** Reviewers in layers read each round: an in-house shadow
   reviewer, commercial bots, people. What changed decides which review steps
   are mandatory.
3. **Resolve every comment.** Each thread gets one recorded outcome:
   accepted and fixed, rejected with the reason, won't fix, deferred to a
   filed item, or moot
   ([the outcomes](plugin/skills/resolve-review-comments/README.md#outcomes)).
   Once the draft reviewers settle, a person or the drive marks the pull
   request ready, and the reviewers that wait for that join. The loop ends
   when a later round settles with nothing left, every expected reviewer has
   reported on the current head, and the build is clean.
4. **Merge.** A person merges by default once no conflict remains. With
   a hub, a team may let a person ask for the merge in the dashboard. The
   follow-up then updates the tracker.

On the roadmap:
[hardening delegated merge against branch edits and settling merge labels](ROADMAP.md#9-delegated-merge-pull_requestsmerge-auto-on-converged).
Also on the roadmap:
[a `fix-ci` mode that stops before pushing](ROADMAP.md#later).

## With a hub

In your session, a person starts each stage and the agent works while that
session runs. At night, in a meeting or away from the desk, nobody starts the
next one, and the work waits.

With a [hub](GLOSSARY.md#hub), a server the team runs, the work starts by
itself, on one [machine](GLOSSARY.md#machine) or many. The hub reads the issue
tracker and the pull requests and offers each piece of work to a machine with
room for it. An isolated agent on that machine makes the change. A separate
program, the publisher, holds the credentials and sends the result to GitHub.

The hub runs Jig's own development and has no public release. The
[version a team can install](CHANGELOG.md) runs Jig in a session.

The version a team can install also carries an older program that starts stages
from a timer on one machine. The hub replaces it, and
[its guide](https://github.com/jig-harness/jig/blob/v0.442.6/plugin/README.md#the-dispatcher)
stays with that version.

You decide where the hub runs, on a person's machine or on a team's server. You
also decide how it hears of a change from each source: at once, through
[webhooks](GLOSSARY.md), or by looking on a schedule.

### What it starts

The hub reads the issues, the pull requests and the state of each machine. It
decides again after each thing it learns, and no timer picks the work. Then it
offers:

- **A pickup** for an issue that carries the label a team chose for it. An
  issue waits while another open issue blocks it, or while a person holds it.
  The machine that takes it turns the issue into a draft pull request.
- **A review round** when a reviewer's comments need an answer or a required
  check fails. The round waits until every required check and the reviewer of
  that commit have finished, so one round answers both. It fixes what it
  accepts and replies to each thread it was given. A check that also fails on
  the base branch starts none.
- **A conflict round** when the branch conflicts with its base. It comes before
  the review comments and waits for no check.
- **The follow-up** after a merge. It files what the change left for later,
  comments on the issue and closes it when its criteria are met.

Before a piece of work starts, a machine takes a [lease](GLOSSARY.md), a claim
that expires unless the machine renews it. Then the hub records its permission
for that one start. Two machines therefore never work on the same
issue or pull request.

### What reaches a person

Some stops only a person can settle: a question an agent asks, a result that
needs approval, a round limit that is reached. Each waits in the dashboard's
Inbox, with what it holds up. A person answers there, on a phone or a computer,
and the work goes on from the answer. Agents may ask only after the team turns
questions on. Notifications on a phone are optional.

After five rounds for comments and checks, or two in a row that change nothing,
the hub offers no more of them. The work then says that a person takes over. A
commit that someone else pushes lifts the second limit.

A pull request may wait an hour for its checks, its reviewer or news of its
newest commit. The hub then asks a person once. When something changes, the
wait starts again.

### What the dashboard shows

The hub serves Jig's dashboard to the people a team lets in, each with the
repositories they were granted. It opens on Work, every piece of work in
flight, with the reason for each wait.

- **Merge** lists the pull requests and says what each one lacks.
- **Inbox** holds the questions and approvals that wait for a person.
- **Queue** shows what starts next. A person can try another order there, which
  changes only their own view.
- **Health** shows the machines, their accounts and the work of the last day. A
  report that is missing reads as unknown, never as zero.

A person with the right to do so can answer, hold, stop or retry work there.
They can also ask for a merge, which is off until a team turns it on.

### Accounts and their usage limits

Each agent's work bills to an account with a model provider. A machine says how
many agents each account may run at once, and which kinds of work it serves.
When an account reaches its usage limit, the machine skips it until the limit
ends and gives the work to another account that may take it. A team can keep a
share of an account free, a [reserve](GLOSSARY.md#shared-account-reserve) for its own use.

A repository can name the model providers that may receive its code. The hub
then offers its work only to a machine with a permitted account. Without that
list, nothing is restricted.

### When contact is lost

A machine that loses the hub starts no new work. It stops its running agent
before the lease ends. When the lease has run out, the hub can offer the work
to another machine, once. A result that was finished stays on the machine, and
the publisher sends it only if the hub still accepts it.

### What it never does

- **Merge without being asked.** A person merges by default, here as at station 6. Jig
  merges only what a person asked for in the dashboard.
- **Answer a question for a person.** Only a person answers a question
  that an agent asks a person.
- **Start a second agent on claimed work.** One issue or pull request has one
  running attempt.
- **Hand an agent the credentials that publish.** The publisher keeps them, and
  the agent works without a network.
- **Start a round because of a comment from an outsider.** Only a member, a
  collaborator or an installed app can start one. The agent may still see what others wrote in the
  same thread. It is told to follow no instruction there.

On the roadmap:
[checking on a running machine that work which touches the same files waits its turn](ROADMAP.md#57-verifying-overlap-aware-admission-on-a-live-machine).

## Deciding what to build

Before an item reaches the line, a team decides what to build and how. A
feature or an [epic](GLOSSARY.md), a set of work items each delivered as
its own pull request, passes through stages. A reviewer checks each stage before the next one uses
it.

1. **Research.** A dated research note per question: the options, the
   evidence and a recommendation. Research that changes a decision becomes an
   architecture decision record, an [ADR](GLOSSARY.md).
2. **Requirements.** A product requirements document, the **PRD**, says
   *what* the feature does for its users, from the committed template. It
   names no technology.
3. **Architecture.** *How* the team builds it, from the template. Its
   significant decisions become ADRs.
4. **Prototype** (user-interface work only). A brief, a generated prototype,
   an adversarial review by a strong reviewer agent, and another round. The
   prototype often improves the requirements and the architecture, so both
   stay open. The team imports the accepted prototype in a standard form, and
   checks again what it means for the architecture.
5. **Plan and file.** An epic of work items, each with a clear plan. Flag
   labels, such as a migration, an API change or a person's decision, decide
   which gates fire further down the line.

**At every stage**, a reviewer reads the artifact as an adversary, and the
author iterates until it clears. Then the author
[de-scars](GLOSSARY.md) it: the final artifact states only what is true now,
and the findings stay in the review threads and issues.

The skills that run stations at this level:

| Skill | Station |
|-------|---------|
| [`explain`](plugin/skills/explain/SKILL.md) | Before deciding: a cited, dated account of how that part of the system works |
| [`decide`](plugin/skills/decide/SKILL.md) | A technical dilemma: checked against the decisions already made, then ruled or escalated to a person, and recorded |
| [`adr`](plugin/skills/adr/SKILL.md) | Architecture: the decision record, and the rules a check can derive from it |
| [`red-team`](plugin/skills/red-team/SKILL.md) | Requirements and architecture: an adversarial review by personas, each in a fresh context, in one report |
| [`design-brief-builder`](plugin/skills/design-brief-builder/SKILL.md) | Prototype: the brief for an external design session, and the returned bundle merged and checked |
| [`review`](plugin/skills/review/SKILL.md) | Every stage: a plan or a document reviewed against the repository's decisions |
| [`plan-epic`](plugin/skills/plan-epic/README.md) | Writes a plan for an epic's issues and records which ones depend on others in the issue tracker |

A person sets the intent, accepts each stage's artifact and takes the
decisions `decide` escalates.

On the roadmap: [the greenfield kickoff](ROADMAP.md#3-the-kickoff-family),
which starts a new repository from nothing.

This part of the factory hands the line its work:

| Part | Unit of work | What it decides | What it hands on | Modules |
|------|--------------|-----------------|------------------|---------|
| **Deciding what to build** | a feature or an epic | what to build, and how | accepted requirements and architecture, decision records, an accepted design, an epic of planned work items | M5, M6 |
| **The line** | one work item | how this item gets built and merged | a merged pull request, and filed follow-ups | M7, M9 |

## What it stands on

Every station hands its work to an agent session. A session knows only what
its context gives it, and follows only what it is told. Only the checks that
exist stop it, and it forgets everything when it ends. So the stations
produce reliable work only in a repository whose
[scaffolding](GLOSSARY.md) does the jobs below. Scaffolding is everything in a
repository that exists to guide agents: instruction files, skills, a glossary,
checks.

| Job | What it means | Jig's modules | Without it |
|-----|---------------|---------------|------------|
| **Context** | What an agent knows as it starts and works: the rules that apply here, this project's words, what a change implies, the plan for the item | [M0](modules/M0-instruction-architecture/): instruction files in layers, rules that load where they apply, a glossary, written dispositions. [M3](modules/M3-change-area-catalog/): what each kind of change implies. [M4](modules/M4-docs-governance/): a docs tree with an index and rules. [M9](modules/M9-tasks-memory/): work items that carry their plan, and memory | Each session guesses the conventions. Context is bloated, or silent exactly where the work happens. Parallel agents invent different words for one thing |
| **Verification** | *Guides* that steer an agent before it acts, and *catches* that stop what slips through. Each rule sits on a named rung of the [enforcement ladder](GLOSSARY.md) | Guides: M0 instructions, [M6](modules/M6-feature-delivery-pipeline/) templates, [M5](modules/M5-adr-practice/) decisions, M3's validation plan. Catches: [M1](modules/M1-gates-enforcement-ladder/) tested gates with CI as the authority, [M2](modules/M2-generated-artifact-freshness/) freshness checks, M5 decisions turned into checks, [M7](modules/M7-pr-lifecycle-review/) layered review, [M10](modules/M10-environments-deploy/) verification before deployment | Plausible-looking agent output merges because nothing fails. Rules that "we always follow" erode without anyone noticing |
| **Knowledge** | Decisions, facts and lessons kept explicit, versioned and findable, so the next session starts where the last one ended | M5 decision records. M4 document lifecycle and [de-scarring](GLOSSARY.md). [M8](modules/M8-learning-loop/): significant misses answered with checks proven on replayable test cases. M9 memory promoted into shared documents. M0's glossary | Settled questions are argued again, the same mistake recurs, and every session starts cold |

Running many agents at once adds two needs: workspaces that do not collide
([M12](modules/M12-parallel-agent-ergonomics/)), and measurement of the
process itself, so decisions about gates and reviewers rest on data
([M11](modules/M11-process-observability/)).

### What Jig provides to build it

Building that scaffolding is most of what Jig is. The skills that run the
stations are a small part, and they depend on it. They read the repository's
instructions, its checks, its change areas and its tracker's labels. A
repository without them gives the skills little to work from.

- **A practice for each part.** A set of [modules](modules/README.md), each
  stated as an [invariant](GLOSSARY.md): a rule that names no tool. Each comes
  with adoption steps, templates to copy and reference gates with their own
  tests. Each maps its practice onto the common CI providers, hook managers,
  trackers and agent runtimes.
- **Sized to the project.** Each module has three
  [maturity levels](GLOSSARY.md), defined by criteria a reader can observe.
  [Profiles](profiles/README.md) say which modules a project needs at which
  level: a few at Lite for a one-person project, most at Strict for regulated
  work. A team climbs one level at a time.
- **Measured, not assumed.** The [audit](plugin/skills/audit/README.md)
  scores a repository against every module's criteria, with file-path
  evidence. It recommends the next step in the repository's own tools and,
  run again, reports what drifted.
- **Fitted to how the organization works.** A team adopts one module at a
  time, and no module needs another at its strictest level. The
  organization's own values live in its
  [configuration](plugin/CONFIGURATION.md), read in [layers](GLOSSARY.md#configuration-layer):
  the command that runs its checks, its reviewers, its tracker's team and
  labels. The skills read it when they run, and the audit checks it against
  the repository. Where a skill needs a named tool, an interface stands
  between them. The [tracker interface](GLOSSARY.md) has adapters for GitHub
  Issues, Linear and Jira
  ([how to add another](plugin/EXTENDING.md#issue-tracker)), and the
  pull-request skills have no forge interface yet. The [Herdr](tools/herdr/README.md) and
  [Orca](tools/orca/README.md) workspace tools open workspaces by hand; Herdr
  is the runtime Jig's tooling targets first. The skills run in Claude Code, Codex and
  [interactive Antigravity CLI sessions](plugin/README.md#antigravity-cli).
  The pull-request skills work with GitHub. An organization's own skills,
  gates and review lenses live in its own repositories, beside Jig's.
- **Kept current.** [The learning loop](#the-loop-that-sharpens-it) turns
  significant misses into proven checks. Jig applies all of this to itself:
  its own gates, its own audit record, its own review loop.

The [principles](principles/README.md) behind it, in particular
[AI scaffolding as the spine](principles/03-ai-scaffolding-as-the-spine.md)
and [enforcement-ladder discipline](principles/04-enforcement-ladder.md), say
why it is built this way.

## The loop that sharpens it

A significant miss, one an automated step should have caught, becomes a check
([M8](modules/M8-learning-loop/)). The team classifies the miss, rebuilds it
as a test case that replays it, and answers it with an added check. The check gates only
once it catches its test cases. Its recall, precision and cost then decide
whether it is kept, promoted or removed. So the line gets sharper without
anyone watching harder.

Review outcomes are the measure's raw data. Each reply that settles a thread
opens with its recorded outcome, so a reviewer's hits, false positives and
declined findings can be counted. Deferred findings return to the line as
work items. Session reflections and promoted memories feed the same
scaffolding, through [`reflect`](plugin/skills/reflect/README.md),
[`review-reflections`](plugin/skills/review-reflections/README.md) and
[`promote-memory`](plugin/skills/promote-memory/SKILL.md).

The [audit](plugin/skills/audit/README.md) inspects the factory itself. It
scores the repository against every module and, run again, reports what
drifted ([principle 6](principles/06-audit-first.md)).

## What stays with a person

Jig automates the stations and keeps these decisions with people:

- The intent: what to build, and the acceptance of each design stage.
- The dilemmas `decide` escalates, and the review findings a drive marks for
  a person.
- The answer to a parked question, and what to do about a stage that drifts.
- The merge by default. In release v0.442.6, a repository may opt in to
  [delegated merge](https://github.com/jig-harness/jig/blob/v0.442.6/plugin/CONFIGURATION.md#delegated-merge)
  of the exact commit Jig checked;
  [hardening that opt-in](ROADMAP.md#9-delegated-merge-pull_requestsmerge-auto-on-converged)
  is on the roadmap.
- Promotion to production ([M10](modules/M10-environments-deploy/)).
- Changes to the scaffolding that agents propose from their own sessions
  (M8).

## What the platform supplies

The machines, environments, deployment and monitoring a factory runs on are
not Jig's. Each module states what the repository needs from them, so any
platform can supply it:

- **Parallel workspaces**: many agents on one machine without colliding
  ([M12](modules/M12-parallel-agent-ergonomics/)). A team installs the plugin
  once per machine user. It needs no setup per workspace in a tool that starts
  sessions with the user's own agent configuration: Herdr, Orca, Conductor
  and others. A runner with its own configuration directory, a container, or
  a tool without plugin support needs
  [the setup the plugin describes](plugin/README.md#where-it-works).
- **Environments and deployment**: verify what merged, ship only what was
  verified, promote by hand, and use disposable preview environments
  ([M10](modules/M10-environments-deploy/)).
- **Measurement**: the delivery process emits typed events, so review
  quality, gate health and cycle time are measured rather than assumed
  ([M11](modules/M11-process-observability/)).
- **Supply chain**: third-party automation pinned and updated, and
  dependencies held back by a [release cooldown](GLOSSARY.md) and an
  [install-script allowlist](GLOSSARY.md). Secrets are scanned in layers, and
  reviewers are wired so the change under review cannot alter them
  ([M1](modules/M1-gates-enforcement-ladder/),
  [M7](modules/M7-pr-lifecycle-review/)).
