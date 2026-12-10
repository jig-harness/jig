/**
 * dispatch: an enrolled host's tick reads a board-less GitHub Issues queue
 * through the hub's copy (`lib/hub-github-tracker.ts`). Over the shared
 * fixture, a tick whose hub holds a fresh copy plans what a direct tick plans
 * and makes zero observe-phase tracker GraphQL reads (`TrackerDispatchQueue`,
 * `TrackerDispatchIssue`, `TrackerDispatchIssues`, `TrackerDispatchChanges`,
 * `TrackerFacet*`). When the hub stops answering on issue reads mid-tick or
 * holds a stale or missing copy, the tick falls back directly, plans the same
 * and names `part: "tracker"` under `hubNotServed`.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { currentMs } from "../../shared/time.ts";
import { SLUG, TICK_STAGES } from "./fixtures.ts";
import { fromCopy, heldCopy, signedHub } from "./hub-copy-fixture.ts";
import { account, machineFile } from "./launch-fixtures.ts";
import {
  closeFixture,
  directOutcome,
  enroll,
  fixture,
  HOUR_MS,
  outcome,
  tick,
} from "./hub-world-forge-fixture.ts";

afterEach(closeFixture);

const OBSERVE_TRACKER_OPS = new Set([
  "TrackerDispatchQueue",
  "TrackerDispatchIssues",
  "TrackerDispatchIssue",
  "TrackerDispatchChanges",
  "TrackerIssues",
  "TrackerIssue",
  "TrackerFacetStores",
]);

describe("an enrolled tick's GitHub Issues tracker part", () => {
  it("plans from the hub's copy what a direct tick plans, with zero observe-phase tracker GraphQL reads", async () => {
    const d = fixture();
    machineFile(d, [account(d, "a", "a@example.com")], {}, TICK_STAGES);
    const directReceipt = await tick(d);
    const directOps = d.trackerOps();
    const direct = outcome(directReceipt);
    d.close();
    expect(directOps.filter((op) => OBSERVE_TRACKER_OPS.has(op))).not.toEqual(
      [],
    );
    expect(
      direct.actions.map(([stage, target]) => `${stage} ${target}`),
    ).toEqual(["pickup #12", "rearm PR #8", "followup PR #5"]);

    const w = fixture();
    const hub = signedHub(fromCopy(heldCopy(w)));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(receipt.repos[0]?.hubNotServed).toBeUndefined();
      expect(outcome(receipt)).toEqual(direct);
      expect(hub.reads.flat()).toContainEqual({
        kind: "issue",
        repository: SLUG,
        issue: 12,
      });
      // Zero queue, issue, or store-health GraphQL reads hit the tracker directly.
      expect(
        w.trackerOps().filter((op) => OBSERVE_TRACKER_OPS.has(op)),
      ).toEqual([]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("plans the same when the hub stops answering on issue reads mid-tick, falls back directly, and notes it", async () => {
    const direct = await directOutcome();
    const w = fixture();
    const copy = heldCopy(w);
    const hub = signedHub((targets) =>
      targets.some((t) => t.kind === "issue") ? null : fromCopy(copy)(targets),
    );
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub?.code).toBeString();
      expect(outcome(receipt)).toEqual(direct);
      expect(w.trackerOps()).toContain("TrackerDispatchQueue");
      expect(receipt.repos[0]?.hubNotServed).toEqual([
        {
          part: "tracker",
          code: "not-held",
          reason: expect.any(String),
        },
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);

  it("falls back directly without marking the hub unreachable when an issue copy is outside its freshness bound", async () => {
    const direct = await directOutcome();
    const w = fixture();
    const copy = heldCopy(w);
    const stale = copy.get("issue:12");
    if (stale === undefined) throw new Error("fixture has no issue #12");
    stale.confirmedAt = currentMs() - 2 * HOUR_MS;
    const hub = signedHub(fromCopy(copy));
    try {
      enroll(w, hub.server.url.origin, hub.fingerprint);
      const receipt = await tick(w);
      expect(receipt.hub).toBeUndefined();
      expect(outcome(receipt)).toEqual(direct);
      expect(w.trackerOps()).toContain("TrackerDispatchQueue");
      expect(receipt.repos[0]?.hubNotServed).toEqual([
        {
          part: "tracker",
          code: "not-held",
          reason: expect.stringMatching(
            /^the hub holds no copy of issue #12 inside its bound: its copy was confirmed at .*, outside the bound$/,
          ),
        },
      ]);
    } finally {
      await hub.server.stop(true);
    }
  }, 120_000);
});
