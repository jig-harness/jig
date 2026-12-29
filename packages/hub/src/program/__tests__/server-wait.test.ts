import { expect, test } from "bun:test";
import { PostgresFailure } from "../../storage/postgres/failure.ts";
import { Refusal } from "../failure.ts";
import { LEAST_RUN_MS } from "../pause-watch.ts";
import { serverWait } from "../server-wait.ts";

const lost = new PostgresFailure("lost", "no connection");
const locked = new PostgresFailure("55P03", "lock timeout");
const noDatabase = (cause: unknown) =>
  new Refusal("storage-unavailable", cause);
const noLog = new Refusal("recovery-unavailable", {
  ok: false,
  code: "unavailable",
});

/** A wait on a clock that only moves while it sleeps. */
function waiting({
  lastRun = () => "3 7",
  deciders = [],
  onSleep = () => undefined,
}: {
  lastRun?: () => string;
  deciders?: (string | undefined | Error)[];
  onSleep?: () => void;
} = {}) {
  let nowMs = 0;
  const sleeps: number[] = [];
  const said: unknown[] = [];
  const wait = serverWait({
    clock: {
      wallMs: () => nowMs,
      monotonicMs: () => nowMs,
      sample: () => 0,
      async sleep(ms) {
        sleeps.push(ms);
        nowMs += ms;
        onSleep();
        return "elapsed";
      },
    },
    startedAtMs: 0,
    lastRun,
    async decider() {
      const next = deciders.shift();
      if (next instanceof Error) throw next;
      return next;
    },
    onWait: (...told) => said.push(told),
  });
  return { wait, sleeps, said };
}

test.each([
  ["lost", lost],
  ["deadline", new PostgresFailure("deadline", "no answer")],
  ["57P03", { code: "ERR_POSTGRES_SERVER_ERROR", errno: "57P03" }],
  [
    "ERR_POSTGRES_CONNECTION_REFUSED",
    { code: "ERR_POSTGRES_CONNECTION_REFUSED" },
  ],
  ["deadline", new DOMException("over", "TimeoutError")],
])(
  "a start whose database is away (%s) tries again",
  async (problem, cause) => {
    const { wait, sleeps, said } = waiting();
    expect(await wait.again(noDatabase(cause))).toBe(true);
    expect(await wait.again(noDatabase(cause))).toBe(true);
    expect(sleeps).toEqual([1_000, 5_000]);
    // Said once, before the first wait.
    expect(said).toEqual([["away", "storage-unavailable", problem]]);
  },
);

test("a start whose database stays away ends after 20 minutes", async () => {
  const { wait, sleeps } = waiting();
  let tries = 0;
  while (await wait.again(noDatabase(lost))) tries += 1;
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(LEAST_RUN_MS);
  expect(tries).toBeGreaterThan(20);
});

test.each([
  ["a wrong password", noDatabase(new PostgresFailure("28P01", "password"))],
  [
    "a wrong database",
    noDatabase({ code: "ERR_POSTGRES_SERVER_ERROR", errno: "3D000" }),
  ],
  [
    "a server without TLS",
    noDatabase(new PostgresFailure("ERR_POSTGRES_TLS_NOT_AVAILABLE", "tls")),
  ],
  ["a damaged database", noDatabase({ code: "invalid-database" })],
  ["a log that does not fit", new Refusal("recovery-unsafe", lost)],
  ["a full disk", noDatabase({ code: "ENOSPC" })],
  ["a defect", new TypeError("a defect")],
])("%s ends the start at once", async (_what, error) => {
  const { wait, sleeps, said } = waiting();
  expect(await wait.again(error)).toBe(false);
  expect({ sleeps, said }).toEqual({ sleeps: [], said: [] });
});

test("the first problem of the server explains a log that did not answer", async () => {
  const { wait } = waiting();
  expect(await wait.again(noLog)).toBe(false);
  wait.meet("unavailable");
  wait.meet({ code: "database-error" });
  wait.meet({ code: "deadline" });
  wait.meet({ code: "28P01" });
  expect(await wait.again(noLog)).toBe(true);
  wait.begin();
  wait.meet({ code: "28P01" });
  wait.meet({ code: "deadline" });
  expect(await wait.again(noLog)).toBe(false);
});

test("a session that holds the lock is waited for until it is gone", async () => {
  const { wait, sleeps, said } = waiting({
    deciders: ["41 1.5", "41 1.5", lost, undefined],
  });
  wait.meet(locked);
  expect(await wait.again(noLog)).toBe(true);
  expect(sleeps).toEqual([1_000, 5_000, 15_000]);
  expect(said).toEqual([["held", "recovery-unavailable", "55P03"]]);
});

test("a session that let go of the lock may serve, so nothing waits for it", async () => {
  const { wait, sleeps } = waiting({ deciders: [undefined] });
  wait.meet(locked);
  expect(await wait.again(noLog)).toBe(false);
  expect(sleeps).toEqual([]);
});

test("a start that has its fence tries again after its own earlier session let go", async () => {
  const { wait, sleeps, said } = waiting({ deciders: [undefined] });
  wait.begin();
  wait.requireNoOther();
  wait.fenced({ coordinatorFenceToken: 4 });
  wait.meet(locked);
  expect(await wait.again(noLog)).toBe(true);
  expect(sleeps).toEqual([1_000]);
  expect(said).toEqual([["ended", "recovery-unavailable", "55P03"]]);
});

const OTHER = "another Hub used this store";

test("a Hub that started after this start got its fence keeps the store", async () => {
  let run = "3 7";
  const { wait, sleeps } = waiting({
    lastRun: () => run,
    deciders: [undefined],
    onSleep: () => {
      run = "5 0";
    },
  });
  wait.begin();
  wait.requireNoOther();
  wait.fenced({ coordinatorFenceToken: 4 });
  wait.meet(locked);
  await expect(wait.again(noLog)).rejects.toThrow(OTHER);
  expect(sleeps).toEqual([1_000]);
});

test("a Hub that started during the last wait keeps the store", async () => {
  let run = "3 7";
  let leftMs: number = LEAST_RUN_MS;
  const { wait, sleeps } = waiting({
    lastRun: () => run,
    onSleep: () => {
      leftMs -= sleeps.at(-1) ?? 0;
      if (leftMs === 0) run = "5 0";
    },
  });
  const ends = async () => {
    while (await wait.again(noDatabase(lost)));
  };
  await expect(ends()).rejects.toThrow(OTHER);
  expect(leftMs).toBe(0);
});

test("a start whose own sessions always let go late ends after 20 minutes", async () => {
  const { wait, sleeps } = waiting();
  let token = 3;
  let goesOn = true;
  while (goesOn) {
    wait.begin();
    wait.requireNoOther();
    token += 1;
    wait.fenced({ coordinatorFenceToken: token });
    wait.meet(locked);
    goesOn = await wait.again(noLog);
  }
  expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBe(LEAST_RUN_MS);
});

test("a Hub that started or decided meanwhile keeps the store", async () => {
  let run = "3 7";
  const { wait } = waiting({ lastRun: () => run });
  wait.begin();
  wait.requireNoOther();
  expect(await wait.again(noDatabase(lost))).toBe(true);
  wait.begin();
  run = "3 8";
  expect(() => wait.requireNoOther()).toThrow(OTHER);
  run = "4 0";
  expect(() => wait.requireNoOther()).toThrow(OTHER);
});

test.each([
  ["before this try reached the fence", undefined],
  ["after the log gave this try another one", 4],
])(
  "a Hub that got its fence %s keeps the store",
  async (_when, coordinatorFenceToken) => {
    let run = "3 7";
    const { wait, sleeps } = waiting({ lastRun: () => run });
    wait.begin();
    wait.requireNoOther();
    if (coordinatorFenceToken) wait.fenced({ coordinatorFenceToken });
    // Without an answer of the log, it can be the very one this try asked for.
    run = coordinatorFenceToken ? "5 0" : "4 0";
    await expect(wait.again(noDatabase(lost))).rejects.toThrow(OTHER);
    expect(sleeps).toEqual([]);
  },
);

test("what a try wrote under its own fence is no other Hub's", async () => {
  let run = "3 7";
  const { wait } = waiting({ lastRun: () => run });
  for (const [coordinatorFenceToken, left] of [
    [4, "4 0"],
    [5, "5 2"],
  ] as const) {
    wait.begin();
    wait.requireNoOther();
    wait.fenced({ coordinatorFenceToken });
    run = left;
    expect(await wait.again(noDatabase(lost))).toBe(true);
  }
});

test("a start that has not waited takes the store over only from a Hub that served before it", () => {
  let run = "3 7";
  const { wait } = waiting({ lastRun: () => run });
  wait.begin();
  run = "3 8";
  wait.requireNoOther();
  run = "4 0";
  expect(() => wait.requireNoOther()).toThrow(
    "another Hub used this store during this start",
  );
});
