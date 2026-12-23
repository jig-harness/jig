/**
 * reconcile_parent_status.test.ts — unit coverage for the Step 5a
 * parent-status decision (SKILL.md "Update parent status"), extracted into
 * `reconcileParentStatus` so the state rules — pagination-fed completeness,
 * the least-advanced-child rule, the `manual-ops` cap, and the
 * extract-and-close eligibility check — have a callsite to test against
 * instead of living only as inline pseudocode an agent hand-executes each
 * round (the same gap `select_scout_finding.ts` closed for Step 2).
 */

import { scriptArgs } from "../skill-script.ts";
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isReconcileInputShape,
  positiveIntEnv,
  reconcileParentStatus,
} from "../../../../packages/harness/src/skills/do-item/reconcile_parent_status.ts";
import {
  DEFAULT_VOCABULARY,
  epicChildDisposition,
  type ReconcileChildInput,
  type ReconcileInput,
} from "../../../../packages/harness/src/shared/pickup/epic-child.ts";

// `opts.labels` defaults to `[]`, not `undefined`. The two now decide the
// same way for extract-and-close eligibility (both read as "no tail label" —
// see the "unreadable child labels" describe block below for why treating
// them alike is deliberate and safe), but every existing call site here
// means "this child genuinely has none", so it gets the "confirmed empty"
// shape by default; a test that specifically wants the "missing key" shape
// constructs its child literally instead of through this helper.
function child(
  name: string,
  opts: { type?: string; labels?: ReconcileChildInput["labels"] } = {},
): ReconcileChildInput {
  return {
    state: { name, ...(opts.type === undefined ? {} : { type: opts.type }) },
    labels: opts.labels ?? [],
  };
}

describe("reconcileParentStatus", () => {
  describe("failed or incomplete listing (fail closed)", () => {
    it("refuses to decide when the listing/fetch failed", () => {
      const r = reconcileParentStatus({
        found: false,
        parentLabels: [],
        children: [child("Done", { type: "completed" })],
      });
      expect(r).toEqual({
        verdict: "listing_failed",
        parentState: null,
        parentStateName: null,
        reason: expect.stringContaining("listing failed"),
      });
    });

    it("refuses to decide when pagination did not confirm completeness", () => {
      const r = reconcileParentStatus({
        truncated: true,
        parentLabels: [],
        children: [child("Done", { type: "completed" })],
      });
      expect(r.verdict).toBe("listing_failed");
      expect(r.reason).toContain("incomplete");
    });

    it("found: false wins even if every child looks Done — never reads a failed fetch as vacuously complete", () => {
      const r = reconcileParentStatus({
        found: false,
        parentLabels: ["manual-ops"],
        children: [],
      });
      expect(r.verdict).toBe("listing_failed");
    });
  });

  // `linear issue view --json`'s own `children` connection never carries a
  // per-child `labels` field at all (measured against real linear-cli 2.6.0
  // output — see `reconcileParentStatus`'s own comment above
  // `allIncompleteAreExtractable`), so a still-open child with no readable
  // `labels` is the CLI transport's ordinary case, not a partial fetch. An
  // earlier version failed the whole listing closed here instead; reverting
  // to that treats every CLI-transport epic with an open sub-issue as
  // permanently unreadable. These pin the corrected behavior:
  // unreadable-or-missing child labels default to "no tail label" exactly like
  // a confirmed-empty array, never to `listing_failed`.
  describe('unreadable child labels default to "no tail", never to listing_failed', () => {
    it("a still-open child with no `labels` key at all keeps the parent in progress", () => {
      // Constructed literally (not via the `child()` helper) to model the
      // CLI transport's actual shape: the `labels` key is absent, not `[]`.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [{ state: { name: "Todo", type: "unstarted" } }],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });

    it("a confirmed-empty labels array on an incomplete child decides the same way as a missing key", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [{ state: { name: "Todo", type: "unstarted" }, labels: [] }],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });

    it("a child with unreadable labels among otherwise-extractable siblings blocks extract-and-close rather than wrongly granting it", () => {
      // If unreadable labels defaulted to a tail match instead of "no tail",
      // this would wrongly reach `extract_and_close_eligible`. Defaulting to
      // "no tail" is the safe direction: it only ever costs an extraction,
      // never grants one it shouldn't.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
          { state: { name: "Todo", type: "unstarted" } }, // labels unreadable
        ],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });
  });

  describe("a parent closed ahead of its sub-issues", () => {
    it("reverts a completed parent while a sub-issue is still open", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        parentState: { name: "Done", type: "completed" },
        children: [child("Todo", { type: "unstarted" })],
      });
      expect(r).toMatchObject({
        verdict: "reopen_parent",
        parentState: "in_progress",
      });
      expect(r.reason).toContain("comment");
      expect(r.reason).toContain("open sub-issues");
    });

    it("reverts a completed parent even when the remaining child is a tail", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        parentState: { name: "Done", type: "completed" },
        children: [
          child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
        ],
      });
      expect(r.verdict).toBe("reopen_parent");
    });

    it("does not revert a completed parent whose sub-issues are all finished", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        parentState: { name: "Done", type: "completed" },
        acceptance: { verdict: "ACCEPT", waived: false },
        children: [child("Done", { type: "completed" })],
      });
      expect(r.verdict).toBe("set_status");
      expect(r.parentState).toBe("done");
    });

    it("keeps an in-progress parent in progress", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        parentState: { name: "In Progress", type: "started" },
        children: [child("Todo", { type: "unstarted" })],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });

    it("accepts parentState in the input shape and refuses a malformed one", () => {
      expect(
        isReconcileInputShape({
          parentLabels: [],
          parentState: { name: "Done", type: "completed" },
          children: [],
        }),
      ).toBe(true);
      expect(
        isReconcileInputShape({
          parentLabels: [],
          parentState: "Done",
          children: [],
        }),
      ).toBe(false);
    });
  });

  describe("all sub-issues Done (or Canceled/Duplicate)", () => {
    it("sets Done when the parent has no manual-ops label", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: ["chore"],
        children: [
          child("Done", { type: "completed" }),
          child("Done", { type: "completed" }),
        ],
      });
      expect(r).toEqual({
        verdict: "set_status",
        parentState: "done",
        parentStateName: "Done",
        reason: expect.stringContaining("All sub-issues are Done"),
      });
    });

    it("caps at Ops Pending when the parent carries manual-ops", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: ["manual-ops"],
        children: [child("Done", { type: "completed" })],
      });
      expect(r.verdict).toBe("set_status");
      expect(r.parentState).toBe("ops_pending");
    });

    it("treats Canceled/Duplicate children as terminal, not incomplete — still resolves to Done", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [
          child("Done", { type: "completed" }),
          child("Canceled", { type: "canceled" }),
          child("Duplicate", { type: "duplicate" }),
        ],
      });
      expect(r).toMatchObject({ verdict: "set_status", parentState: "done" });
    });

    it("an empty children array (no sub-issues) is vacuously all-done", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [],
      });
      expect(r).toMatchObject({ verdict: "set_status", parentState: "done" });
    });

    it("accepts parent/child labels as {name} objects, not just strings", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [{ name: "manual-ops" }],
        children: [child("Done", { type: "completed" })],
      });
      expect(r.parentState).toBe("ops_pending");
    });
  });

  describe("any sub-issue still active", () => {
    it("keeps the parent in progress when a child is still In Progress", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Done", { type: "completed" }),
          child("In Progress", { type: "started" }),
        ],
      });
      expect(r).toEqual({
        verdict: "keep_in_progress",
        parentState: null,
        parentStateName: null,
        reason: expect.stringContaining("Step 4b"),
      });
    });

    it("keeps the parent in progress when a child is still in an unstarted/backlog state", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [child("Todo", { type: "unstarted" })],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });
  });

  describe("least-advanced child rule (merged-and-parked, not all Done)", () => {
    it('caps the parent at "In Review" when a child is In Review and another is Ops Pending', () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("In Review", { type: "started" }),
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toEqual({
        verdict: "set_status",
        parentState: "in_review",
        parentStateName: "In Review",
        reason: expect.stringContaining("In Review"),
      });
    });

    it("recognizes an Ops Pending child as a tail beside a Done child", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Done", { type: "completed" }),
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toMatchObject({
        verdict: "extract_and_close_eligible",
        parentState: null,
      });
    });

    it("Canceled/Duplicate children do not block an Ops Pending tail", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Canceled", { type: "canceled" }),
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toMatchObject({
        verdict: "extract_and_close_eligible",
        parentState: null,
      });
    });
  });

  describe("extract-and-close eligibility", () => {
    it("is eligible when every incomplete child carries an extractable tail label", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Done", { type: "completed" }),
          child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
        ],
      });
      expect(r).toEqual({
        verdict: "extract_and_close_eligible",
        parentState: null,
        parentStateName: null,
        reason: expect.stringContaining("/jig:accept-epic"),
      });
    });

    it("accepts any default tail label", () => {
      for (const tail of [
        "hitl",
        "hitl:legal",
        "manual-ops",
        "hitl:tactical",
        "pr-followup",
      ]) {
        const r = reconcileParentStatus({
          parentLabels: [],
          children: [child("Todo", { type: "unstarted", labels: [tail] })],
        });
        expect(r.verdict).toBe("extract_and_close_eligible");
      }
    });

    it("keeps person-owned tail roles separate from ordinary follow-ups", () => {
      for (const tail of [
        "hitl",
        "hitl:legal",
        "hitl:tactical",
        "manual-ops",
      ]) {
        expect(
          epicChildDisposition(
            child("Todo", {
              type: "unstarted",
              labels: [tail],
            }),
          ),
        ).toBe("person-check");
      }
      expect(
        epicChildDisposition(
          child("Todo", {
            type: "unstarted",
            labels: ["pr-followup"],
          }),
        ),
      ).toBe("extractable-tail");
    });

    it("is NOT eligible when only some incomplete children carry a tail label", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
          child("Todo", { type: "unstarted" }), // no tail label
        ],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });

    it("is NOT eligible when there are no incomplete children at all (vacuous guard)", () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [child("Done", { type: "completed" })],
      });
      expect(r.verdict).toBe("set_status");
    });

    it('takes precedence over the merged-or-parked guard (an extractable tail is never "merged-and-parked")', () => {
      const r = reconcileParentStatus({
        parentLabels: ["manual-ops"],
        children: [
          child("In Review", { type: "started", labels: ["hitl:legal"] }),
        ],
      });
      // A single child bucketed "incomplete" by `classifyChildState` (its
      // `type: 'started'` doesn't resolve to completed/abandoned) carrying a
      // tail label is still eligible — the eligibility check runs before,
      // and independently of, the merged-or-parked computation, regardless
      // of whether "In Review" would itself separately count as
      // merged-and-parked.
      expect(r.verdict).toBe("extract_and_close_eligible");
    });

    it("accepts tail labels as {name} objects, not just strings", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("Todo", {
            type: "unstarted",
            labels: [{ name: "pr-followup" }],
          }),
        ],
      });
      expect(r.verdict).toBe("extract_and_close_eligible");
    });

    it("describes the portable no-close procedure when the PARENT carries manual-ops", () => {
      const r = reconcileParentStatus({
        parentLabels: ["manual-ops"],
        children: [
          child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
        ],
      });
      expect(r.verdict).toBe("extract_and_close_eligible");
      expect(r.reason).toContain("extract each tail");
      expect(r.reason).toContain('transition it to "Ops Pending"');
      expect(r.reason).not.toContain("sweep-epic");
    });

    it("describes the configured no-close procedure when post-merge stops short of done", () => {
      const r = reconcileParentStatus(
        {
          parentLabels: ["chore"],
          children: [
            child("Todo", { type: "unstarted", labels: ["pr-followup"] }),
          ],
        },
        {
          ...DEFAULT_VOCABULARY,
          postMergeState: "in_review",
        },
      );
      expect(r.reason).toContain("extract each tail");
      expect(r.reason).toContain('post_merge_state "In Review"');
      expect(r.reason).not.toContain("sweep-epic");
    });
  });

  describe("state classification falls back to name-matching when type is absent (linear-cli transport)", () => {
    it('classifies an untyped "Done"-ish name as completed', () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [{ state: { name: "Done" } }],
      });
      expect(r).toMatchObject({ verdict: "set_status", parentState: "done" });
    });

    it('classifies an untyped "Canceled" name as abandoned, not incomplete', () => {
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [{ state: { name: "Canceled" } }],
      });
      expect(r).toMatchObject({ verdict: "set_status", parentState: "done" });
    });
  });

  describe("allDone/allMergedOrParked/ladder classification stay consistent", () => {
    it('a name-matched-but-unlisted "Closed" child (bucket completed) still resolves to Done, not keep_in_progress', () => {
      // `classifyChildState` buckets "Closed" as completed via its
      // name-substring fallback, but the exact string "Closed" was never in
      // the old raw-name `MERGED_OR_PARKED` list — that mismatch used to
      // make `allMergedOrParked` false for a child `allDone` already
      // considers done.
      const r = reconcileParentStatus({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [{ state: { name: "Closed" } }],
      });
      expect(r).toMatchObject({ verdict: "set_status", parentState: "done" });
    });

    it('a type-contradicting child ({ name: "Done", type: "started" }) keeps the parent in progress instead of returning an undefined parentState', () => {
      // Old bug: `allMergedOrParked` read the raw name "Done" as parked (it
      // was in the old list), but `classifyChildState` buckets this child
      // "incomplete" because `type: "started"` wins over the name. That
      // combination reached `!allDone` with `ladderIndexes` empty (`"Done"`
      // is not in STATE_LADDER), so `parentState` came back `undefined` and
      // was silently dropped from the JSON output instead of resolving to a
      // real `ParentState`.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [child("Done", { type: "started" })],
      });
      expect(r.verdict).toBe("keep_in_progress");
      expect(r.parentState).toBeNull();
    });

    it("recognizes an Ops Pending tail beside a child completed by its state name", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          { state: { name: "Closed" } },
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toMatchObject({
        verdict: "extract_and_close_eligible",
        parentState: null,
      });
    });

    it("a completed child with an active state name does not block an Ops Pending tail", () => {
      // `type: 'completed'` wins the bucket over the name — this child is
      // actually done — but its exact name still matches STATE_LADDER's
      // "In Progress" rung. The ladder must not consider it at all.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("In Progress", { type: "completed" }),
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toMatchObject({
        verdict: "extract_and_close_eligible",
        parentState: null,
      });
    });

    it("an abandoned child with a review state name does not block an Ops Pending tail", () => {
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          child("In Review", { type: "canceled" }),
          child("Ops Pending", { type: "started" }),
        ],
      });
      expect(r).toMatchObject({
        verdict: "extract_and_close_eligible",
        parentState: null,
      });
    });

    it('a recognized non-"started" type must not let its name pass as parked-active: "In Review" named but "unstarted" typed keeps the parent in progress', () => {
      // `unstarted` (the `todo` state category) is a KNOWN, recognized
      // type — it must win over the exact name "In Review", which would
      // otherwise let this look "merged and parked" when the type says the
      // work hasn't even started.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [child("In Review", { type: "unstarted" })],
      });
      expect(r.verdict).toBe("keep_in_progress");
    });

    it('the same guard applies to "Ops Pending" named but "backlog"/"triage" typed children', () => {
      for (const type of ["backlog", "triage"]) {
        const r = reconcileParentStatus({
          parentLabels: [],
          children: [child("Ops Pending", { type })],
        });
        expect(r.verdict).toBe("keep_in_progress");
      }
    });

    it('an UNTYPED "In Review"/"Ops Pending" name still falls back to parked-active (no recognized type to contradict it)', () => {
      // Mirrors `classifyChildState`'s own precedence: an absent/unrecognized
      // type defers to the name, it doesn't refuse it outright.
      const r = reconcileParentStatus({
        parentLabels: [],
        children: [
          { state: { name: "In Review" }, labels: [] },
          { state: { name: "Ops Pending" }, labels: [] },
        ],
      });
      expect(r).toMatchObject({
        verdict: "set_status",
        parentState: "in_review",
      });
    });
  });
});

describe("isReconcileInputShape", () => {
  const valid: ReconcileInput = {
    parentLabels: ["manual-ops"],
    children: [
      { state: { name: "Done", type: "completed" }, labels: ["pr-followup"] },
    ],
  };

  it("accepts a well-formed input, with and without the optional flags", () => {
    expect(isReconcileInputShape(valid)).toBe(true);
    expect(isReconcileInputShape({ ...valid, found: false })).toBe(true);
    expect(isReconcileInputShape({ ...valid, truncated: true })).toBe(true);
  });

  it("accepts an empty children array and empty parentLabels", () => {
    expect(isReconcileInputShape({ parentLabels: [], children: [] })).toBe(
      true,
    );
  });

  it("rejects null, non-objects, and arrays", () => {
    expect(isReconcileInputShape(null)).toBe(false);
    expect(isReconcileInputShape(7)).toBe(false);
    expect(isReconcileInputShape("x")).toBe(false);
    expect(isReconcileInputShape([])).toBe(false);
  });

  it("rejects a missing parentLabels or children", () => {
    expect(isReconcileInputShape({ children: [] })).toBe(false);
    expect(isReconcileInputShape({ parentLabels: [] })).toBe(false);
  });

  it("accepts each pull request fact and refuses any other", () => {
    const withFact = (pullRequest: unknown) => ({
      parentLabels: [],
      children: [
        { state: { name: "In Review", type: "started" }, pullRequest },
      ],
    });
    for (const fact of ["merged", "open", "none", "unreadable"])
      expect(isReconcileInputShape(withFact(fact))).toBe(true);
    expect(isReconcileInputShape(withFact("closed"))).toBe(false);
    expect(isReconcileInputShape(withFact(true))).toBe(false);
  });

  it("rejects a non-boolean found/truncated", () => {
    expect(isReconcileInputShape({ ...valid, found: "yes" })).toBe(false);
    expect(isReconcileInputShape({ ...valid, truncated: 1 })).toBe(false);
  });

  it("rejects a child with a malformed state", () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: 7 } }],
      }),
    ).toBe(false);
  });

  it('rejects a child with NO state field at all — a readable-but-absent state must not silently default to "incomplete"', () => {
    // Without this, classifyChildState(undefined) === 'incomplete', and a
    // tail-labeled child with genuinely unknown state would still drive an
    // extract_and_close_eligible verdict.
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ labels: ["pr-followup"] }],
      }),
    ).toBe(false);
  });

  it("rejects a child with a present-but-EMPTY state ({}) — same unreadable-state gap, one variant later", () => {
    // isState({}) passes (both fields are optional), so the presence-only
    // check above is not enough on its own — the state must also carry at
    // least one non-empty name/type.
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: {}, labels: ["pr-followup"] }],
      }),
    ).toBe(false);
  });

  it("rejects a child whose state has empty-string name AND type — same gap, not just an absent field", () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: "", type: "" }, labels: ["pr-followup"] }],
      }),
    ).toBe(false);
  });

  // Regression: a non-empty `type` string alone isn't proof of a readable
  // state. `'unknown'` is get_issue.ts's OWN sentinel for "the type itself was
  // unreadable" — never a real Linear state type — so a blank name paired with
  // it must still be rejected, not accepted merely because `type.length > 0`.
  it('rejects a child whose state has a blank name and the "unknown" sentinel type', () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [
          { state: { name: "", type: "unknown" }, labels: ["pr-followup"] },
        ],
      }),
    ).toBe(false);
  });

  it("accepts a recognized type with a blank name (type alone is sufficient when it is a REAL type)", () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: "", type: "completed" } }],
      }),
    ).toBe(true);
  });

  // Regression: `get_issue.ts` emits `{ name: 'Unknown', type: 'unknown' }`
  // — a DIFFERENT sentinel than the blank-name variant above — when BOTH
  // state fields are absent. `'Unknown'` is itself a non-empty string, so the
  // name-non-blank branch alone wrongly accepted it despite being the exact
  // pair SKILL.md's own `isUnreadableState` treats as unreadable.
  it('rejects a child whose state is the full {name: "Unknown", type: "unknown"} sentinel', () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [
          {
            state: { name: "Unknown", type: "unknown" },
            labels: ["pr-followup"],
          },
        ],
      }),
    ).toBe(false);
  });

  it('still accepts a genuine state literally named "Unknown" paired with a recognized type', () => {
    // The sentinel rejection is keyed on the EXACT pair, not on the name
    // alone — an unlikely but possible real state named "Unknown" with a
    // real, recognized type must not be rejected on the name coincidence.
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: "Unknown", type: "completed" } }],
      }),
    ).toBe(true);
  });

  it("rejects a child whose labels are not strings or {name} objects", () => {
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: "Done" }, labels: [7] }],
      }),
    ).toBe(false);
  });

  it("rejects a parentLabels entry that is neither a string nor a {name} object", () => {
    expect(isReconcileInputShape({ parentLabels: [7], children: [] })).toBe(
      false,
    );
  });

  it('rejects a nameless {} label object — both transports always supply `name`, so this is unreadable, not "no label"', () => {
    expect(isReconcileInputShape({ parentLabels: [{}], children: [] })).toBe(
      false,
    );
    expect(
      isReconcileInputShape({
        parentLabels: [],
        children: [{ state: { name: "Done" }, labels: [{}] }],
      }),
    ).toBe(false);
  });
});

// Same GIT_ scrub as scripts.test.ts — no git subprocess runs here today, but
// every spawn in this suite goes through it for the same reason: a leaked
// GIT_DIR/GIT_WORK_TREE from a git hook must never reach a probe-controlled
// child process.
function gitCleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith("GIT_") || v === undefined) continue;
    env[k] = v;
  }
  return env;
}

describe("reconcile_parent_status.ts (CLI entrypoint)", () => {
  const run = (
    stdin: string,
    args: string[] = [],
    extraEnv: Record<string, string> = {},
  ) =>
    spawnSync(
      process.execPath,
      [...scriptArgs("do-item/reconcile_parent_status"), ...args],
      {
        encoding: "utf8",
        input: stdin,
        env: { ...gitCleanEnv(), ...extraEnv },
      },
    );

  it("decides from stdin JSON and exits 0", () => {
    const r = run(
      JSON.stringify({
        acceptance: { verdict: "ACCEPT", waived: false },
        parentLabels: [],
        children: [{ state: { name: "Done", type: "completed" } }],
      }),
    );
    expect({ status: r.status, stderr: r.stderr }).toEqual({
      status: 0,
      stderr: "",
    });
    expect(JSON.parse(r.stdout)).toEqual({
      verdict: "set_status",
      parentState: "done",
      parentStateName: "Done",
      reason: expect.stringContaining("All sub-issues are Done"),
    });
  });

  it("refuses to decide without the consumer overlay", () => {
    const r = run(
      JSON.stringify({
        parentLabels: ["manual-ops"],
        children: [{ state: { name: "Done", type: "completed" } }],
      }),
      [],
      { JIG_OVERLAY: join(import.meta.dir, "no-such-overlay.yaml") },
    );
    expect({ status: r.status, stdout: r.stdout }).toEqual({
      status: 1,
      stdout: "",
    });
    expect(r.stderr).toContain("Jig configuration not found");
  });

  it("refuses to decide from an overlay with the pre-rename do_issue section", () => {
    const dir = mkdtempSync(join(tmpdir(), "reconcile-overlay-"));
    try {
      const overlay = join(dir, "overlay.yaml");
      writeFileSync(overlay, "do_issue:\n  gates: []\n");
      const r = run(
        JSON.stringify({
          parentLabels: [],
          children: [{ state: { name: "Done", type: "completed" } }],
        }),
        [],
        { JIG_OVERLAY: overlay },
      );
      expect({ status: r.status, stdout: r.stdout }).toEqual({
        status: 1,
        stdout: "",
      });
      expect(r.stderr).toContain("now called do_item");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects a stray positional argument (this script takes none)", () => {
    const r = run("{}", ["extra"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("expected no positional argument, got 1");
  });

  it("rejects unreadable JSON on stdin", () => {
    const r = run("not json");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not valid JSON");
  });

  it("rejects JSON of the wrong shape", () => {
    const r = run(JSON.stringify({ children: [] }));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not a valid ReconcileInput");
  });

  // Bounds: `readStdin` used to accumulate every chunk with no size cap and
  // await EOF with no deadline — both env-overridable purely so these two tests
  // don't need a real 10MB payload or a real 30s wait.
  it("rejects stdin larger than the configured byte cap", () => {
    const r = spawnSync(
      process.execPath,
      [...scriptArgs("do-item/reconcile_parent_status")],
      {
        encoding: "utf8",
        input: "x".repeat(1000),
        env: { ...gitCleanEnv(), RECONCILE_MAX_STDIN_BYTES: "100" },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("failed to read stdin");
    expect(r.stderr).toContain("exceeded 100 bytes");
  });

  it("rejects a stalled stdin that never reaches the read deadline", async () => {
    const proc = Bun.spawn(
      [process.execPath, ...scriptArgs("do-item/reconcile_parent_status")],
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...gitCleanEnv(), RECONCILE_STDIN_TIMEOUT_MS: "50" },
      },
    );
    // Deliberately never closed: a stalled producer never sends EOF, so the
    // script must give up on its own deadline rather than hang waiting for
    // one.
    proc.stdin.write('{"partial": true');
    const [stderr, exitCode] = await Promise.all([
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("failed to read stdin");
    expect(stderr).toContain("exceeded 50ms");
  });

  // Regression: `Number('abc')` is `NaN`, and Node coerces a `NaN` `setTimeout`
  // delay to ~1ms — a typo'd override used to make every run fail almost
  // instantly, even a normal, non-stalled one. A well-formed, promptly-closed
  // stdin must still succeed under an invalid override, proving it fell back to
  // the real 30s default and not to ~1ms.
  it("falls back to the real timeout default on an invalid override, not ~1ms", () => {
    const r = run(
      JSON.stringify({
        parentLabels: [],
        children: [{ state: { name: "Done", type: "completed" } }],
      }),
      [],
      { RECONCILE_STDIN_TIMEOUT_MS: "abc" },
    );
    expect({ status: r.status, stderr: r.stderr }).toEqual({
      status: 0,
      stderr: "",
    });
  });
});

describe("positiveIntEnv", () => {
  const FALLBACK = 30_000;

  it("uses the fallback when the env var is unset", () => {
    expect(positiveIntEnv("DOES_NOT_EXIST_XYZ", FALLBACK)).toBe(FALLBACK);
  });

  it("parses a valid positive integer string", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "42";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK)).toBe(42);
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });

  // Regression: a non-numeric override must fall back, not silently become NaN
  // (which disables a `>` bound entirely and coerces a setTimeout delay to
  // ~1ms).
  for (const bad of ["abc", "", "12.5", "-3", "0", "NaN", "Infinity"]) {
    it(`falls back to the default on an invalid override (${JSON.stringify(bad)})`, () => {
      process.env.RECONCILE_TEST_ENV_VAR = bad;
      try {
        expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK)).toBe(
          FALLBACK,
        );
      } finally {
        delete process.env.RECONCILE_TEST_ENV_VAR;
      }
    });
  }

  // Regression: `Number.isInteger` is `true` for ANY finite whole number
  // regardless of magnitude (`Number.isInteger(1e100)` is `true`), so a
  // huge-but-integer override passed the positive-integer check yet effectively
  // disabled whatever bound it was meant to enforce. Asserted directly on the
  // return value — not via a subprocess timing race — because an earlier,
  // equivalent subprocess-based test could pass even with the clamp removed, if
  // the read happened to finish before the malformed timer fired.
  //
  // These bounds are protective ceilings against a misconfiguration, not a
  // "use as much as is allowed" request — a first fix CLAMPED an over-`max`
  // value to `max` instead of falling back, which for a timeout meant a
  // clearly-mistaken huge override became Node's ~24.8-day setTimeout ceiling
  // instead of the intended 30-second default (the opposite of a safety bound).
  // The corrected behavior falls back to `fallback`, same as any other invalid
  // override.
  it("falls back to fallback (not a clamped max) when the override exceeds max", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "1e100";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK, 1000)).toBe(
        FALLBACK,
      );
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });

  it("falls back to fallback for an override one past max", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "1001";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK, 1000)).toBe(
        FALLBACK,
      );
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });

  it("accepts an override exactly at max", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "1000";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK, 1000)).toBe(
        1000,
      );
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });

  it("is unbounded when max is omitted, even for a huge value", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "999999999999";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK)).toBe(
        999999999999,
      );
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });

  it("still falls back to the default on an invalid override even when max is given", () => {
    process.env.RECONCILE_TEST_ENV_VAR = "abc";
    try {
      expect(positiveIntEnv("RECONCILE_TEST_ENV_VAR", FALLBACK, 1000)).toBe(
        FALLBACK,
      );
    } finally {
      delete process.env.RECONCILE_TEST_ENV_VAR;
    }
  });
});
