/**
 * The structural-churn brake's resumable subset on the drive ledger
 * (`lib/state/ledger-churn.ts`): bounded `roundPaths` and `churnAckRound`
 * persistence, parse validation, oldest-first size cutting, and the
 * incomplete-evidence marker that makes the brake fail closed after a cut.
 */
import { describe, expect, it } from "bun:test";
import { structuralChurn } from "../../../packages/harness/src/skills/drive-pr/lib/state/churn.ts";
import {
  type Ledger,
  ledgerFromState,
  parseLedger,
  renderLedger,
  seedFromLedger,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/ledger.ts";
import { structuralEscalationArmed } from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";
import {
  type DriveState,
  freshState,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/schema.ts";

const ACTOR_A = "wt-aaaaaaaaaaaaaaaa";
const SHA = "a91d4f7c05444444444444444444444444444444";

function driveState(): DriveState {
  return {
    ...freshState(999),
    rounds: 3,
    phase: "pass",
    lastCountedHead: SHA,
    verifiedSha: SHA,
    readyMarkedRound: 1,
  };
}

function ledger(over: Partial<Ledger> = {}): Ledger {
  return {
    ...ledgerFromState(driveState(), {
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

describe("ledger structural-churn evidence", () => {
  it("persists and restores bounded roundPaths and churnAckRound across clones", () => {
    const blob = (n: number) => `${String(n).padStart(2, "0")}`.repeat(20);
    const manyRounds = Array.from({ length: 15 }, (_, i) => ({
      round: i + 1,
      paths: ["src/a.ts"],
      severe: false,
      blobs: { "src/a.ts": blob(i + 1) },
    }));
    const source: DriveState = {
      ...driveState(),
      rounds: manyRounds.length,
      roundPaths: manyRounds,
      churnAckRound: 10,
    };
    const built = ledgerFromState(source, {
      generation: 5,
      driver: {
        actor: ACTOR_A,
        clone: "clone-a",
        heartbeat: "2026-10-01T11:00:00.000Z",
        state: "running",
      },
      narrative: [],
      claims: [],
    });
    expect(built.roundPaths).toHaveLength(12);
    expect(built.roundPaths?.[0]?.round).toBe(4);
    expect(built.olderRoundPaths?.map((e) => e.round)).toEqual([1, 2, 3]);
    expect(built.churnAckRound).toBe(10);

    const rendered = renderLedger(built);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    expect(parsed?.kind).toBe("ledger");
    if (parsed?.kind !== "ledger") return;
    expect(parsed.ledger.roundPaths).toEqual(built.roundPaths);
    expect(parsed.ledger.olderRoundPaths).toEqual(built.olderRoundPaths);
    expect(parsed.ledger.churnAckRound).toBe(10);

    // Fresh clone takeover gets the bounded observations so a continuing
    // streak still trips the brake on the next round.
    const freshSeeded = seedFromLedger(freshState(999), parsed.ledger);
    if ("error" in freshSeeded) throw new Error(freshSeeded.error);
    expect(freshSeeded.state.roundPaths).toEqual(manyRounds);
    expect(freshSeeded.state.churnAckRound).toBe(10);
    expect(structuralChurn(freshSeeded.state, { rounds: 4 })?.rounds).toEqual([
      12, 13, 14, 15,
    ]);

    // Older clone adopts a newer churnAckRound answered on another clone
    // rather than re-parking on consumed evidence.
    const answered = ledgerFromState(
      { ...source, churnAckRound: manyRounds.length },
      {
        generation: 6,
        driver: {
          actor: ACTOR_A,
          clone: "clone-a",
          heartbeat: "2026-10-01T11:05:00.000Z",
          state: "running",
        },
        narrative: [],
        claims: [],
      },
    );
    const staleLocal: DriveState = {
      ...freshState(999),
      rounds: 12,
      roundPaths: manyRounds.slice(0, 12),
      churnAckRound: 8,
    };
    const updated = seedFromLedger(staleLocal, answered);
    if ("error" in updated) throw new Error(updated.error);
    expect(updated.state.churnAckRound).toBe(manyRounds.length);
    expect(structuralChurn(updated.state, { rounds: 4 })).toBeNull();
  });

  it("rejects malformed churn evidence or out-of-range churnAckRound on parse", () => {
    const blob = "b".repeat(40);
    const rendered = renderLedger(
      ledger({
        round: 3,
        roundPaths: [
          {
            round: 1,
            paths: ["src/a.ts"],
            severe: false,
            blobs: { "src/a.ts": blob },
          },
        ],
        churnAckRound: 2,
      }),
    );
    if ("error" in rendered) throw new Error(rendered.error);
    expect(parseLedger(rendered.body)?.kind).toBe("ledger");
    expect(
      parseLedger(
        rendered.body.replace('"churnAckRound":2', '"churnAckRound":9'),
      )?.kind,
    ).toBe("malformed");
    expect(parseLedger(rendered.body.replace(blob, "not-a-sha"))?.kind).toBe(
      "malformed",
    );
  });

  it("trims roundPaths oldest-first under the size limit without dropping churnAckRound", () => {
    const entries = [1, 2, 3].map((round) => ({
      round,
      paths: [`src/${"p".repeat(120)}-${round}.ts`],
      severe: false,
      blobs: { [`src/${"p".repeat(120)}-${round}.ts`]: SHA },
    }));
    const l = ledger({
      round: 3,
      roundPaths: entries,
      churnAckRound: 2,
      narrative: [],
    });
    const full = renderLedger(l, 10_000_000);
    if ("error" in full) throw new Error(full.error);
    const fullBytes = Buffer.byteLength(full.body);
    const cut = renderLedger(l, fullBytes - 200);
    if ("error" in cut) throw new Error(cut.error);
    expect(cut.ledger.churnAckRound).toBe(2);
    expect(cut.ledger.cutEscalationRound).toBeUndefined();
    expect(cut.ledger.roundPaths?.length ?? 0).toBeLessThan(entries.length);
    expect(
      cut.ledger.cut.some(
        (c) => c === "the older round paths" || c === "the round paths",
      ),
    ).toBe(true);
  });

  it("marks churn evidence lost when the size cut drops unacknowledged rounds and keeps that marker on re-render", () => {
    const blob = (n: number) => `${String(n).padStart(2, "0")}`.repeat(20);
    const entries = [1, 2, 3, 4].map((round) => ({
      round,
      paths: [`src/${"p".repeat(120)}-${round}.ts`],
      severe: false,
      blobs: { [`src/${"p".repeat(120)}-${round}.ts`]: blob(round) },
    }));
    const full = renderLedger(
      ledger({ round: 4, roundPaths: entries, narrative: [] }),
      10_000_000,
    );
    if ("error" in full) throw new Error(full.error);
    const cut = renderLedger(
      ledger({ round: 4, roundPaths: entries, narrative: [] }),
      Buffer.byteLength(full.body) - 200,
    );
    if ("error" in cut) throw new Error(cut.error);
    const parsed = parseLedger(cut.body);
    if (parsed?.kind !== "ledger") throw new Error("expected ledger");

    const seeded = seedFromLedger(freshState(999), parsed.ledger);
    if ("error" in seeded) throw new Error(seeded.error);
    expect(seeded.state.churnEvidenceLost).toBe(true);

    // Re-rendering under a generous limit keeps the loss marker so a later
    // clone still sees that unacknowledged churn evidence was dropped.
    const next = renderLedger(
      ledgerFromState(seeded.state, {
        generation: 5,
        driver: {
          actor: ACTOR_A,
          clone: "clone-b",
          heartbeat: "2026-10-01T11:10:00.000Z",
          state: "running",
        },
        narrative: [],
        claims: [],
      }),
    );
    if ("error" in next) throw new Error(next.error);
    expect(next.ledger.cut).toContain("the older round paths");

    // A later ledger that acknowledges the current round clears the loss flag.
    const acked = seedFromLedger(
      seeded.state,
      ledger({
        round: 4,
        roundPaths: entries.slice(-2),
        churnAckRound: 4,
        cut: ["the older round paths"],
      }),
    );
    if ("error" in acked) throw new Error(acked.error);
    expect(acked.state.churnEvidenceLost).toBeUndefined();

    // Dropping only already-acknowledged rounds does not mark evidence lost.
    const onlyAckCut = seedFromLedger(
      freshState(999),
      ledger({
        round: 4,
        roundPaths: entries.slice(2),
        churnAckRound: 2,
        cut: ["the older round paths"],
      }),
    );
    if ("error" in onlyAckCut) throw new Error(onlyAckCut.error);
    expect(onlyAckCut.state.churnEvidenceLost).toBeUndefined();
  });

  it("keeps unacknowledged escalation entries beyond the churn window", () => {
    const entries = Array.from({ length: 14 }, (_, i) => ({
      round: i + 1,
      paths: ["src/a.ts"],
      severe: false,
      blobs: { "src/a.ts": "c".repeat(40) },
    }));
    const source: DriveState = {
      ...driveState(),
      rounds: 14,
      roundPaths: entries,
      lastEscalatedRound: 8,
      churnAckRound: 9,
    };
    const built = ledgerFromState(source, {
      generation: 5,
      driver: {
        actor: ACTOR_A,
        clone: "clone-a",
        heartbeat: "2026-10-01T11:00:00.000Z",
        state: "running",
      },
      narrative: [],
      claims: [],
    });
    expect(built.roundPaths?.map((e) => e.round)).toEqual(
      entries.slice(-12).map((e) => e.round),
    );
    expect(built.olderRoundPaths?.map((e) => e.round)).toEqual(
      entries.slice(0, -12).map((e) => e.round),
    );
    const rendered = renderLedger(built);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    expect(parsed?.kind).toBe("ledger");
    if (parsed?.kind !== "ledger") throw new Error("expected ledger");
    // Fresh clone retains all 14 entries and stays armed.
    const freshSeeded = seedFromLedger(freshState(999), parsed.ledger);
    if ("error" in freshSeeded) throw new Error(freshSeeded.error);
    expect(freshSeeded.state.roundPaths.map((e) => e.round)).toEqual(
      entries.map((e) => e.round),
    );
    expect(structuralEscalationArmed(freshSeeded.state)).toBe(true);

    // Returning clone with 13 rounds and local lastEscalatedRound: 8 reconciles
    // the imported history against the acknowledgment it retains rather than
    // rejecting rounds 1 and 2 as unusable.
    const returningAck8: DriveState = {
      ...freshState(999),
      rounds: 13,
      lastEscalatedRound: 8,
      roundPaths: entries.slice(8, 13),
    };
    const seededAck8 = seedFromLedger(returningAck8, parsed.ledger);
    if ("error" in seededAck8) throw new Error(seededAck8.error);
    expect(seededAck8.state.lastEscalatedRound).toBe(8);
    expect(seededAck8.state.roundPaths.map((e) => e.round)).toEqual(
      entries.slice(2).map((e) => e.round),
    );
    expect(structuralEscalationArmed(seededAck8.state)).toBe(true);

    // Returning clone with an earlier acknowledgment keeps entries past it.
    const returningAck1: DriveState = {
      ...freshState(999),
      rounds: 13,
      lastEscalatedRound: 1,
      roundPaths: entries.slice(1, 13),
    };
    const seededAck1 = seedFromLedger(returningAck1, parsed.ledger);
    if ("error" in seededAck1) throw new Error(seededAck1.error);
    expect(seededAck1.state.lastEscalatedRound).toBe(1);
    expect(seededAck1.state.roundPaths.map((e) => e.round)).toEqual(
      entries.slice(1).map((e) => e.round),
    );

    // Returning clone receiving a ledger cut that dropped only already-
    // acknowledged round 1 does not falsely mark churnEvidenceLost when its
    // local lastEscalatedRound prunes round 2 outside the churn window.
    const onlyAckCut = seedFromLedger(
      returningAck8,
      ledger({
        round: 14,
        olderRoundPaths: entries.slice(1, 2),
        roundPaths: entries.slice(2),
        churnAckRound: 1,
        cut: ["the older round paths"],
      }),
    );
    if ("error" in onlyAckCut) throw new Error(onlyAckCut.error);
    expect(onlyAckCut.state.churnEvidenceLost).toBeUndefined();
    expect(onlyAckCut.state.roundPaths.map((e) => e.round)).toEqual(
      entries.slice(2).map((e) => e.round),
    );
  });

  it("keeps roundPaths within the 12-entry bound and rejects malformed olderRoundPaths", () => {
    const entries = Array.from({ length: 14 }, (_, i) => ({
      round: i + 1,
      paths: ["src/a.ts"],
      severe: false,
      blobs: { "src/a.ts": "d".repeat(40) },
    }));
    const source: DriveState = {
      ...driveState(),
      rounds: 14,
      roundPaths: entries,
    };
    const built = ledgerFromState(source, {
      generation: 5,
      driver: {
        actor: ACTOR_A,
        clone: "clone-a",
        heartbeat: "2026-10-01T11:00:00.000Z",
        state: "running",
      },
      narrative: [],
      claims: [],
    });
    expect(built.ledgerVersion).toBe(2);
    expect(built.roundPaths).toHaveLength(12);
    expect(built.olderRoundPaths?.map((e) => e.round)).toEqual([1, 2]);

    const rendered = renderLedger(built);
    if ("error" in rendered) throw new Error(rendered.error);
    // An existing main reader that ignores unknown keys and caps roundPaths at
    // 12 parses this version-2 ledger cleanly.
    const mainView = rendered.body.replace(
      `"olderRoundPaths":${JSON.stringify(entries.slice(0, 2))},`,
      "",
    );
    expect(parseLedger(mainView)?.kind).toBe("ledger");

    // Overlapping or out-of-order olderRoundPaths are refused as malformed.
    expect(
      parseLedger(
        rendered.body.replace(
          `"olderRoundPaths":${JSON.stringify(entries.slice(0, 2))}`,
          `"olderRoundPaths":${JSON.stringify(entries.slice(1, 3))}`,
        ),
      )?.kind,
    ).toBe("malformed");
    expect(
      parseLedger(
        rendered.body.replace(
          `"olderRoundPaths":${JSON.stringify(entries.slice(0, 2))}`,
          `"olderRoundPaths":${JSON.stringify([entries[1], entries[0]])}`,
        ),
      )?.kind,
    ).toBe("malformed");
    // olderRoundPaths without roundPaths is refused as malformed.
    expect(
      parseLedger(
        rendered.body.replace(
          `"roundPaths":${JSON.stringify(entries.slice(2))},`,
          "",
        ),
      )?.kind,
    ).toBe("malformed");

    // Size cutting trims olderRoundPaths oldest-first before touching roundPaths.
    const longEntries = Array.from({ length: 14 }, (_, i) => ({
      round: i + 1,
      paths: [`src/${"p".repeat(120)}-${i + 1}.ts`],
      severe: false,
      blobs: { [`src/${"p".repeat(120)}-${i + 1}.ts`]: SHA },
    }));
    const wide = ledger({
      round: 14,
      olderRoundPaths: longEntries.slice(0, 2),
      roundPaths: longEntries.slice(2),
      narrative: [],
    });
    const fullWide = renderLedger(wide, 10_000_000);
    if ("error" in fullWide) throw new Error(fullWide.error);
    const trimmedOne = renderLedger(
      wide,
      Buffer.byteLength(fullWide.body) - 100,
    );
    if ("error" in trimmedOne) throw new Error(trimmedOne.error);
    expect(trimmedOne.ledger.olderRoundPaths?.map((e) => e.round)).toEqual([2]);
    expect(trimmedOne.ledger.roundPaths).toHaveLength(12);
    const trimmedAllOlder = renderLedger(
      wide,
      Buffer.byteLength(fullWide.body) - 350,
    );
    if ("error" in trimmedAllOlder) throw new Error(trimmedAllOlder.error);
    expect(trimmedAllOlder.ledger.olderRoundPaths).toBeUndefined();
    expect(trimmedAllOlder.ledger.roundPaths).toHaveLength(12);
  });

  it("carries a cut recurrence until structural escalation is acknowledged", () => {
    const shared = `src/${"p".repeat(240)}.ts`;
    const entries = Array.from({ length: 14 }, (_, i) => ({
      round: i + 1,
      paths: [i < 2 ? shared : `src/unique-${i}.ts`],
    }));
    const full = ledger({
      round: 14,
      olderRoundPaths: entries.slice(0, 2),
      roundPaths: entries.slice(2),
      churnAckRound: 10,
    });
    const uncut = renderLedger(full);
    if ("error" in uncut) throw new Error(uncut.error);
    const boundary = renderLedger(full, Buffer.byteLength(uncut.body) - 50);
    if ("error" in boundary) throw new Error(boundary.error);
    expect(boundary.ledger.olderRoundPaths).toEqual(entries.slice(1, 2));
    expect(boundary.ledger.cutEscalationRound).toBe(2);
    const withoutPair = renderLedger({
      ...full,
      olderRoundPaths: [],
      cut: ["the older round paths"],
    });
    if ("error" in withoutPair) throw new Error(withoutPair.error);
    const cut = renderLedger(full, Buffer.byteLength(withoutPair.body) + 150);
    if ("error" in cut) throw new Error(cut.error);
    const parsed = parseLedger(cut.body);
    if (parsed?.kind !== "ledger") throw new Error("expected ledger");
    expect(parsed.ledger.cutEscalationRound).toBe(2);
    for (const invalid of [1, 2.5, 15]) {
      const bad = cut.body.replace(
        '"cutEscalationRound":2',
        `"cutEscalationRound":${invalid}`,
      );
      expect(parseLedger(bad)?.kind).toBe("malformed");
    }
    expect(parsed.ledger.olderRoundPaths).toBeUndefined();
    expect(parsed.ledger.roundPaths).toEqual(entries.slice(2));

    const takeOver = (local: DriveState, incoming: Ledger) => {
      const result = seedFromLedger(local, incoming);
      if ("error" in result) throw new Error(result.error);
      return result.state;
    };
    const seeded = takeOver(freshState(999), parsed.ledger);
    expect(seeded.churnAckRound).toBe(10);
    expect(seeded.churnEvidenceLost).toBeUndefined();
    expect(structuralEscalationArmed(seeded)).toBe(true);
    expect(
      structuralEscalationArmed(
        takeOver({ ...seeded, lastEscalatedRound: 1 }, parsed.ledger),
      ),
    ).toBe(true);
    expect(
      structuralEscalationArmed(
        takeOver({ ...seeded, lastEscalatedRound: 2 }, parsed.ledger),
      ),
    ).toBe(false);

    const rerendered = renderLedger(
      ledgerFromState(seeded, {
        generation: 5,
        driver: full.driver,
        narrative: [],
        claims: [],
      }),
    );
    if ("error" in rerendered) throw new Error(rerendered.error);
    const next = parseLedger(rerendered.body);
    if (next?.kind !== "ledger") throw new Error("expected ledger");
    expect(
      structuralEscalationArmed(takeOver(freshState(999), next.ledger)),
    ).toBe(true);
  });

  it("writes an empty roundPaths array so it is distinct from a legacy ledger", () => {
    const built = ledgerFromState(
      { ...driveState(), roundPaths: [] },
      {
        generation: 5,
        driver: {
          actor: ACTOR_A,
          clone: "clone-a",
          heartbeat: "2026-10-01T11:00:00.000Z",
          state: "running",
        },
        narrative: [],
        claims: [],
      },
    );
    expect(built.roundPaths).toEqual([]);
    const rendered = renderLedger(built);
    if ("error" in rendered) throw new Error(rendered.error);
    const parsed = parseLedger(rendered.body);
    if (parsed?.kind !== "ledger") throw new Error("expected ledger");
    expect(parsed.ledger.roundPaths).toEqual([]);
  });
});
