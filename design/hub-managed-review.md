# Coordinating independent code review in the hosted hub

**What problem this solves.** A reviewer can spend money analyzing an
obsolete change while a developer waits for feedback on the current one.
Two services can pay to review the same commit. A successful check can
conceal unfinished analysis, and a resolved comment tells us little about
whether the suspected defect was real. Teams need to see what was checked,
what remains, who can act and what it cost to get a correction verified.

This proposal connects [the hosted hub](hosted-hub.md) (retired plan item 49) and the reference reviewer in
[the plan](plan.md) (item 60). It separates [managed review](../GLOSSARY.md#managed-review)
from the [review before a push](../plugin/skills/review/README.md)
and from the [pull request drive loop](../GLOSSARY.md#pr-drive-loop) that
responds to feedback. It proposes no change to current merge authority.

## How it works

### Where the reviewer runs

| Option | What the team gains | What the team pays for |
| --- | --- | --- |
| Run a reviewer independently in continuous integration or as a service | Simple adoption without a hub, independent releases | Each installation discovers changes, schedules work and manages its own budget |
| Put the engine inside the hub | One deployment, direct access to review state | Couples availability and upgrades, puts model access and untrusted code near shared authority |
| Let the hub schedule an independently released engine | Shared evidence, priorities and budgets across repositories, a choice of engines | Requires a versioned execution contract and an explicit handover of responsibility |

Choose the last option for managed review. Keep independent installation
as proposed in [draft ADR-0027](../docs/adr/ADR-0027-jig-ships-a-reference-reviewer.md).
An installer could supply both programs while keeping their processes,
credentials and release schedules separate. A team can still use an
external reviewer whose existing evidence the drive recognizes.

The hub determines what review is owed. An enrolled host admits execution
under its local account and resource policy. An isolated reviewer reads
the pinned change and reports findings. A trusted host publisher owns
managed writes under a dedicated reviewer identity. The hub's read-only
integration stays read-only. Keep review credentials separate from the
author, the correction worker and the merge identity.

For each repository and reviewer profile, designate one automatic trigger.
An independently polling service and a repository workflow must both
stand down before managed scheduling starts. Stop new runs, drain paid
requests and publications, reconcile uncertain sends and fence old
credentials. Record the owner's choice, generation and last settled
revision in protected state. Require the new owner to verify exclusion
and reconcile current heads before admitting work. Apply the same rules
in reverse and on restore. If the owner cannot establish exclusion, hold
that profile. A hub outage never enables a fallback poller.

Follow [source authority transfer](hosted-hub.md#who-may-publish) for
changes to a source binding. A profile switch alone cannot issue a new
source binding or bypass a managed repository's publication rules.
External people and independent services may still supply feedback under
their own identities. Their work stays outside the managed spend guarantee.

### What the change requires

Read policy from the protected base. Pin the reviewer, its tools and
configuration independently of the change. Treat code, descriptions,
comments and suggested patches as untrusted evidence. Give the worker
a bounded snapshot through the host, restrict outbound access and keep
provider keys and write credentials out of its environment.

Record the reasons for each review requirement. Compare intended scope
to the diff, trace affected callers through the [change-area catalog](../GLOSSARY.md),
check verification evidence, estimate rollback difficulty and ask how a
failure would be detected. Include permission changes and sensitive data.
Show the evidence, missing checks, expected impact and recovery steps in
the review summary. Keep this assessment separate from the [Delivery Unit](../GLOSSARY.md#delivery-unit) estimate
in the [measurement study](hub-delivery-units.md).

For example, one line widening a grant can require an independent
security review, negative access tests and a person's approval. A large
regeneration may need a standard review and reproducibility evidence.
A model can recommend extra review. Only trusted policy selects mandatory
checks, independent reviewers and human decisions. Missing evidence
leaves the requirement open. Neither a low score nor an exhausted budget
can waive it.

### Scheduling and paying for review

Use a distinct queue and pay-as-you-go budget for review. Implementation
may use subscription capacity. Both consume host capacity under existing
admission rules. Prioritize changes waiting on review alone, age waiting
requests to avoid starvation, and limit concurrency per account and
repository. Keep scheduled second opinions distinct from retries.

1. **Identify.** Collapse notifications into a refresh. On trusted evidence,
   key the requirement within the [hub instance](../GLOSSARY.md#hub-instance)
   by forge, repository, pull request, head and base commits, policy and
   reviewer profile revisions and purpose. Retain the input digest,
   source and profile generations and evidence revision. A second delivery
   finds the same requirement. A rerun needs an authorized new attempt
   with its own reason, actor, limit and [idempotency key](../GLOSSARY.md#idempotency-key).
2. **Reserve.** In the serialized [work partition](../GLOSSARY.md#hub-partition),
   check active attempts, current generations, grants, stops and all spend
   limits together. Reserve an enforceable upper bound before starting.
   For a limit of 100, with 70 settled and 20 reserved, two simultaneous
   requests for 8 each can admit only one. Reject hard-cap execution
   when a provider or shared account cannot enforce the bound. Expose a
   forecast separately where only an estimate is possible.
3. **Run.** Bound model turns, tokens and wall time. Apply the
   [one-use admission rules](hosted-hub.md#who-may-publish) separately
   to launch and each paid call. In one transaction check the live
   lease, stops, current grants and input revision, debit the call's
   bound against the reservation, consume permission and record the call
   as possibly sent. Keep that debit in outstanding liabilities.
   Only the original invocation may use the signed receipt. The trusted
   adapter checks and durably marks it used before a single handoff
   through [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
   Disable implicit retries. On a lost reply allow status checks only.
   Hold the amount until settlement or proof that the sender cannot
   resume and the call cannot land. A provider seeing no request yet
   cannot exclude a paused sender. Escalate unresolved sends.
4. **Account.** Settle each provider charge once across reports and replays,
   including failed and superseded attempts. Retain rate revision, billing
   class, currency and attribution to calls, attempts and parent runs.
   Reconcile estimates against bills without adding both. Carry open
   liabilities across budget windows and recovery. Superseding a review
   stops further work where possible, never erases a charge.
5. **Validate.** Bind the authenticated result to the attempt, input,
   requested checks, coverage by check and artifact digests. Record
   complete, partial, skipped, failed or superseded separately. Distinguish
   complete coverage with blocking findings from a clean result. A capped
   run with a stamped commit and a neutral check remains partial if any
   required analysis was omitted. An unknown coverage claim cannot satisfy
   managed policy. Reassess on a new head, base or governing policy. Start
   with full review of the new inputs. Enable reuse only after proving which
   prior evidence still applies and binding a new result to the new inputs.

Before making a review mandatory, require both
[readiness routes](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
and [delegated merge admission](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
to check the current requirement and result together. Invalidate stale
readiness even if the head is unchanged and the last check is still
green. Require the destination to enforce protected conditions
atomically at merge. If the forge cannot enforce a required condition,
keep the proposed policy advisory. Changing the merge contract requires
its own decision.

### Where feedback lives

A [finding](../GLOSSARY.md#finding) is a claim with supporting evidence.
Keep its identity separate from its location, discussion and disposition.
Record origin, reviewer and attempt, affected revision, path and range
when available, category, severity, confidence, rationale, evidence
references, visibility and the revision of the finding itself. Link
external thread, comment or summary occurrences by their own stable
identifiers and revisions. Group likely duplicates by change and cause
for triage. Similar text alone cannot discharge another obligation.

| Publication policy | Use | Constraint |
| --- | --- | --- |
| Forge first | Independent installs and external contributors | Publish actionable findings as review threads, retaining supported overflow in a readable summary |
| Hybrid | Preferred managed path | Keep intermediate analysis and duplicate evidence private. Publish required feedback, coverage and current outcome through the forge |
| Hub only | Possible later for private collaboration | Requires a new evidence contract, accessible appeals and enforceable merge gates before it can replace required forge feedback |

Never reveal restricted evidence in a public summary. If a required finding
is sensitive, publish only a safe blocking status and direct authorized
people to a protected resolution path. Keep the gate closed if responsible
people cannot access it. Check current repository and finding permissions
on reads, publications, aggregates and exports. Invalidate cached views on
grant changes. Retain redacted evidence under deletion and retention rules.
Keep minimum replay and unresolved obligation records independent of
expiring comment bodies. Missing evidence cannot imply resolution.

### What a reviewer hands over

Ask every managed reviewer for the same report format, so a team can
change reviewers without changing the hub. Use [SARIF](../GLOSSARY.md#sarif)
2.1.0, a published standard that existing analysis tools already write.
This profile says where each part of a review goes. "Run" and "result" are
SARIF's words for one review and one finding.

| Part of the review | Place in the SARIF report | Required |
| --- | --- | --- |
| Repository and commit that were read | `repositoryUri` and `revisionId` in `versionControlProvenance[]` | Yes |
| Reviewer and its version | `tool.driver` | The name |
| Profile version | `profile`, a whole number, in the run's `properties.jig` | Yes |
| Whether the review finished | `invocations[].executionSuccessful` | Yes |
| Whether it read the whole change at that commit | `coverage`, either `complete` or `partial`, in the run's `properties.jig` | Yes |
| Round and model | `round`, a whole number, and `model` in the run's `properties.jig` | No |
| Findings | `results`, an empty list when there are none | Yes |
| Identity of the finding | The result's `partialFingerprints["jigFinding/v1"]` | Yes |
| Claim and rationale | Plain text in `message.text`, with formatting in `message.markdown` | The text |
| Category | `ruleId` | Yes |
| File, and the line or range | `locations[].physicalLocation` | When the finding has one |
| Severity | `severity` in the result's `properties.jig`: `blocker`, `high`, `medium` or `low` | Yes |
| Severity for other tools | `level`: `error` for blocker and high, `warning` for medium, `note` for low | Yes |
| Whether the reviewer advises against showing it to the author | `held`, true or false, in the result's `properties.jig` | Yes |
| Confidence, dimension, effort and scope | A word each in the result's `properties.jig` | No |
| Evidence references | `relatedLocations[]` for code, a link in the message for anything else | No |

A review that read only what changed since an earlier one is `partial`, and
so is one that cannot tell. An attempt that never began to read hands over no
report.

SARIF reads single braces in a message as placeholders, so write a literal
`{` or `}` twice. It allows no HTML in a message, so escape text such as
`<branch>` in the Markdown. The hub renders no HTML from a report.

Derive a fingerprint from the claim and the file, if there is one, and never
from the line. It then survives an edit above the finding. A renamed file
starts a new finding. When the same claim stands at several places in one
file, report each place and add the text of the flagged code to each
fingerprint. When that text is the same too, number those findings `#1`, `#2`
and so on. A number can move to another place with the next edit, so a decision
about a numbered finding ends with its commit.

Treat the report as a claim. The hub keeps in its own record of the attempt
what this profile leaves out: the base commit, the version of the review
policy, the coverage it asked for, and each finding's visibility and
revision. `held` is only the reviewer's advice on visibility. SARIF's own
`policies` describe the settings of analysis rules, not a review policy. The
profile has no list of the checks a review completed yet, so a report alone
cannot satisfy a requirement that names checks.

The published schema makes most of this profile optional, so the hub checks
it separately. Refuse a report unless:

- it holds one run, with a profile version the hub knows
- that run names one repository and commit, and they are the pinned ones
- it says in one invocation whether the review finished, and states its
  coverage
- it has a list of results, even an empty one
- each result has text, a category, a severity with the matching `level`,
  `held` and a fingerprint
- no fingerprint repeats

An empty list of results counts as a clean review of the change only when the
review finished and its coverage is `complete`.

On 2026-12-28 a throwaway converter wrote 11,365 stored results of Jig's own
reviewer, with 27,816 findings, in this profile. Every report passed the
published schema and these rules, and every finding came back unchanged. Of
the reviews, 3,393 had read the whole change. The others came out as
`partial`: 2,254 were cut short or did not finish, 2,241 had read only what
changed since the last round, and 3,477 had no recorded scope. Of the
findings, 7,983 were `held`. A second test broke one rule at a time in 17
made-up reports: the schema accepted all 17 and the rules refused them all.

The stored results come from one reviewer and cannot test everything. None had
a range, an evidence reference, an effort, a finding without a file or a claim
repeated within a file. The converter put the reviewer's Markdown in both
message fields and did not escape the 103 findings with text that reads as
HTML. Test those before fixing the profile.

### How a correction happens

Today the [drive](../plugin/skills/drive-pr/README.md) reads unresolved
threads and supported summary formats. Its [reviewer-evidence contract](../GLOSSARY.md)
can accept a neutral check for a clean push in review object mode.
Keep that compatibility for external reviewers. Require explicit coverage
for managed review and withhold a passing forge check when required
evidence is incomplete. In the [hosted workflow](hosted-hub.md#what-makes-work-eligible),
the hub records successive rounds. A new review or external comment wakes
evaluation for an already authorized drive. It cannot grant permission to
fix an arbitrary pull request. A person can initiate work through the
normal authorized path.

Freeze a batch of current finding and thread revisions for one round.
Triage each as accepted, duplicate, disputed, deferred or requiring a
person. Apply the repository's [disposition rules](../plugin/skills/resolve-review-comments/references/triage-rubric.md).
An accepted correction can proceed automatically within that authority.
One [work order](../GLOSSARY.md#work-order) asks an isolated worker to
propose related fixes and replies. The host checks the changes and
revalidates each target at the source. Only its trusted publisher may
push or reply. Maintain one writer per shared source branch across pull
requests and retain exclusivity through an uncertain send.

For example, a reviewer and a person report the same missing check.
Investigate once, link both claims, test the correction, verify the push
and independently verify the new revision. Address the person's thread
under its own rules. A new comment arriving during correction invalidates
the old decision to resolve that thread. Closing an internal claim
never closes an external thread by itself.

An independent edit can still arrive after the publisher's final read.
Require the forge to [check the frozen thread revision atomically](hosted-hub.md#who-may-publish)
when resolving it. If the revision changed, refresh and triage again.
If the forge cannot enforce the condition, refuse automatic resolution,
leave the thread open and ask a person to act.

Require independent verification before calling a correction verified.
Record who decided each disposition and the evidence it used. Check the
complete external inventory, required coverage and unresolved internal
obligations before declaring convergence. Bound rounds, elapsed time and
spend across replacement attempts. Escalate repeated failures or contested
decisions to a person. Preserve [delegated merge rules](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
including fresh source checks at the certified head. Neither a reviewer
nor a correction worker may authorize a merge.

## Before generating validators

The [protocol](hub-protocol/README.md) specifies how to respond
to review. Managed production of reviews is a proposed extension.
Keep the [capture boundaries](hub-storage/evidence.md#capture-boundaries)
for both workflows distinct from future authority.

| Existing boundary | Capture or decide now | Later extension |
| --- | --- | --- |
| [Source reads and observations](hub-protocol/catalog-identity-and-sources.md) | `OP-SRC-03` refreshes reviews and threads. Retain source IDs, actor identity, event and observation times, revisions, checked head and completeness locally. `OP-SRC-06` reports thread counts and `OP-SRC-07` check status. Neither proves review coverage. Mark missing history explicitly. | Authenticated per-requirement results from enrolled reviewers |
| [Host evidence](hub-protocol/catalog-host-and-worker.md) | `OP-HOST-08` can return a review page with `threads` and `summaryFindings`. Keep source, revision, finding identity, author and completeness. `OP-VIEW-08` is display only. | Scoped reads and conditional disposition writes for native findings |
| [Worker response](hub-protocol/schemas/worker.schema.json) | `OP-WORK-04` retains the thread-only path. For a paged response, pass the page by snapshot, echo `reviewPage` in `review.proposed` and match each outcome to its exact occurrence. | Independent execution orders and typed finding outcomes, separate from `review.respond` |
| [Result accounting](hub-protocol/schemas/host.schema.json) | `OP-HOST-07` can include `runEvidence`. Preserve stage, checks, coverage and charge claims. [Reconcile](hub-storage/evidence.md#folding-work-results) response work separately from reviewer spend. | Budget reservations, call reconciliation and typed coverage |
| [Effects](hub-protocol/schemas/effects.schema.json) | `OP-EFF-01` through `OP-EFF-04` govern existing launches and writes. Each review page launch names its page, and the Hub [admits it](hub-protocol/ordering-and-recovery.md#review-page-admission) only after the launch before it settled with a recorded result. Verify all required response actions against the closed target list. `OP-EFF-05` remains the delegated merge path. | Explicit targets for reviewer check publication, inline review creation and paid calls. A generic comment or launch grants none of these. |

For a [summary-only review](hub-protocol/fixtures/accepted/review-summary.json),
send an empty `threadOutcomes` list. Each `summaryOutcomes` entry names
the source kind (review body or summary comment), source ID, source
revision, finding ID and disposition. It cannot request a thread reply
or resolution.

Request only `review` in `include`. For [continuation](hub-protocol/fixtures/accepted/review-next.json),
send `reviewContinuation` with the inventory digest, next offset and
total. Honor byte limits and at most 200 combined outcomes per page.
Authorize each handoff separately. Require contiguous, complete coverage
under one grant, pull request, head, base, evidence revision, authority
and owner policy before applying any response. An edited summary or
changed binding invalidates the old inventory.

Run the [protocol verifier](../tools/design/verify-hub-protocol.ts).
Replay the [review cases](hub-parity/README.md#review-cases) for
summary-only, overflowing and interrupted responses, edited summaries and
obsolete, late or partial results. Separately replay
[workflow parity cases](hosted-hub.md#proving-parity-before-the-cutover)
with external comments and a skipped review. An unrepresentable required workflow
blocks that boundary. Keep optional managed scheduling out of the
cutover prerequisite.

## What to prove and measure

Use [bounded models and inductive proofs](hub-verification.md#which-rules-to-prove)
for admission and recovery. Replay each counterexample against the
implementation and test the assumptions at real adapter boundaries.

| Safety property | Fault the test must detect |
| --- | --- |
| One authorized paid attempt per requested occurrence | A webhook replay and restart both launch work |
| Settled spend plus outstanding reservations stays within a hard limit | Two hosts independently admit against the same balance |
| Uncertain calls retain their budget | A paused adapter resumes after a negative lookup freed its reservation for a second call |
| Only complete current evidence can satisfy a managed requirement | A capped result passes, or a base or policy change leaves an old green check usable on either readiness route or for delegated admission |
| Only a current disposition affects its occurrence | A person edits a thread after admission but before the forge applies a resolution, and the old decision closes it |
| Publication and recovery retain exclusive authority | A new writer takes over while the earlier send is uncertain |
| Replayed billing and results contribute once | A delayed parent report charges child usage twice or closes a later attempt |

Also test successful completion after reconciliation. No proof of local
admission can establish that a remote service billed once or that the
reviewer found every defect.

Extend the [finding cost study](review-finding-cost-study.md) with
reviewer spend, investigation, correction and repeated verification shown
separately. Track time waiting for review, time to verified correction,
false alarms, repeated causes, independently confirmed defects, defects
escaping review and additional confirmed findings from a second reviewer.
Compare matched risk and workload groups over equal observation windows.
Report cost per delivered unit beside those outcomes, with coverage,
unallocated spend and missing evidence visible. Withhold unsupported ratios
as [the measurement design](hub-data.md#measurement-and-comparison) requires.

## Build order

1. Verify the response and evidence examples before generating validators.
   Separately test an independent reviewer against the drive contract.
2. Replay historical inputs with no publication or dispatch. Compare the
   proposed requirements, budget decisions and findings with observed
   outcomes. Keep experimental charges separate.
3. Specify and test managed execution and accounting. Pilot one opted-in
   profile after verified transfer, keeping the existing independent
   approval requirements. Exercise interrupted handover and recovery.
4. Add protected findings and hybrid publication. Enable automatic
   correction only after independent verification, external feedback and
   repeated-round limits work together. Require a separate policy decision
   before any new evidence can satisfy a mandatory gate.

## Left out

This proposal neither publishes a reviewer nor changes a licence. It
requires no legacy hub data. Further engines, incremental analysis and
private-only enforcement can be evaluated after the managed path has
been tested.

## Review

On 2026-12-17 an independent Codex reviewer examined review authority,
recovery, verification and the build order at
`4ebdf48131834c827f4150c642d3ab20b81b4b9c`.
