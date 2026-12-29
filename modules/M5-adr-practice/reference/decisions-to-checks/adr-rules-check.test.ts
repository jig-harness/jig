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
    const r = (fields: string) => `pattern_rules:\n  - id: PM-1\n${fields}\n`;
    const bad: Record<string, string> = {
      empty: "",
      "misspelt section": "pattern_rulez:\n  - id: PM-1\n    pattern: 'x'\n",
      "misspelt field": r("    patten: 'x'\n    severity: critical"),
      "unknown field": r("    pattern: 'x'\n    severty: critical"),
      "unknown severity": r("    pattern: 'x'\n    severity: crtical"),
      "rule without a pattern": r("    severity: critical"),
      "no rules": "pattern_rules:\n",
      "flow header": "pattern_rules: []\n  - id: PM-1\n    pattern: 'x'\n",
      "second section": `${r("    pattern: 'x'")}pattern_rules:\n  - id: PM-2\n    pattern: 'y'\n`,
      "empty severity": r("    pattern: 'x'\n    severity: ''"),
      "repeated field": r(
        "    severity: critical\n    pattern: 'x'\n    severity: info",
      ),
      "repeated id field": r("    pattern: 'x'\n    id: PM-2"),
      "duplicate rule id": `${r("    pattern: 'x'")}  - id: PM-1\n    pattern: 'y'\n`,
      "block scalar pattern": r("    pattern: |\n      x"),
      "flow list pattern": r("    pattern: [x, y]"),
      "quoted key": r("    pattern: 'x'\n    \"severity\": critical"),
      "hyphenated key": r("    pattern: 'x'\n    fix-hint: y"),
      "exclude block scalar": r(
        "    pattern: 'console\\.log\\('\n    severity: critical\n    exclude: |\n      **/*.test.*",
      ),
      "exclude folded scalar": r("    pattern: 'x'\n    exclude: >"),
      "exclude empty value": r("    pattern: 'x'\n    exclude:"),
      "exclude bare scalar": r("    pattern: 'x'\n    exclude: **/*.test.*"),
      "exclude unclosed list": r(
        "    pattern: 'x'\n    exclude: ['**/*.test.*'",
      ),
      "exclude flow map": r("    pattern: 'x'\n    exclude: {a: b}"),
      "exclude trailing comma": r("    pattern: 'x'\n    exclude: ['a', ]"),
      "exclude empty item": r("    pattern: 'x'\n    exclude: ['']"),
      "exclude trailing comment": r(
        "    pattern: 'x'\n    exclude: ['a'] # note",
      ),
      "empty flow list pattern": r("    pattern: []"),
      "quoted flow list pattern": r("    pattern: ['x']"),
      "single-element flow list pattern": r("    pattern: [console]"),
      "comment-only pattern": r("    pattern: # missing"),
      "null pattern": r("    pattern: null"),
      "tilde null pattern": r("    pattern: ~"),
      "flow map pattern": r("    pattern: {a: b}"),
      "metadata block scalar": r(
        "    pattern: 'x'\n    fix_hint: |\n      severity: info",
      ),
      "block scalar id": "pattern_rules:\n  - id: |\n    pattern: 'x'\n",
      "whitespace id": "pattern_rules:\n  - id: '   '\n    pattern: 'x'\n",
      "flow list id": "pattern_rules:\n  - id: [PM-1]\n    pattern: 'x'\n",
    };
    for (const [label, content] of Object.entries(bad)) {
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
      const lockedExcluded = join(root, "locked.test.ts");
      writeFileSync(lockedTarget, "const a = 1;\n");
      writeFileSync(lockedExcluded, "const a = 1;\n");
      chmodSync(lockedRules, 0);
      chmodSync(lockedTarget, 0);
      chmodSync(lockedExcluded, 0);
      try {
        expectSpawnExit(check(lockedRules, clean), 2);
        expectSpawnExit(check(goodRules, lockedTarget), 2);
        // Even when every rule excludes a named file, unreadable input fails closed.
        const excludedRes = check(goodRules, lockedExcluded);
        expectSpawnExit(excludedRes, 2);
        expect(excludedRes.stderr.toString()).toContain(
          "cannot read named file",
        );
      } finally {
        chmodSync(lockedRules, 0o644);
        chmodSync(lockedTarget, 0o644);
        chmodSync(lockedExcluded, 0o644);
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
    const checkIn = (cwd: string, target: string) =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), target],
        {
          cwd,
          env: {
            ...process.env,
            RULES: join(import.meta.dir, "fixtures/adr-rules.yaml"),
            STRICT: "0",
          },
        },
      );
    git("rm", "-q", "gone.ts");
    const result = checkIn(root, "gone.ts");
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain(
      "checked 2 rules against 0 files;",
    );
    // From a subdirectory, git prints root-relative names while the argument
    // is relative to the subdirectory.
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "old.ts"), "console.log('x');\n");
    git("add", "-A");
    git("commit", "-q", "-m", "sub");
    git("rm", "-q", "src/old.ts");
    mkdirSync(join(root, "src"), { recursive: true });
    const nested = checkIn(join(root, "src"), "old.ts");
    expectSpawnExit(nested, 0);
    expect(nested.stdout.toString()).toContain(
      "checked 2 rules against 0 files;",
    );
    // A merely missing file in the same repo still fails closed.
    const absent = checkIn(root, "never-existed.ts");
    expectSpawnExit(absent, 2);
    expect(absent.stderr.toString()).toContain("could not check");
    // A directory replacing a previously tracked file must not be skipped as deleted.
    writeFileSync(join(root, "replaced.ts"), "console.log('x');\n");
    git("add", "-A");
    git("commit", "-q", "-m", "add replaced");
    rmSync(join(root, "replaced.ts"));
    mkdirSync(join(root, "replaced.ts"));
    const dirReplaced = checkIn(root, "replaced.ts");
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
        "    pattern: '[a-z]'",
        "    message: no lowercase",
        "  - id: PM-4",
        "    severity: critical",
        "    pattern: 'null'",
        "    message: literal null quoted",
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
      "checked 4 rules against 1 file;",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
