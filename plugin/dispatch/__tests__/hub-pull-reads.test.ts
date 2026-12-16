/**
 * dispatch: the hub's copy of pull-request facts used by park threads
 * (`hub-park-threads.ts`), reviewer-failure recovery, plan merge proofs and
 * pickup-condition liveness (`hub-pull-reads.ts`).
 */
import { describe, expect, it } from "bun:test";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import { servedParkThreads } from "../lib/hub-park-threads.ts";
import {
  heldLinkedPullView,
  heldMergeProof,
  heldPullLiveness,
  servedCheckRuns,
  servedReviews,
} from "../lib/hub-pull-reads.ts";
import type { HubHeld } from "../lib/hub-tick.ts";

const HEAD = "a".repeat(40);
const BASE_HEAD = "b".repeat(40);
const AT = "2026-12-10T10:00:00Z";
const LATER = "2026-12-10T10:05:00Z";
const REPO = "example/repo";

const fact = (value: unknown, at = 1_000) => ({
  value,
  version: at,
  copiedAt: at,
  confirmedAt: at,
});

function pullCopy(
  number: number,
  open: boolean,
  facts: Record<string, unknown>,
  at = 1_000,
): HubHeld {
  return {
    target: `pull:${number}`,
    open,
    confirmedAt: at,
    facts: Object.fromEntries(
      Object.entries(facts).map(([name, value]) => [name, fact(value, at)]),
    ),
  };
}

describe("servedParkThreads", () => {
  const reviewComment = (
    id: number,
    extra: Record<string, unknown> = {},
  ): Record<string, unknown> => ({
    author: "alice",
    association: "MEMBER",
    body: `body ${id}`,
    createdAt: AT,
    updatedAt: AT,
    url: `https://github.com/${REPO}/pull/7#discussion_r${id}`,
    inReplyToId: null,
    ...extra,
  });

  it("reconstructs threads with bot root comments and vouched human replies in comment-id order", () => {
    const held = pullCopy(7, true, {
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_1": { resolved: false, rootCommentId: 101 },
      "reviewComment:102": reviewComment(102, {
        author: "alice",
        association: "MEMBER",
        body: "answer: proceed",
        createdAt: LATER,
        updatedAt: "2026-12-10T10:06:00Z",
        inReplyToId: 101,
      }),
      "reviewComment:101": reviewComment(101, {
        author: "reviewer[bot]",
        association: "NONE",
        body: "Please clarify",
      }),
    });
    const threads = servedParkThreads(new Map([[7, held]])).get(7);
    expect(threads?.get("PRRT_1")).toEqual({
      isResolved: false,
      comments: [
        {
          author: "reviewer[bot]",
          association: "NONE",
          at: AT,
          editedAt: null,
          url: `https://github.com/${REPO}/pull/7#discussion_r101`,
          body: "Please clarify",
        },
        {
          author: "alice",
          association: "MEMBER",
          at: LATER,
          editedAt: "2026-12-10T10:06:00Z",
          url: `https://github.com/${REPO}/pull/7#discussion_r102`,
          body: "answer: proceed",
        },
      ],
    });
  });

  it("groups replies whose original root comment was deleted using the thread's first remaining comment", () => {
    const held = pullCopy(7, true, {
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_1": { resolved: false, rootCommentId: 102 },
      "reviewComment:102": reviewComment(102, { inReplyToId: 101 }),
      "reviewComment:103": reviewComment(103, { inReplyToId: 101 }),
    });
    const thread = servedParkThreads(new Map([[7, held]]))
      .get(7)
      ?.get("PRRT_1");
    expect(thread?.comments.map((c) => c.body)).toEqual([
      "body 102",
      "body 103",
    ]);
  });

  it("serves an intact thread when another deleted-root group is incomplete", () => {
    const held = pullCopy(7, true, {
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_intact": { resolved: false, rootCommentId: 101 },
      "thread:PRRT_deleted": { resolved: false, rootCommentId: 202 },
      "reviewComment:101": reviewComment(101),
      "reviewComment:202": reviewComment(202, { inReplyToId: 201 }),
    });
    const threads = servedParkThreads(new Map([[7, held]])).get(7);
    expect(threads?.get("PRRT_intact")?.comments.map((c) => c.body)).toEqual([
      "body 101",
    ]);
    expect(threads?.get("PRRT_deleted")?.comments.map((c) => c.body)).toEqual([
      "body 202",
    ]);
  });

  it("omits a thread holding a non-bot comment whose association in the hub's copy is untrusted", () => {
    const held = pullCopy(7, true, {
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_trusted": { resolved: false, rootCommentId: 101 },
      "thread:PRRT_untrusted": { resolved: false, rootCommentId: 201 },
      "thread:PRRT_none": { resolved: false, rootCommentId: 301 },
      "reviewComment:101": reviewComment(101, { association: "OWNER" }),
      "reviewComment:201": reviewComment(201, { association: "MEMBER" }),
      "reviewComment:202": reviewComment(202, {
        author: "private-member",
        association: "CONTRIBUTOR",
        inReplyToId: 201,
      }),
      "reviewComment:301": reviewComment(301, {
        author: "someone",
        association: "NONE",
      }),
    });
    const threads = servedParkThreads(new Map([[7, held]])).get(7);
    expect(threads?.has("PRRT_trusted")).toBe(true);
    expect(threads?.has("PRRT_untrusted")).toBe(false);
    expect(threads?.has("PRRT_none")).toBe(false);
  });

  it("omits threads with missing root comments and skips incomplete or unheld pull copies", () => {
    const malformed: Array<[number, string]> = [];
    const missingRoot = pullCopy(7, true, {
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_1": { resolved: false, rootCommentId: 101 },
      "thread:PRRT_old": { resolved: false },
    });
    expect(
      servedParkThreads(new Map([[7, missingRoot]]), (pr, reason) =>
        malformed.push([pr, reason]),
      ).get(7),
    ).toBeUndefined();
    expect(malformed).toEqual([
      [7, "thread rootCommentId missing from held review comments"],
    ]);

    const unheldMalformed: Array<[number, string]> = [];
    const unheld = pullCopy(8, true, {
      reviewCommentsHeld: false,
      threadInventory: "inv",
      "thread:PRRT_1": { resolved: false, rootCommentId: 101 },
      "reviewComment:101": reviewComment(101),
    });
    expect(
      servedParkThreads(new Map([[8, unheld]]), (pr, reason) =>
        unheldMalformed.push([pr, reason]),
      ).get(8),
    ).toBeUndefined();
    expect(unheldMalformed).toEqual([]);

    const incomplete = pullCopy(9, true, {
      [PULL_READ_INCOMPLETE]: "fact cap",
      reviewCommentsHeld: true,
      threadInventory: "inv",
      "thread:PRRT_1": { resolved: false, rootCommentId: 101 },
      "reviewComment:101": reviewComment(101),
    });
    expect(
      servedParkThreads(new Map([[9, incomplete]])).get(9),
    ).toBeUndefined();
  });
});

describe("servedCheckRuns and servedReviews", () => {
  it("extracts check runs on the pull's head and submitted reviews, skipping incomplete copies", () => {
    const held = pullCopy(7, true, {
      head: HEAD,
      "check:10": {
        name: "CodeRabbit",
        status: "completed",
        conclusion: "success",
        head: HEAD,
        url: "https://ci.example/10",
        suite: "1",
        app: "coderabbitai",
        title: "Review completed",
        summary: null,
        summaryGaveUp: false,
        startedAt: AT,
        completedAt: LATER,
      },
      "review:20": {
        state: "commented",
        author: "coderabbitai[bot]",
        commit: HEAD,
        submittedAt: LATER,
        body: "Actionable comments posted: 0",
      },
      "review:21": {
        state: "commented",
        author: "human-reviewer",
        commit: null,
        submittedAt: LATER,
        body: null,
      },
    });
    const incomplete = pullCopy(8, true, {
      [PULL_READ_INCOMPLETE]: "fact cap",
      head: HEAD,
    });
    const malformed: Array<[number, string]> = [];
    const checks = servedCheckRuns(
      new Map([
        [7, held],
        [8, incomplete],
      ]),
      (pr, reason) => malformed.push([pr, reason]),
    );
    expect(checks.get(7)).toEqual({
      head: HEAD,
      runs: [
        {
          id: 10,
          name: "CodeRabbit",
          status: "completed",
          conclusion: "success",
          app: "coderabbitai",
          title: "Review completed",
          started: AT,
          completed: LATER,
          suiteId: 1,
        },
      ],
    });
    expect(checks.has(8)).toBe(false);

    const reviews = servedReviews(
      new Map([
        [7, held],
        [8, incomplete],
      ]),
      (pr, reason) => malformed.push([pr, reason]),
    );
    expect(reviews.get(7)).toEqual([
      {
        id: 20,
        user: { login: "coderabbitai[bot]" },
        state: "COMMENTED",
        commit_id: HEAD,
        submitted_at: LATER,
        body: "Actionable comments posted: 0",
      },
      {
        id: 21,
        user: { login: "human-reviewer" },
        state: "COMMENTED",
        commit_id: null,
        submitted_at: LATER,
        body: "",
      },
    ]);
    expect(reviews.has(8)).toBe(false);
    expect(malformed).toEqual([]);
  });
});

describe("heldMergeProof, heldLinkedPullView, and heldPullLiveness", () => {
  const merged = pullCopy(5, false, {
    state: "closed",
    merged: true,
    mergedAt: AT,
    head: HEAD,
    baseRef: "main",
    baseHead: BASE_HEAD,
    url: `https://github.com/${REPO}/pull/5`,
    body: "Closes #1",
    files: {
      head: HEAD,
      baseRef: "main",
      baseHead: BASE_HEAD,
      names: ["src/a.ts", "src/b.ts"],
      complete: true,
    },
  });

  it("extracts a complete merge proof and rejects open, unmerged, or incomplete listings", () => {
    expect(heldMergeProof(merged)).toEqual({
      mergedAt: AT,
      base: "main",
      files: ["src/a.ts", "src/b.ts"],
    });
    expect(
      heldMergeProof(
        pullCopy(5, false, {
          ...Object.fromEntries(
            Object.entries(merged.facts).map(([k, v]) => [k, v.value]),
          ),
          files: {
            head: HEAD,
            baseRef: "main",
            baseHead: BASE_HEAD,
            names: [],
            complete: false,
          },
        }),
      ),
    ).toBeNull();
    expect(
      heldMergeProof(
        pullCopy(5, true, {
          state: "open",
          merged: false,
          head: HEAD,
          baseRef: "main",
          baseHead: BASE_HEAD,
        }),
      ),
    ).toBeNull();
  });

  it("extracts a linked pull view for open, merged, and closed pull requests", () => {
    expect(heldLinkedPullView(merged, REPO)).toEqual({
      number: 5,
      url: `https://github.com/${REPO}/pull/5`,
      state: "MERGED",
      baseRefName: "main",
      body: "Closes #1",
    });
    const closed = pullCopy(6, false, {
      state: "closed",
      merged: false,
      baseRef: "main",
      url: `https://github.com/${REPO}/pull/6`,
      body: null,
    });
    expect(heldLinkedPullView(closed, REPO)).toEqual({
      number: 6,
      url: `https://github.com/${REPO}/pull/6`,
      state: "CLOSED",
      baseRefName: "main",
      body: "",
    });
    expect(heldLinkedPullView(merged, "other/repo")).toBeNull();
  });

  it("extracts pickup-condition liveness and rejects inconsistent state", () => {
    expect(heldPullLiveness(merged)).toBe("cleared");
    expect(
      heldPullLiveness(pullCopy(7, true, { state: "open", merged: false })),
    ).toBe("open");
    expect(
      heldPullLiveness(pullCopy(8, false, { state: "closed", merged: false })),
    ).toBe("closed-unmerged");
    expect(
      heldPullLiveness(pullCopy(9, true, { state: "closed", merged: true })),
    ).toBeNull();
  });
});
