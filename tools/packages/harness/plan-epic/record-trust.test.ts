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
import type { CommentFact } from "../../../../plugin/shared/tracker/port.ts";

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

/** A comment the tracker verified as written by a repository writer or the planner's credential. */
const verified = (body: string, createdAt: string = at): CommentFact => ({
  body,
  createdAt,
  trusted: true,
});

/** A comment the tracker verified as written by someone who is not a repository writer. */
const nonWriter = (
  body: string,
  association: string,
  createdAt: string = at,
): CommentFact => ({
  body,
  createdAt,
  trusted: false,
  association,
});

/** A comment whose author's authority could not be verified. */
const unverifiable = (body: string, createdAt: string = at): CommentFact => ({
  body,
  createdAt,
  trusted: false,
  unverifiedAuthority: true,
});

const standing = (digest: string) =>
  markerLine({ token: "t", issue: "X-1", digest, to: { backlog: true } });

describe("a claim is ended only by a comment the planner can vouch for", () => {
  it("stays live when an untrusted commenter posts a released outcome", () => {
    expect(claimStatus([verified(claim), nonWriter(released, "NONE")])).toBe(
      "live",
    );
    expect(liveClaim([verified(claim), nonWriter(released, "NONE")])).toBe(
      true,
    );
  });
  it("stays live when a relationship label backs an outcome without verified write permission", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(
        claimStatus([verified(claim), nonWriter(unresolved, association)]),
      ).toBe("live");
      expect(
        claimStatus([verified(claim), nonWriter(released, association)]),
      ).toBe("live");
    }
  });
  it("is over when a verified comment releases or leaves it unresolved", () => {
    expect(claimStatus([verified(claim), verified(released)])).toBe("none");
    expect(claimStatus([verified(claim), verified(unresolved)])).toBe("none");
  });
  it("ignores a verified non-writer's claim marker, even with a trusted association label", () => {
    expect(claimStatus([nonWriter(claim, "NONE")])).toBe("none");
    expect(claimStatus([nonWriter(claim, "GUEST")])).toBe("none");
    expect(claimStatus([nonWriter(claim, "MEMBER")])).toBe("none");
    expect(claimStatus([nonWriter(claim, "OWNER")])).toBe("none");
  });
  it("returns indeterminate when a claim-shaped comment's authorship cannot be verified", () => {
    expect(claimStatus([unverifiable(claim)])).toBe("indeterminate");
    expect(liveClaim([unverifiable(claim)])).toBe(false);
    expect(
      claimStatus([unverifiable(claim), nonWriter(unresolved, "MEMBER")]),
    ).toBe("indeterminate");
    expect(claimStatus([{ body: claim, createdAt: at, trusted: false }])).toBe(
      "none",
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
      [verified(retracted, later), verified(record, earlier)],
      "t",
    );
    expect(recordStands(markers, "d1")).toBe(false);
    expect(recordState(markers)).toEqual({ kind: "retracted" });
  });
  it("picks the newest recorded destination when comments come newest first", () => {
    const first = markerLine({ token: "t", destination: "ENG-1" });
    const second = markerLine({ token: "t", destination: "ENG-2" });
    const markers = movesMarkers(
      [verified(second, later), verified(first, earlier)],
      "t",
    );
    expect(recordedDestination(markers)).toBe("ENG-2");
  });
  it("ignores a move marker whose author is only a repository reader", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    const destination = markerLine({ token: "t", destination: "ENG-1" });
    const markers = movesMarkers(
      [verified(record, earlier), nonWriter(retracted, "OWNER", later)],
      "t",
    );
    expect(recordState(markers)).toEqual({ kind: "standing", digest: "d1" });
    expect(recordStands(markers, "d1")).toBe(true);
    expect(
      destinationState(
        movesMarkers([nonWriter(destination, "MEMBER", earlier)], "t"),
      ),
    ).toEqual({ kind: "none" });
    expect(movesMarkers([unverifiable(record, earlier)], "t")).toEqual([]);
  });
  it("compares timestamps as instants across timezone offsets", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    // 10:30Z is later than 11:00+01:00 (10:00Z), even though lexicographically smaller.
    const markers = movesMarkers(
      [
        verified(retracted, "2026-12-09T10:30:00Z"),
        verified(record, "2026-12-09T11:00:00+01:00"),
      ],
      "t",
    );
    expect(recordState(markers)).toEqual({ kind: "retracted" });
    expect(recordStands(markers, "d1")).toBe(false);
  });
  it("ignores payload `at` fields and malformed timestamps", () => {
    const spoofed = `<!-- plan-epic:move {"token":"t","destination":"ENG-1","at":"2099-01-01T00:00:00Z"} -->`;
    expect(movesMarkers([verified(spoofed)], "t")).toEqual([]);
    const unparseable = movesMarkers(
      [
        verified(standing("d1"), "not-a-timestamp"),
        verified(markerLine({ token: "t", retracted: true }), later),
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
        bad.map((body) => verified(body, earlier)),
        "t",
      ),
    ).toEqual([]);
  });
  it("reports equal-time conflicts as ambiguous instead of choosing by listing order", () => {
    const record = standing("d1");
    const retracted = markerLine({ token: "t", retracted: true });
    const tiedRecord = movesMarkers(
      [verified(record, earlier), verified(retracted, earlier)],
      "t",
    );
    const tiedRecordReversed = movesMarkers(
      [verified(retracted, earlier), verified(record, earlier)],
      "t",
    );
    expect(recordState(tiedRecord).kind).toBe("ambiguous");
    expect(recordState(tiedRecordReversed).kind).toBe("ambiguous");
    expect(recordStands(tiedRecord, "d1")).toBe(false);

    const first = markerLine({ token: "t", destination: "ENG-1" });
    const second = markerLine({ token: "t", destination: "ENG-2" });
    const tiedDest = movesMarkers(
      [verified(first, earlier), verified(second, earlier)],
      "t",
    );
    expect(destinationState(tiedDest).kind).toBe("ambiguous");
    expect(recordedDestination(tiedDest)).toBeNull();

    const sameDest = movesMarkers(
      [verified(first, earlier), verified(first, earlier)],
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
