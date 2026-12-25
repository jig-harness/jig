import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { copyHeadConfiguration } from "./ratchet-fast.ts";
import { defaultWiring, repo, scratch } from "./ratchet-test-support.ts";

// Counts nothing, and notes each run in the file RUNS names: "base" for the
// merge base's checkout, "head" for the change's own tree.
const noteScript = `
import { appendFileSync } from "node:fs";
appendFileSync(
  process.env.RUNS,
  process.env.RATCHET_HISTORICAL === "1" ? "base\\n" : "head\\n",
);
console.log(JSON.stringify({ counts: {} }));
`;
const wiring = {
  ...defaultWiring,
  counters: [
    { name: "runs", format: "json", command: [process.execPath, "count.ts"] },
  ],
  support: ["count.ts", "rules"],
};
const base = {
  "count.ts": noteScript,
  "rules/one.txt": "one\n",
  ".gitignore": "*.local\n",
  "a.md": "a\n",
};

/** How often a passing run measured the head and the base. */
function measured(r: ReturnType<typeof repo>): { head: number; base: number } {
  const runs = join(scratch("ratchet-runs-"), "runs");
  writeFileSync(runs, "");
  const result = r.ratchet({ RUNS: runs });
  expectSpawnExit({ exitCode: result.code, stdout: result.out, stderr: "" }, 0);
  const lines = readFileSync(runs, "utf8").split("\n");
  return {
    head: lines.filter((l) => l === "head").length,
    base: lines.filter((l) => l === "base").length,
  };
}

describe("measuring the merge base", () => {
  test("happens once when the change leaves the configuration as it was", () => {
    const r = repo(base, wiring);
    r.write("a.md", "changed\n");
    r.commit("change a document");
    expect(measured(r)).toEqual({ head: 1, base: 1 });
  });

  test("happens under both configurations when a support file changed", () => {
    const r = repo(base, wiring);
    r.write("rules/one.txt", "two\n");
    r.commit("change a rule");
    expect(measured(r)).toEqual({ head: 1, base: 2 });
  });

  test("happens under both when the head's support folder holds a file git ignores", () => {
    const r = repo(base, wiring);
    r.write("rules/extra.local", "an uncommitted rule\n");
    expect(measured(r)).toEqual({ head: 1, base: 2 });
  });

  test("happens again when a counter failed, so the failure is reported", () => {
    const script = `
import { appendFileSync } from "node:fs";
if (process.env.RATCHET_HISTORICAL === "1") {
  appendFileSync(process.env.RUNS, "base\\n");
  process.exit(3);
}
console.log(JSON.stringify({ counts: {} }));
`;
    const r = repo({ ...base, "count.ts": script }, wiring);
    const runs = join(scratch("ratchet-runs-"), "runs");
    const result = r.ratchet({ RUNS: runs });
    expectSpawnExit(
      { exitCode: result.code, stdout: result.out, stderr: "" },
      2,
    );
    expect(result.out).toContain("exited 3");
    expect(readFileSync(runs, "utf8")).toBe("base\nbase\n");
  });
});

describe("copying the head's configuration over the base", () => {
  /** A head and a base tree that hold the same configuration. */
  function trees(): { head: string; base: string; copy: () => boolean } {
    const dir = scratch("ratchet-copy-");
    const [head, baseTree] = [join(dir, "head"), join(dir, "base")];
    for (const tree of [head, baseTree]) {
      mkdirSync(join(tree, "rules", "deep"), { recursive: true });
      writeFileSync(join(tree, "biome.json"), "{}\n");
      writeFileSync(join(tree, "rules", "deep", "one.sh"), "one\n");
    }
    const config = {
      counters: [],
      configs: [{ path: "biome.json", kind: "biome" as const }],
      support: ["rules", "absent-in-both"],
    };
    return {
      head,
      base: baseTree,
      copy: () => copyHeadConfiguration(head, baseTree, config),
    };
  }

  test("reports no change when every entry is the same", () => {
    expect(trees().copy()).toBe(false);
  });

  const deep = (tree: string) => join(tree, "rules", "deep", "one.sh");
  const changes: [string, (t: ReturnType<typeof trees>) => void][] = [
    ["a file's text", (t) => appendFileSync(deep(t.head), "two\n")],
    [
      "a file's text at the same length",
      (t) => writeFileSync(deep(t.head), "two\n"),
    ],
    [
      "a configuration file",
      (t) => writeFileSync(join(t.head, "biome.json"), "{ }\n"),
    ],
    [
      "a file only the head has",
      (t) => writeFileSync(join(t.head, "rules", "new"), ""),
    ],
    [
      "a file only the base has",
      (t) => writeFileSync(join(t.base, "rules", "old"), ""),
    ],
    [
      "a path only the head has",
      (t) => writeFileSync(join(t.head, "absent-in-both"), ""),
    ],
    [
      "a path only the base has",
      (t) => writeFileSync(join(t.base, "absent-in-both"), ""),
    ],
  ];
  // Windows has no executable bit, and needs a privilege for file links.
  if (process.platform !== "win32")
    changes.push(
      ["a file made executable", (t) => chmodSync(deep(t.head), 0o755)],
      [
        // A copied link leads out of the base tree, so it is never the same.
        "a link both trees hold",
        (t) => {
          for (const tree of [t.head, t.base])
            symlinkSync("deep", join(tree, "rules", "link"));
        },
      ],
    );
  test.each(changes)("reports %s as a change", (_, change) => {
    const t = trees();
    change(t);
    expect(t.copy()).toBe(true);
  });

  test("leaves the base with the head's entries", () => {
    const t = trees();
    appendFileSync(deep(t.head), "two\n");
    writeFileSync(join(t.base, "absent-in-both"), "");
    t.copy();
    expect(readFileSync(deep(t.base), "utf8")).toBe("one\ntwo\n");
    expect(t.copy()).toBe(false);
  });
});
