// Scope: the number and the day of each harness release that this installer
// signs. A machine takes another release only when its number is higher, so
// the number counts up with each build that can differ from the one before.
// It lies beside the signing key and is written before the build starts: a
// build that stops halfway keeps its number for the same content and never
// leaves it to another.
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "../../lib/record.ts";
import { HubInstallError } from "./staging.ts";

/** What decides a build's content: the source, the Bun that compiles it and the day the list names. */
export interface Numbered {
  readonly sequence: number;
  readonly commit: string;
  /** `Bun.revision`: two builds of one version of Bun can differ. */
  readonly bun: string;
  readonly date: string;
}

const SHA = /^[0-9a-f]{40}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const matches = (pattern: RegExp, value: unknown): boolean =>
  typeof value === "string" && pattern.test(value);

const isNumbered = (value: unknown): value is Numbered =>
  isRecord(value) &&
  Number.isSafeInteger(value.sequence) &&
  Number(value.sequence) >= 2 &&
  matches(SHA, value.commit) &&
  matches(SHA, value.bun) &&
  matches(DAY, value.date);

/** The file beside the signing key at `key`. */
export const sequenceFile = (key: string): string => `${key}.sequence`;

function read(path: string): Numbered | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) return undefined;
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o777) !== 0o600
  )
    throw new HubInstallError(
      `${path} must be a private regular file you own (mode 0600)`,
    );
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new HubInstallError(`${path} cannot be read`, { cause: error });
  }
  if (!isNumbered(value))
    throw new HubInstallError(
      `${path} does not hold the number of the last harness build. Restore it from a backup, with a number no lower than the installed release's`,
    );
  return value;
}

function flushed(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * The number and the day of the build of `commit` with the Bun `bun`: those of
 * the last build when it was the same one, else the next number and `today`.
 * They are on disk, whole, when this returns. `stage` is an own directory on
 * the key's file system. Builds from before this file existed all had number 1,
 * so the first one here has 2.
 */
export function numberBuild(
  key: string,
  stage: string,
  { commit, bun, today }: { commit: string; bun: string; today: string },
): Numbered {
  const path = sequenceFile(key);
  const last = read(path);
  if (last?.commit === commit && last.bun === bun) return last;
  const next = {
    sequence: (last?.sequence ?? 1) + 1,
    commit,
    bun,
    date: today,
  };
  const pending = join(stage, "release.key.sequence");
  writeFileSync(pending, `${JSON.stringify(next)}\n`, {
    mode: 0o600,
    flag: "wx",
  });
  flushed(pending);
  renameSync(pending, path);
  flushed(dirname(path));
  return next;
}
