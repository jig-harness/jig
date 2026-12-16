/** Which of the steward stage's answers count as what its setting does. */
import { describe, expect, test } from "bun:test";
import { observe } from "./settings-probe-steward.ts";

interface Observation {
  opened: { report: { steward?: { status: string } } };
}

/** A stage that leaves `status`, or nothing. */
const leaving =
  (status?: string) =>
  async (_state: object, observation: object): Promise<void> => {
    if (status === undefined) return;
    (observation as Observation).opened.report.steward = { status };
  };

const observed = (enabled: boolean, status?: string) =>
  observe(leaving(status), { enabled }, "/nowhere");

describe("the steward stage", () => {
  test("that looked at its records says so", async () => {
    expect(await observed(true, "previous records checked")).toBe(
      "steward stage: previous records checked",
    );
  });

  test("does nothing while the setting is off, or its section is not there", async () => {
    expect(await observed(false)).toBe("steward stage: does nothing");
    expect(await observe(leaving(), null, "/nowhere")).toBe(
      "steward stage: does nothing",
    );
  });

  test("that is on and leaves nothing gave no answer", async () => {
    await expect(observed(true)).rejects.toThrow(
      "the steward stage is on and gave no answer",
    );
  });

  test.each(["failed", "new status"])(
    "that ends as %p says nothing of the setting",
    async (status) => {
      await expect(observed(true, status)).rejects.toThrow(
        `the steward stage ended as ${status}`,
      );
    },
  );
});
