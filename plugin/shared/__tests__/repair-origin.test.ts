/**
 * The Repair-Origin trailer: each of the three values parses from history
 * alone, a malformed value and two statements in one change fail, and a
 * revert, a CI repair and an item pickup each carry the statement.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  checkRepairOrigin,
  parseRepairOrigin,
  REPAIR_ORIGIN_VALUES,
} from "../repair-origin.ts";

describe("parseRepairOrigin", () => {
  it("parses each of the three values", () => {
    expect(parseRepairOrigin("fix: x\n\nRepair-Origin: none")).toEqual({
      ok: true,
      origin: { kind: "none" },
    });
    expect(parseRepairOrigin("fix: x\n\nRepair-Origin: unknown")).toEqual({
      ok: true,
      origin: { kind: "unknown" },
    });
    expect(parseRepairOrigin("fix: x\n\nRepair-Origin: #123 (bisect)")).toEqual(
      {
        ok: true,
        origin: { kind: "change", change: "#123", evidence: "bisect" },
      },
    );
    expect(
      parseRepairOrigin(
        "fix: x\n\nRepair-Origin: 0123456789abcdef0123456789abcdef01234567 (blamed lines)",
      ),
    ).toEqual({
      ok: true,
      origin: {
        kind: "change",
        change: "0123456789abcdef0123456789abcdef01234567",
        evidence: "blamed lines",
      },
    });
  });

  it("matches the key in any case and unfolds a continuation", () => {
    const result = parseRepairOrigin(
      "fix: x\n\nrepair-origin: #7\n  (base probe)",
    );
    expect(result).toEqual({
      ok: true,
      origin: { kind: "change", change: "#7", evidence: "base probe" },
    });
  });

  it("fails on a malformed value", () => {
    for (const value of [
      "someday",
      "#123",
      "#123 ()",
      "abc (bisect)",
      "main (bisect)",
      "#0 (bisect)",
      "None",
    ]) {
      const result = parseRepairOrigin(`fix: x\n\nRepair-Origin: ${value}`);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problem.code).toBe("malformed");
    }
  });

  it("fails on two statements in one change", () => {
    const result = parseRepairOrigin(
      "fix: x\n\nRepair-Origin: none\nRepair-Origin: unknown",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem.code).toBe("multiple");
  });

  it("reads no prose line as a trailer", () => {
    const result = parseRepairOrigin(
      "fix: x\n\nthe text Repair-Origin: unknown quoted in prose",
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.problem.code).toBe("missing");
  });
});

describe("checkRepairOrigin", () => {
  it("reports a repair with no statement, naming the three values", () => {
    const report = checkRepairOrigin(["fix: x", "refactor: y"]);
    expect(report.stated).toBe(false);
    expect(report.problems).toEqual([]);
    expect(REPAIR_ORIGIN_VALUES.join(" ")).toContain("a change");
    expect(REPAIR_ORIGIN_VALUES.join(" ")).toContain("none");
    expect(REPAIR_ORIGIN_VALUES.join(" ")).toContain("unknown");
  });

  it("accepts unknown", () => {
    expect(checkRepairOrigin(["fix: x\n\nRepair-Origin: unknown"])).toEqual({
      stated: true,
      problems: [],
      unknown: true,
    });
  });

  it("keeps a malformed statement as a problem", () => {
    const report = checkRepairOrigin([
      "fix: x\n\nRepair-Origin: someday",
      "fix: y\n\nRepair-Origin: none",
    ]);
    expect(report.stated).toBe(true);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.code).toBe("malformed");
  });

  it("reports repeated statements across commits in one change", () => {
    const report = checkRepairOrigin([
      "fix: x\n\nRepair-Origin: none",
      "fix: y\n\nRepair-Origin: #42 (bisect)",
    ]);
    expect(report.stated).toBe(true);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.code).toBe("multiple");
    expect(report.problems[0]?.message).toContain("2 commits");
  });

  it("reports identical repeated statements across commits in one change", () => {
    const report = checkRepairOrigin([
      "fix: x\n\nRepair-Origin: none",
      "fix: y\n\nRepair-Origin: none",
    ]);
    expect(report.stated).toBe(true);
    expect(report.problems).toHaveLength(1);
    expect(report.problems[0]?.code).toBe("multiple");
  });
});

describe("from history alone", () => {
  let repo: string;

  const git = (args: string[]): string => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    expectSpawnExit(
      { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
      0,
      `git ${args[0]}`,
    );
    return r.stdout;
  };

  const commit = (message: string): void => {
    writeFileSync(join(repo, "file.txt"), `${message}\n`);
    git(["add", "file.txt"]);
    git(["commit", "-q", "-m", message]);
  };

  const history = (): string[] =>
    git(["log", "--format=%B%x00"])
      .split("\0")
      .map((m) => m.trim())
      .filter((m) => m !== "");

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "repair-origin-"));
    git(["init", "-q"]);
    git(["config", "user.name", "t"]);
    git(["config", "user.email", "t@example.test"]);
  });

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it("parses a repair from the item pickup, the CI repair and a revert", () => {
    commit("fix: repair from the item pickup\n\nRepair-Origin: none");
    commit("fix: repair from CI\n\nRepair-Origin: #42 (base probe)");
    commit(
      'Revert "feat: change"\n\nThis reverts commit 1111111.\n\nRepair-Origin: 1111111 (reverted change)',
    );
    const messages = history();
    expect(messages).toHaveLength(3);
    for (const message of messages) {
      expect(parseRepairOrigin(message).ok).toBe(true);
      expect(checkRepairOrigin([message])).toEqual({
        stated: true,
        problems: [],
        unknown: false,
      });
    }
  });

  it("parses a squash merge's statement ahead of the forge's co-author block", () => {
    const squash = (bodies: string[]): string =>
      [
        "fix: repair it (#9)",
        ...bodies,
        "---------",
        "Co-authored-by: a <a@example.test>",
      ].join("\n\n");
    commit(
      squash(["* fix: repair it", "Repair-Origin: #7 (bisect)", "* test: x"]),
    );
    commit(
      squash([
        "* fix: one",
        "Repair-Origin: none",
        "* fix: two",
        "Repair-Origin: unknown",
      ]),
    );
    const [twice, once] = history().map((m) => parseRepairOrigin(m));
    expect(once).toEqual({
      ok: true,
      origin: { kind: "change", change: "#7", evidence: "bisect" },
    });
    expect(twice?.ok === false && twice.problem.code).toBe("multiple");
  });

  it("fails a malformed value and two statements in one change read from git log", () => {
    commit("fix: malformed\n\nRepair-Origin: someday");
    commit("fix: twice\n\nRepair-Origin: none\nRepair-Origin: unknown");
    const parsed = history().map((m) => parseRepairOrigin(m));
    expect(parsed.map((p) => (p.ok ? "ok" : p.problem.code))).toEqual([
      "multiple",
      "malformed",
    ]);
  });
});
