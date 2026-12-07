import { describe, expect, test } from "bun:test";
import type { BudgetWindow } from "../../../shared/outbound/budget.ts";
import { failedBy, outboundFailure } from "../../../shared/outbound/failure.ts";
import { CHANGES_BUSY_CODE } from "../../../hub/core/host-wire.ts";
import type { ChangeKind } from "../../../hub/core/change-kinds.ts";
import type { WatchAnswer } from "../../../hub/host/watch.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  type CallRecord,
  withLedgerWriter,
} from "../../../shared/outbound/ledger.ts";
import {
  BUSY_IN_ROW,
  HUB_HOLD_MS,
  HUB_RETRY_MS,
  HubWait,
} from "../scripts/lib/status/hub-wait.ts";
import {
  pollDependencies,
  readStatusPolling,
  StatusPollPacing,
} from "../scripts/lib/status/poll-pacing.ts";

const second = 1000;
const base = 30 * second;
const ceiling = 300 * second;
/** One UTC day, so a wait can be started beside a midnight boundary. */
const day = 86_400_000;

interface Call {
  cursor: string | null;
  holdMs: number;
  timeoutMs: number;
  at: number;
}

/** One saved-poll count, for the UTC day of `at`. */
interface Saved {
  polls: number;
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

/** A hub that could not take the call's hold for another writer's lock: a 409 naming a short retry. */
const busy =
  (retryAfterMs = second): Step =>
  () => ({
    tookMs: 5,
    answer: failedBy(
      CHANGES_BUSY_CODE,
      outboundFailure("invalid", "the hub answered HTTP 409", {
        retryAfterMs,
      }),
    ),
  });

/** A hub that never answers within the call's deadline. */
const hangs: Step = () => ({
  tookMs: Number.POSITIVE_INFINITY,
  answer: ok({ cursor: "late", moved: [] }),
});
/** A hub that answers a hold at once, with no change. */
const instant: Step = (call) => ({
  tookMs: 0,
  answer: ok({ cursor: call.cursor ?? "c0", moved: [] }),
});

/**
 * A hub that answers `steps` in turn and then `then` for every call. An
 * answer later than the call's deadline is the transport's failure, as the
 * client's deadline makes it.
 */
function fixture(
  steps: Step[],
  then: Step = quiet,
  opts: {
    baseMs?: number;
    startAt?: number;
    balance?: (now: number) => {
      windows: { requests?: BudgetWindow[]; complexity?: BudgetWindow[] };
    };
  } = {},
) {
  const baseMs = opts.baseMs ?? base;
  let now = opts.startAt ?? 0;
  const clock = {
    now: () => now,
    async sleep(ms: number) {
      now += ms;
    },
  };
  const calls: Call[] = [];
  const saved: Saved[] = [];
  const notes: string[] = [];
  const ledger: CallRecord[] = [];
  const pacing = new StatusPollPacing(baseMs, readStatusPolling({}), {
    ...pollDependencies(clock),
    balance: () => (opts.balance ? opts.balance(now) : { windows: {} }),
  });
  const hub = new HubWait(baseMs, ceiling, pacing, {
    ...clock,
    async watch(cursor, holdMs, timeoutMs) {
      const call = { cursor, holdMs, timeoutMs, at: now };
      calls.push(call);
      // A waiter that never lets the clock move would ask for ever.
      if (calls.length > 1_000)
        return failed("rate-limited", "the hub was asked too often");
      const step = (steps.shift() ?? then)(call);
      now += Math.min(step.tookMs, timeoutMs);
      return step.tookMs > timeoutMs
        ? failed("unreachable", "the hub gave no answer within the deadline")
        : step.answer;
    },
    countSaved: (polls, at) => saved.push({ polls, at }),
    note: (line) => notes.push(line),
  });
  return {
    hub,
    calls,
    saved,
    notes,
    ledger,
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    },
    wait: (deadline: number, signal = "waiting") =>
      withLedgerWriter(
        (row) => ledger.push(row),
        () => hub.wait(signal, deadline),
      ),
    waitWithoutHub: (deadline: number) => pacing.wait("waiting", deadline),
    beforeEvaluation: (
      cache: Parameters<HubWait["beforeEvaluation"]>[0],
      deadline: number,
    ) =>
      withLedgerWriter(
        (row) => ledger.push(row),
        () => hub.beforeEvaluation(cache, deadline),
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
    const started = woken.now();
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
    // 105 seconds stood in for three 30-second polls, less the one it ends
    // with, both within one UTC day of the wait.
    expect(woken.saved).toEqual([{ polls: 2, at: started + 2 * base }]);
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
    expect(probe.saved).toEqual([
      { polls: ceiling / base - 1, at: started + 9 * base },
    ]);
  });

  test("a quota exhausted during the held calls defers the ceiling poll", async () => {
    // The balance gives out 80 seconds in: without the recheck the poll
    // would leave at the 300-second ceiling, ignoring the exhausted quota.
    const probe = fixture([minted], quiet, {
      balance: (t) =>
        t < 80 * second
          ? { windows: {} }
          : {
              windows: {
                requests: [
                  { limit: 5000, remaining: 0, resetAt: 400 * second },
                ],
              },
            },
    });
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now()).toBe(400 * second);
    const skipped = Math.floor((400 * second - started) / base) - 1;
    expect(probe.saved).toEqual([
      { polls: skipped, at: started + skipped * base },
    ]);
  });

  test.each([
    ["the ceiling poll", quiet, 80 * second],
    ["a woken poll", moves(5 * second, ["checks"]), 5 * second],
    ["the fallback poll", stops(5 * second), 5 * second],
  ] as const)(
    "quota past the deadline suppresses %s",
    async (_, next, exhaustedAt) => {
      const deadline = 100 * second;
      const opts = {
        balance: (t: number) =>
          t < exhaustedAt
            ? { windows: {} }
            : {
                windows: {
                  requests: [
                    { limit: 5000, remaining: 0, resetAt: 400 * second },
                  ],
                },
              },
      };
      const probe = fixture([minted], next, opts);
      await probe.hub.mark();
      expect(await probe.wait(deadline)).toBe(false);
      expect(probe.now()).toBe(deadline);

      const plain = fixture([], quiet, { ...opts, startAt: exhaustedAt });
      expect(await plain.waitWithoutHub(deadline)).toBe(false);
      expect(plain.now()).toBe(deadline);
    },
  );

  test("a quota exhausted while the woken poll waited defers it again", async () => {
    // The wake lands at 30 seconds with the quota already gone until 150;
    // a second exhaustion recorded while that poll slept must still defer
    // it, as `StatusPollPacing.wait` defers its own.
    const probe = fixture(
      [minted, quiet, moves(5 * second, ["checks"])],
      quiet,
      {
        balance: (t) =>
          t < 30 * second
            ? { windows: {} }
            : {
                windows: {
                  requests: [
                    {
                      limit: 5000,
                      remaining: 0,
                      resetAt: t < 150 * second ? 150 * second : 400 * second,
                    },
                  ],
                },
              },
      },
    );
    await probe.hub.mark();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now()).toBe(400 * second);
    expect(probe.hub.takeMoved()).toEqual(["checks"]);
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

  test("a hub busy taking a call's hold is asked again soon with the same cursor, not rested", async () => {
    const probe = fixture([
      minted,
      quiet,
      busy(),
      moves(3 * second, ["reviews"]),
    ]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    // The busy answer cost its retry time, not the minute's rest.
    const busyAt = probe.calls[2]?.at ?? Number.NaN;
    expect(probe.calls[3]?.at).toBe(busyAt + 5 + second);
    expect(probe.calls[3]?.at).toBeLessThan(started + HUB_RETRY_MS);
    expect(probe.calls.slice(1).map((call) => call.cursor)).toEqual([
      "c1",
      "c1",
      "c1",
    ]);
    expect(probe.hub.takeMoved()).toEqual(["reviews"]);
    expect(probe.notes.join("\n")).toContain("busy");
    expect(probe.notes.join("\n")).not.toContain("polling as without a hub");
  });

  test("a busy first cursor request is retried by its retry time, not a full interval later", async () => {
    const probe = fixture([busy(), minted]);
    await probe.hub.mark();
    const busyAt = probe.calls[0]?.at ?? Number.NaN;
    expect(await probe.wait(1800 * second)).toBe(true);
    // The cursor is asked again at the retry time, not an interval later.
    expect(probe.calls[1]?.at).toBe(busyAt + 5 + second);
  });

  test("a hub busy for several answers in a row is rested from as from a failure", async () => {
    const answers = Array.from({ length: BUSY_IN_ROW }, () => busy());
    const probe = fixture([minted, ...answers]);
    await probe.hub.mark();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.calls).toHaveLength(1 + BUSY_IN_ROW);
    expect(probe.notes.at(-1)).toContain("polling as without a hub");
  });

  test("a busy answer whose retry is not shorter than the rest rests as a failure does", async () => {
    const probe = fixture([minted, busy(HUB_RETRY_MS)]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(base);
    expect(probe.notes.join("\n")).toContain("polling as without a hub");
  });

  test("taking a cursor from a busy hub waits only its retry time before asking again", async () => {
    const probe = fixture([busy(), minted]);
    await probe.hub.mark();
    expect(probe.calls).toHaveLength(1);
    probe.advance(second);
    await probe.hub.mark();
    expect(probe.calls).toHaveLength(2);
    expect(probe.calls[1]?.cursor).toBeNull();
  });

  test("a call refused at once still waits one interval before the poll", async () => {
    const probe = fixture([minted, stops(0)]);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(base);
  });

  test.each([
    ["a reset time", { until: 180 * second }, 180 * second],
    ["a retry delay", { retryAfterMs: 180 * second }, 180 * second + 5],
    [
      "the later transport hold",
      { until: 180 * second, retryAfterMs: second },
      180 * second,
    ],
  ] as const)(
    "a failed hub call rests until %s",
    async (_, retry, resumeAt) => {
      const refusal: Step = () => ({
        tookMs: 0,
        answer: {
          ok: false,
          failure: outboundFailure("rate-limited", "try again later", retry),
        },
      });
      const probe = fixture([minted, refusal]);
      await probe.hub.mark();
      expect(await probe.wait(1800 * second)).toBe(true);
      expect(probe.now()).toBe(resumeAt);
      expect(probe.calls).toHaveLength(2);
      await probe.hub.mark();
      expect(probe.calls).toHaveLength(3);
    },
  );

  test.each([
    [180 * second, true, 120 * second],
    [60 * second, false, 0],
  ])(
    "an initial hub refusal respects the poll deadline of %i ms",
    async (deadline, evaluate, at) => {
      const probe = fixture([
        () => ({
          tookMs: 0,
          answer: {
            ok: false,
            failure: outboundFailure("rate-limited", "try again later", {
              until: 120 * second,
            }),
          },
        }),
      ]);
      expect(await probe.beforeEvaluation(undefined, deadline)).toBe(evaluate);
      expect(probe.now()).toBe(at);
      expect(probe.calls).toHaveLength(1);
    },
  );

  test("an initial hub refusal re-reads the quota the hold's sleep defers to", async () => {
    // The hold ends at 120 seconds; the quota gives out at 60 and returns
    // at 150, and the sleep re-reads it, so the evaluation waits for the
    // quota's reset rather than leaving at the hold's end.
    const probe = fixture(
      [
        () => ({
          tookMs: 0,
          answer: {
            ok: false,
            failure: outboundFailure("rate-limited", "try again later", {
              until: 120 * second,
            }),
          },
        }),
      ],
      quiet,
      {
        balance: (t) =>
          t < 60 * second
            ? { windows: {} }
            : {
                windows: {
                  requests: [
                    { limit: 5000, remaining: 0, resetAt: 150 * second },
                  ],
                },
              },
      },
    );
    expect(await probe.beforeEvaluation(undefined, 180 * second)).toBe(true);
    expect(probe.now()).toBe(150 * second);
    expect(probe.calls).toHaveLength(1);
  });

  test("a rate limit that outlasts the budget still records the polls it suppressed", async () => {
    const probe = fixture([
      minted,
      () => ({
        tookMs: 0,
        answer: {
          ok: false,
          failure: outboundFailure("rate-limited", "try again later", {
            until: 200 * second,
          }),
        },
      }),
    ]);
    await probe.hub.mark();
    const started = probe.now();
    const deadline = 100 * second;
    expect(await probe.wait(deadline)).toBe(false);
    expect(probe.now()).toBe(deadline);
    // The wait ran to the deadline: the three base-interval polls it
    // suppressed stand recorded, on the host's count and in the ledger.
    expect(probe.saved).toEqual([{ polls: 3, at: started + 3 * base }]);
    expect(
      probe.ledger
        .filter((row) => row.operation === "drive-status hub poll skipped")
        .map((row) => row.cost),
    ).toEqual([3]);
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

  for (const [name, last] of [
    ["hangs", hangs],
    ["answers after its deadline", moves(9_500, ["checks"])],
  ] as const)
    test(`a hub that ${name} on the last hold still leaves the deadline's final evaluation`, async () => {
      const probe = fixture([minted, quiet, quiet, last]);
      await probe.hub.mark();
      const deadline = 50 * second;
      expect(await probe.wait(deadline)).toBe(true);
      expect(probe.now()).toBeLessThanOrEqual(deadline - second);
      // Every held call, its slack included, ended by the final margin.
      for (const call of probe.calls.slice(1))
        expect(call.at + call.timeoutMs).toBeLessThanOrEqual(deadline - second);
      expect(await probe.wait(deadline)).toBe(false);
      expect(probe.now()).toBe(deadline);
    });

  test("taking a cursor near the deadline never pushes the evaluation past it", async () => {
    const deadline = 100 * second;
    const near = fixture([hangs]);
    near.advance(deadline - 1_500);
    await near.beforeEvaluation(undefined, deadline);
    expect(near.calls).toHaveLength(1);
    expect(near.now()).toBeLessThanOrEqual(deadline - second);

    const inside = fixture([hangs]);
    inside.advance(deadline - 800);
    await inside.beforeEvaluation(undefined, deadline);
    expect(inside.calls).toEqual([]);
    expect(inside.now()).toBe(deadline - 800);
  });

  test("a hub that answers every hold at once is asked no more than once a second", async () => {
    const probe = fixture([minted], instant);
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(ceiling);
    const held = probe.calls.slice(1);
    expect(held.length).toBeLessThanOrEqual(ceiling / second);
    for (const [index, call] of held.entries())
      if (index > 0)
        expect(call.at - (held[index - 1]?.at ?? 0)).toBeGreaterThanOrEqual(
          second,
        );
  });

  test("a wait spanning midnight counts each UTC day its own", async () => {
    // The wait starts 45 seconds before a UTC day boundary and stands in
    // for nine polls: the first would have happened before midnight, the
    // other eight after it.
    const probe = fixture([minted], quiet, { startAt: day - 45 * second });
    await probe.hub.mark();
    const started = probe.now();
    expect(await probe.wait(started + 1800 * second)).toBe(true);
    expect(probe.now() - started).toBe(ceiling);
    expect(probe.saved).toEqual([
      { polls: 1, at: started + base },
      { polls: 8, at: started + 9 * base },
    ]);
  });

  test("only waits the feed can end are held on it", () => {
    for (const state of ["AWAITING_REVIEWER", "STALE_REVIEW", "HEAD_LAG"])
      expect(HubWait.holds(state)).toBe(true);
    for (const state of ["MERGEABILITY_UNKNOWN", "HEAD_MOVED"])
      expect(HubWait.holds(state)).toBe(false);
  });
});
