/**
 * dispatch: a running ledger read by the beat it declares and by what this
 * host shows of its driver, and what a person's rearm request does beside it.
 */
import { describe, expect, it } from "bun:test";
import { isoFromMs } from "../../shared/time.ts";
import type { Ledger } from "../../skills/drive-pr/scripts/lib/state/ledger.ts";
import { classifyRearm } from "../lib/rearm-binding.ts";
import { rearmStopOf } from "../lib/sources/ledger-helpers.ts";
import { classifyLedger } from "../lib/sources/ledgers.ts";
import {
  type DriverPresence,
  withPresence,
} from "../lib/sources/silent-driver.ts";
import { stoppedLedger } from "./fixtures.ts";

const NOW = Date.parse("2026-10-31T12:00:00.000Z");
const WINDOW = 240 * 60_000;

function running(
  minutesAgo: number,
  driver: Partial<Ledger["driver"]> = { beatSeconds: 180 },
): Ledger {
  const ledger = stoppedLedger(7, undefined);
  ledger.driver = {
    ...ledger.driver,
    state: "running",
    heartbeat: isoFromMs(NOW - minutesAgo * 60_000),
    ...driver,
  };
  return ledger;
}

const GONE: DriverPresence = { gone: true, why: "its pid no longer runs" };
const ALIVE: DriverPresence = {
  gone: false,
  alive: true,
  why: "its driver still holds the lock",
};
const UNKNOWN: DriverPresence = {
  gone: false,
  why: "its clone is not on this host",
};

const read = (ledger: Ledger, presence: DriverPresence | null = null) =>
  withPresence(classifyLedger(ledger, NOW, WINDOW), presence, ledger, NOW);

describe("a running ledger's class", () => {
  it("goes silent after a few missed beats where the ledger declares them, and after the long window otherwise", () => {
    expect(read(running(8)).class).toBe("driven");
    expect(read(running(10)).class).toBe("silent");
    expect(read(running(10, {})).class).toBe("driven");
    expect(read(running(241, {})).class).toBe("silent");
  });

  it("is silent at once where this host shows the driver gone, however fresh its heartbeat", () => {
    expect(read(running(0), GONE)).toEqual({
      class: "silent",
      why: expect.stringContaining("this host shows its driver's run ended"),
    });
  });

  it("stays driven past the short window while this host shows the driver alive, up to the long one", () => {
    expect(read(running(30), ALIVE).class).toBe("driven");
    expect(read(running(241), ALIVE).class).toBe("silent");
    expect(read(running(30), UNKNOWN).class).toBe("silent");
  });

  it("says why a driver that ended kept its locks", () => {
    const kept = running(10, { retained: "a pass may still act" });
    expect(read(kept)).toEqual({
      class: "driven",
      why: expect.stringContaining(
        "its driver ended and kept its locks: a pass may still act",
      ),
    });
  });
});

describe("a rearm request beside a running ledger", () => {
  const stopOf = (ledger: Ledger, presence: DriverPresence) =>
    rearmStopOf(ledger, 701, presence, false, NOW);
  const stop = { comment: 701, generation: running(0).generation };

  it("binds once the driver is shown gone, or its heartbeat has lapsed", () => {
    expect(stopOf(running(0), GONE)).toEqual(stop);
    expect(stopOf(running(10), UNKNOWN)).toEqual(stop);
  });

  it("waits otherwise, naming that the driver may have died and when a takeover becomes possible", () => {
    const waiting = stopOf(running(5), UNKNOWN);
    expect(waiting).toMatchObject({
      ...stop,
      blocked: expect.stringContaining("it may have died"),
    });
    expect(waiting).toMatchObject({
      blocked: expect.stringContaining(isoFromMs(NOW + 4 * 60_000)),
    });
  });

  it("waits while the driver is shown alive, whatever its heartbeat", () => {
    expect(stopOf(running(30), ALIVE)).toEqual({
      ...stop,
      blocked: ALIVE.why,
    });
  });

  it("re-arms a driver shown gone, and leaves one that only lapsed silent, for a takeover", () => {
    const silent = read(running(10), UNKNOWN);
    const request = { rearm: true };
    expect(classifyRearm(silent, request, false, true).class).toBe(
      "re-armable",
    );
    expect(classifyRearm(silent, request, false, false)).toEqual({
      class: "silent",
      why: expect.stringContaining("a person's rearm request asks"),
    });
  });
});
