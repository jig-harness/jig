import { describe, expect, test } from "bun:test";
import { createTimeTrust, startDeadline, waitWithin } from "../clock.ts";
import { createScriptedClock } from "./scripted-clock.ts";

describe("deadline", () => {
  test("the smallest allowance binds the call", () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [9_000, 4_000, 7_000],
    });
    expect(deadline.remainingMs()).toBe(4_000);
  });

  test("elapsed time shortens it and the end is expired", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, { allowancesMs: [1_000] });
    await clock.advance(400);
    expect(deadline.remainingMs()).toBe(600);
    await clock.advance(600);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);
  });

  test("a wall clock stepped backwards cannot extend a live call", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      wallDeadlineMs: clock.wallMs() + 10_000,
    });
    await clock.advance(4_000);
    clock.stepWall(-3_600_000);
    // The wall bound now says an hour more; the elapsed bound still says 6 s.
    expect(deadline.remainingMs()).toBe(6_000);
    await clock.advance(6_000);
    expect(deadline.expired()).toBe(true);
  });

  test("a wall reading that is not a number ends the call instead of lifting its bound", () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      wallDeadlineMs: clock.wallMs() + 10_000,
    });
    clock.stepWall(Number.NaN);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);
  });

  test("a wall clock stepped forwards shortens it", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      wallDeadlineMs: clock.wallMs() + 10_000,
    });
    await clock.advance(1_000);
    clock.stepWall(7_000);
    expect(deadline.remainingMs()).toBe(2_000);
    clock.stepWall(5_000);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);
  });

  test("cancellation ends it at once", () => {
    const clock = createScriptedClock();
    const controller = new AbortController();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      signal: controller.signal,
    });
    expect(deadline.aborted()).toBe(false);
    controller.abort();
    expect(deadline.aborted()).toBe(true);
    expect(deadline.remainingMs()).toBe(0);
    expect(deadline.expired()).toBe(true);
  });

  test("a lifetime that is not a positive number leaves nothing", () => {
    const clock = createScriptedClock();
    expect(startDeadline(clock, { allowancesMs: [Number.NaN] }).expired()).toBe(
      true,
    );
    expect(startDeadline(clock, { allowancesMs: [-5] }).expired()).toBe(true);
  });
});

describe("bounded wait", () => {
  test("waits the whole time when the deadline allows it", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, { allowancesMs: [10_000] });
    const waiting = waitWithin(clock, deadline, 3_000);
    await clock.advance(3_000);
    expect(await waiting).toBe("elapsed");
  });

  test("never sleeps past the deadline", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, { allowancesMs: [2_000] });
    const waiting = waitWithin(clock, deadline, 60_000);
    await clock.advance(2_000);
    expect(await waiting).toBe("deadline");
    expect(clock.pendingSleeps()).toBe(0);
  });

  test("a forward wall step during the wait ends it at the wake", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      wallDeadlineMs: clock.wallMs() + 10_000,
    });
    const waiting = waitWithin(clock, deadline, 5_000);
    clock.stepWall(20_000);
    await clock.advance(5_000);
    expect(await waiting).toBe("deadline");
  });

  test("a forward wall step past the deadline ends the wait on the next bounded wake", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [30_000],
      wallDeadlineMs: clock.wallMs() + 30_000,
    });
    const waiting = waitWithin(clock, deadline, 30_000);
    await clock.advance(1_000);
    clock.stepWall(60_000);
    await clock.advance(1_000);
    expect(await waiting).toBe("deadline");
  });

  test("a backward wall step does not lengthen the wait", async () => {
    const clock = createScriptedClock();
    const deadline = startDeadline(clock, {
      allowancesMs: [2_000],
      wallDeadlineMs: clock.wallMs() + 2_000,
    });
    clock.stepWall(-500_000);
    const waiting = waitWithin(clock, deadline, 60_000);
    await clock.advance(2_000);
    expect(await waiting).toBe("deadline");
  });

  test("cancellation wakes it and leaves no sleep behind", async () => {
    const clock = createScriptedClock();
    const controller = new AbortController();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      signal: controller.signal,
    });
    const waiting = waitWithin(clock, deadline, 5_000);
    expect(clock.pendingSleeps()).toBe(1);
    controller.abort();
    expect(await waiting).toBe("aborted");
    expect(clock.pendingSleeps()).toBe(0);
  });

  test("cancelled before the wait starts, it never sleeps", async () => {
    const clock = createScriptedClock();
    const controller = new AbortController();
    controller.abort();
    const deadline = startDeadline(clock, {
      allowancesMs: [10_000],
      signal: controller.signal,
    });
    expect(await waitWithin(clock, deadline, 5_000)).toBe("aborted");
    expect(clock.pendingSleeps()).toBe(0);
  });
});

describe("time trust", () => {
  const options = { acceptedSkewMs: 250, settleMs: 5_000 };

  test("trusts wall time that moves with elapsed time", async () => {
    const clock = createScriptedClock();
    const trust = createTimeTrust(clock, options);
    await clock.advance(1_000);
    expect(trust.check().ok).toBe(true);
  });

  test("accepts a small skew", async () => {
    const clock = createScriptedClock();
    const trust = createTimeTrust(clock, options);
    await clock.advance(1_000);
    clock.stepWall(200);
    expect(trust.check().ok).toBe(true);
  });

  test("an unexplained forward step is untrusted until it settles", async () => {
    const clock = createScriptedClock();
    const trust = createTimeTrust(clock, options);
    clock.stepWall(60_000);
    const check = trust.check();
    expect(check.ok ? "trusted" : check.failure.code).toBe("time-untrusted");
    await clock.advance(4_000);
    expect(trust.check().ok).toBe(false);
    await clock.advance(2_000);
    expect(trust.check().ok).toBe(true);
  });

  test("an unexplained backward step is untrusted too", async () => {
    const clock = createScriptedClock();
    const trust = createTimeTrust(clock, options);
    await clock.advance(1_000);
    clock.stepWall(-90_000);
    expect(trust.check().ok).toBe(false);
  });

  test("wall time that is not a positive whole number is untrusted", () => {
    const clock = createScriptedClock({ wallMs: 0 });
    expect(createTimeTrust(clock, options).check().ok).toBe(false);
    const fractional = createScriptedClock({ wallMs: 1.5 });
    expect(createTimeTrust(fractional, options).check().ok).toBe(false);
  });

  test("a NaN wall reading fails closed and never becomes the trust baseline", () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = {
      wallMs: () => time.wall,
      monotonicMs: () => time.mono,
      sleep: () => new Promise<"elapsed">(() => undefined),
      sample: () => 0,
    };
    const trust = createTimeTrust(clock, options);
    // An invalid wall reading fails trust and must not overwrite lastWall with NaN.
    time.wall = Number.NaN;
    time.mono = 2_000;
    expect(trust.check().ok).toBe(false);
    // Even after settleMs has elapsed, a stepped valid wall reading must still fail closed.
    time.wall = 68_000;
    time.mono = 2_000 + options.settleMs + 1_000;
    expect(trust.check().ok).toBe(false);
    // Only after settling from the new valid baseline does trust return.
    time.wall += options.settleMs;
    time.mono += options.settleMs;
    expect(trust.check().ok).toBe(true);
  });

  test("an initial NaN wall reading never establishes a trust baseline", () => {
    const time = { wall: Number.NaN, mono: 1_000 };
    const clock = {
      wallMs: () => time.wall,
      monotonicMs: () => time.mono,
      sleep: () => new Promise<"elapsed">(() => undefined),
      sample: () => 0,
    };
    const trust = createTimeTrust(clock, options);
    time.mono = 2_000;
    expect(trust.check().ok).toBe(false);
    time.wall = 50_000;
    time.mono = 2_000 + options.settleMs + 1_000;
    expect(trust.check().ok).toBe(false);
    time.wall += options.settleMs;
    time.mono += options.settleMs;
    expect(trust.check().ok).toBe(true);
  });

  test("an invalid elapsed reading fails closed and settles before trust returns", () => {
    const time = { wall: 1_000, mono: 1_000 };
    const clock = {
      wallMs: () => time.wall,
      monotonicMs: () => time.mono,
      sleep: () => new Promise<"elapsed">(() => undefined),
      sample: () => 0,
    };
    const trust = createTimeTrust(clock, options);
    time.wall += 60_000;
    time.mono = Number.NaN;
    expect(trust.check().ok).toBe(false);
    time.wall = 61_000;
    time.mono = 7_000;
    expect(trust.check().ok).toBe(false);
    time.wall = 61_000 + options.settleMs;
    time.mono = 7_000 + options.settleMs;
    expect(trust.check().ok).toBe(true);
  });

  test("invalid trust options fail closed", () => {
    const clock = createScriptedClock();
    expect(
      createTimeTrust(clock, { ...options, acceptedSkewMs: Number.NaN }).check()
        .ok,
    ).toBe(false);
    expect(
      createTimeTrust(clock, { ...options, acceptedSkewMs: -1 }).check().ok,
    ).toBe(false);
    expect(
      createTimeTrust(clock, { ...options, settleMs: Number.NaN }).check().ok,
    ).toBe(false);
    expect(
      createTimeTrust(clock, { ...options, settleMs: -1 }).check().ok,
    ).toBe(false);
  });
});
