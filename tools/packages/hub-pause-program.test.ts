// The installed Hub when one write of a decision fails on local files, mostly
// on a full disk: it pauses, decides nothing while that lasts, ends itself
// once a start is sure to go on, and that start settles the open decision
// once. PostgreSQL cases live in `hub-pause-program-postgres.test.ts`.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { LEAST_RUN_MS } from "../../packages/hub/src/program/pause-watch.ts";
import {
  breakAndSettle,
  FULL_DISK,
  fullAt,
  fullIn,
  logAt,
  readiness,
  TAKEN,
  takenOver,
  toldNeeds,
} from "./hub-pause-program-fixture.ts";
import { type Program, withProgram } from "./hub-program-install.ts";

test.each([
  "commit recovery-log.sqlite",
  "flush recovery-log.sqlite-wal",
  "decision: commit hub.sqlite",
  "decision: flush hub.sqlite-wal",
  "commit hub.sqlite",
  "flush hub.sqlite-wal",
  "once: decision: commit hub.sqlite",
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
  [
    "installed package was changed on the disk",
    "package-incompatible",
    ({ cwd }: Program) => appendFileSync(join(cwd, "hub/package.json"), " "),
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

test(`${TAKEN}: files`, async () => {
  await withProgram(async (program) => {
    const overrides = logAt(join(program.cwd, "recovery-log.sqlite"));
    await takenOver(program, overrides, "commit recovery-log.sqlite");
  });
}, 90_000);

test("a start that meets a full disk waits as long as a service manager wants, and then ends", async () => {
  await withProgram(async (program) => {
    const { cwd, run, runBeside, serve, clock } = program;
    const overrides = logAt(join(cwd, "recovery-log.sqlite"));
    const preload = join(cwd, "full.js");
    writeFileSync(preload, FULL_DISK);
    run("provision", overrides);
    clock.set(0);
    clock.movesTimers();
    writeFileSync(fullIn(cwd), "commit recovery-log.sqlite");
    let ended: Awaited<ReturnType<typeof runBeside>> | undefined;
    const start = runBeside("start", {
      overrides,
      preload,
      env: { FULL_FILE: fullIn(cwd) },
    }).then((end) => (ended = end));
    // One that does not wait is over within a second.
    await Bun.sleep(4_000);
    expect(ended).toBeUndefined();
    clock.set(LEAST_RUN_MS);
    const { exitCode, stderr } = await start;
    expect(exitCode).toBe(1);
    expect(stderr).toContain('"needs":"room"');
    expect(stderr.trimEnd().split("\n").at(-1)).toStartWith("log-full: ");
    rmSync(fullIn(cwd));
    await serve(async ({ feed }) => expect(await readiness(feed)).toBe(200), {
      overrides,
    });
  });
}, 90_000);
