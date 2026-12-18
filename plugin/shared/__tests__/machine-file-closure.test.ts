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
  statSync,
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

/** The relative specifiers of a source file: static, re-exported, side-effect and dynamic imports, in any quote, template literals included. */
const SPECIFIER =
  /(?:\b(?:import|export)\b[^;'"`]*?\bfrom\s*|\bimport\s*\(\s*|(?:^|[;\n])\s*import\s*)(["'`])(\.[^"'`]*)\1/g;

const EXTENSIONS = ["", ".ts", ".tsx", ".js", "/index.ts", "/index.js"];

/** The file a relative specifier names from `from`, by the supported resolution rules, or null. */
function resolveLocal(from: string, specifier: string): string | null {
  const base = resolve(dirname(from), specifier);
  for (const extension of EXTENSIONS) {
    const candidate = `${base}${extension}`;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every file `entries` import, directly or through each other, under `root`. */
function importClosure(root: string, entries: string[]): Set<string> {
  const seen = new Set<string>();
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    const source = readFileSync(file, "utf8");
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = match[2] ?? "";
      // A template with a substitution names no one file.
      if (specifier.includes("${")) continue;
      const target = resolveLocal(file, specifier);
      if (target?.startsWith(root)) queue.push(target);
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
  expect(retiringFiles(REPO, closure)).toEqual([]);
});

test("the closure check names a retiring file reached through a kept one, in every import form", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-machine-file-closure-"));
  roots.push(root);
  const files: Record<string, string> = {
    "plugin/shared/machine-file/entry.ts": `import { kept } from '../kept';\nexport const entry = kept;\n`,
    "plugin/shared/kept.ts": `import '../dispatch/lib/side.ts';\nexport { other } from './other';\nexport const kept = import(\`./tpl\`);\n`,
    "plugin/shared/other.ts": `export const other = import('../dispatch/lib/dynamic');\n`,
    "plugin/shared/machine-file/barrel.ts": `export * from "../barrel-dir";\n`,
    "plugin/shared/barrel-dir/index.ts": `import type { T } from '../../hub/types.ts';\nexport type U = T;\n`,
    "plugin/shared/tpl.ts": `export const tpl = import(\`../dispatch/lib/tpl\`);\n`,
    "plugin/dispatch/lib/tpl.ts": `export const tpl = 1;\n`,
    "plugin/dispatch/lib/side.ts": `export const side = 1;\n`,
    "plugin/dispatch/lib/dynamic.ts": `export const dynamic = 1;\n`,
    "plugin/hub/types.ts": `export type T = 1;\n`,
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
  const closure = importClosure(root, [
    join(root, "plugin/shared/machine-file/entry.ts"),
    join(root, "plugin/shared/machine-file/barrel.ts"),
  ]);
  expect(retiringFiles(root, closure)).toEqual([
    "plugin/dispatch/lib/dynamic.ts",
    "plugin/dispatch/lib/side.ts",
    "plugin/dispatch/lib/tpl.ts",
    "plugin/hub/types.ts",
  ]);
});

test("the dispatcher's own reader reaches retiring files, which the shared reader does not", () => {
  const dispatcher = join(REPO, "plugin/dispatch/lib/machine-config.ts");
  const closure = importClosure(REPO, [dispatcher]);
  expect(retiringFiles(REPO, closure)).toContain("plugin/hub/host/client.ts");
});

test("the do-item start command imports no retiring file itself and reads the machine file through the shared reader", () => {
  const start = join(
    REPO,
    "plugin/skills/do-item/scripts/lib/start-command.ts",
  );
  // Its claim path still reaches the dispatcher through other kept files, so
  // the check covers the file's own imports, not its whole closure.
  const direct = [...readFileSync(start, "utf8").matchAll(SPECIFIER)]
    .map((match) => resolveLocal(start, match[2] ?? ""))
    .filter((file): file is string => file !== null);
  expect(direct).toContain(join(REPO, "plugin/shared/machine-file/config.ts"));
  expect(retiringFiles(REPO, new Set(direct))).toEqual([]);
});
