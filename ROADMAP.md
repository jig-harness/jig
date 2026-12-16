# Roadmap

What Jig plans to build, in priority order. Each item says what a team that
uses Jig will get; how it is built, and the work only Jig's own maintainers
need, is in [the plan](design/plan.md), under the same numbers.

This page lists open work only. When an item is finished it leaves this page,
and what changed is recorded in [CHANGELOG.md](CHANGELOG.md).

## Now

First comes what lets a team's pull requests reach merge-ready with nobody
watching. The dispatcher leaves no work stranded. A person sees and steers
the work from one place, with each piece of work and its correspondence
together. Every run the dispatcher starts says what it concluded. Last, a
host can run the line on its own model-provider accounts and on a choice of
agent programs.

### 33. The dispatcher: a tick that starts the execution line's stages

A small program on the machine that runs the agent sessions starts each
stage of the execution line that should be running and is not: a session
that picks up an item assigned to the team's
[factory identity](GLOSSARY.md), a restart of a review drive stopped by a
usage limit (on another account) or by a question a person has answered,
a review drive restarted on a converged pull request that has since come
to conflict with its base or been pushed to, and the follow-up after a
merge. Pull requests that touch an area the repository marks as contended
(a migrations folder, a schema) are driven one at a time, the one closest
to merge first. It runs every few minutes, reports what it
would start and why before it is allowed to start anything, caps the
sessions per subscription account (Claude Code's or Codex's, the account
choosing the agent a session runs in), and reaches a person on their phone for
the decisions that are theirs. It never merges unless the repository opted
into [delegated merge](#9-delegated-merge-pull_requestsmerge-auto-on-converged).
Every finished session
leaves a row in an [outcome log](GLOSSARY.md) that one dashboard filters
by time, repository, stage, account and outcome; a session that falls
behind what its stage should achieve is reported as
[drifting](GLOSSARY.md), never corrected on its own; and the one prompt
it sends a session by itself is "continue", once a usage limit has reset.
Orca is its first session runtime
([ADR-0011](docs/adr/ADR-0011-the-dispatcher-targets-orca-first.md)),
with others through the same interface.

The [hosted hub proposal](design/hosted-hub.md) would replace the timer.
The dispatcher would wait for work from the hub and decide what its
machine can run.

### 56. The epic planner: every epic planned, and its plan kept current

`/jig:plan-epic` reads an epic and its children on GitHub Issues, Linear or
Jira. It records each real dependency as the tracker's own relation, and
writes the plan the pickup and the dispatcher read. Children start side by
side where nothing orders them. Run again when the epic changes, it applies
the mechanical changes on its own. One approval covers the rest. A child added
after the plan waits until someone has read it.

Next, filing hands its epic to the planner, and the holds and order become
data a view can show. After that come each step's expected paths. The feature
delivery module then gains an acceptance stage and the execution-plan
practice.

### 61. Epic delivery: acceptance review and line-steering

Once an epic's children finish, a fresh agent checks the merged code, tests,
documents and open follow-up items against the epic's scope. It records a
sourced verdict (`ACCEPT`, `ACCEPT-WITH-FOLLOWUPS` or `REJECT`) through
`/jig:accept-epic`. A later verdict that was edited or cannot be trusted
blocks every older one. The [dispatcher](GLOSSARY.md) spots finished epics,
runs that review once per child state, and sends a person a clear choice to
close the epic or file gaps. Only a clean `ACCEPT` closes an epic: after
`ACCEPT-WITH-FOLLOWUPS`, a person moves the open follow-up items out and
removes the epic's plan and roadmap entries, then a fresh review must
`ACCEPT`. A re-run a person asks for is recorded before its review starts,
so a host crash repeats only a review that never finished. Opt-in automatic
closure on a clean `ACCEPT` waits for separate pass credentials or attested
human confirmation, the shared-login risk recorded in the
[mechanism map](plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions). Next,
`jig ask --epic` combines one epic's tracker and line state. `/jig:do-epic`
then lets a person steer one epic from planning to closure, on a dispatch
host or locally without one.

### 50. What the line hands a person: each class of need settled at its source

Most waits the dispatcher hands a person are not decisions. A flaky check
spends the drive's repair passes. A session ends without recording what it
did. Finished work sits in a pull request nobody linked to its item. One
host fault arrives once for every repository it touches. Each kind of wait
gets one place where it is settled. A mechanism stops most of them before
they start. The dispatcher settles the mechanical rest by fixed rules, and
the [steward](GLOSSARY.md) settles what needs reading, where a host allows
it. What reaches a person arrives as a decision with options, answered in a
word. A host fault arrives once, saying what to fix. Decisions that are a
person's stay a person's.

### 55. Staying inside the limits of the systems Jig calls

The systems Jig calls limit their callers. A forge counts requests an hour,
a tracker charges each query a cost, and each ends a request that takes too
long. Every agent and timer on a machine shares one login's allowance. Jig
gets one way to make these calls. It reuses an answer it holds, asks a
budget the whole machine shares, and keeps each request small enough to be
answered. Next are gates that enforce the transport boundary and query cost
ceilings, and checking the spending on a running dispatch host.

### 57. Verifying overlap-aware admission on a live host

Jig orders pickups by the files they share with work already in flight and
can limit starts by the machine's validation capacity. The remaining work
is to measure whether those rules reduce conflict resolution without test
lock timeouts, and verify the reasons Jig shows for waiting items.

### 36. The dispatch board: what is driven and what is ready to merge

The dispatch dashboard leads with a Ready to merge list of the converged
pull requests a person can merge now. Each has a merge command that refuses
a pull request changed since its review. A pull request with a known approval
need stands beside them, naming requested reviewers or saying nobody was asked.
Its card says other merge rules remain unread and the forge may require more.
A pull request is ready only when the forge itself confirms its review, and an outside contributor's always needs a person's approval. Every
pull request shows the same status at a glance: conflicts, checks with the
failing ones named, unresolved review threads, and whether it is ready, with
the reason when not. Every card says whether it settles by waiting or waits
on a person. A person is told once when a pull request becomes ready, and
the history shows how long ready work waited and how much was lost to
waiting. Then the page places every piece of work the dispatcher knows,
whoever drives it: coming, picking up, driven, needs you, ready to merge,
or merged. Work moves in any direction, and a pull request
that was ready and moved back says why. Merging stays a person's unless
the repository opted into
[delegated merge](#9-delegated-merge-pull_requestsmerge-auto-on-converged).

### 58. Declared priorities and a progress review

A person can see each failure on its own, but not whether the team's goals
are moving. With this item, a team writes its goals down once, and Jig
ranks the open work against them. Urgent issues always come first, and
high-priority bugs come next. The team's core goals, tactical goals,
peripheral goals and other bugs share the remaining starts by weight; work
outside those lanes stays visible but unallocated. A small weekly floor keeps
the peripheral goals moving. The
same inputs always give the same ranked list. A person picks from that
list, and Jig reports the list before it lets the list decide what starts.

A scheduled review reads what the dispatcher and its sessions did, and
proposes fixes for problems that repeat. It never acts on its own.

[The design](design/priorities-and-overview.md) says how it works. The goals file and the ranking
come first, as a report. Then a host can opt in to let the ranking decide
what starts. The review runs as a trial on Jig and one other repository.
Done when the same inputs always give the same list, and every review lists
every Urgent issue.

### 42. The dispatch dashboard: one place to watch and steer the line

One page shows a person every piece of work in flight, across the machines
that run it. A piece of work is a tracker item, the pull request it opens
and that pull request's follow-up, on one card. The page, the
[dispatch dashboard](GLOSSARY.md), opens on what is safe to merge, else on what waits for
that person. It shows what runs and what is queued, and opens any piece of
work end to end, with its correspondence. A card shows the drive's round and how long it has run, and
which review threads wait on a person rather than a bot. A pull request held
back from CI on purpose reads held, never failing. A pickup shows its
progress before its pull request exists. The dashboard reads the records the line
keeps and stores no copy of them. On a host, the dashboard only reads unless its
owner turns on the act route, which hands a person's confirmed command to `jig send`. A laptop serves the page to any browser, and shows every
host when the team runs the hub (item 49). Every view works without Orca. A team that uses
Orca opens the dashboard in Orca's own browser. A phone reaches a host's page
through a front on a private network. Phone access is required, with read-only
views, visible copy controls and links to pull requests and issues. Tailscale
Serve is the first such front. The front names who is looking and shows each person only their
own repositories. A chat with the [operator](GLOSSARY.md), the agent a
person asks about the line, explains why work is stuck and drafts what to
do. A person confirms every action, and the words of an answer are always
theirs. A person answers a parked decision from the page with Send, which
posts from their own browser with their own GitHub token; the host never
writes. Every other write from the dashboard waits until it can show that a
person made it. The first stage puts each pull request's status on the dispatch
dashboard a team already runs. A person decides on the rest once that stage
is in use.

The [hosted dashboard proposal](design/hub-data.md) would move the page
to the hub. A new pull request could then appear on a phone even with
every dispatcher offline.

### 34. Jig in the Orca ecosystem

[Orca](https://www.onorca.dev) is one of the workspace runtimes Jig's
tooling supports, beside Herdr, the runtime it targets first. A small
plugin Orca loads runs a dispatcher tick the moment an agent stops or
waits. On an Orca host it refuses to start an agent in a worktree
`jig gc` is removing, for every launch Orca makes through its launchers.
A launch that slips past gc's last check is turned away. The protection
is best-effort: a restored session, a hook that fails and a plugin that
is down are not covered. Orca's status bar shows how many questions wait on a
person, and how many pull requests are ready to merge once the plugin's
line carries them. A panel lists
what waits on that person, who answers a parked question there. The guard
tells apart repositories that share a worktree folder, and worktrees
recreated at the same path. Next, a person will pick a parked
decision's answer in the panel as on the dashboard, and merge a pull
request that is ready to merge with one click. A command will open the
dashboard in Orca's own browser for the board and each piece of work.
The dispatcher will read each account's usage from Orca's command line
once Orca offers it. Once Orca lets a launch name its account, the
dispatcher will start pickups through Orca on the account it chose. The
plugin is Orca-bound.

### 59. Provider accounts and an agent-harness interface

A team can run Claude Code or Codex on its own model provider account, within
the repository's provider allow list and the account's daily spend cap for
metered use.

- Finish handling provider costs and failures, including refusals inside
  Codex review runs. Check costs, caps and retries over a week of runs.
- Verify that a team can select a model outside Jig's catalog through
  configuration alone.
- Route the remaining agent-program calls through the shared
  [interface](GLOSSARY.md#agent-harness).
- Measure a fast model offline against recorded decisions from the agent
  that reviews stalled work, the [steward](GLOSSARY.md#steward).
- Test OpenCode on one stage in an opt-in trial, with pi as the alternative.
  Verify what OpenCode runs cost and read usage limits for a flat-rate plan
  beyond OpenCode Go.
- Let each stage set its own agent instructions and skills. Use the trial
  results to decide which agent program Jig should run by default.

## Next

Next comes delegated merge. Then come what lets a second team adopt Jig: one
control plane for a team on several machines and a reference reviewer for
pull requests. The control plane brings the line to a team's chat. Then come
work that arrives complete, reviews that catch what checks cannot, practices
the modules and skills lack, measurement and tooling for the developer
machine.

### 9. Delegated merge (`pull_requests.merge: auto-on-converged`)

An opt-in setting that lets the dispatcher merge the exact commit a drive
certified, for a repository that chooses to delegate the merge. Hooks and
command shims enforce direct push and merge limits for unattended passes
(the [pass trust boundary](GLOSSARY.md#pass-trust-boundary)), with residual
same-user and shared-credential risks in the
[mechanism map](plugin/MECHANISMS.md#where-the-boundary-rests-on-instructions).

### 60. A reference reviewer for pull requests

Jig drives a pull request through review, but it writes no review itself. A team with no AI reviewer of its own has nothing for the drive to wait on. With this item, Jig gets a reference reviewer. It posts one summary comment that it updates, inline comments and a check run, which is the evidence the drive reads. Any reviewer that posts the same evidence works as well, and the [decision](docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md) says why Jig depends on that evidence and not on one reviewer.

The reviewer lives in its own repository, planned as jig-harness/ai-review under Apache-2.0, so it releases on its own schedule. It first runs as a GitHub Action in the team's own CI. The team keeps the model key as a repository secret and chooses an OpenAI-compatible or Anthropic endpoint. A service form that watches many repositories follows. Until the reviewer is published, the [module's mappings](modules/M7-pr-lifecycle-review/mappings.md) list the reviewers a team can add today, which of them need a model key, and what each posts.

Done when a repository that uses Jig and has no reviewer of its own adds the published Action with its own key, and a drive converges on its reviews. The cost per pull request and the rates of accepted and rejected findings are published against the reviewer's Codex engine.

### 49. The hub: one control plane for many dispatchers

The [hosted hub proposal](design/hosted-hub.md) gives teams a choice.
People run skills directly on their machines or use the hub for
automation. The simplest setup runs the hub and a dispatcher together.
A team can add more machines as it grows. One [hub instance](GLOSSARY.md#hub-instance)
can serve many teams. The proposed [database design](design/hub-data.md#database-design)
starts with embedded SQLite and prioritizes PostgreSQL after the switch.

The [agent plugin](design/hosted-hub.md#what-each-installation-includes)
would carry only the extensions each agent tool needs. Tools on the
same machine would share a local harness. The hub and its dashboard
could then ship updates independently of agent installations.

The hub learns of changes from the forge and tracker and checks for
anything it missed. A private installation can read those changes on
a schedule. The hub shows what needs attention and offers work to
machines with room to run it. Each machine keeps its own credentials.

The switch requires a planned outage. It retires independent dispatch.
If the hub goes offline, it can grant no new permission to start work
or publish changes. The team must account for writes already approved.

### 54. The line in a team's chat

The dispatcher posts to the team's chat. Slack comes first, and other chat
tools fit behind the same seams. A pull request ready to merge arrives with
its link, a decision with its options, and each stop only a person can
settle. Each piece of work gets one thread, kept current when the work
moves on or a person answers elsewhere, and a digest arrives once a day.

A team that also runs the [chat bridge](GLOSSARY.md) answers a decision
with a click. Its `/jig` commands ask where an item or a pull request
stands and what waits on a person, and tell the line to pick an item up,
hold or stop. The bridge connects out to the chat and opens no route
into any machine. On the [hub](GLOSSARY.md) it posts under an identity of
its own that names the person who clicked. Where the hub runs on a machine
that runs no pass, an answer from the chat is never mistaken for an
agent's. On a machine that does run passes, the two look alike. Merging stays a person's act on the
forge unless the repository opted into
[delegated merge](#9-delegated-merge-pull_requestsmerge-auto-on-converged).

### 62. Event-driven reactive remediation

Periodic checks and branch builds can fail without opening a pull request. A
repository names its [watched workflows](GLOSSARY.md#watched-workflow) on its
default branch, and the
[hub](GLOSSARY.md) tracks them through read-only [webhooks](GLOSSARY.md),
storing run links and never raw logs. The repository's owner host confirms each
failure on the forge and scrubs every log excerpt before any model or tracker
reads it, keeping stored evidence only until it expires. It keeps one tracker
item for each distinct cause, using a
[cause fingerprint](GLOSSARY.md). A transient runner fault gets at most one
rerun within a cap, repeated failures mute noisy comments, and a later complete
pass covering the failing job brings
[recovery closure](GLOSSARY.md#recovery-closure).

An enrolled [dispatcher](GLOSSARY.md) host with a free slot claims that item
and runs a bounded debugging pass. A code regression opens a draft pull request
with a failing-first test, and a person merges it. An environment or operations
fault opens no pull request and posts a [framed decision](GLOSSARY.md) with the
manual steps for a person. A flake records evidence and escalates only past a
rate cap. An unclear cause stops at the budget and posts its
[hypothesis ledger](GLOSSARY.md) for a person. Later, the same framing turns
[host health](GLOSSARY.md#host-health) signals from silent hosts into
operations cards for a person, with no remote host changes.

### 63. Enterprise hub authentication and per-contributor dispatch

A large team can sign in to the [hub](GLOSSARY.md) in a browser without a
shared private network. Private-network fronts keep working beside hub sign-in.
GitHub OAuth comes first for teams without a separate identity directory,
checking live repository write access directly. OpenID Connect
([OIDC](GLOSSARY.md#oidc)) follows for enterprise identity providers such as
Okta, Microsoft Entra ID and Google Workspace. The design keeps the hub
portable for a possible future serverless deployment.

Contributors enroll their own workstations after signing in, without waiting on
an administrator. The hub verifies repository write access, limits each host's
scope to those repositories, pins the hub's identity and records every
enrollment in its audit trail. Each workstation dispatches only its engineer's own work, running as a
[contributor-only dispatcher](GLOSSARY.md#contributor-only-dispatcher).
Always-on owner hosts hold the renewable grants for shared notices, labels,
reviews and reactive remediation, the repository's
[owner leases](GLOSSARY.md#owner-lease), so sleeping laptops never interrupt
them. On the
dashboard, each contributor sees shared repository work beside their own
workstation's capacity and health, never a teammate's private machine. Hosts
keep their own credentials, webhooks stay isolated on their own listener, and
simultaneous hub outages back off with divided fallback budgets.

### 26. `init`: setting a repository up for Jig

One command in a fresh clone that derives the values the repository already
states (gate command, integration branch, reviewers, issue-key prefix,
catalog, changelog), asks only what it cannot derive, writes
`.config/jig.yaml` with the evidence beside each value, enables the plugin
for everyone who clones, and checks the result the way the audit will. The
audit stays the measurement; init is the setup, and the audit's remedy for a
fixable configuration finding.

### 3. The kickoff family

A `kickoff` skill that starts a new repository from nothing: requirements,
architecture, an adversarial review of both, the repository and its
[scaffolding](GLOSSARY.md), implementation plans and the first tracker
issues. It replaces the fixed starter kit the
[greenfield guide](adoption/greenfield.md) uses today. With it come plan
review inside `review`; and `upgrade-deps`, which makes grouped dependency
upgrades an update bot cannot make alone and drives them to merge.

### 8. The audit experience: what is left

An audit at the end of a greenfield kickoff that checks the chosen
[profile](profiles/README.md) first and leaves out the modules outside it;
and the audit results a team marks as wrong reaching the
[reflection store](plugin/skills/reflect/README.md), so the audit learns
from them.

### 52. Present Jig through its delivery line, told in three layers

The home page will say what Jig does for a team through one work-item
loop: an agent builds the change and works through review. A person merges.
The rest of the site will explain what runs by itself, what a team gets
and what it is built from. Each capability will say whether it ships or is
planned. A design round comes before the pages change. The audit stays one
step from home for a team that adopts one module at a time.

### 38. One look for Jig's pages

The pages Jig's tooling draws will share one look: the dispatch dashboard,
the decision, explainer and audit sheets, and the code-stats report. Each
will follow the reader's light or dark setting and carry Jig's mark as its
icon. Every text colour will meet WCAG AA, the Web Content Accessibility
Guidelines' minimum contrast, in both modes.

### 41. Configurable issue attributes: type, priority and size

Where a team's tracker holds them, an issue records its type, priority and
size. Filing through the tracker interface refuses an issue lacking a
required attribute before it writes. The issue forms and `report-bug.ts`
leave priority and size for triage.
A team chooses where its tracker keeps each one: the tracker's own field, a
custom field or labels. Each tracker Jig supports has a documented default,
and the stores for Jira and Linear are built. Live checks of those two stores
remain open. So does a live check of the two ways to file a bug, which needs
an account and a GitHub CLI that can set an issue's native type. The steps
are in [the plan](design/plan.md). Each live check needs a recorded result
or an explicit waiver. A person also retires GitHub's default Task issue
type on Jig's own organization and accepts the delivered scope.

### 43. Consumer actions: which Jig changes a repository must act on

A Jig release can ask something of the repositories that use it: a runbook
that describes old behaviour, a configuration key to change, a plugin source
on a machine. A repository records the Jig version it last took. One
command, `jig reconcile`, checks the repository against every change since
that a release note says it must or should act on. It checks each host against
the changes that concern it. It reports what the repository must do, what it is
advised to do, what needs a person's look and what does not apply. Each line
names the file and line that show why. It files items in the repository's own
tracker only for what a person approved. A dispatch stage runs the check for
each repository a machine drives and tells a person once for each new required
change.

### 27. Work types: depth by kind of work

An item's type (bug, feature, improvement, task, spike) derived from the
tracker's label taxonomy, its own issue type or a conventional title prefix,
and one table saying what each type changes: pre-scouts, test-first, review
tiers, the change note, batchability, autonomy. A type lightens the work
only where no flag label, catalog review or gate asks for more, and an item
whose type is unknown gets the deepest treatment.

### 23. Seed review lenses

[`review`](plugin/skills/review/SKILL.md) runs [review lenses](GLOSSARY.md)
from one file each, and ships the lens for no swallowed failure
([M15](modules/M15-contracts-errors/README.md)); the other rules Jig's
modules state that no gate can judge have none yet. Still to come: a test for
each changed behaviour ([M14](modules/M14-testing-strategy/README.md)),
comments that say what the code does now ([M4](modules/M4-docs-governance/README.md)),
and types that admit no invalid value (M15). Each runs only when the diff
gives it something to check, comments until measurement shows it may block,
and can be loaded by a repository's own automated reviewer.

### 25. Dependency-review feedback

Tools that review a pull request's dependency changes for supply-chain risk,
such as Socket, report in a check and a summary comment. The review loop
already counts a failing check of theirs in its CI verdict, like any other
check, but does not read their alerts. The loop will read their alerts as
findings with a severity, answer or fix them like any other finding, and show
their scores without acting on them. A failing check of such a tool will not
stop a pull request by itself, unless the repository requires that check; its
alerts will.

### 17. Corrected designs for the existing modules

Practices working repositories validated, added to the modules that exist.
They are watchdogs for what is deployed (M10, M11) and a generator for the
model roster (M0).

### 10. Values the skills still assume

A few values are still fixed in the skills rather than read from
[configuration](plugin/CONFIGURATION.md): some skills outside the delivery
loop still assume a git remote named `origin` where the rest read
[`repository.remote`](plugin/CONFIGURATION.md#repository). They move into
configuration.

### 20. `code-stats`: a reference set and audit evidence

The [code-stats skill](plugin/skills/code-stats/README.md) is checked
against a recorded set of public repositories in several languages, and gives
[`jig:audit`](plugin/skills/audit/README.md) measured evidence: the test to
code ratio, the generated share and the size of the agent scaffolding.

### 21. `changelog` skill: several artifacts

A repository that releases several things at their own versions, such as a
monorepo's packages, keeps a changelog and a version for each with the
[`changelog` skill](plugin/skills/changelog/README.md), as
[M16](modules/M16-releases-versions/README.md) asks; today the skill keeps
one per repository. The skill also gets workflow templates for CI providers
other than GitHub.

### 28. `verify` and `debug`: evidence before claims, and a bounded debugging protocol

`verify` runs a check and keeps the proof: the command, the tree it ran
against, its exit code, the test counts from the runner's own report, and
the output's head and tail, so a pull request's "tests pass" points at a
record and a new test's failing run is recorded before its passing one.
`debug` works one failure whose cause is not obvious through a fixed
protocol: reproduce, attribute on a fresh base, narrow, write down each
hypothesis, fix, and stop after a stated budget with the ledger posted where
the work is tracked, instead of a fourth guess.

### 24. Resource garbage collection for a developer machine

One command, `jig gc`, that reports and then reclaims what parallel agent
worktrees leave on a machine: fixture processes, scratch directories,
container volumes and images, merged branches and tool state. Every kind
follows one contract (something must prove the resource dead, age only
guards, report first, fail closed, a receipt per run); a repository enables
the kinds it mints with its own facts, a machine sets the schedule, and
[M12](modules/M12-parallel-agent-ergonomics/README.md) gains the practice.

### 7. The Notion store, verified against Notion

The [Notion store](plugin/skills/reflect/README.md#notion-store) for
reflections passes its tests against a stand-in for Notion's API. This item
runs it against Notion itself and fixes what differs. That run waits on a
person with an access token for a Notion workspace.

### 45. Distribution: a common setup entry point

A common setup path checks the machine and explains missing prerequisites
before installing Jig through the agent tool's marketplace. It preserves the
source and version pin a team selected. The first build covers macOS, Linux and
Windows; an own Homebrew tap is considered after that path is validated.
Other catalogs wait for evidence that Jig's components and updates work there.
See the [distribution design](design/distribution.md).

## Later

- **Jig Procedures.** Replay past changes to see when a model helps
  [maintenance checks](design/procedures.md) catch unnecessary test runs
  or outdated instructions. Keep findings and follow-up measurements local.

- **Jig Exchange.** See what a [shared extension](design/exchange.md)
  needs and what evidence supports it before trying it. Start with a
  local example. A community directory would need separate approval.

- **Command store for tracker facets.** A repository can supply a command for
  a facet its tracker cannot represent in fields or labels, when a repository
  names that need.

- **Dashboard overview.** Show team goals, issue groups beside their pull
  requests, running work and decisions waiting for a person. The overview
  explains progress and waiting from recorded facts. People confirm actions
  in their browser and can use a phone for actions other than merging.
  The optional local unlock is on by default.
  [The design](design/priorities-and-overview.md) covers the overview and its actions.
  The overview design round waits for the four-week Stage 1 stability review.

- **Scheduled-failure reconciliation.** A reusable reconciler for
  [M11](modules/M11-process-observability/README.md)'s scheduled failures,
  on the tracker interface: one issue per cause, bounded recurrence comments
  with announced suppression, and automatic closure on confirmed recovery.

- **Jira store for reflections.** Reflections kept as Jira issues, for a team
  that tracks its work in Jira.
- **A repository's theme.** A team gives its pages an accent colour and a
  mark of its own. Jig derives the other colours, so the pages stay
  readable in light and dark.
- **More skills.** `scaffolding-update`, which keeps agent instruction files
  in step with decisions and audits them
  ([M0](modules/M0-instruction-architecture/README.md)), and a review skill
  for SOLID design principles.
- **Tracker planning.** Prioritisation, a review-debt report and a skill that
  applies approved learnings, as skills on the tracker interface.
- **A forge interface.** GitHub is the only forge the pull-request skills
  work with; an interface with GitHub behind it, then GitLab as the second
  ([what it covers](plugin/EXTENDING.md#forge-github)).
- **CI logs from other providers.** `fix-ci` downloads a failed run from
  GitHub Actions only (any CI's saved log already works with `--log`).
- **Windows for `drive-pr` and `do-item`.** Complete the authenticated
  pickup, draft pull request, drive round and stop acceptance run under
  Claude Code and Codex with PowerShell.
- **Drive loop follow-ups.** A drive's CI-repair round running `fix-ci`,
  through a `fix-ci` mode that stops before pushing so the drive does the
  push itself.
- **Gates and workspace infrastructure.** Locks shared across
  worktrees, remote gates, and a runnable form of
  [M12](modules/M12-parallel-agent-ergonomics/README.md)'s workspace
  lifecycle for runtimes other than Herdr and Orca.
- **Orca: what is left.** The [Orca workspace tool](tools/orca/README.md)
  opens and removes worktrees and the launcher opens issues in Orca, on a
  machine or on a paired Orca server. Still open: an agent's start recorded
  on the server rather than on the launching machine, so two machines never
  start it twice; reflection findings parked on a server's host before a
  removal, which today refuses while unsent ones are there; hooks on a
  server's host supervised as they are on a machine; the drive, pickup and
  review skills checked inside Orca worktrees on a server; and the tool and
  the launcher's Orca provider on Windows, where the tool's host steps
  (`sh`, `test`, `mkdir`) need the host's own shell first.
- **The mailbox as every session's inbox.** Open the drive mailbox to every
  session the execution line starts once a second mechanical nudge needs it.
- **Change-area consumer lint.** The
  [change-areas skill](plugin/skills/change-areas/README.md) checks the path
  lists in agent rules, hook configuration and CI workflow triggers against
  the catalog, so a copy of an area's globs fails when it drifts.
- **The resolver in the delivery skills.** A repository with a change-area
  catalog and no validation-plan command gets its plan from the catalog in
  `drive-pr` and `fix-ci` too, as `review` already does for its mandatory
  reviews.
- **Bun's linter and formatter.** A linter reports code that breaks a rule;
  a formatter rewrites code into one consistent layout. Bun is adding its
  own, `bun lint` and `bun fmt`, which could replace Biome (one tool that
  does both, which Jig uses for its TypeScript and JSON). Evaluate them once
  they ship in a stable Bun release.
- **Standalone reference gates.** Reference gates a repository can copy one
  at a time.
- **Module gaps.** The items each module README lists as future.
