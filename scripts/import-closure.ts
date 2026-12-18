// The repository files a set of entry modules reaches through their static
// and literal dynamic relative imports. Check scoping forces a check to run
// when any file of its closure changes, so the forcing set follows the code
// instead of a hand-kept list that drifts when an import is added.

import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";

/** Files whose imports are scanned; any other reached file is a leaf. */
const SCANNED = /\.[cm]?[jt]sx?$/;

/** A relative import that names no file in the repository. */
class UnresolvedImportError extends Error {}

/** The repository path a relative specifier names, trying `.ts` and `index.ts` as Bun does. */
function resolveSpecifier(
  root: string,
  from: string,
  specifier: string,
): string {
  const target = posix.normalize(posix.join(posix.dirname(from), specifier));
  for (const candidate of [target, `${target}.ts`, `${target}/index.ts`])
    if (statSync(join(root, candidate), { throwIfNoEntry: false })?.isFile())
      return candidate;
  throw new UnresolvedImportError(
    `${from}: relative import ${specifier} names no file`,
  );
}

/**
 * Repository-relative, slash-separated paths of `entries` and every file they
 * reach through relative imports. Package imports are left out: a dependency
 * change shows as a lockfile change. Throws when a file cannot be read or a
 * relative import names no file, so a caller can fail closed.
 */
export function importClosure(
  root: string,
  entries: readonly string[],
): ReadonlySet<string> {
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({ loader: "tsx" });
  const reached = new Set<string>();
  const pending = [...entries];
  while (pending.length > 0) {
    const file = pending.pop() as string;
    if (reached.has(file)) continue;
    reached.add(file);
    if (!SCANNED.test(file)) continue;
    const source = readFileSync(join(root, file), "utf8").replace(
      /^#![^\n]*\n/,
      "",
    );
    const transpiler = /x$/.test(file) ? tsx : ts;
    for (const { path } of transpiler.scanImports(source))
      if (path.startsWith("."))
        pending.push(resolveSpecifier(root, file, path));
  }
  return reached;
}
