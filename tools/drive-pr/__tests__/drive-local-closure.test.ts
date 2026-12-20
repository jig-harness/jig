// The level-1 loop and the round tasks stand alone: the import closure of
// their entry files reaches only the drive skill and harness shared libraries.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const SCRIPTS = join(REPO, "packages/harness/src/skills/drive-pr");
const ENTRIES = [
  join(SCRIPTS, "drive-local.ts"),
  join(SCRIPTS, "round-task.ts"),
  join(SCRIPTS, "lib/local/loop.ts"),
  join(SCRIPTS, "lib/round-tasks/run.ts"),
];
const OWN = `${relative(REPO, SCRIPTS)}/`;
const SHARED = "packages/harness/src/shared/";

const transpiler = new Bun.Transpiler({ loader: "ts" });

/** Every TypeScript file `entry` reaches by relative imports, type-only ones included. */
function closure(entry: string): Map<string, string> {
  const from = new Map<string, string>([[entry, ""]]);
  const stack = [entry];
  while (stack.length > 0) {
    const file = stack.pop() as string;
    const source = readFileSync(file, "utf8").replace(/^#!.*/, "");
    const specifiers = [
      ...transpiler.scanImports(source).map((i) => i.path),
      ...[
        ...source.matchAll(/(?:import|export)\s+type\s[^;]*?from\s+"([^"]+)"/g),
      ].map((m) => m[1] as string),
    ];
    for (const spec of specifiers) {
      if (!spec.startsWith(".")) continue;
      const target = resolve(dirname(file), spec);
      if (!/\.tsx?$/.test(target) || !existsSync(target) || from.has(target))
        continue;
      from.set(target, file);
      stack.push(target);
    }
  }
  return from;
}

/** `file` and the chain of importers back to the entry. */
function chain(from: Map<string, string>, file: string): string {
  const path = [relative(REPO, file)];
  for (let at = from.get(file); at; at = from.get(at))
    path.push(relative(REPO, at));
  return path.join(" <- ");
}

describe("drive-local import closure", () => {
  for (const entry of ENTRIES)
    test(relative(REPO, entry), () => {
      const from = closure(entry);
      expect(from.size).toBeGreaterThan(1);
      const reached = [...from.keys()]
        .filter((f) => {
          const path = relative(REPO, f);
          return (
            path.startsWith("packages/") &&
            !path.startsWith(OWN) &&
            !path.startsWith(SHARED)
          );
        })
        .map((f) => chain(from, f));
      expect(reached).toEqual([]);
    });
});
