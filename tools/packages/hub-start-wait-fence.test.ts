// A starting Hub waits for the deciding session and keeps another Hub’s fence intact.
import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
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
