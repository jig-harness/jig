import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { formatTextReport, runStudy, type StudyReport } from "./report.ts";
import { SCENARIO_NAMES, SCENARIOS } from "./scenarios.ts";

const CLI = resolve(import.meta.dir, "study.ts");
const EXAMPLE_EVIDENCE = resolve(import.meta.dir, "examples/evidence.json");
const EXAMPLE_PROTOCOL = resolve(import.meta.dir, "examples/protocol.json");

function runCli(args: string[]) {
  return Bun.spawnSync([process.execPath, CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

describe("review-finding-cost scenarios and controls (AC-5)", () => {
  test("every built-in scenario runs cleanly, keeps controls separate, and hits its expected decision outcome", () => {
    const expectedOutcomes: Record<string, StudyReport["decision"]["outcome"]> =
      {
        "proof-gap-savings": "justify-wider-trial",
        "severe-loss": "leave-unchanged",
        "zero-confirmations": "withhold",
        "incomplete-evidence": "withhold",
        "complex-lifecycle": "withhold",
      };

    for (const name of SCENARIO_NAMES) {
      const spec = SCENARIOS[name];
      const expected = expectedOutcomes[name];
      if (spec === undefined || expected === undefined) {
        throw new Error(`missing scenario or expected outcome for ${name}`);
      }
      const report = runStudy(spec.build(), DEFAULT_PROTOCOL, {
        kind: "demonstration",
        label: name,
      });
      expect(report.decision.outcome).toBe(expected);
      for (const ctrl of report.decision.controls) {
        expect(ctrl.passed).toBe(true);
      }
      const text = formatTextReport(report);
      expect(text).toContain("DEMONSTRATION ON SYNTHETIC DATA");
      expect(text).toContain("Observed Costs & Effort");
      expect(text).toContain("Simulated Advisory Alternative Replay");
      expect(text).toContain("Positive & Negative Controls");
      expect(text).toContain("Conditions Justifying a Wider Trial");
    }
  });

  test("withholds judgement if a positive control fails (corrupted control check)", () => {
    const spec = SCENARIOS["proof-gap-savings"];
    if (spec === undefined) throw new Error("missing proof-gap-savings");
    const dataset = spec.build();
    const posChange = dataset.changes.find(
      (c) => c.sample === "control-positive",
    );
    const firstFinding = posChange?.findings[0];
    if (firstFinding === undefined) {
      throw new Error("missing positive control finding");
    }
    // Corrupt the positive control by marking its well-evidenced critical defect as having a proof gap.
    firstFinding.proofGap = true;

    const report = runStudy(dataset, DEFAULT_PROTOCOL, {
      kind: "demonstration",
      label: "broken-positive-control",
    });
    const posResult = report.decision.controls.find(
      (c) => c.sample === "control-positive",
    );
    expect(posResult?.passed).toBe(false);
    expect(report.decision.outcome).toBe("withhold");
  });
});

describe("review-finding-cost CLI and reproducible local example", () => {
  test("reproduces the full report from bounded local example files in text and JSON modes", () => {
    const textRun = runCli([
      "--evidence",
      EXAMPLE_EVIDENCE,
      "--evidence-kind",
      "synthetic",
      "--protocol",
      EXAMPLE_PROTOCOL,
    ]);
    expectSpawnExit(textRun, 0, "example text run");
    const stdout = textRun.stdout.toString();
    expect(stdout).toContain("DEMONSTRATION ON SYNTHETIC DATA");
    expect(stdout).toContain("reraises merged: 1");
    expect(stdout).toContain("moved anchors: 1");
    expect(stdout).toContain("repeated evidence deduplicated: 1");
    expect(stdout).toContain("shared fixes: 1");
    expect(stdout).toContain("withhold");
    expect(stdout).toContain("[PASS] CTRL-POS-1");
    expect(stdout).toContain("[PASS] CTRL-NEG-1");

    const jsonRun = runCli([
      "--evidence",
      EXAMPLE_EVIDENCE,
      "--evidence-kind",
      "synthetic",
      "--protocol",
      EXAMPLE_PROTOCOL,
      "--json",
    ]);
    expectSpawnExit(jsonRun, 0, "example json run");
    const parsed = JSON.parse(jsonRun.stdout.toString()) as StudyReport;
    expect(parsed.source.kind).toBe("demonstration");
    expect(parsed.trace.ordinaryChanges).toBe(4);
    expect(parsed.trace.controlChanges).toBe(2);
    expect(parsed.ordinary.metrics.confirmedFindings).toBe(4);
    expect(parsed.ordinary.metrics.verifiedSevereFindings).toBe(3);
    expect(parsed.ordinary.metrics.falseAlarms).toBe(4);
    expect(parsed.ordinary.metrics.disputedClaims).toBe(1);
    expect(
      parsed.ordinary.advisoryReplay.simulatedEffects.validFindingsLost,
    ).toBe(0);
    expect(parsed.decision.outcome).toBe("withhold");
  });

  test("runs --scenario zero-confirmations cleanly and exits 2 on invalid arguments", () => {
    const zeroRun = runCli(["--scenario", "zero-confirmations", "--json"]);
    expectSpawnExit(zeroRun, 0, "zero-confirmations scenario");
    const parsed = JSON.parse(zeroRun.stdout.toString()) as StudyReport;
    expect(
      parsed.ordinary.metrics.overallCostPerConfirmed.reviewerSpendUsd.status,
    ).toBe("zero-confirmations");
    expect(
      parsed.ordinary.metrics.overallCostPerConfirmed.reviewerSpendUsd
        .costPerConfirmed,
    ).toBeNull();

    const badRun = runCli(["--scenario", "does-not-exist"]);
    expectSpawnExit(badRun, 2, "unknown scenario exits 2");

    const bothRun = runCli([
      "--evidence",
      EXAMPLE_EVIDENCE,
      "--scenario",
      "proof-gap-savings",
    ]);
    expectSpawnExit(bothRun, 2, "both evidence and scenario exits 2");
  });
});
