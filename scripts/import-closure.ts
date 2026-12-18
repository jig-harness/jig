// The repository files a set of entry modules reaches through their static
// and literal dynamic relative imports. Check scoping forces a check to run
// when any file of its closure changes, so the forcing set follows the code
// instead of a hand-kept list that drifts when an import is added.
//
// Specifiers resolve as test reach resolves them (Bun's implied extensions,
// directory entry points, TypeScript sources imported under a `.js` name), so
// the two walks agree on what a module loads.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { relativeCandidates, scanSpecifiers } from "./test-reach.ts";

/** A relative import that names no regular file inside the repository. */
class UnresolvedImportError extends Error {}

/** Whether `path` names a regular file inside `root`, not through a symlink. */
function isRepositoryFile(root: string, path: string): boolean {
  if (path === ".." || path.startsWith("../") || path.startsWith("/"))
    return false;
  // `existsSync` also answers a candidate under a file (`a.ts/index.ts`).
  const full = join(root, path);
  return existsSync(full) && lstatSync(full).isFile();
}

/** The repository file a relative specifier in `from` loads. */
function resolveSpecifier(
  root: string,
  from: string,
  specifier: string,
): string {
  const found = relativeCandidates(specifier, from)?.find((candidate) =>
    isRepositoryFile(root, candidate),
  );
  if (found === undefined)
    throw new UnresolvedImportError(
      `${from}: relative import ${specifier} names no file in the repository`,
    );
  return found;
}

/**
 * Repository-relative, slash-separated paths of `entries` and every file they
 * reach through relative imports. Package imports are left out: a dependency
 * change shows as a lockfile change. Throws when a file cannot be read or
 * parsed, or a relative import names no regular file inside `root` (outside
 * it, or only through a symlink), so a caller can fail closed.
 */
export function importClosure(
  root: string,
  entries: readonly string[],
): ReadonlySet<string> {
  const reached = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (reached.has(file)) continue;
    reached.add(file);
    const source = readFileSync(join(root, file), "utf8");
    for (const specifier of scanSpecifiers(file, source))
      if (specifier.startsWith("."))
        pending.push(resolveSpecifier(root, file, specifier));
  }
  return reached;
}
