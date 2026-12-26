/** The `plan_epic` section of `.config/jig.yaml`. */

import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MAX_PLAN_AGE_DAYS,
  DEFAULT_SCOPE,
  planEpicSettings,
} from "../../../../packages/harness/src/skills/plan-epic/lib/settings.ts";

describe("planEpicSettings", () => {
  it("defaults to no ops check and a plan called old after 30 days", () => {
    for (const values of [{}, { plan_epic: null }, { plan_epic: {} }])
      expect(planEpicSettings(values)).toEqual({
        opsCheckCommand: null,
        maxPlanAgeDays: 30,
        scope: DEFAULT_SCOPE,
        sizeBudget: null,
        sizeRanges: [],
      });
    expect(DEFAULT_MAX_PLAN_AGE_DAYS).toBe(30);
  });

  it("reads the size budget and ranges without a plan_epic section", () => {
    const pull_requests = {
      size_budget: 600,
      size_ranges: [{ size: "l", min: 301, max: 700 }],
    };
    for (const values of [
      { pull_requests },
      { pull_requests, plan_epic: null },
    ])
      expect(planEpicSettings(values)).toMatchObject({
        sizeBudget: 600,
        sizeRanges: [{ size: "l", min: 301, max: 700 }],
      });
  });

  it("splits a command line into words without a shell", () => {
    expect(
      planEpicSettings({
        plan_epic: {
          ops_check_command:
            "bun scripts/ops-check.ts --env 'prod east' $HOME | cat",
        },
      }).opsCheckCommand,
    ).toEqual([
      "bun",
      "scripts/ops-check.ts",
      "--env",
      "prod east",
      "$HOME",
      "|",
      "cat",
    ]);
  });

  it("takes a list of words as it is", () => {
    expect(
      planEpicSettings({
        plan_epic: { ops_check_command: ["bun", "a b.ts"] },
      }).opsCheckCommand,
    ).toEqual(["bun", "a b.ts"]);
  });

  it("refuses a command that is not a command line or a list of words, or names no program", () => {
    for (const bad of [7, true, { run: "x" }, [1, 2], [], "", "   "])
      expect(() =>
        planEpicSettings({ plan_epic: { ops_check_command: bad } }),
      ).toThrow(/ops_check_command/);
    expect(() =>
      planEpicSettings({ plan_epic: { ops_check_command: "bun 'unclosed" } }),
    ).toThrow(/unclosed/);
  });

  it("reads the plan age threshold, and refuses one that is not a non-negative number", () => {
    expect(
      planEpicSettings({ plan_epic: { max_plan_age_days: 7 } }).maxPlanAgeDays,
    ).toBe(7);
    expect(
      planEpicSettings({ plan_epic: { max_plan_age_days: 0 } }).maxPlanAgeDays,
    ).toBe(0);
    for (const bad of [-1, "30", Number.NaN, Number.POSITIVE_INFINITY, false])
      expect(() =>
        planEpicSettings({ plan_epic: { max_plan_age_days: bad } }),
      ).toThrow(/max_plan_age_days/);
  });

  it("refuses a section that is not a mapping and a setting it does not know", () => {
    expect(() => planEpicSettings({ plan_epic: ["x"] })).toThrow(
      /plan_epic must be a mapping/,
    );
    expect(() => planEpicSettings({ plan_epic: "x" })).toThrow(/mapping/);
    expect(() => planEpicSettings({ plan_epic: { ops_check: "x" } })).toThrow(
      /plan_epic\.ops_check is not a setting/,
    );
  });

  it("defaults the scope rule to the full practice", () => {
    expect(DEFAULT_SCOPE).toEqual({
      candidates: "propose",
      destination: "follow_up_epic",
      signs: "both",
      followUpType: "chosen",
    });
    expect(planEpicSettings({ plan_epic: { scope: {} } }).scope).toEqual(
      DEFAULT_SCOPE,
    );
  });

  it("reads every plan_epic.scope value of the set", () => {
    const scope = (values: Record<string, unknown>) =>
      planEpicSettings({ plan_epic: { scope: values } }).scope;
    expect(scope({ candidates: "report" }).candidates).toBe("report");
    expect(scope({ destination: "backlog" }).destination).toBe("backlog");
    for (const signs of [
      "both",
      "priority_rule",
      "outside_work",
      "none",
    ] as const)
      expect(scope({ signs }).signs).toBe(signs);
    expect(scope({ follow_up_type: "chosen" }).followUpType).toBe("chosen");
    expect(
      scope({ follow_up_type: { Feature: "Chore", Bug: "Task" } }).followUpType,
    ).toEqual({ Feature: "Chore", Bug: "Task" });
  });

  it("refuses every plan_epic.scope value outside its set, naming the field", () => {
    const bad: Array<[string, unknown]> = [
      ["candidates", "move"],
      ["candidates", true],
      ["destination", "elsewhere"],
      ["destination", 3],
      ["signs", "all"],
      ["signs", ["both"]],
      ["follow_up_type", "same"],
      ["follow_up_type", { Feature: "" }],
      ["follow_up_type", { Feature: 4 }],
      ["follow_up_type", ["Chore"]],
    ];
    for (const [field, value] of bad)
      expect(() =>
        planEpicSettings({ plan_epic: { scope: { [field]: value } } }),
      ).toThrow(new RegExp(`plan_epic\\.scope\\.${field}`));
  });

  it("refuses an unknown scope key, a scope that is not a mapping and any switch for approval", () => {
    expect(() => planEpicSettings({ plan_epic: { scope: "x" } })).toThrow(
      /plan_epic\.scope must be a mapping/,
    );
    for (const key of ["approval", "require_approval", "auto_move"])
      expect(() =>
        planEpicSettings({ plan_epic: { scope: { [key]: false } } }),
      ).toThrow(new RegExp(`plan_epic\\.scope\\.${key} is not a setting`));
  });
});
