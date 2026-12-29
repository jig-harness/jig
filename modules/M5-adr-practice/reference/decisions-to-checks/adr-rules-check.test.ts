import { test, expect } from "bun:test";
import { join } from "node:path";
const cases: [number, string, string[]][] = [
  [0, "clean code passes", ["$fix/clean/good.ts"]],
  [1, "deny-on-match (console.log) fails critical", ["$fix/bad/logging.ts"]],
  [0, "excluded test file is not checked", ["$fix/bad/logging.test.ts"]],
  [0, "require-nearby miss is a non-blocking warning", ["$fix/bad/fetch.ts"]],
  [1, "warning fails under STRICT", ["--strict", "$fix/bad/fetch.ts"]],
];
for (const [want, label, params] of cases) {
  test(label, () => {
    let args = params.map((value) =>
      value.replace("$fix", join(import.meta.dir, "fixtures")),
    );
    const env = {
      ...process.env,
      RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
      NEW_DOCS: "",
      STRICT: "0",
      ADR_DIR: "",
    };
    if (args[0] === "--new") {
      env.NEW_DOCS = args[1] ?? "";
      args = args.slice(2);
    }
    if (args[0] === "--strict") {
      env.STRICT = "1";
      args = args.slice(1);
    }

    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), ...args],
      { env },
    );
    expectSpawnExit(result, want);
  });
}

import { globMatches } from "./adr-rules-check";
test("exclusion globs match native Windows separators and preserve POSIX literal backslashes", () => {
  expect(
    globMatches("C:\\repo\\src\\logging.test.ts", "**/*.test.*", "win32"),
  ).toBe(true);
  expect(globMatches("/repo/src/logging.test.ts", "**/*.test.*", "linux")).toBe(
    true,
  );
  expect(
    globMatches("/repo/src\\logging.test.ts", "**/src/logging.test.*", "linux"),
  ).toBe(false);
});

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
test("companion window boundaries preserve negative empty neighborhoods and reject invalid configuration", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-adr-window-"));
  try {
    const file = join(root, "fetch.ts");
    writeFileSync(
      file,
      'fetch("https://example.com");\n' +
        "// filler\n".repeat(8) +
        "// timeout\n" +
        "// filler\n".repeat(10),
    );
    const run = (window: string) =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), file],
        {
          env: {
            ...process.env,
            RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
            STRICT: "1",
            WINDOW: window,
          },
        },
      ).exitCode;
    expect(run("9")).toBe(0);
    expect(run("8")).toBe(1);
    expect(run("-10")).toBe(1);
    writeFileSync(file, 'fetch("https://example.com"); // timeout\n');
    expect(run("0")).toBe(0);
    expect(run("-1")).toBe(1);
    for (const window of ["nope", "Infinity", "1.5", "9007199254740992"])
      expect(run(window)).toBe(2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a rules catalog that cannot be read fails closed with could-not-check", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-adr-catalog-"));
  try {
    const clean = join(import.meta.dir, "fixtures/clean/good.ts");
    const rulesPath = (label: string, content: string) => {
      const path = join(root, `${label}.yaml`);
      writeFileSync(path, content);
      return path;
    };
    const bad: [string, string][] = [
      ["empty", ""],
      ["misspelt section", "pattern_rulez:\n  - id: PM-1\n    pattern: 'x'\n"],
      [
        "misspelt field",
        "pattern_rules:\n  - id: PM-1\n    patten: 'x'\n    severity: critical\n",
      ],
      [
        "unknown field",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    severty: critical\n",
      ],
      [
        "unknown severity",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    severity: crtical\n",
      ],
      [
        "rule without a pattern",
        "pattern_rules:\n  - id: PM-1\n    severity: critical\n",
      ],
      ["no rules", "pattern_rules:\n"],
      ["flow header", "pattern_rules: []\n  - id: PM-1\n    pattern: 'x'\n"],
      [
        "second section",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\npattern_rules:\n  - id: PM-2\n    pattern: 'y'\n",
      ],
      [
        "empty severity",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    severity: ''\n",
      ],
      [
        "repeated field",
        "pattern_rules:\n  - id: PM-1\n    severity: critical\n    pattern: 'x'\n    severity: info\n",
      ],
      [
        "repeated id field",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    id: PM-2\n",
      ],
      [
        "duplicate rule id",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n  - id: PM-1\n    pattern: 'y'\n",
      ],
      [
        "block scalar pattern",
        "pattern_rules:\n  - id: PM-1\n    pattern: |\n      x\n",
      ],
      [
        "flow list pattern",
        "pattern_rules:\n  - id: PM-1\n    pattern: [x, y]\n",
      ],
      [
        "quoted key",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    \"severity\": critical\n",
      ],
      [
        "hyphenated key",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    fix-hint: y\n",
      ],
    ];
    for (const [label, content] of bad) {
      const result = Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), clean],
        {
          env: {
            ...process.env,
            RULES: rulesPath(label.replace(/ /g, "-"), content),
            STRICT: "0",
          },
        },
      );
      expect([label, result.exitCode]).toEqual([label, 2]);
      expect(result.stderr.toString()).toContain("could not check");
    }
    const check = (rules: string, ...files: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "adr-rules-check.ts"),
          ...files,
        ],
        { env: { ...process.env, RULES: rules, STRICT: "0" } },
      );
    // The catalog path itself: missing, or a directory.
    for (const [label, path, why] of [
      ["missing catalog", join(root, "absent.yaml"), "cannot read rules file"],
      ["directory catalog", root, "the rules path is not a file"],
    ]) {
      const result = check(path as string, clean);
      expect([label, result.exitCode]).toEqual([label, 2]);
      expect(result.stderr.toString()).toContain(why as string);
    }
    // An invalid exclusion is refused even with no file to reach it.
    const badGlob = rulesPath(
      "bad-glob",
      "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: ['**/*.test.*', 'src/[x']\n",
    );
    expectSpawnExit(check(badGlob), 2);
    // A CRLF catalog reads like an LF one: the unquoted severity and pattern
    // keep no trailing CR.
    const crlf = rulesPath(
      "crlf",
      "pattern_rules:\r\n  - id: PM-1\r\n    severity: critical\r\n    pattern: console\\.log\\(\r\n    message: no console\r\n",
    );
    expectSpawnExit(
      check(crlf, join(import.meta.dir, "fixtures/bad/logging.ts")),
      1,
    );
    const goodRules = join(import.meta.dir, "fixtures/adr-rules.yaml");
    const missing = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "adr-rules-check.ts"),
        join(root, "gone.ts"),
      ],
      { env: { ...process.env, RULES: goodRules, STRICT: "0" } },
    );
    expectSpawnExit(missing, 2);
    expect(missing.stderr.toString()).toContain("could not check");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pass reports how many rules and files it read", () => {
  const clean = join(import.meta.dir, "fixtures/clean/good.ts");
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), clean],
    {
      env: {
        ...process.env,
        RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
        STRICT: "0",
      },
    },
  );
  expectSpawnExit(result, 0);
  expect(result.stdout.toString()).toContain("checked 2 rules against 1 file;");
});

test("a named file the change deletes passes while a merely missing file fails", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-adr-deleted-"));
  try {
    const git = (...args: string[]) =>
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root },
      );
    git("init", "-q", "-b", "main");
    writeFileSync(join(root, "gone.ts"), "console.log('x');\n");
    git("add", "-A");
    git("commit", "-q", "-m", "base");
    git("rm", "-q", "gone.ts");
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "adr-rules-check.ts"),
        "gone.ts",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
          STRICT: "0",
        },
      },
    );
    expectSpawnExit(result, 0);
    // From a subdirectory, git prints root-relative names while the argument
    // is relative to the subdirectory.
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "old.ts"), "console.log('x');\n");
    git("add", "-A");
    git("commit", "-q", "-m", "sub");
    git("rm", "-q", "src/old.ts");
    mkdirSync(join(root, "src"), { recursive: true });
    const nested = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), "old.ts"],
      {
        cwd: join(root, "src"),
        env: {
          ...process.env,
          RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
          STRICT: "0",
        },
      },
    );
    expectSpawnExit(nested, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
