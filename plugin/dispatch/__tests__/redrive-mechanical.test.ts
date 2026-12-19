/**
 * dispatch --apply: a drive that stopped on a cause its own next step
 * settles, a stall (`14`) or CI still red with its repair passes spent
 * (`21`), is re-armed once per head commit, on any account; a person is told
 * once a re-drive leaves the same stop at the same head, and a head that
 * moves is a new attempt. A stall that left work in its tree is re-driven in
 * that tree, never in a fresh one.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { DRIVE_EXIT } from "../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { readRecord } from "../lib/launches.ts";
import { HEAD_SHA, ledgerComment, openPr } from "./fixtures.ts";
import { dispatchState, driveRuns } from "./launch-fixtures.ts";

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
  for (const [exit, kind, words] of [
    [14, "stall", "stalled"],
    [21, "ci-repair", "CI still failing with its repair passes spent"],
    [
      DRIVE_EXIT.CHECK_RUNS_UNREADABLE,
      "check-runs",
      "its head's check-runs listing could not be read whole",
    ],
  ] as const) {
    it(`re-arms a stop ${exit} once per head, then tells a person, saying when the pull request conflicts`, async () => {
      const { w } = fixture({ mergeable: "CONFLICTING" }, () =>
        stop(exit, 3, {
          events: [
            {
              at: new Date().toISOString(),
              round: 3,
              kind: "stop",
              cause: String(exit),
              leftWork: false,
              ...(kind === "check-runs" ? { listingPages: 14 } : {}),
            },
          ],
        }),
      );
      const record = await redrive(w, exit);
      expect(readRecord(record, dispatchState(w))?.redrive).toEqual({
        cause: `stopped ${exit}, ${words}${kind === "check-runs" ? " after 14 page(s)" : ""}`,
        change: `head ${HEAD_SHA}, stopped ${exit}`,
        mechanicalStop: kind,
      });
      w.setComments(7, [
        ledgerComment(
          701,
          stop(exit, 4, {
            events: [
              {
                at: new Date().toISOString(),
                round: 4,
                kind: "stop",
                cause: String(exit),
                leftWork: false,
              },
            ],
          }),
        ),
      ]);

      const second = await tick(w);
      expect(launches(second)).toEqual([]);
      expect(notified(second)).toEqual([["PR #7", "needs-person", "sent"]]);
      const text = second.repos[0]?.actions[0]?.notice?.text ?? "";
      expect(text).toContain(
        `launch record ${record} already re-drove it for this change and ended ${exit}: only a person settles it until its head moves`,
      );
      expect(text).toContain("also conflicts with its base");
      if (kind === "check-runs")
        expect(text).toContain("a systematic read failure");

      // A new head is a new attempt.
      w.setPrs("open", [
        openPr(7, HEAD, { headRefOid: MOVED, mergeable: "MERGEABLE" }),
      ]);
      const again = await redrive(w, exit);
      expect(readRecord(again, dispatchState(w))?.redrive?.change).toBe(
        `head ${MOVED}, stopped ${exit}`,
      );
      expect(driveRuns(w)).toHaveLength(2);
    }, 180_000);
  }
});
