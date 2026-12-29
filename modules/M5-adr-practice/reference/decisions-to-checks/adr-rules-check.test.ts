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

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

import { afterAll } from "bun:test";
import { chmodSync, mkdirSync } from "node:fs";
import { LEAKY_GIT_ENV } from "../../../../plugin/shared/guarded-git-spawn.ts";
const root = mkdtempSync(join(tmpdir(), "jig-rules-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !(LEAKY_GIT_ENV as readonly string[]).includes(key.toUpperCase()),
  ),
);
const rules = join(root, "rules.yaml");
const fixture = join(import.meta.dir, "fixtures/adr-rules.yaml");
const run = (catalog: string, files: string[], cwd = root) =>
  Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "adr-rules-check.ts"), ...files],
    { cwd, env: { ...env, RULES: catalog, STRICT: "0" } },
  );
const rule = (fields: string) => `pattern_rules:\n  - id: A\n    ${fields}\n`;
const target = join(root, "example.ts");
writeFileSync(target, "marker9\n");

for (const [label, catalog] of Object.entries({
  empty: "",
  section: "pattern_rulez: []",
  "no rules": "pattern_rules: []",
  "unknown section": rule("pattern: marker") + "other: []\n",
  "unknown field": rule("patern: marker"),
  "unknown metadata": rule("pattern: marker\n    patterns_extra: x"),
  "missing pattern": rule("severity: critical"),
  "null pattern": rule("pattern: null # missing"),
  "unknown severity": rule("pattern: marker\n    severity: crtical"),
  "empty severity": rule("pattern: marker\n    severity:"),
  duplicate: rule("pattern: marker\n    pattern: other"),
  "duplicate id": rule("pattern: marker") + "  - {id: A, pattern: other}",
  "unterminated quote": rule("pattern: 'marker"),
  list: rule("pattern: [0-9] # a sequence"),
  "bad regex": rule("pattern: '('"),
  "bad companion": rule("pattern: marker\n    follow_check: '('"),
  "bad exclusion": rule("pattern: marker\n    exclude: |"),
  "bad glob": rule("pattern: marker\n    exclude: ['[']"),
}))
  test(`refuses ${label} even with no files`, () => {
    writeFileSync(rules, catalog);
    for (const files of [[target], []]) {
      const result = run(rules, files);
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain("could not check");
      if (label === "list")
        expect(result.stderr.toString()).toContain("put it in quotes");
    }
  });

test("reads YAML comments, trailing commas and quoted character classes", () => {
  for (const pattern of ["marker", "'[0-9]'", "'[[:digit:]]'"]) {
    writeFileSync(
      rules,
      rule(
        `severity: critical\n    pattern: ${pattern} # detected\n    exclude: ['foo,bar',]`,
      ),
    );
    const result = run(rules, [target]);
    expectSpawnExit(result, 1);
    expect(result.stdout.toString()).toContain("marker9");
  }
});
test("reports counts for the template, including zero files", () => {
  for (const files of [[], [target]]) {
    const result = run(
      join(import.meta.dir, "../../templates/adr-rules.yaml"),
      files,
    );
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain(
      `2 rules against ${files.length} file`,
    );
  }
});
test("a missing named file is not a deletion", () => {
  const result = run(fixture, [join(root, "absent.ts")]);
  expectSpawnExit(result, 2);
  expect(result.stderr.toString()).toContain("could not check");
});
test("missing and unreadable inputs are errors even with exclusions", () => {
  for (const path of [root, join(root, "absent")]) {
    for (const result of [run(path, [target]), run(fixture, [path])]) {
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain("could not check");
    }
  }
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const locked = join(root, "locked.test.ts");
    writeFileSync(locked, "", { mode: 0 });
    try {
      expectSpawnExit(run(locked, [target]), 2);
      expectSpawnExit(run(fixture, [locked]), 2);
    } finally {
      chmodSync(locked, 0o600);
    }
  }
});
test("skips only Git deletions, even with relative diffs in a subdirectory", () => {
  const cwd = join(root, "src");
  mkdirSync(cwd);
  const git = (...args: string[]) =>
    expectSpawnExit(
      Bun.spawnSync(
        ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
        { cwd: root, env },
      ),
      0,
    );
  git("init", "-q");
  git("config", "diff.relative", "true");
  for (const f of ["old.ts", "keep.ts"]) writeFileSync(join(cwd, f), "old");
  git("add", "src");
  git("commit", "-qm", "base");
  rmSync(join(cwd, "old.ts"));
  for (const staged of [false, true]) {
    if (staged) git("add", "-u");
    const result = run(fixture, ["old.ts", "keep.ts"], cwd);
    expectSpawnExit(result, 0);
    expect(result.stdout.toString()).toContain("2 rules against 1 file");
    expectSpawnExit(run(fixture, ["missing.ts"], cwd), 2);
  }
  mkdirSync(join(cwd, "old.ts"));
  expectSpawnExit(run(fixture, ["old.ts"], cwd), 2);
});

for (const [style, field, fields] of [
  ["literal", "pattern", "pattern: |\n      marker"],
  ["escaped", "pattern", 'pattern: "mark\\rer"'],
  [
    "literal",
    "exclude",
    "pattern: marker\n    exclude:\n      - |\n        src/**",
  ],
  ["escaped", "exclude", 'pattern: marker\n    exclude: ["src/\\n**"]'],
] as const)
  test(`refuses a ${style} line break in ${field}`, () => {
    writeFileSync(rules, rule(`severity: critical\n    ${fields}`));
    for (const files of [[target], []]) {
      const result = run(rules, files);
      expectSpawnExit(result, 2);
      expect(result.stderr.toString()).toContain(`A.${field}`);
      expect(result.stderr.toString()).toContain("single-quoted");
    }
  });

const validator = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/adr/validate-rules.ts",
);
for (const [label, extra] of Object.entries({
  tier: "    tier: pattern",
  selector: "interpreter: yaml",
  semantic: "semantic_rules:\n  - id: B\n    prompt: review",
  summaries: "adr_summaries: {ADR-1: summary}",
  otherList: "review_rules: []",
  implementation: "    implementation: grep",
  detector: "    detector: search",
  alternate: "    pattern_extra: x",
}))
  test(`accepts ${label} and still enforces the pattern`, () => {
    writeFileSync(
      rules,
      `${rule("severity: critical\n    pattern: marker")}${extra}\n`,
    );
    expectSpawnExit(Bun.spawnSync([process.execPath, validator, rules]), 0);
    expectSpawnExit(run(rules, []), 0);
    expectSpawnExit(run(rules, [target]), 1);
  });

test("authoring and enforcement both refuse unknown fields", () => {
  for (const extra of [
    "other: []",
    "    severtiy: critical",
    "    patterns_extra: x",
  ]) {
    writeFileSync(rules, `${rule("pattern: marker")}${extra}\n`);
    const result = Bun.spawnSync([process.execPath, validator, rules]);
    expectSpawnExit(result, 1);
    expect(result.stdout.toString()).toContain("unknown field");
    expectSpawnExit(run(rules, []), 2);
  }
});

test("authoring and enforcement refuse a multiline pattern in the YAML template", async () => {
  const template = await Bun.file(
    join(import.meta.dir, "../../templates/adr-rules.yaml"),
  ).text();
  writeFileSync(
    rules,
    template.replace(
      /^ {4}pattern: .*$/m,
      "    pattern: |\n      marker\n      next",
    ),
  );
  const check = run(rules, [target]);
  expectSpawnExit(check, 2);
  expect(check.stderr.toString()).toContain("pattern contains a line break");
  const author = Bun.spawnSync([process.execPath, validator, rules]);
  expectSpawnExit(author, 1);
  expect(author.stdout.toString()).toContain("pattern contains a line break");
});
