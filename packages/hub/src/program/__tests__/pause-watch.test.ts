import { expect, test } from "bun:test";
import type { HubClock } from "../../core/clock.ts";
import type { PauseReport } from "../../server/types.ts";
import {
  type LogFaultCode,
  PairFault,
} from "../../recovery-log/sqlite-place.ts";
import { PostgresFailure } from "../../storage/postgres/failure.ts";
import type { WriterPause } from "../../storage/writer-pause.ts";
import { Refusal } from "../failure.ts";
import {
  holdFullStart,
  LEAST_RUN_MS,
  LONGEST_PROOF_MS,
  watchPause,
} from "../pause-watch.ts";

const full = Object.assign(new Error("write"), { code: "ENOSPC" });
const laterRoom = new Refusal("storage-unavailable", full);
const later = new Refusal("recovery-unavailable");

/** A Hub that ran for `ranMs`, paused by `reason`, whose proofs end one after
 * another as `proofs` says. Time passes only in its waits. */
async function paused(
  reason: unknown,
  proofs: readonly (Error | "hangs" | undefined)[],
  ranMs = LEAST_RUN_MS,
) {
  let now = 0;
  const waits: number[] = [];
  const reports: PauseReport["needs"][] = [];
  const problems: (string | undefined)[] = [];
  const ends: Refusal[] = [];
  const inDoubt: boolean[] = [];
  const idle = Promise.withResolvers<void>();
  const clock: HubClock = {
    wallMs: () => now,
    monotonicMs: () => now,
    sample: () => 0,
    async sleep(ms, signal) {
      const isBound = ms === LONGEST_PROOF_MS;
      if (isBound && proofs[tried - 1] === "hangs") return "elapsed";
      if (isBound || tried === proofs.length) {
        if (!isBound) idle.resolve();
        await new Promise((done) => signal?.addEventListener("abort", done));
        return "aborted";
      }
      waits.push(ms);
      now += ms;
      return "elapsed";
    },
  };
  let tried = 0;
  const pause = Promise.withResolvers<WriterPause>();
  const watch = watchPause({
    clock,
    startedAtMs: 0,
    whenPaused: pause.promise,
    async proveStart(isLogInDoubt) {
      inDoubt.push(isLogInDoubt);
      const outcome = proofs[tried];
      tried += 1;
      if (outcome === "hangs") await new Promise(() => undefined);
      if (outcome) throw outcome;
    },
    onReport: ({ needs }, problem) => {
      reports.push(needs);
      problems.push(problem);
      if (needs === "restart") idle.resolve();
    },
    end: (why) => {
      ends.push(why);
      idle.resolve();
    },
  });
  expect(watch.report()).toBeUndefined();
  now = ranMs;
  pause.resolve({ sinceMs: 7, reason });
  await idle.promise;
  const report = watch.report();
  await watch[Symbol.asyncDispose]();
  return {
    waits,
    reports,
    problems,
    ends: ends.map(({ code }) => code),
    report,
    tried,
    inDoubt,
  };
}

test("a failed write ends the Hub once a start is proven", async () => {
  expect(await paused(full, [undefined])).toEqual({
    waits: [1_000],
    reports: ["nothing"],
    problems: [undefined],
    ends: ["pause-over"],
    report: { sinceMs: 7, cause: "storage-error", needs: "nothing" },
    tried: 1,
    inDoubt: [false],
  });
});

/** The refusal of a log that one failed read explains as well as damage. */
const doubtful = (code: LogFaultCode) =>
  Refusal.log(new PairFault(code, "/log"));

test("a log in doubt is looked at again, and only read until it is whole", async () => {
  const { reports, ends, inDoubt } = await paused(full, [
    doubtful("log-replaced"),
    later,
    doubtful("log-invalid"),
    undefined,
  ]);
  expect(inDoubt).toEqual([false, true, true, true]);
  expect(reports.at(-1)).toBe("nothing");
  expect(ends).toEqual(["pause-over"]);
});

test("a log that stays in doubt keeps the Hub paused after three more looks", async () => {
  const doubts = Array(5).fill(doubtful("log-invalid"));
  const stays = await paused(full, doubts);
  expect(stays.waits).toEqual([1e3, 5e3, 15e3, 60e3]);
  expect([stays.tried, stays.ends]).toEqual([4, []]);
  expect(stays.report).toEqual({
    sinceMs: 7,
    cause: "storage-error",
    needs: "restart",
  });
  // Other errors between them give it no more looks.
  const mixed = await paused(
    full,
    doubts.flatMap((doubt) => [doubt, later]),
  );
  expect([mixed.tried, mixed.ends]).toEqual([7, []]);
});

test("a look in doubt asks for nothing else than the look before it", async () => {
  const { reports } = await paused(full, [
    laterRoom,
    doubtful("log-invalid"),
    undefined,
  ]);
  expect(reports).toEqual(["nothing", "room", "room"]);
});

test("a log behind its copy is not in doubt", async () => {
  const { tried, report } = await paused(full, [
    doubtful("log-behind-copy"),
    undefined,
  ]);
  expect([tried, report?.needs]).toEqual([1, "restart"]);
});

test("a full disk is named until a try finds room, and each wait is longer", async () => {
  const { waits, reports, ends } = await paused(full, [
    laterRoom,
    laterRoom,
    later,
    laterRoom,
    laterRoom,
    laterRoom,
    undefined,
  ]);
  expect(waits).toEqual([1e3, 5e3, 15e3, 60e3, 300e3, 300e3, 300e3]);
  expect(reports).toEqual(["nothing", "room", "nothing", "room"]);
  expect(ends).toEqual(["pause-over"]);
});

test("a fault that lasts an hour asks for a person by its name, and the Hub goes on looking", async () => {
  const lasts = new Refusal(
    "log-unavailable",
    Object.assign(new Error("open"), { code: "EACCES" }),
  );
  const asked = await paused(full, Array(20).fill(lasts));
  expect(asked.reports).toEqual(["nothing", "nothing", "repair"]);
  expect(asked.problems).toEqual([undefined, "EACCES", "EACCES"]);
  expect(asked.report).toEqual({
    sinceMs: 7,
    cause: "log-unavailable",
    needs: "repair",
  });
  expect(asked.ends).toEqual([]);
  // Not before the hour is over, and at the first look after it.
  const early = asked.waits.slice(0, 15).reduce((sum, ms) => sum + ms, 0);
  expect(early).toBeLessThan(60 * 60_000);
  expect((await paused(full, Array(15).fill(lasts))).report?.needs).toBe(
    "nothing",
  );
  const { report, ends } = await paused(full, [
    ...Array(20).fill(lasts),
    undefined,
  ]);
  expect([report?.needs, ends]).toEqual(["repair", ["pause-over"]]);
});

test.each([
  [
    "the log's own disk",
    new Refusal("log-full", { code: "unavailable" }),
    "log-full",
  ],
  [
    "the disk of the database server",
    new Refusal("recovery-unavailable", new PostgresFailure("53100", "full")),
    "53100",
  ],
] as const)("a full disk is named: %s", async (_what, refusal, problem) => {
  const { reports, problems } = await paused(full, [refusal]);
  expect(reports).toEqual(["nothing", "room"]);
  expect(problems).toEqual([undefined, problem]);
});

test("a young run waits, so that no service manager gives up on it", async () => {
  const { waits } = await paused("unavailable", [undefined], 60_000);
  expect(waits).toEqual([LEAST_RUN_MS - 60_000]);
});

test.each([
  "stale-fence",
  "database-replaced",
  "invalid-anchor-evidence",
  "unverified-append",
])("a pause by %s is never left without a person", async (reason) => {
  const { tried, ends, report } = await paused(reason, []);
  expect({ tried, ends }).toEqual({ tried: 0, ends: [] });
  expect(report).toEqual({ sinceMs: 7, cause: reason, needs: "restart" });
});

test.each(["recovery-unsafe", "restore-required", "log-replaced"] as const)(
  "a database and a log that do not fit (%s) keep the Hub paused",
  async (code) => {
    const { tried, ends, report } = await paused(full, [
      later,
      new Refusal(code),
      undefined,
    ]);
    expect({ tried, ends }).toEqual({ tried: 2, ends: [] });
    expect(report?.needs).toBe("restart");
  },
);

test.each(["hangs", new TypeError("a defect")] as const)(
  "a proof that ends in no known way (%s) asks for a person",
  async (outcome) => {
    const { tried, ends, report } = await paused(full, [outcome, undefined]);
    expect({ tried, ends }).toEqual({ tried: 1, ends: [] });
    expect(report?.needs).toBe("restart");
  },
);

test("a Hub that never paused stops at once, and one that stops never ends itself", async () => {
  const proof = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const pause = Promise.withResolvers<WriterPause>();
  const ends: unknown[] = [];
  const clock: HubClock = {
    wallMs: () => 0,
    monotonicMs: () => 0,
    sample: () => 0,
    sleep: async (ms, signal) => {
      if (ms === LONGEST_PROOF_MS)
        await new Promise((done) => signal?.addEventListener("abort", done));
      return signal?.aborted ? "aborted" : "elapsed";
    },
  };
  const options = {
    clock,
    startedAtMs: 0,
    onReport: () => undefined,
    end: () => ends.push(1),
  };
  await watchPause({
    ...options,
    whenPaused: new Promise(() => undefined),
    proveStart: () => proof.promise,
  })[Symbol.asyncDispose]();
  const watch = watchPause({
    ...options,
    whenPaused: pause.promise,
    proveStart: () => {
      asked.resolve();
      return proof.promise;
    },
  });
  pause.resolve({ sinceMs: 1, reason: full });
  await asked.promise;
  // The proof still runs, and a stop does not wait for it.
  await watch[Symbol.asyncDispose]();
  proof.resolve();
  await Bun.sleep(1);
  expect(ends).toEqual([]);
});

/** How long a start that ran for a minute waits before `error` ends it, and
 * what it reports, on a disk that `requireRoom` finds full or not. */
async function held(error: unknown, isFull: boolean) {
  const waits: number[] = [];
  const reports: unknown[] = [];
  await holdFullStart(error, {
    clock: {
      wallMs: () => 7,
      monotonicMs: () => 60_000,
      sample: () => 0,
      sleep: async (ms) => {
        waits.push(ms);
        return "elapsed";
      },
    },
    startedAtMs: 0,
    requireRoom() {
      if (isFull) throw full;
    },
    onReport: (report, problem) => reports.push([report, problem]),
  });
  return { waits, reports };
}

test("a start that a full disk stops waits until it has run long enough", async () => {
  const waits = [LEAST_RUN_MS - 60_000];
  const said = (cause: string, problem: string) => ({
    waits,
    reports: [[{ sinceMs: 7, cause, needs: "room" }, problem]],
  });
  expect(await held(laterRoom, false)).toEqual(
    said("storage-unavailable", "ENOSPC"),
  );
  expect(await held(full, false)).toEqual(said("storage-error", "ENOSPC"));
  // SQLite can call a full disk an error of the disk or of a lock.
  expect(await held(later, true)).toEqual(
    said("recovery-unavailable", "ENOSPC"),
  );
});

test("a start that anything else stops ends at once", async () => {
  const none = { waits: [], reports: [] };
  expect(await held(later, false)).toEqual(none);
  expect(await held(new Refusal("recovery-unsafe"), true)).toEqual(none);
  expect(await held(new TypeError("a defect"), true)).toEqual(none);
});
