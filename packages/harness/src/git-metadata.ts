// Scope: a fingerprint of a checkout's Git metadata, so a read-only attempt
// that edits `.git`, refs, config, hooks or the shared repository directory
// is refused even when HEAD, the index and the working tree still match.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { gitDirs } from "./checkout.ts";
import { errorName, ok, type Outcome, refuse } from "./refusal.ts";

function inside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

type Digest = ReturnType<typeof createHash>;

/** Feeds a directory's mode and, recursively, its entries, except the object store. */
function addDirectory(
  hash: Digest,
  label: string,
  path: string,
  mode: number,
  objectsRoot: string,
): string | undefined {
  hash.update(`d\0${label}\0${mode}\n`);
  let names: string[];
  try {
    names = readdirSync(path).sort();
  } catch (error) {
    return `${label} cannot be read (${errorName(error)})`;
  }
  for (const name of names) {
    // New objects are content-addressed and cannot change what a name means.
    if (join(path, name) === objectsRoot) continue;
    const problem = addFile(
      hash,
      `${label}/${name}`,
      join(path, name),
      objectsRoot,
    );
    if (problem !== undefined) return problem;
  }
  return undefined;
}

function addFile(
  hash: Digest,
  label: string,
  path: string,
  objectsRoot: string,
): string | undefined {
  let stat: ReturnType<typeof lstatSync>;
  let target: string | undefined;
  let bytes: Buffer | undefined;
  try {
    stat = lstatSync(path);
    if (stat.isSymbolicLink()) target = readlinkSync(path);
    else if (stat.isFile()) bytes = readFileSync(path);
  } catch (error) {
    return `${label} cannot be read (${errorName(error)})`;
  }
  const mode = stat.mode & 0o7777;
  if (target !== undefined) hash.update(`l\0${label}\0${target}\n`);
  else if (stat.isDirectory())
    return addDirectory(hash, label, path, mode, objectsRoot);
  else if (bytes === undefined) hash.update(`o\0${label}\0${mode}\n`);
  else
    hash.update(
      `f\0${label}\0${mode}\0${createHash("sha256").update(bytes).digest("hex")}\n`,
    );
  return undefined;
}

function addDotGit(hash: Digest, workspace: string): string | undefined {
  const path = join(workspace, ".git");
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    return `.git cannot be read (${errorName(error)})`;
  }
  if (stat.isSymbolicLink()) {
    hash.update(`gl\0${readlinkSync(path)}\n`);
    return undefined;
  }
  if (stat.isDirectory()) {
    hash.update("gd\n");
    return undefined;
  }
  if (!stat.isFile()) {
    hash.update("go\n");
    return undefined;
  }
  const bytes = readFileSync(path);
  hash.update(`gf\0${createHash("sha256").update(bytes).digest("hex")}\n`);
  return undefined;
}

/** The digest of a checkout's `.git`, Git directory and shared repository metadata. */
export function gitMetadataDigest(workspace: string): Outcome<string> {
  const found = gitDirs(workspace);
  if (!found.ok) return found;
  const dirs = found.value;
  const hash = createHash("sha256");
  const dotProblem = addDotGit(hash, workspace);
  if (dotProblem !== undefined)
    return refuse("dependency-unavailable", dotProblem);
  const objectsRoot = join(dirs.commonDir, "objects");
  const roots: readonly (readonly [string, string])[] =
    dirs.commonDir === dirs.gitDir || inside(dirs.commonDir, dirs.gitDir)
      ? [["common", dirs.commonDir]]
      : [
          ["git", dirs.gitDir],
          ["common", dirs.commonDir],
        ];
  for (const [label, root] of roots) {
    const problem = addFile(hash, label, root, objectsRoot);
    if (problem !== undefined) return refuse("dependency-unavailable", problem);
  }
  return ok(`sha256:${hash.digest("hex")}`);
}
