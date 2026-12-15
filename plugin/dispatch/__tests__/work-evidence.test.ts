/**
 * A piece of work's rounds and its time (`work-rounds.ts`,
 * `work-intervals.ts`): a round nobody observed is a gap and not a zero, a
 * failing build and a conflict on one round are both kept, and a stretch no
 * tick observed is unknown and not a stall.
 */
import { describe, expect, it } from "bun:test";
import type { RoundRecord } from "../../skills/drive-pr/scripts/lib/state/round-records.ts";
import type { WorkInterval } from "../lib/line-evidence-contract.ts";
import { foldIntervals, MAX_INTERVALS } from "../lib/work-intervals.ts";
import { driveRounds, lineRounds, MAX_ROUNDS } from "../lib/work-rounds.ts";

const at = (minute: number) =>
  `2026-11-03T${String(10 + Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00.000Z`;

const gate = (
  round: number,
  fields: Partial<RoundRecord> = {},
): RoundRecord => ({
  round,
  head: "a".repeat(40),
  at: at(round),
  newComments: 1,
  unresolved: 2,
  buildFailed: false,
  conflict: false,
  gaps: {},
  seenComment: 11,
  ...fields,
});

describe("a drive's rounds on the line", () => {
  it("keeps a failing build and a conflict on one round apart", () => {
    const { rounds } = lineRounds({
      drive: {
        round: 1,
        records: [gate(1, { buildFailed: true, conflict: true })],
        lostThrough: 0,
      },
      samples: [],
      before: [],
    });
    expect(rounds).toEqual([
      expect.objectContaining({ buildFailed: true, conflict: true, gaps: [] }),
    ]);
  });

  it("gives an unobserved round and an unobserved fact a gap, through JSON", () => {
    const { rounds, roundsOmitted } = lineRounds({
      drive: {
        round: 4,
        records: [
          gate(1),
          gate(4, {
            newComments: null,
            buildFailed: null,
            gaps: { newComments: "no-earlier-round", buildFailed: "unsettled" },
          }),
        ],
        lostThrough: 0,
      },
      samples: [{ round: 3, threads: 5, at: at(3) }],
      before: [],
    });
    expect(roundsOmitted).toBe(0);
    const read = JSON.parse(JSON.stringify(rounds)) as typeof rounds;
    expect(read.map((r) => r.round)).toEqual([1, 2, 3, 4]);
    expect(read[1]).toEqual({
      round: 2,
      head: null,
      at: null,
      newComments: null,
      unresolved: null,
      buildFailed: null,
      conflict: null,
      gaps: [{ field: "round", reason: "no record of this round was kept" }],
    });
    // The dispatcher's own sample knows the threads alone.
    expect(read[2]).toMatchObject({
      unresolved: 5,
      newComments: null,
      buildFailed: null,
      conflict: null,
    });
    expect(read[2]?.gaps.map((g) => g.field)).toEqual([
      "head",
      "newComments",
      "buildFailed",
      "conflict",
    ]);
    expect(read[3]?.gaps).toEqual([
      {
        field: "newComments",
        reason: "the round before kept no record to tell new comments from old",
      },
      { field: "buildFailed", reason: "the checks had no verdict yet" },
    ]);
  });

  it("tells a round whose record was lost from one that kept none", () => {
    const { rounds } = lineRounds({
      drive: driveRounds({
        round: 4,
        roundRecords: [gate(3)],
        roundRecordsLost: 1,
        cut: ["the older round records"],
      }),
      samples: [],
      before: [],
    });
    const lost =
      "the drive's record of this round did not read, or was cut for size";
    expect(rounds.map((r) => r.gaps[0]?.reason)).toEqual([
      lost,
      lost,
      undefined,
      "no record of this round was kept",
    ]);
  });

  it("keeps rounds the ledger dropped, and no round of another history", () => {
    const { rounds } = lineRounds({
      drive: { round: 2, records: [gate(1), gate(2)], lostThrough: 0 },
      samples: [],
      before: [],
    });
    const next = lineRounds({
      drive: { round: 3, records: [gate(3)], lostThrough: 0 },
      samples: [],
      before: rounds,
    });
    expect(next.rounds.map((r) => r.unresolved)).toEqual([2, 2, 2]);
    const reset = lineRounds({
      drive: { round: 1, records: [], lostThrough: 0 },
      samples: [],
      before: next.rounds,
    });
    expect(reset.rounds.map((r) => r.unresolved)).toEqual([null]);
  });

  it("lists a bounded number of rounds and says how many it left out", () => {
    const { rounds, roundsOmitted } = lineRounds({
      drive: { round: MAX_ROUNDS + 3, records: [], lostThrough: 0 },
      samples: [],
      before: [],
    });
    expect([rounds.length, rounds[0]?.round, roundsOmitted]).toEqual([
      MAX_ROUNDS,
      4,
      3,
    ]);
    expect(lineRounds({ samples: [], before: [] }).rounds).toEqual([]);
  });
});

describe("a piece of work's time", () => {
  const BOUND = 10 * 60_000;
  const seen = (
    ...ticks: Array<[WorkInterval["kind"], number]>
  ): { intervals: WorkInterval[]; intervalsOmitted: boolean } =>
    ticks.reduce<
      | {
          intervals: WorkInterval[];
          intervalsOmitted: boolean;
          observedAt: string;
        }
      | undefined
    >(
      (before, [kind, minute]) => ({
        ...foldIntervals(before, kind, at(minute), BOUND),
        observedAt: at(minute),
      }),
      undefined,
    ) ?? { intervals: [], intervalsOmitted: false };

  it("extends what it was doing and turns where a tick saw it change", () => {
    expect(
      seen(["active", 0], ["active", 5], ["ci", 10], ["waiting", 15]).intervals,
    ).toEqual([
      { kind: "active", from: at(0), to: at(10) },
      { kind: "ci", from: at(10), to: at(15) },
      { kind: "waiting", from: at(15), to: null },
    ]);
  });

  it("calls the time no tick observed unknown, whatever was seen around it", () => {
    for (const kind of ["active", "stalled"] as const)
      expect(seen([kind, 0], [kind, 5], [kind, 45]).intervals).toEqual([
        { kind, from: at(0), to: at(5) },
        { kind: "unknown", from: at(5), to: at(45) },
        { kind, from: at(45), to: null },
      ]);
  });

  it("leaves a newer history alone when a tick writes out of turn", () => {
    expect(seen(["active", 10], ["ci", 5]).intervals).toEqual([
      { kind: "active", from: at(10), to: null },
    ]);
  });

  it("keeps a bounded list and says that older time is missing", () => {
    const ticks = Array.from(
      { length: MAX_INTERVALS + 2 },
      (_, i): [WorkInterval["kind"], number] => [
        i % 2 === 0 ? "active" : "ci",
        i,
      ],
    );
    const { intervals, intervalsOmitted } = seen(...ticks);
    expect([intervals.length, intervalsOmitted]).toEqual([MAX_INTERVALS, true]);
    expect(intervals.at(-1)?.to).toBeNull();
  });
});
