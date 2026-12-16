/**
 * drive-pr suite: a waiting evaluation read from the hub's copy of its pull
 * request (`lib/status/hub-copy.ts`): which families the copy serves, in the
 * forge's shapes, which it does not and why, and when the whole evaluation
 * goes to the forge instead.
 */
import { describe, expect, test } from "bun:test";
import { ACTIVE_INTERVAL_MS } from "../../../hub/core/world-refresh.ts";
import type { HubHeld } from "../../../hub/host/held.ts";
import type { PassReadCode } from "../../../hub/host/pass-read.ts";
import { failed, ok, type Outcome } from "../../../shared/outcome.ts";
import {
  HubCopy,
  hubCopy,
  HubReads,
  PASS_BOUND_MS,
  READ_MS,
  READ_REST_MS,
  servedStop,
} from "../scripts/lib/status/hub-copy.ts";
import { HubWait } from "../scripts/lib/status/hub-wait.ts";
import {
  reviewerGaveUp,
  reviewsBy,
} from "../scripts/lib/status/review-object.ts";
import { reviewerStickyIn } from "../scripts/lib/status/reviewer-sticky.ts";

const HEAD = "a".repeat(40);
const PREV = "b".repeat(40);
const BASE = "c".repeat(40);
const AT = 1_765_000_000_000;
const REPOSITORY = "example-org/example-repo";
const STICKY = "<!-- ai-code-review -->";
const stamp = (sha: string) =>
  `${STICKY}\nReviewed.\n<!-- ai-reviewed-sha: ${sha} -->`;

/** A copy of pull request 999 holding `facts`, each confirmed by one read. */
function held(facts: Record<string, unknown>): HubHeld {
  return {
    target: "pull:999",
    open: true,
    confirmedAt: AT,
    active: true,
    facts: Object.fromEntries(
      Object.entries(facts).map(([name, value]) => [
        name,
        { value, confirmedAt: AT, copiedAt: AT },
      ]),
    ),
  };
}

const run = (fields: Record<string, unknown>) => ({
  name: "AI review (shadow)",
  status: "completed",
  conclusion: "neutral",
  head: HEAD,
  url: "https://ci.example/1",
  suite: "7",
  app: "example-review",
  title: "Review completed",
  summary: null,
  summaryGaveUp: false,
  startedAt: "2026-12-09T10:00:00Z",
  completedAt: "2026-12-09T10:05:00Z",
  ...fields,
});

/** A copy the hub read whole: every family held at `HEAD`. */
function whole(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: "open",
    merged: false,
    draft: true,
    head: HEAD,
    headRef: "feature/work",
    baseHead: BASE,
    baseRef: "develop",
    mergeable: true,
    mergeStateStatus: "blocked",
    mergeableHead: HEAD,
    mergeableBase: BASE,
    pullReadIncomplete: false,
    commentsHeld: true,
    // An earlier attempt of the reviewer's run in its suite, and the run.
    "check:100": run({ status: "completed", conclusion: "cancelled" }),
    "check:101": run({
      status: "in_progress",
      conclusion: null,
      title: null,
      completedAt: null,
    }),
    "check:102": run({ name: "tests", app: "github-actions", suite: "8" }),
    // A run on the head before the last push, which the head's listing leaves out.
    "check:50": run({ head: PREV }),
    "status:ci/build": {
      state: "error",
      head: HEAD,
      url: "https://ci.example/build/4",
      description: "The build of this commit was aborted",
    },
    "status:lint": {
      state: "success",
      head: PREV,
      url: null,
      description: null,
    },
    "review:9": {
      state: "commented",
      author: "coderabbitai[bot]",
      commit: PREV,
      submittedAt: "2026-12-09T09:00:00Z",
      body: "Actionable comments posted: 1",
    },
    "comment:5": {
      author: "example-review[bot]",
      association: "NONE",
      body: stamp(PREV),
      createdAt: "2026-12-09T09:00:00Z",
      updatedAt: "2026-12-09T09:01:00Z",
      url: "https://github.com/example-org/example-repo/pull/999#issuecomment-5",
    },
    ...extra,
  };
}

const copyOf = (facts: Record<string, unknown>) =>
  new HubCopy(REPOSITORY, "999", held(facts));

/** `facts` with `name`'s value lacking `field`, as a copy written before it kept that field holds it. */
function without(
  facts: Record<string, unknown>,
  name: string,
  field: string,
): Record<string, unknown> {
  const { [field]: _dropped, ...rest } = facts[name] as Record<string, unknown>;
  return { ...facts, [name]: rest };
}

describe("a copy the hub read whole", () => {
  test("serves the header, the head's latest check runs, its statuses, the reviews and the comments in the forge's shapes", () => {
    const copy = copyOf(whole());
    expect(copy.pullSnapshot()).toEqual({
      ok: true,
      snapshot: {
        state: "OPEN",
        isDraft: true,
        headRefOid: HEAD,
        headRefName: "feature/work",
        baseRefOid: BASE,
        baseRefName: "develop",
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
      },
    });
    expect(copy.checkRuns("Example-Org", "example-repo", HEAD)).toEqual([
      {
        name: "AI review (shadow)",
        status: "in_progress",
        conclusion: null,
        app: "example-review",
        title: "",
        id: 101,
        started: "2026-12-09T10:00:00Z",
        completed: null,
        suiteId: 7,
      },
      {
        name: "tests",
        status: "completed",
        conclusion: "neutral",
        app: "github-actions",
        title: "Review completed",
        id: 102,
        started: "2026-12-09T10:00:00Z",
        completed: "2026-12-09T10:05:00Z",
        suiteId: 8,
      },
    ]);
    expect(copy.statuses("example-org", "example-repo", HEAD)).toEqual([
      {
        context: "ci/build",
        state: "error",
        description: "The build of this commit was aborted",
        targetUrl: "https://ci.example/build/4",
      },
    ]);
    expect(copy.reviews("example-org", "example-repo", "999")).toEqual([
      {
        id: 9,
        user: { login: "coderabbitai[bot]" },
        state: "COMMENTED",
        commit_id: PREV,
        submitted_at: "2026-12-09T09:00:00Z",
        body: "Actionable comments posted: 1",
      },
    ]);
    expect(copy.comments("example-org", "example-repo", "999")).toEqual([
      {
        id: 5,
        user: { login: "example-review[bot]" },
        author_association: "NONE",
        created_at: "2026-12-09T09:00:00Z",
        updated_at: "2026-12-09T09:01:00Z",
        html_url:
          "https://github.com/example-org/example-repo/pull/999#issuecomment-5",
        body: stamp(PREV),
      },
    ]);
    expect(Object.fromEntries(copy.families())).toEqual({
      pull: "served",
      checks: "served",
      statuses: "served",
      reviews: "served",
      comments: "served",
    });
  });

  test("a merged or closed pull request reads as the forge's state", () => {
    expect(
      copyOf(whole({ state: "closed", merged: true })).snapshot?.state,
    ).toBe("MERGED");
    expect(copyOf(whole({ state: "closed" })).snapshot?.state).toBe("CLOSED");
  });

  test("carries a check run's summary and its gave-up signal, which the reviewer gates read", () => {
    const copy = copyOf(
      whole({
        "check:101": run({
          status: "completed",
          conclusion: "neutral",
          title: "Review failed",
          summary: "It will not retry automatically.",
          summaryGaveUp: true,
        }),
      }),
    );
    const run101 = copy
      .checkRuns("example-org", "example-repo", HEAD)
      ?.find((check) => check.id === 101);
    expect(run101).toMatchObject({
      title: "Review failed",
      summary: "It will not retry automatically.",
      summaryGaveUp: true,
    });
    expect(reviewerGaveUp(run101 ?? null)).toBe(true);
  });
});

describe("a family the copy does not hold whole", () => {
  test("is not served, and says why", () => {
    const cases: Array<
      [string, Record<string, unknown>, (copy: HubCopy) => unknown, string]
    > = [
      [
        "another commit's checks",
        whole(),
        (copy) => copy.checkRuns("example-org", "example-repo", PREV),
        "other-target",
      ],
      [
        "another repository's statuses",
        whole(),
        (copy) => copy.statuses("example-org", "other-repo", HEAD),
        "other-target",
      ],
      [
        "another pull request's comments",
        whole(),
        (copy) => copy.comments("example-org", "example-repo", "998"),
        "other-target",
      ],
      [
        "a check run written before the copy kept its app",
        without(whole(), "check:101", "app"),
        (copy) => copy.checkRuns("example-org", "example-repo", HEAD),
        "fields-missing",
      ],
      [
        "a check run written before the copy kept its summary",
        without(whole(), "check:101", "summaryGaveUp"),
        (copy) => copy.checkRuns("example-org", "example-repo", HEAD),
        "fields-missing",
      ],
      [
        "two runs of one name with no suite",
        whole({
          "check:103": run({ name: "lint", suite: null }),
          "check:104": run({ name: "lint", suite: null }),
        }),
        (copy) => copy.checkRuns("example-org", "example-repo", HEAD),
        "not-whole",
      ],
      [
        "a status written before the copy kept its description",
        without(whole(), "status:ci/build", "description"),
        (copy) => copy.statuses("example-org", "example-repo", HEAD),
        "fields-missing",
      ],
      [
        "two contexts that differ only in case",
        whole({
          "status:CI/Build": {
            state: "success",
            head: HEAD,
            url: null,
            description: null,
          },
        }),
        (copy) => copy.statuses("example-org", "example-repo", HEAD),
        "not-whole",
      ],
      [
        "a review written before the copy kept its commit",
        without(whole(), "review:9", "commit"),
        (copy) => copy.reviews("example-org", "example-repo", "999"),
        "fields-missing",
      ],
      [
        "a review whose submission time is not a string",
        whole({
          "review:9": {
            state: "commented",
            author: "coderabbitai[bot]",
            commit: PREV,
            submittedAt: 123,
            body: "Actionable comments posted: 1",
          },
        }),
        (copy) => copy.reviews("example-org", "example-repo", "999"),
        "malformed",
      ],
      [
        "comments past what the copy holds",
        whole({ commentsHeld: false }),
        (copy) => copy.comments("example-org", "example-repo", "999"),
        "comments-not-held",
      ],
      [
        "comments of a copy that does not say it holds them",
        whole({ commentsHeld: undefined }),
        (copy) => copy.comments("example-org", "example-repo", "999"),
        "comments-not-held",
      ],
    ];
    for (const [what, facts, read, why] of cases) {
      const copy = copyOf(
        Object.fromEntries(
          Object.entries(facts).filter(([, value]) => value !== undefined),
        ),
      );
      expect({ what, served: read(copy) }).toEqual({ what, served: null });
      const family = [...copy.families()].find(([name]) => name !== "pull");
      expect({ what, why: family?.[1] as string | undefined }).toEqual({
        what,
        why,
      });
    }
  });

  test("the header is not held while GitHub computes mergeability, for another head or base, or from a copy written before it kept the merge state", () => {
    const facts = whole();
    const { mergeStateStatus: _state, ...unstated } = facts;
    for (const variant of [
      { ...facts, mergeable: null },
      { ...facts, mergeableHead: PREV },
      { ...facts, mergeableBase: PREV },
      { ...facts, merged: undefined },
      unstated,
    ])
      expect(
        copyOf(
          Object.fromEntries(
            Object.entries(variant).filter(([, value]) => value !== undefined),
          ),
        ).pullSnapshot(),
      ).toBeNull();
    // A merge state GitHub left out reads as the forge's does: empty.
    expect(
      copyOf({ ...facts, mergeStateStatus: null }).snapshot?.mergeStateStatus,
    ).toBe("");
  });
});

describe("the copy's comments and reviews are trusted as the forge's are", () => {
  test("by their author's login alone: the copy's association never makes another author the reviewer", () => {
    const copy = copyOf(
      whole({
        // Someone else quotes a stamp for the head: an owner by association.
        "comment:6": {
          author: "maintainer",
          association: "OWNER",
          body: stamp(HEAD),
          createdAt: "2026-12-09T10:00:00Z",
          updatedAt: "2026-12-09T10:00:00Z",
          url: "https://github.com/example-org/example-repo/pull/999#issuecomment-6",
        },
      }),
    );
    const comments = copy.comments("example-org", "example-repo", "999");
    expect(comments).toHaveLength(2);
    const sticky = reviewerStickyIn(
      comments ?? [],
      (login) => login === "example-review[bot]",
      STICKY,
      "ai-reviewed-sha",
    );
    // The reviewer's own stamp names the earlier head, whatever the other says.
    expect(sticky.sha).toBe(PREV);
  });

  test("a review from the copy is the reviewer's only by its login, as one the forge lists", async () => {
    const run = reads([
      ok(
        held(
          whole({
            // Another author's approval of the head, which no reviewer gate counts.
            "review:10": {
              state: "approved",
              author: "maintainer",
              commit: HEAD,
              submittedAt: "2026-12-09T11:00:00Z",
              body: "",
            },
          }),
        ),
      ),
    ]);
    const report = { state: "" };
    let reviewer: unknown = null;
    await run.hub.evaluate(report, async () => {
      // Served from the copy: the reader below sends nothing to the forge.
      expect(
        hubCopy()?.reviews("example-org", "example-repo", "999"),
      ).toHaveLength(2);
      reviewer = await reviewsBy(
        "example-org",
        "example-repo",
        "999",
        "coderabbitai[bot]",
      );
      report.state = "STALE_REVIEW";
      return 4;
    });
    expect(reviewer).toEqual([
      {
        id: 9,
        commit: PREV,
        submittedAt: "2026-12-09T09:00:00Z",
        body: "Actionable comments posted: 1",
      },
    ]);
  });
});

/** A run's reads through fake hub answers, and what it recorded. */
function reads(answers: Array<Outcome<HubHeld, PassReadCode>>) {
  let now = AT;
  const asked: number[] = [];
  const deadlines: number[] = [];
  const records: string[] = [];
  const notes: string[] = [];
  const hub = new HubReads(REPOSITORY, "999", {
    now: () => now,
    holds: HubWait.holds,
    read: async (notOlderThan, timeoutMs) => {
      asked.push(notOlderThan);
      deadlines.push(timeoutMs);
      return answers.shift() ?? failed("absent", "no copy");
    },
    record: (operation, unit, count) =>
      records.push(`${operation} [${count} ${unit}]`),
    note: (line) => notes.push(line),
  });
  return {
    hub,
    asked,
    deadlines,
    records,
    notes,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("an evaluation through the copy", () => {
  test("asks for a copy within the hub's active bound", async () => {
    expect(PASS_BOUND_MS).toBe(ACTIVE_INTERVAL_MS);
    const run = reads([ok(held(whole()))]);
    const report = { state: "" };
    await run.hub.evaluate(report, async () => {
      report.state = "AWAITING_REVIEWER";
      return 4;
    });
    expect(run.asked).toEqual([AT - PASS_BOUND_MS]);
  });

  test("a read is bounded by what is left of the caller's budget, and none is made with none left", async () => {
    const run = reads([ok(held(whole())), ok(held(whole()))]);
    const report = { state: "" };
    const fresh = async () => {
      report.state = "AWAITING_REVIEWER";
      return 4;
    };
    expect(await run.hub.evaluate(report, fresh)).toBe(4);
    expect(await run.hub.evaluate(report, fresh, 1)).toBe(4);
    expect(await run.hub.evaluate(report, fresh, 0)).toBeNull();
    expect(run.deadlines).toEqual([READ_MS, 1_000]);
    expect(run.records.at(-1)).toBe(
      "drive-status hub evaluation direct (budget) [1 evaluations]",
    );
  });

  test("a wait the change feed can end is the copy's, counted with each family it served", async () => {
    const run = reads([ok(held(whole({ commentsHeld: false })))]);
    const report = { state: "" };
    let evaluations = 0;
    const code = await run.hub.evaluate(report, async () => {
      evaluations += 1;
      const copy = hubCopy();
      expect(servedStop()).toBe(true);
      expect(copy?.checkRuns("example-org", "example-repo", HEAD)).toHaveLength(
        2,
      );
      expect(copy?.comments("example-org", "example-repo", "999")).toBeNull();
      report.state = "AWAITING_REVIEWER";
      return 4;
    });
    expect({ code, evaluations }).toEqual({ code: 4, evaluations: 1 });
    expect(hubCopy()).toBeUndefined();
    expect(servedStop()).toBe(false);
    expect(run.records).toEqual([
      "drive-status hub evaluation served [1 evaluations]",
      "drive-status hub read served pull [1 reads]",
      "drive-status hub read served checks [1 reads]",
      "drive-status hub read direct comments (comments-not-held) [1 reads]",
    ]);
  });

  test("a verdict that ends the wait is gathered again from the forge, without the copy", async () => {
    for (const [state, code] of [
      ["CONVERGED", 3],
      ["ROUND_READY", 0],
      ["INDETERMINATE", 1],
      ["HEAD_MOVED", 4],
      // Whether GitHub shows the push is GitHub's to answer.
      ["HEAD_LAG", 4],
    ] as const) {
      const run = reads([ok(held(whole()))]);
      const report = { state: "" };
      const served: boolean[] = [];
      const answer = await run.hub.evaluate(report, async () => {
        served.push(hubCopy() !== undefined);
        report.state = served.length === 1 ? state : "AWAITING_REVIEWER";
        return served.length === 1 ? code : 4;
      });
      expect({ state, answer, served }).toEqual({
        state,
        answer: 4,
        served: [true, false],
      });
      expect(run.records).toEqual([
        "drive-status hub evaluation ends-wait [1 evaluations]",
        "drive-status hub read served pull [1 reads]",
      ]);
    }
  });

  test("an evaluation the hub served but that ends a wait counts its families, never as a direct read", async () => {
    const run = reads([ok(held(whole({ commentsHeld: false })))]);
    const report = { state: "" };
    const answer = await run.hub.evaluate(report, async () => {
      // The served attempt reads the conversation from the copy's hold: the
      // copy holds none of it, so that family reads the forge.
      if (servedStop())
        expect(
          hubCopy()?.comments("example-org", "example-repo", "999"),
        ).toBeNull();
      report.state = "CONVERGED";
      return 3;
    });
    expect(answer).toBe(3);
    expect(run.records).toEqual([
      "drive-status hub evaluation ends-wait [1 evaluations]",
      "drive-status hub read served pull [1 reads]",
      "drive-status hub read direct comments (comments-not-held) [1 reads]",
    ]);
  });

  test("a copy the hub cannot serve sends the whole evaluation to the forge, and says why once", async () => {
    for (const code of [
      "absent",
      "stale",
      "incomplete",
      "oversized",
      "malformed",
    ] as const) {
      const run = reads([
        failed(code, `the copy is ${code}`),
        failed(code, `the copy is ${code}`),
      ]);
      const report = { state: "" };
      let evaluations = 0;
      const fresh = async () => {
        evaluations += 1;
        return 4;
      };
      expect(await run.hub.evaluate(report, fresh)).toBeNull();
      expect(await run.hub.evaluate(report, fresh)).toBeNull();
      expect(evaluations).toBe(0);
      expect(run.asked).toHaveLength(2);
      expect(run.records).toEqual([
        `drive-status hub evaluation direct (${code}) [1 evaluations]`,
        `drive-status hub evaluation direct (${code}) [1 evaluations]`,
      ]);
      expect(run.notes).toEqual([
        `reading #999 on the forge: the copy is ${code}`,
      ]);
    }
    // A copy whose header is not held is no copy for the evaluation.
    const run = reads([ok(held(whole({ mergeable: null })))]);
    expect(await run.hub.evaluate({ state: "" }, async () => 4)).toBeNull();
    expect(run.records).toEqual([
      "drive-status hub evaluation direct (header) [1 evaluations]",
    ]);
  });

  test("a hub that does not answer, or refuses, is not asked again for a minute", async () => {
    for (const code of ["unanswered", "refused"] as const) {
      const run = reads([failed(code, "no answer"), ok(held(whole()))]);
      const report = { state: "" };
      const fresh = async () => {
        report.state = "AWAITING_REVIEWER";
        return 4;
      };
      expect(await run.hub.evaluate(report, fresh)).toBeNull();
      run.advance(READ_REST_MS - 1);
      expect(await run.hub.evaluate(report, fresh)).toBeNull();
      expect(run.asked).toHaveLength(1);
      run.advance(1);
      expect(await run.hub.evaluate(report, fresh)).toBe(4);
      expect(run.asked).toHaveLength(2);
      expect(run.records.slice(0, 2)).toEqual([
        `drive-status hub evaluation direct (${code}) [1 evaluations]`,
        "drive-status hub evaluation direct (resting) [1 evaluations]",
      ]);
    }
  });
});
