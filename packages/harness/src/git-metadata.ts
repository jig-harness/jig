// Scope: a fingerprint of a checkout's Git metadata, so a read-only attempt
// that edits `.git`, refs, config, hooks or the shared repository directory
// is refused even when HEAD, the index and the working tree still match.
// The scan yields between entries and checks the attempt's checkpoint, so a
// cancel or the deadline reaches it; a large file is fingerprinted by its
// size and times rather than read, and so is every file of the object store.
// The change time is one of them, since a writer cannot put it back.
import { createHash } from "node:crypto";
import {
  type Stats,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { gitDirs } from "./checkout.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";
import { type Checkpoint, checkPoint, endingOf, yieldInput } from "./time.ts";
import type { Ending } from "./watch.ts";

/** A file this large is fingerprinted by its size and times, not read. */
const READ_LIMIT_BYTES = 1024 * 1024;

type Digest = ReturnType<typeof createHash>;

interface Scan {
  readonly hash: Digest;
  readonly objectsRoot: string;
  readonly checkpoint?: Checkpoint | undefined;
}

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

const modeOf = (stat: Stats): number => stat.mode & 0o7777;

/** Feeds a directory's mode and, recursively, its entries. */
async function addDirectory(
  scan: Scan,
  label: string,
  path: string,
  stat: Stats,
): Promise<string | undefined> {
  scan.hash.update(`d\0${label}\0${modeOf(stat)}\n`);
  let names: string[];
  try {
    names = readdirSync(path).sort();
  } catch (error) {
    return `${label} cannot be read (${errorName(error)})`;
  }
  await yieldInput();
  for (const name of names) {
    checkPoint(scan.checkpoint);
    const problem = await addEntry(scan, `${label}/${name}`, join(path, name));
    if (problem !== undefined) return problem;
  }
  return undefined;
}

/** Feeds a file's mode and content, or its size and times where it is large or in the object store. */
function addFile(
  scan: Scan,
  label: string,
  path: string,
  stat: Stats,
): string | undefined {
  const mode = modeOf(stat);
  if (
    stat.size > READ_LIMIT_BYTES ||
    path === scan.objectsRoot ||
    inside(scan.objectsRoot, path)
  ) {
    scan.hash.update(
      `s\0${label}\0${mode}\0${stat.size}\0${stat.mtimeMs}\0${stat.ctimeMs}\n`,
    );
    return undefined;
  }
  try {
    const digest = createHash("sha256")
      .update(readFileSync(path))
      .digest("hex");
    scan.hash.update(`f\0${label}\0${mode}\0${digest}\n`);
    return undefined;
  } catch (error) {
    return `${label} cannot be read (${errorName(error)})`;
  }
}

async function addEntry(
  scan: Scan,
  label: string,
  path: string,
): Promise<string | undefined> {
  let stat: Stats;
  try {
    stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      scan.hash.update(`l\0${label}\0${readlinkSync(path)}\n`);
      return undefined;
    }
  } catch (error) {
    return `${label} cannot be read (${errorName(error)})`;
  }
  if (stat.isDirectory()) return addDirectory(scan, label, path, stat);
  if (stat.isFile()) return addFile(scan, label, path, stat);
  scan.hash.update(`o\0${label}\0${modeOf(stat)}\n`);
  return undefined;
}

/** Feeds the workspace's own `.git`: a file that points at the git directory, or the directory itself. */
function addDotGit(hash: Digest, workspace: string): string | undefined {
  const path = join(workspace, ".git");
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) hash.update(`gl\0${readlinkSync(path)}\n`);
    else if (stat.isDirectory()) hash.update("gd\n");
    else if (!stat.isFile()) hash.update("go\n");
    else {
      const bytes = readFileSync(path);
      hash.update(`gf\0${createHash("sha256").update(bytes).digest("hex")}\n`);
    }
    return undefined;
  } catch (error) {
    return `.git cannot be read (${errorName(error)})`;
  }
}

/**
 * The digest of a checkout's `.git`, Git directory and shared repository
 * metadata (the object store by size and times), or the ending that stopped
 * the scan.
 */
export async function gitMetadataDigest(
  workspace: string,
  checkpoint?: Checkpoint,
): Promise<Outcome<string> | Ending> {
  try {
    const found = gitDirs(workspace, checkpoint);
    if (!found.ok) return found;
    const dirs = found.value;
    const hash = createHash("sha256");
    const dotProblem = addDotGit(hash, workspace);
    if (dotProblem !== undefined)
      return refuse("dependency-unavailable", dotProblem);
    const scan: Scan = {
      hash,
      objectsRoot: join(dirs.commonDir, "objects"),
      checkpoint,
    };
    const roots: readonly (readonly [string, string])[] =
      dirs.commonDir === dirs.gitDir || inside(dirs.commonDir, dirs.gitDir)
        ? [["common", dirs.commonDir]]
        : [
            ["git", dirs.gitDir],
            ["common", dirs.commonDir],
          ];
    for (const [label, root] of roots) {
      const problem = await addEntry(scan, label, root);
      if (problem !== undefined)
        return refuse("dependency-unavailable", problem);
    }
    return ok(`sha256:${hash.digest("hex")}`);
  } catch (error) {
    return endingOf(error);
  }
}
