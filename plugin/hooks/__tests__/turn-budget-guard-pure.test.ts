// The turn-budget guard's pure halves, without the runtime: the checkpoint
// window arithmetic, the record recogniser, the payload read, and what a
// scanned state means. The suites that spawn the hook as the runtime does,
// feeding it transcripts, are in turn-budget-guard.test.ts.
import { expect, test } from "bun:test";
import {
  CHECKPOINT_BYTES,
  CHECKPOINT_WINDOWS,
  checkpointRanges,
  classify,
  CouldNotCheck,
  decide,
  freshState,
  parseCall,
  scan,
  settle,
  STALLED_AFTER,
  UNSUPPORTED_AFTER,
} from "../turn-budget-guard.ts";

test("checkpointRanges: bounded windows from the first byte to the last", () => {
  expect(checkpointRanges(0)).toEqual([[0, 0]]);
  const small = CHECKPOINT_WINDOWS * CHECKPOINT_BYTES;
  expect(checkpointRanges(small)).toEqual([[0, small]]);
  for (const offset of [small + 1, 1_000_003, 64 * 1024 * 1024]) {
    const ranges = checkpointRanges(offset);
    expect(ranges.length).toBe(CHECKPOINT_WINDOWS);
    expect(ranges[0]).toEqual([0, CHECKPOINT_BYTES]);
    expect(ranges.at(-1)).toEqual([offset - CHECKPOINT_BYTES, offset]);
    const read = ranges.reduce((sum, [a, b]) => sum + b - a, 0);
    expect(read).toBe(CHECKPOINT_WINDOWS * CHECKPOINT_BYTES);
    for (const [a, b] of ranges) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(b).toBeLessThanOrEqual(offset);
    }
  }
});

test("scan and decide: the pure halves", () => {
  const encoder = new TextEncoder();
  const empty = scan(encoder.encode("no newline yet"), freshState());
  expect(empty.offset).toBe(0);
  const two = scan(
    encoder.encode(
      '{"type":"assistant","requestId":"a"}\n{"type":"assistant","requestId":"a"}\n{"type":"assistant","requestId":"b"}\n{"type":"assist',
    ),
    freshState(),
  );
  expect(two.count).toBe(2);
  expect(two.records).toBe(3);
  expect(two.offset).toBe(two.offset | 0);
  const t = { budget: 100, margin: 10 };
  expect(decide({ ...freshState(), count: 89 }, t)).toBeUndefined();
  expect(decide({ ...freshState(), count: 90 }, t)).toBe(91);
  expect(decide({ ...freshState(), count: 92, fired: 91 }, t)).toBeUndefined();
  expect(decide({ ...freshState(), count: 95, fired: 91 }, t)).toBe(101);
  expect(
    decide({ ...freshState(), count: 120, fired: 101 }, t),
  ).toBeUndefined();
  const every = { ...t, refire: 4 };
  expect(decide({ ...freshState(), count: 90 }, every)).toBe(91);
  expect(
    decide({ ...freshState(), count: 93, fired: 91 }, every),
  ).toBeUndefined();
  expect(decide({ ...freshState(), count: 94, fired: 91 }, every)).toBe(95);
  // A warning at count zero (a margin as wide as the budget) differs from none.
  expect(
    decide({ ...freshState(), count: 0 }, { budget: 10, margin: 10 }),
  ).toBe(1);
});

test("classify: the recogniser reads structure, never text", () => {
  expect(
    classify('{"type":"assistant","requestId":"r1","message":{}}'),
  ).toEqual({ runtime: "claude-code", id: "r1" });
  expect(classify('{"type":"user","promptSource":"sdk","message":{}}')).toEqual(
    { runtime: "claude-code", id: null },
  );
  expect(
    classify(
      '{"type":"user","toolUseResult":{},"message":{"content":"\\"requestId\\":\\"x\\""}}',
    ),
  ).toBeUndefined();
  // An assistant record without a request id this guard reads is told apart,
  // so a run of them is noticed.
  expect(classify('{"type":"assistant","requestId":""}')).toBe("unrecognised");
  expect(
    classify('{"type":"assistant","message":{"requestId":"nested"}}'),
  ).toBe("unrecognised");
  expect(classify('{"type":"assistant","request_id":"r1"}')).toBe(
    "unrecognised",
  );
  expect(
    classify('{"type":"user","isCompactSummary":true,"message":{}}'),
  ).toBeUndefined();
  expect(classify('{"type":"attachment"}')).toBeUndefined();
  expect(classify('["requestId"]')).toBeUndefined();
  const broken = classify('{"requestId":"r1",');
  expect(
    typeof broken === "object" && broken !== null && "unreadable" in broken,
  ).toBe(true);
});

test("parseCall: the payload's fields, and what is out of scope or unreadable", () => {
  expect(
    parseCall({
      session_id: "s",
      transcript_path: "/t",
      hook_event_name: "PreToolUse",
    }),
  ).toEqual({ transcript: "/t", session: "s", event: "PreToolUse" });
  expect(parseCall({ session_id: "s", transcript_path: "/t" })?.event).toBe(
    "PreToolUse",
  );
  expect(
    parseCall({ session_id: "s", transcript_path: "/t", agent_id: "a1" }),
  ).toBeUndefined();
  for (const payload of [
    null,
    "text",
    { session_id: "s" },
    { session_id: "s", transcript_path: "" },
    { transcript_path: "/t" },
    { session_id: ".", transcript_path: "/t" },
    { session_id: "a/b", transcript_path: "/t" },
  ])
    expect(() => parseCall(payload)).toThrow(CouldNotCheck);
});

test("settle: a warning, a quiet call, or a transcript this guard does not read", () => {
  const t = { budget: 100, margin: 10 };
  const quietState = { ...freshState(), count: 50, records: 60 };
  expect(settle(quietState, t)).toEqual({
    state: quietState,
    warn: false,
    report: undefined,
  });
  const due = { ...quietState, count: 95 };
  expect(settle(due, t)).toEqual({
    state: { ...due, fired: 96 },
    warn: true,
    report: undefined,
  });
  // Lines that were not JSON are reported once, with or without a warning.
  const short = { ...due, unreadable: "Unexpected token", unreported: 2 };
  expect(settle(short, t)).toEqual({
    state: { ...short, unreported: 0, fired: 96 },
    warn: true,
    report: "unreadable",
  });
  expect(settle({ ...short, count: 50 }, t).report).toBe("unreadable");
  const foreign = {
    ...freshState(),
    records: UNSUPPORTED_AFTER,
    unreadable: "Unexpected token",
    unreported: 1,
  };
  const first = settle(foreign, t);
  expect(first).toEqual({
    state: { ...foreign, unreported: 0, warnedUnsupported: true },
    warn: false,
    report: "unsupported",
  });
  expect(settle(first.state, t).report).toBeUndefined();
  // A format change after a count that makes the warning due keeps the
  // warning and carries the notice with it.
  const stalledLate = { ...freshState(), count: 95, stalled: STALLED_AFTER };
  expect(settle(stalledLate, t)).toEqual({
    state: { ...stalledLate, warnedUnsupported: true, fired: 96 },
    warn: true,
    report: "unsupported",
  });
  // A prompt answered with a round-trip is a transcript this guard reads.
  expect(settle({ ...foreign, count: 1 }, t).report).toBe("unreadable");
});
