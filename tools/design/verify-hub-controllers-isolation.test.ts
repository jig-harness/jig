import { afterEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { ensureGenerated } from "./hub-controllers/codec.ts";
import { isolationIssues } from "./hub-controllers/isolation.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const SKELETON = "tools/design/hub-controllers/skeleton.ts";
const TARGET = JSON.stringify(`../../${SKELETON}`);
/** A repository file that is not test-only itself but loads one that is. */
const HELPER = JSON.stringify("../../lib/helper.ts");
const IMPORTS = "imports a test-only Hub controller module";
const NAMES = "names a test-only Hub controller module";
const LOADER = "uses require or createRequire, which the gate cannot inspect";
const COMPUTED =
  "imports a computed module specifier, which the gate cannot inspect";
const refused = (specifier: string): string =>
  `imports ${specifier}, which the gate cannot inspect`;
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function put(dir: string, path: string, content: string): void {
  const full = join(dir, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
  temps.push(dir);
  mkdirSync(join(dir, "packages"), { recursive: true });
  put(dir, SKELETON, "export const Skeleton = 1;\n");
  put(dir, "lib/helper.ts", `export * from "../${SKELETON}";\n`);
  put(dir, "plugin/y/ok.ts", "export const ok = 1;\n");
  return dir;
}

/** The issue each source gets as a shipped file of its own, `undefined` when it has none. */
function issuesOf(
  sources: Readonly<Record<string, string>>,
): Record<string, string | undefined> {
  const dir = sandbox();
  for (const [name, source] of Object.entries(sources))
    put(dir, `plugin/y/${name}.ts`, source);
  const { issues } = isolationIssues(dir);
  return Object.fromEntries(
    Object.keys(sources).map((name) => {
      const prefix = `plugin/y/${name}.ts: `;
      return [
        name,
        issues.find((issue) => issue.startsWith(prefix))?.slice(prefix.length),
      ];
    }),
  );
}

/** Each key of `sources` with the same expected issue. */
const all = (
  sources: Readonly<Record<string, string>>,
  issue: string,
): Record<string, string> =>
  Object.fromEntries(Object.keys(sources).map((name) => [name, issue]));

describe("the isolation scan", () => {
  test("finds this repository's shipped files clean", () => {
    expect(ensureGenerated(ROOT)).toBeUndefined();
    const { files, issues } = isolationIssues(ROOT);
    expect(issues).toEqual([]);
    expect(files).toBeGreaterThan(0);
  });

  test("finds every form of import shipped code uses, directly or through another file", () => {
    const sources = {
      "static-import": `import { Skeleton } from ${TARGET};\n`,
      "side-effect": `import ${TARGET};\n`,
      "type-import": `import type { Skeleton } from ${TARGET};\n`,
      "type-expression": `export type T = typeof import(${TARGET});\n`,
      "re-export": `export { Skeleton } from ${TARGET};\n`,
      "export-all": `export * from ${TARGET};\n`,
      dynamic: `await import(${TARGET});\n`,
      "template-path": `await import(\`../../tools/design/hub-contract/stand-in.ts\`);\n`,
      "missing-target": 'import "../../tools/design/hub-contract/gone.ts";\n',
      indirect: `import { Skeleton } from ${HELPER};\n`,
      "dynamic-indirect": `await import(${HELPER});\n`,
    };
    expect(issuesOf(sources)).toEqual(all(sources, IMPORTS));
    expect(
      issuesOf({
        comment: `/** See ${SKELETON}. */\nimport { ok } from "./ok.ts";\n`,
        builtins:
          'import { join } from "node:path";\nimport { SQL } from "bun";\nimport { Database } from "bun:sqlite";\n',
      }),
    ).toEqual({ comment: undefined, builtins: undefined });
  });

  test("reports a scanned directory that is not there", () => {
    const dir = sandbox();
    rmSync(join(dir, "plugin"), { recursive: true });
    expect(isolationIssues(dir)).toEqual({
      files: 0,
      issues: ["plugin/: not found, so its imports were not checked"],
    });
  });

  test("ignores test files as roots but follows one a shipped file loads", () => {
    const dir = sandbox();
    put(dir, "plugin/y/a.test.ts", `import ${TARGET};\n`);
    put(dir, "plugin/y/__tests__/b.ts", `import "../${SKELETON}";\n`);
    expect(isolationIssues(dir).issues).toEqual([]);
    put(dir, "plugin/y/c.ts", 'import "./a.test.ts";\n');
    expect(isolationIssues(dir).issues).toEqual([`plugin/y/c.ts: ${IMPORTS}`]);
  });

  test("refuses a path it does not resolve", () => {
    expect(
      issuesOf({
        computed: `const path = ${HELPER};\nawait import(path);\n`,
        concatenated: 'await import("../../lib/" + "helper.ts");\n',
        missing: 'import "./gone.ts";\n',
        absolute: 'import "/srv/lib/helper.ts";\n',
        url: `import ${JSON.stringify(pathToFileURL("/srv/lib/helper.ts").href)};\n`,
        subpath: 'import "#helper";\n',
        alias: 'import "@/lib/helper.ts";\n',
        uninstalled: 'import "left-pad";\n',
        page: 'import "./page.html";\n',
        outside: 'import "../../../elsewhere.ts";\n',
      }),
    ).toEqual({
      computed: COMPUTED,
      concatenated: COMPUTED,
      missing: refused("./gone.ts"),
      absolute: refused("/srv/lib/helper.ts"),
      url: refused("file:///srv/lib/helper.ts"),
      subpath: refused("#helper"),
      alias: refused("@/lib/helper.ts"),
      uninstalled: refused("left-pad"),
      page: refused("./page.html"),
      outside: refused("../../../elsewhere.ts"),
    });
  });

  test("reads a page imported as text as a string, whatever it would load", () => {
    const dir = sandbox();
    put(dir, "packages/x/page.html", "<script src='./x.js'></script>\n");
    put(
      dir,
      "packages/x/a.ts",
      'import page from "./page.html" with { type: "text" };\n',
    );
    put(
      dir,
      "packages/x/b.ts",
      'import page from "./page.html" with { type: "file" };\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      `packages/x/b.ts: ${refused("./page.html")}`,
    ]);
  });

  test("refuses require and createRequire under any receiver", () => {
    const sources = {
      literal: `require(${HELPER});\n`,
      member: `module.require(${HELPER});\n`,
      "quoted-member": `import.meta["require"](${HELPER});\n`,
      value: `const load = import.meta.require;\nload(${HELPER});\n`,
      created: `createRequire(import.meta.url)(${HELPER});\n`,
      "nested-declaration": `function f() {\n  function require() {}\n}\nrequire(${HELPER});\n`,
      "own-and-member":
        "function require(ok: boolean): void {}\nrequire(true);\nmodule.require;\n",
    };
    expect(issuesOf(sources)).toEqual(all(sources, LOADER));
    expect(
      issuesOf({
        equals: `import helper = require(${HELPER});\n`,
        own: 'function require(ok: boolean): void {\n  if (!ok) throw new Error("no");\n}\nrequire(true);\n',
      }),
    ).toEqual({
      equals: "loads a module with require, which the gate cannot inspect",
      own: undefined,
    });
  });

  test("knows a built-in that the runtime lists only by its full name", () => {
    expect(
      issuesOf({
        full: 'import { backup } from "node:sqlite";\nexport const b = backup;\n',
        bare: 'import sqlite from "sqlite";\nexport const s = sqlite;\n',
        unknown: 'import x from "node:not-there";\nexport const y = x;\n',
      }),
    ).toEqual({
      full: undefined,
      bare: refused("sqlite"),
      unknown: refused("node:not-there"),
    });
  });

  test("refuses the modules and workers that load a file by a path it does not see", () => {
    const load = `loader.module(${HELPER}, () => ({}));\n`;
    const mocks = {
      named: `import { mock } from "bun:test";\nmock.module(${HELPER}, () => ({}));\n`,
      aliased: `import { mock as loader } from "bun:test";\n${load}`,
      namespace: `import * as t from "bun:test";\nt.mock.module(${HELPER}, () => ({}));\n`,
      "re-exported": 'export { mock } from "bun:test";\n',
      asserted: `import { mock } from "bun:test";\n(mock as typeof mock).module(${HELPER}, () => ({}));\n`,
      proxied: `import { mock } from "bun:test";\nconst loader = new Proxy(mock, {});\n${load}`,
      destructured: `import { mock } from "bun:test";\nconst { mock: loader } = { mock };\n${load}`,
      "computed-member": `import { mock } from "bun:test";\nfunction f(m: any, k: string) {\n  m[k](${HELPER}, () => ({}));\n}\nf(mock, "module");\n`,
    };
    expect(issuesOf(mocks)).toEqual(all(mocks, refused("bun:test")));
    expect(
      issuesOf({
        module: 'import { register } from "node:module";\n',
        unprefixed: 'import { register } from "module";\n',
        vm: 'import "node:vm";\n',
        threads: 'import "node:worker_threads";\n',
      }),
    ).toEqual({
      module: refused("node:module"),
      unprefixed: refused("module"),
      vm: refused("node:vm"),
      threads: refused("node:worker_threads"),
    });
  });

  test("follows a worker whose file it can read, and refuses every other one", () => {
    const from = 'from "node:worker_threads";\n';
    const file = 'new URL("./ok.ts", import.meta.url)';
    const named = `import { Worker } ${from}`;
    const good = {
      global: `new Worker(${file});\n`,
      named: `import { MessageChannel, Worker, type MessagePort } ${from}export const start = (workerData: MessagePort): Worker =>\n  new Worker(${file}, { workerData, transferList: [workerData] });\n`,
      inside: `import { workerData } ${from}export const got = workerData;\n`,
    };
    expect(issuesOf(good)).toEqual({
      global: undefined,
      named: undefined,
      inside: undefined,
    });
    const reaching = {
      direct: `new Worker(new URL(${HELPER}, import.meta.url));\n`,
      imported: `${named}new Worker(new URL(${HELPER}, import.meta.url));\n`,
    };
    expect(issuesOf(reaching)).toEqual(all(reaching, IMPORTS));
    const workers = {
      text: 'new Worker("./ok.ts");\n',
      none: "new Worker();\n",
      computed:
        "export const f = (path: string) => new Worker(new URL(path, import.meta.url));\n",
      base: 'export const f = (base: string) => new Worker(new URL("./ok.ts", base));\n',
      remote:
        'new Worker(new URL("https://example.com/a.js", import.meta.url));\n',
      missing: 'new Worker(new URL("./gone.ts", import.meta.url));\n',
      eval: `new Worker(${file}, { eval: true });\n`,
      preload: `new Worker(${file}, { preload: [${HELPER}] });\n`,
      quoted: `new Worker(${file}, { "preload": [${HELPER}] });\n`,
      key: `export const f = (key: string) => new Worker(${file}, { [key]: true });\n`,
      spread: `export const f = (more: object) => new Worker(${file}, { ...more });\n`,
      options: `export const f = (more: object) => new Worker(${file}, more);\n`,
      alias: `${named}const Start = Worker;\nnew Start("./ok.ts");\n`,
      passed: `${named}export const f = (g: (w: unknown) => void) => g(Worker);\n`,
      exported: `${named}export { Worker };\n`,
      derived: `${named}export class Mine extends Worker {}\n`,
      "own-url": `class URL {}\nnew Worker(${file});\n`,
      "taken-url": `export const f = (URL: any) => new Worker(${file});\n`,
      "unpacked-url": `export const f = ({ URL }: any) => new Worker(${file});\n`,
      "imported-url": `import { URL } from "./ok.ts";\nnew Worker(${file});\n`,
      "replaced-url": `(globalThis as any).URL = null;\nnew Worker(${file});\n`,
      "assigned-url": `URL = null as any;\nnew Worker(${file});\n`,
      "named-url": `(globalThis as any)["URL"] = null;\nnew Worker(${file});\n`,
      "assigned-base": `(import.meta as any).url = "file:///a/";\nnew Worker(${file});\n`,
      "changed-base": `import.meta.url = "file:///a/";\nnew Worker(${file});\n`,
      "given-base": `Object.assign(import.meta, { url: "file:///a/" });\nnew Worker(${file});\n`,
      "own-worker": `class Worker {}\nnew Worker(${file});\n`,
      "global-alias": 'const Start = Worker;\nnew Start("./ok.ts");\n',
    };
    expect(issuesOf(workers)).toEqual(
      all(workers, "starts a worker, which the gate cannot inspect"),
    );
    const modules = {
      renamed: `import { Worker as Start } ${from}new Start("./ok.ts");\n`,
      namespace: `import * as threads ${from}new threads.Worker("./ok.ts");\n`,
      whole: `import threads ${from}new threads.Worker("./ok.ts");\n`,
      other: `import { setEnvironmentData } ${from}`,
      "re-exported": `export { Worker } ${from}`,
      dynamic: 'export const f = () => import("node:worker_threads");\n',
    };
    expect(issuesOf(modules)).toEqual(
      all(modules, refused("node:worker_threads")),
    );
  });

  test("refuses a string that names a test-only module, whatever it is passed to", () => {
    const sources = {
      delegated: `export function load(loader: any) {\n  loader.module(${TARGET}, () => ({}));\n}\n`,
      stored: `export const path = ${TARGET};\n`,
      escaped:
        'export const path = "../../tools/design/hub-\\x63ontrollers";\n',
      template: `export const path = (name: string) => \`../../tools/design/hub-contract/\${name}.ts\`;\n`,
      command:
        'Bun.spawn(["bun", "tools/design/verify-hub-controllers.ts"]);\n',
    };
    expect(issuesOf(sources)).toEqual(all(sources, NAMES));
    const dir = sandbox();
    put(dir, "packages/x/page.html", `<script src=${TARGET}></script>\n`);
    put(dir, "packages/x/README.md", `See ${SKELETON}.\n`);
    expect(isolationIssues(dir).issues).toEqual([
      `packages/x/page.html: ${NAMES}`,
    ]);
  });

  test("resolves a workspace package only through an export of one plain file", () => {
    const dir = sandbox();
    put(
      dir,
      "packages/x/package.json",
      JSON.stringify({
        name: "@jig/x",
        exports: {
          ".": "./src/main.ts",
          "./bridge": "./src/bridge.ts",
          "./conditional": { import: "./src/bridge.ts" },
          "./many/*": "./src/*.ts",
        },
      }),
    );
    put(dir, "packages/x/src/main.ts", "export const x = 1;\n");
    put(
      dir,
      "packages/x/src/bridge.ts",
      'export * from "../../../lib/helper.ts";\n',
    );
    put(dir, "packages/z/package.json", JSON.stringify({ name: "@jig/z" }));
    for (const [name, specifier] of Object.entries({
      main: "@jig/x",
      bridge: "@jig/x/bridge",
      conditional: "@jig/x/conditional",
      wildcard: "@jig/x/many/bridge",
      unexported: "@jig/x/src/bridge.ts",
      "no-exports": "@jig/z",
    }))
      put(dir, `plugin/y/${name}.ts`, `import "${specifier}";\n`);
    expect(isolationIssues(dir).issues).toEqual([
      `packages/x/src/bridge.ts: ${IMPORTS}`,
      `plugin/y/bridge.ts: ${IMPORTS}`,
      `plugin/y/conditional.ts: ${refused("@jig/x/conditional")}`,
      `plugin/y/no-exports.ts: ${refused("@jig/z")}`,
      `plugin/y/unexported.ts: ${refused("@jig/x/src/bridge.ts")}`,
      `plugin/y/wildcard.ts: ${refused("@jig/x/many/bridge")}`,
    ]);
  });

  test("takes a package the lockfile holds as external, unless an alias could redirect it", () => {
    const dir = sandbox();
    put(dir, "bun.lock", '{ "packages": { "@s/a": [], "b/nested": [], }, }\n');
    put(dir, "plugin/y/uses.ts", 'import "@s/a/sub";\nimport "b";\n');
    expect(isolationIssues(dir).issues).toEqual([]);
    put(
      dir,
      "tsconfig.json",
      '{ "compilerOptions": { /* redirects b */ "paths": { "b": ["./lib/helper.ts"] } } }\n',
    );
    put(
      dir,
      "packages/x/tsconfig.json",
      '{ "compilerOptions": { "baseUrl": "." } }\n',
    );
    const alias = "sets paths or baseUrl, which the gate cannot inspect";
    expect(isolationIssues(dir).issues).toEqual([
      `packages/x/tsconfig.json: ${alias}`,
      `tsconfig.json: ${alias}`,
    ]);
  });

  test("follows build output that is there and refuses a file it cannot read or parse", () => {
    const dir = sandbox();
    expectSpawnExit(Bun.spawnSync(["git", "init", "-q", dir]), 0);
    put(dir, ".gitignore", "generated/\n");
    put(
      dir,
      "packages/x/generated/bridge.ts",
      `import "../../../${SKELETON}";\n`,
    );
    put(dir, "packages/x/generated/broken.js", "export const = ;\n");
    symlinkSync(join(dir, "lib"), join(dir, "packages/x/linked"));
    for (const name of [
      "generated/bridge.ts",
      "generated/broken.js",
      "generated/gone.ts",
      "generated",
      "linked/helper.ts",
    ])
      put(
        dir,
        `packages/x/uses-${name.replaceAll(/\W/gu, "-")}.ts`,
        `import "./${name}";\n`,
      );
    const link = "could not be read or parsed: a link, or not a regular file";
    expect(isolationIssues(dir).issues).toEqual([
      `packages/x/linked: ${link}`,
      `packages/x/uses-generated-bridge-ts.ts: ${IMPORTS}`,
      "packages/x/uses-generated-broken-js.ts: reaches packages/x/generated/broken.js, which could not be read or parsed: it does not parse",
      `packages/x/uses-generated-gone-ts.ts: ${refused("./generated/gone.ts")}`,
      `packages/x/uses-generated.ts: ${refused("./generated")}`,
      `packages/x/uses-linked-helper-ts.ts: reaches packages/x/linked/helper.ts, which ${link}`,
    ]);
  });
});
