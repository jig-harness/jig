// Scope: the Merge pane names the failed checks a merge waits for and what
// Jig could not read on GitHub.
import { expect, test } from "bun:test";
import type { MergeControl } from "@jig/protocol/contract";
import { status } from "../merge-actions.ts";

function waiting(more: Partial<MergeControl>): MergeControl {
  return {
    workId: "pull:github.com:1001:9",
    repoId: "sample/widgets",
    prNumber: 9,
    evidenceRevision: 3,
    button: "none",
    whenReady: "unavailable",
    waitsFor: [],
    ...more,
  } as MergeControl;
}

test("the pane names each failed check", () => {
  expect(
    status(
      waiting({ waitsFor: ["check-failed"], failedChecks: ["gates", "lint"] }),
    ),
  ).toEqual([
    "Waiting",
    "Waiting for a failed check to be fixed. Failed checks: gates, lint.",
  ]);
});

test("an older Hub that names no check keeps the short sentence", () => {
  expect(status(waiting({ waitsFor: ["check-failed"] }))).toEqual([
    "Waiting",
    "Waiting for a failed check to be fixed.",
  ]);
});

test("the pane says what Jig could not read", () => {
  expect(
    status(
      waiting({
        waitsFor: ["evidence"],
        unread: ["checks", "policy", "branch-rules"],
      }),
    ),
  ).toEqual([
    "Waiting",
    "Waiting for fresh facts from GitHub. Jig could not read the checks, the merge settings on the base branch and which branch rule on GitHub holds it back.",
  ]);
});

test("the pane names each finding that waits for an answer", () => {
  expect(
    status(
      waiting({
        waitsFor: ["findings"],
        openFindings: ["high at src/a.ts:12", "blocker at src/b.ts"],
      }),
    ),
  ).toEqual([
    "Waiting",
    "Waiting for the reviewer’s severe findings to be answered. Open findings: high at src/a.ts:12, blocker at src/b.ts.",
  ]);
  expect(
    status(waiting({ waitsFor: ["evidence"], unread: ["findings"] }))[1],
  ).toBe(
    "Waiting for fresh facts from GitHub. Jig could not read the findings in the reviewer’s summary.",
  );
});

test("one unread fact reads as one", () => {
  expect(
    status(waiting({ waitsFor: ["evidence"], unread: ["threads"] }))[1],
  ).toBe(
    "Waiting for fresh facts from GitHub. Jig could not read the review threads.",
  );
});

test("a switched-on merge names them too", () => {
  const [heading, text] = status(
    waiting({
      waitsFor: ["check-failed", "evidence"],
      failedChecks: ["gates"],
      unread: ["mergeability"],
      wish: {
        requestId: "request-9",
        mode: "when-ready",
        stage: "waiting",
        askedBy: "octo",
        askedAtMs: 1,
        endsAtMs: Date.UTC(2026, 11, 24, 12),
        headSha: "a".repeat(40),
      },
    }),
  );
  expect(heading).toBe("Auto-merge on");
  expect(text).toEndWith(
    "Waiting for a failed check to be fixed, fresh facts from GitHub. Failed checks: gates. Jig could not read whether GitHub can merge it.",
  );
});

test("a pane that cannot offer a merge still names them", () => {
  expect(
    status(
      waiting({
        waitsFor: ["check-failed", "hold"],
        unavailable: "held",
        failedChecks: ["gates"],
      }),
    ),
  ).toEqual([
    "On hold",
    "A person must lift the hold before this can merge. Failed checks: gates.",
  ]);
});

test("the comparison reads as a complete, trusted one", () => {
  expect(
    status(waiting({ waitsFor: ["evidence"], unread: ["comparison"] }))[1],
  ).toBe(
    "Waiting for fresh facts from GitHub. Jig could not read a complete, trusted comparison with the base branch.",
  );
});

test("an ended switch names the failed checks that ended it", () => {
  expect(
    status(
      waiting({
        waitsFor: ["check-failed"],
        failedChecks: ["gates"],
        wish: {
          requestId: "request-9",
          mode: "when-ready",
          stage: "ended",
          endReason: "check-failed",
          askedBy: "octo",
          askedAtMs: 1,
          endsAtMs: 2,
          headSha: "a".repeat(40),
        },
      }),
    ),
  ).toEqual([
    "Switch ended",
    "Nothing merged. A required check failed. Failing now: gates.",
  ]);
});

test("an ended switch says nothing of what the current read could not see", () => {
  expect(
    status(
      waiting({
        waitsFor: ["evidence", "check-failed"],
        unread: ["checks"],
        failedChecks: ["gates"],
        wish: {
          requestId: "request-9",
          mode: "when-ready",
          stage: "ended",
          endReason: "conflict",
          askedBy: "octo",
          askedAtMs: 1,
          endsAtMs: 2,
          headSha: "a".repeat(40),
        },
      }),
    ),
  ).toEqual([
    "Switch ended",
    "Nothing merged. This pull request has a merge conflict.",
  ]);
});
