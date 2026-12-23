# do-item: epics, sub-issues, and parent status reconciliation

## Contents

- [Step 4b: Progress through sub-issues](#step-4b-progress-through-sub-issues)
- [Epic-level snapshot fallback](#epic-level-snapshot-fallback)
- [Step 5a: All sub-issues complete](#step-5a-all-sub-issues-complete)
- [Re-fetching children and reconciling parent status](#re-fetching-children-and-reconciling-parent-status)

The full procedures for issues with sub-issues (Steps 4b and 5a of
[`SKILL.md`](../SKILL.md)). Run every command from the root of the repository
the issue belongs to. `<skill-dir>` stands for the directory holding
`do-item`'s `SKILL.md` (`${CLAUDE_SKILL_DIR}` in `SKILL.md`); a reference page
is never substituted, so replace it with that absolute path yourself.

## Step 4b: Progress through sub-issues

**judgment** — Evaluate live dependency and merge evidence, and preserve the
human's choice when several candidates are eligible; the selector and
snapshot mapping are **exact**.

A session takes one sub-issue. That is the scope of one session, not a limit
on the epic: the dispatcher may start several of an epic's children at once,
each in a session of its own, subject to the usual dispatch holds and capacity.

1. **exact** — **Check whether everything is complete**:
   - `sub_issue_analysis.all_complete` → Step 5a.
   - If each remaining incomplete sub-issue is a tail → Step 5a, which
     rechecks eligibility. A tail carries a configured `extractable_tails`
     label or is in the tracker's configured `ops_pending` state. Read the
     effective labels and states through the tracker script's labels and
     states operations.

   `sub_issue_analysis` comes from `do-item get_issue`. On the native transport
   (Linear's `get_issue` has no children field), build the same facts from a
   children listing first.

2. **exact** — **Read the Execution Plan from the parent description** (if
   present). A planner (e.g. a plan-epic skill, if the repository has one)
   writes a `## Execution Plan` section whose machine-readable content is the
   fenced JSON block named by `do_item.execution_plan_block` (default
   `execution-plan-v1`). The Markdown around it is for humans; never parse
   its steps, blockers or overrides as machine facts.

   Write the selection object to `selection-input.json` through the file-writing
   tool and pass its path:

   ```bash
   bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item select_execution_issue --input selection-input.json
   ```

   The input is `{ description, epic, live, mergedConflictEdges }`:
   `description` is the parent description and `epic` its key; `live` maps
   every child and predecessor key to `{ state, blockedBy }`, where `state` is
   the tracker's state **type** (`triage`, `backlog`, `unstarted`, `started`,
   `completed`, `canceled`) and `blockedBy` the live blocker keys. Fetch these
   live, paging every relation listing and keeping `blocks` predecessors;
   do not treat an `unknown` state type from a summary listing as live
   evidence. (**judgment** — Linear adapter example: on the CLI, `linear api`
   GraphQL `issue { identifier state { type } inverseRelations { nodes { type
   issue { identifier state { type } } } pageInfo { hasNextPage endCursor } } }`;
   on MCP, read relation state explicitly rather than assuming `get_issue`
   includes blockers.) A failed read stays absent, which makes its candidates
   ineligible. Start `mergedConflictEdges` empty; it holds only `from>to`
   pairs whose delivering PR has been verified below.

   The selector prints `{ present, eligible, gates, mergeConflicts }`.

   **Decision logic:**

   a. A missing block inside an existing Execution Plan, a duplicate or
      malformed block, or a plan for a different epic is an error: stop and
      name re-running the planner as the repair. There is no prose fallback.
   b. Verify each `mergeConflicts` edge's delivering PR against its recorded
      `conflictFiles`. Find the PRs in the predecessor's description and
      comments; check issue reference, scope and changed files with
      `bun "<skill-dir>/../../shared/command.ts" -- gh pr view "<URL>" --json "body,files,baseRefName,mergedAt"`. Require it
      to target the integration branch and have `mergedAt` set. A merged PR
      for earlier work on the same issue does not clear a later open one.
      Ambiguous or unreadable evidence keeps the pair out; `ops_pending`,
      `todo` or the absence of a tracker blocker alone proves nothing.
      Re-run the selector with the verified pairs.
   c. A plan the tracker contradicts is an error too: the selector refuses
      an issue the tracker's `blocks` makes wait for another that the plan
      puts after it, and names both issues. Remove the wrong side (the
      relation, or re-run the planner). A dependency edge the tracker lacks
      is no contradiction in a plan the planner did not write:
      `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker sync-plan-blocks "<EPIC>"`
      writes it as a native `blocks`. A plan whose section ends with the
      stamp of `/jig:plan-epic` (a line of the form
      `plan-epic:v2 planned=… structure=… render=…` in backticks) is the
      planner's own: do not run `sync-plan-blocks` on it (it reports
      `"stamped": true` and writes nothing); run
      [`/jig:plan-epic`](../../plan-epic/SKILL.md) on the epic instead, which
      writes the relations it plans, so a relation a person removed is not
      written back from the block.
   d. `eligible` lists incomplete, eligible issues in band order, each
      checked against its own plan predecessors and live blockers. Bands are
      precedence depth, never whole-group barriers. Honour human checkpoints
      from `gates` and live `hitl` labels before delegating.
   e. If several issues are eligible, ask the user to choose. If none are,
      report the blockers and the missing evidence.
   f. Only when no Execution Plan exists at all (`present: false`), fall
      back to `sub_issue_analysis.next_issue`.

3. **exact** — **Fetch the selected sub-issue in full, then rewrite the
   intent-chain snapshot** per Step 3.5's split. `nextSubIssue` (from
   `sub_issue_analysis.next_issue`, or chosen in item 2 above) may now be a
   child's key rather than its record, and a children listing does not
   include descriptions either — so building the snapshot from it would lose
   the sub-issue's scope. Fetch it
   with get-issue first. Then: **if this issue is an epic** (`isEpic`), pass
   the fetched sub-issue as `issue` and this issue as `epic` (the arm is
   bucketed by `issue`, and the epic's intent is read from `epic`);
   **otherwise**, keep this issue as `issue` and pass the fetched sub-issue as
   `subIssue`. Do this on every selection, including a move straight from a
   just-completed sub-issue to the next, so the snapshot always names the
   sub-issue actually being worked.

4. **exact** — **Derive the sub-issue's route**: write the fetched sub-issue
   to `issue.json` and run `do-item determine_route` on it as Step 4a item 1 does,
   reporting its route and stopping on exit `1` or `2` the same way, before
   item 5 starts it. The route derived for this issue in Step 4a is this
   issue's, never the sub-issue's.

5. **exact** — **Start the selected sub-issue**: claim it as in Step 4a item
   2, and on a refusal or a stand-down choose another eligible sub-issue or
   stop.

6. **judgment** — **Delegate** as in Step 4a, with the guidance
   `do-item determine_agent` prints for the sub-issue's `issue.json` under the same
   `## Implementation guidance` heading. When the selected sub-issue builds on
   a sibling whose pull request is still open, the pull-request policy decides
   what happens: with `pull_requests.stacking: none` (the default), do not
   start it on top of that branch; wait for the sibling to merge, or ask the
   user to choose another eligible sub-issue. With `native` or `branch`,
   branch from the sibling's head branch and open with
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item pr-plan open --stack-on <that branch>`.

## Epic-level snapshot fallback

Whenever this issue is an epic (`isEpic`) and this invocation ends without
reaching item 3 with a selected child — item 1 routing to Step 5a, every
candidate ineligible, a pause for the user's choice, or any other return
without a `nextSubIssue` — rewrite the intent-chain snapshot before returning:
pass this issue as **both** `epic` and `issue` (the identical object), no
`subIssue`, no parent fetch. This issue *is* the epic, so its own intent line,
acceptance criteria and scope must fill the epic slots; mapping its parent
there would show an empty or unrelated intent. Passing it again as `issue` is
deliberate: the issue-scope section has a protected floor under truncation
that the epic scope lacks, so this is the only way the epic's scope is
guaranteed to survive. (Acceptance criteria get no such protection in either
slot.) Step 3.5 skipped its write because item 3 was expected to cover it;
leaving both unwritten would present whatever an earlier child selection wrote
as current.

Let this write compute its arm normally from the epic's identifier. Do not try
to preserve a child's arm or work around a `JIG_REFOCUS` override: the arm is
a pure function of the identifier, so the next selected child re-derives its
own arm when item 3 (or Step 3.5) writes for it. This fallback's arm only
governs injection while no child is selected.

## Step 5a: All sub-issues complete

**exact** — Refresh every child, then obey the reconciler's verdict and the
acceptance and `manual-ops` guards.

**Parent status guard.** Never advance a parent beyond what its sub-issues
warrant: it reflects the *least-advanced* sub-issue. Among started states the
ladder is `in_progress` < `in_review` < `ops_pending`; `done` is completed.

| Condition | Parent status |
|-----------|---------------|
| Every sub-issue of an epic is `done`, or `canceled`/`duplicate` (abandoned, never completing), and its newest verdict is a clean `ACCEPT` (or no review judged it and a person recorded a waiver) | `done` — capped at `ops_pending` if the **parent itself** carries `manual-ops`, and at `do_item.post_merge_state` when that is not `done` |
| Every sub-issue of an epic is finished and it has no clean `ACCEPT` and no waiver, or its newest verdict is `REJECT` or invalid (a waiver never overrides either) | Unchanged: run `/jig:accept-epic` |
| Every sub-issue of an epic is finished and its newest verdict is `ACCEPT-WITH-FOLLOWUPS` | Unchanged: settle the follow-ups, then run a fresh `/jig:accept-epic` |
| Every sub-issue of any other parent is `done`, or `canceled`/`duplicate` | `done` — with the same caps |
| Every open sub-issue is a tail, including a person check in `ops_pending` | Eligible for the epic closure sweep |
| Every sub-issue is merged-and-parked (`done`, `ops_pending`, `in_review`) or abandoned | The least advanced of those (any sub-issue in `in_review` → `in_review`; otherwise `ops_pending`) |
| Any sub-issue still in progress, with its pull request open (`pr_open`), to do or blocked (`blocked`, or blocked by another issue) | Keep `in_progress`; continue with Step 4b |
| The parent is already in a completed state while any sub-issue is still open (a merge or tracker integration closed it ahead of its sub-issues) | Revert the parent: transition it back to `in_progress` and comment that it was closed while its sub-issues are still open |

A sub-issue in the tracker's name for `pr_open` is active work. Where that
name is shared with `in_review`, the tracker cannot say which wait the
sub-issue is in, so its linked pull request decides: merged reads as
`in_review`; open, none, or a read that failed reads as `pr_open`.
`do-item reconcile_parent_status` implements and tests this table; do not re-derive
it by hand.

**Epic closure.** The pull request that finishes the epic's designed scope
removes its active plan and roadmap entries wherever listed. For an epic whose
scope appears delivered, use the [on-demand sweep procedure](epic-sweep.md) to
propose closure, record the person's waiver, and transfer tails before
closing. It uses current tracker facts and the coordinator's explicit scope
assessments. Closure requires the newest verdict to be a clean `ACCEPT`, or a
recorded person's waiver where no review judged the epic. The sweep's waiver
is a trusted tracker comment that links the person's reply and ends with
`<!-- jig:epic-waiver -->`. A waiver never overrides the newest rejecting
verdict or an invalid one, and the reconciler never applies it to an
`ACCEPT-WITH-FOLLOWUPS`: settle the follow-ups first. The sweep's `--accept`
refuses every epic with a verdict, a clean `ACCEPT` among them, which only
`--close-accepted` checks against the epic as it stands.

An epic closes by one of two sweep modes, each on a person's confirmation
([Close on an acceptance verdict](epic-sweep.md#close-on-an-acceptance-verdict)):
a clean `ACCEPT` through the sweep's `--close-accepted`, a recorded waiver
through its `--accept`. Never move an epic to `done` with the tracker's
`transition`. An `ACCEPT-WITH-FOLLOWUPS` epic's status-page entries are
removed in a pull request and merged before the tails are settled with the
sweep's `--settle-followups`, and a fresh `/jig:accept-epic` supplies the
clean `ACCEPT` that closes it. A target
the reconciler caps at `ops_pending` or `in_review` still uses the tracker's
transition with `--post-merge`. The reconciler does not compare an `ACCEPT`
with the epic's current children and description; `--close-accepted` does, and
refuses an outdated one, which needs a fresh `/jig:accept-epic`.

## Re-fetching children and reconciling parent status

1. **exact** — **Re-fetch every sub-issue's current state** — never rely on
   stale data — and feed it to `do-item reconcile_parent_status`, which owns the
   decision. A script cannot issue a harness's native tool calls, so fetching
   (and, on the native transport, paging) stays here; only the decision moves
   out. Branch on Step 1's `trackerTransport`; either way, hand the reconciler
   the tracker port's answers, the same shape on every adapter:
   `{ issue, parent, children, complete }`, where `parent` and each child are
   issues as `do-item get_issue` prints them (`identifier`, `state` with `name` and
   `type`, `labels`, `nativeType`), `children` maps each child key the
   parent's listing gave to its answer (`null` when its read failed), and
   `complete` says the listing was read to its end. For an epic, `comments`
   carries the parent's comments as the port gives them (see below), which the
   reconciler reads its acceptance verdict and waiver from. The reconciler fails
   closed on every gap: a missing or mismatched parent, an incomplete listing,
   a parent without its labels, and a child whose answer is missing, is for
   another key or has an unreadable state. The pseudocode below shows the
   required data flow, not an executable harness API.

   ```typescript
   let answers // { issue, parent, children, complete }, as the reconciler takes them
   if (trackerTransport === "native") {
     // Adapter example: Linear MCP. Put each of its answers in the port's
     // shape; a missing field stays missing, so the reconciler sees the gap.
     const asAnswer = (i) => ({
       identifier: i.identifier,
       state: { name: i.status, type: i.statusType },
       labels: i.labels,
       nativeType: i.nativeType ?? null,
     })
     try {
       const parent = mcp__linear__get_issue({ id: issue.id })
       const fields = ["status", "statusType", "labels"]
       // A missing or non-array `issues` reads like an empty page; if that
       // page also said `hasNextPage: false` the listing would look complete.
       const requireIssuesArray = (p) => {
         if (!Array.isArray(p.issues)) throw new Error("Unreadable child listing")
         return p
       }
       let page = requireIssuesArray(mcp__linear__list_issues({ parentId: issue.id, limit: 250, fields }))
       const children = [...page.issues]
       // Loop only on an explicit `true`, and only while each cursor is new:
       // any repeated cursor (an echo, or a cycle A → B → A) means stuck.
       const seenCursors = new Set()
       let paginationStuck = false
       while (page.hasNextPage === true) {
         const cursor = page.cursor
         if (cursor === undefined || seenCursors.has(cursor)) { paginationStuck = true; break }
         seenCursors.add(cursor)
         page = requireIssuesArray(mcp__linear__list_issues({ parentId: issue.id, limit: 250, cursor, fields }))
         children.push(...page.issues)
       }
       answers = {
         issue: issue.identifier,
         // No `isEpic`: the reconciler reads it from the labels and native
         // type. On a tracker with issue types, where `epic_types` is set
         // and no type was read, it holds the parent open as an epic.
         parent: asAnswer(parent),
         children: Object.fromEntries(children.map((c) => [c.identifier, asAnswer(c)])),
         // Complete only on an explicit final `hasNextPage === false` and no stuck cursor.
         complete: !paginationStuck && page.hasNextPage === false,
         // No `comments`: the native answers carry no write-verified comment
         // facts, so an epic reads as unaccepted and stays open.
       }
     } catch (err) {
       // Any rejected call or unreadable response is a failed listing.
       answers = { issue: issue.identifier, parent: null, children: {}, complete: false }
     }
   } else {
     // Script transport. A failed command, non-JSON stdout, or a literal
     // `null` are all a failed read, never a crash.
     let parent
     try {
       parent = JSON.parse(run(`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item get_issue "${issue.identifier}"`))
     } catch (err) {
       parent = { found: false }
     }
     // The parent's children listing carries no per-child labels, so every
     // tail label would read as absent. Re-fetch EVERY child — completed
     // and abandoned too, since a reopened child's stale terminal state
     // must not go undetected.
     //
     // An agent action, not a script: for every child whose key matches
     // /^(?:[A-Za-z][A-Za-z0-9]*-\d+|#[1-9]\d*)$/ (defense in depth before it
     // reaches a command line), issue `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item get_issue "<key>"` as its OWN command-tool
     // call, all in the SAME turn (parallel tool calls), never one at a
     // time: each call may take up to 30 seconds. Build `childFetchResults`,
     // a Map from the REQUESTED key to the parsed stdout; omit any call that
     // exited non-zero or printed non-JSON, and any key that failed the match.
     const keys = (parent?.found === true ? parent.children ?? [] : []).map((c) => c.identifier)
     answers = {
       issue: issue.identifier,
       parent: parent ?? null,
       children: Object.fromEntries(keys.map((k) => [k, childFetchResults.get(k) ?? null])),
       // `do-item get_issue` reads a parent's children to their end or fails the read.
       complete: parent?.found === true,
     }
     if (parent?.isEpic !== false) {
       // The parent's write-verified comment facts (verdict and waiver).
       // `null` when the read failed: the reconciler then keeps the epic
       // open. Report the command's own error beside its decision.
       try {
         answers.comments = JSON.parse(run(`bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item list_comments "${issue.identifier}" --verified`))
       } catch (err) {
         answers.comments = null
       }
     }
   }
   ```

   Keep the parent's and each child's `nativeType` in its answer. On Jira, the
   reconciler uses each issue type's effective state map
   (`issue_tracker.jira.states_by_type`); a target absent from the parent's
   workflow returns `skipped`, with its reason, without a substitute.

   **Under a shared review name only (exact):** when
   `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker states` names `pr_open` and its name
   equals `in_review`'s in that child's effective map (trimmed, ignoring case;
   on Jira use its `states_by_type` entry when present), read whether the pull
   request of each child under that name merged, every such key in one call:

   ```bash
   bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item linked-pr "<KEY>" ["<KEY>" ...]
   ```

   It finds each item's pull requests through the pull-request links in the
   item's comments and the `Closes <KEY>` or `Refs <KEY>` line in a pull
   request's body, and prints `{ "<KEY>": { pullRequest, pulls, reason } }`.
   Set each child's `pullRequest` in `answers.children` to the value printed
   for its key: `merged` reads as `in_review`; `open`, `none` (no linked pull
   request) and `unreadable` read as `pr_open`. On a non-zero exit, set none:
   every child under the shared name then reads as `pr_open`, and the parent
   stays in progress. Under distinct names, or with `pr_open` unset, skip this
   read.

   Write `answers` as `reconcile-input.json` through the file-writing tool;
   pass that file to the reconciler and parse its stdout as `decision`:

   ```bash
   bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item reconcile_parent_status --input reconcile-input.json
   ```

2. **exact** — **Act on `decision.verdict`**. `decision.parentState` is the
   canonical state to transition the parent to (`done`, `in_review`,
   `ops_pending`, `in_progress`), and `decision.parentStateName` the tracker's
   name for it, for display only. The reconciler reads the repository's state names and labels
   (`issue_tracker.states`, `issue_tracker.labels`), so a child in the
   tracker's own review state counts as parked whatever it is called.

   | `verdict` | Action |
   |-----------|--------|
   | `skipped` | Report `decision.reason`; leave the parent in its current state because its own workflow has no target state |
   | `listing_failed` | **Stop**: report that the tracker refresh failed or was incomplete; do not change the parent's status |
   | `keep_in_progress` | Go to Step 4b |
   | `reopen_parent` | Revert the parent: transition it back to `decision.parentState` (the canonical `in_progress`; the command refuses the tracker's own name) with `bun --no-env-file --config="<skill-dir>/../../runtime/bunfig.toml" "<skill-dir>/../../runtime/standalone-harness.ts" skill do-item tracker transition "<KEY>" in_progress`, and comment that it was closed while its sub-issues are still open |
   | `extract_and_close_eligible` | For an epic, report eligibility and use the on-demand sweep procedure. |
   | `acceptance_required` | Leave the epic open and report `decision.reason`: run `/jig:accept-epic`. A newest `REJECT` or invalid verdict is not overridden by a waiver. |
   | `followups_required` | Leave the epic open and report `decision.reason`: remove the status-page entries in a pull request and merge it, then settle the follow-ups with the sweep's `--settle-followups`, and run a fresh `/jig:accept-epic`. |
   | `set_status` | For an epic whose proposed state is `done`, do not transition it: close it through the sweep's `--close-accepted` (a recorded waiver through its `--accept`) on a person's confirmation, as the epic closure rule above says. For any other target, including an epic capped at `ops_pending` or `in_review`, transition the parent through the tracker script's transition operation with `--post-merge`. On the native Linear transport, verify the cap through the post-merge operation first. Include the configured closing sentence when the cap applies. |

   **Operator checklist.** When the parent carries `manual-ops` and the
   reconciler parks it for operator work, comment with each unchecked entry in
   its `## Operator Checklist`. If the section is missing, ask for the
   checklist on the issue. The on-demand sweep may transfer an epic's own
   outstanding operator steps to the standing person-checks list as part of
   verified closure.

3. **exact** — **Display completion.** Name abandoned children explicitly
   rather than folding them into "complete": a reader must tell "X shipped"
   from "X shipped, Y cancelled" at a glance. The denominator is the eligible
   count (`total - abandoned`), matching `progress_percent`.

   ```markdown
   ## 🎉 All Sub-Issues Complete!

   **Issue**: [<KEY>](<issue URL>)
   **Progress**: {completed}/{total - abandoned} complete ✅ ({progress_percent}%)
   **Abandoned**: {abandoned} cancelled/duplicate (excluded from the count above)  <!-- omit when abandoned is 0 -->

   **Next**: Create PR if code changes exist
   ```
