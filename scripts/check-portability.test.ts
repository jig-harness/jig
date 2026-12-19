import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import {
  checkPortability,
  PLANNED_ROOTS,
  PORTABLE_ROOTS,
  type PortabilityScope,
  portabilityFindings,
  portableRoots,
} from "./check-portability.ts";

const root = join(import.meta.dir, "..");
const fixtures = join(import.meta.dir, "tests/fixtures/portability");
const CORE: PortabilityScope = {
  roots: ["plugin/portable/core/"],
  shared: [],
  allowed: [],
};

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

/** A scratch repository holding `files`, outside any git work tree. */
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "check-portability-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

/** Each finding as `file:line rule`, and the chain of the first. */
function found(dir: string, scope: PortabilityScope = CORE) {
  const read = portabilityFindings(dir, scope);
  if (!read.ok) throw new Error(read.reason);
  return read.findings.map((f) => `${f.file}:${f.line} ${f.rule}`);
}

describe("the negative fixtures each fail", () => {
  test.each([
    [
      "bun-import",
      "plugin/portable/core/store.ts:1 portability:runtime-module",
    ],
    [
      "node-import",
      "plugin/portable/core/files.ts:1 portability:runtime-module",
    ],
    ["transitive", "plugin/shared/paths.ts:1 portability:runtime-module"],
    ["bare-bun", "plugin/portable/core/files.ts:1 portability:runtime-global"],
    [
      "bare-process",
      "plugin/portable/core/env.ts:1 portability:runtime-global",
    ],
    ["bare-deno", "plugin/portable/core/args.ts:1 portability:runtime-global"],
    [
      "global-alias",
      "plugin/portable/core/alias.ts:1 portability:runtime-global",
    ],
  ])("%s", (fixture, finding) => {
    const dir = join(fixtures, fixture);
    expect(found(dir)).toEqual([finding]);
    expect(checkPortability(dir, CORE)).toBe(1);
  });

  test("a transitive finding names the chain of imports that reached it", () => {
    const read = portabilityFindings(join(fixtures, "transitive"), CORE);
    if (!read.ok) throw new Error(read.reason);
    expect(read.findings[0]?.chain).toEqual([
      "plugin/portable/core/sync.ts",
      "plugin/shared/paths.ts",
    ]);
    expect(read.findings[0]?.problem).toContain(
      "reached from plugin/portable/core/sync.ts",
    );
  });
});

describe("the positive fixture passes", () => {
  test("type-only imports, names as properties or keys, a declared name, tests", () => {
    const dir = join(fixtures, "pass");
    const read = portabilityFindings(dir, CORE);
    expect(read).toEqual({
      ok: true,
      files: [
        "plugin/portable/core/later.ts",
        "plugin/portable/core/sync.ts",
        "plugin/shared/helper.ts",
      ],
      findings: [],
    });
    expect(checkPortability(dir, CORE)).toBe(0);
  });
});

describe("what else the rules find", () => {
  const core = (source: string, more: Record<string, string> = {}) =>
    found(scratch({ "plugin/portable/core/unit.ts": source, ...more }));

  test("a runtime global through the global object, bracketed or not", () => {
    expect(
      core(`export const a = globalThis.process;
export const b = globalThis["Bun"];
export const c = self.Deno;`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-global",
      "plugin/portable/core/unit.ts:2 portability:runtime-global",
      "plugin/portable/core/unit.ts:3 portability:runtime-global",
    ]);
  });

  test("code a TypeScript enum or namespace runs is read", () => {
    expect(
      core(`export enum E { pid = process.pid }
export namespace N { export const read = () => Bun.file("x"); }
declare namespace D { const x: typeof process }
export enum Fine { a = 1, process = 2 }`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-global",
      "plugin/portable/core/unit.ts:2 portability:runtime-global",
    ]);
  });

  test("a chain of global-object names reaches the same globals", () => {
    expect(
      core(`export const a = globalThis.globalThis.process.env;
export const b = globalThis["globalThis"]["Bun"].file("x");
export const c = globalThis.globalThis;
export const ok = globalThis.setTimeout;`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-global",
      "plugin/portable/core/unit.ts:2 portability:runtime-global",
      "plugin/portable/core/unit.ts:3 portability:runtime-global",
    ]);
  });

  test("import.meta is read only for a fixed portable property", () => {
    expect(
      core(`export const a = import.meta["d" + "ir"];
const meta = import.meta;
export const b = meta.dir;
export const c = import.meta.url;`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-global",
      "plugin/portable/core/unit.ts:2 portability:runtime-global",
    ]);
  });

  test("parameter properties and qualified import aliases run code", () => {
    expect(
      core(`export class C { constructor(public home = process.env.HOME) {} }
import file = Bun.file;
export const read = () => file("x");`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-global",
      "plugin/portable/core/unit.ts:2 portability:runtime-global",
    ]);
  });

  test("an import equals binding named like a runtime global is a declared name", () => {
    expect(
      core(
        `import process = require("../../shared/portable.ts");\nexport const v = process.value;`,
        { "plugin/shared/portable.ts": "export const value = 1;\n" },
      ),
    ).toEqual([]);
  });

  test("a require-form import equals declaration is an import", () => {
    expect(core(`import fs = require("fs");\nexport const x = fs;`)).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-module",
    ]);
  });

  test("a declared runtime global is still the runtime's", () => {
    expect(
      core(`declare const process: { env: Record<string, string> };
export const home = process.env.HOME;`),
    ).toEqual(["plugin/portable/core/unit.ts:2 portability:runtime-global"]);
  });

  test("a bare built-in, bun itself, a package, and the other runtime globals", () => {
    expect(
      core(`import { readFileSync } from "fs";
import { $ } from "bun";
import { z } from "zod";
import { sql } from "drizzle-orm/sql";
export const here = () => [__dirname, require("x"), Buffer.from("a"), import.meta.dir];
export const used = [readFileSync, $, z, sql];`),
    ).toEqual([
      "plugin/portable/core/unit.ts:1 portability:runtime-module",
      "plugin/portable/core/unit.ts:2 portability:runtime-module",
      "plugin/portable/core/unit.ts:3 portability:package-import",
      "plugin/portable/core/unit.ts:4 portability:package-import",
      "plugin/portable/core/unit.ts:5 portability:runtime-global",
      "plugin/portable/core/unit.ts:5 portability:runtime-global",
      "plugin/portable/core/unit.ts:5 portability:runtime-global",
      "plugin/portable/core/unit.ts:5 portability:runtime-global",
    ]);
  });

  test("an allowed package passes", () => {
    const dir = scratch({
      "plugin/portable/core/unit.ts": `import { sql } from "drizzle-orm/sql";\nexport const q = sql;\n`,
    });
    expect(found(dir, { ...CORE, allowed: ["drizzle-orm"] })).toEqual([]);
  });

  test("an allowed vendored bundle's globals pass; its imports and any other vendored file are checked", () => {
    const dir = scratch({
      "plugin/portable/storage/ops.ts": `import { sql } from "../../shared/vendor/orm.mjs";
import { other } from "../../shared/vendor/other.mjs";
export const q = [sql, other];
`,
      "plugin/shared/vendor/orm.mjs": `import { blob } from "./orm-chunk.mjs";
import { readFileSync } from "node:fs";
export const sql = () => (typeof Buffer !== "undefined" ? Buffer.from("a") : blob);
export const read = readFileSync;
`,
      "plugin/shared/vendor/orm-chunk.mjs": `import "bun:sqlite";
export const blob = Buffer.alloc(1);
`,
      "plugin/shared/vendor/other.mjs": `export const other = Buffer.from("b");
`,
    });
    const scope = { ...CORE, roots: ["plugin/portable/storage/"] };
    // The bundle's own Buffer passes; its node:fs import, and its sibling
    // chunk, not listed, are held to every rule.
    expect(
      found(dir, {
        ...scope,
        vendored: ["plugin/shared/vendor/orm.mjs"],
      }),
    ).toEqual([
      "plugin/shared/vendor/orm.mjs:2 portability:runtime-module",
      "plugin/shared/vendor/other.mjs:1 portability:runtime-global",
      "plugin/shared/vendor/orm-chunk.mjs:1 portability:runtime-module",
      "plugin/shared/vendor/orm-chunk.mjs:2 portability:runtime-global",
    ]);
    // Listed too, the chunk's Buffer passes and its bun:sqlite import does not.
    expect(
      found(dir, {
        ...scope,
        vendored: [
          "plugin/shared/vendor/orm.mjs",
          "plugin/shared/vendor/orm-chunk.mjs",
        ],
      }),
    ).toEqual([
      "plugin/shared/vendor/orm.mjs:2 portability:runtime-module",
      "plugin/shared/vendor/other.mjs:1 portability:runtime-global",
      "plugin/shared/vendor/orm-chunk.mjs:1 portability:runtime-module",
    ]);
    expect(found(dir, scope)).toEqual([
      "plugin/shared/vendor/orm.mjs:2 portability:runtime-module",
      "plugin/shared/vendor/orm.mjs:3 portability:runtime-global",
      "plugin/shared/vendor/orm.mjs:3 portability:runtime-global",
      "plugin/shared/vendor/other.mjs:1 portability:runtime-global",
      "plugin/shared/vendor/orm-chunk.mjs:1 portability:runtime-module",
      "plugin/shared/vendor/orm-chunk.mjs:2 portability:runtime-global",
    ]);
  });

  test("an allowed vendored bundle's other runtime globals are still found", () => {
    const dir = scratch({
      "plugin/portable/storage/ops.ts": `import { sql } from "../../shared/vendor/orm.mjs";
export const q = sql;
`,
      "plugin/shared/vendor/orm.mjs": `export const sql = () => Buffer.from("a");
export const cwd = () => process.cwd();
export const run = () => Bun.spawn(["x"]);
export const dir = () => import.meta.dir;
`,
    });
    expect(
      found(dir, {
        ...CORE,
        roots: ["plugin/portable/storage/"],
        vendored: ["plugin/shared/vendor/orm.mjs"],
      }),
    ).toEqual([
      "plugin/shared/vendor/orm.mjs:2 portability:runtime-global",
      "plugin/shared/vendor/orm.mjs:3 portability:runtime-global",
      "plugin/shared/vendor/orm.mjs:4 portability:runtime-global",
    ]);
  });

  test("a dynamic import of a literal is followed; of a computed name, found", () => {
    expect(
      core(
        `export const a = () => import("./later.ts");
export const b = (name: string) => import(name);`,
        { "plugin/portable/core/later.ts": `import "node:os";\n` },
      ),
    ).toEqual([
      "plugin/portable/core/later.ts:1 portability:runtime-module",
      "plugin/portable/core/unit.ts:2 portability:unfollowed-import",
    ]);
  });

  test("an import of a file only a loader reads is found; JSON is not", () => {
    expect(
      core(
        `import schema from "../schema.sql" with { type: "text" };
import shape from "./shape.json" with { type: "json" };
export const both = [schema, shape];`,
        {
          "plugin/portable/schema.sql": "select 1;\n",
          "plugin/portable/core/shape.json": "{}\n",
        },
      ),
    ).toEqual(["plugin/portable/core/unit.ts:1 portability:unfollowed-import"]);
  });

  test("an export from a module is followed, an export of types is not", () => {
    expect(
      core(
        `export { a } from "../../shared/a.ts";
export type { B } from "../../shared/b.ts";`,
        {
          "plugin/shared/a.ts": `export const a = process.argv;\n`,
          "plugin/shared/b.ts": `import "node:fs";\nexport type B = number;\n`,
        },
      ),
    ).toEqual(["plugin/shared/a.ts:1 portability:runtime-global"]);
  });

  test("a shared module declared portable is checked whether the core imports it or not", () => {
    const dir = scratch({
      "plugin/portable/core/unit.ts": "export const unit = 1;\n",
      "plugin/shared/outcome.ts": `import { log } from "./log.ts";\nexport const ok = log;\n`,
      "plugin/shared/log.ts": `export const log = () => process.stderr;\n`,
    });
    expect(
      found(dir, { ...CORE, shared: ["plugin/shared/outcome.ts"] }),
    ).toEqual(["plugin/shared/log.ts:1 portability:runtime-global"]);
  });
});

describe("when it cannot check", () => {
  test("no core, a declared shared module missing, an import of nothing, a file that does not parse", () => {
    expect(checkPortability(scratch({ "README.md": "x\n" }), CORE)).toBe(2);
    expect(
      checkPortability(
        scratch({ "plugin/portable/core/unit.ts": "export const a = 1;\n" }),
        { ...CORE, shared: ["plugin/shared/gone.ts"] },
      ),
    ).toBe(2);
    expect(
      checkPortability(
        scratch({ "plugin/portable/core/unit.ts": `import "./gone.ts";\n` }),
        CORE,
      ),
    ).toBe(2);
    expect(
      checkPortability(
        scratch({ "plugin/portable/core/unit.ts": "export function (\n" }),
        CORE,
      ),
    ).toBe(2);
  });
});

describe("imports of component files", () => {
  test("an extensionless import resolves to a .tsx file or a .tsx index", () => {
    const dir = scratch({
      "plugin/portable/core/a.ts": `import "./screen";\nimport "./panel";\n`,
      "plugin/portable/core/screen.tsx": "export const s = 1;\n",
      "plugin/portable/core/panel/index.tsx": "export const p = 1;\n",
    });
    expect(found(dir)).toEqual([]);
    expect(checkPortability(dir, CORE)).toBe(0);
  });
});

describe("the core of the packages", () => {
  const PLANNED = "packages/hub/src/core/";

  test("the hub package's core is a planned root, not yet a required one", () => {
    expect(PLANNED_ROOTS).toEqual([PLANNED]);
    expect(PORTABLE_ROOTS).not.toContain(PLANNED);
  });

  test("a planned root is read once its directory exists and ignored before", () => {
    const without = scratch({
      "plugin/portable/core/unit.ts": "export const a = 1;\n",
    });
    expect(portableRoots(without)).toEqual([...PORTABLE_ROOTS]);
    const withCore = scratch({
      "plugin/portable/core/unit.ts": "export const a = 1;\n",
      [`${PLANNED}unit.ts`]: "export const b = 2;\n",
    });
    expect(portableRoots(withCore)).toEqual([...PORTABLE_ROOTS, PLANNED]);
  });

  test("a planned root that is present but invalid is unchecked, not skipped", () => {
    const dir = scratch({
      "plugin/portable/core/unit.ts": "export const a = 1;\n",
    });
    mkdirSync(join(dir, "packages/hub/src"), { recursive: true });
    symlinkSync(join(dir, "gone"), join(dir, PLANNED.slice(0, -1)));
    expect(portableRoots(dir)).toEqual([...PORTABLE_ROOTS, PLANNED]);
    expect(checkPortability(dir)).toBe(2);
  });

  test("a framework import in the packages' core is reported with the design sentence", () => {
    const dir = scratch({
      "plugin/portable/core/unit.ts": "export const a = 1;\n",
      "plugin/portable/storage/unit.ts": "export const s = 1;\n",
      [`${PLANNED}routes.ts`]: `import { Elysia } from "elysia";\nexport const app = new Elysia();\n`,
    });
    const read = portabilityFindings(dir, {
      roots: portableRoots(dir),
      shared: [],
      allowed: [],
    });
    if (!read.ok) throw new Error(read.reason);
    expect(read.findings.map((f) => `${f.file}:${f.line} ${f.rule}`)).toEqual([
      `${PLANNED}routes.ts:1 portability:package-import`,
    ]);
    expect(read.findings[0]?.remedy).toContain(
      "Keep framework imports outside the core.",
    );
    expect(read.findings[0]?.remedy).toContain("design/hub-interfaces.md");
  });
});

test("passes on this repository, as the gates run it", () => {
  const run = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "check-portability.ts"), root],
    { stdout: "pipe", stderr: "pipe" },
  );
  expectSpawnExit(run, 0);
  expect(run.stdout.toString()).toContain("portability: OK");
});
