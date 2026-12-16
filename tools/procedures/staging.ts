/**
 * The files a check is given, as copies in a directory of their own. The check
 * can read where its mounts come from, so the directory's name says nothing of
 * the host: it is random, outside the home directory and open to its owner
 * alone. Each file is compared with its recorded digest after it was written
 * there, so what the check runs is what was recorded. The whole directory is
 * removed when the launch ends, and when this process is told to stop.
 */
import {
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { registerCleanup } from "../../plugin/shared/cleanup.ts";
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

const inside = (path: string, directory: string) =>
  path === directory || path.startsWith(`${directory}/`);

/** The host's temporary directory, or the system's own when that one is in the home directory. */
function neutralRoot(): string {
  const chosen = realpathSync(tmpdir());
  return inside(chosen, realpathSync(homedir())) ? "/tmp" : chosen;
}

/** How the path of every staging directory starts. */
export const stagePrefix = (): string => join(neutralRoot(), "jig-check-");

export interface Stage {
  directory: string;
  /** Remove the directory and everything in it; more than once does no harm. */
  remove(): void;
}

/** A new staging directory. */
export function openStage(): Outcome<Stage, "unwritable"> {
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
