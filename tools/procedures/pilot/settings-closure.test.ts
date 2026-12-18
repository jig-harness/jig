/** Which modules a historical module is given to load, and which it is refused for. */
import { describe, expect, test } from "bun:test";
import { failed, ok } from "../../../plugin/shared/outcome.ts";
import { type Files, modulesFor } from "./settings-closure.ts";

/** A head that holds `sources`, read no further than it is asked to. */
function head(sources: Record<string, string>): Files {
  return {
    readFile: async (revision, path, maxBytes) => {
      const source = revision === "head" ? sources[path] : undefined;
      if (source === undefined) return failed("not-found", `no ${path}`);
      const bytes = new TextEncoder().encode(source);
      return ok({
        bytes: bytes.subarray(0, maxBytes),
        truncated: bytes.length > maxBytes,
      });
    },
  };
}

/** The paths found for `entries`, or why there are none. */
async function found(
  sources: Record<string, string>,
  ...entries: string[]
): Promise<string[] | string> {
  const modules = await modulesFor(head(sources), entries);
  return modules.ok ? [...modules.value.keys()] : modules.failure.reason;
}

const COMMENT = `// ${"x".repeat(1024 * 1024)}\n`;

describe("the modules of a historical module", () => {
  test("are it and all it reaches, each once and in the order of their names", async () => {
    const sources = {
      "src/z.ts": 'import { b } from "./b.ts"; import { a } from "./lib/a.ts";',
      "src/b.ts": 'export { a as b } from "./lib/a.ts";',
      "src/lib/a.ts": 'import * as z from "../z.ts"; export const a = z;',
      "src/unused.ts": "export const unused = 1;",
    };
    const all = ["src/b.ts", "src/lib/a.ts", "src/z.ts"];
    expect(await found(sources, "src/z.ts")).toEqual(all);
    expect(await found(sources, "src/z.ts", "src/b.ts")).toEqual(all);
  });

  test("leave out what is imported as a type alone, and what the runtime has built in", async () => {
    const sources = {
      "src/a.ts":
        'import type { T } from "./gone.ts"; import { type U, c } from "./c.ts"; import { join } from "node:path"; export const a = join(c);',
      "src/c.ts": 'import { Database } from "bun:sqlite"; export const c = "";',
    };
    expect(await found(sources, "src/a.ts")).toEqual(["src/a.ts", "src/c.ts"]);
  });

  test("include what a script with an interpreter line imports, and keep that line", async () => {
    const script = '#!/usr/bin/env bun\nimport { b } from "./b.ts";\nb();\n';
    const sources = {
      "src/a.ts": script,
      "src/b.ts": "#!/usr/bin/env bun",
    };
    const modules = await modulesFor(head(sources), ["src/a.ts"]);
    if (!modules.ok) throw modules.failure;
    expect([...modules.value.keys()]).toEqual(["src/a.ts", "src/b.ts"]);
    expect(new TextDecoder().decode(modules.value.get("src/a.ts"))).toBe(
      script,
    );
  });
});

describe("a module that is asked itself", () => {
  const beside = [
    'readFileSync(join(import.meta.dir, "default.txt"))',
    'readFileSync(import.meta.dirname + "/default.txt")',
    'Bun.file(new URL("default.txt", import.meta.url))',
    "import.meta.path",
    "import.meta.file",
    "import.meta.filename",
    'import.meta.resolve("./default.txt")',
    'import.meta["dir"]',
    "(({ dir }) => dir)(import.meta)",
    '__dirname + "/default.txt"',
    "__filename",
    "await import(name)",
    'await import("./" + name)',
    "require(name)",
  ];
  test.each(beside)("is refused for %p", async (source) => {
    const sources = { "src/a.ts": `export const a = ${source};` };
    expect(await found(sources, "src/a.ts")).toBe(
      "src/a.ts finds a file by its own place or a computed name, which is not there in the run",
    );
  });

  test("is given when it requires one fixed name", async () => {
    const source =
      'const { join } = require("node:path");\nexport const a = join("a", "b");';
    expect(await found({ "src/a.ts": source }, "src/a.ts")).toEqual([
      "src/a.ts",
    ]);
  });

  test("is refused with the parser's first line when it cannot be parsed", async () => {
    const sources = { "src/a.ts": "const a = 1;\na = 2;\nexport { a };" };
    expect(await found(sources, "src/a.ts")).toBe(
      'src/a.ts could not be parsed: Cannot assign to "a" because it is a constant',
    );
  });

  test("is given when only a comment or a module it imports does so", async () => {
    const sources = {
      "src/a.ts":
        '// import.meta.dir, import(name)\nimport { b } from "./b.ts"; if (import.meta.main) b(await import("./c.ts"));',
      "src/b.ts": "export const b = () => import.meta.dir;",
      "src/c.ts": "export const c = 1;",
    };
    expect(await found(sources, "src/a.ts")).toEqual([
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
  });
});

describe("no module is given when", () => {
  test("one imports a package, which is named with its importer", async () => {
    const sources = {
      "src/a.ts": 'import "./b.ts";',
      "src/b.ts": 'import { parse } from "some-parser"; parse("");',
    };
    const reason = await found(sources, "src/a.ts");
    expect(reason).toContain("some-parser");
    expect(reason).toContain("src/b.ts");
  });

  test("one is not there, which is named", async () => {
    expect(await found({ "src/a.ts": 'import "./b.ts";' }, "src/a.ts")).toBe(
      "src/b.ts is not there at the head",
    );
  });

  test("one cannot be read, for the reason the history gives", async () => {
    const history: Files = {
      readFile: async () => failed("unreadable", "src/a.ts is a link"),
    };
    expect(await modulesFor(history, ["src/a.ts"])).toMatchObject({
      ok: false,
      failure: { code: "unavailable", reason: "src/a.ts is a link" },
    });
  });

  test("one is longer than a module is read", async () => {
    const sources = { "src/a.ts": COMMENT.repeat(3) };
    expect(await found(sources, "src/a.ts")).toBe(
      "src/a.ts is too long to run",
    );
  });

  test("they are too many", async () => {
    const sources = Object.fromEntries(
      Array.from({ length: 2_000 }, (_, at) => [`src/m${at}.ts`, ""]),
    );
    const entries = Object.keys(sources);
    expect(await found(sources, ...entries)).toHaveLength(2_000);
    const one = {
      "src/a.ts": entries
        .map((path) => `import "./${path.slice(4)}";`)
        .join(""),
    };
    expect(await found({ ...sources, ...one }, "src/a.ts")).toBe(
      "its code needs over 2000 modules",
    );
  });

  test("they are too large together", async () => {
    const sources = Object.fromEntries(
      Array.from({ length: 33 }, (_, at) => [`src/m${at}.ts`, COMMENT]),
    );
    expect(await found(sources, ...Object.keys(sources))).toBe(
      "its code is over 33554432 bytes",
    );
  });

  test("batched readFiles follows imports and maps missing, oversized and total-size failures", async () => {
    let calls = 0;
    const make = (sources: Record<string, string>): Files => ({
      readFile: async () => {
        throw new Error("should use readFiles when provided");
      },
      readFiles: async (revision, paths, most) => {
        calls += 1;
        const map = new Map();
        let total = 0;
        for (const path of paths) {
          const source = revision === "head" ? sources[path] : undefined;
          if (source === undefined) {
            map.set(path, failed("not-found", `no ${path}`));
            continue;
          }
          const bytes = new TextEncoder().encode(source);
          if (bytes.length > most.each) {
            map.set(path, failed("too-large", `${path} too large`));
            continue;
          }
          total += bytes.length;
          map.set(path, ok(bytes));
        }
        if (total > most.together)
          return failed(
            "unreadable",
            `the files asked for at the ${revision} are too large`,
          );
        return ok(map);
      },
    });
    const okResult = await modulesFor(
      make({
        "src/a.ts": 'import { b } from "./b.ts"; export const a = b;',
        "src/b.ts": "export const b = 1;",
      }),
      ["src/a.ts"],
    );
    expect(okResult.ok).toBe(true);
    if (okResult.ok)
      expect([...okResult.value.keys()]).toEqual(["src/a.ts", "src/b.ts"]);
    expect(calls).toBe(2);

    const missing = await modulesFor(
      make({ "src/a.ts": 'import "./gone.ts";' }),
      ["src/a.ts"],
    );
    expect(missing).toMatchObject({
      ok: false,
      failure: {
        code: "unavailable",
        reason: "src/gone.ts is not there at the head",
      },
    });

    const tooBig = await modulesFor(make({ "src/a.ts": COMMENT.repeat(3) }), [
      "src/a.ts",
    ]);
    expect(tooBig).toMatchObject({
      ok: false,
      failure: { code: "unavailable", reason: "src/a.ts is too long to run" },
    });

    const tooManyBytes = await modulesFor(
      make(
        Object.fromEntries(
          Array.from({ length: 33 }, (_, at) => [`src/m${at}.ts`, COMMENT]),
        ),
      ),
      Array.from({ length: 33 }, (_, at) => `src/m${at}.ts`),
    );
    expect(tooManyBytes).toMatchObject({
      ok: false,
      failure: {
        code: "unavailable",
        reason: "its code is over 33554432 bytes",
      },
    });
  });
});
