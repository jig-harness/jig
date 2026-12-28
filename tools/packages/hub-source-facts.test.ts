import { describe, expect, test } from "bun:test";
import {
  issueTarget,
  pullTarget,
} from "../../packages/hub/src/intake/targets.ts";
import { linearFacts } from "../../packages/hub/src/intake/linear-facts.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  BASE,
  FORGE,
  HEAD,
  ISSUE_PARTITION,
  LINEAR_PARTITION,
  REPO_ID,
  repositorySubject,
  REPO_PARTITION,
  TEAM,
  WORKSPACE,
} from "./hub-intake-fixture.ts";
import {
  checkRun,
  commitAnswer,
  deliver,
  forbidden,
  issueAnswer,
  linearAnswer,
  linearIssue,
  list,
  openReads,
  PULL,
  person,
  pullAnswer,
  pullRow,
  REFRESHED,
  review,
  type Reads,
} from "./hub-read-fixture.ts";

const ISSUE = {
  partition: ISSUE_PARTITION,
  target: issueTarget(String(REPO_ID), "12"),
};
const LINEAR = {
  partition: LINEAR_PARTITION,
  target: issueTarget(TEAM, "issue-42"),
};
const COMMIT = {
  partition: REPO_PARTITION,
  target: `["commit","${HEAD}"]`,
};

/** The approval evidence the newest trusted read kept. */
function approval(reads: Reads) {
  const row = reads.db
    .query<{ details: string }, []>(
      "SELECT details FROM observation WHERE source='forge' ORDER BY revision DESC LIMIT 1",
    )
    .get();
  return JSON.parse(row?.details ?? "{}").observation.approvalEvidence;
}

describe("a refreshed pull request", () => {
  test("holds what the source said and leaves the queue", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () =>
      pullAnswer({
        baseRef: { target: { oid: BASE } },
        mergeable: "MERGEABLE",
      }),
    );
    deliver(reads.storage);
    expect(
      await reads.refresher.refreshPending(REPO_PARTITION, { limit: 10 }),
    ).toEqual([{ ...PULL, result: REFRESHED }]);
    // The registered destination answered, about the configured repository.
    expect(reads.requests).toMatchObject([
      {
        destination: "https://tracker.internal.example/graphql",
        operation: "JigPull",
        variables: { owner: "Example-Owner", name: "Sample", number: 7 },
      },
    ]);
    expect(pullRow(reads)).toMatchObject({
      repositoryId: String(REPO_ID),
      prNumber: 7,
      state: "open",
      title: "Add a sample",
      author: "person-501",
      isDraft: false,
      commentCount: 4,
      unresolvedThreadCount: 1,
      mergeableState: "clean",
      additions: 12,
      headSha: HEAD,
      baseSha: BASE,
      labels: ["ready"],
      requestedReviewers: [],
      // Every review, request and dismissal the source lists was read.
      historyCoverage: "complete",
      verification: "current",
    });
    expect(
      reads.storage.pendingSourceRefreshes(REPO_PARTITION, 10, CLOCK_MS),
    ).toEqual([]);
    // The answer also reached the work partition.
    expect(reads.storage.nextSourceInvalidation(REPO_PARTITION)).toBe(
      undefined,
    );
    expect(reads.defects).toEqual([]);
  });

  test("passes on the Hub that opened it, from the publisher's own branch only", async () => {
    using reads = await openReads();
    const own = `<!-- jig:publication ${"0".repeat(32)} -->`;
    const mark = `Says two.\n\n${own}\n<!-- jig:hub hub-b -->`;
    const opened = {
      createdAt: "2026-12-16T09:00:00Z",
      headRefName: "jig/issue-12-1",
      headRepository: { databaseId: REPO_ID },
      body: `${own}\n<!-- jig:hub named-by-an-agent -->\n${mark}`,
    };
    const markOf = async (overrides: object) => {
      reads.marks.length = 0;
      reads.answer("JigPull", () => pullAnswer({ ...opened, ...overrides }));
      expect((await reads.github.read(PULL)).ok).toBe(true);
      return reads.marks;
    };
    expect(await markOf({})).toEqual([
      {
        subject: repositorySubject(REPO_ID),
        instanceId: "hub-b",
        openedAtMs: Date.parse(opened.createdAt),
      },
    ]);
    for (const other of [
      { body: "Says two." },
      // An older publisher wrote no name, so what an agent put before its mark is text.
      { body: `${own}\n<!-- jig:hub named-by-an-agent -->\n\n${own}` },
      // Text about marks is none.
      { body: "Look for `<!-- jig:hub hub-b -->`\n<!-- jig:hub hub-b -->" },
      { headRefName: "feature" },
      { headRepository: { databaseId: 6006 } },
      { headRepository: null },
    ])
      expect(await markOf(other)).toEqual([]);
  });

  test("keeps the forge's decision whatever its reviews say", async () => {
    using reads = await openReads();
    const approvals = [
      review(9_001, 601, "APPROVED"),
      review(9_002, 602, "APPROVED"),
    ];
    for (const [reviewDecision, decision] of [
      ["REVIEW_REQUIRED", "review-required"],
      ["CHANGES_REQUESTED", "changes-requested"],
      ["APPROVED", "approved"],
      [null, "none"],
      ["SOMETHING_NEW", "unavailable"],
    ] as const) {
      reads.answer("JigPull", () =>
        pullAnswer({ reviewDecision, timelineItems: list(approvals) }),
      );
      expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
      expect(approval(reads).forgeDecision).toBe(decision);
      // Two reviews on one head, in one second, stay two events.
      expect(
        approval(reads).events.map(
          ({ reviewId }: { reviewId: string }) => reviewId,
        ),
      ).toEqual(["9001", "9002"]);
    }
  });

  test("does not take a decision that failed for none needed", async () => {
    using reads = await openReads();
    const refreshed = async (field: string) => {
      reads.answer("JigPull", () =>
        pullAnswer(
          { reviewDecision: null, author: null },
          forbidden("repository", "pullRequest", field),
        ),
      );
      expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
      return approval(reads).forgeDecision;
    };
    expect(await refreshed("reviewDecision")).toBe("unavailable");
    // An error about another field leaves GitHub's own null as it is.
    expect(await refreshed("author")).toBe("none");
  });

  test("keeps the whole approval history with who did what", async () => {
    using reads = await openReads();
    const asked = (id: string, typename: string) => ({
      __typename: typename,
      id,
      createdAt: "2026-12-16T08:00:00Z",
      actor: person(501),
      requestedReviewer: person(601),
    });
    reads.answer("JigPull", () =>
      pullAnswer({
        timelineItems: list([
          asked("RRE_1", "ReviewRequestedEvent"),
          review(9_001, 601, "DISMISSED"),
          {
            __typename: "ReviewDismissedEvent",
            id: "RDE_1",
            createdAt: "2026-12-16T09:30:00Z",
            previousReviewState: "APPROVED",
            actor: person(501),
            review: {
              fullDatabaseId: "9001",
              commit: { oid: HEAD },
              author: person(601),
            },
          },
          asked("RRE_2", "ReviewRequestedEvent"),
          asked("RRR_1", "ReviewRequestRemovedEvent"),
          review(9_003, 603, "PENDING"),
        ]),
      }),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    const { coverage, events } = approval(reads);
    expect(coverage).toBe("complete");
    expect(
      events.map((event: Record<string, unknown>) => [
        event.action,
        event.reviewerId,
        event.actorId,
        event.reviewId ?? event.requestId,
      ]),
    ).toEqual([
      ["requested", "601", "501", "RRE_1"],
      ["approved", "601", "601", "9001"],
      ["dismissed", "601", "501", "9001"],
      ["rerequested", "601", "501", "RRE_2"],
      ["request-removed", "601", "501", "RRE_2"],
    ]);
  });

  test("states a gap in its history rather than a shorter one", async () => {
    using reads = await openReads();
    const coverageOf = async (timeline: readonly unknown[]) => {
      reads.answer("JigPull", () =>
        pullAnswer({ timelineItems: list(timeline) }),
      );
      expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
      return approval(reads);
    };
    const many = Array.from({ length: 65 }, (_, index) =>
      review(index + 1, 601, "COMMENTED"),
    );
    const cut = await coverageOf(many);
    expect(cut.coverage).toBe("partial");
    expect(cut.events).toHaveLength(64);
    expect(cut.events.at(-1).reviewId).toBe("65");
    // A deleted account, a requested team, a dismissal that was not listed.
    for (const unnamed of [
      review(1, 601, "APPROVED", { author: null }),
      {
        __typename: "ReviewRequestedEvent",
        id: "RRE_1",
        createdAt: "2026-12-16T08:00:00Z",
        actor: person(501),
        requestedReviewer: { __typename: "Team", combinedSlug: "a/b" },
      },
      review(2, 601, "DISMISSED"),
    ])
      expect(await coverageOf([unnamed])).toMatchObject({
        coverage: "partial",
        events: [],
      });
  });

  test("calls a list that was cut or hidden partial", async () => {
    using reads = await openReads();
    const closing = (number: number) => ({
      number,
      repository: { databaseId: REPO_ID },
    });
    reads.answer("JigPull", () =>
      pullAnswer({ closingIssuesReferences: list([closing(12), closing(13)]) }),
    );
    await reads.refresher.refresh(PULL);
    const links = () => reads.storage.sourceLinks(PULL.partition, PULL.target);
    expect(links()).toHaveLength(2);
    expect(pullRow(reads)?.families.pullLabels?.coverage).toBe("complete");
    // The cut list names one of the two issues: neither link is retracted.
    reads.answer("JigPull", () =>
      pullAnswer({
        closingIssuesReferences: list([closing(12)], "next"),
        labels: list([{ name: "ready" }], "next"),
      }),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    expect(links()).toHaveLength(2);
    expect(pullRow(reads)).toMatchObject({ labels: ["ready"] });
    expect(pullRow(reads)?.families.pullLabels?.coverage).toBe("unknown");
    // A label the contract has no room for.
    reads.answer("JigPull", () =>
      pullAnswer({
        labels: list([{ name: "ready" }, { name: "x".repeat(65) }]),
      }),
    );
    await reads.refresher.refresh(PULL);
    expect(pullRow(reads)).toMatchObject({ labels: ["ready"] });
    expect(pullRow(reads)?.families.pullLabels?.coverage).toBe("unknown");
    // A reviewer the token may not see.
    reads.answer("JigPull", () =>
      pullAnswer(
        {
          reviewRequests: list([
            { requestedReviewer: person(601) },
            { requestedReviewer: null },
          ]),
        },
        forbidden("repository", "pullRequest", "reviewRequests", "nodes"),
      ),
    );
    expect(await reads.refresher.refresh(PULL)).toEqual(REFRESHED);
    // The partly hidden list claims nothing: no reviewer is taken for the
    // whole set, and none the Hub knew of is dropped.
    expect(pullRow(reads)?.requestedReviewers).not.toContain("person-601");
    expect(pullRow(reads)?.families.requestedReviewers?.coverage).not.toBe(
      "complete",
    );
    // The whole list without one issue retracts exactly that link.
    reads.answer("JigPull", () =>
      pullAnswer({ closingIssuesReferences: list([closing(13)]) }),
    );
    await reads.refresher.refresh(PULL);
    expect(links().map(({ peer }) => peer.item)).toEqual([
      issueTarget(String(REPO_ID), "13"),
    ]);
  });
});

describe("the checks of a commit", () => {
  const status = (context: string, state: string) => ({
    __typename: "StatusContext",
    context,
    state,
    createdAt: "2026-12-16T09:59:00Z",
    targetUrl: null,
  });

  test("decide the pull's checks from one whole set", async () => {
    using reads = await openReads();
    reads.answer("JigPull", () => pullAnswer());
    await reads.refresher.refresh(PULL);
    const ciStatus = async (contexts: readonly unknown[] | null) => {
      reads.answer("JigCommit", () => commitAnswer(contexts));
      expect(await reads.refresher.refresh(COMMIT)).toEqual(REFRESHED);
      return pullRow(reads)?.ciStatus;
    };
    expect(await ciStatus([checkRun(1, "test", "FAILURE")])).toBe("failed");
    expect(
      await ciStatus([
        checkRun(2, "test", "SUCCESS"),
        checkRun(3, "docs", "SKIPPED"),
        status("deploy", "SUCCESS"),
      ]),
    ).toBe("passed");
    // No check is a confirmed empty set, never a pass.
    expect(await ciStatus(null)).toBe(null);
  });

  test.each([
    [
      "more checks than one answer",
      commitAnswer([checkRun(1, "a", "SUCCESS")], "next"),
    ],
    [
      "a check name that does not fit",
      commitAnswer([checkRun(1, "x".repeat(129), "FAILURE")]),
    ],
    [
      "an unknown conclusion",
      commitAnswer([checkRun(1, "a", "SOMETHING_NEW")]),
    ],
  ])("with %s are not a set", async (_, reply) => {
    using reads = await openReads();
    reads.answer("JigCommit", () => reply);
    expect(await reads.refresher.refresh(COMMIT)).toMatchObject({
      kind: "unread",
      reason: "incomplete-read",
    });
  });
});

describe("issues", () => {
  test("of the forge are bound to their verified repository", async () => {
    using reads = await openReads();
    reads.answer("JigIssue", () =>
      issueAnswer({
        state: "CLOSED",
        stateReason: "COMPLETED",
        closedAt: "2026-12-16T09:00:00Z",
        assignees: list([{ login: "person-501" }]),
        blockedBy: list([{ number: 3, repository: { databaseId: REPO_ID } }]),
      }),
    );
    expect(await reads.refresher.refresh(ISSUE)).toEqual(REFRESHED);
    const item = reads.storage.sourceItem(ISSUE.partition, ISSUE.target);
    expect(item).toMatchObject({
      repositoryId: String(REPO_ID),
      issueKey: "12",
      state: "closed",
      workflow: "done",
      closedAtMs: Temporal.Instant.from("2026-12-16T09:00:00Z")
        .epochMilliseconds,
      assignee: "person-501",
      parentId: null,
      // The source has no such field, so nobody claims to know it.
      priority: null,
      epicId: null,
      historyCoverage: "unknown",
    });
    expect(item?.presence).toMatchObject({
      parentIssueId: "null",
      issueLabels: "empty",
    });
    expect(item?.presence.priority ?? "absent").toBe("absent");
    expect(
      reads.storage.boundSourceItems(ISSUE_PARTITION, {
        repositoryIds: [String(REPO_ID)],
        limit: 10,
      }).total,
    ).toBe(1);
  });

  test("shared by several people name no single assignee", async () => {
    using reads = await openReads();
    reads.answer("JigIssue", () =>
      issueAnswer({
        assignees: list([{ login: "person-501" }, { login: "person-502" }]),
        parent: { number: 2, repository: {} },
      }),
    );
    await reads.refresher.refresh(ISSUE);
    const item = reads.storage.sourceItem(ISSUE.partition, ISSUE.target);
    expect(item).toMatchObject({ assignee: null, parentId: null });
    // Neither is a confirmed "none".
    expect(item?.presence.assignee ?? "absent").toBe("absent");
    expect(item?.presence.parentIssueId ?? "absent").toBe("absent");
    expect(item?.families.state?.coverage).toBe("partial");
  });

  test("keeps a GitHub parent by repository and replaces it on reparenting", async () => {
    using reads = await openReads();
    const refresh = async (parent: unknown) => {
      reads.answer("JigIssue", () => issueAnswer({ parent }));
      expect(await reads.refresher.refresh(ISSUE)).toEqual(REFRESHED);
      return reads.storage.sourceItem(ISSUE.partition, ISSUE.target);
    };
    const here = { number: 2, repository: { databaseId: REPO_ID } };
    const elsewhere = { number: 2, repository: { databaseId: REPO_ID + 1 } };
    expect(await refresh(here)).toMatchObject({ parentId: "2" });
    const moved = await refresh(elsewhere);
    expect(moved).toMatchObject({
      parentIssueRef: {
        trackerInstanceId: FORGE,
        namespace: String(REPO_ID + 1),
        issueId: "2",
        issueKey: "2",
      },
      families: { parentIssueId: { coverage: "complete" } },
    });
    expect(moved?.parentId).toBeNull();
    expect(await refresh(here)).not.toHaveProperty("parentIssueRef");
    await refresh(elsewhere);
    const detached = await refresh(null);
    expect(detached).not.toHaveProperty("parentIssueRef");
    expect(detached?.presence.parentIssueId).toBe("null");
  });

  test("confirm no open issue from a state of an unknown type", async () => {
    using reads = await openReads();
    reads.answer("JigLinearIssue", () =>
      linearAnswer(linearIssue({ state: { name: "Parked", type: "parked" } })),
    );
    expect(await reads.refresher.refresh(LINEAR)).toEqual(REFRESHED);
    const item = reads.storage.sourceItem(LINEAR.partition, LINEAR.target);
    expect(item?.state).toBe("Parked");
    expect(item?.presence.closedAtMs ?? "absent").toBe("absent");
  });

  test("reject a Linear detail that contradicts its team membership", async () => {
    using reads = await openReads();
    reads.answer("JigLinearIssue", () =>
      linearAnswer(linearIssue(), { id: "issue-42", team: { id: "team-2" } }),
    );
    expect(await reads.refresher.refresh(LINEAR)).toMatchObject({
      kind: "unread",
      reason: "invalid-reply",
    });
    expect(
      reads.storage.sourceItem(LINEAR.partition, LINEAR.target),
    ).toBeUndefined();
  });

  test("confirm nothing about a field that failed", async () => {
    using reads = await openReads();
    reads.answer("JigIssue", () =>
      issueAnswer({ state: "CLOSED", parent: null, closedAt: null }, [
        // A parent's own field failed, which empties the parent as well.
        ...forbidden("repository", "issue", "parent", "repository"),
        ...forbidden("repository", "issue", "closedAt"),
      ]),
    );
    expect(await reads.refresher.refresh(ISSUE)).toEqual(REFRESHED);
    const item = reads.storage.sourceItem(ISSUE.partition, ISSUE.target);
    expect(item?.presence).toMatchObject({ assignee: "null" });
    expect(item?.presence.parentIssueId ?? "absent").toBe("absent");
    expect(item?.presence.closedAtMs ?? "absent").toBe("absent");
    expect(item?.families.state?.coverage).toBe("partial");
  });

  test("of a tracker carry their blockers and linked pulls", async () => {
    using reads = await openReads();
    const at = (path: string) => ({ url: `https://forge.example/${path}` });
    reads.answer("JigLinearIssue", () =>
      linearAnswer(
        linearIssue({
          assignee: { displayName: "Sam" },
          inverseRelations: list([
            {
              type: "blocks",
              issue: {
                id: "issue-41",
                identifier: "ENG-41",
                team: { id: TEAM },
              },
            },
            { type: "related", issue: null },
          ]),
          attachments: list([
            at("example-owner/sample/pull/7"),
            at("example-owner/sample/pull/7/files"),
            { url: "https://docs.example/page" },
          ]),
        }),
      ),
    );
    expect(await reads.refresher.refresh(LINEAR)).toEqual(REFRESHED);
    const item = reads.storage.sourceItem(LINEAR.partition, LINEAR.target);
    expect(item).toMatchObject({
      issueKey: "ENG-42",
      state: "In Progress",
      workflow: "in-progress",
      priority: 2,
      assignee: "Sam",
      closedAtMs: null,
      // Nothing verified says which repository the issue belongs to.
      repositoryId: null,
    });
    expect(
      reads.storage.boundSourceItems(LINEAR_PARTITION, {
        repositoryIds: [String(REPO_ID)],
        limit: 10,
      }),
    ).toEqual({ items: [], total: 0 });
    expect(
      reads.storage
        .sourceLinks(LINEAR.partition, LINEAR.target)
        .map(({ relation, peer }) => [relation, peer.partition, peer.item]),
    ).toEqual(
      expect.arrayContaining([
        [
          "blocked-by",
          trackerPartition(WORKSPACE),
          issueTarget(TEAM, "issue-41"),
        ],
        ["links", REPO_PARTITION, pullTarget(7)],
      ]),
    );
  });

  test("of a tracker without a priority confirm that there is none", async () => {
    using reads = await openReads();
    // Linear writes "No priority" as 0, which would sort ahead of urgent.
    reads.answer("JigLinearIssue", () =>
      linearAnswer(linearIssue({ priority: 0 })),
    );
    expect(await reads.refresher.refresh(LINEAR)).toEqual(REFRESHED);
    const item = reads.storage.sourceItem(LINEAR.partition, LINEAR.target);
    expect(item?.priority).toBeNull();
    expect(item?.presence.priority).toBe("null");
  });

  test("linked to a repository without a known ID are partly covered", async () => {
    using reads = await openReads();
    reads.answer("JigLinearIssue", () =>
      linearAnswer(
        linearIssue({
          attachments: list([
            { url: "https://forge.example/example-owner/other/pull/1" },
          ]),
        }),
      ),
    );
    expect(await reads.refresher.refresh(LINEAR)).toEqual(REFRESHED);
    expect(reads.storage.sourceLinks(LINEAR.partition, LINEAR.target)).toEqual(
      [],
    );
    expect(
      reads.storage.sourceItem(LINEAR.partition, LINEAR.target)?.families.state
        ?.coverage,
    ).toBe("partial");
  });
});

/** Lists that name some of their members, and lists that name none. */
const shortened = (member: unknown): [string, unknown][] => [
  ["cut", list([member], "next")],
  ["partly hidden", list([member, null])],
];
const UNNAMED: [string, unknown][] = [
  ["cut before its first member", list([], "next")],
  ["wholly hidden", list([null])],
  ["without its nodes", { ...list([]), nodes: null }],
  ["missing", null],
];

describe("a list that is not whole", () => {
  const blockersOf = (
    { storage }: Reads,
    { partition, target }: typeof ISSUE,
  ) =>
    storage
      .sourceLinks(partition, target)
      .flatMap(({ relation, peer }) =>
        relation === "blocked-by" ? [peer.item] : [],
      )
      .sort();
  const blocking = (number: number) => ({
    number,
    repository: { databaseId: REPO_ID },
  });
  const relation = (id: string) => ({
    type: "blocks",
    issue: { id, identifier: id.toUpperCase(), team: { id: TEAM } },
  });

  test.each([...shortened(blocking(3)), ...UNNAMED])(
    "and is %s keeps every known blocker of a GitHub issue",
    async (_, blockedBy) => {
      using reads = await openReads();
      reads.answer("JigIssue", () =>
        issueAnswer({ blockedBy: list([blocking(3), blocking(4)]) }),
      );
      await reads.refresher.refresh(ISSUE);
      reads.answer("JigIssue", () => issueAnswer({ blockedBy }));
      expect(await reads.refresher.refresh(ISSUE)).toEqual(REFRESHED);
      expect(blockersOf(reads, ISSUE)).toEqual(
        ["3", "4"].map((number) => issueTarget(String(REPO_ID), number)),
      );
      const item = reads.storage.sourceItem(ISSUE.partition, ISSUE.target);
      expect(item?.families.state?.coverage).toBe("partial");
    },
  );

  test.each([...shortened(relation("eng-1")), ...UNNAMED])(
    "and is %s keeps every known blocker of a Linear issue",
    async (_, inverseRelations) => {
      using reads = await openReads();
      const answer = (fields: Record<string, unknown>) =>
        reads.answer("JigLinearIssue", () => linearAnswer(linearIssue(fields)));
      answer({ inverseRelations: list(["eng-1", "eng-2"].map(relation)) });
      await reads.refresher.refresh(LINEAR);
      answer({ inverseRelations });
      expect(await reads.refresher.refresh(LINEAR)).toEqual(REFRESHED);
      expect(blockersOf(reads, LINEAR)).toEqual(
        ["eng-1", "eng-2"].map((id) => issueTarget(TEAM, id)),
      );
      const item = reads.storage.sourceItem(LINEAR.partition, LINEAR.target);
      expect(item?.families.state?.coverage).toBe("partial");
    },
  );

  test.each(UNNAMED)(
    "and is %s never empties labels or reviewers",
    async (_, hidden) => {
      using reads = await openReads();
      const labels = list([{ name: "ready" }]);
      const reviewRequests = list([{ requestedReviewer: person(601) }]);
      for (const fields of [
        { labels, reviewRequests },
        { labels: hidden, reviewRequests: hidden },
      ]) {
        reads.answer("JigPull", () => pullAnswer(fields));
        reads.answer("JigIssue", () => issueAnswer({ labels: fields.labels }));
        reads.answer("JigLinearIssue", () =>
          linearAnswer(linearIssue({ labels: fields.labels })),
        );
        for (const target of [PULL, ISSUE, LINEAR])
          expect(await reads.refresher.refresh(target)).toEqual(REFRESHED);
      }
      expect(pullRow(reads)).toMatchObject({
        labels: ["ready"],
        requestedReviewers: ["person-601"],
      });
      for (const { partition, target } of [ISSUE, LINEAR])
        expect(reads.storage.sourceItem(partition, target)?.labels).toEqual([
          "ready",
        ]);
    },
  );

  test("states no link when one linked pull cannot be named", () => {
    const at = (path: string) => ({ url: `https://forge.example/${path}` });
    const linked = (...urls: object[]) =>
      linearFacts(linearIssue({ attachments: list(urls) }), {
        organizationId: WORKSPACE,
        teamId: TEAM,
        observedAtMs: CLOCK_MS,
        forge: {
          forgeId: FORGE,
          webOrigin: "https://forge.example",
          repositories: [
            {
              repositoryId: String(REPO_ID),
              ownerId: "1",
              owner: "example-owner",
              name: "sample",
            },
          ],
        },
      });
    const known = at("example-owner/sample/pull/7");
    expect(linked(known)?.links).toMatchObject([
      { peers: [{ partition: REPO_PARTITION, item: pullTarget(7) }] },
    ]);
    expect(linked(known, at("example-owner/other/pull/1"))).toMatchObject({
      coverage: "partial",
      links: [],
    });
  });
});
