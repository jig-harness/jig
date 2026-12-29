// The installed Hub when one write of a decision fails with its database or
// recovery log in PostgreSQL: it pauses, decides nothing while that lasts,
// ends itself once a start is sure to go on, and that start settles the open
// decision once.
import { test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  breakAndSettle,
  type Fault,
  fullAt,
  logAt,
  TAKEN,
  takenOver,
} from "./hub-pause-program-fixture.ts";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";
import { cutProxy } from "./postgres-cut-proxy.ts";
import { disposableDatabase } from "./postgres-test-database.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** The program's configuration with its database in PostgreSQL and its log in
 * a file, and the proxy between it and the server. */
async function postgresDatabase({ cwd }: Program) {
  const database = await disposableDatabase(
    address ?? "",
    "storage",
    ["hub_store"],
    "C",
  );
  try {
    await database.owner.unsafe(
      `ALTER DATABASE ${database.url.pathname.slice(1)} OWNER TO hub_store`,
    );
    const databaseUrlFile = join(cwd, "database");
    const proxy = await cutProxy(database.login("hub_store"));
    writeFileSync(databaseUrlFile, proxy.url.href, { mode: 0o600 });
    mkdirSync(join(cwd, "log"), { mode: 0o700 });
    return {
      proxy,
      overrides: {
        ...logAt(join(cwd, "log", "recovery-log.sqlite")),
        databasePath: undefined,
        databaseUrlFile,
        statePath: join(cwd, "state"),
      },
      async [Symbol.asyncDispose]() {
        await proxy[Symbol.asyncDispose]();
        await database[Symbol.asyncDispose]();
      },
    };
  } catch (error) {
    await database[Symbol.asyncDispose]();
    throw error;
  }
}

/** The program's configuration with its log in PostgreSQL. */
async function postgresLog({ config }: Program) {
  const anchor = await provisionAnchor(address ?? "");
  writeFileSync(config.recoveryUrlFile, anchor.writer);
  writeFileSync(config.recoveryOperatorUrlFile, anchor.operator);
  return {
    overrides: {},
    [Symbol.asyncDispose]: anchor[Symbol.asyncDispose],
  };
}

test.skipIf(!address).each([
  ["database", postgresDatabase, "commit recovery-log.sqlite"],
  ["log", postgresLog, "flush hub.sqlite-wal"],
] as const)(
  `${TAKEN}: %s in PostgreSQL`,
  async (_what, open, point) => {
    await withProgram(async (program) => {
      await using store = await open(program);
      await takenOver(program, store.overrides, point);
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
      await using store = await postgresDatabase(program);
      const { proxy, overrides } = store;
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
        point === LOST ? lost : fullAt(program.cwd, point),
      );
    });
  },
  90_000,
);
