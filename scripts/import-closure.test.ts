import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { importClosure } from "./import-closure.ts";

const roots: string[] = [];

/** A throwaway repository holding `files`, each path relative to its root. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "import-closure-"));
  roots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

test("reaches every file the entries import, transitively, and nothing else", () => {
  const root = tree({
    "scripts/entry.ts": `#!/usr/bin/env bun\nimport { a } from "../lib/a.ts";\nimport "node:fs";\nimport { x } from "some-package";\nexport const e = a;\n`,
    "lib/a.ts": `import { b } from "./b";\nimport data from "./vendor/data.mjs";\nexport const a = [b, data];\n`,
    "lib/b.ts": `export const b = await import("./dir");\n`,
    "lib/dir/index.ts": `export const leaf = 1;\n`,
    "lib/vendor/data.mjs": `export default 2;\n`,
    "lib/unrelated.ts": `import { a } from "./a.ts";\nexport const u = a;\n`,
  });
  expect([...importClosure(root, ["scripts/entry.ts"])].sort()).toEqual([
    "lib/a.ts",
    "lib/b.ts",
    "lib/dir/index.ts",
    "lib/vendor/data.mjs",
    "scripts/entry.ts",
  ]);
});

test("a relative import that names no file throws, so a caller can fail closed", () => {
  const root = tree({
    "scripts/entry.ts": `import { gone } from "./gone.ts";\nexport const e = gone;\n`,
  });
  expect(() => importClosure(root, ["scripts/entry.ts"])).toThrow(
    "scripts/entry.ts: relative import ./gone.ts names no file",
  );
});
