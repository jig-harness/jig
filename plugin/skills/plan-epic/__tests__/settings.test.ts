/** The `plan_epic` section of `.config/jig.yaml`. */

import { describe, expect, it } from "bun:test";
import {
  DEFAULT_MAX_PLAN_AGE_DAYS,
  planEpicSettings,
} from "../scripts/lib/settings.ts";

describe("planEpicSettings", () => {
  it("defaults to no ops check and a plan called old after 30 days", () => {
    for (const values of [{}, { plan_epic: null }, { plan_epic: {} }])
      expect(planEpicSettings(values)).toEqual({
        opsCheckCommand: null,
        maxPlanAgeDays: 30,
      });
    expect(DEFAULT_MAX_PLAN_AGE_DAYS).toBe(30);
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
});
