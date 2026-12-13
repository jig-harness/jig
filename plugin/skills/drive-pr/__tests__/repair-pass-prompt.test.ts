/**
 * drive-pr suite: headless repair and backlog-verification passes route
 * directly to compact task prompts (or /jig:fix-ci / /jig:resolve-conflicts
 * plus a compact pass footer) instead of loading the full review-round
 * drive-pr/SKILL.md monolith solely to branch at section 0.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseMs } from "../../../shared/time.ts";
import { runRepairPass } from "../scripts/lib/driver/repair.ts";
import { driverRuntime } from "../scripts/lib/driver/runtime.ts";
import {
  PASS_ROLE_OPENING,
  PASS_VENDORS,
  passCommand,
  repairPassPrompt,
  skillPrompt,
  withPassDeadline,
  withRepairPassPrompt,
} from "../scripts/lib/pass-command.ts";

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function recordingPass(
  pr = 7,
  botsOnly = true,
): { argv: string[]; out: string } {
  const out = join(
    mkdtempSync(join(tmpdir(), "repair-pass-prompt-")),
    "argv.json",
  );
  scratch.push(dirname(out));
  const mode = botsOnly ? " --bots-only" : "";
  return {
    argv: [
      process.execPath,
      "-e",
      `require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv))`,
      `/jig:drive-pr${mode} ${pr} ${PASS_ROLE_OPENING}${pr}, review round role.`,
    ],
    out,
  };
}

function receivedPrompt(out: string): string {
  const argv = JSON.parse(readFileSync(out, "utf8")) as string[];
  const prompt = argv.find((word) => word.includes(PASS_ROLE_OPENING));
  expect(prompt).toBeDefined();
  return prompt as string;
}

describe("repair pass prompt routing", () => {
  for (const vendor of PASS_VENDORS) {
    it(`${vendor}: ci-repair routes to /jig:fix-ci and never loads drive-pr/SKILL.md`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "ci-repair",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "ci-repair", 42));
      expect(prompt.startsWith(`${skillPrompt(vendor, "/jig:fix-ci")} `)).toBe(
        true,
      );
      expect(prompt).not.toContain("/jig:drive-pr");
      expect(prompt).not.toContain("jig:drive-pr");
      expect(prompt).not.toContain("drive-pr/SKILL.md");
      expect(prompt).toContain(`${PASS_ROLE_OPENING}42,`);
      expect(prompt).toContain("CONVERGED");
      expect(prompt).toContain("finish-round.ts --bots-only");
      expect(prompt).toContain("round-report.ts");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: ci-repair honors configured ci.repair_skill`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "ci-repair",
        pr: 42,
        repairSkill: "ci-support",
      });
      const prompt = rewritten.at(-1) as string;
      expect(prompt.startsWith(`${skillPrompt(vendor, "/ci-support")} `)).toBe(
        true,
      );
      expect(prompt).not.toContain("/jig:fix-ci");
      expect(prompt).not.toContain("/jig:drive-pr");
    });

    it(`${vendor}: conflict-resolve routes to /jig:resolve-conflicts and never loads drive-pr/SKILL.md`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "conflict-resolve",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "conflict-resolve", 42));
      expect(
        prompt.startsWith(`${skillPrompt(vendor, "/jig:resolve-conflicts")} `),
      ).toBe(true);
      expect(prompt).not.toContain("/jig:drive-pr");
      expect(prompt).not.toContain("jig:drive-pr");
      expect(prompt).not.toContain("drive-pr/SKILL.md");
      expect(prompt).toContain(`${PASS_ROLE_OPENING}42,`);
      expect(prompt).toContain("PR_CONFLICTING");
      expect(prompt).toContain("base-sync.ts");
      expect(prompt).toContain("finish-round.ts --bots-only");
      expect(prompt).not.toContain("\n");
    });

    it(`${vendor}: backlog-verify routes to a compact prompt without invoking any skill`, () => {
      const base = passCommand(vendor, 42);
      const rewritten = withRepairPassPrompt(base, {
        task: "backlog-verify",
        pr: 42,
      });
      expect(rewritten.slice(0, -1)).toEqual(base.slice(0, -1));
      const prompt = rewritten.at(-1) as string;
      expect(prompt).toBe(repairPassPrompt(vendor, "backlog-verify", 42));
      expect(prompt.startsWith(`${PASS_ROLE_OPENING}42,`)).toBe(true);
      expect(prompt).not.toContain("/jig:");
      expect(prompt).not.toContain("drive-pr/SKILL.md");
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
      expect(prompt.startsWith(`${skillPrompt(vendor, "/jig:fix-ci")} `)).toBe(
        true,
      );
      expect(prompt).not.toContain("/jig:drive-pr");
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
});

describe("runRepairPass spawns compact prompts end to end", () => {
  for (const [task, detail, expectedToken] of [
    ["ci-repair", "gates", "/jig:fix-ci"],
    ["conflict-resolve", "main", "/jig:resolve-conflicts"],
    [
      "backlog-verify",
      "0123456789abcdef0123456789abcdef01234567",
      "--no-count --backlog-verify",
    ],
  ] as const) {
    it(`${task}: spawns the rewritten prompt without /jig:drive-pr`, async () => {
      const pass = recordingPass(7);
      const round = driverRuntime.passRound;
      driverRuntime.passRound = 2;
      try {
        const dispatch = await runRepairPass(
          pass.argv,
          [],
          task,
          detail,
          async () => "clear",
          task === "backlog-verify" ? { backlogKeys: ["k1"] } : {},
          600,
        );
        expect(dispatch.dispatched).toBe(true);
      } finally {
        driverRuntime.passRound = round;
      }
      const prompt = receivedPrompt(pass.out);
      const lines = prompt.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(expectedToken);
      expect(lines[0]).not.toContain("/jig:drive-pr");
      expect(lines[0]).not.toContain("drive-pr/SKILL.md");
      expect(lines[1]).toContain("600 seconds");
    });
  }
});
