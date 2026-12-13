/**
 * drive-pr suite: headless repair and backlog-verification passes route
 * through drive-pr task admission before applying compact task instructions.
 */
import { describe, expect, it } from "bun:test";
import { parseMs } from "../../../shared/time.ts";
import {
  PASS_ROLE_OPENING,
  PASS_VENDORS,
  passCommand,
  repairPassPrompt,
  skillPrompt,
  withPassDeadline,
  withRepairPassPrompt,
} from "../scripts/lib/pass-command.ts";

describe("repair pass prompt routing", () => {
  for (const vendor of PASS_VENDORS) {
    it(`${vendor}: ci-repair routes through drive-pr before loading repair guidance`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "ci-repair",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "ci-repair", 42));
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `),
      ).toBe(true);
      expect(prompt).toContain(`${PASS_ROLE_OPENING}42,`);
      expect(prompt).toContain("CONVERGED");
      expect(prompt).toContain('finish-round.ts" --bots-only');
      expect(prompt).toContain("round-report.ts");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: ci-repair retains configured guidance for the admitted task`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "ci-repair",
        pr: 42,
        repairSkill: "ci-support",
      });
      const prompt = rewritten.at(-1) as string;
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `),
      ).toBe(true);
      expect(prompt).toContain("DRIVE_PR_ROUND_REPAIR_SKILL");
    });

    it(`${vendor}: conflict-resolve routes through drive-pr and preserves merge entry`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "conflict-resolve",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "conflict-resolve", 42));
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `),
      ).toBe(true);
      expect(prompt).toContain("DRIVE_PR_ROUND_TASK_DETAIL");
      expect(prompt).toContain(`${PASS_ROLE_OPENING}42,`);
      expect(prompt).toContain("PR_CONFLICTING");
      expect(prompt).toContain("base-sync.ts");
      expect(prompt).toContain('finish-round.ts" --bots-only');
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: backlog-verify routes through drive-pr for task admission`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "backlog-verify",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "backlog-verify", 42));
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `),
      ).toBe(true);
      expect(prompt).toContain("--no-count --backlog-verify");
      expect(prompt).toContain("answer-summary-finding.ts");
      expect(prompt).toContain("round-report.ts");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: ci-diagnose routes to /jig:fix-ci with diagnosis receipt instructions`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "ci-diagnose",
        pr: 42,
      });
      const prompt = rewritten.at(-1) as string;
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:drive-pr")} `),
      ).toBe(true);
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
