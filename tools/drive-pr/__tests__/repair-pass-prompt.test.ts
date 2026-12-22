/**
 * drive-pr suite: headless repair and backlog-verification passes route
 * through drive-pr task admission before applying compact task instructions.
 */
import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../plugin/shared/time.ts";
import {
  PASS_ROLE_OPENING,
  PASS_VENDORS,
  passCommand,
  repairPassPrompt,
  skillPrompt,
  withPassDeadline,
  withRepairPassPrompt,
} from "../../../packages/harness/src/skills/drive-pr/lib/pass-command.ts";

function rewrittenPrompt(
  vendor: (typeof PASS_VENDORS)[number],
  task: "ci-repair" | "ci-diagnose" | "conflict-resolve" | "backlog-verify",
  options: { repairSkill?: string } = {},
): { prompt: string } {
  const base = passCommand(vendor, 42);
  const rewritten = withRepairPassPrompt(base, { task, pr: 42, ...options });
  expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
  const prompt = rewritten.at(-1) as string;
  expect(prompt).toBe(repairPassPrompt(vendor, task, 42, options));
  expect(prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `)).toBe(
    true,
  );
  expect(prompt).toContain(`${PASS_ROLE_OPENING}42,`);
  expect(prompt).not.toContain("\n");
  return { prompt };
}

describe("repair pass prompt routing", () => {
  for (const vendor of PASS_VENDORS) {
    it(`${vendor}: ci-repair routes through drive-pr before loading repair guidance`, () => {
      const { prompt } = rewrittenPrompt(vendor, "ci-repair");
      expect(prompt).toContain("CONVERGED");
      expect(prompt).toContain("finish-round.ts --bots-only");
      expect(prompt).toContain("round-report.ts");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: ci-repair retains configured guidance for the admitted task`, () => {
      const { prompt } = rewrittenPrompt(vendor, "ci-repair", {
        repairSkill: "ci-support",
      });
      expect(prompt).toContain("DRIVE_PR_ROUND_REPAIR_SKILL");
    });

    it(`${vendor}: conflict-resolve routes through drive-pr and preserves merge entry`, () => {
      const { prompt } = rewrittenPrompt(vendor, "conflict-resolve");
      expect(prompt).toContain("DRIVE_PR_ROUND_TASK_DETAIL");
      expect(prompt).toContain("PR_CONFLICTING");
      expect(prompt).toContain("base-sync.ts --json");
      expect(prompt).toContain("even on a clean tree");
      expect(prompt).toContain("exit 0 with action merged");
      expect(prompt).toContain("action none");
      expect(prompt).toContain("fetch-failed");
      expect(prompt).toContain("exit 9 start resolve-conflicts Step 1");
      expect(prompt).toContain("finish-round.ts --bots-only");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: backlog-verify routes through drive-pr for task admission`, () => {
      const { prompt } = rewrittenPrompt(vendor, "backlog-verify");
      expect(prompt).toContain("--no-count --backlog-verify");
      expect(prompt).toContain("answer-summary-finding.ts");
      expect(prompt).toContain("round-report.ts");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: ci-diagnose routes to /jig:fix-ci with diagnosis receipt instructions`, () => {
      const { prompt } = rewrittenPrompt(vendor, "ci-diagnose");
      expect(prompt).toContain("DRIVE_PR_CI_DIAGNOSIS_REPORT");
      expect(prompt).toContain("round-gate.md");
      expect(prompt).not.toContain("\n");
    });
  }

  it("preserves non-bots-only mode and stays compatible with withPassDeadline", () => {
    const base = [
      "claude",
      "-p",
      `/jig:drive-pr 7 ${PASS_ROLE_OPENING}7, review round.`,
    ];
    const rewritten = withRepairPassPrompt(base, {
      task: "ci-repair",
      pr: 7,
    });
    const prompt = rewritten.at(-1) as string;
    expect(prompt).not.toContain("--bots-only");
    expect(prompt).toContain("finish-round.ts");
    const withDeadline = withPassDeadline(
      rewritten,
      1800,
      parseMs("2026-12-12T18:00:00.000Z"),
    );
    expect((withDeadline.at(-1) as string).split("\n")).toHaveLength(2);
  });

  it("leaves a custom operator command without PASS_ROLE_OPENING unchanged", () => {
    const custom = ["my-wrapper", "--pr", "7"];
    expect(withRepairPassPrompt(custom, { task: "ci-repair", pr: 7 })).toEqual(
      custom,
    );
  });

  it("leaves an unknown wrapper carrying the pass marker intact", () => {
    const custom = [
      "operator-wrapper",
      `${PASS_ROLE_OPENING}7, keep this instruction.`,
    ];
    expect(withRepairPassPrompt(custom, { task: "ci-repair", pr: 7 })).toEqual(
      custom,
    );
  });
});
