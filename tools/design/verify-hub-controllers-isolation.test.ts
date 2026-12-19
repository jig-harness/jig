import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureGenerated } from "./hub-controllers/codec.ts";
import { isolationIssues } from "./hub-controllers/isolation.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const SKELETON = "tools/design/hub-controllers/skeleton.ts";
const TARGET = "../../tools/design/hub-controllers/skeleton.ts";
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
  mkdirSync(join(dir, "packages/x/src"), { recursive: true });
  put(dir, SKELETON, "export const Skeleton = 1;\n");
  put(dir, "plugin/y/ok.ts", "export const ok = 1;\n");
  return dir;
}

describe("the isolation scan", () => {
  test("finds a test-only import in a shipped package", () => {
    expect(ensureGenerated(ROOT)).toBeUndefined();
    expect(isolationIssues(ROOT).issues).toEqual([]);
    const dir = sandbox();
    put(
      dir,
      "packages/x/src/a.ts",
      'import { Skeleton } from "../../../tools/design/hub-controllers/skeleton.ts";\n',
    );
    put(dir, "plugin/y/x.ts", "export const x = 1;\n");
    put(
      dir,
      "plugin/y/ok.ts",
      '/** Statuses come from `tools/design/hub-contract/cases.ts`. */\nimport { x } from "./x.ts";\n',
    );
    put(
      dir,
      "plugin/y/template.ts",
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
    const dir = sandbox();
    const skeleton = join(dir, SKELETON);
    put(dir, "packages/x/src/index.ts", "export const x = 1;\n");
    put(
      dir,
      "packages/x/package.json",
      JSON.stringify({
        name: "@jig/x",
        exports: {
          ".": "./src/index.ts",
          "./controller": TARGET,
        },
      }),
    );
    put(
      dir,
      "packages/x/src/absolute.ts",
      `import { Skeleton } from ${JSON.stringify(skeleton)};\n`,
    );
    put(
      dir,
      "packages/x/src/url.ts",
      `import { Skeleton } from ${JSON.stringify(pathToFileURL(skeleton).href)};\n`,
    );
    put(
      dir,
      "packages/x/src/via-package.ts",
      'import { Skeleton } from "@jig/x/controller";\n',
    );
    put(
      dir,
      "packages/x/src/alias.ts",
      'import { Skeleton } from "@/tools/design/hub-controllers/skeleton.ts";\n',
    );
    put(
      dir,
      "packages/x/src/dangling.ts",
      'import { x } from "./missing.ts";\n',
    );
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
    const dir = sandbox();
    put(
      dir,
      "plugin/y/computed.ts",
      'const prefix = "../../tools/design/hub-controllers";\nawait import(prefix + "/skeleton.ts");\n',
    );
    put(
      dir,
      "plugin/y/template.ts",
      `const name = "skeleton";\nawait import(\`../../tools/design/hub-controllers/\${name}.ts\`);\n`,
    );
    put(
      dir,
      "plugin/y/required.ts",
      `const name = ${JSON.stringify(TARGET)};\nrequire(name);\n`,
    );
    put(
      dir,
      "plugin/y/mocked.ts",
      `const name = ${JSON.stringify(TARGET)};\nmock.module(name, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/local-require.ts",
      'function require(ok: boolean): void {\n  if (!ok) throw new Error("no");\n}\nrequire(true);\n',
    );
    put(
      dir,
      "plugin/y/type-import.ts",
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
    const dir = sandbox();
    put(
      dir,
      "plugin/y/double-quoted.ts",
      `mock["module"](${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/single-quoted.ts",
      `mock['module'](${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/template-member.ts",
      `mock[\`module\`](${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/escaped-member.ts",
      `mock["\\x6dodule"](${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/unicode-identifier.ts",
      `\\u006dock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/shadowed-member.ts",
      [
        "const mock = { module: (_id: string) => 1 };",
        `mock["module"](${JSON.stringify(TARGET)});`,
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
    const dir = sandbox();
    put(
      dir,
      "plugin/y/param-shadow.ts",
      [
        "function f(require: (id: string) => void): void {",
        `  require(${JSON.stringify(TARGET)});`,
        "}",
        "function g(): void {",
        "  function require(id: string): void {",
        "    void id;",
        "  }",
        `  require(${JSON.stringify(TARGET)});`,
        "}",
        `require(${JSON.stringify(TARGET)});`,
        "f(() => {});",
        "g();",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/local-shadow.ts",
      [
        "function require(id: string): void {",
        '  if (id === "missing") throw new Error("no");',
        "}",
        "function g(): void {",
        `  require(${JSON.stringify(TARGET)});`,
        "}",
        "g();",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/mock-shadow.ts",
      [
        "const mock = { module: (_id: string) => 1 };",
        `mock.module(${JSON.stringify(TARGET)});`,
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/mock-loader.ts",
      `mock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/mock-loader.ts: imports a test-only Hub controller module",
      "plugin/y/param-shadow.ts: imports a test-only Hub controller module",
    ]);
  });

  test("follows a local dependency in an excluded directory and fails closed on a missing fixture", () => {
    const dir = sandbox();
    put(
      dir,
      "packages/x/src/generated/bridge.ts",
      `import { Skeleton } from ${JSON.stringify(`../../../../${SKELETON}`)};\n`,
    );
    put(dir, "packages/x/src/main.ts", 'import "./generated/bridge.ts";\n');
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/main.ts: imports a test-only Hub controller module",
    ]);
    put(dir, "packages/x/src/generated/broken.js", "export const = ;\n");
    put(dir, "packages/x/src/breaks.ts", 'import "./generated/broken.js";\n');
    put(
      dir,
      "packages/x/src/missing-fixture.ts",
      'import "./fixtures/missing.ts";\n',
    );
    put(
      dir,
      "packages/x/src/missing-generated.ts",
      'import "./generated/missing.ts";\n',
    );
    put(dir, "packages/x/src/missing-dist.ts", 'import "../dist/bundle.js";\n');
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/breaks.ts: reaches packages/x/src/generated/broken.js, which could not be read or parsed: Failed to scan imports",
      "packages/x/src/main.ts: imports a test-only Hub controller module",
      "packages/x/src/missing-dist.ts: imports ../dist/bundle.js, which the gate cannot inspect",
      "packages/x/src/missing-fixture.ts: imports ./fixtures/missing.ts, which the gate cannot inspect",
      "packages/x/src/missing-generated.ts: imports ./generated/missing.ts, which the gate cannot inspect",
    ]);
  });

  test("fails the gate when a shipped root reaches a dependency it cannot scan", () => {
    const dir = sandbox();
    put(dir, "lib/broken.ts", "export const = ;\n");
    put(dir, "lib/loose.ts", "export const = ;\n");
    put(
      dir,
      "packages/x/src/depends.ts",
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
    const dir = sandbox();
    put(
      dir,
      "plugin/y/param-default.ts",
      [
        "function f(",
        `  load: string = require(${JSON.stringify(TARGET)}),`,
        "): string {",
        "  var require = (id: string): string => id;",
        "  return require(load);",
        "}",
        "function g(): void {",
        "  var require = (id: string): void => void id;",
        `  require(${JSON.stringify(TARGET)});`,
        "}",
        "f();",
        "g();",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/mock-default.ts",
      [
        "function h(",
        `  load: string = mock.module(${JSON.stringify(TARGET)}, () => ({})).id,`,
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
    const dir = sandbox();
    put(
      dir,
      "package.json",
      JSON.stringify({
        imports: {
          "#helper": `./${SKELETON}`,
          "#lib/*": "./tools/design/hub-controllers/*.ts",
        },
      }),
    );
    put(
      dir,
      "packages/x/package.json",
      JSON.stringify({
        name: "@jig/x",
        imports: {
          "#local": "./src/bridge.ts",
          "#local/*": "./src/*.ts",
        },
      }),
    );
    put(
      dir,
      "packages/x/src/bridge.ts",
      `import { Skeleton } from ${JSON.stringify(`../../../${SKELETON}`)};\nexport { Skeleton };\n`,
    );
    put(
      dir,
      "packages/x/src/exact.ts",
      'import { Skeleton } from "#local";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "packages/x/src/wildcard.ts",
      'import { Skeleton } from "#local/bridge";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "packages/x/src/uses-ok.ts",
      'import { ok } from "#local/ok";\nexport { ok };\n',
    );
    put(dir, "packages/x/src/ok.ts", "export const ok = 1;\n");
    put(dir, "packages/x/src/missing.ts", 'import "#local/absent";\n');
    put(dir, "packages/z/package.json", JSON.stringify({ name: "@jig/z" }));
    put(dir, "packages/z/src/root-scope.ts", 'import "#helper";\n');
    put(
      dir,
      "plugin/y/root-exact.ts",
      'import { Skeleton } from "#helper";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "plugin/y/root-wildcard.ts",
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
    const dir = sandbox();
    put(
      dir,
      "lib/bridge/x.ts",
      `import { Skeleton } from ${JSON.stringify(`../../${SKELETON}`)};\nexport { Skeleton };\n`,
    );
    put(
      dir,
      "lib/bridge/helper.ts",
      `import { Skeleton } from ${JSON.stringify(`../../${SKELETON}`)};\nexport { Skeleton };\n`,
    );
    put(dir, "lib/safe/ok.ts", "export const ok = 1;\n");
    put(dir, "lib/safe/helper.ts", "export const ok = 1;\n");
    put(
      dir,
      "package.json",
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
    put(
      dir,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          paths: {
            "@/*": ["./lib/safe/*.ts"],
            "@/private/*": ["./lib/bridge/*.ts"],
          },
        },
      }),
    );
    put(
      dir,
      "packages/x/package.json",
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
    put(
      dir,
      "packages/x/src/bridge/x.ts",
      `import { Skeleton } from ${JSON.stringify(`../../../../${SKELETON}`)};\nexport { Skeleton };\n`,
    );
    put(dir, "packages/x/src/server.ts", "export const s = 1;\n");
    put(dir, "packages/x/src/safe/ok.ts", "export const ok = 1;\n");
    put(
      dir,
      "plugin/y/overlap.ts",
      'import { Skeleton } from "#lib/private/x";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "plugin/y/overlap-safe.ts",
      'import { ok } from "#pick/safe/ok";\nexport { ok };\n',
    );
    put(dir, "plugin/y/required.ts", 'require("#helper");\n');
    put(dir, "plugin/y/imported.ts", 'import "#helper";\n');
    put(dir, "plugin/y/default-first.ts", 'import "#default-first";\n');
    put(dir, "plugin/y/mode-first.ts", 'require("#mode-first");\n');
    put(
      dir,
      "plugin/y/aliased.ts",
      'import { Skeleton } from "@/private/x";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "plugin/y/via-exports-private.ts",
      'import { Skeleton } from "@jig/x/x/private/x";\nexport { Skeleton };\n',
    );
    put(
      dir,
      "plugin/y/via-exports-safe.ts",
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

  test("treats Bun's imported mock, its aliases and namespace members as loaders", () => {
    const dir = sandbox();
    put(
      dir,
      "plugin/y/named.ts",
      `import { mock } from "bun:test";\nmock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/aliased.ts",
      `import { mock as bunMock } from "bun:test";\nbunMock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/namespace.ts",
      `import * as bunTest from "bun:test";\nbunTest.mock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/namespace-named.ts",
      `import * as mock from "bun:test";\nmock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(
      dir,
      "plugin/y/type-mock.ts",
      `import type { mock } from "bun:test";\nmock.module(${JSON.stringify(TARGET)}, () => ({}));\n`,
    );
    put(dir, "plugin/y/other-mock.ts", "export const mock = 1;\n");
    put(
      dir,
      "plugin/y/other-import.ts",
      `import { mock } from "./other-mock.ts";\nmock.module(${JSON.stringify(TARGET)});\n`,
    );
    put(
      dir,
      "plugin/y/shadowed-import.ts",
      [
        'import { mock as bunMock } from "bun:test";',
        "function f(mock: { module: (id: string) => void }): void {",
        `  mock.module(${JSON.stringify(TARGET)});`,
        "}",
        "f(bunMock);",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/mock-as-require.ts",
      `import { mock as require } from "bun:test";\nrequire(${JSON.stringify(TARGET)});\n`,
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/aliased.ts: imports a test-only Hub controller module",
      "plugin/y/named.ts: imports a test-only Hub controller module",
      "plugin/y/namespace-named.ts: imports a test-only Hub controller module",
      "plugin/y/namespace.ts: imports a test-only Hub controller module",
      "plugin/y/shadowed-import.ts: imports a test-only Hub controller module",
      "plugin/y/type-mock.ts: imports a test-only Hub controller module",
    ]);
  });

  test("tracks loader values through bindings and resolves computed mock members", () => {
    const dir = sandbox();
    put(
      dir,
      "plugin/y/alias.ts",
      [
        'import { mock as bunMock } from "bun:test";',
        "const alias = bunMock;",
        `alias.module(${JSON.stringify(TARGET)}, () => ({}));`,
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/namespace-alias.ts",
      [
        'import * as bunTest from "bun:test";',
        "const alias = bunTest.mock;",
        `alias.module(${JSON.stringify(TARGET)}, () => ({}));`,
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/computed-key.ts",
      [
        'import { mock } from "bun:test";',
        'const key = "module";',
        `mock[key](${JSON.stringify(TARGET)}, () => ({}));`,
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/computed-other.ts",
      [
        "const module = 'restore';",
        `mock[module](${JSON.stringify(TARGET)});`,
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/computed-unknown.ts",
      ["const key = pick();", `mock[key](${JSON.stringify(TARGET)});`, ""].join(
        "\n",
      ),
    );
    put(
      dir,
      "plugin/y/computed-shadowed.ts",
      [
        "const mock = { module: (_id: string) => 1 };",
        'const key = "module";',
        `mock[key](${JSON.stringify(TARGET)});`,
        "",
      ].join("\n"),
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/alias.ts: imports a test-only Hub controller module",
      "plugin/y/computed-key.ts: imports a test-only Hub controller module",
      "plugin/y/computed-unknown.ts: calls a computed member of Bun's test mock, which the gate cannot inspect",
      "plugin/y/namespace-alias.ts: imports a test-only Hub controller module",
    ]);
  });

  test("evaluates a switch discriminant outside its cases' scope", () => {
    const dir = sandbox();
    put(
      dir,
      "plugin/y/discriminant.ts",
      [
        `switch (require(${JSON.stringify(TARGET)})) {`,
        "  case 1:",
        "    let require = (id: string): string => id;",
        "}",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/mock-discriminant.ts",
      [
        `switch (mock.module(${JSON.stringify(TARGET)}, () => ({}))) {`,
        "  case 1:",
        "    const mock = { module: (_id: string) => 1 };",
        "}",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/case-scoped.ts",
      [
        "switch (1) {",
        "  case 1:",
        "    let require = (id: string): void => void id;",
        `    require(${JSON.stringify(TARGET)});`,
        "}",
        "",
      ].join("\n"),
    );
    put(
      dir,
      "plugin/y/case-mock-scoped.ts",
      [
        "switch (1) {",
        "  case 1: {",
        "    const mock = { module: (_id: string) => 1 };",
        `    mock.module(${JSON.stringify(TARGET)});`,
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/discriminant.ts: imports a test-only Hub controller module",
      "plugin/y/mock-discriminant.ts: imports a test-only Hub controller module",
    ]);
  });
});
