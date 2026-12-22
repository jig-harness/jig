/**
 * A reviewer's check that says it gave up on the head: which titles and
 * summaries read as one, and how the drive's stop records it for the
 * dispatcher.
 */
import { describe, expect, it } from "bun:test";
import { reviewerFailureOf } from "../../../packages/harness/src/skills/drive-pr/lib/driver/round-status.ts";
import {
  type CheckRun,
  checkRunOf,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/commit-observations.ts";
import {
  incompleteReviewReason,
  reviewerGaveUp,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/review-object.ts";
import { DRIVE_EXIT } from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";

const HEAD = "a".repeat(40);

function run(fields: Partial<CheckRun>): CheckRun {
  return {
    name: "AI review",
    status: "completed",
    conclusion: "neutral",
    app: "example-review",
    title: "No findings",
    id: 1,
    started: "2026-12-01T10:00:00Z",
    ...fields,
  };
}

describe("reviewerGaveUp", () => {
  it.each([
    ["a title that says it will not retry", { title: "Will not retry" }],
    [
      "a failure title over a summary that says it will not retry",
      {
        title: "Review did not complete",
        summary:
          "The reviewer failed 3 attempt(s) (retry budget 3) and will not retry automatically.",
      },
    ],
    [
      "a failure title over a summary naming a permanent failure",
      { title: "Review failed", summary: "permanent_failure: past budget" },
    ],
    [
      "a failure title over a summary whose retries are exhausted",
      { title: "Review error", summary: "Retries exhausted." },
    ],
    [
      "a failure title over a summary that says it won't retry",
      { title: "Review incomplete", summary: "It won't retry this head." },
    ],
  ])("reads %s as giving up", (_, fields) => {
    expect(reviewerGaveUp(run(fields))).toBe(true);
  });

  it.each([
    [
      "a review's own summary that quotes the words",
      {
        title: "No findings",
        summary:
          "This change makes the drive stop when a check will not retry.",
      },
    ],
    [
      "a neutral title that names no error under a summary that quotes the words",
      {
        title: "No error found",
        summary:
          "This change makes the drive stop when a check will not retry.",
      },
    ],
    [
      "a failure title over a summary that may retry",
      {
        title: "Review did not complete",
        summary: "It will retry on the next poll.",
      },
    ],
    [
      "a run still in progress",
      { status: "in_progress", title: "Will not retry" },
    ],
    ["no summary", { title: "Review did not complete" }],
  ])("does not read %s as giving up", (_, fields) => {
    expect(reviewerGaveUp(run(fields))).toBe(false);
  });

  it("reads a gave-up sentence past the summary bound as giving up", () => {
    const parsed = checkRunOf({
      name: "AI review",
      status: "completed",
      conclusion: "neutral",
      app: { slug: "example-review" },
      output: {
        title: "Review failed",
        summary: `${"x".repeat(3000)} It will not retry automatically.`,
      },
    });
    expect(parsed.summary?.length).toBeLessThanOrEqual(2000);
    expect(reviewerGaveUp(parsed)).toBe(true);
  });
});

describe("incompleteReviewReason", () => {
  it("reads a title that starts the incomplete wording as incomplete", () => {
    expect(
      incompleteReviewReason(
        run({ title: "Review did not complete (timeout)" }),
        HEAD,
        "example-review",
      ),
    ).toContain("there is no review of this head");
  });

  it("reads a neutral run that gave up as incomplete, whatever its title, and names the way on", () => {
    const reason = incompleteReviewReason(
      run({ title: "Review failed", summary: "It will not retry." }),
      HEAD,
      "example-review",
    );
    expect(reason).toContain("will not retry");
    expect(reason).toContain("re-run its check");
  });

  it("leaves a clean neutral run and a failed conclusion to the other rules", () => {
    expect(incompleteReviewReason(run({}), HEAD, "example-review")).toBeNull();
    expect(
      incompleteReviewReason(
        run({ conclusion: "failure", title: "Review did not complete" }),
        HEAD,
        "example-review",
      ),
    ).toBeNull();
  });
});

describe("reviewerFailureOf", () => {
  const status = (reviewer: Record<string, unknown>) => ({
    state: "REVIEWER_FAILED",
    head: { api: HEAD },
    reviewer: { app: "example-review", conclusion: "neutral", ...reviewer },
  });

  it("records the head, the app and that the reviewer gave up", () => {
    expect(
      reviewerFailureOf(DRIVE_EXIT.REVIEWER_FAILED, status({ gaveUp: true })),
    ).toEqual({
      reviewerHead: HEAD,
      reviewerApp: "example-review",
      reviewerGaveUp: true,
    });
  });

  it("leaves the gave-up mark out when the check did not say so", () => {
    expect(
      reviewerFailureOf(DRIVE_EXIT.REVIEWER_FAILED, status({ gaveUp: false })),
    ).toEqual({ reviewerHead: HEAD, reviewerApp: "example-review" });
  });

  it("records nothing for a failed conclusion or another exit", () => {
    expect(
      reviewerFailureOf(
        DRIVE_EXIT.REVIEWER_FAILED,
        status({ conclusion: "failure", gaveUp: true }),
      ),
    ).toBeNull();
    expect(
      reviewerFailureOf(DRIVE_EXIT.REVIEW_SKIPPED, status({ gaveUp: true })),
    ).toBeNull();
  });
});

describe("the station's literal reviewer exits", () => {
  it("match the drive's registry", () => {
    expect(DRIVE_EXIT.REVIEWER_FAILED).toBe(7);
    expect(DRIVE_EXIT.REVIEW_SKIPPED).toBe(22);
  });
});
