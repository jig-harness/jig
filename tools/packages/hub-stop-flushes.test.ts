// What a stop of the installed Hub waits for on its disk, and what a kill or a
// power cut in the middle of it leaves for the next start.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import {
  type Program,
  provisionAnchor,
  shareProgramBuilds,
} from "./hub-program-install.ts";
import { FLUSH_PRELOAD } from "./hub-flush-preload.ts";
import { within } from "./hub-server-inbox.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;
const withProgram = shareProgramBuilds();

type Env = Record<
  "FLUSH_FROM" | "FLUSH_MS" | "FLUSH_KILL" | "FLUSH_FOLD",
  string
>;

async function opened(program: Program, recovery?: object) {
  const { config, cwd, run, serve, runBeside, enrollment, clock } = program;
  const at = (name: string) => join(cwd, name);
  const overrides = {
    recoveryLogPath: recovery ? undefined : at("recovery-log.sqlite"),
    recoveryUrlFile: undefined,
    recoveryOperatorUrlFile: undefined,
    shutdownMs: 10_000,
    ...recovery,
  };
  const preload = at("flushes.js");
  writeFileSync(preload, FLUSH_PRELOAD);
  const flushEnv = (env: Partial<Env>) => ({
    FLUSH_LOG: at("flushes"),
    FLUSH_STOP: at("stop-now"),
    ...env,
  });
  const flushes = () =>
    readFileSync(at("flushes"), "utf8").trimEnd().split("\n").filter(Boolean);
  run("provision", overrides);
  clock.set(-360_000);
  let revision = 0;
  let joined = false;

  /** Serve, find every acknowledged change, make one more and stop. */
  async function cycle({
    limitMs = overrides.shutdownMs,
    beforeStop,
    ...env
  }: Partial<Env> & { limitMs?: number; beforeStop?: () => void } = {}) {
    writeFileSync(at("flushes"), "");
    let signal: unknown;
    await serve(
      async ({ host }) => {
        clock.set(0);
        const dispatcher = enrollment(host);
        if (!joined) await dispatcher.join();
        else
          expect(await dispatcher.host("status")).toMatchObject({
            grantRevision: revision,
          });
        joined = true;
        if (env.FLUSH_FOLD) writeFileSync(at("stop-now"), "");
        const reply = await dispatcher.host("restart");
        expect(reply.grantRevision).toBeGreaterThan(revision);
        revision = reply.grantRevision;
        beforeStop?.();
      },
      {
        overrides: { ...overrides, shutdownMs: limitMs },
        preload,
        env: flushEnv({ FLUSH_FROM: "stop", ...env }),
        async fault(child) {
          if (!env.FLUSH_FOLD) writeFileSync(at("stop-now"), "");
          expect(await within(child.exited, 20_000)).toBeDefined();
          signal = child.signalCode;
        },
      },
    );
    return { killed: signal === "SIGKILL", flushes: flushes() };
  }

  /** A start that is killed at flush `kill`, or stops once it has listened. */
  async function startKilledAt(kill: number) {
    writeFileSync(at("flushes"), "");
    writeFileSync(at("stop-now"), "");
    const { exitCode } = await runBeside("start", {
      overrides,
      preload,
      env: flushEnv({ FLUSH_FROM: "start", FLUSH_KILL: String(kill) }),
    });
    rmSync(at("stop-now"), { force: true });
    return exitCode;
  }

  /** What the recovery log in a file says of the last run's end. */
  function ended() {
    using db = new Database(at("recovery-log.sqlite"), { readonly: true });
    return db
      .query("SELECT stopped_commits FROM recovery_run")
      .values()[0]?.[0];
  }
  return { at, cycle, startKilledAt, ended, database: config.databasePath };
}

const stamps = (files: readonly string[]) =>
  files.map((file) => {
    const { ino, ctimeNs, size } = statSync(file, { bigint: true });
    return `${basename(file)} ${ino} ${ctimeNs} ${size}`;
  });

const logs = [
  { log: "a file", anchored: false },
  { log: "PostgreSQL", anchored: true },
] as const;

async function withLog(
  anchored: boolean,
  check: (hub: Awaited<ReturnType<typeof opened>>) => Promise<void>,
) {
  await using anchor = anchored
    ? await provisionAnchor(address ?? "")
    : undefined;
  await withProgram(async (program) => {
    const at = (name: string) => join(program.cwd, name);
    if (anchor) {
      writeFileSync(at("anchor"), anchor.writer, { mode: 0o600 });
      writeFileSync(at("operator"), anchor.operator, { mode: 0o600 });
    }
    await check(
      await opened(
        program,
        anchor && {
          recoveryUrlFile: at("anchor"),
          recoveryOperatorUrlFile: at("operator"),
        },
      ),
    );
  });
}

for (const { log, anchored } of logs) {
  test.skipIf(anchored && !address)(
    `a stop flushes only what records its end, and the next start folds, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        const logFiles = ["recovery-log.sqlite", "recovery-log.sqlite-note"];
        const settled = ["hub.sqlite", ...(anchored ? [] : logFiles)].map(
          hub.at,
        );
        const sizes: number[] = [];
        for (let run = 0; run < 8; run += 1) {
          let before: string[] = [];
          const stopped = await hub.cycle({
            beforeStop: () => (before = stamps(settled)),
          });
          expect(stopped).toEqual({
            killed: false,
            flushes: [
              "before COMMIT hub.sqlite",
              "after COMMIT hub.sqlite",
              ...(anchored
                ? []
                : [
                    "before COMMIT recovery-log.sqlite",
                    "after COMMIT recovery-log.sqlite",
                    "recovery-log.sqlite-wal",
                  ]),
              "hub.sqlite-wal",
              "hub.sqlite-run",
            ],
          });
          expect(stamps(settled)).toEqual(before);
          const file = anchored ? "hub.sqlite-wal" : "recovery-log.sqlite-wal";
          sizes.push(statSync(hub.at(file)).size);
        }
        // Each start folds what the run before it left, so many short runs do
        // not add up.
        const [, second = 0, ...later] = sizes;
        expect(second).toBeGreaterThan(0);
        for (const size of later) expect(size).toBeLessThan(second * 1.5);
      });
    },
    60_000,
  );

  test.skipIf(anchored && !address)(
    `a kill at any flush of a stop or of the next start loses nothing, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        let stopPoints = 0;
        while ((await hub.cycle({ FLUSH_KILL: String(stopPoints + 1) })).killed)
          stopPoints += 1;
        expect(stopPoints).toBe(anchored ? 4 : 7);
        // The start after such a kill, itself killed at each of its flushes.
        let startPoints = 0;
        while ((await hub.startKilledAt(startPoints + 1)) === 137)
          startPoints += 1;
        expect(startPoints).toBeGreaterThan(anchored ? 4 : 14);
        expect((await hub.cycle()).killed).toBe(false);
      });
    },
    120_000,
  );

  test.skipIf(anchored && !address)(
    `a power cut during a stop loses nothing, whatever reached the disk, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        const { at } = hub;
        const [wal, count, logWal] = [
          "hub.sqlite-wal",
          "hub.sqlite-run",
          "recovery-log.sqlite-wal",
        ].map(at) as [string, string, string];
        const files = anchored ? [wal, count] : [wal, count, logWal];
        // The count is written only once the database's own commit is flushed.
        const kept = [
          [],
          [wal],
          [wal, count],
          ...(anchored ? [] : [[logWal], [wal, logWal], [wal, count, logWal]]),
        ];
        for (const reached of kept) {
          let durable: Buffer[] = [];
          expect(
            await hub.cycle({
              beforeStop: () =>
                (durable = files.map((file) => readFileSync(file))),
            }),
          ).toMatchObject({ killed: false });
          for (const [i, file] of files.entries()) {
            const before = durable[i] ?? Buffer.alloc(0);
            if (reached.includes(file)) continue;
            writeFileSync(file, before);
            truncateSync(file, before.length);
          }
          for (const file of ["hub.sqlite-shm", "recovery-log.sqlite-shm"])
            rmSync(at(file), { force: true });
        }
        // Each round has found every change that the rounds before it made.
        expect(await hub.cycle()).toMatchObject({ killed: false });
      });
    },
    120_000,
  );
}

test("a run counts as ended after a stop with slow flushes, and after one that met its limit in them", async () => {
  await withProgram(async (program) => {
    const hub = await opened(program);
    expect((await hub.cycle({ FLUSH_MS: "400" })).killed).toBe(false);
    expect(hub.ended()).toBeNumber();
    const late = await hub.cycle({ FLUSH_MS: "9000", limitMs: 1_500 });
    expect(late.killed).toBe(true);
    expect(hub.ended()).toBeNumber();
    expect((await hub.cycle()).killed).toBe(false);
  });
}, 60_000);

test("a stop that arrives in the middle of a fold answers, ends the run and loses nothing", async () => {
  await withProgram(async (program) => {
    const hub = await opened(program);
    expect((await hub.cycle()).killed).toBe(false);
    const stopped = await hub.cycle({ FLUSH_FOLD: "500" });
    expect(stopped.killed).toBe(false);
    expect(stopped.flushes.slice(0, 2)).toEqual([
      "SIGTERM",
      "after wal_checkpoint hub.sqlite",
    ]);
    expect(hub.ended()).toBeNumber();
    expect((await hub.cycle()).killed).toBe(false);
  });
}, 60_000);
