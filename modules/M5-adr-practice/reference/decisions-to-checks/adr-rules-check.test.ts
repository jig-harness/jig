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

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
      [
        "exclude block scalar",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'console\\.log\\('\n    severity: critical\n    exclude: |\n      **/*.test.*\n",
      ],
      [
        "exclude folded scalar",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: >\n",
      ],
      [
        "exclude empty value",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude:\n",
      ],
      [
        "exclude bare scalar",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: **/*.test.*\n",
      ],
      [
        "exclude unclosed list",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: ['**/*.test.*'\n",
      ],
      [
        "exclude flow map",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: {a: b}\n",
      ],
      [
        "exclude trailing comma",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: ['a', ]\n",
      ],
      [
        "exclude empty item",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: ['']\n",
      ],
      [
        "exclude trailing comment",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    exclude: ['a'] # note\n",
      ],
      [
        "empty flow list pattern",
        "pattern_rules:\n  - id: PM-1\n    pattern: []\n",
      ],
      [
        "quoted flow list pattern",
        "pattern_rules:\n  - id: PM-1\n    pattern: ['x']\n",
      ],
      [
        "flow map pattern",
        "pattern_rules:\n  - id: PM-1\n    pattern: {a: b}\n",
      ],
      [
        "metadata block scalar",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n    fix_hint: |\n      severity: info\n",
      ],
      ["block scalar id", "pattern_rules:\n  - id: |\n    pattern: 'x'\n"],
      ["whitespace id", "pattern_rules:\n  - id: '   '\n    pattern: 'x'\n"],
      ["flow list id", "pattern_rules:\n  - id: [PM-1]\n    pattern: 'x'\n"],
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
    // exclude: | must fail closed even on a violating file (not match everything).
    const pipeExclude = rulesPath(
      "pipe-exclude",
      "pattern_rules:\n  - id: PM-1\n    severity: critical\n    pattern: 'console\\.log\\('\n    exclude: |\n",
    );
    const pipeRes = check(
      pipeExclude,
      join(import.meta.dir, "fixtures/bad/logging.ts"),
    );
    expectSpawnExit(pipeRes, 2);
    expect(pipeRes.stderr.toString()).toContain("could not check");
    // Empty flow list exclude: [] is valid and excludes nothing.
    const emptyExclude = rulesPath(
      "empty-exclude",
      "pattern_rules:\n  - id: PM-1\n    severity: critical\n    pattern: 'console\\.log\\('\n    exclude: []\n",
    );
    expectSpawnExit(
      check(emptyExclude, join(import.meta.dir, "fixtures/bad/logging.ts")),
      1,
    );
    // Absent git with a missing named file fails closed (exit 2).
    const emptyBin = join(root, "empty-bin");
    mkdirSync(emptyBin);
    const noGit = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "adr-rules-check.ts"),
        join(root, "gone.ts"),
      ],
      {
        env: { ...process.env, PATH: emptyBin, RULES: goodRules, STRICT: "0" },
      },
    );
    expectSpawnExit(noGit, 2);
    expect(noGit.stderr.toString()).toContain("could not check");
    // Unreadable catalog and unreadable named file fail closed on POSIX.
    if (process.getuid?.() !== 0 && process.platform !== "win32") {
      const lockedRules = rulesPath(
        "locked",
        "pattern_rules:\n  - id: PM-1\n    pattern: 'x'\n",
      );
      const lockedTarget = join(root, "locked.ts");
      writeFileSync(lockedTarget, "const a = 1;\n");
      chmodSync(lockedRules, 0);
      chmodSync(lockedTarget, 0);
      try {
        expectSpawnExit(check(lockedRules, clean), 2);
        expectSpawnExit(check(goodRules, lockedTarget), 2);
      } finally {
        chmodSync(lockedRules, 0o644);
        chmodSync(lockedTarget, 0o644);
      }
    }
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

    expect(result.stdout.toString()).toContain(
      "checked 2 rules against 0 files;",
    );
    expectSpawnExit(nested, 0);
    expect(nested.stdout.toString()).toContain(
      "checked 2 rules against 0 files;",
    );
    // A merely missing file in the same repo still fails closed.
    const absent = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "adr-rules-check.ts"),
        "never-existed.ts",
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
    expectSpawnExit(absent, 2);
    expect(absent.stderr.toString()).toContain("could not check");
    // A directory replacing a previously tracked file must not be skipped as deleted.
    writeFileSync(join(root, "replaced.ts"), "console.log('x');\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add replaced");
    rmSync(join(root, "replaced.ts"));
    mkdirSync(join(root, "replaced.ts"));
    const dirReplaced = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "adr-rules-check.ts"),
        "replaced.ts",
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
    expectSpawnExit(dirReplaced, 2);
    expect(dirReplaced.stderr.toString()).toContain("named path is not a file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("unquoted patterns starting with character classes are enforced while flow lists are refused", () => {
  const root = mkdtempSync(join(tmpdir(), "jig-adr-charclass-"));
  try {
    const rules = join(root, "rules.yaml");
    writeFileSync(
      rules,
      [
        "pattern_rules:",
        "  - id: PM-1",
        "    severity: critical",
        "    pattern: [[:space:]]console\\.log\\(",
        "    message: no indented console.log",
        "  - id: PM-2",
        "    severity: critical",
        "    pattern: [A-Z]+_SECRET",
        "    message: no secret constant",
        "  - id: PM-3",
        "    severity: critical",
        "    pattern: [a-z]",
        "    message: no lowercase",
        "",
      ].join("\n"),
    );
    const run = (target: string) =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), target],
        { env: { ...process.env, RULES: rules, STRICT: "0" } },
      );
    const badSpace = join(root, "space.ts");
    writeFileSync(badSpace, "  console.log('x');\n");
    const badUpper = join(root, "upper.ts");
    writeFileSync(badUpper, "API_SECRET = 1;\n");
    const cleanNum = join(root, "clean.ts");
    writeFileSync(cleanNum, "12345\n");
    const spaceRes = run(badSpace);
    expectSpawnExit(spaceRes, 1);
    expect(spaceRes.stdout.toString()).toContain("PM-1");
    const upperRes = run(badUpper);
    expectSpawnExit(upperRes, 1);
    expect(upperRes.stdout.toString()).toContain("PM-2");
    const cleanRes = run(cleanNum);
    expectSpawnExit(cleanRes, 0);
    expect(cleanRes.stdout.toString()).toContain(
      "checked 3 rules against 1 file;",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
