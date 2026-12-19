/**
 * The files a check is given, as copies in a directory of their own. The check
 * can read where its mounts come from, so the directory's path says nothing of
 * the host: it is a random name in `/tmp`, never in a directory a variable or
 * the user chose. It is open to its owner alone. Each file is compared with its recorded digest after it was written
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
  rmSync,
  writeFileSync,
} from "node:fs";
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

/** How the path of every staging directory starts: in the system's own temporary directory, whatever the environment calls its own. */
export const stagePrefix = (): string => "/tmp/jig-check-";

/** A test's random scope, told apart from another concurrently running suite's. */
export const STAGE_SCOPE_ENV = "JIG_CHECK_STAGE_SCOPE";

const STAGE_SCOPE = /^[a-z0-9]{16}$/;

/**
 * How the path of a staging directory starts for this process: the base
 * prefix, widened by an opaque digest of a test's scope while one is active.
 * Hashing keeps caller-chosen text out of the path a check can read, and a
 * scope applies only to test runs and only when it is 16 lowercase
 * alphanumerics. A scope never chooses the directory.
 */
export const scopedStagePrefix = (scope?: string): string => {
  const chosen =
    scope ??
    (process.env.NODE_ENV === "test"
      ? process.env[STAGE_SCOPE_ENV]
      : undefined);
  if (chosen === undefined || !STAGE_SCOPE.test(chosen)) return stagePrefix();
  const opaque = sha256(`stage scope ${chosen}`).slice(0, 16);
  return `${stagePrefix()}${opaque}_`;
};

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
    () => mkdtempSync(scopedStagePrefix()),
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
