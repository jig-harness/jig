import { describe, expect, it } from "bun:test";
import {
  claimMarkerBody,
  claimOutcomeBody,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import {
  destinationState,
  markerLine,
  movesMarkers,
  recordedDestination,
  recordStands,
  recordState,
  type TimedMoveMarker,
} from "../../../../packages/harness/src/skills/plan-epic/lib/move-record.ts";
import {
  claimStatus,
  liveClaim,
} from "../../../../packages/harness/src/skills/plan-epic/lib/start-evidence.ts";

const at = "2026-12-09T10:00:00.000Z";
const claim = claimMarkerBody({
  attempt: "a1",
  session: "s",
  branch: "b",
  claimant: "me",
  at,
});
const released = claimOutcomeBody({ attempt: "a1", outcome: "released", at });
const unresolved = claimOutcomeBody({
  attempt: "a1",
  outcome: "unresolved",
  at,
});

const standing = (digest: string) =>
  markerLine({ token: "t", issue: "X-1", digest, to: { backlog: true } });

describe("a claim is ended only by a comment the planner can vouch for", () => {
  it("stays live when an untrusted commenter posts a released outcome", () => {
    expect(
      claimStatus([
        { body: claim, self: true },
        { body: released, authorAssociation: "NONE" },
      ]),
    ).toBe("live");
    expect(
      liveClaim([
        { body: claim, self: true },
        { body: released, authorAssociation: "NONE" },
      ]),
    ).toBe(true);
  });
  it("is over when a trusted author or the credential releases or leaves it unresolved", () => {
    expect(
      claimStatus([
        { body: claim, self: true },
        { body: released, authorAssociation: "OWNER" },
      ]),
    ).toBe("none");
    expect(
      claimStatus([
        { body: claim, self: true },
        { body: released, self: true },
      ]),
    ).toBe("none");
    expect(
      claimStatus([
        { body: claim, self: true },
        { body: unresolved, self: true },
      ]),
    ).toBe("none");
    expect(
      claimStatus([
        { body: claim, authorAssociation: "UNKNOWN" },
        { body: unresolved, authorAssociation: "MEMBER" },
      ]),
    ).toBe("none");
  });
  it("ignores a verified non-writer's claim marker", () => {
    expect(claimStatus([{ body: claim, authorAssociation: "NONE" }])).toBe(
      "none",
    );
    expect(claimStatus([{ body: claim, authorAssociation: "GUEST" }])).toBe(
      "none",
    );
  });
  it("returns indeterminate when a claim-shaped comment's authorship cannot be verified", () => {
    expect(claimStatus([{ body: claim, authorAssociation: "UNKNOWN" }])).toBe(
      "indeterminate",
    );
    expect(claimStatus([{ body: claim }])).toBe("indeterminate");
    expect(liveClaim([{ body: claim, authorAssociation: "UNKNOWN" }])).toBe(
      false,
    );
  });
});

describe("a move reads its markers by their comment time, not listing order", () => {
  const earlier = "2026-12-09T10:00:00.000Z";
  const later = "2026-12-09T11:00:00.000Z";
  it("keeps a withdrawn record withdrawn when comments come newest first", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    const markers = movesMarkers(
      [
        { body: retracted, self: true, createdAt: later },
        { body: record, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(recordStands(markers, "d1")).toBe(false);
    expect(recordState(markers)).toEqual({ kind: "retracted" });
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
  it("compares timestamps as instants across timezone offsets", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    // 10:30Z is later than 11:00+01:00 (10:00Z), even though lexicographically smaller.
    const markers = movesMarkers(
      [
        { body: retracted, self: true, createdAt: "2026-12-09T10:30:00Z" },
        { body: record, self: true, createdAt: "2026-12-09T11:00:00+01:00" },
      ],
      "t",
    );
    expect(recordState(markers)).toEqual({ kind: "retracted" });
    expect(recordStands(markers, "d1")).toBe(false);
  });
  it("ignores payload `at` fields and malformed timestamps", () => {
    const spoofed = `<!-- plan-epic:move {"token":"t","destination":"ENG-1","at":"2099-01-01T00:00:00Z"} -->`;
    const markers = movesMarkers([{ body: spoofed, self: true }], "t");
    expect(markers).toEqual([]);
    const unparseable = movesMarkers(
      [
        { body: standing("d1"), self: true, createdAt: "not-a-timestamp" },
        {
          body: markerLine({ token: "t", retracted: true }),
          self: true,
          createdAt: later,
        },
      ],
      "t",
    );
    expect(recordState(unparseable).kind).toBe("ambiguous");
  });
  it("rejects malformed, token-only and conflicting-variant markers", () => {
    const bad = [
      '<!-- plan-epic:move {"token":"t"} -->',
      '<!-- plan-epic:move {"token":"t","issue":"X-1","digest":"d1"} -->',
      '<!-- plan-epic:move {"token":"t","destination":"ENG-1","retracted":true} -->',
      '<!-- plan-epic:move {"token":"t","destination":123} -->',
    ];
    expect(
      movesMarkers(
        bad.map((body) => ({ body, self: true, createdAt: earlier })),
        "t",
      ),
    ).toEqual([]);
  });
  it("reports equal-time conflicts as ambiguous instead of choosing by listing order", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    const tiedRecord = movesMarkers(
      [
        { body: record, self: true, createdAt: earlier },
        { body: retracted, self: true, createdAt: earlier },
      ],
      "t",
    );
    const tiedRecordReversed = movesMarkers(
      [
        { body: retracted, self: true, createdAt: earlier },
        { body: record, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(recordState(tiedRecord).kind).toBe("ambiguous");
    expect(recordState(tiedRecordReversed).kind).toBe("ambiguous");
    expect(recordStands(tiedRecord, "d1")).toBe(false);

    const first = markerLine({ token: "t", destination: "ENG-1" });
    const second = markerLine({ token: "t", destination: "ENG-2" });
    const tiedDest = movesMarkers(
      [
        { body: first, self: true, createdAt: earlier },
        { body: second, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(destinationState(tiedDest).kind).toBe("ambiguous");
    expect(recordedDestination(tiedDest)).toBeNull();

    const sameDest = movesMarkers(
      [
        { body: first, self: true, createdAt: earlier },
        { body: first, self: true, createdAt: earlier },
      ],
      "t",
    );
    expect(destinationState(sameDest)).toEqual({
      kind: "destination",
      destination: "ENG-1",
    });
  });
});

describe("a standing record is of the approval being executed", () => {
  const rec = (digest: string): TimedMoveMarker => ({
    marker: { token: "t", issue: "X-1", digest, to: { backlog: true } },
    atMs: 1,
  });
  it("stands for its own digest only", () => {
    expect(recordStands([rec("d1")], "d1")).toBe(true);
    expect(recordStands([rec("d1")], "d2")).toBe(false);
    expect(recordStands([rec("d1")])).toBe(true);
    expect(standing("d1")).toContain("plan-epic:move");
  });
});
