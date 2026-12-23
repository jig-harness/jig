import { describe, expect, it } from "bun:test";
import {
  claimMarkerBody,
  claimOutcomeBody,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import {
  markerLine,
  movesMarkers,
  recordedDestination,
  recordStands,
} from "../../../../packages/harness/src/skills/plan-epic/lib/move-record.ts";
import { liveClaim } from "../../../../packages/harness/src/skills/plan-epic/lib/start-evidence.ts";

const at = "2026-12-09T10:00:00.000Z";
const claim = claimMarkerBody({
  attempt: "a1",
  session: "s",
  branch: "b",
  claimant: "me",
  at,
});
const released = claimOutcomeBody({ attempt: "a1", outcome: "released", at });

describe("a claim is ended only by a comment the planner can vouch for", () => {
  it("stays live when an untrusted commenter posts a released outcome", () => {
    expect(
      liveClaim([
        { body: claim, self: true },
        { body: released, authorAssociation: "NONE" },
      ]),
    ).toBe(true);
  });
  it("is over when a trusted author or the credential released it", () => {
    expect(
      liveClaim([
        { body: claim },
        { body: released, authorAssociation: "OWNER" },
      ]),
    ).toBe(false);
    expect(liveClaim([{ body: claim }, { body: released, self: true }])).toBe(
      false,
    );
  });
  it("does not let an untrusted claim marker hold the child", () => {
    expect(liveClaim([{ body: claim, authorAssociation: "NONE" }])).toBe(false);
  });
});

describe("a move reads its markers by their comment time, not listing order", () => {
  const earlier = "2026-12-09T10:00:00.000Z";
  const later = "2026-12-09T11:00:00.000Z";
  it("keeps a withdrawn record withdrawn when comments come newest first", () => {
    const record = markerLine({ token: "t", issue: "X-1", digest: "d1" });
    const retracted = markerLine({ token: "t", retracted: true });
    const markers = movesMarkers(
      [
        { body: retracted, self: true, createdAt: later },
        { body: record, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(recordStands(markers, "d1")).toBe(false);
  });
  it("picks the newest recorded destination when comments come newest first", () => {
    const first = markerLine({ token: "t", destination: "ENG-1" });
    const second = markerLine({ token: "t", destination: "ENG-2" });
    const markers = movesMarkers(
      [
        { body: second, self: true, createdAt: later },
        { body: first, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(recordedDestination(markers)).toBe("ENG-2");
  });
});

describe("a standing record is of the approval being executed", () => {
  const rec = (digest: string) => ({ token: "t", issue: "X-1", digest });
  it("stands for its own digest only", () => {
    expect(recordStands([rec("d1")], "d1")).toBe(true);
    expect(recordStands([rec("d1")], "d2")).toBe(false);
    expect(recordStands([rec("d1")])).toBe(true);
    expect(markerLine({ token: "t" })).toContain("plan-epic:move");
  });
});
