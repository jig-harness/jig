/** Which of the job's answers count as what its setting does. */
import { describe, expect, test } from "bun:test";
import { observe } from "./settings-probe-schedule.ts";

describe("the scheduled job", () => {
  test("says the hour it runs at", () => {
    const job = (hour: number) => ({ schedule: { hour } });
    expect(observe(job, { hour: 7 })).toBe("daily job at hour 7");
  });

  test("that has no hour says nothing of the setting", () => {
    expect(() => observe(() => ({ schedule: {} }), { hour: 7 })).toThrow(
      "the job has no hour",
    );
    expect(() => observe(() => ({}), { hour: 7 })).toThrow(
      "the job has no hour",
    );
  });

  test("is not built from settings without an hour", () => {
    expect(() => observe(() => ({}), {})).toThrow("the settings hold no hour");
    expect(() => observe(() => ({}), null)).toThrow(
      "the settings hold no hour",
    );
  });
});
