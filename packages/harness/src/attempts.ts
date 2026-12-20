// Scope: the record of an attempt under way: the mark its processes carry,
// the harness that started it and its temporary settings directory. It is
// written before the agent starts and removed once nothing of the attempt is
// left, so a record whose harness is gone names an attempt that was cut off.
import {
  closeSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { type Mark, MARK_ID, markId } from "./marked.ts";
import { processIdentity, thisProcess } from "./proc.ts";
import {
  errorName,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import {
  closed,
  literal,
  parseJson,
  type Read,
  text,
  that,
  whole,
} from "./shape.ts";
import { now } from "./time.ts";

const ATTEMPT_SCHEMA = "jig-harness-attempt/v1";

const attemptRecord = closed({
  schema: literal(ATTEMPT_SCHEMA),
  mark: text(MARK_ID),
  workId: text(/^[A-Za-z0-9._:/-]{1,128}$/),
  attempt: whole(0),
  startedAtMs: whole(0),
  harness: processIdentity,
  settingsDir: that(
    (value): value is string | null =>
      value === null || typeof value === "string",
  ),
});
export type AttemptRecord = Read<typeof attemptRecord>;

/** Where the records of attempts are: beside the installation record. */
export const attemptsDir = (recordPath: string): string =>
  join(dirname(recordPath), "attempts");

/** The file that records the attempt `id` in `dir`. */
export const attemptFile = (dir: string, id: string): string =>
  join(dir, `${id}.json`);

/** The mark's own part a record's file is named after, or undefined when it is no record's name. */
export function idOfFile(file: string): string | undefined {
  const id = basename(file, ".json");
  return MARK_ID.test(id) && basename(file) === `${id}.json` ? id : undefined;
}

const settingsName = (id: string): string => `jig-agy-settings-${id}`;

/** Where the attempt's temporary settings go; nothing is made yet. */
export const settingsDirOf = (mark: Mark): string =>
  resolve(tmpdir(), settingsName(markId(mark)));

/**
 * Writes `value` whole or not at all, and to the disk before it has its name,
 * so a loss of power leaves no empty record. Without `replaces`, a file that
 * is already there stays as it is.
 */
export function writeWhole(
  path: string,
  value: unknown,
  replaces: boolean,
): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const next = `${path}.${process.pid}.tmp`;
  try {
    const fd = openSync(next, "w", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (replaces) renameSync(next, path);
    else linkSync(next, path);
  } catch (error) {
    if (replaces || errorName(error) !== "EEXIST") throw error;
  } finally {
    rmSync(next, { force: true });
  }
}

/** Puts an attempt of this harness on record, or says why it could not. */
export function recordAttempt(
  file: string,
  attempt: Pick<AttemptRecord, "mark" | "workId" | "attempt" | "settingsDir">,
): Refusal | undefined {
  try {
    const record: AttemptRecord = {
      schema: ATTEMPT_SCHEMA,
      ...attempt,
      startedAtMs: now(),
      harness: thisProcess(),
    };
    writeWhole(file, record, true);
    return undefined;
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the attempt could not be recorded in ${dirname(file)} (${errorName(error)})`,
    );
  }
}

/** The record in `file`, or undefined when another start or guard settled it meanwhile. */
export function readAttempt(file: string): Outcome<AttemptRecord | undefined> {
  const unreadable = (why: string) =>
    refuse(
      "dependency-unavailable",
      `the attempt record ${file} cannot be read (${why}); end what that attempt left running, then remove the file`,
    );
  try {
    if (!lstatSync(file).isFile()) return unreadable("not a regular file");
    const parsed = parseJson(
      readFileSync(file, "utf8"),
      attemptRecord,
      "attempt",
    );
    if (!parsed.ok) return unreadable(`not valid at ${parsed.at}`);
    return parsed.value.mark === idOfFile(file)
      ? ok(parsed.value)
      : unreadable("it is not named after its mark");
  } catch (error) {
    return errorName(error) === "ENOENT"
      ? ok(undefined)
      : unreadable(errorName(error));
  }
}

/**
 * Removes the attempt's settings directory and returns its path, or null when
 * there is none. Only the directory the record's own mark names is removed,
 * and only when it is a real directory of this user.
 */
export function removeSettingsDir(
  record: Pick<AttemptRecord, "mark" | "settingsDir">,
): Outcome<string | null> {
  const { mark, settingsDir: dir } = record;
  if (dir === null) return ok(null);
  const stays = (why: string) =>
    refuse(
      "dependency-unavailable",
      `the settings directory ${dir} of an earlier attempt was not removed (${why})`,
    );
  if (!isAbsolute(dir) || basename(dir) !== settingsName(mark))
    return stays("it is not the attempt's own");
  try {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (stat === undefined) return ok(null);
    if (!stat.isDirectory()) return stays("it is not a directory");
    if (stat.uid !== process.getuid?.())
      return stays("it belongs to another user");
    rmSync(dir, { recursive: true, force: true });
    return ok(dir);
  } catch (error) {
    return stays(errorName(error));
  }
}
