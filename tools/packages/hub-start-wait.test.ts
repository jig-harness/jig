// The installed Hub when it starts while PostgreSQL is away, answers late,
// refuses a wrong login, or is stopped while waiting.
import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { withProgram } from "./hub-program-install.ts";
import {
  address,
  pausesOf,
  postgresStore,
  provision,
  readiness,
  SAYS,
  saying,
  until,
  watchBackoff,
} from "./hub-start-wait-fixture.ts";

test.skipIf(!address).each([
  ["database", { database: true, log: false }],
  ["log", { database: false, log: true }],
  ["database and log", { database: true, log: true }],
] as const)(
  "a start whose %s in PostgreSQL is away waits and then serves",
  async (_what, where) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, where);
      const { overrides } = store;
      const { serve, clock } = program;
      await provision(program, overrides);
      await serve(async ({ feed }) => expect(await readiness(feed)).toBe(200), {
        overrides,
      });
      store.shut();
      const says = watchBackoff(program);
      const start = serve(
        async ({ feed }) => expect(await readiness(feed)).toBe(200),
        { overrides, ...says, startMs: 60_000 },
      );
      const back = says.wait(5_000).then(() => {
        // Both the first attempt and its first retry met the outage.
        store.open();
        clock.set(5_000);
      });
      const [lines] = await Promise.all([start, back]);
      expect(says.recorded().slice(0, 2)).toEqual([1_000, 5_000]);
      expect(pausesOf(lines)).toEqual([
        expect.objectContaining({ needs: "nothing" }),
      ]);
      expect(await Bun.file(says.env.SAID).text()).toContain(
        "PostgreSQL is away",
      );
    });
  },
  120_000,
);

test.skipIf(!address)(
  "the log of a start whose PostgreSQL answered late can be read",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: false,
        log: true,
      });
      const { overrides } = store;
      await provision(program, overrides);
      await until("provision releases its sessions", () => !store.isAsked());
      store.silence();
      const start = program.serve(
        async ({ feed }) => expect(await readiness(feed)).toBe(200),
        { overrides, startMs: 60_000 },
      );
      const answers = until("a session of the start", store.isAsked)
        // The first attempt gives up after five seconds.
        .then(() => Bun.sleep(6_000))
        .then(store.open);
      const [lines] = await Promise.all([start, answers]);
      expect(pausesOf(lines)).toContainEqual(
        expect.objectContaining({ needs: "nothing" }),
      );
    });
  },
  120_000,
);

test.skipIf(!address).each([
  ["password", "28P01"],
  ["database", "3D000"],
  ["database that was dropped just now", "57P04"],
] as const)(
  "a start with a wrong %s ends at once",
  async (what, code) => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides, direct } = store;
      const { cwd, runBeside } = program;
      await provision(program, overrides);
      const url = new URL(direct);
      if (what === "database") url.pathname = "/not_there";
      await using refusing = what === "database" ? null : await refusal(code);
      if (refusing) url.port = String(refusing.port);
      const databaseUrlFile = join(cwd, "wrong");
      writeFileSync(databaseUrlFile, url.href, { mode: 0o600 });
      const began = performance.now();
      const { exitCode, stderr } = await runBeside("start", {
        overrides: { ...overrides, databaseUrlFile },
      });
      expect({ exitCode, stderr }).toMatchObject({ exitCode: 1 });
      expect(performance.now() - began).toBeLessThan(10_000);
      expect(stderr.trimEnd().split("\n").at(-1)).toBe(
        `storage-unavailable: startup.verify failed with ${code}`,
      );
      expect(stderr).not.toContain("This start");
    });
  },
  120_000,
);

/** A server that refuses every session with `code`. The disposable one trusts
 * every login. */
async function refusal(code: string) {
  const fields = Buffer.from(`SFATAL\0VFATAL\0C${code}\0Mrefused\0\0`);
  const head = Buffer.alloc(5);
  head.write("E");
  head.writeInt32BE(fields.length + 4, 1);
  const server = createServer((client) => {
    client.on("error", () => client.destroy());
    client.once("data", () => client.end(Buffer.concat([head, fields])));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: (server.address() as AddressInfo).port,
    [Symbol.asyncDispose]: async () => {
      await new Promise((done) => server.close(done));
    },
  };
}

test.skipIf(!address)(
  "a stop ends a start that waits at once",
  async () => {
    await withProgram(async (program) => {
      await using store = await postgresStore(program, {
        database: true,
        log: false,
      });
      const { overrides } = store;
      const { runBeside } = program;
      await provision(program, overrides);
      store.shut();
      const says = saying(program);
      const preload = `${says.preload}.stop.js`;
      // The program ends itself as its service manager would.
      writeFileSync(
        preload,
        `${SAYS}setInterval(() => {
  if (require("node:fs").existsSync(process.env.SAID)) process.kill(process.pid, "SIGTERM");
}, 50);`,
      );
      const began = performance.now();
      const { exitCode } = await runBeside("start", {
        overrides,
        preload,
        env: says.env,
      });
      expect(exitCode).toBe(143);
      expect(performance.now() - began).toBeLessThan(12_000);
    });
  },
  120_000,
);
