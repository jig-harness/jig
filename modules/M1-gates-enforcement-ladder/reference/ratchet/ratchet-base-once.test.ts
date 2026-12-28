import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { holdsHeadConfiguration } from "./ratchet-base-once.ts";
import {
  defaultWiring,
  repo,
  scratch,
  sh,
  todoCounter,
} from "./ratchet-test-support.ts";

// Counts the word rules/word.txt holds in a.md, and notes each run in the
// file RUNS names: "base" for the merge base's checkout, "head" for the
// change's own tree. `at` is what a test has the command do first.
const countScript = (at = "") => `
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const base = process.env.RATCHET_HISTORICAL === "1";
appendFileSync(process.env.RUNS, base ? "base\\n" : "head\\n");
const runs = readFileSync(process.env.RUNS, "utf8").split("base").length - 1;
${at}
const word = readFileSync("rules/word.txt", "utf8").trim();
const n = readFileSync("a.md", "utf8").split(word).length - 1;
console.log(JSON.stringify({ counts: { word: { "a.md": n } } }));
`;
/** The file that pins the command's tools. */
const PINS = ["tools.lock"];
const words = {
  name: "words",
  format: "json",
  command: [process.execPath, "count.ts"],
};
const wiring = {
  ...defaultWiring,
  counters: [{ ...words, repeatable: PINS }],
  support: ["count.ts", "rules"],
};
const base = (at?: string) => ({
  "count.ts": countScript(at),
  "rules/word.txt": "cat\n",
  ".gitignore": "*.local\n",
  "tools.lock": "counter 1.0\n",
  "a.md": "cat cat dog\n",
});

/** Has the command find nothing where `path` exists, as a loosened rule would. */
const nothingWith = (path: string) => `if (existsSync(${path})) {
  console.log(JSON.stringify({ counts: { word: { "a.md": 0 } } }));
  process.exit(0);
}`;

/** The gate's output, its exit code checked, and the trees it counted in turn. */
function gate(
  r: ReturnType<typeof repo>,
  exit: number,
  env: Record<string, string> = {},
) {
  const runs = join(scratch("ratchet-runs-"), "runs");
  const result = r.ratchet({ RUNS: runs, ...env });
  expectSpawnExit(
    { exitCode: result.code, stdout: result.out, stderr: "" },
    exit,
  );
  const counted = readFileSync(runs, "utf8").split("\n").filter(Boolean);
  return {
    out: result.out,
    head: counted.filter((tree) => tree === "head").length,
    base: counted.filter((tree) => tree === "base").length,
  };
}

describe("the merge base", () => {
  test("is counted once when the change leaves the configuration alone", () => {
    const r = repo(base(), wiring);
    r.write("b.md", "new\n");
    r.commit("add a document");
    expect(gate(r, 0)).toMatchObject({ head: 1, base: 1 });
    r.write("a.md", "cat cat cat\n");
    const grown = gate(r, 1);
    expect(grown).toMatchObject({ head: 1, base: 1 });
    expect(grown.out).toContain("words word: 2 → 3");
  });

  test.each([
    ["does not say that it is repeatable", undefined],
    ["names a file that neither tree has", ["absent.lock"]],
  ])("is counted again when one command %s", (_, repeatable) => {
    const counters = [
      ...wiring.counters,
      { ...words, name: "other", repeatable },
    ];
    const r = repo(base(), { ...wiring, counters });
    expect(gate(r, 0)).toMatchObject({ head: 2, base: 4 });
  });

  test("is counted again when the change upgrades a pinned tool, and once after that", () => {
    const r = repo(base(), wiring);
    r.write("tools.lock", "counter 2.0\n");
    r.commit("upgrade the counter");
    expect(gate(r, 0)).toMatchObject({ head: 1, base: 2 });
    // The upgrade is merged, and the next change starts from it.
    expect(sh(r.dir, "git", ["branch", "-f", "main"]).code).toBe(0);
    r.write("b.md", "new\n");
    r.commit("add a document");
    expect(gate(r, 0)).toMatchObject({ head: 1, base: 1 });
  });

  test.each([
    ["only the change calls its command repeatable", words],
    [
      "the base calls another command repeatable",
      { ...words, repeatable: PINS, command: [...words.command, "--old"] },
    ],
    ["the base has no such counter", { ...words, repeatable: PINS, name: "x" }],
    [
      "the base names another file that pins its tools",
      { ...words, repeatable: ["a.md"] },
    ],
  ])("is counted again when %s", (_, before) => {
    const r = repo(base(), { ...wiring, counters: [before] });
    r.write("ratchet.json", JSON.stringify(wiring));
    r.commit("change the wiring");
    // A changed command and a dropped counter are loosenings of their own.
    const isSameCounter =
      before.name === words.name &&
      before.command.length === words.command.length;
    expect(gate(r, isSameCounter ? 0 : 1)).toMatchObject({
      head: 1,
      base: 2,
    });
  });

  const malformed = "a counter or config entry is malformed";
  test.each([
    ["is no list", true, malformed],
    ["names no file", [], malformed],
    ["leaves the repository", ["../tools.lock"], "inside the repository"],
  ])("is not counted when a counter's repeatable %s", (_, repeatable, says) => {
    const counters = [{ ...words, repeatable }];
    const r = repo(base(), { ...wiring, counters });
    const { code, out } = r.ratchet({});
    expectSpawnExit({ exitCode: code, stdout: out, stderr: "" }, 2);
    expect(out).toContain(says);
  });

  test("is counted again when the head's rules changed while it was counted", () => {
    // The base's first run changes the head's rules, as a command that
    // refreshes them in the head could at the same moment.
    const at = `if (base && runs === 1) writeFileSync(process.env.HEAD_RULES, "dog\\n");`;
    const r = repo(base(at), wiring);
    const late = gate(r, 1, { HEAD_RULES: join(r.dir, "rules/word.txt") });
    expect(late).toMatchObject({ head: 1, base: 2 });
    expect(late.out).toContain("words word: 2 → 1 in the base");
  });

  test("is counted again under a support file that changed, and the second count is compared", () => {
    const r = repo(base(), wiring);
    r.write("rules/word.txt", "dog\n");
    r.commit("count another word");
    const loosened = gate(r, 1);
    expect(loosened).toMatchObject({ head: 1, base: 2 });
    expect(loosened.out).toContain(
      "words word: 2 → 1 in the base under this change's configuration",
    );
  });

  test("is counted again when the head's support folder holds a file git ignores", () => {
    const r = repo(base(nothingWith('"rules/extra.local"')), wiring);
    r.write("rules/extra.local", "not committed\n");
    const ignored = sh(r.dir, "git", ["check-ignore", "rules/extra.local"]);
    expect(ignored.code).toBe(0);
    const loosened = gate(r, 1);
    expect(loosened).toMatchObject({ head: 1, base: 2 });
    expect(loosened.out).toContain("words word: 2 → 0 in the base");
  });

  test("is counted again when only the first count made it hold the head's configuration", () => {
    // Git does not show an empty folder, so only the comparison made before
    // the count sees that the base had none.
    const at = `${nothingWith('"rules/off"')}
if (base) mkdirSync("rules/off");`;
    const r = repo(base(at), wiring);
    mkdirSync(join(r.dir, "rules/off"));
    const loosened = gate(r, 1);
    expect(loosened).toMatchObject({ head: 1, base: 2 });
    expect(loosened.out).toContain("words word: 2 → 0 in the base");
  });

  test("is counted once when a pattern counter carries a command it never runs", () => {
    const counters = [
      ...wiring.counters,
      { ...todoCounter, command: ["never-run"] },
    ];
    const r = repo(base(), { ...wiring, counters });
    expect(gate(r, 0)).toMatchObject({ head: 1, base: 1 });
  });

  // Other systems refuse such a name.
  test.skipIf(process.platform !== "linux")(
    "is not taken as counted when a rule changed in a file whose name is not UTF-8",
    () => {
      const at = `const rule = Buffer.from("rules/w\\xff", "latin1");
if (readFileSync(rule, "utf8") === "off\\n") {
  console.log(JSON.stringify({ counts: { word: { "a.md": 0 } } }));
  process.exit(0);
}`;
      const r = repo(base(at), wiring);
      const rule = Buffer.from(join(r.dir, "rules/w\xff"), "latin1");
      writeFileSync(rule, "on\n");
      r.commit("add a rule");
      expect(sh(r.dir, "git", ["branch", "-f", "main"]).code).toBe(0);
      writeFileSync(rule, "off\n");
      r.commit("loosen the rule");
      // The copy for the second count cannot hold such a name, and says so.
      expect(gate(r, 2)).toMatchObject({ head: 1, base: 1 });
    },
  );

  test("is counted again when the first count failed, and both answers are used", () => {
    // The first run fails in the base only; the second one answers.
    const r = repo(base("if (base && runs === 1) process.exit(3);"), wiring);
    const failed = gate(r, 1);
    expect(failed).toMatchObject({ head: 1, base: 2 });
    expect(failed.out).toContain("exited 3");
    const always = repo(base("if (base) process.exit(3);"), wiring);
    expect(gate(always, 2).out).toContain("exited 3");
  });

  test.each([
    ["wrote a file git ignores", "cache.local"],
    ["wrote a file git does not ignore", "cache.txt"],
    ["changed a file of the base", "b.md"],
  ])("is counted again when the first count %s", (_, file) => {
    // A second run that finds what the first one left refuses to count.
    const at = `if (base) {
  if (existsSync("${file}") && readFileSync("${file}", "utf8") === "left") process.exit(4);
  writeFileSync("${file}", "left");
}`;
    const r = repo({ ...base(at), "b.md": "text\n" }, wiring);
    const refused = gate(r, 2);
    expect(refused).toMatchObject({ head: 1, base: 2 });
    expect(refused.out).toContain("exited 4");
  });

  test("is counted again when the first count turned its rules into the head's", () => {
    // The old rules are read, then rewritten to the bytes the change has.
    const at = `if (base && runs === 1) {
  console.log(JSON.stringify({ counts: { word: { "a.md": 2 } } }));
  writeFileSync("rules/word.txt", "dog\\n");
  process.exit(0);
}`;
    const r = repo(base(at), wiring);
    r.write("rules/word.txt", "dog\n");
    r.commit("count another word");
    const loosened = gate(r, 1);
    expect(loosened).toMatchObject({ head: 1, base: 2 });
    expect(loosened.out).toContain("words word: 2 → 1 in the base");
  });
});

describe("whether the base holds the head's configuration", () => {
  /** A head and a base tree that hold the same configuration. */
  function trees(): { head: string; base: string; same: () => boolean } {
    const dir = scratch("ratchet-same-");
    const [head, baseTree] = [join(dir, "head"), join(dir, "base")];
    for (const tree of [head, baseTree]) {
      mkdirSync(join(tree, "rules", "deep"), { recursive: true });
      writeFileSync(join(tree, "biome.json"), "{}\n");
      writeFileSync(join(tree, "rules", "deep", "one.sh"), "one\n");
      chmodSync(join(tree, "rules", "deep", "one.sh"), 0o644);
    }
    const config = {
      counters: [],
      configs: [{ path: "biome.json", kind: "biome" as const }],
      support: ["rules/deep/one.sh", "rules", "absent/in/both"],
    };
    return {
      head,
      base: baseTree,
      same: () => holdsHeadConfiguration(head, baseTree, config),
    };
  }

  test("is yes when every entry is the same", () => {
    expect(trees().same()).toBe(true);
  });

  // A name this long is an error to read, for every user.
  test.skipIf(process.platform === "win32")(
    "is no when a path cannot be read",
    () => {
      const { head, base: baseTree } = trees();
      const config = { counters: [], configs: [], support: ["x".repeat(300)] };
      expect(holdsHeadConfiguration(head, baseTree, config)).toBe(false);
    },
  );

  const deep = (tree: string) => join(tree, "rules", "deep", "one.sh");
  const changes: [string, (t: ReturnType<typeof trees>) => void][] = [
    ["a longer file", (t) => appendFileSync(deep(t.head), "two\n")],
    [
      "other text of the same length",
      (t) => writeFileSync(deep(t.head), "two\n"),
    ],
    [
      "another configuration file",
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
      (t) => mkdirSync(join(t.head, "absent/in/both"), { recursive: true }),
    ],
    [
      "a file where the head has a folder",
      (t) => {
        rmSync(join(t.base, "rules"), { recursive: true });
        writeFileSync(join(t.base, "rules"), "");
      },
    ],
    [
      "files too large to compare",
      (t) => {
        for (const tree of [t.head, t.base])
          writeFileSync(join(tree, "rules", "large"), Buffer.alloc(17 << 20));
      },
    ],
  ];
  // Windows has no such permissions, and needs a privilege for links.
  if (process.platform !== "win32")
    changes.push(
      ["other permissions", (t) => chmodSync(deep(t.head), 0o444)],
      [
        "a link in both trees",
        (t) => {
          for (const tree of [t.head, t.base])
            symlinkSync("deep", join(tree, "rules", "link"));
        },
      ],
      [
        "a path that leads through a link in both trees",
        (t) => {
          for (const tree of [t.head, t.base])
            symlinkSync("..", join(tree, "absent"));
        },
      ],
    );
  // Both names read as the same text. Other systems refuse them.
  const broken = (tree: string, byte: string) =>
    Buffer.from(join(tree, "rules", byte), "latin1");
  if (process.platform === "linux")
    changes.push(
      [
        "other text in a file whose name is not UTF-8",
        (t) => {
          writeFileSync(broken(t.head, "\xff"), "one\n");
          writeFileSync(broken(t.base, "\xff"), "two\n");
        },
      ],
      [
        "two names that are not UTF-8 and read as the same text",
        (t) => {
          writeFileSync(broken(t.head, "\xff"), "one\n");
          writeFileSync(broken(t.base, "\xfe"), "one\n");
        },
      ],
      [
        "a folder whose name is not UTF-8",
        (t) => {
          for (const tree of [t.head, t.base]) mkdirSync(broken(tree, "\xff"));
        },
      ],
    );
  test.each(changes)("is no for %s", (_, change) => {
    const t = trees();
    change(t);
    expect(t.same()).toBe(false);
  });
});
