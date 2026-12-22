/**
 * Takeover-ledger persistence, backward compatibility, truncation, and seeding
 * for `DriveState.summaryAnswers` (`lib/state/summary-answer-model.ts`).
 */
import { describe, expect, it } from "bun:test";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  cutSummaryAnswersToFit,
  OLDER_SUMMARY_ANSWERS_CUT,
  SUMMARY_ANSWERS_CUT,
  type SummaryAnswerHistory,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/summary-answer-model.ts";

const ACTOR_A = "wt-aaaaaaaaaaaaaaaa";
const H1 = "1111111111111111111111111111111111111111";
const H2 = "2222222222222222222222222222222222222222";
const H3 = "3333333333333333333333333333333333333333";
const FP = "c773d9fdb7974e6d";
const FP2 = "d884e0aec8085f7e";

function driveState(over: Partial<DriveState> = {}): DriveState {
  return {
    ...freshState(999),
    rounds: 3,
    phase: "pass",
    lastCountedHead: H2,
    verifiedSha: H2,
    readyMarkedRound: 1,
    ...over,
  };
}

function makeLedger(s: DriveState, over: Partial<Ledger> = {}): Ledger {
  return {
    ...ledgerFromState(s, {
      generation: 4,
      driver: {
        actor: ACTOR_A,
        clone: "clone-a",
        heartbeat: "2026-10-01T11:00:00.000Z",
        state: "running",
      },
      narrative: [],
      claims: [],
    }),
    ...over,
  };
}

describe("summaryAnswers takeover ledger persistence", () => {
  it("round-trips summaryAnswers through render, parse, and seed into a fresh clone", () => {
    const history: SummaryAnswerHistory = {
      [FP]: [
        { head: H1, verified: true },
        { head: H2, verified: false },
      ],
    };
    const rendered = renderLedger(
      makeLedger(driveState({ summaryAnswers: history })),
    );
    expect("body" in rendered).toBe(true);
    if (!("body" in rendered)) return;

    const parsed = parseLedger(rendered.body);
    expect(parsed?.kind).toBe("ledger");
    if (parsed?.kind !== "ledger") return;

    const seeded = seedFromLedger(freshState(999), parsed.ledger);
    expect("state" in seeded).toBe(true);
    if (!("state" in seeded)) return;
    expect(seeded.state.summaryAnswers).toEqual(history);
    expect(seeded.state.summaryAnswersLost).toBeUndefined();
  });

  it("rejects malformed summaryAnswers in a ledger payload", () => {
    const rendered = renderLedger(
      makeLedger(
        driveState({
          summaryAnswers: { [FP]: [{ head: H1, verified: true }] },
        }),
      ),
    );
    expect("body" in rendered).toBe(true);
    if (!("body" in rendered)) return;
    const tampered = rendered.body.replace(
      `"head":"${H1}"`,
      '"head":"not-a-sha"',
    );
    expect(parseLedger(tampered)?.kind).toBe("malformed");
  });

  it("keeps clone-local history on an older ledger without summaryAnswers or cut marker", () => {
    const localHistory: SummaryAnswerHistory = {
      [FP]: [{ head: H1, verified: true }],
    };
    const local = driveState({ summaryAnswers: localHistory });
    const olderLedger = makeLedger(driveState());
    delete olderLedger.summaryAnswers;

    const seeded = seedFromLedger(local, olderLedger);
    expect("state" in seeded).toBe(true);
    if (!("state" in seeded)) return;
    expect(seeded.state.summaryAnswers).toEqual(localHistory);
    expect(seeded.state.summaryAnswersLost).toBeUndefined();
  });

  it("drops abandoned local history when a ledger without summaryAnswers rewinds rounds", () => {
    const local = driveState({
      rounds: 5,
      summaryAnswers: { [FP]: [{ head: H1, verified: true }] },
    });
    const rewoundLedger = makeLedger(driveState({ rounds: 2 }));
    delete rewoundLedger.summaryAnswers;

    const seeded = seedFromLedger(local, rewoundLedger);
    expect("state" in seeded).toBe(true);
    if (!("state" in seeded)) return;
    expect(seeded.state.summaryAnswers).toBeUndefined();
    expect(seeded.state.summaryAnswersLost).toBeUndefined();
  });

  it("trims unverified entries before verified heads and propagates summaryAnswersLost on cut ledgers", () => {
    const history: SummaryAnswerHistory = {
      [FP]: [
        { head: H1, verified: false },
        { head: H2, verified: true },
        { head: H3, verified: true },
      ],
      [FP2]: [{ head: H1, verified: true }],
    };
    const base = makeLedger(driveState({ summaryAnswers: history }));
    const measure = (l: Ledger) => {
      const body = JSON.stringify(l);
      return { body, bytes: Buffer.byteLength(body, "utf8") };
    };
    const onlyVerifiedBytes = measure({
      ...base,
      summaryAnswers: {
        [FP]: [
          { head: H2, verified: true },
          { head: H3, verified: true },
        ],
        [FP2]: [{ head: H1, verified: true }],
      },
      cut: [OLDER_SUMMARY_ANSWERS_CUT],
    }).bytes;

    const trimmed = cutSummaryAnswersToFit(base, onlyVerifiedBytes, measure);
    expect("body" in trimmed).toBe(true);
    expect(trimmed.ledger.cut).toContain(OLDER_SUMMARY_ANSWERS_CUT);
    expect(trimmed.ledger.summaryAnswers).toEqual({
      [FP]: [
        { head: H2, verified: true },
        { head: H3, verified: true },
      ],
      [FP2]: [{ head: H1, verified: true }],
    });

    const seededPartial = seedFromLedger(freshState(999), trimmed.ledger);
    expect("state" in seededPartial).toBe(true);
    if (!("state" in seededPartial)) return;
    expect(seededPartial.state.summaryAnswersLost).toBe(true);
    expect(seededPartial.state.summaryAnswers).toEqual(
      trimmed.ledger.summaryAnswers,
    );

    // Re-rendering a state with summaryAnswersLost preserves the cut marker.
    const rerendered = renderLedger(makeLedger(seededPartial.state));
    expect("body" in rerendered).toBe(true);
    if (!("body" in rerendered)) return;
    expect(rerendered.ledger.cut).toContain(OLDER_SUMMARY_ANSWERS_CUT);

    // A full cut marks SUMMARY_ANSWERS_CUT and seeds summaryAnswersLost: true.
    const fullyCut = cutSummaryAnswersToFit(base, 1, measure);
    expect(fullyCut.ledger.cut).toContain(SUMMARY_ANSWERS_CUT);
    expect(fullyCut.ledger.summaryAnswers).toBeUndefined();
    const seededFullCut = seedFromLedger(freshState(999), fullyCut.ledger);
    expect("state" in seededFullCut).toBe(true);
    if (!("state" in seededFullCut)) return;
    expect(seededFullCut.state.summaryAnswersLost).toBe(true);
  });
});
