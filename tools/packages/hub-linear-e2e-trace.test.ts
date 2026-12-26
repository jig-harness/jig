// Scope: what the report of a Linear test that stands still says.
import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubRequest } from "../../packages/hub/src/server/types.ts";
import { openTrace } from "./hub-linear-e2e-trace.ts";
import { approveWaitingLine, openE2eWorld } from "./hub-linear-e2e-world.ts";

const REQUEST = {} as HubRequest;
let stateDir = "";
let trace: ReturnType<typeof openTrace>;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "jig-linear-trace-"));
  trace = openTrace(stateDir);
});
afterEach(() => rmSync(stateDir, { recursive: true, force: true }));

/** A publication whose record cannot be read. */
function damagePublication() {
  const folder = join(stateDir, "publisher", "publications", "one");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "approval.json"), "{}");
}

test("a request is open until the Hub answers it or fails", async () => {
  const answer = Promise.withResolvers<{ status: number; message: unknown }>();
  const asked = trace.watched("work.claim", () => answer.promise)(REQUEST);
  expect(trace.report()).toMatch(/still open:\n {2}work\.claim since/);

  answer.resolve({
    status: 409,
    message: { payload: { code: "hub-busy", reason: "its content" } },
  });
  await asked;
  const fails = trace.watched("host.feed", () => {
    throw new Error("its content");
  });
  await expect(fails(REQUEST)).rejects.toThrow("its content");

  const report = trace.report();
  expect(report).toContain("still open:\nHub, last answers:");
  expect(report).toMatch(/work\.claim: 409 hub-busy, \d+ ms/);
  expect(report).toMatch(/host\.feed: failed, \d+ ms/);
  expect(report).not.toContain("its content");
});

test("of a host's line only its known fields are told, cut short", () => {
  trace.host(
    JSON.stringify({
      event: "waiting",
      for: "forge",
      reason: "r".repeat(500),
      other: "its content",
    }),
  );
  trace.host("its content");
  const report = trace.report();
  expect(report).toContain(
    `event=waiting for=forge reason=${"r".repeat(200)}\n`,
  );
  expect(report).toContain("a line that is no event");
  expect(report).not.toContain("its content");
});

test("a publication that can't be read is named, and the rest is told", () => {
  damagePublication();
  trace.enter("a step");
  const report = trace.report();
  expect(report).toMatch(
    /publisher, unfinished:\n {2}unreadable: .*missing at/,
  );
  expect(report).toMatch(/step since .* s: a step/);
});

test("an approval that fails in the test is told", () => {
  damagePublication();
  const line = { event: "waiting", for: "approval", reason: "approve abc" };
  approveWaitingLine(JSON.stringify(line), stateDir, trace);
  expect(trace.report()).toContain("the test could not approve it");
});

test("a report that is not due yet holds no process open", () => {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const set = globalThis.setTimeout;
  using _timers = spyOn(globalThis, "setTimeout").mockImplementation(((
    ...given: Parameters<typeof setTimeout>
  ) => {
    const timer = set(...given);
    timers.push(timer);
    return timer;
  }) as typeof setTimeout);
  using _ = trace.tellAt(60_000);
  expect(timers.map((timer) => timer.hasRef())).toEqual([false]);
});

test("a report comes at its time and pending reports are canceled", () => {
  jest.useFakeTimers();
  try {
    using errors = spyOn(console, "error").mockImplementation(() => undefined);
    {
      using _reports = trace.tellAt(10, 20, 30);
      jest.advanceTimersByTime(10);
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors).toHaveBeenCalledWith(
        expect.stringContaining("the test world opens"),
      );
    }

    jest.advanceTimersByTime(20);
    expect(errors).toHaveBeenCalledTimes(1);
  } finally {
    jest.useRealTimers();
  }
});

test("a setup error cancels pending reports", async () => {
  jest.useFakeTimers();
  try {
    using errors = spyOn(console, "error").mockImplementation(() => undefined);
    const failure = new Error("Linear fixture setup failed");
    using _serve = spyOn(Bun, "serve").mockImplementationOnce(() => {
      throw failure;
    });

    await expect(openE2eWorld(false, [10, 20])).rejects.toBe(failure);
    jest.advanceTimersByTime(20);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
