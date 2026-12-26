/**
 * The authored size budget: closed oversize reason classes, expected size
 * ranges, NUL-delimited numstat parsing, lockfile/vendor/generated rules, and
 * the merged-size distribution helpers.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OVERSIZE_REASON_CLASSES,
  parseOversizeAcceptance,
  parseSizeRanges,
  sizeBudgetFit,
  sizeBudgetWarning,
} from "../../../../plugin/shared/drive/size-budget.ts";
import {
  parsePrPolicy,
  parseSizePolicy,
} from "../../../../plugin/shared/drive/pr-policy.ts";
import {
  numberKeys,
  teamKeys,
} from "../../../../plugin/shared/tracker/keys.ts";
import {
  formatDistribution,
  formatRangesYaml,
  issueKeysIn,
  parsePrSubject,
  rangesFrom,
  selectIssueMeta,
  selectPrCommits,
  sizeFromLabels,
  summarize,
  workTypeFrom,
} from "../../../../packages/harness/src/skills/do-item/lib/size-distribution.ts";
import {
  measureChange,
  measureChangeZ,
  readCommitUncountedRules,
} from "../../../../packages/harness/src/skills/do-item/lib/change-size.ts";
import { LOCKFILES } from "../../../../packages/harness/src/shared/conflicts/lockfiles.ts";
import {
  LOCKFILE_NAMES,
  VENDORED_DIR_NAMES,
} from "../../../../packages/harness/src/shared/path-conventions.ts";
import { sizeCheckMain } from "../../../../packages/harness/src/skills/do-item/size-check.ts";
import { spawnSync } from "node:child_process";

describe("oversize reason classes", () => {
  it("parses a class prefix and normalizes spelling", () => {
    expect(
      parseOversizeAcceptance(
        "Mechanical rewrite: moved the module files",
        null,
      ),
    ).toEqual({
      ok: true,
      reasonClass: "mechanical-rewrite",
      reason: "moved the module files",
    });
    expect(
      parseOversizeAcceptance(
        "the lockfile moved",
        "generated-output-outside-declared-paths",
      ),
    ).toEqual({
      ok: true,
      reasonClass: "generated-output-outside-declared-paths",
      reason: "the lockfile moved",
    });
  });

  it("refuses an acceptance without a class and names the closed list", () => {
    const missing = parseOversizeAcceptance("one generated migration", null);
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.reason).toContain("needs a reason class");
      for (const c of OVERSIZE_REASON_CLASSES)
        expect(missing.reason).toContain(c);
    }
    const bad = parseOversizeAcceptance("because: I said so", null);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.reason).toContain("not one of");
    const noReason = parseOversizeAcceptance("indivisible-change:", null);
    expect(noReason.ok).toBe(false);
  });
});

describe("size ranges and size-only policy", () => {
  const ranges = parseSizeRanges([
    { size: "xs", min: 1, max: 10 },
    { size: "large", min: 11, max: 100 },
  ]);

  it("parses ranges and ignores unrelated invalid pull_requests fields in parseSizePolicy", () => {
    expect(ranges).toEqual([
      { size: "xs", min: 1, max: 10 },
      { size: "large", min: 11, max: 100 },
    ]);
    expect(
      parsePrPolicy({ pull_requests: { size_ranges: ranges } }).sizeRanges,
    ).toEqual(ranges);
    expect(
      parseSizePolicy({
        pull_requests: {
          branch_name: "invalid-no-key",
          size_budget: 25,
          size_ranges: ranges,
        },
      }),
    ).toEqual({ sizeBudget: 25, sizeRanges: ranges });
    expect(() => parseSizeRanges([{ size: "xs", min: 10, max: 1 }])).toThrow(
      "min must not be larger",
    );
    expect(() =>
      parseSizeRanges([
        { size: "xs", min: 1, max: 2 },
        { size: "XS", min: 1, max: 2 },
      ]),
    ).toThrow("appears twice");
  });

  it("warns when a size implies or may exceed the budget", () => {
    expect(sizeBudgetFit(ranges, "xs", 50)).toEqual({
      range: { size: "xs", min: 1, max: 10 },
      fit: "fits",
    });
    expect(sizeBudgetFit(ranges, "large", 50)).toEqual({
      range: { size: "large", min: 11, max: 100 },
      fit: "may-exceed",
    });
    expect(
      sizeBudgetWarning([{ size: "xl", min: 101, max: 500 }], "xl", 50),
    ).toContain("implies a pull request over");
    expect(
      sizeBudgetWarning([{ size: "large", min: 11, max: 100 }], "large", 50),
    ).toContain("upper end is over");
    expect(sizeBudgetWarning(ranges, "large", null)).toBeNull();
    expect(sizeBudgetWarning(ranges, "none", 50)).toBeNull();
  });
});

describe("merged size distribution helpers", () => {
  const samples = [
    { pr: 1, lines: 10, issueSize: "xs", workType: "bug" },
    { pr: 2, lines: 40, issueSize: "xs", workType: "bug" },
    { pr: 3, lines: 50, issueSize: "small", workType: "feature" },
    { pr: 4, lines: 500, issueSize: "medium", workType: "feature" },
    { pr: 5, lines: 300, issueSize: null, workType: null },
  ];

  it("groups by issue size and kind of work with a blank line before the Markdown table", () => {
    const report = summarize(samples, 100);
    expect(report.total).toBe(5);
    expect(report.groups.map((g) => [g.size, g.workType, g.count])).toEqual([
      ["xs", "bug", 2],
      ["small", "feature", 1],
      ["medium", "feature", 1],
      ["unsized", "unknown", 1],
    ]);
    expect(report.overall.over).toBe(2);
    expect(report.overall.shareOver).toBe(0.4);
    const md = formatDistribution(report);
    expect(md).toContain(
      "# Authored size of 5 merged pull requests (share over 100)\n\n| Issue size |",
    );
  });

  it("draws expected ranges from merged sizes and omits unsized samples", () => {
    expect(rangesFrom(samples)).toEqual([
      { size: "xs", min: 10, max: 40 },
      { size: "small", min: 50, max: 50 },
      { size: "medium", min: 500, max: 500 },
    ]);
    expect(formatRangesYaml([{ size: "xs", min: 1, max: 2 }])).toContain(
      "size: xs, min: 1, max: 2",
    );
  });

  it("reads custom and prefixed sizes, avoids mixing issue facets, and respects issue_link", () => {
    expect(sizeFromLabels(["area:api", "small"])).toBe("small");
    expect(sizeFromLabels(["size:tiny"])).toBe("tiny");
    expect(sizeFromLabels(["t-shirt-xl"], ["t-shirt-xl"])).toBe("t-shirt-xl");
    expect(sizeFromLabels(["area:api"])).toBeNull();
    expect(
      workTypeFrom(["bug"], null, { bug: ["bug"], feature: ["feature"] }),
    ).toBe("bug");
    expect(
      selectIssueMeta(
        ["#1", "#2"],
        new Map([
          ["#1", { size: "xs", workType: null }],
          ["#2", { size: "large", workType: "feature" }],
        ]),
      ),
    ).toEqual({ size: "large", workType: "feature", multiIssue: true });
    expect(
      selectIssueMeta(
        ["#1", "#2"],
        new Map([
          ["#1", { size: "xs", workType: null }],
          ["#2", { size: null, workType: "feature" }],
        ]),
      ),
    ).toEqual({ size: "xs", workType: null, multiIssue: true });
    expect(
      issueKeysIn("Fixes #12, closes org/repo#13. Related to #9.", {
        issueLink: "closes",
        keys: numberKeys("org/repo"),
        repository: "org/repo",
      }),
    ).toEqual(["#12", "#13"]);
    expect(
      issueKeysIn("Refs ENG-7. Mentioned ENG-9.", {
        issueLink: "refs",
        keys: teamKeys("ENG"),
      }),
    ).toEqual(["ENG-7"]);
    expect(
      issueKeysIn("Fixes #12", {
        issueLink: "none",
        keys: numberKeys(null),
      }),
    ).toEqual([]);
  });

  it("recognizes classic merge subjects and prefers them over suffix matches", () => {
    expect(parsePrSubject("Merge pull request #42 from org/feat")).toEqual({
      pr: 42,
      kind: "merge",
    });
    expect(parsePrSubject("feat: squash title (#42)")).toEqual({
      pr: 42,
      kind: "squash",
    });
    expect(
      selectPrCommits([
        { pr: 42, kind: "squash" as const, sha: "a" },
        { pr: 42, kind: "merge" as const, sha: "b" },
      ]),
    ).toEqual([{ pr: 42, kind: "merge", sha: "b" }]);
  });
});

describe("measureChangeZ and repository exclusion rules", () => {
  it("parses NUL-delimited renames with edits, brace paths, and arrow literals", () => {
    const rules = [
      { pattern: "gen/**", kind: "glob" as const, why: "declared generated" },
      { pattern: "bun.lock", kind: "basename" as const, why: "a lockfile" },
      { pattern: "vendor", kind: "vendor" as const, why: "a vendored path" },
    ];
    const numstatZ =
      [
        "5\t0\tsrc/a => b.ts",
        "4\t2\t\0vendor/lib.ts\0src/lib.ts",
        "3\t1\t\0arch/i386/Makefile\0arch/x86/Makefile",
        "7\t5\t\0src/old.ts\0gen/new.ts",
        "100\t0\tsub/bun.lock",
      ].join("\0") + "\0";
    const measured = measureChangeZ(numstatZ, rules);
    // src/a => b.ts: 5 (ordinary filename with arrow text!)
    // vendor/lib.ts -> src/lib.ts: 4 added (authored side), 2 deleted (vendor)
    // arch/i386/Makefile -> arch/x86/Makefile: 3 + 1 = 4
    // src/old.ts -> gen/new.ts: 5 deleted (authored side), 7 added (gen)
    // sub/bun.lock: 0 (lockfile)
    expect(measured.changedLines).toBe(5 + 4 + 4 + 5);
    expect(measured.uncounted.map((u) => [u.path, u.lines])).toEqual([
      ["vendor/lib.ts => src/lib.ts", 2],
      ["src/old.ts => gen/new.ts", 7],
      ["sub/bun.lock", 100],
    ]);
  });

  it("excludes every lockfile and vendored directory from conventions and conflicts tables, and validates generated entries", async () => {
    const dir = mkdtempSync(join(tmpdir(), "change-size-rules-"));
    try {
      mkdirSync(join(dir, ".config"), { recursive: true });
      writeFileSync(
        join(dir, ".config/jig.yaml"),
        [
          "resolve_conflicts:",
          "  generated:",
          '    - paths: ["no-command/**"]',
          '    - paths: ["good.ts", ""]',
          '      command: "true"',
          '    - paths: ["bad/{unclosed"]',
          '      command: "true"',
          '    - paths: ["valid/**"]',
          '      command: "true"',
          "      extra: nope",
          '    - paths: ["ok/**"]',
          '      command: "bun run gen"',
          "",
        ].join("\n"),
      );
      const git = (...args: string[]) => {
        const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
        if (r.status !== 0) throw new Error(r.stderr);
        return r.stdout.trim();
      };
      git("init", "-q");
      git("config", "user.email", "t@example.com");
      git("config", "user.name", "t");
      git("add", ".config/jig.yaml");
      git("commit", "-q", "-m", "init");
      const sha = git("rev-parse", "HEAD");
      const warnings: string[] = [];
      const rules = await readCommitUncountedRules(dir, sha, "HEAD", warnings);
      expect(warnings.length).toBeGreaterThanOrEqual(4);
      const globs = rules
        .filter((r) => r.kind === "glob")
        .map((r) => r.pattern);
      expect(globs).toEqual(["ok/**"]);

      const allLockfiles = new Set([
        ...Object.keys(LOCKFILES),
        ...LOCKFILE_NAMES,
      ]);
      for (const lf of allLockfiles) {
        const m = measureChangeZ(`10\t0\tpkg/${lf}\0`, rules);
        expect(m.changedLines).toBe(0);
      }
      for (const vd of VENDORED_DIR_NAMES) {
        const m = measureChangeZ(`10\t0\t${vd}/dep.js\0`, rules);
        expect(m.changedLines).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readCommitUncountedRules on malformed section shapes", () => {
  const catalog = (generated: string) =>
    [
      "areas:",
      "  gen:",
      '    paths: ["gen/**"]',
      "    generated:",
      generated,
      "",
    ].join("\n");
  const cases: Array<[string, string, string | null]> = [
    ["a root that is not a mapping", "- one\n- two\n", null],
    [
      "resolve_conflicts that is not a mapping",
      "resolve_conflicts: invalid\n",
      null,
    ],
    ["drive that is not a mapping", "drive: invalid\n", null],
    [
      "a drive.change_areas_catalog that is not a string",
      "drive:\n  change_areas_catalog: 3\n",
      null,
    ],
    [
      "catalog outputs that are not a list",
      "drive:\n  change_areas_catalog: areas.yaml\n",
      catalog("      - outputs: gen/out.ts"),
    ],
    [
      "a catalog generated entry without outputs",
      "drive:\n  change_areas_catalog: areas.yaml\n",
      catalog('      - source: ["src/**"]'),
    ],
  ];
  for (const [what, overlay, areas] of cases) {
    it(`warns on ${what}`, async () => {
      const dir = mkdtempSync(join(tmpdir(), "change-size-shape-"));
      try {
        mkdirSync(join(dir, ".config"), { recursive: true });
        writeFileSync(join(dir, ".config/jig.yaml"), overlay);
        if (areas !== null) writeFileSync(join(dir, "areas.yaml"), areas);
        const git = (...args: string[]) => {
          const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
          if (r.status !== 0) throw new Error(r.stderr);
          return r.stdout.trim();
        };
        git("init", "-q");
        git("config", "user.email", "t@example.com");
        git("config", "user.name", "t");
        git("add", ".");
        git("commit", "-q", "-m", "init");
        const warnings: string[] = [];
        await readCommitUncountedRules(
          dir,
          git("rev-parse", "HEAD"),
          "HEAD",
          warnings,
        );
        expect(warnings).toHaveLength(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("measureChange across a counted and an uncounted path", () => {
  const rules = [
    { pattern: "vendor", kind: "vendor" as const, why: "a vendored path" },
  ];
  it("counts the authored side of a move into or out of a vendored path", () => {
    const into = measureChange("4\t1\t{vendor => src}/lib.ts", rules);
    expect(into.changedLines).toBe(4);
    expect(into.uncounted).toEqual([
      { path: "{vendor => src}/lib.ts", lines: 1, why: "a vendored path" },
    ]);
    const out = measureChange("2\t3\tsrc/lib.ts => vendor/lib.ts", rules);
    expect(out.changedLines).toBe(3);
    expect(out.uncounted).toEqual([
      { path: "src/lib.ts => vendor/lib.ts", lines: 2, why: "a vendored path" },
    ]);
  });
});

describe("oversize reason class lookup", () => {
  it("refuses names inherited from Object.prototype", () => {
    for (const name of ["constructor", "toString", "__proto__"]) {
      const r = parseOversizeAcceptance(`${name}: one big change`, null);
      expect(r.ok).toBe(false);
      expect(parseOversizeAcceptance("one big change", name).ok).toBe(false);
    }
  });
});

describe("size-check CLI flags", () => {
  it("rejects the removed --type flag with exit 2", () => {
    expect(sizeCheckMain(["--size", "small", "--type", "bug"])).toBe(2);
  });
});
