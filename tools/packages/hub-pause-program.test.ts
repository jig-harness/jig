// The installed Hub when one write of a decision fails, mostly on a full disk:
// it pauses, decides nothing while that lasts, ends itself once a start
// is sure to go on, and that start settles the open decision once.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LEAST_RUN_MS } from "../../packages/hub/src/program/pause-watch.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import { signedBy } from "./hub-enrollment-fixture.ts";
import { type Program, withProgram } from "./hub-program-install.ts";
import { within } from "./hub-server-inbox.ts";
import { sendRequest } from "./hub-server-wire.ts";
import { cutProxy } from "./postgres-cut-proxy.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** While the file `full` is there, the write that it names fails, and then
 * every later one: a commit, a flush, and the proof that there is room. The
 * database first keeps the nonce of the request. Its writes for the decision
 * itself come after the log has it. */
const FULL_DISK = `
const fs = require("node:fs");
const { Database } = require("bun:sqlite");
const { basename } = require("node:path");
const { existsSync, readFileSync, readlinkSync } = fs;
const file = process.env.FULL_FILE;
let began = false;
let decided = "";
const refuses = (point) => {
  if (!existsSync(file)) {
    decided = "";
    return (began = false);
  }
  began ||= readFileSync(file, "utf8") === decided + point;
  if (point === "flush recovery-log.sqlite-wal") decided = "decision: ";
  return began;
};
const named = (fd) => basename(readlinkSync("/proc/self/fd/" + fd));
const full = () => Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
const { fsync, writeSync } = fs;
fs.fsync = (fd, done) =>
  refuses("flush " + named(fd)) ? done(full()) : fsync(fd, done);
fs.writeSync = (fd, ...rest) => {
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

async function readiness(feed: string) {
  const { status } = await sendRequest(new URL(feed), {
    path: "/ready",
    method: "GET",
  });
  return status;
}

/** What fails under a Hub, and how it is well again. */
interface Fault {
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
async function toldNeeds(feed: string, needs: string | undefined) {
  const end = performance.now() + 20_000;
  while ((await told(feed)).pauseNeeds !== needs) {
    if (performance.now() > end) throw new Error(`the Hub never said ${needs}`);
    await Bun.sleep(50);
  }
}

/** Break the next decision, and leave it broken for the Hub's first try. The
 * dispatcher asks again for what it got no answer to, so the grant has moved
 * by one, whether the log had the decision or not. */
async function breakAndSettle(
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
      if (!enrolled) throw new Error("the host is not enrolled");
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

const fullIn = (cwd: string) => join(cwd, "full");

/** The disk is full at `point` of the next decision, and from then on. */
const fullAt = (cwd: string, point: string): Fault => ({
  begin: () => writeFileSync(fullIn(cwd), point),
  end: () => rmSync(fullIn(cwd)),
  needs: ["nothing", "room"],
});

const logAt = (recoveryLogPath: string) => ({
  recoveryLogPath,
  recoveryUrlFile: undefined,
  recoveryOperatorUrlFile: undefined,
});

test.each([
  "commit recovery-log.sqlite",
  "flush recovery-log.sqlite-wal",
  "decision: commit hub.sqlite",
  "decision: flush hub.sqlite-wal",
  "commit hub.sqlite",
  "flush hub.sqlite-wal",
])(
  "a disk that is full at %s pauses the Hub until there is room",
  async (point) => {
    await withProgram(async (program) => {
      const log = join(
        dirname(program.config.databasePath),
        "recovery-log.sqlite",
      );
      await breakAndSettle(program, logAt(log), fullAt(program.cwd, point));
    });
  },
  90_000,
);

test.each([
  [
    "database no longer fits its log",
    "recovery-unsafe",
    ({ config }: Program) => {
      using db = new Database(config.databasePath);
      db.run("UPDATE partition_head SET entry_digest=? WHERE applied_seq>0", [
        "b".repeat(64),
      ]);
    },
  ],
  [
    "dashboard was changed on the disk",
    "relay-incompatible",
    ({ cwd }: Program) => appendFileSync(join(cwd, "relay/styles.css"), " "),
  ],
] as const)(
  "a Hub whose %s stays paused, and says so",
  async (_what, code, change) => {
    await withProgram(async (program) => {
      const { cwd, run, serve, enrollment, clock } = program;
      const overrides = logAt(join(cwd, "recovery-log.sqlite"));
      const full = join(cwd, "full");
      writeFileSync(join(cwd, "full.js"), FULL_DISK);
      run("provision", overrides);
      clock.set(-360_000);
      clock.movesTimers();
      const lines = await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          writeFileSync(full, "decision: flush hub.sqlite-wal");
          await dispatcher.host("restart", [], 1);
          rmSync(full);
          change(program);
          clock.set(LEAST_RUN_MS);
          await toldNeeds(feed, "restart");
          // It has given up, also when much time goes by.
          clock.set(3 * LEAST_RUN_MS);
          await Bun.sleep(500);
          expect(await readiness(feed)).toBe(503);
        },
        { overrides, preload: join(cwd, "full.js"), env: { FULL_FILE: full } },
      );
      expect(
        lines
          .filter(({ event }) => event === "hub.recovery-pause")
          .map(({ fields }) => fields.needs),
      ).toEqual(["nothing", "restart"]);
      run("start", overrides, code);
    });
  },
  90_000,
);

const LOST = "a commit whose answer is lost";

test
  .skipIf(!address)
  .each(["flush recovery-log.sqlite-wal", "commit recovery-log.sqlite", LOST])(
  "the same with the database in PostgreSQL: %s",
  async (point) => {
    await withProgram(async (program) => {
      await using database = await disposableDatabase(
        address ?? "",
        "storage",
        ["hub_store"],
        "C",
      );
      await database.owner.unsafe(
        `ALTER DATABASE ${database.url.pathname.slice(1)} OWNER TO hub_store`,
      );
      const { cwd } = program;
      const databaseUrlFile = join(cwd, "database");
      await using proxy = await cutProxy(database.login("hub_store"));
      writeFileSync(databaseUrlFile, proxy.url.href, { mode: 0o600 });
      mkdirSync(join(cwd, "log"), { mode: 0o700 });
      const overrides = {
        ...logAt(join(cwd, "log", "recovery-log.sqlite")),
        databasePath: undefined,
        databaseUrlFile,
        statePath: join(cwd, "state"),
      };
      const lost: Fault = {
        begin: () =>
          proxy.breakAt({ at: "COMMIT\0", how: "answer-lost", alone: true }),
        end: () =>
          proxy.breakAt({ at: "nothing any more", how: "request-lost" }),
        needs: ["nothing"],
      };
      await breakAndSettle(
        program,
        overrides,
        point === LOST ? lost : fullAt(cwd, point),
      );
    });
  },
  90_000,
);
