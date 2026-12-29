// Shared fault-injection helpers for the installed Hub pause walkthroughs over
// files (`hub-pause-program.test.ts`) and PostgreSQL
// (`hub-pause-program-postgres.test.ts`).
import { expect } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { LEAST_RUN_MS } from "../../packages/hub/src/program/pause-watch.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import type { Program } from "./hub-program-install.ts";
import { HubFixtureError } from "./hub-server-data.ts";
import { within } from "./hub-server-inbox.ts";
import { sendRequest } from "./hub-server-wire.ts";

/** While the file `full` is there, the write that it names fails, and then
 * every later one: a commit, a flush, and the proof that there is room. The
 * database first keeps the nonce of the request. Its writes for the decision
 * itself come after the log has it. After `once: ` nothing fails but that write
 * and the proof. While the file `full.hold` is there, a proof stands still at
 * its first write until `full.go` is. */
export const FULL_DISK = `
const fs = require("node:fs");
const { Database } = require("bun:sqlite");
const { basename } = require("node:path");
const { existsSync, readFileSync, readlinkSync, renameSync } = fs;
const file = process.env.FULL_FILE;
let began = false;
let decided = "";
const refuses = (point) => {
  if (!existsSync(file)) {
    decided = "";
    return (began = false);
  }
  const [at, once] = readFileSync(file, "utf8").split("once: ").reverse();
  if (once !== undefined && began) return point.includes("-room");
  began ||= at === decided + point;
  if (point === "flush recovery-log.sqlite-wal") decided = "decision: ";
  return began;
};
const named = (fd) => basename(readlinkSync("/proc/self/fd/" + fd));
const full = () => Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
const { fsync, writeSync } = fs;
fs.fsync = (fd, done) =>
  refuses("flush " + named(fd)) ? done(full()) : fsync(fd, done);
fs.writeSync = (fd, ...rest) => {
  if (fd > 2 && existsSync(file + ".hold") && named(fd).includes("-room")) {
    renameSync(file + ".hold", file + ".held");
    const end = performance.now() + 30_000;
    while (!existsSync(file + ".go") && performance.now() < end)
      Bun.sleepSync(20);
  }
  if (fd > 2 && refuses("write " + named(fd))) throw full();
  return writeSync(fd, ...rest);
};
const { run } = Database.prototype;
Database.prototype.run = function (sql, ...rest) {
  if (sql === "COMMIT" && refuses("commit " + basename(this.filename)))
    throw Object.assign(new Error("database or disk is full"), { code: "ENOSPC" });
  return run.call(this, sql, ...rest);
};
`;

export async function readiness(feed: string) {
  const { status } = await sendRequest(new URL(feed), {
    path: "/ready",
    method: "GET",
  });
  return status;
}

/** What fails under a Hub, and how it is well again. */
export interface Fault {
  readonly begin: () => unknown;
  readonly end: () => unknown;
  /** What the Hub says that it needs, each once, in the order it says so. */
  readonly needs: readonly string[];
}

/** What the dashboard is told. Whether its session still counts is a decision
 * too, so any session gets this. */
async function told(feed: string) {
  const { status, bytes } = await sendRequest(new URL(feed), {
    path: "/feed/snapshot",
    method: "POST",
    headers: [
      ["content-type", "application/json"],
      ["authorization", `Bearer ${"a".repeat(43)}`],
    ],
    body: JSON.stringify({
      kind: "viewer.snapshot",
      v: 1,
      id: "read",
      payload: { views: ["inbox"] },
    }),
  });
  const { payload } = JSON.parse(bytes.toString());
  expect([status, payload.code]).toEqual([503, "recovery-paused"]);
  return payload.details;
}

/** Wait until the Hub has looked and says what it needs. */
export async function toldNeeds(feed: string, needs: string | undefined) {
  const end = performance.now() + 20_000;
  while ((await told(feed)).pauseNeeds !== needs) {
    if (performance.now() > end)
      throw new HubFixtureError(`the Hub never said ${needs}`);
    await Bun.sleep(50);
  }
}

/** Break the next decision, and leave it broken for the Hub's first try. The
 * dispatcher asks again for what it got no answer to, so the grant has moved
 * by one, whether the log had the decision or not. */
export async function breakAndSettle(
  program: Program,
  overrides: object,
  fault: Fault,
) {
  const { cwd, config, run, serve, enrollment, clock } = program;
  const preload = join(cwd, "full.js");
  writeFileSync(preload, FULL_DISK);
  run("provision", overrides);
  clock.set(-360_000);
  clock.movesTimers();
  let port = 0;
  let shown = "";
  let ended: { exitCode: unknown; stderr: string } | undefined;
  await serve(
    async ({ host, feed }) => {
      clock.set(0);
      port = Number(new URL(host).port);
      shown = feed;
      const dispatcher = enrollment(host);
      await dispatcher.join();
      expect(await dispatcher.host("status")).toMatchObject({
        grantRevision: 1,
      });
      await fault.begin();
      await dispatcher.host("restart", [], 1);
      expect(await dispatcher.host("status", [], 1)).toContain(
        "says that the hub is paused (recovery-paused)",
      );
      expect(await readiness(feed)).toBe(503);
      expect(await told(feed)).toMatchObject({
        pausedSinceMs: expect.any(Number),
        pauseNeeds: "nothing",
      });
    },
    {
      overrides,
      preload,
      env: { FULL_FILE: fullIn(cwd) },
      async fault(child, stderr) {
        // Still broken at the first try, and well at the second.
        clock.set(LEAST_RUN_MS);
        await toldNeeds(shown, fault.needs.at(-1));
        expect([child.exitCode, child.signalCode]).toEqual([null, null]);
        await fault.end();
        clock.set(LEAST_RUN_MS + 10_000);
        const exitCode = await within(child.exited, 20_000);
        expect(exitCode).toBeDefined();
        ended = { exitCode, stderr: await stderr };
      },
    },
  );
  expect(ended?.exitCode).toBe(1);
  const lines = (ended?.stderr ?? "").trimEnd().split("\n");
  expect(lines.pop()).toStartWith("pause-over: ");
  const pauses = lines
    .map((line) => JSON.parse(line))
    .filter(({ event }) => event === "hub.recovery-pause")
    .map(({ fields }) => fields);
  expect([...new Set(pauses.map(({ needs }) => needs))]).toEqual([
    ...fault.needs,
  ]);
  expect(new Set(pauses.map(({ sinceMs }) => sinceMs)).size).toBe(1);

  await serve(
    async ({ host, feed }) => {
      expect(await readiness(feed)).toBe(200);
      const dispatcher = enrollment(host);
      expect(await dispatcher.host("status")).toMatchObject({
        grantRevision: 2,
      });
      const enrolled = openEnrollmentState(
        join(cwd, "state"),
        config.instanceId,
      ).read();
      if (!enrolled) throw new HubFixtureError("the host is not enrolled");
      const poll = {
        kind: "host.feed",
        v: 1,
        id: "poll",
        payload: { cursor: null, waitMs: 0 },
      };
      const wall = { now: clock.now };
      expect(
        await signedBy(enrolled, enrolled, wall, "/v1/feed", poll)(),
      ).toMatchObject({ status: 200, kind: "host.batch" });
      expect(await dispatcher.host("restart")).toMatchObject({
        grantRevision: 3,
      });
    },
    {
      // The dispatcher knows the Hub by its address.
      overrides: {
        ...overrides,
        listeners: {
          ...config.listeners,
          host: { hostname: "127.0.0.1", port },
        },
      },
    },
  );
}

export const fullIn = (cwd: string) => join(cwd, "full");

/** The disk is full at `point` of the next decision, and from then on. */
export const fullAt = (cwd: string, point: string): Fault => ({
  begin: () => writeFileSync(fullIn(cwd), point),
  end: () => rmSync(fullIn(cwd)),
  needs: ["nothing", "room"],
});

export const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

/** A person starts a second Hub on the same database and log while the paused
 * one is in the middle of its proof. */
export async function takenOver(
  program: Program,
  overrides: object,
  point: string,
) {
  const { cwd, run, serve, enrollment, clock, config } = program;
  const full = fullIn(cwd);
  const preload = join(cwd, "full.js");
  writeFileSync(preload, FULL_DISK);
  run("provision", overrides);
  clock.set(-360_000);
  clock.movesTimers();
  const other = { ...overrides, listeners: { ...config.listeners } };
  const lines = await serve(
    async ({ host, feed }) => {
      clock.set(0);
      const dispatcher = enrollment(host);
      await dispatcher.join();
      writeFileSync(full, point);
      await dispatcher.host("restart", [], 1);
      expect(await readiness(feed)).toBe(503);
      rmSync(full);
      writeFileSync(`${full}.hold`, "");
      clock.set(LEAST_RUN_MS);
      const end = performance.now() + 20_000;
      while (!existsSync(`${full}.held`)) {
        if (performance.now() > end)
          throw new HubFixtureError("the Hub never looked");
        await Bun.sleep(20);
      }
      await serve(
        async (second) => {
          expect(await readiness(second.feed)).toBe(200);
          writeFileSync(`${full}.go`, "");
          await toldNeeds(feed, "restart");
          clock.set(3 * LEAST_RUN_MS);
          await Bun.sleep(500);
          expect(await readiness(feed)).toBe(503);
          expect(await readiness(second.feed)).toBe(200);
        },
        { overrides: other },
      );
    },
    { overrides, preload, env: { FULL_FILE: full } },
  );
  expect(
    lines
      .filter(({ event }) => event === "hub.recovery-pause")
      .map(({ fields }) => fields.needs),
  ).toEqual(["nothing", "restart"]);
}

export const TAKEN = "another Hub that starts during the proof keeps the Hub";
