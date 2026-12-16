/** Which of a review's statuses count as what its setting does. */
import { describe, expect, test } from "bun:test";
import { observe } from "./settings-probe-review.ts";

interface Prepared {
  report: { progressReview?: { status: string; reason?: string } };
}

/** A consumer that leaves `status` in the report of every tick. */
const leaving =
  (status: string, reason?: string) =>
  async ([prepared]: object[]): Promise<boolean> => {
    (prepared as Prepared).report.progressReview = {
      status,
      ...(reason === undefined ? {} : { reason }),
    };
    return true;
  };

describe("a tick's status", () => {
  test.each(["reviewed", "reused", "not-due"])(
    "%p is a decision of the schedule",
    async (status) => {
      expect(await observe(leaving(status), {}, "/nowhere")).toBe(
        `first tick: ${status}; 5h later: ${status}`,
      );
    },
  );

  test("of a tick that ran no review is told as such", async () => {
    expect(await observe(async () => false, {}, "/nowhere")).toBe(
      "first tick: no review; 5h later: no review",
    );
  });

  test("that is missing after a review ran is thrown", async () => {
    await expect(observe(async () => true, {}, "/nowhere")).rejects.toThrow(
      "the review ran and left no status",
    );
  });

  test.each([
    "failed-to-run",
    "failed",
    "held",
    "budget",
    "none",
    "new-status",
  ])(
    "%p says nothing of the setting, and is thrown with its reason",
    async (status) => {
      await expect(
        observe(leaving(status, "another has the lock"), {}, "/nowhere"),
      ).rejects.toThrow(`the review ended as ${status}: another has the lock`);
    },
  );
});
