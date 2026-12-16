/**
 * End-to-end CLI tests for `tools/pre-pr-simplification/study.ts`: built-in
 * demonstrations, replay of checked-in local examples, opaque packet/view
 * modes, and failing-check exits (invalid lens, malformed JSONL, bad options).
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";

const SCRIPT = resolve(import.meta.dir, "study.ts");
const EXAMPLES = resolve(import.meta.dir, "examples");

function run(...args: string[]) {
  const result = Bun.spawnSync(["bun", SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ...result,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

describe("study.ts CLI", () => {
  it("runs all three built-in demonstrations and prints their disclaimer", () => {
    for (const [name, expectedOutcome] of [
      ["trial-warranted", "warrant-broader-trial"],
      ["lost-guarantee", "leave-ordinary-review-alone"],
      ["withheld", "withhold-judgement"],
    ] as const) {
      const res = run("--scenario", name);
      expectSpawnExit(res, 0, `scenario ${name}`);
      expect(res.out).toContain(
        "demonstration on synthetic cases, not an observation",
      );
      expect(res.out).toContain(`Outcome     ${expectedOutcome}`);
    }
  });

  it("replays the checked-in local examples end to end in text and JSON", () => {
    const args = [
      "--cases",
      join(EXAMPLES, "cases.jsonl"),
      "--findings",
      join(EXAMPLES, "findings.jsonl"),
      "--explanations",
      join(EXAMPLES, "explanations.jsonl"),
      "--verdicts",
      join(EXAMPLES, "verdicts.jsonl"),
      "--attempts",
      join(EXAMPLES, "attempts.jsonl"),
      "--limits",
      join(EXAMPLES, "limits.json"),
    ];
    const textRes = run(...args, "--kind", "demonstration");
    expectSpawnExit(textRes, 0, "replay examples text");
    expect(textRes.out).toContain(
      "demonstration on synthetic cases, not an observation",
    );
    expect(textRes.out).toContain("LENS-001@1");
    expect(textRes.out).toContain("Model proxies");
    expect(textRes.out).toContain("Measured human comprehension");
    expect(textRes.out).toContain("Outcome     warrant-broader-trial");

    const jsonRes = run(...args, "--kind", "demonstration", "--json");
    expectSpawnExit(jsonRes, 0, "replay examples json");
    const parsed = JSON.parse(jsonRes.out) as {
      graded: { outcome: string; ordinaryComplete: number };
    };
    expect(parsed.graded.outcome).toBe("warrant-broader-trial");
    expect(parsed.graded.ordinaryComplete).toBe(3);
  });

  it("prints whitelisted reader packets, lens views, and unlabeled grading packets with no leaked labels", () => {
    const casesPath = join(EXAMPLES, "cases.jsonl");
    const packetsRes = run("--cases", casesPath, "--reader-packets");
    expectSpawnExit(packetsRes, 0, "reader-packets");
    expect(packetsRes.out).not.toContain(
      "Added completed.json so the worker can list finished jobs",
    );
    expect(packetsRes.out).not.toContain("Semantic review:");
    expect(packetsRes.out).not.toContain("redundant-state");
    expect(packetsRes.out).not.toContain("necessary-complexity");
    expect(packetsRes.out).not.toContain("case-01");
    expect(packetsRes.out).toContain('"excluded"');

    const viewsRes = run("--cases", casesPath, "--lens-views");
    expectSpawnExit(viewsRes, 0, "lens-views");
    expect(viewsRes.out).toContain("LENS-001@1");
    expect(viewsRes.out).not.toContain("redundant-state");

    const gradeRes = run(
      "--cases",
      casesPath,
      "--findings",
      join(EXAMPLES, "findings.jsonl"),
      "--explanations",
      join(EXAMPLES, "explanations.jsonl"),
      "--grading-packet",
    );
    expectSpawnExit(gradeRes, 0, "grading-packet");
    expect(gradeRes.out).not.toContain('"arm"');
    expect(gradeRes.out).not.toContain('"readerKind"');
    expect(gradeRes.out).not.toContain("redundant-state");
    expect(gradeRes.out).not.toContain("case-01");
  });

  it("exits 2 on malformed lens files, unknown scenarios, missing arguments and malformed JSONL", () => {
    const dir = mkdtempSync(join(tmpdir(), "pre-pr-simp-"));
    try {
      const badLens = join(dir, "bad-lens.md");
      writeFileSync(badLens, "---\nid: not-a-lens\n---\nNo sections here.\n");
      const badJsonl = join(dir, "bad.jsonl");
      writeFileSync(badJsonl, "{not-json}\n");

      const lensFail = run(
        "--cases",
        join(EXAMPLES, "cases.jsonl"),
        "--lens",
        badLens,
        "--lens-views",
      );
      expectSpawnExit(lensFail, 2, "invalid lens");
      expect(lensFail.err).toContain("invalid review lens");

      const badScenario = run("--scenario", "nonexistent");
      expectSpawnExit(badScenario, 2, "unknown scenario");

      const badJson = run("--cases", badJsonl, "--reader-packets");
      expectSpawnExit(badJson, 2, "malformed jsonl");
      expect(badJson.err).toContain("not valid JSON");

      const badKind = run("--kind", "invalid");
      expectSpawnExit(badKind, 2, "invalid report kind");
      expect(badKind.err).toContain(
        "--kind must be observation or demonstration",
      );

      const missingArgs = run("--cases", join(EXAMPLES, "cases.jsonl"));
      expectSpawnExit(missingArgs, 2, "missing required files");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
