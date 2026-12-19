/**
 * dispatch --apply: a drive that stopped on an in-pass check-runs listing or an
 * unmeasured status probe read is re-driven once per head.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { worktreePathKey } from "../../skills/drive-pr/scripts/lib/state/actor.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { currentIso } from "../../shared/time.ts";
import { readRecord } from "../lib/launches.ts";
import { HEAD_SHA, ledgerComment, stoppedLedger } from "./fixtures.ts";
import { dispatchState, driveRuns } from "./launch-fixtures.ts";

import {
  closeCurrent,
  stop,
  fixture,
  tick,
  launches,
  notified,
  redrive,
} from "./redrive-mechanical-fixtures.ts";

afterEach(closeCurrent);

describe("jig dispatch --apply re-drives an in-pass check-runs listing stop", () => {
  // A pass that stops on an unreadable check-runs listing measures what it
  // left in the tree, as a stall does, so its re-drive is bound the same way.
  it("re-drives an in-pass check-runs listing stop that left work in its tree there, once for its head", async () => {
    const exit = DRIVE_EXIT.CHECK_RUNS_UNREADABLE;
    const ledger = (generation: number) => (ws: string) =>
      stop(exit, generation, {
        events: [
          {
            at: currentIso(),
            round: generation,
            kind: "stop",
            cause: String(exit),
            leftWork: true,
            listingPages: 3,
          },
        ],
        driver: {
          ...stoppedLedger(7, exit).driver,
          actor: `wt-${worktreePathKey(ws)}`,
          clone: `clone-a@${hostLabel()}`,
        },
      });
    const { w, ws } = fixture({ mergeable: "MERGEABLE" }, ledger(3));
    const record = await redrive(w, exit);
    const kept = readRecord(record, dispatchState(w));
    expect(kept?.workspace?.path).toBe(ws);
    expect(kept?.redrive).toEqual({
      cause: `stopped ${exit}, its head's check-runs listing could not be read whole after 3 page(s)`,
      change: `head ${HEAD_SHA}, stopped ${exit}`,
      mechanicalStop: "check-runs",
      tree: { actor: `wt-${worktreePathKey(ws)}`, here: true },
    });

    // The re-drive ended the same way on the same head: a person's now.
    w.setComments(7, [ledgerComment(701, ledger(4)(ws))]);
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(driveRuns(w)).toHaveLength(1);
  }, 180_000);
});

describe("jig dispatch --apply re-drives an unmeasured status probe read stop", () => {
  // A status probe stop never measures the tree it left, so its stop event
  // omits `leftWork`: the re-drive is bound to the workspace it stopped in.
  const exit = DRIVE_EXIT.INDETERMINATE;
  const probe = {
    code: exit,
    state: "INDETERMINATE",
    failure: "read" as const,
    reason: "cannot read PR #7 (too-costly: HTTP 502)",
  };
  const ledger =
    (generation: number, actor: (ws: string) => string) => (ws: string) =>
      stop(exit, generation, {
        events: [
          {
            at: currentIso(),
            round: generation,
            kind: "stop",
            cause: String(exit),
          },
        ],
        driver: {
          ...stoppedLedger(7, exit).driver,
          probe,
          actor: actor(ws),
          clone: `clone-a@${hostLabel()}`,
        },
      });

  it("launches the retry in the stopped tree, once for its head", async () => {
    const own = fixture(
      { mergeable: "MERGEABLE" },
      ledger(3, (ws) => `wt-${worktreePathKey(ws)}`),
    );
    writeFileSync(
      join(own.w.dir, "drive-stderr"),
      `drive.ts: status probe stopped: ${JSON.stringify(probe)}\n`,
    );
    const record = await redrive(own.w, exit);
    const kept = readRecord(record, dispatchState(own.w));
    expect(kept?.workspace?.path).toBe(own.ws);
    expect(kept?.redrive).toMatchObject({
      change: `head ${HEAD_SHA}, stopped ${exit}`,
      mechanicalStop: "probe-read",
      tree: { actor: `wt-${worktreePathKey(own.ws)}`, here: true },
    });
    closeCurrent();
  }, 180_000);

  it("tells a person when no open workspace holds the stopped tree", async () => {
    const gone = fixture(
      { mergeable: "MERGEABLE" },
      ledger(3, () => "wt-0123456789abcdef"),
    );
    const r = await tick(gone.w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(r.repos[0]?.actions[0]?.notice?.text).toContain(
      "which no open workspace on this host holds",
    );
  }, 180_000);
});
