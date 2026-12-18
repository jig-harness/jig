/**
 * dispatch --apply: the stop kinds a re-drive keeps for a person, and the
 * tree a stall is re-driven in.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { worktreePathKey } from "../../skills/drive-pr/scripts/lib/state/actor.ts";
import { hostLabel } from "../../skills/drive-pr/scripts/lib/state/ledger-mirror.ts";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readEnded, readRecord } from "../lib/launches.ts";
import { HEAD_SHA, ledgerComment, openPr, stoppedLedger } from "./fixtures.ts";
import { dispatchState } from "./launch-fixtures.ts";

import {
  HEAD,
  MOVED,
  closeCurrent,
  stop,
  fixture,
  tick,
  launches,
  notified,
  redrive,
} from "./redrive-mechanical-fixtures.ts";

afterEach(closeCurrent);

describe("jig dispatch --apply re-drives a stall and a spent CI-repair budget", () => {
  it("re-drives a failed status read once per head, retaining the forge failure", async () => {
    const exit = DRIVE_EXIT.INDETERMINATE;
    const probe = {
      code: exit,
      state: "INDETERMINATE",
      failure: "read" as const,
      reason: "cannot read PR #7 (too-costly: HTTP 502)",
    };
    const ledger = (generation: number) =>
      stop(exit, generation, {
        driver: { ...stoppedLedger(7, exit).driver, probe },
        events: [
          {
            at: new Date().toISOString(),
            round: generation,
            kind: "stop",
            cause: String(exit),
            leftWork: false,
          },
        ],
      });
    const { w } = fixture({ mergeable: "CONFLICTING" }, () => ledger(3));
    writeFileSync(
      join(w.dir, "drive-stderr"),
      `drive.ts: status probe stopped: ${JSON.stringify(probe)}\n`,
    );
    const record = await redrive(w, exit);
    expect(readEnded(record, dispatchState(w))).toMatchObject({
      record: {
        redrive: {
          change: `head ${HEAD_SHA}, stopped ${exit}`,
          mechanicalStop: "probe-read",
        },
      },
      state: {
        kind: "ended",
        exit: { context: expect.stringContaining(probe.reason) },
      },
    });

    w.setComments(7, [ledgerComment(701, ledger(4))]);
    const second = await tick(w);
    expect(launches(second)).toEqual([]);
    expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
    const notice = second.repos[0]?.actions[0]?.notice?.text;
    expect(notice).toContain("a systematic read failure");
    expect(notice).toContain(probe.reason);

    w.setPrs("open", [openPr(7, HEAD, { headRefOid: MOVED })]);
    const again = await redrive(w, exit);
    expect(readRecord(again, dispatchState(w))?.redrive?.change).toBe(
      `head ${MOVED}, stopped ${exit}`,
    );
  }, 180_000);

  it("keeps a generic exit 1 a person's", async () => {
    const { w } = fixture({ mergeable: "MERGEABLE" }, () => stop(1, 3));
    const r = await tick(w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
  }, 90_000);

  it("re-drives a stall that left work only in the tree it stalled in", async () => {
    const leftWork = (actor: (ws: string) => string) => (ws: string) =>
      stop(14, 3, {
        events: [
          {
            at: new Date().toISOString(),
            round: 3,
            kind: "stop",
            cause: "14",
            leftWork: true,
          },
        ],
        driver: {
          ...stoppedLedger(7, 14).driver,
          actor: actor(ws),
          clone: `clone-a@${hostLabel()}`,
        },
      });

    // The workspace is the stalled tree: the re-drive runs in it.
    const own = fixture(
      { mergeable: "MERGEABLE" },
      leftWork((ws) => `wt-${worktreePathKey(ws)}`),
    );
    const record = await redrive(own.w, 14);
    expect(readRecord(record, dispatchState(own.w))?.workspace?.path).toBe(
      own.ws,
    );
    closeCurrent();

    // No open workspace holds the stalled tree: a person recovers the work.
    const gone = fixture(
      { mergeable: "MERGEABLE" },
      leftWork(() => "wt-0123456789abcdef"),
    );
    const r = await tick(gone.w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(r.repos[0]?.actions[0]?.notice?.text).toContain(
      "which no open workspace on this host holds",
    );
  }, 180_000);

  it("reports the final CI read failure without retrying it", async () => {
    const exit = DRIVE_EXIT.INDETERMINATE;
    const reason = "drive-status.ts final read: fixture failed";
    const { w } = fixture({ mergeable: "MERGEABLE" }, () =>
      stop(exit, 3, {
        driver: {
          ...stoppedLedger(7, exit).driver,
          probe: {
            code: exit,
            state: "FINAL_CI_FAILURE",
            failure: "read",
            reason,
          },
        },
      }),
    );
    const r = await tick(w);
    expect(launches(r)).toEqual([]);
    expect(notified(r)).toEqual([["PR #7", "needs-person", "sent"]]);
    expect(r.repos[0]?.actions[0]?.notice?.text).toContain(reason);
  }, 180_000);
});
