// Scope: `rehearse-restore`, which tells before a switch whether this release
// could restore a database with a recovery log that another release wrote.
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import type { LogInput } from "../core/log-record.ts";
import {
  adoptRehearsalCopy,
  RecoveryLogFault,
} from "../recovery-log/sqlite.ts";
import type { ListenerStorageConfig } from "../storage/connection.ts";
import { copyStill, digests } from "../storage/still-copy.ts";
import type { ProvisionConfig } from "./config.ts";
import { checked, primary, Refusal } from "./failure.ts";
import { connectRehearsal } from "./recovery.ts";
import type { Logger } from "./recovery-connection.ts";

const invalid = (detail: string) =>
  new Refusal("invalid-configuration", undefined, detail);

function requireFile(path: string | undefined, what: string): string {
  if (!path || !isAbsolute(path))
    throw invalid(`give the ${what} as an absolute path`);
  if (!statSync(path, { throwIfNoEntry: false })?.isFile())
    throw invalid(`${path}: there is no such file`);
  return path;
}

async function privateCopy(path: string, target: string) {
  const copied = await copyStill(path, target);
  if (copied === undefined)
    throw Refusal.busy(
      undefined,
      `${path}: a program kept writing to this file; give a copy of it, or try again`,
    );
  return copied;
}

function adopt(copy: string, original: string) {
  try {
    adoptRehearsalCopy(copy);
  } catch (error) {
    throw error instanceof RecoveryLogFault
      ? Refusal.log(new RecoveryLogFault(error.code, original, error))
      : error;
  }
}

/** Try the restore on the copies, and tell its outcome without the refusal
 * that says it could not be tried. */
async function outcomeOf(
  storage: ListenerStorageConfig,
  logPath: string,
  replay: typeof connectRehearsal,
) {
  let refused: LogInput["fields"];
  const logger: Logger = {
    log({ event, fields }) {
      if (event === "hub.recovery-failure") refused ??= fields;
      console.error(JSON.stringify({ event, ...fields }));
    },
  };
  try {
    const { replayed } = await replay({ logPath }, storage, logger);
    return { replays: true, replayed };
  } catch (error) {
    const failure = primary(error);
    if (!(failure instanceof Refusal) || failure.code !== "recovery-unsafe")
      throw error;
    return { replays: false, refused, error };
  }
}

/** Rehearse a restore on private copies of both files, and print whether this
 * release can replay the log or the first entry that it can't apply. The files given
 * are only read. */
export async function rehearse(
  { storage }: ProvisionConfig,
  database: string | undefined,
  log: string | undefined,
  replay = connectRehearsal,
) {
  if (storage.postgres)
    throw invalid("this command rehearses only a database in a file");
  const databaseFile = requireFile(database, "database");
  const logFile = requireFile(log, "recovery log");
  const directory = checked("storage-unavailable", () =>
    mkdtempSync(join(dirname(databaseFile), "hub-restore-rehearsal-")),
  );
  try {
    const databasePath = join(directory, "hub.sqlite");
    const logPath = join(directory, "recovery-log.sqlite");
    // The log only grows, so one that is copied later still has every decision
    // of the database.
    const copied = [
      await privateCopy(databaseFile, databasePath),
      await privateCopy(logFile, logPath),
    ];
    adopt(logPath, logFile);
    const { error, ...outcome } = await outcomeOf(
      { ...storage, databasePath },
      logPath,
      replay,
    );
    const originalsUnchanged = [databaseFile, logFile].every(
      (file, at) => digests(file) === copied[at],
    );
    console.log(
      JSON.stringify({ rehearsed: { ...outcome, originalsUnchanged } }),
    );
    if (!outcome.replays) throw Refusal.rehearsal(error);
    // An entry that arrived meanwhile was not tried.
    if (!originalsUnchanged)
      throw Refusal.busy(
        undefined,
        "a program changed these files during the rehearsal, so this says nothing of what they hold now; give copies of them",
      );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
