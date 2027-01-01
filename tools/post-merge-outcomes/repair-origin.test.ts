import { expect, it } from "bun:test";
import {
  checkRepairOrigin,
  parseRepairOrigin,
  type RepairOriginResult,
} from "../../plugin/shared/repair-origin.ts";
import { parseLandingRepairOrigin } from "./repair-origin.ts";

function outcome(result: RepairOriginResult): string {
  if (!result.ok) return result.problem.code;
  const { origin } = result;
  return origin.kind === "change"
    ? origin.change + " (" + origin.evidence + ")"
    : origin.kind;
}

const examples = [
  [
    "pull request number",
    "Repair-Origin: #123 (base probe)",
    "#123 (base probe)",
  ],
  ["commit ID", "Repair-Origin: 0123456 (bisect)", "0123456 (bisect)"],
  ["no introducing change", "Repair-Origin: none", "none"],
  ["undetermined origin", "Repair-Origin: unknown", "unknown"],
  [
    "folded evidence",
    "Repair-Origin: #123 (base\n  probe)",
    "#123 (base probe)",
  ],
  [
    "separate co-author block",
    "Repair-Origin: unknown\n\nCo-authored-by: Tester <test@example.com>",
    "unknown",
  ],
  ["duplicate", "Repair-Origin: none\nRepair-Origin: unknown", "multiple"],
  ["missing evidence", "Repair-Origin: #123", "malformed"],
  ["prose", "We did not find an origin.", "missing"],
  [
    "landed history accepts a full pull request link",
    "Repair-Origin: https://github.com/example/project/pull/123 (base probe)",
    "malformed",
    "https://github.com/example/project/pull/123 (base probe)",
  ],
  [
    "landed history excludes a fenced example",
    "```text\n\nRepair-Origin: none\n\n```",
    "none",
    "missing",
  ],
  [
    "landed history does not open a backtick fence with a backtick in its info",
    "```te`xt\n\nRepair-Origin: unknown",
    "unknown",
  ],
  [
    "a tilde fence can contain a backtick in its info",
    "~~~te`xt\n\nRepair-Origin: none\n\n~~~\n\nRepair-Origin: unknown",
    "multiple",
    "unknown",
  ],
] as const;

for (const [name, body, planning, landed = planning] of examples) {
  it(name, () => {
    const message = `fix: example\n\n${body}`;
    expect(outcome(parseRepairOrigin(message))).toBe(planning);
    expect(checkRepairOrigin([message]).stated).toBe(
      !["missing", "malformed", "multiple"].includes(planning),
    );
    expect(outcome(parseLandingRepairOrigin(message).statement)).toBe(landed);
  });
}
