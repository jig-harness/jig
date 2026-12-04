import { describe, expect, test } from "bun:test";
import type { ChangeKind } from "../../../hub/core/change-kinds.ts";
import type { WatchAnswer } from "../../../hub/host/watch.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  type CallRecord,
  withLedgerWriter,
} from "../../../shared/outbound/ledger.ts";
import { HUB_HOLD_MS, HubWait } from "../scripts/lib/status/hub-wait.ts";
import {
  pollDependencies,
  readStatusPolling,
  StatusPollPacing,
} from "../scripts/lib/status/poll-pacing.ts";

const second = 1000;
const base = 30 * second;
const ceiling = 300 * second;

interface Call {
  cursor: string | null;
  holdMs: number;
  timeoutMs: number;
  at: number;
}

/** What the fake hub does with one call: how long it takes, and its answer. */
type Step = (call: Call) => { tookMs: number; answer: Outcome<WatchAnswer> };

const quiet: Step = (call) => ({
  tookMs: call.holdMs,
  answer: ok({ cursor: call.cursor ?? "c0", moved: [] }),
});
const moves =
  (after: number, moved: ChangeKind[]): Step =>
  () => ({ tookMs: after, answer: ok({ cursor: "c-next", moved }) });
const minted: Step = () => ({
  tookMs: 5,
  answer: ok({
    cursor: "c1",
    moved: ["head", "checks", "reviews", "comments", "labels", "state"],
  }),
});
const stops =
  (after: number): Step =>
  () => ({
    tookMs: after,
    answer: failed("unreachable", "the hub gave no answer"),
  });

/** A hub that answers `steps` in turn and then holds every call with no change. */
function fixture(steps: Step[]) {
  let now = 0;
  const clock = {
    now: () => now,
    async sleep(ms: number) {
      now += ms;
    },
  };
  const calls: Call[] = [];
  const saved: number[] = [];
  const notes: string[] = [];
  const ledger: CallRecord[] = [];
  const pacing = new StatusPollPacing(base, readStatusPolling({}), {
    ...pollDependencies(clock),
    balance: () => ({ windows: {} }),
  });
  const hub = new HubWait(base, ceiling, pacing, {
    ...clock,
    async watch(cursor, holdMs, timeoutMs) {
      const call = { cursor, holdMs, timeoutMs, at: now };
      calls.push(call);
      const step = (steps.shift() ?? quiet)(call);
      now += Math.min(step.tookMs, timeoutMs);
      return step.answer;
    },
    countSaved: (polls) => saved.push(polls),
    note: (line) => notes.push(line),
  });
  return {
    hub,
    calls,
    saved,
    notes,
    ledger,
    now: () => now,
    wait: (deadline: number, signal = "waiting") =>
      withLedgerWriter(
        (row) => ledger.push(row),
        () => hub.wait(signal, deadline),
      ),
  };
}

describe("a drive's wait on the hub's change feed", () => {
  test("polls only when its pull request moves, then names the kinds that moved", async () => {
    // Five held calls with nothing moved, then a move: no poll in between.
    const woken = fixture([
      minted,
      quiet,
      quiet,
      quiet,
      quiet,
      quiet,
      moves(5 * second, ["checks"]),
    ]);
    expect(woken.hub.takeMoved()).toBeNull();
    await woken.hub.mark();
    expect(woken.calls).toEqual([
      { cursor: null, holdMs: 0, timeoutMs: 2000, at: 0 },
    ]);
    expect(await woken.wait(1800 * second)).toBe(true);
    expect(woken.now()).toBe(5 * HUB_HOLD_MS + 5 * second + 5);
    expect(woken.calls.slice(1).map((call) => call.cursor)).toEqual([
      "c1",
      "c1",
      "c1",
      "c1",
      "c1",
      "c1",
    ]);
    expect(woken.calls[1]).toMatchObject({
      holdMs: HUB_HOLD_MS,
      timeoutMs: 25_000,
    });
    expect(woken.hub.takeMoved()).toEqual(["checks"]);
    expect(woken.hub.takeMoved()).toBeNull();
    // 105 seconds stood in for three 30-second polls, less the one it ends with.
    expect(woken.saved).toEqual([2]);
    expect(
      woken.ledger
        .filter((row) => row.operation === "drive-status hub poll skipped")
        .map((row) => row.cost),
    ).toEqual([2]);

    // The next wait carries the cursor the wake gave.
    expect(await woken.wait(1800 * second)).toBe(true);
    expect(woken.calls.at(-1)?.cursor).toBe("c-next");
  });

  test("a wake polls no sooner than one interval after the last poll", async () => {
    const probe = fixture([minted, moves(2 * second, ["comments"])]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(base);
    expect(probe.hub.takeMoved()).toEqual(["comments"]);
  });

  test("without a wake it polls at the backoff's ceiling, as an unchanged pull request does", async () => {
    const probe = fixture([minted]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(ceiling);
    expect(probe.calls).toHaveLength(1 + ceiling / HUB_HOLD_MS);
    expect(probe.hub.takeMoved()).toBeNull();
    expect(probe.saved).toEqual([ceiling / base - 1]);
  });

  test("a hub that stops costs at most one interval, then the drive polls as without a hub", async () => {
    const probe = fixture([minted, quiet, stops(25 * second)]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    const failedCallAt = started + HUB_HOLD_MS;
    expect(probe.now()).toBe(failedCallAt + base);
    expect(probe.hub.takeMoved()).toBeNull();
    expect(probe.notes.join("\n")).toContain("unreachable");

    // Resting: the next waits sleep one interval each and ask no hub.
    const calls = probe.calls.length;
    const before = probe.now();
    expect(await probe.wait(1800 * second, "first")).toBe(true);
    expect(probe.now() - before).toBe(base);
    expect(probe.calls).toHaveLength(calls);
    // Nor does the next evaluation take a cursor until the rest ends.
    await probe.hub.mark();
    expect(probe.calls).toHaveLength(calls);
  });

  test("a call refused at once still waits one interval before the poll", async () => {
    const probe = fixture([minted, stops(0)]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(base);
  });

  test("with no cursor it waits as without a hub", async () => {
    const probe = fixture([stops(0)]);
    await probe.hub.mark();
    const calls = probe.calls.length;
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(base);
    expect(probe.calls).toHaveLength(calls);
  });

  test("keeps the deadline's final evaluation", async () => {
    const probe = fixture([minted]);
    await probe.hub.mark();
    const deadline = 50 * second;
    expect(await probe.wait(deadline)).toBe(true);
    expect(probe.now()).toBe(deadline - second);
    expect(await probe.wait(deadline)).toBe(false);
    expect(probe.now()).toBe(deadline);
  });

  test("only waits the feed can end are held on it", () => {
    for (const state of ["AWAITING_REVIEWER", "STALE_REVIEW", "HEAD_LAG"])
      expect(HubWait.holds(state)).toBe(true);
    for (const state of ["MERGEABILITY_UNKNOWN", "HEAD_MOVED"])
      expect(HubWait.holds(state)).toBe(false);
  });
});
