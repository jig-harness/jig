// Makes a recovery log or its copy on a disk that is full from one write,
// flush or name on, at each of them in turn, and then once more with room. It runs with
// `full-disk.c` loaded and prints what the second run could not repair.
import { dlopen } from "bun:ffi";
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { provisionHub } from "../../../packages/hub/src/program/provision.ts";
import {
  createSqliteRecoveryCopy,
  createSqliteRecoveryLog,
  openSqliteRecoveryCoordinator,
  openSqliteRecoveryLog,
  rebuildSqliteRecoveryLog,
} from "../../../packages/hub/src/recovery-log/sqlite.ts";
import { parseSweepPart, sweepRange } from "./failed-flush-process.ts";
import { FixtureRequestError, initialFence } from "./fixture.ts";
import { entry, readHead } from "./sqlite-process.ts";

/** What is made: both files of a new Hub, a copy of a log that holds changes,
 * or a lost log from its copy. */
export type Making = "new" | "copy" | "rebuild";
/** Whether only the named write fails (`once`) or it and every later write (`stays`). */
export type Mode = "once" | "stays";
export interface Outcome {
  readonly points: number;
  /** The inclusive 1-based range of places swept by this run. */
  readonly from: number;
  readonly to: number;
  /** How many first runs in this part were refused. */
  readonly refused: number;
  readonly unrepaired: readonly string[];
}

const { instanceId } = initialFence;

const filesIn = (directory: string) => {
  const logPath = join(directory, "recovery-log.sqlite");
  const copyPath = join(directory, "recovery-copy.sqlite");
  return { logPath, copyPath };
};

const provision = (directory: string) => {
  const { logPath, copyPath } = filesIn(directory);
  const instance = { instanceId, generation: 1, manifestDigest: "a" };
  const databasePath = join(directory, "hub.sqlite");
  return provisionHub({
    storage: { databasePath, instance },
    recoveryLogPath: logPath,
    recoveryCopyPath: copyPath,
  } as unknown as Parameters<typeof provisionHub>[0]);
};

/** Append to the log, and to its copy when there is one, as a Hub that serves.
 * Gives how many entries the log then holds. */
async function append(logPath: string, copyPath?: string) {
  const options = copyPath === undefined ? {} : { copyPath };
  let fence = initialFence;
  {
    using coordinator = openSqliteRecoveryCoordinator(logPath, options);
    const now = await coordinator.readCoordinator(instanceId);
    if (!now.ok) throw new FixtureRequestError(now.code);
    fence = now.value;
  }
  using log = openSqliteRecoveryLog(logPath, options);
  const head = await readHead(log, fence);
  const added = await log.append(entry(crypto.randomUUID(), head, fence));
  if (!added.ok) throw new FixtureRequestError(added.code);
  return added.value.seq;
}

/** What is there before the disk is full. */
async function prepare(making: Making, directory: string) {
  mkdirSync(directory, { mode: 0o700 });
  if (making === "new") return 0;
  const { logPath, copyPath } = filesIn(directory);
  createSqliteRecoveryLog(logPath, instanceId);
  if (making === "copy") return append(logPath);
  createSqliteRecoveryCopy(logPath, copyPath);
  const entries = await append(logPath, copyPath);
  for (const name of readdirSync(directory))
    if (name.startsWith("recovery-log")) rmSync(join(directory, name));
  return entries;
}

async function make(making: Making, directory: string) {
  const { logPath, copyPath } = filesIn(directory);
  if (making !== "rebuild") return provision(directory);
  const rebuilt = await rebuildSqliteRecoveryLog(logPath, copyPath, instanceId);
  if (!rebuilt.ok) throw new FixtureRequestError(rebuilt.code);
}

const codeOf = (error: unknown) =>
  error instanceof Error && "code" in error ? `${error.code}` : `${error}`;

/** The refusal of a step, or nothing. */
const refusalOf = (step: () => Promise<unknown>) =>
  step().then(() => undefined, codeOf);

async function sweep(
  making: Making,
  mode: Mode,
  part: number,
  parts: number,
  root: string,
  disk: string,
) {
  if (mode !== "once" && mode !== "stays")
    throw new FixtureRequestError(`unknown mode: ${String(mode)}`);
  const stays = mode === "stays";
  const { symbols } = dlopen(disk, {
    fill_disk: { args: ["cstring", "i32", "i32"], returns: "void" },
    disk_calls: { args: [], returns: "i32" },
  });
  const fill = (directory: string, from: number, stays: boolean) => {
    const prefix = Buffer.from(`${join(directory, "recovery-")}\0`);
    symbols.fill_disk(prefix, from, Number(stays));
  };
  const unrepaired: string[] = [];
  let points = 0;
  let refused = 0;

  async function fullFrom(point: number, staysFull: boolean) {
    const directory = join(
      root,
      `${making}-${mode}-${part}of${parts}-${point}-${staysFull}`,
    );
    const entries = await prepare(making, directory);
    const { logPath, copyPath } = filesIn(directory);
    fill(directory, point, staysFull);
    const first = await refusalOf(() => make(making, directory));
    if (point === 0) points = symbols.disk_calls();
    fill(directory, 0, false);
    if (first !== undefined) refused += 1;
    const drafts = readdirSync(directory).filter((name) =>
      name.includes("-draft-"),
    );
    const second = await refusalOf(async () => {
      if (making === "rebuild") {
        // Once the log has its name, the refusal names `provision`.
        const again = await refusalOf(() => make(making, directory));
        if (again === "log-exists") await provision(directory);
        else if (again !== undefined) throw new FixtureRequestError(again);
      } else await make(making, directory);
      const held = await append(logPath, copyPath);
      if (held !== entries + 1) throw new FixtureRequestError("lost-entries");
    });
    if (second !== undefined || drafts.length > 0)
      unrepaired.push(
        `${point} ${staysFull ? "and later" : "alone"}: ${first}, then ${second}, ${drafts.length} drafts`,
      );
    rmSync(directory, { recursive: true });
  }

  await fullFrom(0, false);
  const all = points;
  const { from, to } = sweepRange(all, part, parts);
  for (let point = from; point <= to; point += 1) await fullFrom(point, stays);
  const outcome: Outcome = { points: all, from, to, refused, unrepaired };
  console.log(JSON.stringify(outcome));
}

if (import.meta.main) {
  const [making, mode, partArg, partsArg, root = "", disk = ""] =
    process.argv.slice(2);
  const { part, parts } = parseSweepPart(partArg, partsArg);
  await sweep(making as Making, mode as Mode, part, parts, root, disk);
}
