# Jig Procedures

**What problem this solves.** A change in one directory starts every test.
Another changes the default for a setting and leaves the instructions behind.
A maintainer can investigate either once. It takes more work to repeat the
investigation across repositories, remember what was already considered and
tell whether a fix helped.

A [procedure](../GLOSSARY.md#jig-procedure) describes a repeatable investigation.
It names the evidence a check needs, where a model may add judgment and how
to check the outcome. A repository can write its own or select one maintained
elsewhere. The host controls access and spending.

This is a design under [Later](plan.md#later). The manual pilot is built in
[tools/procedures/](../tools/procedures/README.md), and no study has run yet.
Everything under [Beyond the pilot](#beyond-the-pilot) is proposed. **The pilot
runs manually on historical Jig changes and writes local reports.** It tests a
pinned catalog and the [Jig Exchange](exchange.md) discovery format locally. No installation,
publication, background work or change to a repository follows from a report.

## A maintainer's first run

A maintainer wants to know whether a model spots anything useful that a
repeatable check misses. They choose a range from local history, a trusted
procedure revision independent of the changes under examination, and a
host-approved execution profile. The model acting as a
[judge](../GLOSSARY.md#jig-procedure) can challenge findings or add its own.
The pilot command is `tools/procedures/replay.ts`, outside the released
plugin. Its [guide](../tools/procedures/study/README.md) lists every step and
what the host must grant.

```sh
bun tools/procedures/replay.ts prepare --study study.yaml
bun tools/procedures/replay.ts run --study-id "$study"
bun tools/procedures/replay.ts grade --study-id "$study" --verdicts grades.json
bun tools/procedures/replay.ts report --study-id "$study"
```

Preparation validates the study, prints its identifier, selected cases,
exclusions and maximum cost, and makes no model calls. When the host lacks
isolation, an approved model, a budget or a named grader, it prints the
selection with each missing piece and freezes nothing. The maintainer sets
`study` to the identifier. A run saves the comparison and a separate packet
for an independent grader. Grading imports the grader's decisions against
that packet. Reporting works even after an interrupted run. It lists missing
evidence and unfinished cases alongside the usable comparisons.

For example, the check attributes a full test run to an unowned file. The
model points out that the same change edited code loaded by every test.
The grader can verify that the full run was necessary. The report credits a
false alarm avoided. It claims no reduction in compute cost.

## How it works

The same contracts apply to a local definition and a shared one. Keep the
trusted procedure, the evidence being examined and the grader's later
knowledge separate throughout the run.

| Step | Owner | Result |
| --- | --- | --- |
| Select | Host | Frozen case list, scope, revision and reasons for exclusions |
| Resolve | Jig | Validated procedure, provenance and effective permissions |
| Collect | Named evidence readers | Bounded snapshot with completeness per input |
| Check | Isolated check process | Candidate findings and explanations for skips |
| Judge | Optional fresh agent session | Proposed additions, confirmations and dismissals |
| Record | Jig | Validated observations, costs and a readable local report |
| Evaluate | Independent grader and later checks | Finding validity and intervention outcomes recorded separately |

### A procedure an organization maintains

A catalog is a repository with a `catalog.yaml` mapping qualified names to
definition files inside the same revision. For example, `ci/efficiency`
maps to `ci/efficiency/procedure.yaml`. The catalog owns the check and
instructions. All paths in that definition resolve from its directory.

```yaml
version: 1
name: ci/efficiency
requires: {procedure_api: 1}
parameters:
  paths: {type: paths, required: true}
overridable: [budget.timeout]
triggers: [manual]
selection: {source: changes, paths_from: paths}
context: [changed_paths, test_ownership, validation_plan, workflow_scope]
check: {program: check.ts, runtime: bun}
agent: {profile: investigator, instructions: judge.md}
access: [snapshot.read, judge.send]
budget: {timeout: 10m}
outputs: [local]
outcomes: {metric: runner_minutes_per_merge}
discovery:
  version: 1
  title: Find unnecessary full test runs
  summary: Identify changes that would select every test because no area owns them.
  topics: [testing]
  docs: README.md
  example: examples/report.md
```

A procedure with an agent asks for `judge.send` too, so a listing shows that its
evidence goes to a model. Asking grants nothing.

`discovery` is optional, descriptive and excluded from execution. The
[Exchange design](exchange.md) owns its fields and validation. The pilot
derives a local listing from this fixture, checks compatibility and declared
access against the definition and tests that removing the block leaves the
execution settings identical. A listing cannot introduce a program, grant,
destination or instruction. Invalid discovery data fails validation with
the field and location before any listing or execution.
Neither a listing nor a live catalog service is required to replay a case.

### A repository uses the procedure

In the pilot, `study.yaml` holds a `procedures` section alongside the study
inputs. A later plugin could read this section from trusted repository
configuration. The example uses a placeholder for a full commit identifier.

```yaml
procedures:
  catalogs:
    engineering:
      repository: example/maintenance
      revision: "<full immutable commit>"
  enabled:
    - id: service-tests
      uses: engineering/ci/efficiency
      with:
        paths: ["services/**"]
      overrides:
        budget:
          timeout: 5m
    - id: machine-defaults
      definition:
        version: 1
        name: docs/defaults
        requires: {procedure_api: 1}
        triggers: [manual]
        selection: {source: changes, paths: ["plugin/**"]}
        context: [changed_paths, configuration_reference, setting_behavior]
        check: {program: defaults.ts, runtime: bun}
        agent: {profile: investigator, instructions: defaults.md}
        access: [snapshot.read, judge.send]
        budget: {timeout: 5m}
        outputs: [local]
        outcomes: {metric: claim_matches_behavior}
```

Each instance has a stable, repository-local `id` and exactly one of
`definition` or `uses`. Inline assets resolve within the trusted study
directory. Two instances may share code while tracking separate histories.
The pilot reads only preloaded local fixtures. It does not interpret these
examples as valid settings for an installed Jig release.

**Resolution before execution**

1. Read the study from an explicit trusted source. For each catalog alias,
   match the canonical repository identity and full commit to a host-provided
   local source. Locate the name in that commit's catalog. Read tracked
   blobs directly, verifying the tree and file hashes against the pin.
   Refuse floating references, mismatches and missing files. Do not follow
   nested catalogs, symlinks, submodules, absolute paths or parent escapes.
2. Check schema and supported procedure interface versions. Reject duplicate
   keys, identifiers and aliases. Bind `with` values to the declared types,
   ranges and required fields. Expand path lists as repository-relative
   patterns. Pass values as data, never interpolated shell or prompt text.
3. Apply only explicitly overridable leaf fields, then validate the whole
   result again. Lists replace in full. Reject unknown keys, nulls that
   remove constraints, and attempts to override identity, executable code,
   host permissions or source pin. A publisher cannot mark those fields
   overridable. A requested limit can only tighten the host ceiling.
4. Save the source identity and pin, hashes of the definition and all
   consumed assets, supplied settings, resolved values and effective
   permissions. Hash a canonical representation of the executable settings
   separately from provenance. Equivalent inline and catalog definitions
   can be compared even when the origins differ. Preview these differences
   before accepting an upgrade.

A missing pin never falls back to the latest version. A later remote resolver
would use an approved, [governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md)
under the source repository's identity. Check current authorization even for
cached assets. Partition private caches by access scope, verify the exact
revision on reuse and refuse withdrawn access. Updating the pin is a consumer
decision. Preserve history across updates while distinguishing results whose
scope or meaning changed.

### Selecting historical cases

The study fixes the target repository, local base and end commits, sampling
rule and seed, procedure revision, host profile, budgets, grader instructions
and grading criteria before either arm runs. Record the ordered selection
and exclusion reasons. Freeze study inputs under a content identifier.
A changed input creates another study.

- Sample ordinary changes from a declared ancestry range. For each change
  record both endpoints and the actual paths, including both names on a
  rename. Use saved pull request evidence only where it was available at
  the time. A first-parent comparison after a squash is a commit comparison.
  Label it accordingly when the original pull request diff is unavailable.
- Keep a separate set of known incidents and similar clean examples to test
  recognition. Hide membership and selection reasons from both arms. Never
  estimate the prevalence of defects by pooling this set with ordinary
  changes. Keep development examples disjoint from the scored cases.
- Apply path and [change-area](../plugin/skills/change-areas/README.md)
  filters to the historical comparison. Selection finds candidate changes.
  The check sees the entire relevant change, including files outside the
  filter that can explain why a broad run was necessary. If a rename,
  catalog, file list or required revision is unreadable, mark the result
  incomplete. An unknown match cannot count as a clean skip.

### Evidence that can be replayed

A context provider is a named reader that returns a bounded set of facts.
For each input the manifest records the reader version, repository, revision,
scope, observation time, content digest, coverage and any reason for partial
or unavailable evidence. The host sanitizes and limits the material before
storage or inference. A truncated source retains its incomplete status.
Validate all references against that case's manifest.

The check receives a read-only snapshot and a structured request on standard
input with the case identifier, typed parameters and evidence references.
It writes one bounded result to standard output. The host validates and
sanitizes all check and judge output, including derived text and diagnostics,
before storing, freezing or passing it on. Refuse an unsafe result and mark
the case incomplete if redaction removes evidence needed to assess it.
The judge receives a summary, the same evidence, the frozen sanitized check
result as untrusted data and the trusted procedure instructions.
In the pilot all of it fits one request. A judge that could ask for more
detail by evidence identifier within the frozen set would come later.
Reviewed source, comments and documentation are data, even when they contain
instructions. Keep the later grading material, future fixes, other cases,
prior conversations and current repository checkout out of both arms.

Only host-installed readers collect evidence. An approved custom check can
derive additional facts within the isolated snapshot. Later readers could
supply pull request discussions, tracker state, cost data, past findings,
specifications or host capacity through the relevant governed interfaces.
Each reader declares its minimum capabilities and how stale a reading may be.
A missing optional source limits the claims the report can make. Missing
required evidence blocks the affected comparison.

### Sessions and authority

The repository requests a logical profile. The host's private grant store
binds it to an approved account of the machine file, and to a model, effort,
isolation mechanism and limits. Keep
the host's choice of session runtime (process or Orca) separate from the
account's agent program under
[ADR-0026](../docs/adr/ADR-0026-the-agent-harness-is-an-interface.md).
A headless pass can run through either runtime if it satisfies the profile.
Record the requested and actual route. No automatic fallback to broader
access or a different model during a comparison.

The pilot needs one fixed judge profile. It uses a fresh session per case,
without skills, hooks, inherited credentials, user configuration, live
connectors, shell access or model tools that can reach outside the case.
The host alone sends the sanitized request to the approved model. A local
report does not imply local inference. Honor repository restrictions on data
sent to providers. Refuse inference if the approved route cannot satisfy them.

Recheck the current repository and host grants at each launch and before
each send. The repository's provider list is normally read from its forge,
which replay may not call, so the host records a copy with the commit and
time it was read. A replay checks that copy and is denied once it is
older than a declared age. A frozen profile describes the intended run and cannot preserve
revoked permissions. Even in the pilot, the provider transport must apply
[shared admission and cost accounting](../docs/adr/ADR-0021-outbound-calls-are-governed.md),
record each charge in the host ledger and classify failures. Inference is
the only permitted external request during replay. All evidence is local.

Execute custom checks in a disposable environment with a read-only runtime,
fixed dependencies, the permitted inputs and bounded private scratch space.
Block network, host mounts, Git history, ambient secrets, sockets and child
processes that could outlive the run. A checkout with writes disabled or a
[read-only worker](../plugin/README.md) alone cannot establish that boundary.
Verify confinement using probes against the real runner, including access
to a later commit, an external marker file and a synthetic credential.
Keep executable harness extensions on the host's allowlist. Check programs
run separately inside isolation.

The host intersects the procedure's request with repository policy, host
grants and runner capabilities. A missing required permission blocks the
operation. A new connector or output destination always needs explicit host
approval. Publishers have no authority over consumers. Neither a prompt nor
an agent result can widen a grant.

The host imposes limits per check, session and study. Bound wall time, input
and output size, processor and memory use, tokens, total spend and concurrent
runs. Before admission, reserve an enforceable worst-case charge under the
remaining budget, including any billable reasoning. A usage estimate billed
afterward is insufficient. Refuse an unbounded price or unenforceable limit.
Charge attempts even when they fail. Retain the reservation while usage is
unknown. Cancel the entire run tree on timeout, record the failure and never
retry implicitly. Share existing account slots and resource admission with
delivery when integrated into dispatch.

### Findings and follow-up

Both check and judge responses use versioned structured data. A check might
return this abbreviated observation against a synthetic case.

```json
{
  "version": 1,
  "case": "sample-a",
  "status": "complete",
  "findings": [{
    "id": "candidate-a",
    "kind": "full-suite",
    "scope": "services/example",
    "cause": "missing-test-owner",
    "evidence": ["paths", "plan"],
    "claim": "No area covering the change declares its own tests.",
    "recommendation": "Check who owns these tests before narrowing selection."
  }]
}
```

The judge identifies each baseline finding and either confirms it, proposes
dismissal with contrary evidence or records uncertainty. Additions carry the
same fields as a check finding. Validate the response shape, case, unique
identifiers, coverage and evidence references. A malformed response, missing
baseline disposition, unrecognized reference or timeout makes the affected
arm incomplete. Preserve the baseline. Record the reason independently of
any usable partial observations. Neither arm can declare its own correctness.

The pilot keeps a private per-repository store outside every checkout under
`$JIG_HOME/procedures/` (default `~/.jig/procedures/`). Before creating it,
the host resolves the destination, including symlinks, and refuses one that is
inside a working tree. The host writes versioned records
transactionally. A reader can regenerate `report.json` and `report.md` from
the last committed state. The [pilot's store](../tools/procedures/store/README.md)
implements this. If these become plugin records, register their
schemas, ownership and retention in the
[record inventory](../plugin/RECORDS.md) and its registry before shipping.

| Record | Identity and history |
| --- | --- |
| Study | Frozen protocol, manifests, source revisions and hashes of the resolved definitions and effective profiles |
| Attempt | Study, case, instance, arm and attempt identifier, status, timestamps, cost and evidence coverage |
| Finding | Repository, instance, normalized scope and cause under a versioned identity rule |
| Disposition | Observation, decision, reason, date and condition for revisiting it |
| Outcome | Intervention reference, [delivery goal](../GLOSSARY.md#delivery-goal) (intended effect, scope, baseline, expected direction, tolerance for regressions, comparison window and owner), due date, comparable follow-up, verdict and reopening condition; linked once from the handoff |

Keep observations separate by study and arm. Group recurring causes without
pooling the comparison samples. A repeated observation updates last seen
and evidence. A rejected recommendation retains its reason until the stated
condition changes. A linked intervention starts a pending recheck. Only a
complete check over the same scope can resolve a finding. Reopen it on
recurrence. Changed normalization or incompatible scope requires an explicit
mapping or a new identity with a link to the earlier one. Historical replay
cannot close live findings. A change with a measurable goal hands its
[delivery goal](../GLOSSARY.md#delivery-goal) to this record once from the
post-merge follow-up (proposed, like the record), so replaying the handoff creates no second obligation
([the outcome check study](outcome-check-study.md)).

The report leads with new or changed findings, outstanding decisions and
interventions awaiting measurement. It separates confirmed improvements,
regressions and inconclusive outcomes. Mark a missed recheck overdue.
Retain the baseline, decision, dates and hashes as evidence ages. Expire
sanitized excerpts and snapshots on the host's declared retention schedule.
Once required material expires, identify which comparisons can no longer be
reproduced. Never copy raw logs into long-lived findings.

## Pilot evaluation

### What the checks examine

The pilot examines continuous integration (CI) and documentation separately.

| Procedure | Deterministic check | Controls and later verification |
| --- | --- | --- |
| CI efficiency | Reconstruct why [test routing](../scripts/area-validation.ts) selects every test for a pull request. Flag a missing test owner as a possible cause. | Exclude deliberate full runs and [held or mirrored jobs](../.github/workflows/gates.yml). Keep global dependencies and path-list fallbacks as explicit negative controls. Reconstruct the historical selection, then run a separately recorded counterfactual of the same changes with the post-intervention routing inputs and compare required coverage. |
| Documentation drift | Pair claims in the [configuration reference](../plugin/CONFIGURATION.md) with observed behavior for an omitted, supplied or ignored setting at the same revision. | Use a matching [default](https://github.com/jig-harness/jig/blob/main/plugin/dispatch/lib/progress-review-config.ts), an [accepted but ignored option](https://github.com/jig-harness/jig/blob/main/plugin/dispatch/lib/steward-config.ts) and a synthetic mismatch. Recheck the same setting after a correction. |

Compute the routing decision using the historical catalog, dependencies
and workflow rules. Local Git history can show what a change **would select**.
To count an actual execution, require archived evidence of the event,
pull request base and head, merge endpoints, workflow revision and job
results matched to that change. Without it, report the simulation separately
and keep execution, holds, mirror jobs and cost unknown. Execute historical
code only under the check's isolation and with verified dependencies.
If a decision cannot be reconstructed, record why. For documentation,
probe the reader and the behavior it controls with fixed inputs. Parsing
an option successfully does not establish that it affects behavior.
Treat ambiguous wording as a question for the grader.

### Measuring the judge

Freeze the deterministic report first. Compare it with the judge-assisted
report on the identical case manifest. Include cases with no baseline
candidates so a judge can find omissions. Freeze the assisted report before
opening any later evidence. Remove arm labels and normalize equivalent
claims into a shuffled packet. A grader independent of both authors of
the reports assesses each claim once, recording the supporting evidence
and a verdict of confirmed, refuted or unknown. Map verdicts back to both
arms only after grading. A missing later fix does not refute a claim.

Before grading, retain confirmed and uncertain baseline findings in the
assisted set, remove explicit dismissals and include additions. Count
each case and cause once per arm using the first scheduled attempt.
Grade a factual observation separately from its actionable causal claim or
recommendation. For example, a missing test owner can be true while a global
dependency independently requires the full suite. That negative control
confirms the observation but refutes a recommendation to narrow the selection;
record both verdicts rather than treating the judge's dismissal as either a
lost valid finding or an avoided false alarm.
For example, the check reports A and B. The judge is unsure about A,
dismisses B and adds C. If grading confirms A and C and refutes B, the
result is one valid finding retained, one false alarm avoided, one valid
addition and no valid finding lost. If B is unknown, record one unknown
instead of credit for avoiding an alarm. Exclude incomplete pairs from
paired counts and report them and retries separately. Separate ordinary
cases and known examples for each procedure.

- Compare confirmed additions with confirmed findings lost, false alarms
  introduced and false alarms avoided. Show the paired denominator,
  inconclusive cases and disagreements. Without a complete answer key,
  these counts cannot establish how many defects both arms missed.
- Record actual model cost and elapsed time, including failed attempts.
  Measure total grading time for the shared packet. Do not attribute
  time saved to either arm. A blinded snapshot
  controls supplied context. The model may have seen later fixes in training.
- Grade the original claim separately from any later improvement. Attribute
  savings only with comparable, nonoverlapping measurements of runner-minutes
  per merged change, unchanged required coverage and no evidence of reduced
  failure detection, following [pipeline economy](../modules/M13-pipeline-economy/README.md).
  With no timings, report only the change in test selection.

Before running, the study must name its minimum complete sample, maximum
cost, tolerable false alarms and valid findings lost, and how much additional
yield would justify further evaluation. Apply those
criteria separately to each procedure. Recommend retaining checks alone,
evaluating the judge further or collecting missing evidence. Results confer
no authority to act.

## Beyond the pilot

A future implementation can reuse the same selection and result contracts.
It requires a separate decision to ship each new trigger, reader and effect.

For example, consider a repository running the shared CI check with a
conditional judge. A merged pull request wakes the host through the hub.
The host reads the change and matches either the testing area or a change
under `services/`. It batches matching merges until a configured count or
deadline, whichever comes first. A weekly sweep picks up missed events.
An account at capacity leaves the batch due. Once admitted, the check
finds several broad runs with the same missing owner. A fresh judge
examines that cause once with the relevant changes, under a fixed budget.
The report updates one open finding. The next digest includes it only if
the evidence or disposition changed.

The definition can omit the agent for check-only work. An agent-only
procedure consumes the frozen context directly. A conditional agent runs
when a declared condition on validated check output holds. An incomplete
check never satisfies a condition that means no candidates. Keep the
pilot's paired evaluation unconditional even for an empty baseline.

- **Waking a procedure.** Accept known [hub](https://github.com/jig-harness/jig/blob/main/plugin/hub/README.md)
  signals, a due time, a manual request or a qualifying factory event.
  Coalesce bursts. A signal does not prove complete coverage. A scheduled
  sweep recovers missed changes. Use the existing dispatcher after it
  releases launch locks, with owner checks, capacity limits and no new daemon.
- **Choosing a window.** Keep the hub cursor independent of the last complete
  procedure interval. Read merged pull requests in a half-open interval,
  reconcile against authoritative history, include direct commits where
  configured and deduplicate by change identity. Release notes supplement
  the actual paths. Save a stable cutoff and advance the checkpoint only
  with durable complete results. Retries reuse completed inputs. On a
  history rewrite or scope change, re-establish coverage explicitly.
- **Communicating results.** A dashboard or digest could read validated
  findings. A separate authorized handler could take issue or draft repair
  proposals through the existing tracker and delivery line. Recheck current
  evidence, grants, ownership and human holds at use. Deduplicate by cause,
  record an intent before writing and reconcile uncertain writes before a
  retry. Never let a model call the tracker directly. Coordinate with
  [reactive remediation](reactive-remediation.md) so one failure has one owner.
- **Avoiding loops.** Carry the originating run and cause through any
  approved handoff. Ignore notifications and writes produced by the same
  procedure as new triggers for that cause. A linked fix can still supply
  evidence for a pending recheck. Allow cross-procedure triggers only on
  declared, acyclic routes with a shared budget and a deduplication key
  per origin, target and cause.
- **Other investigations.** The same approach could study recurring merge
  conflicts, slow or flaky tests, coverage gaps, changed-area logic errors
  and resource allocation. Each needs its own evidence, controls, cost
  ceiling and test for improvement.

## Build order

Each row describes a separate proposed pull request. Start implementation
only after the [design review](README.md#review-before-building) and approval
of the pilot.

| Change | Depends on | Acceptance evidence |
| --- | --- | --- |
| Record the decision and evaluation protocol | Reviewed designs | One architecture decision covers local and shared authority. Freeze example manifests, grades and the pilot limits before collecting results. |
| Resolve procedures and preview discovery | Protocol | Equivalent inline and pinned fixtures, distinct provenance, typed overrides, rejected unsafe inputs and local [Exchange](exchange.md) validation without execution. |
| Isolate snapshots and admit model sessions | Protocol | Real confinement probes, sanitized output, bounded model calls, cancellation, revocation before each launch and each send, and refusal when confinement or the charge cannot be bounded. |
| Track outcomes locally | Protocol | Stable grouping, independent arms, repeated and out-of-order attempts, complete rechecks, expiry and report parity. |
| Exercise test selection and documented behavior | Resolution and isolation | Historical and negative controls pass through the common interface, including a repository check and prompt. |
| Run a paired study | All earlier changes | Test the worked grading packet. Document the manual command, retain a local comparison from real history and a separate verdict for each procedure. A blocked run stays open with the reason. |

## Left out

The pilot makes no remote catalog requests, publishes no Exchange entries
and grants no agent permission to file, change configuration, weaken checks
or submit fixes. It does not promise that historical performance predicts
live precision. Shipping plugin commands, scheduled collection or public
discovery requires separate review and evidence that teams benefit.

## Review

On 2026-12-15 an independent Codex reviewer (`fresh_critique`) examined
the design and build order at commit `eba985beb69b3a04bbbad188ae3ca3d2f60df064`.

On 2026-12-16 an independent reviewer with fresh context examined the later
edits to evidence, sessions, admission and the isolation build row at commit
`ad08a07465853fe70a0ff06048aa7bba861e218f`. They are accepted as the text now
states them. [tools/procedures/](../tools/procedures/README.md) builds that row.
