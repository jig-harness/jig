import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureGenerated } from "./hub-controllers/codec.ts";
import { isolationIssues } from "./hub-controllers/isolation.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("the isolation scan", () => {
  test("finds a test-only import in a shipped package", () => {
    expect(ensureGenerated(ROOT)).toBeUndefined();
    expect(isolationIssues(ROOT).issues).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    writeFileSync(
      join(dir, "packages/x/src/a.ts"),
      'import { Skeleton } from "../../../tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/x.ts"), "export const x = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/ok.ts"),
      '/** Statuses come from `tools/design/hub-contract/cases.ts`. */\nimport { x } from "./x.ts";\n',
    );
    writeFileSync(
      join(dir, "plugin/y/template.ts"),
      "await import(`../../tools/design/hub-contract/stand-in.ts`);\n",
    );
    expect(isolationIssues(dir)).toEqual({
      files: 4,
      issues: [
        "packages/x/src/a.ts: imports a test-only Hub controller module",
        "plugin/y/template.ts: imports a test-only Hub controller module",
      ],
    });
    rmSync(join(dir, "plugin"), { recursive: true });
    expect(isolationIssues(dir).issues).toContain(
      "plugin/: not found, so its imports were not checked",
    );
  });

  test("resolves every local import form the runtime does and fails closed on the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    const skeleton = join(dir, "tools/design/hub-controllers/skeleton.ts");
    writeFileSync(skeleton, "export const Skeleton = 1;\n");
    writeFileSync(
      join(dir, "packages/x/src/index.ts"),
      "export const x = 1;\n",
    );
    writeFileSync(
      join(dir, "packages/x/package.json"),
      JSON.stringify({
        name: "@jig/x",
        exports: {
          ".": "./src/index.ts",
          "./controller": "../../tools/design/hub-controllers/skeleton.ts",
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/src/absolute.ts"),
      `import { Skeleton } from ${JSON.stringify(skeleton)};\n`,
    );
    writeFileSync(
      join(dir, "packages/x/src/url.ts"),
      `import { Skeleton } from ${JSON.stringify(pathToFileURL(skeleton).href)};\n`,
    );
    writeFileSync(
      join(dir, "packages/x/src/via-package.ts"),
      'import { Skeleton } from "@jig/x/controller";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/alias.ts"),
      'import { Skeleton } from "@/tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/dangling.ts"),
      'import { x } from "./missing.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    expect(isolationIssues(dir)).toEqual({
      files: 7,
      issues: [
        "packages/x/src/absolute.ts: imports a test-only Hub controller module",
        "packages/x/src/alias.ts: imports @/tools/design/hub-controllers/skeleton.ts, which the gate cannot inspect",
        "packages/x/src/dangling.ts: imports ./missing.ts, which the gate cannot inspect",
        "packages/x/src/url.ts: imports a test-only Hub controller module",
        "packages/x/src/via-package.ts: imports a test-only Hub controller module",
      ],
    });
  });

  test("fails closed on a computed runtime import and still allows literal and type imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/computed.ts"),
      'const prefix = "../../tools/design/hub-controllers";\nawait import(prefix + "/skeleton.ts");\n',
    );
    writeFileSync(
      join(dir, "plugin/y/template.ts"),
      `const name = "skeleton";\nawait import(\`../../tools/design/hub-controllers/\${name}.ts\`);\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/required.ts"),
      'const name = "../../tools/design/hub-controllers/skeleton.ts";\nrequire(name);\n',
    );
    writeFileSync(
      join(dir, "plugin/y/mocked.ts"),
      'const name = "../../tools/design/hub-controllers/skeleton.ts";\nmock.module(name, () => ({}));\n',
    );
    writeFileSync(
      join(dir, "plugin/y/local-require.ts"),
      'function require(ok: boolean): void {\n  if (!ok) throw new Error("no");\n}\nrequire(true);\n',
    );
    writeFileSync(
      join(dir, "plugin/y/type-import.ts"),
      'export type T = typeof import("../../tools/design/hub-controllers/skeleton.ts");\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/computed.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/mocked.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/required.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/template.ts: imports a computed module specifier, which the gate cannot inspect",
    ]);
  });

  test("reads every literal member spelling of a mock loader from the syntax tree", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    const target = "../../tools/design/hub-controllers/skeleton.ts";
    writeFileSync(
      join(dir, "plugin/y/double-quoted.ts"),
      `mock["module"](${JSON.stringify(target)}, () => ({}));\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/single-quoted.ts"),
      `mock['module'](${JSON.stringify(target)}, () => ({}));\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/template-member.ts"),
      `mock[\`module\`](${JSON.stringify(target)}, () => ({}));\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/escaped-member.ts"),
      `mock["\\x6dodule"](${JSON.stringify(target)}, () => ({}));\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/unicode-identifier.ts"),
      `\\u006dock.module(${JSON.stringify(target)}, () => ({}));\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/shadowed-member.ts"),
      [
        "const mock = { module: (_id: string) => 1 };",
        `mock["module"](${JSON.stringify(target)});`,
        "",
      ].join("\n"),
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/double-quoted.ts: imports a test-only Hub controller module",
      "plugin/y/escaped-member.ts: imports a test-only Hub controller module",
      "plugin/y/single-quoted.ts: imports a test-only Hub controller module",
      "plugin/y/template-member.ts: imports a test-only Hub controller module",
      "plugin/y/unicode-identifier.ts: imports a test-only Hub controller module",
    ]);
  });

  test("scopes a local require or mock binding to the call that declares it", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/param-shadow.ts"),
      [
        "function f(require: (id: string) => void): void {",
        '  require("../../tools/design/hub-controllers/skeleton.ts");',
        "}",
        "function g(): void {",
        "  function require(id: string): void {",
        "    void id;",
        "  }",
        '  require("../../tools/design/hub-controllers/skeleton.ts");',
        "}",
        'require("../../tools/design/hub-controllers/skeleton.ts");',
        "f(() => {});",
        "g();",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "plugin/y/local-shadow.ts"),
      [
        "function require(id: string): void {",
        '  if (id === "missing") throw new Error("no");',
        "}",
        "function g(): void {",
        '  require("../../tools/design/hub-controllers/skeleton.ts");',
        "}",
        "g();",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "plugin/y/mock-shadow.ts"),
      [
        "const mock = { module: (_id: string) => 1 };",
        'mock.module("../../tools/design/hub-controllers/skeleton.ts");',
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "plugin/y/mock-loader.ts"),
      'mock.module("../../tools/design/hub-controllers/skeleton.ts", () => ({}));\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/mock-loader.ts: imports a test-only Hub controller module",
      "plugin/y/param-shadow.ts: imports a test-only Hub controller module",
    ]);
  });

  test("follows a local dependency in an excluded directory and fails closed on a missing fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src/generated"), { recursive: true });
    mkdirSync(join(dir, "packages/x/src/fixtures"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(
      join(dir, "packages/x/src/generated/bridge.ts"),
      'import { Skeleton } from "../../../../tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/main.ts"),
      'import "./generated/bridge.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/main.ts: imports a test-only Hub controller module",
    ]);
    writeFileSync(
      join(dir, "packages/x/src/generated/broken.js"),
      "export const = ;\n",
    );
    writeFileSync(
      join(dir, "packages/x/src/breaks.ts"),
      'import "./generated/broken.js";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/missing-fixture.ts"),
      'import "./fixtures/missing.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/missing-generated.ts"),
      'import "./generated/missing.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/missing-dist.ts"),
      'import "../dist/bundle.js";\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/breaks.ts: reaches packages/x/src/generated/broken.js, which could not be read or parsed: Failed to scan imports",
      "packages/x/src/main.ts: imports a test-only Hub controller module",
      "packages/x/src/missing-dist.ts: imports ../dist/bundle.js, which the gate cannot inspect",
      "packages/x/src/missing-fixture.ts: imports ./fixtures/missing.ts, which the gate cannot inspect",
      "packages/x/src/missing-generated.ts: imports ./generated/missing.ts, which the gate cannot inspect",
    ]);
  });

  test("fails the gate when a shipped root reaches a dependency it cannot scan", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(join(dir, "lib/broken.ts"), "export const = ;\n");
    writeFileSync(join(dir, "lib/loose.ts"), "export const = ;\n");
    writeFileSync(
      join(dir, "packages/x/src/depends.ts"),
      'import { broken } from "../../../lib/broken.ts";\n',
    );
    expect(isolationIssues(dir)).toEqual({
      files: 2,
      issues: [
        "packages/x/src/depends.ts: reaches lib/broken.ts, which could not be read or parsed: Failed to scan imports",
      ],
    });
  });

  test("evaluates parameter initializers without the body's var bindings", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(join(dir, "packages/x/src/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/param-default.ts"),
      [
        "function f(",
        '  load: string = require("../../tools/design/hub-controllers/skeleton.ts"),',
        "): string {",
        "  var require = (id: string): string => id;",
        "  return require(load);",
        "}",
        "function g(): void {",
        "  var require = (id: string): void => void id;",
        '  require("../../tools/design/hub-controllers/skeleton.ts");',
        "}",
        "f();",
        "g();",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(dir, "plugin/y/mock-default.ts"),
      [
        "function h(",
        '  load: string = mock.module("../../tools/design/hub-controllers/skeleton.ts", () => ({})).id,',
        "): string {",
        '  var mock = { module: (_id: string) => ({ id: "" }) };',
        "  return mock.module(load).id;",
        "}",
        "h();",
        "",
      ].join("\n"),
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/mock-default.ts: imports a test-only Hub controller module",
      "plugin/y/param-default.ts: imports a test-only Hub controller module",
    ]);
  });

  test("resolves subpath imports from the importing file's package", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "packages/z/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        imports: {
          "#helper": "./tools/design/hub-controllers/skeleton.ts",
          "#lib/*": "./tools/design/hub-controllers/*.ts",
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/package.json"),
      JSON.stringify({
        name: "@jig/x",
        imports: {
          "#local": "./src/bridge.ts",
          "#local/*": "./src/*.ts",
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/src/bridge.ts"),
      'import { Skeleton } from "../../../tools/design/hub-controllers/skeleton.ts";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/exact.ts"),
      'import { Skeleton } from "#local";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/wildcard.ts"),
      'import { Skeleton } from "#local/bridge";\nexport { Skeleton };\n',
    );
    writeFileSync(join(dir, "packages/x/src/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "packages/x/src/uses-ok.ts"),
      'import { ok } from "#local/ok";\nexport { ok };\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/missing.ts"),
      'import "#local/absent";\n',
    );
    writeFileSync(
      join(dir, "packages/z/package.json"),
      JSON.stringify({ name: "@jig/z" }),
    );
    writeFileSync(
      join(dir, "packages/z/src/root-scope.ts"),
      'import "#helper";\n',
    );
    writeFileSync(
      join(dir, "plugin/y/root-exact.ts"),
      'import { Skeleton } from "#helper";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "plugin/y/root-wildcard.ts"),
      'import { Skeleton } from "#lib/skeleton";\nexport { Skeleton };\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/bridge.ts: imports a test-only Hub controller module",
      "packages/x/src/exact.ts: imports a test-only Hub controller module",
      "packages/x/src/missing.ts: imports #local/absent, which the gate cannot inspect",
      "packages/x/src/wildcard.ts: imports a test-only Hub controller module",
      "packages/z/src/root-scope.ts: imports #helper, which the gate cannot inspect",
      "plugin/y/root-exact.ts: imports a test-only Hub controller module",
      "plugin/y/root-wildcard.ts: imports a test-only Hub controller module",
    ]);
  });

  test("selects the most specific pattern and the mode's condition in runtime order", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    for (const path of [
      "packages/x/src/bridge",
      "packages/x/src/safe",
      "plugin/y",
      "lib/bridge",
      "lib/safe",
      "tools/design/hub-controllers",
    ])
      mkdirSync(join(dir, path), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(
      join(dir, "lib/bridge/x.ts"),
      'import { Skeleton } from "../../tools/design/hub-controllers/skeleton.ts";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "lib/bridge/helper.ts"),
      'import { Skeleton } from "../../tools/design/hub-controllers/skeleton.ts";\nexport { Skeleton };\n',
    );
    writeFileSync(join(dir, "lib/safe/ok.ts"), "export const ok = 1;\n");
    writeFileSync(join(dir, "lib/safe/helper.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "package.json"),
      JSON.stringify({
        imports: {
          "#lib/*": "./lib/safe/*.ts",
          "#lib/private/*": "./lib/bridge/*.ts",
          "#pick/*": "./lib/bridge/*.ts",
          "#pick/safe/*": "./lib/safe/*.ts",
          "#helper": {
            import: "./lib/safe/helper.ts",
            require: "./lib/bridge/helper.ts",
          },
          "#default-first": {
            default: "./lib/safe/helper.ts",
            import: "./lib/bridge/helper.ts",
          },
          "#mode-first": {
            require: "./lib/bridge/helper.ts",
            default: "./lib/safe/helper.ts",
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./lib/safe/*.ts"],
            "@/private/*": ["./lib/bridge/*.ts"],
          },
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/package.json"),
      JSON.stringify({
        name: "@jig/x",
        exports: {
          "./server": "./src/server.ts",
          "./x/*": "./src/safe/*.ts",
          "./x/private/*": "./src/bridge/*.ts",
          "./y/*": "./src/bridge/*.ts",
          "./y/safe/*": "./src/safe/*.ts",
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/src/bridge/x.ts"),
      'import { Skeleton } from "../../../../tools/design/hub-controllers/skeleton.ts";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/server.ts"),
      "export const s = 1;\n",
    );
    writeFileSync(
      join(dir, "packages/x/src/safe/ok.ts"),
      "export const ok = 1;\n",
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/overlap.ts"),
      'import { Skeleton } from "#lib/private/x";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "plugin/y/overlap-safe.ts"),
      'import { ok } from "#pick/safe/ok";\nexport { ok };\n',
    );
    writeFileSync(join(dir, "plugin/y/required.ts"), 'require("#helper");\n');
    writeFileSync(join(dir, "plugin/y/imported.ts"), 'import "#helper";\n');
    writeFileSync(
      join(dir, "plugin/y/default-first.ts"),
      'import "#default-first";\n',
    );
    writeFileSync(
      join(dir, "plugin/y/mode-first.ts"),
      'require("#mode-first");\n',
    );
    writeFileSync(
      join(dir, "plugin/y/aliased.ts"),
      'import { Skeleton } from "@/private/x";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "plugin/y/via-exports-private.ts"),
      'import { Skeleton } from "@jig/x/x/private/x";\nexport { Skeleton };\n',
    );
    writeFileSync(
      join(dir, "plugin/y/via-exports-safe.ts"),
      'import { ok } from "@jig/x/y/safe/ok";\nexport { ok };\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/bridge/x.ts: imports a test-only Hub controller module",
      "plugin/y/aliased.ts: imports a test-only Hub controller module",
      "plugin/y/mode-first.ts: imports a test-only Hub controller module",
      "plugin/y/overlap.ts: imports a test-only Hub controller module",
      "plugin/y/required.ts: imports a test-only Hub controller module",
      "plugin/y/via-exports-private.ts: imports a test-only Hub controller module",
    ]);
  });
});
