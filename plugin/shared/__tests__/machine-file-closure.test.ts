/**
 * The machine-file reader is kept code: what it imports, directly and through
 * what those files import, never reaches a retiring area (the dispatcher and
 * its chat, the hub, `jig send`, `jig ask`, `jig worker` and the dispatch
 * dashboard). A skill, a tool or `jig budget` then reads the machine file
 * without loading any of them.
 */
import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

const REPO = resolve(import.meta.dir, "../../..");
const READER = join(REPO, "plugin/shared/machine-file");

/** The areas the delete-first plan retires, as paths from the repository root. */
const RETIRING = [
  "plugin/dispatch",
  "plugin/chat",
  "plugin/hub",
  "plugin/send",
  "plugin/ask",
  "plugin/worker",
  "dashboard",
];

const SPECIFIER =
  /(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+"([^"]+)"|import\(\s*"([^"]+)"\s*\)|^\s*import\s+"([^"]+)"/gm;

/** Every file `entries` import, directly or through each other, under `root`. */
function importClosure(root: string, entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (specifier === undefined || !specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      if (target.startsWith(root) && existsSync(target)) queue.push(target);
    }
  }
  return seen;
}

/** The files of `closure` inside a retiring area, as paths from `root`. */
function retiringFiles(root: string, closure: Set<string>): string[] {
  return [...closure]
    .map((file) => relative(root, file).split("\\").join("/"))
    .filter((file) =>
      RETIRING.some((area) => file === area || file.startsWith(`${area}/`)),
    )
    .sort();
}

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

test("the machine-file reader's import closure holds no file of a retiring area", () => {
  const entries = readdirSync(READER)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => join(READER, name));
  expect(entries.length).toBeGreaterThan(10);
  const closure = importClosure(REPO, entries);
  expect(closure.size).toBeGreaterThan(entries.length);
  expect(retiringFiles(REPO, closure)).toEqual([]);
});

test("the closure check names a retiring file reached through a kept one", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-machine-file-closure-"));
  roots.push(root);
  for (const [name, text] of Object.entries({
    "plugin/shared/machine-file/entry.ts": `import { kept } from "../kept.ts";\nexport const entry = kept;\n`,
    "plugin/shared/kept.ts": `import("../dispatch/lib/leak.ts");\nexport const kept = 1;\n`,
    "plugin/dispatch/lib/leak.ts": `export const leak = 1;\n`,
  })) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const closure = importClosure(root, [
    join(root, "plugin/shared/machine-file/entry.ts"),
  ]);
  expect(retiringFiles(root, closure)).toEqual(["plugin/dispatch/lib/leak.ts"]);
});

test("the dispatcher's own reader reaches retiring files, which the shared reader does not", () => {
  const dispatcher = join(REPO, "plugin/dispatch/lib/machine-config.ts");
  const closure = importClosure(REPO, [dispatcher]);
  expect(retiringFiles(REPO, closure).length).toBeGreaterThan(100);
});
