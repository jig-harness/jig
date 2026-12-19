import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { readRegularFile, repoFiles } from "../lib/files.ts";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import { gitFixtureEnv } from "../lib/test-helpers/release-record.ts";
import { jigHome } from "../plugin/shared/config-layers.ts";
import {
  ALLOW_FILE,
  chainTo,
  checkRetiringBoundary,
  closureOf,
  isRetiring,
  judge,
  keptToRetiring,
  readAllowList,
} from "./check-retiring-boundary.ts";
import { importGraph, importsOf, resolveImport } from "./import-graph.ts";

const root = join(import.meta.dir, "..");
const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
});

/** A scratch repository holding `files`, outside any git work tree. */
function scratch(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "retiring-boundary-"));
  temporary.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const KEPT = "plugin/skills/x/scripts/lib/a.ts";
const RETIRING = "plugin/dispatch/lib/state.ts";
const KEPT_IMPORT =
  'import { s } from "../../../../dispatch/lib/state.ts";\nexport const a = s;\n';

describe("what counts as an import", () => {
  test("reads static, re-exported, dynamic, required and mocked relative paths", () => {
    const text = [
      'import { a } from "./one.ts";',
      'export { b } from "../two.ts";',
      'const c = await import("./three.ts");',
      'const d = require("./four.ts");',
      'mock.module("./five.ts", () => ({}));',
      "import {",
      "  e,",
      '} from "./six.ts";',
      'import "./seven.ts";',
      'import { f } from "node:fs";',
      'import { g } from "some-package";',
    ].join("\n");
    expect(importsOf(text)).toEqual([
      { specifier: "./one.ts", line: 1 },
      { specifier: "../two.ts", line: 2 },
      { specifier: "./three.ts", line: 3 },
      { specifier: "./four.ts", line: 4 },
      { specifier: "./five.ts", line: 5 },
      { specifier: "./six.ts", line: 8 },
      { specifier: "./seven.ts", line: 9 },
    ]);
  });

  test("reads the parsed literal, not the text around it", () => {
    const text = [
      'import /* note */ { a } from "./one.ts";',
      'import { b } from "./tw\\u006f.ts";',
      "const c = await import(`./three.ts`);",
      "const d = await import(`./" + "$" + "{name}.ts`);",
      "import {} from",
      '  "./five.ts";',
      'type E = typeof import("./six.ts").e;',
      'import f = require("./seven.ts");',
      '// import { x } from "./comment.ts";',
      "const text = 'import { y } from \"./string.ts\"';",
      'const template = `require("./template.ts")`;',
    ].join("\n");
    expect(importsOf(text)).toEqual([
      { specifier: "./one.ts", line: 1 },
      { specifier: "./two.ts", line: 2 },
      { specifier: "./three.ts", line: 3 },
      { specifier: "./five.ts", line: 6 },
      { specifier: "./six.ts", line: 7 },
      { specifier: "./seven.ts", line: 8 },
    ]);
  });

  test("reads a JSX file and refuses a source that does not parse", () => {
    expect(
      importsOf('import a from "./a.ts";\nexport const b = <a />;', "x.jsx"),
    ).toEqual([{ specifier: "./a.ts", line: 1 }]);
    expect(() => importsOf("import {", "broken.ts")).toThrow();
  });

  test("resolves a path to the file it reaches, with or without its extension", () => {
    const files = new Set(["a/b/c.ts", "a/d/index.ts", "a/e.tsx"]);
    expect(resolveImport("a/b/x.ts", "./c.ts", files)).toBe("a/b/c.ts");
    expect(resolveImport("a/b/x.ts", "./c", files)).toBe("a/b/c.ts");
    expect(resolveImport("a/b/x.ts", "../d", files)).toBe("a/d/index.ts");
    expect(resolveImport("a/b/x.ts", "../e", files)).toBe("a/e.tsx");
    expect(resolveImport("a/b/x.ts", "./missing.ts", files)).toBeNull();
    expect(resolveImport("a/b/x.ts", "./view", new Set(["a/b/view.jsx"]))).toBe(
      "a/b/view.jsx",
    );
  });

  test("resolves as Bun's local ESM resolver does: extension order, remapping and appended extensions", () => {
    const both = new Set(["a/b/view.ts", "a/b/view.tsx"]);
    expect(resolveImport("a/b/x.ts", "./view", both)).toBe("a/b/view.tsx");
    expect(resolveImport("a/b/x.ts", "./view.js", both)).toBe("a/b/view.ts");
    expect(resolveImport("a/b/x.ts", "./view.jsx", both)).toBe("a/b/view.ts");
    expect(
      resolveImport("a/b/x.ts", "./view.js", new Set(["a/b/view.tsx"])),
    ).toBe("a/b/view.tsx");
    expect(
      resolveImport("a/b/x.ts", "./view.mjs", new Set(["a/b/view.mts"])),
    ).toBe("a/b/view.mts");
    expect(
      resolveImport("a/b/x.ts", "./view.cjs", new Set(["a/b/view.cts"])),
    ).toBe("a/b/view.cts");
    expect(
      resolveImport("a/b/x.ts", "./view.world", new Set(["a/b/view.world.ts"])),
    ).toBe("a/b/view.world.ts");
    expect(resolveImport("a/b/x.ts", "./d", new Set(["a/b/d/index.ts"]))).toBe(
      "a/b/d/index.ts",
    );
    expect(resolveImport("a/b/x.ts", "./d", new Set(["a/b/d/index.tsx"]))).toBe(
      "a/b/d/index.tsx",
    );
  });

  test("fails on a kept import whose path reaches a retiring file only through Bun's resolution", () => {
    const dir = scratch({
      [KEPT]:
        'import { s } from "../../../../dispatch/lib/state.js";\nexport const a = s;\n',
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(dir)).toBe(1);
  });

  test("fails on an extensionless import whose .tsx file reaches the retiring area", () => {
    const dir = scratch({
      [KEPT]: 'export { s } from "../../../../dispatch/lib/view";\n',
      "plugin/dispatch/lib/view.jsx": "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(dir)).toBe(1);
  });

  test("names the areas the program retires and nothing else", () => {
    for (const path of [
      "plugin/dispatch/lib/state.ts",
      "plugin/chat/webhook.ts",
      "dashboard/src/main.ts",
    ])
      expect(isRetiring(path)).toBe(true);
    for (const path of [
      "plugin/shared/outcome.ts",
      "plugin/runtime/verbs.ts",
      "plugin/skills/drive-pr/scripts/drive.ts",
      "plugin/dispatch-notes/x.ts",
      "website/dashboard/x.ts",
    ])
      expect(isRetiring(path)).toBe(false);
  });
});

describe("the allow list", () => {
  const edge = { from: KEPT, to: RETIRING, line: 3 };

  test("covers an edge that names its removing item", () => {
    const list = `# why it stays\n${KEPT} -> ${RETIRING} #3657\n`;
    expect(judge([edge], list)).toEqual([]);
  });

  test("reports an edge the list does not name", () => {
    const found = judge([edge], "");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      rule: "retiring-boundary",
      file: KEPT,
      line: 3,
    });
  });

  test("refuses an entry with no item, an unknown item or no reason", () => {
    for (const list of [
      `# why\n${KEPT} -> ${RETIRING}\n`,
      `# why\n${KEPT} -> ${RETIRING} #1\n`,
      `${KEPT} -> ${RETIRING} #3657\n`,
      "# why\nnot an edge\n",
    ])
      expect(judge([edge], list).length).toBeGreaterThan(0);
  });

  test("refuses a group whose only comment is the removing item", () => {
    expect(
      judge([edge], `# #3657\n${KEPT} -> ${RETIRING} #3657\n`).length,
    ).toBeGreaterThan(0);
    expect(
      judge([edge], `# #3657:\n${KEPT} -> ${RETIRING} #3657\n`).length,
    ).toBeGreaterThan(0);
  });

  test("covers an edge whose paths contain spaces", () => {
    const from = "plugin/skills/x/scripts/lib/a b.ts";
    const to = "plugin/dispatch/lib/c d.ts";
    expect(
      judge([{ from, to, line: 1 }], `# why\n${from} -> ${to} #3657\n`),
    ).toEqual([]);
  });

  test("refuses an entry for an edge that is gone, and a repeated entry", () => {
    const gone = judge([], `# why\n${KEPT} -> ${RETIRING} #3657\n`);
    expect(gone).toMatchObject([{ rule: "retiring-boundary-allowlist" }]);
    const twice = judge(
      [edge],
      `# why\n${KEPT} -> ${RETIRING} #3657\n${KEPT} -> ${RETIRING} #3657\n`,
    );
    expect(twice).toMatchObject([{ rule: "retiring-boundary-allowlist" }]);
  });

  test("tags every entry of the committed list with a removing item", () => {
    const { allowed, problems } = readAllowList(
      readRegularFile(join(root, ALLOW_FILE)),
    );
    expect(problems).toEqual([]);
    expect(allowed.length).toBeGreaterThan(0);
    for (const entry of allowed) {
      expect(entry.item).toMatch(/^#\d+$/);
      expect(isRetiring(entry.to)).toBe(true);
      expect(isRetiring(entry.from)).toBe(false);
    }
  });
});

describe("the check", () => {
  test("passes a tree whose kept code imports no retiring area", () => {
    const dir = scratch({
      [KEPT]: 'import { b } from "./b.ts";\nexport const a = b;\n',
      "plugin/skills/x/scripts/lib/b.ts": "export const b = 1;\n",
      [RETIRING]:
        'import { a } from "../../skills/x/scripts/lib/a.ts";\nexport const s = a;\n',
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(dir)).toBe(0);
  });

  test("fails on a fixture that adds a kept-to-retiring import", () => {
    const dir = scratch({
      [KEPT]: KEPT_IMPORT,
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(dir)).toBe(1);
  });

  test("passes the same import once the list names it with its item", () => {
    const dir = scratch({
      [KEPT]: KEPT_IMPORT,
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: `# the dispatcher's area deletion removes it\n${KEPT} -> ${RETIRING} #3657\n`,
    });
    expect(checkRetiringBoundary(dir)).toBe(0);
  });

  test("fails on a stale entry and on a kept test importing a retiring fixture", () => {
    const stale = scratch({
      [KEPT]: "export const a = 1;\n",
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: `# gone\n${KEPT} -> ${RETIRING} #3657\n`,
    });
    expect(checkRetiringBoundary(stale)).toBe(1);
    const fixture = scratch({
      "plugin/skills/x/__tests__/a.test.ts":
        'import { f } from "../../../dispatch/__tests__/fixtures.ts";\nexport const g = f;\n',
      "plugin/dispatch/__tests__/fixtures.ts": "export const f = 1;\n",
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(fixture)).toBe(1);
  });

  test("fails on an import hidden by a comment or an escape, and on a JSX importer", () => {
    for (const files of [
      {
        [KEPT]:
          'import /* c */ { s } from "../../../../dispatch/lib/state.ts";\nexport const a = s;\n',
      },
      {
        [KEPT]:
          'import { s } from "../../../../dispatch/lib/st\\u0061te.ts";\nexport const a = s;\n',
      },
      {
        [KEPT]:
          "export const a = await import(`../../../../dispatch/lib/state.ts`);\n",
      },
      {
        "plugin/skills/x/scripts/lib/a.jsx": KEPT_IMPORT,
      },
      {
        [KEPT]: 'export { s } from "../../../../dispatch/lib/view";\n',
        "plugin/dispatch/lib/view.jsx": "export const s = 1;\n",
      },
    ]) {
      const dir = scratch({
        [RETIRING]: "export const s = 1;\n",
        [ALLOW_FILE]: "",
        ...files,
      });
      expect(checkRetiringBoundary(dir)).toBe(1);
    }
  });

  test("ignores import-like text in a comment, a string or a fixture body", () => {
    const dir = scratch({
      [KEPT]:
        '// import { s } from "../../../../dispatch/lib/state.ts";\nexport const a = \'require("../../../../dispatch/lib/state.ts")\';\n',
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    expect(checkRetiringBoundary(dir)).toBe(0);
  });

  test("drops an exception whose import survives only in a comment", () => {
    const dir = scratch({
      [KEPT]: `// ${KEPT_IMPORT.split("\n")[0]}\nexport const a = 1;\n`,
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: `# why\n${KEPT} -> ${RETIRING} #3657\n`,
    });
    expect(checkRetiringBoundary(dir)).toBe(1);
  });

  test("cannot check a source file that is a link or does not parse", () => {
    const linked = scratch({
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    mkdirSync(dirname(join(linked, KEPT)), { recursive: true });
    symlinkSync(join(linked, RETIRING), join(linked, KEPT));
    expect(checkRetiringBoundary(linked)).toBe(2);
    const broken = scratch({ [KEPT]: "import {\n", [ALLOW_FILE]: "" });
    expect(checkRetiringBoundary(broken)).toBe(2);
  });

  test("cannot check a tree with a linked directory in its checked scope", () => {
    const dir = scratch({
      [KEPT]: "export const a = 1;\n",
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    mkdirSync(join(dir, "plugin/skills/x/scripts"), { recursive: true });
    symlinkSync(
      join(dir, "plugin/dispatch/lib"),
      join(dir, "plugin/skills/x/scripts/linked"),
    );
    expect(checkRetiringBoundary(dir)).toBe(2);
  });

  test("reports the line of the path, not of the keyword", () => {
    const dir = scratch({
      [KEPT]: 'import {} from\n  "../../../../dispatch/lib/state.ts";\n',
      [RETIRING]: "export const s = 1;\n",
      [ALLOW_FILE]: "",
    });
    const edges = importGraph([KEPT, RETIRING], (path) =>
      readRegularFile(join(dir, path)),
    );
    expect(edges).toEqual([{ from: KEPT, to: RETIRING, line: 2 }]);
  });

  test("cannot check without the allow list", () => {
    expect(checkRetiringBoundary(scratch({ [KEPT]: "export {};\n" }))).toBe(2);
  });

  test("keeps test Jig scratch out of Git's repository listing", () => {
    const home = relative(root, jigHome()).split(sep).join("/");
    expect(home).not.toMatch(/^(?:\.\.(?:\/|$)|\/|[A-Za-z]:|$)/);
    const dir = scratch({
      ".gitignore": readRegularFile(join(root, ".gitignore")),
      [`${home}/tmp/sentinel.ts`]: "export {};\n",
      [`${home}/jig.yaml`]: "",
    });
    // Both Git calls must start outside the hook's inherited Git environment.
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        "-e",
        `import { repoFiles } from "./lib/files.ts";
         import { expectSpawnExit } from "./lib/test-helpers/expect-spawn-exit.ts";
         const dir = process.argv[1];
         const init = Bun.spawnSync(["git", "init", "--template="], { cwd: dir });
         expectSpawnExit(init, 0);
         console.log(JSON.stringify(repoFiles(dir)));`,
        dir,
      ],
      {
        cwd: root,
        env: {
          ...gitFixtureEnv(),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.excludesFile",
          GIT_CONFIG_VALUE_0: join(dir, "empty-excludes"),
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expectSpawnExit(result, 0);
    expect(JSON.parse(result.stdout.toString())).toEqual([
      ".gitignore",
      `${home}/jig.yaml`,
    ]);
  });

  test("passes this repository", () => {
    const r = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "check-retiring-boundary.ts")],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(r, 0);
    // The check parses every source file in the repository.
  }, 60_000);
});

describe("the local state's import closure", () => {
  const paths = repoFiles(root);
  const edges = importGraph(paths, (path) => readRegularFile(join(root, path)));
  const { allowed } = readAllowList(readRegularFile(join(root, ALLOW_FILE)));
  const itemOf = new Map(allowed.map((a) => [`${a.from} -> ${a.to}`, a.item]));
  const code = (path: string) =>
    /\.ts$/.test(path) && !/(?:^|\/)__tests__\//.test(path);

  /**
   * The retiring files `roots` reach, each with the chain that reaches it,
   * not following the exact edges `exempt` names, each of which the list must
   * allow.
   */
  function reachedRetiring(roots: string[], exempt: readonly string[]) {
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) expect(paths).toContain(root);
    for (const edge of exempt) expect(itemOf.has(edge)).toBe(true);
    const reached = closureOf(roots, edges, (e) =>
      exempt.includes(`${e.from} -> ${e.to}`),
    );
    return [...reached.keys()]
      .filter(isRetiring)
      .map((file) => chainTo(reached, file).join("\n  -> "));
  }

  /** Every edge into a retiring file from the files `roots` reach. */
  function crossings(roots: string[]) {
    const reached = closureOf(roots, edges);
    return edges
      .filter(
        (e) => reached.has(e.from) && isRetiring(e.to) && !isRetiring(e.from),
      )
      .map((e) => `${e.from} -> ${e.to}`);
  }

  test("the mailbox, ledger, lease and record code reaches no retiring area", () => {
    const roots = paths.filter(
      (p) =>
        code(p) &&
        (/^plugin\/skills\/drive-pr\/scripts\/lib\/state\/(?:mailbox|ledger|lease)[\w-]*\.ts$/.test(
          p,
        ) ||
          /^plugin\/shared\/records\/[\w-]+\.ts$/.test(p)),
    );
    expect(reachedRetiring(roots, [])).toEqual([]);
  });

  const SERVED_CLAIM =
    "plugin/shared/pickup/served-claim.ts -> plugin/dispatch/lib/sources/served-parents.ts";

  test("the claim-marker code reaches retiring code only through the one served-parents read the dispatcher's deletion removes", () => {
    const roots = paths.filter((p) =>
      /^plugin\/shared\/pickup\/claim-(?:marker|token|settings)\.ts$/.test(p),
    );
    // `claim-token.ts` re-reads a served claim through `served-claim.ts`,
    // which asks the dispatcher's served-parents module whether a parent plan
    // holds the item (#3657, managed-only); nothing else.
    expect(crossings(roots)).toEqual([SERVED_CLAIM]);
    expect(reachedRetiring(roots, [SERVED_CLAIM])).toEqual([]);
  });

  test("the follow-up skill's scripts reach no retiring area", () => {
    const roots = paths.filter(
      (p) =>
        code(p) &&
        (p.startsWith("plugin/skills/followup/scripts/") ||
          p.startsWith("plugin/shared/followup/")),
    );
    expect(crossings(roots)).toEqual([]);
    expect(reachedRetiring(roots, [])).toEqual([]);
  });

  test("the moved helpers reach no retiring area", () => {
    const roots = [
      "plugin/shared/arm-tags.ts",
      "plugin/shared/duration.ts",
      "plugin/shared/failure-text.ts",
      "plugin/shared/owed-steps.ts",
      "plugin/shared/pickup-condition.ts",
      "plugin/shared/pickup-refusal.ts",
      "plugin/shared/pickup-wait-for.ts",
      "plugin/shared/unknown-keys.ts",
      "plugin/shared/pickup/dispatch-section.ts",
      "plugin/skills/drive-pr/scripts/lib/default-branch.ts",
      "plugin/skills/drive-pr/scripts/lib/default-branch-labels.ts",
      "plugin/skills/followup/scripts/lib/work-links.ts",
    ];
    expect(reachedRetiring(roots, [])).toEqual([]);
  });

  test("every edge the list allows is one the tree has", () => {
    const kept = new Set(
      keptToRetiring(edges).map((e) => `${e.from} -> ${e.to}`),
    );
    for (const key of itemOf.keys()) expect(kept.has(key)).toBe(true);
  });
});
