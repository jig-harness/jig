/** The boundary: evidence and protocol are refused with the field at fault named. */
import { describe, expect, it } from "bun:test";
import { parseEvidence } from "./evidence.ts";
import { DEFAULT_PROTOCOL, digest, parseProtocol } from "./protocol.ts";
import { Line } from "./scenarios.ts";

function valid() {
  const line = new Line(3);
  line.fill(0, 2);
  return line.evidence() as Record<string, unknown> & {
    changes: Record<string, unknown>[];
  };
}
const errorsOf = (raw: unknown) => parseEvidence(raw).errors;

describe("evidence", () => {
  it("accepts a built line and keeps missing apart from null", () => {
    const raw = valid();
    delete raw.changes[0]?.conflicts;
    if (raw.changes[1]) raw.changes[1].first_answer_at = null;
    const { evidence, errors } = parseEvidence(raw);
    expect(errors).toEqual([]);
    expect(evidence?.changes[0]?.conflicts).toBeUndefined();
    expect(evidence?.changes[1]?.conflicts).toEqual([]);
    expect(evidence?.changes[1]?.firstAnswerAt).toBeNull();
    expect(evidence?.changes[1]?.reviewRequestedAt).toBeTypeOf("number");
  });

  it("names the field of a bad instant", () => {
    const raw = valid();
    (raw.changes[1] as Record<string, unknown>).started = "last Tuesday";
    expect(errorsOf(raw)).toEqual([
      "changes[1].started: is not an ISO 8601 instant",
    ]);
  });

  it("refuses a duplicate id", () => {
    const raw = valid();
    (raw.changes[1] as Record<string, unknown>).id = raw.changes[0]?.id;
    expect(errorsOf(raw)[0]).toContain("changes[1].id: duplicate id");
  });

  it("refuses an end before the start, and an open outcome with an end", () => {
    const raw = valid();
    const c = raw.changes[0] as Record<string, unknown>;
    c.ended = "2000-01-01T00:00:00Z";
    expect(errorsOf(raw)).toEqual(["changes[0].ended: is before started"]);
    c.ended = (raw.changes[1] as Record<string, unknown>).ended;
    c.outcome = "open";
    expect(errorsOf(raw)).toEqual([
      "changes[0].ended: must be null while the outcome is open",
    ]);
  });

  it("refuses a change, a conflict or an edit after the cut", () => {
    const raw = valid();
    const c = raw.changes[0] as Record<string, unknown>;
    c.started = "2026-04-01T00:00:00Z";
    c.ended = null;
    c.outcome = "open";
    delete c.review_requested_at;
    delete c.first_answer_at;
    c.conflicts = [{ at: "2026-04-02T00:00:00Z" }];
    c.edits = [
      { path: "a", at: "2026-04-03T00:00:00Z", removed: [], added: [] },
    ];
    expect(errorsOf(raw)).toEqual([
      "changes[0].started: is after the cut: evidence ends there",
      "changes[0].conflicts[0].at: is after the cut: evidence ends there",
      "changes[0].edits[0].at: is after the cut: evidence ends there",
    ]);
  });

  it("names every missing or malformed field at once", () => {
    const errors = errorsOf({
      schema: "other",
      cut: "2026-03-30T00:00:00Z",
      observed: [{ from: "2026-03-30T00:00:00Z", to: "2026-03-01T00:00:00Z" }],
      changes: [{ id: "x", rounds: -1 }],
      decisions: [{ act: "pause" }],
    });
    expect(errors).toContain("schema: must be recurring-rework-evidence/v1");
    expect(errors).toContain("observed[0].to: must be after from");
    expect(errors).toContain("changes[0].workload: must be a non-empty string");
    expect(errors).toContain("decisions[0].act: must be one of stop, resume");
  });
});

describe("protocol", () => {
  it("shows an edited threshold in the digest", () => {
    expect(digest(DEFAULT_PROTOCOL)).toMatch(/^[0-9a-f]{12}$/);
    expect(digest({ ...DEFAULT_PROTOCOL })).toBe(digest(DEFAULT_PROTOCOL));
    expect(digest({ ...DEFAULT_PROTOCOL, worseMargin: 0.3 })).not.toBe(
      digest(DEFAULT_PROTOCOL),
    );
  });

  it("is replaced as a whole: a missing, unknown or malformed field is refused", () => {
    expect(parseProtocol(DEFAULT_PROTOCOL).errors).toEqual([]);
    const { windowDays: _w, ...missing } = DEFAULT_PROTOCOL;
    expect(parseProtocol(missing).errors).toEqual([
      "windowDays: must be a number",
    ]);
    expect(parseProtocol({ ...DEFAULT_PROTOCOL, extra: 1 }).errors).toEqual([
      "extra: not a protocol field",
    ]);
    expect(
      parseProtocol({ ...DEFAULT_PROTOCOL, coverageFloor: 2 }).errors,
    ).toEqual(["coverageFloor: must be a share, 0 to 1"]);
    expect(
      parseProtocol({ ...DEFAULT_PROTOCOL, limits: { lateRounds: 3 } }).errors,
    ).toContain("limits.interventions: must be a number");
  });
});

describe("what a change's lifetime and a protocol allow", () => {
  it("refuses events outside the change, and an answer nobody asked for", () => {
    const raw = valid();
    const c = raw.changes[0] as Record<string, unknown>;
    c.conflicts = [{ at: "2026-03-01T00:00:00Z" }];
    c.review_requested_at = null;
    expect(errorsOf(raw)).toEqual([
      "changes[0].conflicts[0].at: is before started",
      "changes[0].first_answer_at: answers a review that was not requested",
    ]);
    c.conflicts = [{ at: "2026-03-29T00:00:00Z" }];
    c.first_answer_at = null;
    expect(errorsOf(raw)).toEqual([
      "changes[0].conflicts[0].at: is after ended",
    ]);
  });

  it("refuses thresholds that contradict each other", () => {
    const errors = (over: Partial<typeof DEFAULT_PROTOCOL>) =>
      parseProtocol({ ...DEFAULT_PROTOCOL, ...over }).errors;
    expect(errors({ worseMargin: 0, recoveryMargin: 0 })).toEqual([
      "worseMargin: must be more than 0",
      "recoveryMargin: must be under worseMargin",
    ]);
    expect(errors({ recoveryMargin: 0.2 })).toEqual([
      "recoveryMargin: must be under worseMargin",
    ]);
    expect(errors({ minComparable: 0 })).toEqual([
      "minComparable: must be more than 0",
    ]);
    expect(errors({ windowAnchor: "Monday" })).toEqual([
      "windowAnchor: is not an ISO 8601 instant",
    ]);
  });
});
