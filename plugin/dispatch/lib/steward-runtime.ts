import {
  constants,
  accessSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { swallow } from "../../shared/errors.ts";
import { attempt, failed, ok } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";

export const STEWARD_INSTALLATION_FAILURE =
  "steward runtime installation failure";

const REQUIRED = [
  "skills/steward/SKILL.md",
  "skills/steward/scripts/steward.ts",
  "dispatch/bunfig.toml",
  "jig.ts",
];

const PREFIX = "jig-steward-";
/** A copy whose owner is gone is reclaimed after this long: a pass that outlives its supervisor ends well inside it. */
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
const SPECIFIER =
  /(?:\bfrom\s*|\bimport[\s(]*|\brequire\(\s*)["'](\.{1,2}\/[^"']+)["']/g;

/** The relative imports of the entries, followed through the copy, that do not resolve to a file. */
export function missingImports(root: string, entries: string[]): string[] {
  const seen = new Set<string>();
  const missing = new Set<string>();
  const queue = entries.map((entry) => join(root, entry));
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    seen.add(file);
    if (!/\.(?:ts|tsx|js|mjs)$/.test(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      missing.add(file.slice(root.length + 1));
      continue;
    }
    for (const match of text.matchAll(SPECIFIER)) {
      const target = resolve(dirname(file), match[1] as string);
      const found = [target, `${target}.ts`, join(target, "index.ts")].find(
        (candidate) => {
          try {
            return statSync(candidate).isFile();
          } catch (err) {
            swallow(err, "a missing import target is reported, not thrown");
            return false;
          }
        },
      );
      if (found === undefined) missing.add(target.slice(root.length + 1));
      else queue.push(found);
    }
  }
  return [...missing].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Remove copies a killed supervisor left: owner process gone and the copy old. */
export function reclaimAbandonedRuntimes(
  parent = tmpdir(),
  now = currentMs(),
): void {
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch (error) {
    swallow(error, "could not list abandoned steward runtime copies");
    return;
  }
  for (const name of names) {
    try {
      const match = new RegExp(`^${PREFIX}(\\d+)-`).exec(name);
      if (match === null || alive(Number(match[1]))) continue;
      const path = join(parent, name);
      if (now - statSync(path).mtimeMs < ABANDONED_AFTER_MS) continue;
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      swallow(error, "could not reclaim an abandoned steward runtime copy");
    }
  }
}

/**
 * Pin the dispatcher release outside the vendor's replaceable cache. The copy
 * goes in a new directory under `parent`, and abandoned copies older than a
 * day in `parent` are deleted first, so pass only a directory meant for them.
 */
export function keepStewardRuntime(
  source = resolve(import.meta.dir, "../.."),
  parent = tmpdir(),
) {
  reclaimAbandonedRuntimes(parent);
  const created = attempt("installation", STEWARD_INSTALLATION_FAILURE, () =>
    mkdtempSync(join(parent, `${PREFIX}${process.pid}-`)),
  );
  if (!created.ok) return created;
  const directory = created.value;
  const copied = attempt("installation", STEWARD_INSTALLATION_FAILURE, () => {
    cpSync(source, directory, {
      recursive: true,
      dereference: true,
      filter: (path) => basename(path) !== "__tests__",
    });
    for (const path of REQUIRED) {
      const file = join(directory, path);
      if (!statSync(file).isFile())
        return failed(
          "installation",
          `${STEWARD_INSTALLATION_FAILURE}: ${path} is not a regular file`,
        );
      accessSync(file, constants.R_OK);
    }
    const absent = missingImports(directory, REQUIRED);
    if (absent.length > 0)
      return failed(
        "installation",
        `${STEWARD_INSTALLATION_FAILURE}: ${absent.slice(0, 5).join(", ")} missing`,
      );
    return ok(directory);
  });
  const validated = copied.ok ? copied.value : copied;
  if (!validated.ok) releaseStewardRuntime(directory);
  return validated;
}

export function releaseStewardRuntime(directory: string): void {
  try {
    rmSync(directory, { recursive: true, force: true });
  } catch (error) {
    swallow(error, "could not remove the steward runtime copy");
  }
}
