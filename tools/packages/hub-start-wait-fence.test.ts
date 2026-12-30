// The installed Hub when a start meets a cut-off session holding the decisions
// lock or another Hub that already serves: it waits and never takes the fence.
import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withProgram } from "./hub-program-install.ts";
import {
  address,
  holdLock,
  pausesOf,
  postgresStore,
  provision,
  readiness,
  saying,
  until,
  watchBackoff,
} from "./hub-start-wait-fixture.ts";

test.skipIf(!address)(
  "a start waits for the cut-off session that holds the lock",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { serve, clock } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const says = watchBackoff(program);
      const { held, letGo, session, close } = holdLock(direct);
      try {
        await Promise.race([held, session]);
        let served = false;
        const start = serve(
          async ({ feed }) => {
            served = true;
            expect(await readiness(feed)).toBe(200);
          },
          { overrides, ...says, startMs: 60_000 },
        );
        await Promise.race([start, says.wait(5_000)]);
        expect(served).toBe(false);
        letGo();
        expect(await session).toBe(1);
        // Make the next check while the lock is free and the session is still
        // open. It must schedule another wait for that same session.
        clock.set(5_000);
        await Promise.race([start, says.wait(15_000)]);
        expect(served).toBe(false);
        await close();
        clock.set(20_000);
        expect(pausesOf(await start)).toEqual([
          expect.objectContaining({ needs: "nothing", problem: "55P03" }),
        ]);
        expect(says.recorded().slice(0, 3)).toEqual([1_000, 5_000, 15_000]);
        expect(served).toBe(true);
      } finally {
        letGo();
        await close();
      }
    });
  },
  120_000,
);

test.skipIf(!address)(
  "a start that waited never takes the store from a Hub that serves meanwhile",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, config, runBeside, serve } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const databaseUrlFile = join(cwd, "direct");
      writeFileSync(databaseUrlFile, direct, { mode: 0o600 });
      store.shut();
      const says = saying(program);
      const waits = runBeside("start", {
        overrides: { ...overrides, listeners: { ...config.listeners } },
        ...says,
      });
      await until("the start waits", () => existsSync(says.env.SAID));
      await serve(
        async ({ feed }) => {
          expect(await readiness(feed)).toBe(200);
          store.open();
          const { exitCode, stderr } = await waits;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
        },
        { overrides: { ...overrides, databaseUrlFile } },
      );
    });
  },
  120_000,
);

test.skipIf(!address).each([
  ["fails", true],
  ["goes on", false],
] as const)(
  "a start whose try %s never takes the store from a Hub that started during it",
  async (_what, fails) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, config, runBeside, serve } = program;
      await provision(program, overrides);
      await serve(async () => undefined, { overrides });
      const databaseUrlFile = join(cwd, "direct");
      writeFileSync(databaseUrlFile, direct, { mode: 0o600 });
      await until("the first Hub is gone", () => !store.isAsked());
      store.silence();
      const says = saying(program);
      const tries = runBeside("start", {
        overrides: { ...overrides, listeners: { ...config.listeners } },
        ...says,
      });
      await until("the start asks the server", store.isAsked);
      await serve(
        async ({ feed }) => {
          store.shut();
          if (fails)
            await Promise.race([
              tries,
              until("the start waits", () => existsSync(says.env.SAID)),
            ]);
          store.open();
          const { exitCode, stderr } = await tries;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
        },
        { overrides: { ...overrides, databaseUrlFile } },
      );
    });
  },
  120_000,
);

/** While the file is there, the flush of the log stands still, with the
 * decision and its lock open. */
const STANDS_STILL = `const fs = require("node:fs");
const { fsync } = fs;
fs.fsync = (fd, done) => {
  const name = fs.readlinkSync("/proc/self/fd/" + fd);
  const wait = () =>
    fs.existsSync(process.env.STILL) ? setTimeout(wait, 20) : fsync(fd, done);
  if (!name.endsWith("recovery-log.sqlite-wal") || !fs.existsSync(process.env.STILL)) return fsync(fd, done);
  fs.writeFileSync(process.env.STILL + ".now", "");
  wait();
};
`;

test.skipIf(!address)(
  "a start beside a Hub whose decision is still open leaves that Hub its fence",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides } = store;
      const { cwd, config, runBeside, serve, enrollment, clock } = program;
      await provision(program, overrides);
      const still = join(cwd, "still");
      const preload = join(cwd, "still.js");
      writeFileSync(preload, STANDS_STILL);
      const says = saying(program);
      // Its own free ports, not those that the first Hub gets.
      const listeners = { ...config.listeners };
      clock.set(-360_000);
      await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          writeFileSync(still, "");
          const decision = dispatcher.host("restart");
          await until("a decision is open", () => existsSync(`${still}.now`));
          const second = runBeside("start", {
            overrides: { ...overrides, listeners },
            ...says,
          });
          await until("the second start waits", () =>
            existsSync(says.env.SAID),
          );
          rmSync(still);
          await decision;
          const { exitCode, stderr } = await second;
          expect(exitCode).toBe(1);
          expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
            "recovery-unsafe: another Hub used this store",
          );
          expect(await readiness(feed)).toBe(200);
          expect(await dispatcher.host("status")).toMatchObject({
            grantRevision: 2,
          });
        },
        { overrides, preload, env: { STILL: still } },
      );
    });
  },
  120_000,
);

test.skipIf(!address)(
  "a start that finds the lock held stops no Hub that serves",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { config, runBeside, serve, enrollment, clock } = program;
      await provision(program, overrides);
      const says = saying(program);
      // Its own free ports, not those that the first Hub gets.
      const listeners = { ...config.listeners };
      clock.set(-360_000);
      await serve(
        async ({ host, feed }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          await dispatcher.join();
          // As a decision that is not in the log yet.
          const { held, letGo, session, close } = holdLock(direct);
          try {
            await Promise.race([held, session]);
            const second = runBeside("start", {
              overrides: { ...overrides, listeners },
              ...says,
            });
            await Promise.race([
              second,
              until("the second start waits", () => existsSync(says.env.SAID)),
            ]);
            // The fence is still the first one's.
            expect(await readiness(feed)).toBe(200);
            letGo();
            await session;
            await dispatcher.host("restart");
            const { exitCode, stderr } = await second;
            expect(exitCode).toBe(1);
            expect(stderr.trimEnd().split("\n").at(-1)).toStartWith(
              "recovery-unsafe: another Hub used this store",
            );
            expect(await readiness(feed)).toBe(200);
          } finally {
            letGo();
            await close();
          }
        },
        { overrides },
      );
    });
  },
  120_000,
);
