/**
 * The lease window a running ledger's driver gets: minutes when its ledger
 * declares a beat, the long window otherwise, and never the window a live
 * lock's missing progress reads as WEDGED after.
 */
import { describe, expect, it } from "bun:test";
import {
  LEDGER_BEAT_SECONDS,
  LEDGER_TAKEOVER_BEATS,
} from "../../../plugin/shared/liveness.ts";
import { stallThresholdMs } from "../../../packages/harness/src/skills/drive-pr/lib/doctor.ts";
import { beatWindowMs } from "../../../packages/harness/src/skills/drive-pr/lib/ledger-window.ts";

const MINUTE = 60_000;

describe("the lease window of a beating driver", () => {
  it("is a few beats, short enough for a takeover within ten minutes of the last one", () => {
    const window = beatWindowMs(LEDGER_BEAT_SECONDS);
    expect(window).toBe(LEDGER_BEAT_SECONDS * LEDGER_TAKEOVER_BEATS * 1000);
    expect(window).toBe(9 * MINUTE);
  });

  it("is the long window for a driver that declares no beat, or declares none that reads", () => {
    for (const beatSeconds of [undefined, null, 0, -180, 1.5, "180", NaN]) {
      expect(beatWindowMs(beatSeconds)).toBe(240 * MINUTE);
    }
  });

  it("is never shorter than this release's beat allows, nor longer than the long window", () => {
    expect(beatWindowMs(1)).toBe(beatWindowMs(LEDGER_BEAT_SECONDS));
    expect(beatWindowMs(Number.MAX_SAFE_INTEGER)).toBe(240 * MINUTE);
  });
});

describe("the WEDGED threshold", () => {
  it("keeps its own value, apart from the beating driver's lease window", () => {
    expect(stallThresholdMs()).toBe(240 * MINUTE);
    expect(stallThresholdMs()).toBeGreaterThan(
      beatWindowMs(LEDGER_BEAT_SECONDS),
    );
  });
});
