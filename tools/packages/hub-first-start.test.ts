// What a kill or a power failure during the very first start of the installed
// Hub leaves, and that a store which acknowledged a change is never taken for it.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type Program,
  provisionAnchor,
  withProgram,
} from "./hub-program-install.ts";

const address = process.env.JIG_HUB_POSTGRES_TEST_URL;

/** Loaded into `provision`. It kills the program before step `KILL_AT`. A small
 * cache makes SQLite write a transaction to the file before its commit, as a
 * large one does, so a kill inside it leaves pages and a journal. */
const KILL_PRELOAD = `
const fs = require("node:fs");
const { Database } = require("bun:sqlite");
let left = Number(process.env.KILL_AT);
const step = () => { if (--left === 0) process.kill(process.pid, "SIGKILL"); };
for (const name of ["linkSync", "rmSync", "fsyncSync", "renameSync"]) {
  const call = fs[name];
  fs[name] = (...given) => { step(); return call(...given); };
}
for (const name of ["run", "exec"]) {
  const call = Database.prototype[name];
  Database.prototype[name] = function (sql, ...rest) {
    step();
    const result = call.call(this, sql, ...rest);
    if (/foreign_keys/i.test(sql)) call.call(this, "PRAGMA cache_size=1");
    return result;
  };
}
`;

const logs = [
  { log: "a file", anchored: false },
  { log: "PostgreSQL", anchored: true },
] as const;

async function withLog(
  anchored: boolean,
  check: (hub: ReturnType<typeof opened>) => Promise<void>,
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
    await check(opened(program, anchored));
  });
}

function opened(program: Program, anchored: boolean) {
  const { cwd, run, runBeside, serve, enrollment, clock } = program;
  const at = (name: string) => join(cwd, name);
  const overrides = anchored
    ? {}
    : {
        recoveryLogPath: at("recovery-log.sqlite"),
        recoveryCopyPath: at("recovery-copy.sqlite"),
        recoveryUrlFile: undefined,
        recoveryOperatorUrlFile: undefined,
      };
  const store = /^(hub|recovery-(log|copy))\.sqlite/;
  const stored = () =>
    Object.fromEntries(
      readdirSync(cwd, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map(({ name }) => name)
        .filter((name) => store.test(name) && !name.endsWith("-shm"))
        .sort()
        .map((name) => [name, Bun.hash(readFileSync(at(name))).toString()]),
    );

  /** Leave a transaction as a kill does: some of its pages in the file, and the
   * journal that undoes them. `from` is where the transaction began. */
  function cutOff(from: "nothing" | "the whole") {
    const whole = new Database(at("hub.sqlite"));
    const schema = whole
      .query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*'",
      )
      .all();
    whole.close(true);
    const draft = at("cut");
    rmSync(draft, { force: true });
    if (from === "the whole") copyFileSync(at("hub.sqlite"), draft);
    const db = new Database(draft, { create: true });
    db.run("PRAGMA journal_mode=DELETE");
    db.run("PRAGMA cache_size=1");
    db.run("BEGIN IMMEDIATE");
    if (from === "nothing") for (const { sql } of schema) db.run(sql);
    else {
      db.run("CREATE TABLE filler (x)");
      for (let row = 0; row < 40; row += 1)
        db.run("INSERT INTO filler VALUES (zeroblob(4000))");
    }
    const files = ["", "-journal"].map(
      (suffix) => [suffix, readFileSync(draft + suffix)] as const,
    );
    db.run("ROLLBACK");
    db.close(true);
    rmSync(draft);
    return {
      /** Put both files, or only the journal, in the place of the store's. */
      place(only?: "journal") {
        for (const [suffix, bytes] of files)
          if (!only || suffix) writeFileSync(at(`hub.sqlite${suffix}`), bytes);
        rmSync(at("hub.sqlite-shm"), { force: true });
      },
    };
  }

  /** Follow the refusal: move the two files away and provision again. */
  function takeStep(output: string) {
    const names = ["hub.sqlite", "hub.sqlite-journal"];
    for (const name of names) expect(output).toContain(at(name));
    expect(output).toContain("main.js provision");
    mkdirSync(at("away"), { recursive: true });
    for (const name of names) renameSync(at(name), at(join("away", name)));
    run("provision", overrides);
  }

  let joined = false;
  return {
    at,
    cutOff,
    takeStep,
    stored,
    provision: () => run("provision", overrides),
    restore: () => run("restore", overrides),
    refused: (action: string, error: string) => run(action, overrides, error),
    /** Provision, and be killed before step `kill`, if there are so many. */
    async provisionKilledAt(kill: number) {
      const preload = at("kill.js");
      writeFileSync(preload, KILL_PRELOAD);
      const { exitCode } = await runBeside("provision", {
        overrides,
        preload,
        env: { KILL_AT: String(kill) },
      });
      return exitCode !== 0;
    },
    /** Serve, and acknowledge a change. */
    serves: () =>
      serve(
        async ({ host }) => {
          clock.set(0);
          const dispatcher = enrollment(host);
          if (!joined) await dispatcher.join();
          joined = true;
          await dispatcher.host("restart");
        },
        { overrides },
      ),
    beginQuarantine: () => clock.set(-360_000),
  };
}

for (const { log, anchored } of logs) {
  const run = test.skipIf(anchored && !address);

  run(
    `provisioning that is killed at any step can be run again, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        let kills = 0;
        while (await hub.provisionKilledAt(kills + 1)) {
          kills += 1;
          // Either there is no database yet, or it is whole.
          expect(existsSync(hub.at("hub.sqlite-journal"))).toBe(false);
          if (!existsSync(hub.at("hub.sqlite"))) continue;
          using db = new Database(hub.at("hub.sqlite"), { readonly: true });
          expect(db.query("SELECT p FROM partition_head").all()).toHaveLength(
            2,
          );
        }
        expect(kills).toBeGreaterThan(10);
        hub.beginQuarantine();
        await hub.serves();
      });
    },
    60_000,
  );

  run(
    `a first start that was cut off is refused with its files and the step that repairs it, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        hub.provision();
        // An earlier release was cut off in provisioning, or in its first start.
        for (const from of ["nothing", "the whole"] as const) {
          hub.cutOff(from).place();
          const before = hub.stored();
          hub.refused("provision", "unfinished-first-start");
          const output = hub.refused("start", "unfinished-first-start");
          expect(hub.stored()).toEqual(before);
          hub.takeStep(output);
        }
        hub.beginQuarantine();
        await hub.serves();
      });
    },
    60_000,
  );

  run(
    `a store that acknowledged a change is never made anew beside a journal, with the log in ${log}`,
    async () => {
      await withLog(anchored, async (hub) => {
        const { at } = hub;
        hub.provision();
        const journal = hub.cutOff("nothing");
        hub.beginQuarantine();
        await hub.serves();
        const files = Object.keys(hub.stored());
        const kept = files.map(
          (name) => [name, readFileSync(at(name))] as const,
        );
        /** Beside an old journal, and without these files, both refuse it. */
        const refusedWithout = (names: readonly string[]) => {
          journal.place("journal");
          const away = names.filter((name) => existsSync(at(name)));
          for (const name of away) renameSync(at(name), at(`kept-${name}`));
          const before = hub.stored();
          for (const action of ["start", "provision"])
            expect(hub.refused(action, "storage-unavailable")).not.toContain(
              "unfinished-first-start",
            );
          expect(hub.stored()).toEqual(before);
          for (const name of away) renameSync(at(`kept-${name}`), at(name));
        };
        const refusedAsUsed = () => {
          for (const action of ["start", "provision"])
            expect(hub.refused(action, "storage-unavailable")).not.toContain(
              "unfinished-first-start",
            );
        };
        refusedWithout([]);
        refusedWithout(["hub.sqlite-run"]);
        refusedWithout(["hub.sqlite-run", "hub.sqlite-wal"]);
        // The database is cut short too, and the count of its commits is gone.
        const damage = () => {
          truncateSync(at("hub.sqlite"), 20_000);
          for (const name of ["hub.sqlite-run", "hub.sqlite-wal"])
            rmSync(at(name), { force: true });
          journal.place("journal");
        };
        damage();
        if (anchored) {
          // Only the log's server knows that this Hub served. The step is safe
          // all the same: the new database is refused until a restore.
          hub.takeStep(hub.refused("start", "unfinished-first-start"));
          hub.refused("start", "restore-required");
          hub.restore();
        } else {
          refusedAsUsed();
          // The log lost its last writes, and only its copy has the run.
          const wal = at("recovery-log.sqlite-wal");
          renameSync(wal, at("kept-wal"));
          refusedAsUsed();
          rmSync(at("recovery-log.sqlite-shm"), { force: true });
          renameSync(at("kept-wal"), wal);
          rmSync(at("hub.sqlite-journal"));
          for (const [name, bytes] of kept)
            if (name.startsWith("hub.")) writeFileSync(at(name), bytes);
        }
        await hub.serves();
        if (anchored) return;
        // A log that was moved is refused from then on, so this comes last.
        const logs = readdirSync(at(".")).filter((name) =>
          name.startsWith("recovery-"),
        );
        refusedWithout(
          logs
            .filter((name) => name.startsWith("recovery-log"))
            .concat("hub.sqlite-run"),
        );
        // The disk of the log and its copy is not mounted: that comes first.
        damage();
        const note = "recovery-copy.sqlite-note";
        for (const name of logs)
          if (name !== note) renameSync(at(name), at(`kept-${name}`));
        // What a lost copy left behind is a sign of use too.
        refusedAsUsed();
        renameSync(at(note), at(`kept-${note}`));
        const output = hub.refused("start", "unfinished-first-start");
        for (const name of ["recovery-log.sqlite", "recovery-copy.sqlite"])
          expect(output).toContain(at(name));
        expect(output).toContain("first mount its disk");
        for (const name of logs) renameSync(at(`kept-${name}`), at(name));
        refusedAsUsed();
      });
    },
    60_000,
  );
}
