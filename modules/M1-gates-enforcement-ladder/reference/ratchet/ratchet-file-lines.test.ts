import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { measure, parseJsonc, type RatchetConfig } from "./ratchet.ts";
import { expectApproved, repo } from "./ratchet-test-support.ts";

const counter = {
  name: "source-size",
  format: "file-lines" as const,
  limit: 3,
  files: "\\.(ts|tsx)$",
  exclude: "(^|/)(vendor|generated)/",
};
const wiring = { counters: [counter], configs: [] };
const lines = (n: number) => "export {};\n".repeat(n);
function check(r: ReturnType<typeof repo>, expected: number): string {
  const result = r.ratchet();
  expectSpawnExit(
    { exitCode: result.code, stdout: result.out, stderr: "" },
    expected,
  );
  return result.out;
}

describe("source file line ratchet", () => {
  test("counts excess physical lines per file under one rule, excluding prose and declared paths", () => {
    const r = repo(
      {
        "one.ts": lines(5),
        "two.tsx": lines(4).trimEnd(),
        "empty.ts": "",
        "boundary.ts": lines(3),
        "crlf.ts": "x\r\n".repeat(3),
        "notes.md": lines(20),
        "vendor/large.ts": lines(20),
        "generated/large.ts": lines(20),
      },
      wiring,
    );
    // The newline terminating a line does not create another physical line.
    const counts = measure(r.dir, [counter]).get(counter.name)?.ratcheted;
    expect(
      [...(counts ?? [])].map(([rule, files]) => [rule, [...files]]),
    ).toEqual([
      [
        "excess-lines",
        [
          ["one.ts", 2],
          ["two.tsx", 1],
        ],
      ],
    ]);
  });

  test("an unchanged oversized file passes, growth above the limit fails with its path", () => {
    const r = repo({ "large.ts": lines(5) }, wiring);
    check(r, 0);
    r.write("large.ts", lines(6));
    expect(check(r, 1)).toContain("large.ts (2 → 3)");
  });

  test("crossing the threshold adds excess even if the oversized-file count stays the same", () => {
    const r = repo({ "one.ts": lines(5), "two.ts": lines(3) }, wiring);
    r.write("two.ts", lines(4));
    expect(check(r, 1)).toContain("excess-lines: 2 → 3");
  });

  test("new untracked source is checked and staged source is counted once", () => {
    const r = repo({ "one.ts": lines(1) }, wiring);
    r.write("new.ts", lines(5));
    expect(check(r, 1)).toContain("new.ts (0 → 2)");
    r.commit("add oversized source");
    const counts = measure(r.dir, [counter]).get(counter.name)?.ratcheted;
    expect(counts?.get("excess-lines")?.get("new.ts")).toBe(2);
  });

  test("a file name with a leading space is measured under its own name", () => {
    // Sorted first in the listing, where trimming the whole NUL-delimited
    // output would alter the name.
    const r = repo({ " huge.ts": lines(5), "one.ts": lines(1) }, wiring);
    r.write(" huge.ts", lines(6));
    expect(check(r, 1)).toContain(" huge.ts (2 → 3)");
  });

  test("removing exclusions tightens the counter", () => {
    const r = repo({ "vendor/large.ts": lines(5) }, wiring);
    r.write(
      "ratchet.json",
      JSON.stringify({
        ...wiring,
        counters: [{ ...counter, exclude: undefined }],
      }),
    );
    check(r, 0);
  });

  test("splitting an oversized file removes its excess", () => {
    const r = repo({ "large.ts": lines(6) }, wiring);
    r.write("large.ts", lines(3));
    r.write("other.ts", lines(3));
    r.commit("split source");
    expect(check(r, 0)).not.toContain("promote to error");
  });

  test("raising the limit, narrowing scope, adding an exclusion or removing the counter fails at zero", () => {
    for (const changed of [
      { ...counter, limit: 4 },
      { ...counter, files: "^one\\.ts$" },
      { ...counter, exclude: "large" },
      null,
    ]) {
      const r = repo({ "one.ts": lines(1) }, wiring);
      r.write(
        "ratchet.json",
        JSON.stringify({ ...wiring, counters: changed ? [changed] : [] }),
      );
      expect(check(r, 1)).toContain("ratchet wiring: counter source-size");
    }
  });

  test("lowering the limit tightens the rule without requiring a waiver", () => {
    const r = repo({ "large.ts": lines(5) }, wiring);
    r.write(
      "ratchet.json",
      JSON.stringify({ ...wiring, counters: [{ ...counter, limit: 2 }] }),
    );
    check(r, 0);
  });

  test("dropping per-file comparison from the wiring fails without a trailer", () => {
    const perFile = { ...counter, per: "file" as const };
    const r = repo(
      { "large.ts": lines(5) },
      { counters: [perFile], configs: [] },
    );
    r.write(
      "ratchet.json",
      JSON.stringify({
        counters: [{ ...perFile, per: undefined }],
        configs: [],
      }),
    );
    r.commit("compare totals");
    const out = check(r, 1);
    expect(out).toContain("ratchet wiring: counter source-size");
    expectApproved(r, out);
  });

  test("a scope that matches no file is a configuration error, not a clean tree", () => {
    for (const changed of [
      { files: "\\.tss$" },
      { exclude: "\\.ts$" },
      { exclude: "" },
    ]) {
      const r = repo({ "one.ts": lines(5) }, wiring);
      r.write(
        "ratchet.json",
        JSON.stringify({ ...wiring, counters: [{ ...counter, ...changed }] }),
      );
      expect(check(r, 2)).toContain("source-size: no file matches files");
    }
  });

  test("a merge base with no file in scope yet measures zero excess", () => {
    for (const baseWiring of [wiring, { ...wiring, counters: [] }]) {
      const small = repo({ "notes.md": lines(1) }, baseWiring);
      small.write("ratchet.json", JSON.stringify(wiring));
      small.write("first.ts", lines(2));
      check(small, 0);
      const large = repo({ "notes.md": lines(1) }, baseWiring);
      large.write("ratchet.json", JSON.stringify(wiring));
      large.write("first.ts", lines(5));
      expect(check(large, 1)).toContain("first.ts (0 → 2)");
    }
  });

  test("an invalid threshold or scope is a configuration error", () => {
    for (const changed of [
      { limit: 0 },
      { limit: 1.5 },
      { files: "[" },
      { exclude: "[" },
    ]) {
      const r = repo({ "one.ts": lines(1) }, wiring);
      r.write(
        "ratchet.json",
        JSON.stringify({ ...wiring, counters: [{ ...counter, ...changed }] }),
      );
      check(r, 2);
    }
  });

  test("Jig's skill-body-size ratchet counter fails when a SKILL.md grows past its threshold", () => {
    const configPath = resolve(
      import.meta.dir,
      "../../../../tools/quality/ratchet.jsonc",
    );
    const config = parseJsonc(
      readFileSync(configPath, "utf8"),
    ) as RatchetConfig;
    const skillCounter = config.counters.find(
      (c) => c.name === "skill-body-size",
    );
    expect(skillCounter).toBeDefined();
    expect(skillCounter?.format).toBe("file-lines");
    if (skillCounter?.format !== "file-lines") return;
    const skillWiring = { counters: [skillCounter], configs: [] };
    const r = repo(
      {
        "plugin/skills/sample/SKILL.md": "line\n".repeat(skillCounter.limit),
        "plugin/skills/sample/references/detail.md": "line\n".repeat(
          skillCounter.limit + 200,
        ),
      },
      skillWiring,
    );
    check(r, 0);
    r.write(
      "plugin/skills/sample/SKILL.md",
      "line\n".repeat(skillCounter.limit + 5),
    );
    expect(check(r, 1)).toContain("plugin/skills/sample/SKILL.md (0 → 5)");
  });

  test("Jig's skill-body-size counter compares each skill independently", () => {
    const config = parseJsonc(
      readFileSync(
        resolve(import.meta.dir, "../../../../tools/quality/ratchet.jsonc"),
        "utf8",
      ),
    ) as RatchetConfig;
    const counter = config.counters.find((c) => c.name === "skill-body-size");
    if (counter?.format !== "file-lines")
      throw new Error("skill-body-size must be file-lines");
    const r = repo(
      {
        "plugin/skills/one/SKILL.md": "line\n".repeat(counter.limit + 4),
        "plugin/skills/two/SKILL.md": "line\n".repeat(counter.limit + 4),
      },
      { counters: [counter], configs: [] },
    );
    r.write("plugin/skills/one/SKILL.md", "line\n".repeat(counter.limit + 5));
    r.write("plugin/skills/two/SKILL.md", "line\n".repeat(counter.limit + 3));
    expect(check(r, 1)).toContain("plugin/skills/one/SKILL.md (4 → 5)");
  });
});
