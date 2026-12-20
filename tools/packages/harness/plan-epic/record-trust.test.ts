import { describe, expect, it } from "bun:test";
import {
  claimMarkerBody,
  claimOutcomeBody,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import {
  markerLine,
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
