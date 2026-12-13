/** Which owed releases' tracker items are closed, and what a failed read of them leaves. */
import { expect, it } from "bun:test";
import type { IssueFact } from "../../skills/do-item/scripts/lib/tracker/fleet-facts.ts";
import {
  closedReleaseItems,
  reportedClosedReads,
} from "../lib/release-closed.ts";
import type { RepoReport } from "../lib/types.ts";

const fact = (id: string, stateType: string) =>
  ({ id, stateType }) as IssueFact;

it("reads done, canceled and duplicate items as closed, and an item the tracker does not return as open", async () => {
  const read = closedReleaseItems(() => ({
    issuesByKeys: async () =>
      new Map([
        ["#1", fact("#1", "completed")],
        ["#2", fact("#2", "canceled")],
        ["#3", fact("#3", "duplicate")],
        ["#4", fact("#4", "started")],
      ]),
  }));
  const closed = await read(["#1", "#2", "#3", "#4", "#5"]);
  expect(closed.ok && [...closed.value]).toEqual(["#1", "#2", "#3"]);
});

it("reports a failed read as the tracker's record and retires nothing", async () => {
  const report: Pick<RepoReport, "records"> = { records: [] };
  const read = reportedClosedReads(
    closedReleaseItems(() => {
      throw new Error("the tracker did not open");
    }),
    report,
    "example/repo",
  );
  const closed = await read(["#1"]);
  expect(closed.ok && closed.value.size).toBe(0);
  expect(report.records).toEqual([
    {
      record: "tracker",
      source: "example/repo release items",
      ok: false,
      detail:
        "Keeping the release items' previous reading: the release items did not read: the tracker did not open",
    },
  ]);
});
