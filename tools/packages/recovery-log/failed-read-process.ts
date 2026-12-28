// Fails one read of a used Hub's files, each one in turn: while the Hub, paused
// by a failed write, looks whether a start would succeed, or while a start or a
// backup reads the Hub's own database. It runs with `full-disk.c` loaded and
// prints what came of each.
import { dlopen } from "bun:ffi";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { HubClock } from "../../../packages/hub/src/core/clock.ts";
import {
  atStep,
  diagnostic,
} from "../../../packages/hub/src/program/failure.ts";
import { requireProvisioned } from "../../../packages/hub/src/program/installed.ts";
import {
  LEAST_RUN_MS,
  LONGEST_PROOF_MS,
  watchPause,
} from "../../../packages/hub/src/program/pause-watch.ts";
import {
  connectRecovery,
  proveRecovery,
  requireWholeLog,
} from "../../../packages/hub/src/program/recovery.ts";
import { noteChanged } from "../../../packages/hub/src/recovery-log/sqlite-place.ts";
import { FixtureRequestError } from "./fixture.ts";
import { nextStart, VIEWERS } from "./lost-flush-hub.ts";

/** What is wrong with the store for good, beside the read that fails. */
export type Damage =
  | "nothing"
  | "pages"
  | "copy-pages"
  | "note"
  | "copy-note"
  | "older-log";

export interface PausedLook {
  /** The codes of the looks, one after another. */
  readonly looks: readonly string[];
  readonly ended: boolean;
  /** What the pause asked for in the end. */
  readonly needs: string | undefined;
  /** The files that changed while the log was in doubt. */
  readonly wrote: readonly string[];
}

export interface DatabaseRead {
  readonly refused: string | undefined;
  readonly next: string | undefined;
}

const [task = "", what = "", root = "", disk = ""] = process.argv.slice(2);
const { symbols } = dlopen(disk, {
  fail_read: { args: ["cstring", "i32", "i32"], returns: "void" },
  disk_calls: { args: [], returns: "i32" },
});
const directory = mkdtempSync(join(root, `${task}-${what}-`));
const at = (name: string) => join(directory, name);
const failRead = (file: string, call: number, stays = false) =>
  symbols.fail_read(Buffer.from(`${at(file)}\0`), call, Number(stays));

const source = { logPath: at("log.sqlite"), copyPath: at("copy.sqlite") };
const storage = {
  databasePath: at("hub.sqlite"),
  instance: {
    instanceId: "hub",
    generation: 1,
    manifestDigest: "a".repeat(64),
  },
  registrySources: [],
  pickupLabels: [],
  repositories: [],
  sourceInstanceClaimKeys: false,
  spendCaps: new Map(),
};
const logger = { log: () => undefined };
const system: HubClock = {
  wallMs: Date.now,
  monotonicMs: () => performance.now(),
  sample: () => 0,
  sleep: async () => "elapsed",
};

const hub = await nextStart(directory, true);
await hub.provision();
let granted = 0;
async function change() {
  await using started = await hub.start();
  const found = started.revision(VIEWERS[0]);
  if (found !== granted)
    throw new FixtureRequestError(`${found}, not ${granted}`);
  granted = await started.grant(VIEWERS[0]);
}

const contents = () =>
  new Map(
    readdirSync(directory)
      .filter((name) => !name.endsWith("-shm"))
      .map((name) => [name, readFileSync(at(name)).toString("base64")]),
  );

function damage(kind: Damage, older: ReadonlyMap<string, Buffer>) {
  const file = kind.startsWith("copy-") ? "copy.sqlite" : "log.sqlite";
  if (kind.endsWith("note"))
    writeFileSync(at(`${file}-note`), "changed by another\n");
  if (kind.endsWith("pages")) {
    const pages = readFileSync(at(file));
    pages.fill(0x5a, 4096);
    writeFileSync(at(file), pages);
  }
  if (kind !== "older-log") return;
  for (const [name, bytes] of older) writeFileSync(at(name), bytes);
  // As after the snapshot of a disk, whose files keep their times.
  noteChanged(source.logPath);
}

/** Pauses, one for each read of a look that fails, and what each came to. */
async function pausedLooks(kind: Damage, older: ReadonlyMap<string, Buffer>) {
  const started = await connectRecovery(source, storage, system, logger);
  const { fence } = started.authority;
  if (kind !== "nothing") {
    await started[Symbol.asyncDispose]();
    damage(kind, older);
  }
  /** The looks of one pause. Time passes only in its waits. */
  async function pause(file: string, call: number, stays: boolean) {
    let now = 0;
    const looks: string[] = [];
    const wrote = new Set<string>();
    const over = Promise.withResolvers<boolean>();
    const clock: HubClock = {
      wallMs: () => now,
      monotonicMs: () => now,
      sample: () => 0,
      async sleep(ms, signal) {
        if (ms === LONGEST_PROOF_MS) {
          await new Promise((done) => signal?.addEventListener("abort", done));
          return "aborted";
        }
        now += ms;
        return "elapsed";
      },
    };
    let calls = 0;
    const watch = watchPause({
      clock,
      startedAtMs: -LEAST_RUN_MS,
      whenPaused: Promise.resolve({
        sinceMs: 1,
        reason: Object.assign(new Error("write"), { code: "EIO" }),
      }),
      async proveStart(isLogInDoubt) {
        const before = contents();
        if (looks.length === 0 || stays) failRead(file, call, stays);
        try {
          if (isLogInDoubt) requireWholeLog(source);
          await proveRecovery(source, storage, system, logger, fence, {});
          looks.push("proven");
        } catch (error) {
          looks.push(diagnostic(error).split(":")[0] ?? "");
          if (isLogInDoubt)
            for (const [name, bytes] of contents())
              if (before.get(name) !== bytes) wrote.add(name);
          throw error;
        } finally {
          calls ||= symbols.disk_calls();
          failRead(file, 0);
        }
      },
      onReport: ({ needs }) => {
        if (needs === "restart" || needs === "repair") over.resolve(false);
      },
      end: () => over.resolve(true),
    });
    const ended = await over.promise;
    const needs = watch.report()?.needs;
    await watch[Symbol.asyncDispose]();
    const look: PausedLook = { looks, ended, needs, wrote: [...wrote] };
    return { calls, look };
  }

  const met: PausedLook[] = [];
  for (const file of ["log.sqlite", "copy.sqlite"]) {
    const { calls, look } = await pause(file, 0, false);
    met.push(look);
    const step = kind === "nothing" ? 1 : 5;
    for (let call = 1; call <= calls; call += step)
      met.push((await pause(file, call, false)).look);
    // A disk that goes on refusing.
    if (kind === "nothing")
      for (let call = 1; call <= calls; call += 12)
        met.push((await pause(file, call, true)).look);
  }
  if (kind === "nothing") {
    await started[Symbol.asyncDispose]();
    await change();
  }
  return met;
}

/** What a start, as far as its recovery, or a backup says when one read of the
 * database fails, and then the next one. */
async function databaseReads() {
  const { writeBackup } = await import(
    "../../../packages/hub/src/storage/backup.ts"
  );
  const { Refusal } = await import(
    "../../../packages/hub/src/program/failure.ts"
  );
  const { DamagedDatabase } = await import(
    "../../../packages/hub/src/storage/connection.ts"
  );
  const { connectRehearsal } = await import(
    "../../../packages/hub/src/program/recovery.ts"
  );
  async function start() {
    try {
      await requireProvisioned(storage);
    } catch (error) {
      throw atStep("startup.verify", error);
    }
    try {
      await using _ = await connectRecovery(source, storage, system, logger);
    } catch (error) {
      throw atStep("startup.recovery", error);
    }
  }
  async function backup() {
    const target = at("backup.sqlite");
    rmSync(target, { force: true });
    try {
      await writeBackup(storage, target, (copy) =>
        connectRehearsal(source, copy, logger),
      );
    } catch (error) {
      if (existsSync(target)) throw new FixtureRequestError("left a backup");
      throw error instanceof DamagedDatabase
        ? Refusal.damaged(storage.databasePath, error)
        : error;
    }
  }
  const run = () =>
    (what === "backup" ? backup() : start()).then(
      () => undefined,
      (error) => diagnostic(error),
    );
  const met: DatabaseRead[] = [];
  failRead("hub.sqlite", 0);
  await run();
  const calls = symbols.disk_calls();
  // Every third place, and at another one after each change.
  for (let call = 1; call <= calls; call += 3) {
    failRead("hub.sqlite", call);
    const refused = await run();
    failRead("hub.sqlite", 0);
    const next = await run();
    met.push({ refused, next });
    if (call % 10 === 1) await change();
  }
  await change();
  return met;
}

await change();
const names = ["", "-wal", "-note"].map((suffix) => `log.sqlite${suffix}`);
const older = new Map(names.map((name) => [name, readFileSync(at(name))]));
await change();
if (task === "pause") {
  console.log(JSON.stringify(await pausedLooks(what as Damage, older)));
} else console.log(JSON.stringify(await databaseReads()));
