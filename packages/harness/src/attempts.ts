// Scope: the record of an attempt under way: the mark its processes carry,
// the harness that started it and its temporary directory. It is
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
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { DIGEST } from "./digest.ts";
import { type Mark, MARK_ID, markId } from "./marked.ts";
import { removeWritten } from "./paths.ts";
import { processIdentity, startOf, thisProcess } from "./proc.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";
import {
  closed,
  literal,
  oneOf,
  parseJson,
  type Read,
  text,
  that,
  whole,
} from "./shape.ts";
import { now } from "./time.ts";
import { TOOL_IDS, type ToolId } from "./tools.ts";

const ATTEMPT_SCHEMA = "jig-harness-attempt/v1";

const attemptRecord = closed(
  {
    schema: literal(ATTEMPT_SCHEMA),
    mark: text(MARK_ID),
    workId: text(/^[A-Za-z0-9._:/-]{1,128}$/),
    attempt: whole(0),
    startedAtMs: whole(0),
    harness: processIdentity,
    directory: that((value): value is string => typeof value === "string"),
  },
  {
    agent: processIdentity,
    clientTool: oneOf(TOOL_IDS),
    clientVersion: text(/^[0-9A-Za-z][0-9A-Za-z._+-]{0,63}$/),
    programDigest: text(DIGEST),
  },
);
export type AttemptRecord = Read<typeof attemptRecord>;

export interface AttemptClientInfo {
  readonly tool: ToolId;
  readonly version?: string | undefined;
  readonly programDigest: string;
}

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

const directoryName = (id: string): string => `jig-agent-${id}`;

/**
 * Where the attempt's temporary files go: the settings of its tool, or what
 * its isolation is built from. Nothing is made yet, and not every tool needs it.
 */
const directoryOf = (mark: Mark): string =>
  join(realpathSync.native(tmpdir()), directoryName(markId(mark)));

/**
 * Writes `value` whole or not at all, and to the disk before it has its name,
 * so a loss of power leaves no empty record. Without `replaces`, a file that
 * is already there stays as it is, and the answer is false.
 */
export function writeWhole(
  path: string,
  value: unknown,
  replaces: boolean,
): boolean {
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
    return true;
  } catch (error) {
    if (replaces || errorName(error) !== "EEXIST") throw error;
    return false;
  } finally {
    rmSync(next, { force: true });
  }
}

/** Puts an attempt of this harness on record in `file`, or says why it could not. */
export function recordAttempt(
  file: string,
  mark: Mark,
  { workId, attempt }: Pick<AttemptRecord, "workId" | "attempt">,
  client?: AttemptClientInfo,
): Outcome<AttemptRecord> {
  try {
    const record: AttemptRecord = {
      schema: ATTEMPT_SCHEMA,
      mark: markId(mark),
      workId,
      attempt,
      startedAtMs: now(),
      harness: thisProcess(),
      directory: directoryOf(mark),
      ...(client === undefined
        ? {}
        : {
            clientTool: client.tool,
            programDigest: client.programDigest,
            ...(client.version === undefined
              ? {}
              : { clientVersion: client.version }),
          }),
    };
    writeWhole(file, record, true);
    return ok(record);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the attempt could not be recorded in ${dirname(file)} (${errorName(error)})`,
    );
  }
}

/** Records the verified leader of the attempt's process group before its program may run. */
export function recordAgent(
  file: string,
  record: AttemptRecord,
  pid: number,
): boolean {
  const startTicks = startOf(pid);
  if (startTicks === undefined) return false;
  try {
    return writeWhole(
      file,
      { ...record, agent: { ...thisProcess(), pid, startTicks } },
      true,
    );
  } catch (error) {
    void error;
    return false;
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
 * Removes the attempt's temporary directory and returns its path, or null when
 * there is none. Only the directory the record's own mark names is removed,
 * only when it is a real directory of this user, and only until `untilMs`.
 */
export function removeDirectory(
  record: Pick<AttemptRecord, "mark" | "directory">,
  untilMs: number,
): Outcome<string | null> {
  const { mark, directory } = record;
  const stays = (why: string) =>
    refuse(
      "dependency-unavailable",
      `an attempt's temporary directory ${directory} was not removed (${why}); the next start tries again`,
    );
  if (!isAbsolute(directory) || basename(directory) !== directoryName(mark))
    return stays("it is not the attempt's own");
  try {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (stat === undefined) return ok(null);
    if (!stat.isDirectory()) return stays("it is not a directory");
    if (stat.uid !== process.getuid?.())
      return stays("it belongs to another user");
    return removeWritten(directory, untilMs)
      ? ok(directory)
      : stays("there was too much in it for the time there is");
  } catch (error) {
    return stays(errorName(error));
  }
}
