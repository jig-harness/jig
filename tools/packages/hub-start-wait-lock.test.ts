// A starting Hub leaves the serving Hub its fence during an open decision.
import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withProgram } from "./hub-program-install.ts";
import {
  address,
  holdLock,
  postgresStore,
  provision,
  readiness,
  saying,
  until,
} from "./hub-start-wait-fixture.ts";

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
