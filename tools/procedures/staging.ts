/**
 * The files a check is given, as copies in a directory of their own. The check
 * can read where its mounts come from, so the directory's path says nothing of
 * the host: it is a random name in `/tmp`, never in a directory a variable or
 * the user chose. It is open to its owner alone. Each file is compared with its recorded digest after it was written
 * there, so what the check runs is what was recorded. The whole directory is
 * removed when the launch ends, and when this process is told to stop. A
 * process killed outright removes nothing, so each directory names the
 * process that made it, and the next one opened on the machine removes every
 * directory whose process has ended.
 */
import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { registerCleanup } from "../../plugin/shared/cleanup.ts";
import { errnoCode, swallow } from "../../plugin/shared/errors.ts";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";
import { sha256 } from "./canonical.ts";
import type { StagedFile } from "./contract.ts";
import type { ReadOnlyMount } from "./sandbox.ts";
import { pathProblem } from "./staged-paths.ts";

/** How the path of every staging directory starts: in the system's own temporary directory, whatever the environment calls its own. */
export const stagePrefix = (): string => "/tmp/jig-check-";

export interface Stage {
  directory: string;
  /** Remove the directory and everything in it; more than once does no harm. */
  remove(): void;
}

/** The file in a staging directory that names the process that made it. */
const OWNER = ".owner";

interface Owner {
  pid: number;
  /** The process-id namespace `pid` is a number in. */
  namespace: string;
}

/** This process, as a staging directory names it; `null` where the system has no process namespaces to tell a number's owner by. */
function thisOwner(): Owner | null {
  try {
    return { pid: process.pid, namespace: readlinkSync("/proc/self/ns/pid") };
  } catch (error) {
    swallow(error, "no process namespace to name a staging directory's owner");
    return null;
  }
}

function ownerOf(directory: string): Owner | null {
  try {
    const { pid, namespace } = JSON.parse(
      readFileSync(join(directory, OWNER), "utf8"),
    );
    return Number.isSafeInteger(pid) && pid > 0 && typeof namespace === "string"
      ? { pid, namespace }
      : null;
  } catch (error) {
    swallow(error, "a staging directory that names no owner, or not yet");
    return null;
  }
}

/** Whether no process has `pid` any more; a number that answers, even for another process, is not taken for ended. */
function ended(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return errnoCode(error) === "ESRCH";
  }
}

/**
 * Remove every staging directory of this machine whose process has ended
 * without removing it. Only a directory that names its process in this
 * process's namespace is judged; any other is left as it is.
 */
function sweepEnded(self: Owner): void {
  const prefix = stagePrefix();
  let names: string[];
  try {
    names = readdirSync(dirname(prefix));
  } catch (error) {
    swallow(error, "the system's temporary directory could not be listed");
    return;
  }
  for (const name of names) {
    if (!name.startsWith(basename(prefix))) continue;
    const directory = join(dirname(prefix), name);
    const owner = ownerOf(directory);
    if (owner === null || owner.namespace !== self.namespace) continue;
    if (owner.pid === self.pid || !ended(owner.pid)) continue;
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      swallow(
        error,
        "an ended process's staging directory could not be removed",
      );
    }
  }
}

/** A new staging directory. */
export function openStage(): Outcome<Stage, "unwritable"> {
  const self = thisOwner();
  if (self !== null) sweepEnded(self);
  const made = attempt(
    "unwritable",
    "the staging directory could not be made",
    () => mkdtempSync(stagePrefix()),
  );
  if (!made.ok) return made;
  const directory = made.value;
  const cleanup = registerCleanup(() =>
    rmSync(directory, { recursive: true, force: true }),
  );
  if (self === null)
    return ok({ directory, remove: () => cleanup[Symbol.dispose]() });
  const named = attempt(
    "unwritable",
    "the staging directory could not name its process",
    () =>
      writeFileSync(join(directory, OWNER), JSON.stringify(self), {
        flag: "wx",
        mode: 0o600,
      }),
  );
  if (!named.ok) {
    cleanup[Symbol.dispose]();
    return named;
  }
  return ok({ directory, remove: () => cleanup[Symbol.dispose]() });
}

/** Whether the bytes now at `path` are the ones recorded. */
function holds(path: string, digest: string): Outcome<boolean, "unwritable"> {
  return attempt(
    "unwritable",
    "a staged file could not be read back",
    () => sha256(readFileSync(path)) === digest,
  );
}

const mismatch = (name: string) =>
  failed(
    "digest-mismatch",
    `the staged file ${JSON.stringify(name)} does not match its recorded digest`,
  );

function stageFile(
  into: string,
  file: StagedFile,
): Outcome<void, "digest-mismatch" | "unwritable"> {
  const path = join(into, file.path);
  const written = attempt("unwritable", "a file could not be staged", () => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Exclusive: never through a link, never over another file.
    writeFileSync(path, file.bytes, { flag: "wx", mode: 0o400 });
    chmodSync(path, 0o444);
  });
  if (!written.ok) return written;
  const held = holds(path, file.sha256);
  if (!held.ok) return held;
  return held.value ? ok(undefined) : mismatch(file.path);
}

/** Write `files` read-only under the new directory `into`, which a check sees as one mount. */
export function stageFiles(
  into: string,
  files: readonly StagedFile[],
): Outcome<void, "invalid" | "digest-mismatch" | "unwritable"> {
  const problem = pathProblem(files);
  if (problem !== null) return failed("invalid", problem);
  const made = attempt(
    "unwritable",
    "a staging directory could not be made",
    () => mkdirSync(into, { mode: 0o700 }),
  );
  if (!made.ok) return made;
  for (const file of files) {
    const staged = stageFile(into, file);
    if (!staged.ok) return staged;
  }
  return ok(undefined);
}

/** A host file a check needs, the path it needs it at, and the digest it had when the host was verified. */
export interface HostCopy {
  source: string;
  target: string;
  sha256: string;
}

/** Copy `copies` into the directory `into` and say where each is mounted. */
export function stageCopies(
  into: string,
  copies: readonly HostCopy[],
): Outcome<ReadOnlyMount[], "digest-mismatch" | "unwritable"> {
  const mounts: ReadOnlyMount[] = [];
  for (const [at, copy] of copies.entries()) {
    const path = join(into, `${at}-${basename(copy.target)}`);
    const copied = attempt(
      "unwritable",
      "the runtime could not be staged",
      () => {
        copyFileSync(
          copy.source,
          path,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
        chmodSync(path, 0o555);
      },
    );
    if (!copied.ok) return copied;
    const held = holds(path, copy.sha256);
    if (!held.ok) return held;
    if (!held.value) return mismatch(copy.target);
    mounts.push({ source: path, target: copy.target });
  }
  return ok(mounts);
}
