/**
 * dispatch: an enrolled tick reads execution-plan merge proofs (`gh pr view`
 * and `/pulls/<n>/files`) from the hub's copy (`hub-pull-reads.ts`
 * `heldMergeProof`, `heldLinkedPullView`):
 *
 * - With the hub answering, the forge is sent neither `pr view` nor
 *   `/pulls/5/files` for the conflict edge's delivering merge, matching the
 *   direct tick's pickup plan.
 * - A hub that stops answering mid-tick falls back to the forge, leaves the
 *   plan identical, and notes it on the receipt.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { renderExecutionPlan } from "../../skills/do-item/scripts/lib/execution-plan.ts";
import { assignedIssue, SLUG, TICK_STAGES, type World } from "./fixtures.ts";
import { fromCopy, heldCopy, signedHub } from "./hub-copy-fixture.ts";
import {
  closeFixture,
  enroll,
  fixture,
  forgeCalls,
  fullPr,
  making,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";

const PLAN_BODY =
  "## Execution Plan\n" +
  renderExecutionPlan({
    epic: "#100",
    intent: "deliver",
    steps: [
      { issue: "#10", band: 1, lane: "a", gate: "agent" },
      { issue: "#12", band: 2, lane: "b", gate: "agent" },
    ],
    edges: [
      {
        from: "#10",
        to: "#12",
        kind: "conflict",
        reason: "both edit src/shared.ts",
        completion: "merged",
        conflictSurfaceKinds: ["repository-files"],
        conflictFiles: ["src/shared.ts"],
      },
    ],
    gates: [],
  });
const MERGE_PROOF_CALLS = ["pr view 5", "pulls/5/files"];
const MERGED_AT = isoFromMs(currentMs() - 60 * 60_000);

afterEach(() => closeFixture());

function planMergeWorld(): World {
  const w = fixture();
  w.setPrs("open", []);
  w.setPrs("merged", [
    {
      ...fullPr(5),
      mergedAt: MERGED_AT,
      updatedAt: MERGED_AT,
      body: "Closes #10",
    },
  ]);
  w.setFiles(5, ["src/shared.ts"]);
  const epic = {
    ...assignedIssue(100, "maintainer", ["epic"]),
    body: PLAN_BODY,
    subIssues: {
      pageInfo: { hasNextPage: false },
      nodes: [
        { number: 10, state: "CLOSED", title: "First" },
        { number: 12, state: "OPEN", title: "Second" },
      ],
    },
  };
  const parent = {
    number: 100,
    title: "Epic",
    state: "OPEN",
    repository: { nameWithOwner: SLUG },
  };
  const predecessor = {
    ...assignedIssue(10, "maintainer", []),
    state: "CLOSED",
    parent,
  };
  const child = {
    ...assignedIssue(12, "factory-bot", []),
    parent,
  };
  w.setIssues([epic, predecessor, child]);
  w.setAssigner(12, "maintainer", "WRITE");
  return w;
}

describe("an enrolled tick's plan merge proofs", () => {
  it("reads the delivering merge proof from the hub's copy with zero pr view or files forge calls, matching a direct tick", async () => {
    const directWorld = planMergeWorld();
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directReceipt = await tick(directWorld);
    expect(
      making(forgeCalls(directWorld), MERGE_PROOF_CALLS).length,
    ).toBeGreaterThanOrEqual(2);
    const directPlan = outcome(directReceipt);
    expect(directPlan.actions).toContainEqual([
      "pickup",
      "#12",
      expect.any(String),
    ]);
    closeFixture();

    const w = planMergeWorld();
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), MERGE_PROOF_CALLS)).toEqual([]);
      expect(outcome(receipt)).toEqual(directPlan);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back to the forge when the hub stops answering mid-tick, leaving the plan unchanged except the receipt's note", async () => {
    const directWorld = planMergeWorld();
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directPlan = outcome(await tick(directWorld));
    closeFixture();

    const w = planMergeWorld();
    const hub = signedHub(
      (
        (answer) => (targets) =>
          targets.some((t) => t.kind === "pull" && t.pull === 5)
            ? null
            : answer(targets)
      )(fromCopy(heldCopy(w))),
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub?.code).toBeString();
      expect(outcome(receipt)).toEqual(directPlan);
      expect(
        making(forgeCalls(w), MERGE_PROOF_CALLS).length,
      ).toBeGreaterThanOrEqual(2);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("reads an older merge outside the follow-up window through an on-demand hub read (copyOnly false) with zero forge proof calls", async () => {
    const oldMergedAt = isoFromMs(currentMs() - 14 * 24 * 60 * 60_000);
    const w = planMergeWorld();
    w.setPrs("merged", [
      {
        ...fullPr(5),
        mergedAt: oldMergedAt,
        updatedAt: oldMergedAt,
        body: "Closes #10",
      },
    ]);
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), MERGE_PROOF_CALLS)).toEqual([]);
      expect(outcome(receipt).actions).toContainEqual([
        "pickup",
        "#12",
        expect.any(String),
      ]);
      const pull5Index = hub.reads.findIndex((targets) =>
        targets.some((t) => t.kind === "pull" && t.pull === 5),
      );
      expect(pull5Index).toBeGreaterThanOrEqual(0);
      expect(hub.copyOnly[pull5Index]).toBe(false);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back to the forge and records hubNotServed when the hub answers a pull read with another target", async () => {
    const oldMergedAt = isoFromMs(currentMs() - 14 * 24 * 60 * 60_000);
    const w = planMergeWorld();
    w.setPrs("merged", [
      {
        ...fullPr(5),
        mergedAt: oldMergedAt,
        updatedAt: oldMergedAt,
        body: "Closes #10",
      },
    ]);
    const base = fromCopy(heldCopy(w));
    const hub = signedHub(async (targets) => {
      const answered = await base(targets);
      if (!Array.isArray(answered)) return answered;
      return answered.map((slot, i) =>
        targets[i]?.kind === "pull" &&
        targets[i]?.pull === 5 &&
        slot !== null &&
        typeof slot === "object"
          ? { ...slot, target: "pull:999" }
          : slot,
      );
    });
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(
        making(forgeCalls(w), MERGE_PROOF_CALLS).length,
      ).toBeGreaterThanOrEqual(2);
      expect(outcome(receipt).actions).toContainEqual([
        "pickup",
        "#12",
        expect.any(String),
      ]);
      expect(receipt.repos[0]?.hubNotServed).toContainEqual(
        expect.objectContaining({
          part: "pull",
          code: "malformed",
          pull: 5,
        }),
      );
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("keeps launch-time check-at-use merge evidence direct on the forge when --apply runs", async () => {
    const w = planMergeWorld();
    // Assign epic #100 to factory-bot so #12 is picked up via the epic walk
    // (`factoryAncestor: "#100"`), which runs `freshParentHold` at `--apply`.
    // Link PR #5 through a comment on #10 (read via TrackerComments) so both
    // observe and launch-time `freshParentHold` resolve it through `links.view(5)`.
    // Snapshot the hub copy while PR #5 is merged, then make PR #5 live OPEN on
    // the forge: observe reads the hub's merged copy and plans #12, while the
    // launch-time check at use must call `gh pr view 5` live and refuse #12.
    const epic = {
      ...assignedIssue(100, "factory-bot", ["epic"]),
      body: PLAN_BODY,
      subIssues: {
        pageInfo: { hasNextPage: false },
        nodes: [
          { number: 10, state: "CLOSED", title: "First" },
          { number: 12, state: "OPEN", title: "Second" },
        ],
      },
    };
    const parent = {
      number: 100,
      title: "Epic",
      state: "OPEN",
      repository: { nameWithOwner: SLUG },
    };
    const unassigned12 = {
      ...assignedIssue(12, "factory-bot", []),
      assignees: { nodes: [] },
      parent,
    };
    w.setIssues([
      epic,
      {
        ...assignedIssue(10, "maintainer", []),
        state: "CLOSED",
        parent,
        comments: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [
            {
              id: "IC_1001",
              body: `<!-- do-item-pr: https://github.com/${SLUG}/pull/5 -->`,
              createdAt: MERGED_AT,
              author: { login: "maintainer" },
            },
          ],
        },
      },
      unassigned12,
    ]);
    w.setAssigner(100, "maintainer", "WRITE");
    const hub = signedHub(fromCopy(heldCopy(w)));
    w.setPrs("merged", []);
    // Leave #10 out of the live PR body so search does not return #5 and
    // launch-time freshParentHold must resolve the comment link via `gh pr view 5`.
    w.setPrs("open", [{ ...fullPr(5), body: "Reopened work" }]);
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const applied = await w.dispatch([
        "--apply",
        "--followup-since",
        isoFromMs(currentMs() - 7 * 24 * 60 * 60_000),
        "--json",
      ]);
      expectSpawnExit(applied, 0);
      const receipt = JSON.parse(applied.stdout);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), ["pr view 5"]).length).toBeGreaterThan(0);
      expect(outcome(receipt).actions).toContainEqual([
        "pickup",
        "#12",
        expect.any(String),
      ]);
      const launched = (receipt.repos?.[0]?.launches ?? []).filter(
        (l: { action?: string; target?: string; outcome?: string }) =>
          l.action === "pickup" &&
          l.target === "#12" &&
          l.outcome === "launched",
      );
      expect(launched).toEqual([]);
      expect(receipt.repos?.[0]?.launches).toContainEqual(
        expect.objectContaining({
          action: "pickup",
          target: "#12",
          outcome: "waits",
          detail: expect.stringContaining("conflict edge #10"),
        }),
      );
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("does not cache hub-served merge proofs and re-checks direct factory pickups live on --apply", async () => {
    // Direct factory assignment (#12 assigned to factory-bot, parent epic #100
    // assigned to maintainer): hub copy claims PR #5 touched `src/shared.ts`,
    // while live forge says PR #5 touched only `README.md`. Observe plans #12
    // from the hub copy without caching the hub proof into `merge_facts`; then
    // launch-time `freshPickup` -> `freshParentHold` reads `pulls/5/files` live
    // on the forge and refuses to launch #12.
    const w = planMergeWorld();
    const hub = signedHub(fromCopy(heldCopy(w)));
    w.setFiles(5, ["README.md"]);
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const applied = await w.dispatch([
        "--apply",
        "--followup-since",
        isoFromMs(currentMs() - 7 * 24 * 60 * 60_000),
        "--json",
      ]);
      expectSpawnExit(applied, 0);
      const receipt = JSON.parse(applied.stdout);
      expect(receipt.hub).toBeUndefined();
      expect(making(forgeCalls(w), ["pulls/5/files"]).length).toBeGreaterThan(
        0,
      );
      expect(outcome(receipt).actions).toContainEqual([
        "pickup",
        "#12",
        expect.any(String),
      ]);
      const launched = (receipt.repos?.[0]?.launches ?? []).filter(
        (l: { action?: string; target?: string; outcome?: string }) =>
          l.action === "pickup" &&
          l.target === "#12" &&
          l.outcome === "launched",
      );
      expect(launched).toEqual([]);
      expect(receipt.repos?.[0]?.launches).toContainEqual(
        expect.objectContaining({
          action: "pickup",
          target: "#12",
          outcome: "waits",
          detail: expect.stringContaining("conflict edge #10"),
        }),
      );
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
