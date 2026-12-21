# Narrowing delegated merge to a verified class of changes

**What problem this solves.** A maintainer wants routine documentation
updates to merge automatically. A file moved from a protected directory or
a label applied by the author could make a risky change look routine.
The maintainer needs to see precisely why a particular change qualified.

Proposed extension to [plan](plan.md) item 33 and
[#3851](https://github.com/jig-harness/jig/issues/3851) after activation.
The [dispatcher](../GLOSSARY.md) already evaluates a
[repository policy](https://github.com/jig-harness/jig/blob/v0.442.5/plugin/dispatch/lib/merge-policy.ts) on the current
main line. The syntax below is a design example only. No rights or defaults
change. The hosted implementation must demonstrate equivalent enforcement
before using these rules.

## How it works

### Who may change the rule

The [organization policy](post-hub-policy.md) starts disabled. The Owner
may permit administrator-only authoring or delegate specific actions to
named principals within organization, stable repository and rule IDs.
Record allowed operations, expiry, granting principal and ceiling revision.
An Admin may delegate only with an explicit bounded grant. Deny
self-escalation, including changing the group or role from which one's
own authority derives. Personal preferences and agents cannot grant rights.

Use separate server operations for draft, preview, publish, enable and
disable. Enforce each capability on every client and direct call. Require
an expected revision, recheck the grant and record actor, time, previous
revision, content digest and outcome in the administrative audit history.
Reject stale writes. Preview requires access to the selected evidence.
Publication freezes an immutable revision. Enabling requires independent
human approval of its exact digest and scope and a current person-reviewed
default-branch policy permitting that revision. An author cannot approve
their own expansion. Changing content creates a new draft.

Bind activation to organization and repository policy revisions, catalog,
rule digest and grants. Revocation or an authorized emergency disable
invalidates cached decisions and queued attempts immediately. Stop new
sends, reconcile any request already sent and preserve history. Restoring
an earlier revision requires fresh approval and enablement under current
constraints. If the evaluator is unavailable or an older dispatcher cannot
enforce the active restriction, leave the merge to a person. Disabling a
restriction must never expose a broader automatic route.

### Proposed rule

```yaml
id: docs-only
revision: 7
repositoryId: "48291"
require:
  prLabel:
    name: docs-reviewed
    appliedByTeamId: "912"
  linkedIssueLabel:
    name: documentation
    appliedByRole: triager
  directAreasOnly: [docs]
exclude:
  eitherLabel: [security]
  paths: [".github/**", "hooks/**"]
```

| Typed input | Trusted source and meaning |
| --- | --- |
| Rule ID and positive integer revision | Immutable publication in one organization. Reject duplicate keys, unknown fields and malformed values. |
| Repository ID | Opaque string qualified by the configured forge instance. Verify the destination against the protected binding, including after a rename or transfer. |
| Pull request label and team ID | Exact canonical name and stable team identifier. Verify the current application event, actor ID and authorized team membership at application and now against the forge. |
| Linked issue label and role | Resolve the protected tracker binding and unique required link. Verify the current application event and actor's scoped role at application and now with the tracker. A description or copied label proves neither. |
| Direct areas | Nonempty set of identifiers from the protected catalog at the approved revision. Every changed path must match at least one area and every direct match must belong to this set. |
| Excluded labels and paths | Deny any listed label from either source regardless of actor, and any matching repository-relative path. Here a trailing double star covers every descendant of the named directory. |

Read the complete paginated comparison for the certified head and current
base. Verify page continuity, totals, path validity and snapshot identity.
Include additions, deletions, both names of copies and renames, and changes
of file type. Reject ambiguous paths, unsupported changes, truncated lists,
empty comparisons and incomplete rename evidence. Use the trusted
[change areas](../plugin/skills/change-areas/SKILL.md) direct matches
(`seedAreas`) for scope. Keep all implied areas (`areas`) for check
selection. A pull request cannot supply its own catalog, evaluator or
policy. Changes to trusted controls require human review.

The [source contract](hub-protocol/schemas/sources.schema.json) supplies
label names. Positive authority also needs authenticated history, stable
actor IDs, verified membership and evidence that no removal superseded
the event. Require the authoritative reader to obtain this under the
[governed transport](../docs/adr/ADR-0021-outbound-calls-are-governed.md).
If history or membership cannot be proved, the selector is unavailable.
Prefer local admission reads where sufficient. A remote evidence extension
requires a versioned contract and refusal on missing capability.

### Evaluation and replay

First evaluate mandatory repository gates. Intersect the organization
ceiling and repository opt-in. Within the selected repository all enabled
restrictions apply together. Any exclusion vetoes, any unknown blocks and
every requirement must pass. No rule may override a denial. Record all
available reasons, marking unread facts unknown. Lead with the mandatory
hold, then explicit exclusions, then missing evidence and unmet conditions.
A failed evaluation confers no permission.

Prefer structured selectors for reviewable types and predictable cost.
Consider a restricted Common Expression Language profile only if repeated
policies require expressions the schema cannot represent. Both options
require a closed typed snapshot, deterministic results, versioned semantics
and tested limits on input bytes, collection size and evaluation steps.
Reject unsupported operators and unbounded traversal. No network, clock,
file access or side effects during evaluation. Budget exhaustion holds.

For offline replay use a synthetic snapshot with organization revision 3,
protected repository policy 12, catalog 5 and published rule 7. Both labels
are current, applied by distinct authorized actors on their respective
sources, and verified at read time. The repository is 48291. The catalog
maps `docs/**` directly to docs and implies the site check. Assume every
mandatory check below passes unless changed in the row.

| Pull request or change to the snapshot | Trace and outcome |
| --- | --- |
| 41 adds `docs/install.md` | Direct set is docs. Site passes. Both trusted applications match. No exclusion. Eligible for final recheck. |
| 42 renames `hooks/setup` to `docs/setup.md` | Protected old path vetoes even with both labels. |
| 41 also changes `src/start.ts` mapped to runtime | Direct set includes runtime. Hold for mixed scope. |
| Unmapped file, absent prior name or incomplete last page | Coverage unknown. Hold. |
| Author copies the tracker label to the pull request or reapplies the required label without membership | Wrong source or unauthorized actor. Hold. |
| Tracker label removed after preview | Current application absent. Refuse the attempt. |
| Security label plus an unresolved review thread | Mandatory thread hold wins. Record the label veto too. |
| Expired authoring grant bound to activation or changed catalog | Activation stale. Require a newly authorized revision binding. |
| Invalid selector, unavailable evidence or exhausted budget | No decision to delegate. Record the failed input or limit. |
| New head after preview | Certificate does not match. Require a new certified evaluation. |

Keep a scoped receipt with target, head and base, source revisions, times,
actor proof references, rule and policy digests, direct and implied areas,
gate results, unknowns and decisive reason. Retain sanitized evidence under
the same access policy as its sources. Replay the frozen snapshot offline.
In shadow mode compare current admission and proposed admission on the same
snapshot without forge writes or issuing merge permission. Investigate any
widening before rollout. Preview receipts never authorize execution.

### Final admission

[ADR-0029](../docs/adr/ADR-0029-merge-readiness-is-read-from-facts.md)
keeps readiness distinct from delegation. Neither a dashboard indication
nor a ready label authorizes a merge. Preserve
[ADR-0030](../docs/adr/ADR-0030-delegate-merges-at-the-certified-head.md)
including the drive's certified head, required checks and reviewer,
approvals, resolved threads, holds, workflow state, size, class, label and
path exclusions. Recheck destination, base tip, head, complete evidence,
permissions, grants and protected revisions before sending. Every mutable
admission read must have started within the preceding 60 seconds. Repeat
admission on expiry. Refuse on change.

Only the dispatcher may use a dedicated repository-scoped GitHub App
without ruleset bypass. GitHub enforces branch protections and checks the
expected certified head atomically. Labels, permissions, policy and the
base may still change after reading. Keep cases requiring atomic guarantees
on those facts with a person. Reread after merge, record discrepancies
and escalate uncertain outcomes before any retry.

## Build order

1. Validate typed snapshots and replay the table offline, including stale
   writes, unauthorized direct requests and revoked access. Require identical
   traces for identical inputs.
2. Compare shadow results with existing admission and verify no forge writes.
   Demonstrate that unsupported evidence only narrows eligibility.
3. Separately seek approval for a scoped rollout. Exercise disable during
   queueing, loss of a reply and rollback with older peers before enabling
   any exact revision.

## Left out

No evaluator implementation, language commitment, live trial, App grant,
repository policy change or change to who may merge is part of this design.
