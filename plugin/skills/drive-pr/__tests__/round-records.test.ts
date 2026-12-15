/**
 * The drive's round records (`lib/state/round-records.ts`): what a gate's
 * reading becomes in the state, how it travels in the ledger across clones,
 * and that a fact nobody observed is a gap rather than a zero.
 */
import { describe, expect, it } from "bun:test";
import { parseRoundInput } from "../scripts/lib/state/churn-facts.ts";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../scripts/lib/state/ledger.ts";
import {
  ROUND_RECORDS_WINDOW,
  type RoundObservation,
  type RoundRecord,
  withRoundRecord,
} from "../scripts/lib/state/round-records.ts";
import {
  type DriveState,
  freshState,
  isUsableState,
} from "../scripts/lib/state/schema.ts";
import {
  openThreadFacts,
  roundObservation,
} from "../scripts/lib/status/round-observation.ts";
import { emptyReport } from "../scripts/lib/status/status-report.ts";

const SHA = "a91d4f7c05444444444444444444444444444444";
const AT = "2026-10-01T11:00:00.000Z";

function seen(over: Partial<RoundObservation> = {}): RoundObservation {
  return {
    head: SHA,
    comments: [],
    unresolved: 0,
    buildFailed: false,
    conflict: false,
    gaps: {},
    ...over,
  };
}

/** The records of rounds 1.. whose gates read these observations, in order. */
const recorded = (...observations: RoundObservation[]): RoundRecord[] =>
  observations.reduce<RoundRecord[]>(
    (records, observed, i) => withRoundRecord(records, i + 1, observed, AT),
    [],
  );

const thread = (
  threadId: string,
  ids: (number | null)[],
  commentsTruncated = false,
) => ({
  threadId,
  commentsTruncated,
  comments: ids.map((id) => ({
    author: "reviewer",
    body: "A finding.",
    url: `https://forge.example/acme/app/pull/7${id === null ? "" : `#discussion_r${id}`}`,
  })),
});

describe("a gate's reading of a round", () => {
  it("gives every fact the gate did not settle a gap, never zero", () => {
    expect(roundObservation({ ...emptyReport(), apiHead: SHA })).toEqual({
      head: SHA,
      comments: null,
      unresolved: null,
      buildFailed: null,
      conflict: null,
      gaps: {
        newComments: "not-read",
        unresolved: "not-read",
        buildFailed: "not-read",
        conflict: "not-read",
      },
    });
    const pending = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      ci: "pending: tests",
      mergeable: "UNKNOWN",
    });
    expect([pending.buildFailed, pending.conflict]).toEqual([null, null]);
    expect(pending.gaps).toMatchObject({
      buildFailed: "unsettled",
      conflict: "unsettled",
    });
    // A hold's sentinel is not the repository's own checks failing.
    expect(
      roundObservation({ ...emptyReport(), ci: "held: gate" }).buildFailed,
    ).toBeNull();
  });

  it("keeps a failing check and a conflict apart when both hold", () => {
    const both = roundObservation({
      ...emptyReport(),
      apiHead: SHA,
      threadsOpen: 2,
      ci: "failing: tests",
      mergeable: "CONFLICTING",
      ...openThreadFacts([thread("T1", [11, 12]), thread("T2", [13])]),
    });
    expect(both).toEqual({
      head: SHA,
      comments: [11, 12, 13],
      unresolved: 2,
      buildFailed: true,
      conflict: true,
      gaps: {},
    });
  });

  it("does not count comments it cannot all see, or cannot identify", () => {
    const facts = (threads: ReturnType<typeof thread>[]) =>
      roundObservation({ ...emptyReport(), ...openThreadFacts(threads) });
    const long = facts([thread("T1", [11]), thread("T2", [12], true)]);
    expect([long.comments, long.gaps.newComments]).toEqual([null, "truncated"]);
    const unnumbered = facts([thread("T1", [11, null])]);
    expect([unnumbered.comments, unnumbered.gaps.newComments]).toEqual([
      null,
      "not-read",
    ]);
  });
});

describe("a round's record", () => {
  it("counts the comments above every id an earlier gate saw", () => {
    const records = recorded(
      seen({ comments: [11, 12], unresolved: 2 }),
      // 12 is still open, 14 and 15 came since.
      seen({ comments: [12, 14, 15], unresolved: 3 }),
      seen({ comments: [], unresolved: 0 }),
      seen({ comments: [15, 16], unresolved: 2 }),
    );
    expect(records.map((r) => r.newComments)).toEqual([2, 2, 0, 1]);
    expect(records.map((r) => r.unresolved)).toEqual([2, 3, 0, 2]);
  });

  it("keeps the first observation of a round", () => {
    const first = recorded(seen({ comments: [11], unresolved: 1 }));
    expect(withRoundRecord(first, 1, seen({ unresolved: 0 }), AT)).toEqual(
      first,
    );
  });

  it("cannot tell new comments from old after a round that left no mark", () => {
    const skipped = withRoundRecord(
      recorded(seen({ comments: [11] })),
      3,
      seen({ comments: [12] }),
      AT,
    );
    expect(skipped.map((r) => r.round)).toEqual([1, 3]);
    expect(skipped[1]).toMatchObject({
      newComments: null,
      gaps: { newComments: "no-earlier-round" },
    });
    const unread = recorded(
      seen({ comments: null, gaps: { newComments: "truncated" } }),
      seen({ comments: [12] }),
      seen({ comments: [12, 13] }),
    );
    expect(unread.map((r) => r.newComments)).toEqual([null, null, 1]);
    expect(unread.map((r) => r.gaps.newComments)).toEqual([
      "truncated",
      "no-earlier-round",
      undefined,
    ]);
  });

  it("keeps a bounded number of rounds", () => {
    const many = recorded(
      ...Array.from({ length: ROUND_RECORDS_WINDOW + 4 }, () => seen()),
    );
    expect(many).toHaveLength(ROUND_RECORDS_WINDOW);
    expect(many[0]?.round).toBe(5);
  });

  it("is refused from the command line unless each fact is given or explained", () => {
    const parse = (evidence: unknown) =>
      parseRoundInput(JSON.stringify({ paths: [], evidence }));
    expect(parse(seen())).toMatchObject({ evidence: seen() });
    expect(parse(undefined)).not.toHaveProperty("problem");
    for (const bad of [
      { ...seen(), unresolved: null },
      { ...seen(), gaps: { conflict: "not-read" } },
      { ...seen(), comments: ["11"] },
      { ...seen(), head: "" },
      [],
    ])
      expect(parse(bad)).toHaveProperty("problem");
  });
});

describe("the round records on the drive ledger", () => {
  const records = recorded(
    seen({ comments: [11], unresolved: 1, buildFailed: true, conflict: true }),
    seen({
      comments: null,
      unresolved: 1,
      conflict: null,
      gaps: { newComments: "truncated", conflict: "unsettled" },
    }),
  );
  const state = (over: Partial<DriveState> = {}): DriveState => ({
    ...freshState(999),
    rounds: 2,
    phase: "pass",
    lastCountedHead: SHA,
    roundRecords: records,
    ...over,
  });
  const ledger = (from: DriveState): Ledger =>
    ledgerFromState(from, {
      generation: 4,
      driver: {
        actor: "wt-aaaaaaaaaaaaaaaa",
        clone: "clone-a",
        heartbeat: AT,
        state: "running",
      },
      narrative: [],
      claims: [],
    });
  const published = (from: Ledger, limit?: number): Ledger => {
    const rendered = renderLedger(from, limit);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    if (parsed?.kind !== "ledger") throw new Error(JSON.stringify(parsed));
    return parsed.ledger;
  };
  const resumed = (local: DriveState, from: Ledger): DriveState => {
    const seeded = seedFromLedger(local, from);
    if ("error" in seeded) throw new Error(seeded.error);
    return seeded.state;
  };

  it("resumes in another clone with every gap intact", () => {
    const read = published(ledger(state()));
    expect(read.roundRecords).toEqual(records);
    expect(resumed(freshState(999), read).roundRecords).toEqual(records);
  });

  it("reads a ledger written without them as it always did", () => {
    const { roundRecords: _none, ...before } = state();
    const read = published(ledger(before as DriveState));
    expect(read).not.toHaveProperty("roundRecords");
    // This clone's own history stays, unless the ledger went back behind it.
    expect(resumed(state(), read).roundRecords).toEqual(records);
    expect(resumed(state(), { ...read, round: 1 }).roundRecords).toEqual([]);
  });

  it("leaves a malformed history out and reads the rest", () => {
    for (const bad of [
      "two",
      [{ ...records[0], newComments: -1 }],
      [{ ...records[0], newComments: null }],
      [records[1], records[0]],
      [{ ...records[0], round: 9 }],
    ]) {
      const read = published({
        ...ledger(state()),
        roundRecords: bad as RoundRecord[],
      });
      expect(read).not.toHaveProperty("roundRecords");
      expect(read.round).toBe(2);
    }
    expect(isUsableState(state(), 999)).toBe(true);
  });

  it("gives way first when the comment is too long, and says so", () => {
    const many = ledger(
      state({
        rounds: ROUND_RECORDS_WINDOW,
        roundRecords: recorded(
          ...Array.from({ length: ROUND_RECORDS_WINDOW }, () => seen()),
        ),
      }),
    );
    const whole = renderLedger(many);
    if ("error" in whole) throw new Error(whole.error);
    const read = published(many, Buffer.byteLength(whole.body) - 1);
    expect(read.roundRecords?.map((r) => r.round)).toEqual([18, 19, 20]);
    expect(read.cut).toEqual(["the older round records"]);
  });
});
