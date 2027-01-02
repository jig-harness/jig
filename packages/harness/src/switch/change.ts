// Scope: putting another set in force, and finishing or taking back a change
// that was cut off. The steps, each on the disk before the next begins:
//
//   1. the new set is whole in a folder of its own
//   2. `upgrade.json` says what was kept and until when the change may take
//   3. the installation record names the new set, in one rename: the switch
//   4. the new set's own program checks the set
//   5. `upgrade.json` says that it was checked
//   6. the machine files are brought to the new set, and folders that nothing
//      uses go away; after an upgrade each agent tool is asked to update its
//      own copy of the plugin
//   7. `upgrade.json` is removed
//
// A change cut off before 3 is taken back. After 3 it is checked first, and
// the kept set returns when that fails or the deadline is past. After 5 the
// rest is done again. The process that makes the change and the one that
// repairs it run the same code, under the same lock.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { DIGEST } from "../digest.ts";
import type { Running } from "../installed.ts";
import type { MachineResult } from "../path-command.ts";
import {
  harnessDir,
  type InstallationRecord,
  parseRecord,
  recordPath,
  recordText,
} from "../record.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "../refusal.ts";
import { open, parseJson, type Read, text } from "../shape.ts";
import { isBeforeReleases } from "../manifest.ts";
import { type Caller, readTrusted } from "../trusted-file.ts";
import { STAGING, writeDurably } from "./durable.ts";
import type { Held, holdWhenNothingWaits } from "./dispatcher.ts";
import { type runningCommands, unusedFolders } from "./in-use.ts";
import {
  DEADLINE_MS,
  type Pending,
  readPending,
  remainingMs,
  removePending,
  wayOut,
  writePending,
} from "./pending.ts";
import { setOf, setProblem } from "./stage.ts";

/** What a change asks of other programs and of the clock. */
export interface SwitchPorts {
  readonly now: () => number;
  /** Has the program of the set in force check that set, within `ms`. */
  readonly check: (program: string, ms: number) => Promise<Outcome<void>>;
  /** Has it bring the machine files to its own form. */
  readonly refresh: (
    record: InstallationRecord,
    bun: string | undefined,
  ) => Promise<readonly MachineResult[]>;
  /** Asks each agent tool to update its own copy of the plugin. */
  readonly updateTools: (
    record: InstallationRecord,
  ) => readonly MachineResult[];
  readonly holdWhenNothingWaits: typeof holdWhenNothingWaits;
  readonly runningCommands: typeof runningCommands;
}

export interface ChangePlace {
  readonly home: string;
  readonly caller: Caller;
  readonly running: Running;
  readonly ports?: Partial<SwitchPorts>;
}

/** How a release's folder is named: by the digest of its list. */
export const RELEASE_FOLDER = /^[0-9a-f]{64}(?:-[a-zA-Z0-9]+)?$/;

/** The ports that were given, and for each other one the real thing. */
export async function portsOf({
  ports = {},
}: ChangePlace): Promise<SwitchPorts> {
  // Loaded late: the machine files bring process-wide signal handling, which
  // a command that answers a stop itself must not have.
  const real = await import("./ports.ts");
  return { ...real.realPorts, ...ports };
}

const isBusy = (error: unknown): Refusal =>
  refuse(
    "dependency-unavailable",
    `cannot lock the machine files (${error instanceof Error ? error.message : errorName(error)})`,
  );

/** The record as it is, which a change that is taken back puts back. */
export const recordBytes = (home: string): string | undefined => {
  const path = recordPath(home);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};

/** Puts `next` in force when the record is still `before`, under the lock that every other writer of the record takes. */
export async function replaceRecord(
  home: string,
  before: string | undefined,
  next: string,
  replaced: () => void = () => undefined,
): Promise<Outcome<void>> {
  let hasRun = false;
  try {
    return await exclusiveInstallLock(async () => {
      hasRun = true;
      if (recordBytes(home) !== before)
        return refuse(
          "stale-revision",
          "the installation record changed while the upgrade ran; run the upgrade again",
        );
      writeDurably(recordPath(home), next, replaced);
      return ok(undefined);
    });
  } catch (error) {
    if (hasRun) throw error;
    return isBusy(error);
  }
}

/** Removes what an interrupted install left unfinished in `dir`. What cannot go is named, and stands in nobody's way. */
export function removeUnfinished(dir: string): void {
  for (const name of readdirSync(dir)) {
    if (!name.startsWith(STAGING)) continue;
    try {
      rmSync(join(dir, name), { recursive: true, force: true });
    } catch (error) {
      process.stderr.write(
        `jig: ${join(dir, name)} is unfinished and stays (${errorName(error)})\n`,
      );
    }
  }
}

/** Removes every release folder that is neither in force nor kept, and that nothing runs from. */
export function pruneReleases(
  home: string,
  { manifest, kept }: Pick<InstallationRecord, "manifest" | "kept">,
  running?: SwitchPorts["runningCommands"],
): readonly string[] {
  const dir = harnessDir(home);
  const stays = [manifest, kept?.manifest].map(
    (each) => each && dirname(each.path),
  );
  const others = readdirSync(dir)
    .filter((name) => RELEASE_FOLDER.test(name))
    .map((name) => join(dir, name))
    .filter((folder) => !stays.includes(folder));
  const unused = others.length === 0 ? [] : unusedFolders(others, running?.());
  for (const folder of unused) rmSync(folder, { recursive: true, force: true });
  return unused;
}

/** What is in force after a change, and what became of the machine files. */
export interface Changed {
  readonly record: InstallationRecord;
  readonly jobs: readonly MachineResult[];
  /** What became of each agent tool's own copy of the plugin, when they were asked. */
  readonly toolUpdates?: readonly MachineResult[];
  /** They were to be asked, and the change was cut off before. */
  readonly isToolUpdateLeft?: true;
}

/** Removes what is unfinished, and every release that `sets` does not name and nothing uses. What stays costs space and nothing else. */
function tidy(
  home: string,
  sets: Outcome<Pick<InstallationRecord, "manifest" | "kept">>,
  running: SwitchPorts["runningCommands"] | undefined,
): void {
  const dir = harnessDir(home);
  removeUnfinished(dir);
  if (!sets.ok) return;
  try {
    pruneReleases(home, sets.value, running);
  } catch (error) {
    process.stderr.write(
      `jig: an earlier release stays in ${dir} (${errorName(error)})\n`,
    );
  }
}

/** Steps 6 and 7, for a set that passed its check. */
async function complete(
  at: ChangePlace,
  ports: SwitchPorts,
  record: InstallationRecord,
  { bun, updatesTools }: Pending,
  isRepair: boolean,
): Promise<Changed> {
  const jobs = await ports.refresh(record, bun);
  tidy(at.home, ok(record), ports.runningCommands);
  // It can take minutes and belongs to a person's sessions, so a repair, which
  // may be a service's start, only says that it is left.
  const tools: Pick<Changed, "toolUpdates" | "isToolUpdateLeft"> =
    updatesTools !== true
      ? {}
      : isRepair
        ? { isToolUpdateLeft: true }
        : { toolUpdates: ports.updateTools(record) };
  removePending(at.home);
  return { record, jobs, ...tools };
}

/** The record of the kept set, when that set is whole. */
function wholeKept(
  at: ChangePlace,
  { kept: { record } }: Pending,
): Outcome<InstallationRecord> {
  const kept = parseRecord(record);
  const problem = kept.ok ? problemOf(at, kept.value) : kept;
  return problem ?? kept;
}

/** Why the set of `record` is not as it was installed, or `undefined`. */
const problemOf = (
  { caller, running }: ChangePlace,
  record: InstallationRecord,
): Refusal | undefined =>
  setProblem(record, record.trustedKey, { caller, platform: running.platform });

/** Puts the kept set back in force, when it is whole. */
async function returnKept(
  at: ChangePlace,
  ports: SwitchPorts,
  pending: Pending,
  why: Refusal,
): Promise<Refusal> {
  const kept = wholeKept(at, pending);
  if (!kept.ok)
    return {
      ...incompatible(
        // The way out first: what is too long is cut at the end.
        `release ${pending.goal.sequence} failed its check and the kept release ${pending.kept.sequence} cannot return, so nothing starts. ${wayOut(at.home)}, with the folder of release ${pending.kept.sequence}, release ${pending.goal.sequence} or a later one (${why.reason.slice(0, 200)}; ${kept.reason})`,
      ),
      afterSwitch: "new-set",
      neitherSet: true,
    };
  const back = await replaceRecord(
    at.home,
    recordBytes(at.home),
    pending.kept.record,
  );
  if (!back.ok) return { ...back, afterSwitch: "new-set" };
  // The set that failed goes with it, unless something runs from it.
  tidy(at.home, kept, ports.runningCommands);
  removePending(at.home);
  return {
    ...why,
    reason:
      `release ${pending.goal.sequence} failed its check after the switch, so release ${pending.kept.sequence} is in force again: ${why.reason}`.slice(
        0,
        512,
      ),
    afterSwitch: "kept-set",
  };
}

/** Whether the set that was switched to passes its check in `ms`. After the deadline the kept one returns unasked, unless it is not whole. */
function verdict(
  at: ChangePlace,
  ports: SwitchPorts,
  pending: Pending,
  program: string,
  ms: number,
): Promise<Outcome<void>> {
  return ms === 0 && wholeKept(at, pending).ok
    ? Promise.resolve(
        refuse(
          "deadline-passed",
          `it was not checked within ${DEADLINE_MS / 60_000} minutes`,
        ),
      )
    : ports.check(program, ms === 0 ? DEADLINE_MS : ms);
}

/** Steps 4 to 7 of a change whose switch is made; the check may take `ms`. */
async function finish(
  at: ChangePlace,
  ports: SwitchPorts,
  pending: Pending,
  record: Outcome<InstallationRecord>,
  ms: number,
  isRepair: boolean,
): Promise<Outcome<Changed>> {
  if (pending.phase !== "checked") {
    const checked = record.ok
      ? await verdict(at, ports, pending, record.value.harness.path, ms)
      : record;
    if (!checked.ok) return returnKept(at, ports, pending, checked);
    writePending(at.home, { ...pending, phase: "checked" });
  }
  return record.ok
    ? ok(await complete(at, ports, record.value, pending, isRepair))
    : record;
}

const KEY = text(/^.{1,1024}$/);
/** The little that a repair reads of a record which a newer release may have written. */
const IN_FORCE = open(
  {
    manifest: open({ digest: text(DIGEST) }),
    trustedKey: KEY,
  },
  { kept: open({}, { trustedKey: KEY }) },
);

/** Whether both records are of one change: the same key signed both sets, or the newer record names the other set's key beside it. */
const isOneChange = (
  left: Read<typeof IN_FORCE>,
  right: Read<typeof IN_FORCE>,
): boolean =>
  left.trustedKey === right.trustedKey ||
  left.kept?.trustedKey === right.trustedKey ||
  right.kept?.trustedKey === left.trustedKey;

/** What a repair did. */
export type Settled =
  | { readonly did: "nothing" | "taken-back" }
  | { readonly did: "finished"; readonly changed: Changed }
  | { readonly did: "returned"; readonly why: Refusal };

/**
 * Finishes the change that was cut off, or takes it back. The caller holds
 * the install lock. It refuses when neither set can be put in force.
 */
export async function settle(at: ChangePlace): Promise<Outcome<Settled>> {
  const read = readPending(at.home, at.caller);
  if (!read.ok) return read;
  const pending = read.value;
  if (pending === undefined) return ok({ did: "nothing" });
  const bytes = recordBytes(at.home);
  // Without a record nothing is in force: a person removed it to start over.
  if (bytes === undefined) {
    removePending(at.home);
    return ok({ did: "nothing" });
  }
  const inForce = parseJson(bytes, IN_FORCE, "installation");
  if (!inForce.ok)
    return incompatible(
      `the installation record is not valid at ${inForce.at}, so an upgrade that was cut off cannot be finished; to start over, remove ${recordPath(at.home)}`,
    );
  const { manifest } = inForce.value;
  const kept = parseJson(pending.kept.record, IN_FORCE, "installation");
  // A change says so when it brings another key, so a file that does not was not written by one.
  if (!kept.ok || !isOneChange(inForce.value, kept.value))
    return incompatible(
      "the record of the upgrade does not belong to the installation record",
    );
  // A third one was never checked: an install was to take its place.
  if (
    manifest.digest !== pending.goal.manifest &&
    manifest.digest === kept.value.manifest.digest
  ) {
    tidy(at.home, parseRecord(bytes), at.ports?.runningCommands);
    removePending(at.home);
    return ok({ did: "taken-back" });
  }
  const ports = await portsOf(at);
  const finished = await finish(
    at,
    ports,
    pending,
    parseRecord(bytes),
    remainingMs(pending, ports.now()),
    true,
  );
  if (finished.ok) return ok({ did: "finished", changed: finished.value });
  return finished.afterSwitch === "kept-set"
    ? ok({ did: "returned", why: finished })
    : finished;
}

/** A change from the set in force to another one. */
export interface Change {
  readonly action: Pending["action"];
  /** The record of the set that was in force and checked last, which is kept. */
  readonly before: InstallationRecord;
  /** Whether `before` was withdrawn or its key was, so that no way back may return to it. */
  readonly isGone?: boolean;
  /** The text of the record in force: of `before`, unless an earlier change is ended. */
  readonly beforeText: string;
  /** The earlier change that this one ends, because neither of its sets can be in force. */
  readonly ends?: Pending | undefined;
  readonly next: InstallationRecord;
  readonly bun?: string | undefined;
  readonly updatesTools?: boolean | undefined;
  /** Puts the folder of the next set in place, or says why it is not whole. */
  readonly provide: () => Outcome<void>;
  /** Removes that folder again when the change was not made. */
  readonly withdraw: () => void;
}

/** What keeps another dispatcher from taking over now, or the hold on all of them. */
const nothingWaits = (
  at: ChangePlace,
  ports: SwitchPorts,
  { before, next }: Pick<Change, "before" | "next">,
): Promise<Outcome<Held>> =>
  before.dispatcher.digest === next.dispatcher.digest
    ? Promise.resolve(ok({ release: () => Promise.resolve() }))
    : ports.holdWhenNothingWaits(at.home, before, at.caller);

/** Why an upgrade would leave nothing to return to, or `undefined`. A way back leads away from a damaged set, so it does not ask. Nor is a set asked for that may not return: the release that would repair it is refused. */
function keptProblem(
  at: ChangePlace,
  { action, before, isGone, ends }: Change,
): Refusal | undefined {
  if (action === "back" || isGone || ends !== undefined) return undefined;
  const problem = problemOf(at, before);
  if (problem === undefined) return undefined;
  // A set from before the first release never returns, and has no folder that would repair it.
  const list = readTrusted(before.manifest.path, "the release list", at.caller);
  return list.ok && isBeforeReleases(list.value)
    ? undefined
    : incompatible(
        `release ${before.sequence} is not as it was installed, so it could not return if the next one failed: ${problem.reason.slice(0, 200)}. Make it whole with \`jig upgrade ${before.keyChanges === undefined ? `--release <the folder of release ${before.sequence}>` : before.sequence}\`, then run this again`,
      );
}

/** What is kept while the change is under way. */
const keptBy = ({ before, beforeText, ends }: Change): Pending["kept"] =>
  ends?.kept ?? {
    sequence: before.sequence,
    manifest: before.manifest.digest,
    program: before.harness.path,
    digest: before.harness.digest,
    record: beforeText,
  };

/** Leaves the machine as it was before a change that did not come to its switch. */
function takeBack({ home }: ChangePlace, { ends, withdraw }: Change): void {
  if (ends === undefined) removePending(home);
  else writePending(home, ends);
  withdraw();
}

/** What is said of a change that `error` ended. Before the switch it is taken back. */
function interrupted(
  at: ChangePlace,
  change: Change,
  isSwitched: boolean,
  error: unknown,
): Refusal {
  const { before, next, ends } = change;
  if (isSwitched)
    return {
      ...refuse(
        "dependency-unavailable",
        `release ${next.sequence} is switched to, but the change was not finished (${errorName(error)}); the next jig command finishes it`,
      ),
      afterSwitch: "new-set",
    };
  try {
    takeBack(at, change);
  } catch (second) {
    process.stderr.write(
      `jig: the change is taken back by the next jig command (${errorName(second)})\n`,
    );
  }
  return refuse(
    "dependency-unavailable",
    `the change to release ${next.sequence} could not be made (${errorName(error)}); ${ends === undefined ? `release ${before.sequence} is still in force` : "nothing was switched"}`,
  );
}

/** Puts the next record in force while every dispatcher is held, or says what waits. `replaced` is called at the switch itself. */
async function replaceWhenNothingWaits(
  at: ChangePlace,
  ports: SwitchPorts,
  change: Change,
  replaced: () => void,
): Promise<Outcome<void>> {
  const held = await nothingWaits(at, ports, change);
  if (!held.ok) return held;
  try {
    return await replaceRecord(
      at.home,
      change.beforeText,
      recordText(change.next),
      replaced,
    );
  } finally {
    await held.value.release();
  }
}

/** Makes the change. The caller holds the install lock and has settled an earlier one. */
export async function makeChange(
  at: ChangePlace,
  change: Change,
): Promise<Outcome<Changed>> {
  const { next } = change;
  const ports = await portsOf(at);
  const unfit = keptProblem(at, change);
  if (unfit !== undefined) return unfit;
  // Asked before anything is written, so that a refusal leaves nothing behind.
  const early = await nothingWaits(at, ports, change);
  if (!early.ok) return early;
  await early.value.release();
  const provided = change.provide();
  if (!provided.ok) return provided;
  const startedAtMs = ports.now();
  const began = performance.now();
  const pending: Pending = {
    schema: "jig-upgrade/v1",
    action: change.action,
    goal: { sequence: next.sequence, manifest: next.manifest.digest },
    kept: keptBy(change),
    phase: "prepared",
    startedAtMs,
    deadlineAtMs: startedAtMs + DEADLINE_MS,
    ...(change.bun === undefined ? {} : { bun: change.bun }),
    ...(change.updatesTools ? { updatesTools: true } : {}),
  };
  let isSwitched = false;
  try {
    writePending(at.home, pending);
    // Asked again: a dispatcher may have started or ended work since. It is
    // held until the record names the new one.
    const switched = await replaceWhenNothingWaits(at, ports, change, () => {
      isSwitched = true;
    });
    if (!switched.ok) {
      takeBack(at, change);
      return switched;
    }
    const now: Pending = { ...pending, phase: "switched" };
    writePending(at.home, now);
    // Its own time, not the clock's, which may be set back or forward meanwhile.
    const leftMs = DEADLINE_MS - (performance.now() - began);
    return await finish(at, ports, now, ok(next), Math.max(0, leftMs), false);
  } catch (error) {
    return interrupted(at, change, isSwitched, error);
  }
}

/** The record of `next`, with what this machine's record says beside its set. */
export function recordWith(
  before: InstallationRecord,
  next: Parameters<typeof setOf>[0] & Pick<InstallationRecord, "trustedKey">,
  extra: Pick<InstallationRecord, "kept" | "left">,
): InstallationRecord {
  const { kept: _kept, left: _left, ...rest } = before;
  return {
    ...rest,
    ...setOf(next),
    trustedKey: next.trustedKey,
    ...extra,
  };
}
