# The classes of need, and where each is settled: design

**What problem this solves.** The [dispatcher](../GLOSSARY.md) hands a
person every wait it cannot settle itself: a drive stopped for them, a
pickup that stalled, a follow-up that failed, a host fault. Each arrives on
the dispatch dashboard's What needs you as one **need**. Most of them are
not decisions. Measured on a dispatch host over ten days in November 2026,
about 300 pull requests and items needed a person, and parks on a decision
class the [human-in-the-loop registry](../GLOSSARY.md) reserves for a person
were 22 of them. The rest came from defects and from mechanics the line
lacks: a flaky check that spent both CI-repair passes, a check that fails by
design while a CI hold is on, a stage that ended without recording a
result, work that landed in a pull request its item was not linked to, one
host fault raised once per repository or per pull request. A person spends
the time the decisions do not need, and the decisions wait behind the
rest. With this built, every kind of need has a class, and every class a
place where it is settled: most are stopped at their source, the tick
settles the mechanical remainder, the steward settles what needs reading,
and what reaches a person is framed and answered in a word, or, where only
a person can act, raised once per cause.

This is the design of [plan.md](plan.md) item 50. It builds on what is
there: the dispatcher's re-drives and recovery budget
([dark-factory-dispatch.md](dark-factory-dispatch.md)), every need framed
as a decision the tick carries out on a person's answer
([structured-answers.md § Every need framed](structured-answers.md#every-need-framed)),
the structured answers sent from the dashboard, and the
[steward](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/skills/steward/README.md).
[ADR-0018](../docs/adr/ADR-0018-the-steward-proposes-within-a-remit-the-host-widens.md)
records the steward's widened remit.

## The rule

Every need belongs to one [need class](../GLOSSARY.md), and every class is
settled at the first of these places that applies:

1. **At its source.** A mechanism stops the class, so the need is never
   raised. A defect is fixed; a mechanic the line lacks is added.
2. **By the tick.** What remains is settled by the tick's own rule, from
   facts it reads itself, the way a re-drive is: idempotent work, once per
   change, within the recovery budget.
3. **By the steward.** What needs reading (a pull request's diff, a log, a
   check's history) is settled by a steward record the next tick checks
   against its own reads and applies, within the host's
   [steward remit](../GLOSSARY.md).
4. **By a person's answer.** What is a person's to choose arrives as a
   framed decision with options the tick carries out on one word
   ([structured-answers.md](structured-answers.md#the-tick-frames-what-it-detects)).
5. **By a person alone.** What only a person can do (fix a credential,
   approve an environment, clear a stuck deployment) is raised once per
   cause, saying exactly what to do.

A class may be settled in several places: its bulk at the source, the
remainder framed. A registry class stays a person's whatever the evidence
([ADR-0010](../docs/adr/ADR-0010-parking-is-reserved-for-registry-classes.md)).
A [recurring class](../GLOSSARY.md) in the outcome log that matches no row
below is a gap, and its weekly reflection finding proposes a row.

## How it works

### The classes

| Class | Shows on the line as | Settled |
| --- | --- | --- |
| Diagnosing CI repair failed, or a CI verdict could not be read | a drive handed to a person with its diagnosis and tracker issue when available (exit `21`), a verdict read failure (exit `1`), or a park on a cancelled run | at the source; by the steward; by an answer |
| A stage ended without a result | a failed follow-up, a pickup's question, a stage that died | at the source; by the tick |
| A stalled pickup | `stalled` | at the source; by the tick; by the steward; by an answer |
| A release blocked | a failed follow-up on every merge after the release | at the source; by an answer under `release`; a stuck deployment by a person alone |
| A registry park | a parked drive (exit `8`) | by an answer |
| A stall re-drive spent | a drive handed to a person (exit `14`) | at the source; by an answer |
| A pickup that could not claim its item | a pickup's question | at the source; by an answer |
| A conflict re-drive spent | a drive handed to a person (exit `9`) | at the source; by the steward; by an answer |
| Someone else's work read as a stalled pickup | `stalled` on items no launch claimed | at the source |
| A pass deadline, or edits a pass left unshipped | a drive handed to a person (exit `15` or `12`) | at the source; by the tick |
| The dispatcher's own turn failing | `ticks-failing`, `repository-failing` | at the source; the repair by a person alone, once per cause |
| A checkout an unlisted tree holds | a launch refused for a busy holder | at the source; by the tick where the host opts in (built); by an answer |
| A step a person owes after a merge | a failed follow-up asking about a step | at the source; by an answer for the rest |
| A follow-up that cannot reach the tracker | a failed follow-up on every merge of one repository | at the source; the credential by a person alone, once per account |
| A pickup's scope or batch question | a pickup's question | by an answer |
| An epic plan that cannot place its children | `epic-plan` on the epic; its children held naming it | by a person alone, once per epic and cause |
| A label write failing | `action-failing` on many pull requests at once | at the source |
| A branch to keep or delete | a failed follow-up | at the source (built) |
| A drive stopped with no exit | `stopped-unknown` | at the source (built) |
| Launches that raise no need | the outcome log only | at the source |

Each class's mechanism follows, in the order above. An issue number names
the step that builds it ([Build order](#build-order)).

#### CI repair spent, or a CI verdict misread

A drive's review converged and CI on its head still fails, or the drive
misread CI: a cancelled run read as failed, a CI-hold release read failed,
a check that fails by design while the hold is on read as a real failure.
Most of these have a mechanical answer, so no repair pass is spent on them.

- The drive re-runs a failed check once before it spends a CI-repair pass
  (`ci.rerun_failed_once`, #464). A failure on the infrastructure keeps its
  own re-runs and exit `23`; this re-run is for a failure in the code's own
  checks, such as a flaky test. The drive also keeps a cancelled aggregator
  from spending the budget (#713) and retries the CI-hold release read
  (#715), and the documented workflow keeps label events out of the
  cancelling concurrency group (#716).
- A [held-head check](../GLOSSARY.md) reads as held while `ci.hold_label`
  is on, never as failing, so no repair pass is spent on it. The drive
  recognises one by M13's shape; `ci.hold_sentinels` names the ones that do
  not follow it (#941).
- An [advisory check](../GLOSSARY.md), named in `ci.advisory_checks`, is
  one a repair pass cannot satisfy by itself, such as a scanner's quality
  gate. When every failing check on the converged head is advisory and the
  repository's `autonomy.park_classes` includes `reviewer-posture`, the
  drive spends no repair pass and parks once (exit `8`) under that class:
  **Fix the finding** (one repair pass aimed at it), **Waive it** (a
  person's decision recorded on the pull request), **Leave it to me**.
  Without that class, the key has no effect and the configuration check says
  so (#941).
- The number of repair passes is the repository's `drive.ci_repair_rounds`
  (#942).
- The steward may ask for one more re-drive when the failing job is a flake,
  and for a failed run's jobs to be re-run
  ([The steward's remit](#the-stewards-remit)).
- What remains is framed: **Re-run the failed jobs and re-arm**, **One more
  repair pass**, **Leave it to me**.

#### A stage ended without a result

A follow-up, pickup or steward pass ended and recorded no result: its
session died, or its result write failed on the host. The work is
idempotent and the fault is the host's, so no person is asked whether it
finished.

- The state database refuses a schema that disagrees with its version, and
  the host's health check, `jig doctor dispatch`, fails while ticks fail
  (#884). Every stage and every vendor writes a startup wall (#822, #590).
- A follow-up's single run again, which today covers a pass that died,
  also covers a pass whose result write failed, and waits until the host's
  health check passes. It stays one run again per follow-up, counted
  against the pull request's recovery budget; `failures.rerun_died: 0`
  turns it off, and it takes no bound above `1` (#944).
- A pickup that died or recorded no result is not started afresh, which
  could be a second implementer: it takes the stalled pickup's
  push-and-record relaunch, once, in its own tree (#950).
- A question a pass asks about the dispatcher's own database or host goes
  to the host need of its cause, never to a person as a pickup's or a
  follow-up's question (#944). A pickup stopped by a fault of its host
  (its result could not be written, its closing report gives the cause
  `environment` without a question or decision, or every recorded question
  reports the host's space, inodes or an unwritable directory as a failure)
  is held with the fault named while the health
  check fails, then relaunched once in its tree to resume the work, or
  picked up afresh when it never claimed the item (#1623). A restart that
  stops on a host fault again is one need for a diagnosing session, never
  a second restart; a person is asked to settle or release the item only
  where the relaunch rule does not take it.
- These re-runs are the tick's rule, beside the routine re-runs
  (`routine-reruns.ts`, `session-startup.ts`), never a steward record: the
  tick decides them from its own records.

#### A stalled pickup

An item is in progress with no running session. The dispatcher does not
start a claimed item afresh, since a second session would be a second
implementer. Most stalls are not abandoned work: the work landed in a pull
request the item was not linked to, finished work sits in a local tree
with nothing pushed, or the item was an epic.

- `do-item` pushes its branch and records its result before it exits.
- The tick moves an item to its `pr_open` state when an open pull request
  whose head branch is the one this host's launch record for the item names
  also names the item's key, as `do-item` links it (#949). Only the
  host that owns the repository writes, the item never moves to done, and
  the tick comments on the item from a fixed text naming the pull request.
  Where the repository names no `pr_open` state, nothing moves and the need
  is framed with the pull request named.
- An item no session holds is not a stall while an open pull request of
  its own repository that the line links to it (its branch names the key,
  its description closes the item, or the forge says it closes it) has a
  drive that is live or has converged and waits for its merge: the tick
  reports it, and the line shows it, as [carried](../GLOSSARY.md) by that
  pull request, whether or not the repository names a `pr_open` state;
  an item already in `pr_open`, or with a move to `pr_open` still to make,
  keeps that rule and is not listed as carried. A pull request
  from a fork does not carry it; one with no drive or a stopped drive
  leaves the need, which names it. An unread drive is named on the need.
  When open pull requests do not read, existing stall needs stay visible.
  New ones wait until the outage reaches `dispatch.stalled_after`.
- The tick finds unpushed commits or uncommitted edits in a stalled
  pickup's tree and relaunches that pickup once, in that tree and never a
  fresh one, with a fixed prompt to push and record, as an unshipped-edits
  re-drive is (`dispatch.stalled_relaunch: finish-once`, #950).
- Pickup planning never takes an epic itself: an epic is worked through its
  children (#951).
- The steward settles what needs reading with a `settle` record: link the
  item to a pull request no launch opened, or release a stale claim
  ([The steward's remit](#the-stewards-remit)).
- What remains is framed: **Release the claim**, **I'll handle it — hide
  this card**.

#### A release blocked

A merged pull request's follow-up cannot finish while a release is
untagged: its gates failed (usually on a flake), a required check was
never reported, or the website's deployment is stuck. Every later merge's
follow-up then asks the same question.

- The release step re-runs a releasing commit's failed gates once before it
  gives up on the tag (`changelog.release.rerun_failed_gates`), and the tag
  plan keeps reporting every untagged release, not only those newer than
  the newest tag (#958). A required check a finished run never
  reported does not hold every later tag (#722).
- A follow-up that finds its release untagged records "release owed" as a
  step a person owes (the `person-owed` routine class) and finishes. The
  tracker keeps one record per release, not one per merge (#957).
- Untagged releases of one repository that share a remedy are shown as one
  need, not one per version (#1533). The remedy is what is left to try:
  releases whose failed gates can still be re-run once group together, and
  releases whose re-run was requested group together. A lone release keeps
  its own need. The records stay per version: one reservation and one
  tracker item each.
- A group's need lists its versions and is answered on the tracker item of
  the newest. The answer covers every version listed. A version that gets
  its tag leaves the list, which changes the decision, and the need goes
  with the last one. Versions a person took (**Investigate**, **Tag it by
  hand**) keep the decision they answered, so tagging them one by one does
  not bring the need back. When that answer stops holding them (a later
  answer replaced it, or it was removed), they return to the groups above.
- That need is framed under `release`, act Authorize: **Re-run the failed
  gates**, **Investigate**, **Tag it by hand**. Once a release's one re-run
  was requested, its need offers only the last two.
- Tagging a release by hand where a re-run cannot (#894, #721), an
  environment approval and a stuck deployment (#711) stay a person's alone.

#### A registry park

A drive parked on a class the registry reserves for a person. These are
the decisions the line exists to hand over, so they are made cheap to
answer: framed with a recommendation and answered in a word from the
dashboard. The acceptance report (`main`'s release `jig dispatch log --acceptance`)
shows how often a class follows its recommendation, and a repository may
retire a class from `autonomy.park_classes` on that evidence. The steward
never answers a registry park.

#### A stall re-drive spent

A drive stopped `14` again at the head the tick already re-drove.

- A pass that stands down without acting records why, so the stop carries
  its reason (#960), and a recurring stall finding names the
  stalls it counted (#607).
- The re-drives per head are the repository's `dispatch.redrive.stalled`
  (#959).
- The steward takes no part: one more stall re-drive needs a guard of its
  own, read from the pass output its digest will carry, and is left out
  until that exists.
- What remains is framed: **Re-arm once more**, **Take it over by hand**,
  **Leave it to me**.

#### A pickup that could not claim its item

A pickup stopped because it could not claim: the assignment came through an
epic, the tracker's rate limit was spent, the claim query failed, or the
item was on the wrong checkout for its repository label.

- The work already under way stops most of it: a shared tracker request
  budget (#771) and one repository per tracker namespace for an unlabelled
  item (#774).
- An item a person held with `jig:hold` and then released is wanted again:
  its stale pickup record no longer holds it (#952).
- What remains is framed: **Assign it directly**, **Skip it**.

#### A conflict re-drive spent

A drive stopped `9` again at the same head and base head.

- The conflict-resolve round recognises a stacked base that was
  squash-merged, and merges with the earlier base's tip as the merge base
  (#961).
- The re-drives of a conflict, counted at its head while it still conflicts, are the repository's
  `dispatch.redrive.conflict` (#959).
- The steward may propose `rearm` once the base has moved, within its
  default remit.
- What remains is framed as a stall re-drive's is.

#### Someone else's work read as a stalled pickup

The stall watch read in-progress items assigned to a watched identity as
dispatched pickups. A served person's items count only when a pickup of
this host claimed them. `dispatch.stalled_scope: claimed` extends that to
the factory identity: an item stalls only when a launch record of this host
or a `do-item` claim marker took it; `assigned` keeps the wider watch, for
a repository whose factory identity nobody else uses (#948).

#### A pass deadline, or edits a pass left unshipped

A pass reached its deadline with its restarts spent (exit `15`), or ended
with edits it never shipped (exit `12`), most often because it ran a long
step in the background and ended its turn. The pass prompt requires the
gates in the foreground; the drive finds a background task still pending
when a pass ends and restarts the pass rather than stopping
(#962). The tick's re-drive in the same tree settles the rest
(#560 for exit `12`, with `jig send`'s re-arm verb).

#### The dispatcher's own turn failing

A host or configuration fault (an unreadable catalog, a configuration
error, the session runtime failing for every repository at once, a state
database out of step) is counted per scope, so one fault is raised for
every repository and tick scope it touches.

- The failure ledger names each failing row's cause, and the line shows one
  host need per cause, naming every scope it touches (`failures.group:
  cause`, #943). A cause is the class of the row's reason, from a
  closed list: the session runtime, the state database, the configuration,
  the tracker, the forge, other.
- `jig doctor dispatch` fails while ticks fail (#884), and a wake-up's
  failing row clears once sweeps of that repository succeed (#932).
- A repository's CI checks what the tick reads from it, with the tick's own
  readers, so a configuration error never reaches the host
  (#947).
- The repair itself is a person's.

#### A checkout an unlisted tree holds

A launch is refused because a worktree the session runtime does not list
holds the branch: another tool's worktree, an agent tool's worktree, or a
tree that leaked test processes keep in use. Some hold commits on no remote
branch.

- `jig gc` collects agent tools' and other managers' worktrees within its
  proven bounds (#343, #585), and test runs reap their orphan processes
  (#880).
- A holder whose branch the remote no longer has counts as unpushed only
  the commits whose change the remote's default branch lacks: neither the
  commit nor a later one has the tree of a commit on that branch, its patch
  is not there, and merging the checkout into that branch would change it. A squash-merged pull request's leftover checkout is
  therefore idle, so a follow-up detaches it, keeps its branch and lists
  both in its launch outcome rather than asking a person. A busy holder's
  reason names the commits that keep it busy.
- A holder with nothing in its tree, no unpushed commit and nothing using it
  is detached by the open itself, on every host. With `detach_idle_holders`
  on, so is a holder busy only with changes in its tree or index: no
  process, drive or session uses it and every commit is on the remote, and
  its changes stay in its tree. With `rescue_unpushed` on as well, a holder
  whose commits the remote lacks first has them kept on a
  [rescue branch](../GLOSSARY.md), a local branch the tick never pushes and
  `jig gc` never collects; the branch then moves back to the remote's copy
  where the remote has one, and the receipt and a comment on the pull request
  name the rescue branch and its clone. A rescue that fails leaves the tree as
  it is. Off, the need stays framed: **Detach the checkout**,
  **I'll handle it — hide this card** (#964).
- The busy-holder notice has a cause of its own (#629).

#### A step a person owes after a merge

A follow-up asked about a step only a person can take: which consumer
repositories get a migration item, a live check, an approval, whether to
file or close an item. A follow-up records such a step as `[person-owed]`,
files it and finishes. The routine classes a follow-up may settle
unattended are the repository's `dispatch.followup_routine`
(#965); a repository whose filing goes to a shared tracker can
turn `drafted-items` off. A list of consumer repositories in configuration
makes the migration question answerable without a person (#566).

#### A follow-up that cannot reach the tracker

A headless pass on one account cannot reach the tracker (an operating
system keychain approval, a lapsed connection), and every follow-up of that
repository fails on it. Before it launches a stage that touches the
tracker, the tick probes each admitted account's tracker credential
headless (`preflight: [tracker]`). On a failure it holds those stages back
for that repository and account, and raises one host need, act Authorize,
naming the account and the probe's answer (#945). Fixing the
credential stays the person's.

#### A pickup's scope or batch question

A pickup asked what belongs in a batch, whether to widen its scope, or in
what order to take dependent items. These are a person's, and the pickup's
pass frames them with its result
([structured-answers.md § Sessions frame their questions](structured-answers.md#sessions-frame-their-questions)).

A batch pickup's question is about the members it names. The members it does
not name, and the pass never claimed, are not its subject: the tick releases
them, so the queue picks them up and no need is raised for them. Claimed
siblings the question omits keep their batch hold and wait on the named
members' question without a need of their own. The last named member's
release, by an answer or by leaving the dispatch states, releases those
siblings from the batch record. A question that names no member is about the whole
batch: it is one need, on the first item in the dispatched batch (the item
its launch record is kept on), the other members wait on it
with no need of their own, and its answer releases every member the record
still holds that the pass never claimed. When an open pull request carries
that first item, or it rests in `pr_open`, its claim stays with
that pull request, and the members the pass never claimed wait on the
question like any other; the question is raised on that first item all the same.
Its answer goes to a continuation rather than to that first item. The scope is the
members the pass never claimed that the record still holds, that no session
holds and that the tracker reads unclaimed; the tick releases them in the
batch's launch record, reading the first item and each member once, and leaves
that first item, its claim and its pull request untouched. The answer's carry
names the scope, the first item and what carries it; the next pickup of any
member in the scope, a batch's included, takes it once, and a launch that
first item is part of never does. That session is handed the chosen option with
its bounds: no claim on the first item and nothing changed on its branch or pull
request, the answer acted on only for the scope, and a member another session
holds left to it. While it lives, its launch record holds the whole scope, so
no other launch takes a member it may act on; once it ends, a member it did
not claim is an ordinary unclaimed item. A launch that does not start gives
the carry back for the next one. The answer reads done because the release
carried it out, its detail names the members released and the first item kept,
and, once a pickup takes the carry, which launch was handed it. Once the
answer released every member the pass never claimed, the question is not
raised again while that first item keeps its claim. With no
member left to act on, or when what carries the first item cannot be read that
tick, the answer is refused with why, and the person answers again once that
changes. Releasing that first item any other way, as when its pull request merges
and it leaves the dispatch states, frees the members as for any whole-batch
question.

A pickup hold with a dependency (a pull request to merge, an item to close)
is not a need while the tick reads that dependency every tick: the item is a
held row under Queue, and the hold lists nothing among what waits on a person.
A hold with no dependency, one whose stored dependency cannot be read, and one
whose pull request closed unmerged is a person's to release or settle.

#### An epic plan that cannot place its children

An epic's execution plan alone decides which of its children may start, and
in two cases no rule will release a child it holds: the plan cannot be
applied (its Execution Plan heading has no machine-readable block, it was
written for another epic, or the tracker's `blocks` relations contradict
it), or it does not name the child, such as a sub-issue added after the plan
was written. Only a person settles either, by re-running the planner or
removing the plan, so the epic raises one need of cause `epic-plan`, act
Do, once per reading and cause, framed as one manual action: re-run the
planner or remove the plan (#1144). Each child it holds says, in its Queue
line, that it waits on that need; a child the plan leaves out reads "not in"
the epic's plan and says it waits on the need raised. A plan
step waiting on its predecessors is a wait that ends by itself: it names
each predecessor and its state ("waiting on #12 (in progress)") and raises
no need. Repositories that read the same tracker report the need once.

#### A label write failing

A new state label shipped before the repository had it, and every label
write in that repository failed. The tick creates a missing dispatch label
the way `main`'s release `jig dispatch labels` does, and reports one repository need when it
cannot, never one per pull request (#946).

#### Settled at the source already, and cost without a need

- **A branch to keep or delete.** The follow-up keeps and lists a local
  leftover (`local-leftover`) and finishes.
- **A drive stopped with no exit.** The tick re-arms it within the recovery
  budget; #543 holds the wording of a person's stop.
- **Launches that raise no need.** Exit `4` re-arms of a drive that is not
  judgeable yet (#524), and a takeover the drive refuses as a usage error
  (exit `2`), launched again at the same facts within minutes: a re-arm or
  takeover that ends `2` is not launched again at the same facts
  (#963).

### Grouping by cause

One cause fans out: a release's failed gates reach every later merge's
follow-up, one session-runtime failure reaches every repository, one
missing label reaches every pull request, one credential reaches every
follow-up of a repository. Wherever a class's cause is a fact of the host,
the release or the repository rather than of one target, the line keeps
one need per cause, naming the targets it holds, and the targets carry no
need of their own for that cause; a target with another cause keeps that
need. A cause is settled once, and its targets leave the line with it.

### Identical questions fold

A cause of one target is not grouped on the line, but the same question
asked of many targets is one card wherever a person reads Needs you's rules.
Needs of one host's line are a [question group](../GLOSSARY.md) when they
share the act and the number of decisions, and each decision has
the same kind, class, station, question, recommendation, options (each name,
what it changes and costs), steps and interplay once the need's own target
identifier is replaced. Any other identifier in the text stays, so a
question naming another item groups only with questions naming that item;
the repository and the cause are not part of the key, and each target listed
names its own.
A need without framed options, one whose answers keep it waiting (stale,
disputed, not read) and one whose answer the tick refused are always cards
of their own. The rule is `plugin/shared/question-group.ts`; the dashboard
draws the card from it ([dispatch-dashboard.md](dispatch-dashboard.md)), and
`jig ask --waiting` keeps one entry per target address, each naming its
group (`questionGroup`) with the identity the card carries. One answer on
the card is each target's own station answer, so every station still checks
its answer on its own.

### The steward's remit

The steward reads a digest and proposes records; the next tick checks and
applies them under its own guards
([ADR-0018](../docs/adr/ADR-0018-the-steward-proposes-within-a-remit-the-host-widens.md)).
Its default remit stays the record kinds
[the steward records chapter](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/protocol/steward-records.md) lists:
`rearm`, `resume`, `need`, `facet`, `order` and `cause`. A host may widen it with further record kinds. Each guard is read by
the tick from the forge, the tracker and its own records, never from the
steward's digest or its words:

| Record | For | The tick applies it only when |
| --- | --- | --- |
| `settle` with `link` (the item, pull request `#N`) | a stalled pickup whose work is in a pull request no launch opened | the pull request is open, in the same repository, opened by a login the repository trusts (a writer, or one of `dispatch.adopt.authors`), and links the item in the repository's `pull_requests.issue_link` form; the tick moves the item to `pr_open`. A merged pull request is not settled this way: its need is framed with the link named, and an item is never moved to done |
| `settle` with `release` (the item) | a stale claim, including a pickup that ended on an immediate startup or transient tool failure | a launch record or claim marker of this host made the claim, no session holds the work, no open pull request carries the item, and its tree is clean with zero unpushed commits. For ended pickups the tick verifies the latest launch's failure before moving the item back to the state a pickup starts from |
| `retry-followup` (merged pull request and failed launch) | a transient tool failure after the follow-up's routine recovery stops | the tick verifies the latest local failure, current claim marker, merge and label state, and absence of live holders. It posts a fixed audit comment before releasing the marker. The owner host allows one extra attempt per pull request and three per repository in a rolling week |
| `redrive` (the pull request, class `flake`) | a spent re-drive of a ledger from before CI diagnosis (exit `21`) | the forge shows the failing job passed on the base, or on another run of the same head; one per head, at most three a week per repository, on top of `dispatch.redrive.ci` and within the recovery budget. Reaching the weekly cap records a reflection finding proposing a rule |
| `rerun-checks` (the run) | a failed run on a converged head or a releasing commit | the run's commit is the pull request's head or the releasing commit, and `shared/ci-infra.ts` or the job's history on the forge classifies the failure as passing; once per run |

For each widened record it applies, the tick comments on the item or the
pull request from a fixed text: the record kind, the facts it checked and
how to reverse it. Its steward-supplied reason stays in the owner host's
state database and is never posted, since it is text a pass wrote after
reading untrusted input.

A re-run of a stage that ended without a result is not a steward record:
the tick owns it ([A stage ended without a result](#a-stage-ended-without-a-result)).

**What comes first.** The widened kinds ship only once the steward reliably
finishes and can see what it judges:

1. The steward's digest carries, for each target, the tree's git state
   (branch, unpushed commits, uncommitted edits), the last pass's output,
   the pull requests that name the item, and the failing job's history on
   the head and the base; and fewer than one steward pass in twenty ends
   without submitting, over a week on the owner host (#953). The
   trigger runs on a backlog of unjudged items (#924), and an unapplied
   proposal is accounted for (#925).
2. Then `redrive` (#955) and `rerun-checks` (#956), in either order.

**Its boundaries stay.** It never launches work, merges, answers a registry
park, re-arms a drive a person stopped or held, writes a tracker item's
done state, changes configuration or sends free text. A record's fields
other than its reason are closed: targets, kinds and classes from fixed
lists, checked at submit. What an injected instruction can ask the tick to
do is what the tick would do anyway on the same facts.

### Configuration

| Key | Layer | Default | Why there |
| --- | --- | --- | --- |
| `ci.rerun_failed_once` | repository | `true` | How a flaky check is treated is the repository's CI posture (#464) |
| `ci.hold_sentinels` | repository | `[]` | A held-head check M13's shape does not recognise is named in the repository's own workflows |
| `ci.advisory_checks` | repository | `[]` | Which checks a repair pass cannot satisfy (scanners) is the repository's |
| `drive.ci_repair_rounds` | repository; the environment's `DRIVE_PR_CI_REPAIR_ROUNDS` still sets one run | `2` | The cost of a repair pass is the repository's CI cost |
| `dispatch.redrive.stalled`, `dispatch.redrive.conflict`, `dispatch.redrive.ci` | repository, capped by the host's `redrive_max` | `1` per head (for a conflict, per head while it still conflicts, else per pair of head and base head) | The behaviour is the repository's; the host pays for the passes |
| `redrive_max` | host | `1` | The most re-drives per head any repository on the host may ask for |
| `dispatch.stalled_scope` | repository | `claimed` | How a repository's tracker marks a claim is its own |
| `dispatch.stalled_relaunch` | repository | `finish-once` | Whether unpushed pickup work may be finished unattended (`never` turns it off) |
| `dispatch.followup_routine` | repository | `[local-leftover, person-owed, drafted-items]` | What a follow-up may file unattended in that repository's tracker |
| `changelog.release.rerun_failed_gates` | repository | `1` | Release policy is the repository's |
| `changelog.release.tagged_by` | repository | `workflow` | Who tags a release is the repository's release procedure |
| `steward.remit` | host, capped by each repository's `autonomy.max_level` | `[]` | The record kinds added to the steward's default remit: the host opts in to `settle`, `redrive`, `rerun-checks` and `retry-followup`. In a repository whose `max_level` is `attended`, the tick turns such a record into a framed need |
| `failures.rerun_died` | host | `1` | A host fault is the host's to retry |
| `failures.group` | host | `cause` (`scope` keeps one need per scope) | One need per host fault |
| `preflight` | host | `[tracker]` | Credentials belong to an account on a machine |
| `detach_idle_holders`, `rescue_unpushed` | host | `false`, `false` | Worktree layouts and the other tools that make them are the machine's |

Host keys live in the machine's dispatch file, `~/.jig/dispatch.yaml`,
`steward.remit` under its `steward` section; repository keys in
`.config/jig.yaml`. The existing settings keep their layers:
`autonomy.park_classes` and `autonomy.level` in the repository,
`steward.enabled` and the stages in the machine's dispatch file, `serve` and
`serve_defaults` on the host.

### What changes in the dispatcher's rules

Two of the dispatcher's standing rules
([dark-factory-dispatch.md § What it never does](dark-factory-dispatch.md#what-it-never-does))
narrow once this is built:

- **It writes to the tracker of its own accord** in one more place: it
  moves an item to `pr_open` when an open pull request on the branch of
  this host's launch names it, and applies a steward `settle` record under
  its guard. It never writes an item's done state.
- **It relaunches a stalled pickup** once, in the same tree, to push and
  record work the tree already holds; where that pickup stopped on a host
  fault, the relaunch may also finish the item's work once the host is healthy.

And one rule of its launch records widens: a follow-up's run again also
covers a result write that failed, and waits for the host's health check.

## Build order

One pull request per issue; each is usable alone. The epic,
#940, holds them in this order:

1. **Stop spending CI-repair passes on what a pass cannot fix.** #464,
   #713, #715, #716, #941, #942.
2. **Make host faults the host's.** #884, #943, #944, #822,
   #590, #945, #946, #947.
3. **Settle pickups mechanically.** #948, #949,
   #950, #951, #952.
4. **The steward's digest and its no-result rate**, first:
   #953, with #924 and #925. Then #955 and #956, each blocked by #953.
5. **One need per release.** #957, #958, #722.
6. **Re-drives: configuration and diagnosis.** #959,
   #960, #607, #961, #962, #560, #524,
   #963.
7. **Clear held checkouts.** #343, #585, #629, #964.
8. **The follow-up's routine classes as configuration.** #965.

Steps 1 to 3 are independent and may run side by side; step 4's first
issue may start at once, and its later issues wait on it. #944 waits
on #884, whose health check it reads.

## Left out

- **The steward on more repositories.** It runs for the owner host's
  checkout of one repository; widening it waits on the tracker's request
  budget (#771) and the steward's own queue reads (#738).
- **A steward record that re-runs a stage, or re-drives a stall.** The tick
  owns the first; the second waits on a guard of its own.
- **The Ready re-gate loop**, a drive marking a pull request Ready and
  re-gating until a person marks it by hand. Too few occurrences to show a
  cause; it is filed once it recurs.
- **Retiring a registry class.** The acceptance report gives the evidence;
  a repository's maintainers decide, in its configuration.
- **A sweep of the needs raised before this.** Clearing that backlog is a
  person's one-off task, not a mechanism.
