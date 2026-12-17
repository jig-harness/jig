/**
 * dispatch: an enrolled tick reads `pr-merged` pickup-condition liveness from
 * the hub's copy (`hub-pull-reads.ts` `heldPullLiveness`):
 *
 * - With the hub answering, the forge is sent no `dispatch-pickup-condition`
 *   pull request read for open, merged, or closed-unmerged dependencies,
 *   matching the direct tick's plan.
 * - A hub that stops answering mid-tick falls back to the forge, leaves the
 *   plan identical, and notes it on the receipt.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { currentMs, isoFromMs } from "../../shared/time.ts";
import {
  personPickupHolds,
  setPersonPickupHold,
} from "../lib/person-pickup-holds.ts";
import { assignedIssue, SLUG, TICK_STAGES, type World } from "./fixtures.ts";
import { fromCopy, heldCopy, signedHub } from "./hub-copy-fixture.ts";
import {
  closeFixture,
  enroll,
  fixture,
  forgeCalls,
  making,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";
import { account, dispatchState, machineFile } from "./launch-fixtures.ts";

const CONDITION_CALLS = ["dispatch-pickup-condition", "pulls/42"];

/** Normalize per-world `held_at` timestamps when comparing direct and hub plans. */
const planned = (receipt: Parameters<typeof outcome>[0]) =>
  JSON.parse(
    JSON.stringify(outcome(receipt)).replace(
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g,
      "<at>",
    ),
  ) as unknown;

afterEach(() => closeFixture());

function conditionedWorld(state: "OPEN" | "MERGED" | "CLOSED"): World {
  const w = fixture();
  w.setPrs("open", []);
  w.setPrs("merged", []);
  w.setIssues([assignedIssue(12, "factory-bot", [])]);
  w.setAssigner(12, "maintainer", "WRITE");
  writeFileSync(
    join(w.dir, "pickup-pr-states.json"),
    JSON.stringify({ 42: state }),
  );
  const held = setPersonPickupHold(
    SLUG,
    "#12",
    {
      by: "factory-bot",
      title: "Waiting item",
      url: `https://github.com/${SLUG}/issues/12`,
      condition: { kind: "pr-merged", pr: 42 },
    },
    dispatchState(w),
  );
  if (!held.ok) throw new Error(held.failure.reason);
  return w;
}

describe("an enrolled tick's pickup-condition liveness reads", () => {
  for (const state of ["OPEN", "MERGED", "CLOSED"] as const) {
    it(`reads a ${state.toLowerCase()} dependency from the hub's copy with zero forge calls, matching a direct tick`, async () => {
      const directWorld = conditionedWorld(state);
      machineFile(
        directWorld,
        [account(directWorld, "a", "a@example.com")],
        {},
        TICK_STAGES,
      );
      const directReceipt = await tick(directWorld);
      expect(
        making(forgeCalls(directWorld), CONDITION_CALLS).length,
      ).toBeGreaterThan(0);
      const directPlan = planned(directReceipt);
      closeFixture();

      const w = conditionedWorld(state);
      const hub = signedHub(fromCopy(heldCopy(w)));
      try {
        enroll(w, hub.server.url.origin, hub.fingerprint);
        const receipt = await tick(w);
        expect(receipt.hub).toBeUndefined();
        expect(making(forgeCalls(w), CONDITION_CALLS)).toEqual([]);
        expect(planned(receipt)).toEqual(directPlan);
      } finally {
        await hub.server.stop(true);
      }
    }, 120_000);
  }

  it("falls back to the forge when the hub stops answering mid-tick, leaving the plan unchanged except the receipt's note", async () => {
    const directWorld = conditionedWorld("CLOSED");
    machineFile(
      directWorld,
      [account(directWorld, "a", "a@example.com")],
      {},
      TICK_STAGES,
    );
    const directPlan = planned(await tick(directWorld));
    closeFixture();

    const w = conditionedWorld("CLOSED");
    const hub = signedHub(
      (
        (answer) => (targets) =>
          targets.some((t) => t.kind === "pull" && t.pull === 42)
            ? null
            : answer(targets)
      )(fromCopy(heldCopy(w))),
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub?.code).toBeString();
      expect(planned(receipt)).toEqual(directPlan);
      expect(making(forgeCalls(w), CONDITION_CALLS).length).toBeGreaterThan(0);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("confirms a terminal merged state live on the forge during --apply before settling a pr-merged hold", async () => {
    const w = conditionedWorld("MERGED");
    // Snapshot the hub copy while PR #42 is MERGED, then restore live forge
    // state to OPEN: `--apply` must confirm the terminal state live on the
    // forge before deleting the person's hold, so the hold stays active and
    // #12 is not launched.
    const hub = signedHub(fromCopy(heldCopy(w)));
    writeFileSync(
      join(w.dir, "pickup-pr-states.json"),
      JSON.stringify({ 42: "OPEN" }),
    );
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
      expect(
        hub.reads.some((targets) =>
          targets.some((t) => t.kind === "pull" && t.pull === 42),
        ),
      ).toBe(true);
      expect(making(forgeCalls(w), CONDITION_CALLS).length).toBeGreaterThan(0);
      const launched = (receipt.repos?.[0]?.launches ?? []).filter(
        (l: { action?: string; target?: string; outcome?: string }) =>
          l.action === "pickup" &&
          l.target === "#12" &&
          l.outcome === "launched",
      );
      expect(launched).toEqual([]);
      const holds = personPickupHolds(SLUG, dispatchState(w));
      expect(holds.ok).toBe(true);
      if (holds.ok) {
        const hold = holds.value.find((h) => h.item === "#12");
        expect(hold).toBeDefined();
        expect(hold?.settled).toBeUndefined();
      }
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
