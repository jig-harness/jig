/**
 * dispatch: the hub's copy of a pull request in the shapes the tick's forge
 * readers take apart (`lib/hub-forge-facts.ts`). The same pull request, as
 * the repository's query gives it and as the hub's REST facts hold it, reads
 * as the same listed pull request (its checks, threads, closing references,
 * author and head repository included), its comments as the same listing,
 * a merged one as the merged listing gives it, and a copy held only in part
 * is not served at all.
 */
import { describe, expect, it } from "bun:test";
import { listedPullRequest, restComment } from "../lib/forge-batch.ts";
import { listedOpen } from "../lib/forge.ts";
import { PULL_READ_INCOMPLETE } from "../../hub/core/world-operations.ts";
import { mayBeActive } from "../lib/hub-forge.ts";
import {
  heldComments,
  heldMerge,
  heldOpenPull,
} from "../lib/hub-forge-facts.ts";
import type { HubHeld } from "../lib/hub-tick.ts";
import { ledgerComment, stoppedLedger } from "./fixtures.ts";

const SLUG = "example-org/example-repo";
const HEAD = "a".repeat(40);
const AT = "2026-11-30T10:00:00Z";

/** PR #7 as the repository's query gives it: a bot's, from a branch of the repository, a failed check rerun to success beside a status, two threads of which one is unresolved. */
const queried = {
  number: 7,
  url: `https://github.com/${SLUG}/pull/7`,
  title: "Bump a dependency",
  body: "",
  headRefName: "renovate/dep",
  isCrossRepository: false,
  createdAt: AT,
  headRefOid: HEAD,
  baseRefName: "main",
  baseRefOid: "b".repeat(40),
  mergeable: "MERGEABLE",
  isDraft: false,
  updatedAt: AT,
  author: { __typename: "Bot", login: "renovate" },
  assignees: {
    pageInfo: { hasNextPage: false },
    nodes: [{ login: "maintainer" }],
  },
  labels: {
    pageInfo: { hasNextPage: false },
    nodes: [{ name: "dependencies" }, { name: "drive" }],
  },
  baseRef: null,
  headRef: {
    target: {
      statusCheckRollup: {
        contexts: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              __typename: "CheckRun",
              name: "ci",
              detailsUrl: "https://ci.example/run/11",
              conclusion: "SUCCESS",
            },
            {
              __typename: "StatusContext",
              context: "lint",
              targetUrl: "https://lint.example/7",
              state: "SUCCESS",
            },
          ],
        },
      },
    },
  },
  reviewThreads: {
    pageInfo: { hasNextPage: false },
    nodes: [{ isResolved: false }, { isResolved: true }],
  },
  closingIssuesReferences: {
    pageInfo: { hasNextPage: false },
    nodes: [{ number: 12, repository: { nameWithOwner: SLUG } }],
  },
};

const fact = (value: unknown) => ({ value, confirmedAt: 1, copiedAt: 1 });

/** PR #7 as the hub's copy holds it, from GitHub's REST resources. */
function held(
  extra: Record<string, unknown> = {},
  without: string[] = [],
): HubHeld {
  const facts: Record<string, unknown> = {
    title: "Bump a dependency",
    state: "open",
    head: HEAD,
    draft: false,
    mergeable: true,
    mergeableHead: HEAD,
    merged: false,
    url: `https://github.com/${SLUG}/pull/7`,
    updatedAt: AT,
    created: AT,
    body: null,
    author: "renovate[bot]",
    baseRef: "main",
    baseHead: "b".repeat(40),
    headRef: "renovate/dep",
    headRepo: SLUG,
    assignees: ["maintainer"],
    labels: ["dependencies", "drive"],
    commentsHeld: true,
    threadInventory: "inventory",
    "thread:T1": { resolved: false },
    "thread:T2": { resolved: true },
    closing: { refs: [{ number: 12, repository: SLUG }], complete: true },
    // The first run failed; its rerun in the same suite succeeded.
    "check:10": {
      name: "ci",
      status: "completed",
      conclusion: "failure",
      head: HEAD,
      url: "https://ci.example/run/10",
      suite: "1",
    },
    "check:11": {
      name: "ci",
      status: "completed",
      conclusion: "success",
      head: HEAD,
      url: "https://ci.example/run/11",
      suite: "1",
    },
    // A run on an earlier head is not this head's.
    "check:9": {
      name: "ci",
      status: "completed",
      conclusion: "failure",
      head: "c".repeat(40),
      url: "https://ci.example/run/9",
      suite: "0",
    },
    "status:lint": {
      state: "success",
      head: HEAD,
      url: "https://lint.example/7",
    },
    "comment:701": {
      author: "drive-bot[bot]",
      association: "NONE",
      body: "a ledger",
      createdAt: AT,
      updatedAt: AT,
      url: `https://github.com/${SLUG}/pull/7#issuecomment-701`,
    },
    ...extra,
  };
  for (const name of without) delete facts[name];
  return {
    target: "pull:7",
    open: true,
    confirmedAt: 1,
    facts: Object.fromEntries(
      Object.entries(facts).map(([name, value]) => [name, fact(value)]),
    ),
  };
}

const READ = { labels: true, headRepository: true };

/** The listed pull request the copy serves; fails the test when it serves none. */
function served(copy: HubHeld): Record<string, unknown> {
  const node = heldOpenPull(copy, SLUG);
  if (!node.ok) throw new Error(node.failure.reason);
  return node.value;
}

/** The failure's code where the copy serves none, else `served`. */
const refusal = (copy: HubHeld) => {
  const node = heldOpenPull(copy, SLUG);
  return node.ok ? "served" : node.failure.code;
};

describe("an open pull request from the hub's copy", () => {
  it("lists as the repository's query lists it", () => {
    const fromQuery = listedPullRequest(queried);
    if (!fromQuery.ok) throw new Error(fromQuery.failure.reason);
    const node = served(held());
    expect(listedOpen([node], READ)).toEqual(
      listedOpen([fromQuery.value], READ),
    );
    // What the work links and the pickup arms read beside the listing.
    for (const key of [
      "closing",
      "closingComplete",
      "body",
      "url",
      "headRefName",
      "isCrossRepository",
    ])
      expect(node[key]).toEqual(fromQuery.value[key]);
  });

  it("names a head in another repository, or one gone, as another repository's", () => {
    expect(served(held({ headRepo: "someone/fork" })).isCrossRepository).toBe(
      true,
    );
    expect(served(held({ headRepo: null })).isCrossRepository).toBe(true);
  });

  it("reads a mergeability GitHub is computing as unknown, and gives no rollup for a head with no checks", () => {
    const node = served(
      held({ mergeable: null }, ["check:10", "check:11", "status:lint"]),
    );
    expect(node.mergeable).toBe("UNKNOWN");
    expect(node).not.toHaveProperty("statusCheckRollup");
  });

  it("is not served when two checks of one name have no suite to tell them apart", () => {
    const run = (conclusion: string) => ({
      name: "ci",
      status: "completed",
      conclusion,
      head: HEAD,
      url: `https://ci.example/${conclusion}`,
      suite: null,
    });
    expect(refusal(held({ "check:20": run("failure") }))).toBe("served");
    expect(
      refusal(held({ "check:20": run("failure"), "check:21": run("success") })),
    ).toBe("not-held");
  });

  it("reads only its head's checks and statuses, so ones an earlier head kept without their links do not stop it", () => {
    const earlier = "c".repeat(40);
    const legacy = held({
      "check:5": { name: "ci", status: "completed", head: earlier },
      "check:6": { name: "ci", status: "completed", head: earlier },
      "status:old": { state: "failure", head: earlier },
    });
    expect(served(legacy).statusCheckRollup).toEqual(
      served(held()).statusCheckRollup,
    );
    // The same facts kept for the head itself hold its checks only in part.
    for (const [why, extra] of [
      [
        "a check without its link",
        { "check:5": { name: "x", head: HEAD, suite: "1" } },
      ],
      [
        "a check without its suite",
        { "check:5": { name: "x", head: HEAD, url: null } },
      ],
      [
        "a status without its link",
        { "status:old": { state: "failure", head: HEAD } },
      ],
    ] as const) {
      const node = heldOpenPull(held(extra), SLUG);
      expect([why, node.ok ? "served" : node.failure]).toEqual([
        why,
        {
          code: "not-held",
          reason: "the copy of PR #7 holds its checks only in part",
        },
      ]);
    }
  });

  it("does not treat a check or status without a head as a superseded fact", () => {
    for (const extra of [
      { "check:12": { name: "ci", head: null } },
      { "status:old": { state: "failure", head: null } },
    ])
      expect(refusal(held(extra))).toBe("not-held");
  });

  it("is malformed when a check or status it holds does not read", () => {
    for (const copy of [
      held({ "check:12": "a run" }),
      held({ "status:lint": 5 }),
      // Whatever else the copy lacks.
      held({ "check:12": "a run", mergeableHead: "d".repeat(40) }, ["closing"]),
      held({ "status:lint": 5, [PULL_READ_INCOMPLETE]: "page limit" }),
      held({ "check:12": "a run" }, ["headRef"]),
    ]) {
      const node = heldOpenPull(copy, SLUG);
      expect(node.ok ? "served" : node.failure).toEqual({
        code: "malformed",
        reason: "a check or status of PR #7 does not read",
      });
    }
  });

  it("is not served when the copy holds it only in part", () => {
    const partial: Array<[string, HubHeld]> = [
      [
        "a check kept before its link was",
        held({ "check:12": { name: "x", head: HEAD } }),
      ],
      ["no thread inventory", held({}, ["threadInventory"])],
      ["no closing references", held({}, ["closing"])],
      ["no mergeability", held({}, ["mergeable"])],
      ["no update time", held({}, ["updatedAt"])],
      ["no head repository", held({}, ["headRepo"])],
      ["no assignees", held({}, ["assignees"])],
    ];
    for (const [why, copy] of partial)
      expect([why, refusal(copy)]).toEqual([why, "not-held"]);
  });

  it("serves every check on its head past one page of the query, as a direct read of them all lists them", () => {
    // 150 jobs beside the copy's own check and status, one failing past the first hundred.
    const jobs = Array.from({ length: 150 }, (_, i) => ({
      name: `job ${i}`,
      url: `https://ci.example/job/${i}`,
      conclusion: i === 120 ? "failure" : "success",
    }));
    const checks = Object.fromEntries(
      jobs.map((job, i) => [
        `check:${1000 + i}`,
        { ...job, status: "completed", head: HEAD, suite: "3" },
      ]),
    );
    const fromQuery = listedPullRequest({
      ...queried,
      headRef: {
        target: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false },
              nodes: [
                ...queried.headRef.target.statusCheckRollup.contexts.nodes,
                ...jobs.map((job) => ({
                  __typename: "CheckRun",
                  name: job.name,
                  detailsUrl: job.url,
                  conclusion: job.conclusion.toUpperCase(),
                })),
              ],
            },
          },
        },
      },
    });
    if (!fromQuery.ok) throw new Error(fromQuery.failure.reason);
    for (const hold of [{}, { [PULL_READ_INCOMPLETE]: false }]) {
      const node = served(held({ ...checks, ...hold }));
      expect(node.statusCheckRollup).toHaveLength(152);
      const listed = listedOpen([node], READ);
      expect(listed.ok && listed.value[0]).toMatchObject({
        failingChecks: true,
        checksState: "FAILURE:1,SUCCESS:151",
        checkRollup: expect.any(String),
      });
      expect(listed).toEqual(listedOpen([fromQuery.value], READ));
    }
  });

  it("serves every status context on its head past one page of the query, as a direct read of them all lists them", () => {
    // 120 statuses beside the copy's own check and status, one failing past the first hundred.
    const contexts = Array.from({ length: 120 }, (_, i) => ({
      context: `status ${i}`,
      url: `https://lint.example/status/${i}`,
      state: i === 110 ? "failure" : "success",
    }));
    const statuses = Object.fromEntries(
      contexts.map((status) => [
        `status:${status.context}`,
        { state: status.state, head: HEAD, url: status.url },
      ]),
    );
    const fromQuery = listedPullRequest({
      ...queried,
      headRef: {
        target: {
          statusCheckRollup: {
            contexts: {
              pageInfo: { hasNextPage: false },
              nodes: [
                ...queried.headRef.target.statusCheckRollup.contexts.nodes,
                ...contexts.map((status) => ({
                  __typename: "StatusContext",
                  context: status.context,
                  targetUrl: status.url,
                  state: status.state.toUpperCase(),
                })),
              ],
            },
          },
        },
      },
    });
    if (!fromQuery.ok) throw new Error(fromQuery.failure.reason);
    for (const hold of [{}, { [PULL_READ_INCOMPLETE]: false }]) {
      const node = served(held({ ...statuses, ...hold }));
      expect(node.statusCheckRollup).toHaveLength(122);
      const listed = listedOpen([node], READ);
      expect(listed.ok && listed.value[0]).toMatchObject({
        failingChecks: true,
        checksState: "FAILURE:1,SUCCESS:121",
      });
      expect(listed).toEqual(listedOpen([fromQuery.value], READ));
    }
  });

  it("counts every unresolved thread of its inventory past one page of the query", () => {
    const threads = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `thread:L${i}`,
        { resolved: i < 100 },
      ]),
    );
    // T1 and the twenty past the first hundred.
    for (const hold of [{}, { [PULL_READ_INCOMPLETE]: false }])
      expect(served(held({ ...threads, ...hold })).unresolvedThreads).toBe(21);
  });

  it("is not served past one page of the query when the hub held its read at its limits or the copy lacks what the query reads, and is malformed when a fact does not read", () => {
    const run = (i: number) => ({
      name: `job ${i}`,
      status: "completed",
      conclusion: "success",
      head: HEAD,
      url: `https://ci.example/job/${i}`,
      suite: "3",
    });
    const checks = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [`check:${1000 + i}`, run(i)]),
    );
    const threads = Object.fromEntries(
      Array.from({ length: 120 }, (_, i) => [
        `thread:L${i}`,
        { resolved: false },
      ]),
    );
    const twin = { ...run(0), suite: null };
    for (const [why, copy, code] of [
      [
        "a read held at its limits",
        held({ ...checks, [PULL_READ_INCOMPLETE]: "fact cap" }),
        "not-held",
      ],
      [
        "threads held at its limits",
        held({ ...threads, [PULL_READ_INCOMPLETE]: "page cap" }),
        "not-held",
      ],
      ["no thread inventory", held(threads, ["threadInventory"]), "not-held"],
      [
        "a check on its head without its link",
        held({
          ...checks,
          "check:2000": { name: "x", head: HEAD, suite: "3" },
        }),
        "not-held",
      ],
      [
        "a status on its head without its link",
        held({ ...checks, "status:old": { state: "failure", head: HEAD } }),
        "not-held",
      ],
      [
        "two suiteless checks of one name",
        held({ ...checks, "check:2000": twin, "check:2001": twin }),
        "not-held",
      ],
      [
        "a check that does not read",
        held({ ...checks, "check:2000": 5 }),
        "malformed",
      ],
      [
        "a thread that does not read",
        held({ ...threads, "thread:X": "open" }),
        "malformed",
      ],
    ] as const)
      expect([why, refusal(copy)]).toEqual([why, code]);
  });

  it("is not served when the copy closed or merged it, though the repository still lists it open", () => {
    expect(refusal(held({ state: "closed" }))).toBe("not-held");
    expect(refusal(held({ merged: true }))).toBe("not-held");
    expect(refusal({ ...held(), open: false })).toBe("not-held");
  });

  it("is not served when its mergeability was read for another head than the one it holds", () => {
    // A push the copy took after its read: the old head's conflict is not the new head's.
    expect(refusal(held({ head: "d".repeat(40), mergeable: false }))).toBe(
      "not-held",
    );
    expect(refusal(held({}, ["mergeableHead"]))).toBe("not-held");
  });

  it("is malformed when a fact it holds does not read", () => {
    expect(refusal(held({ draft: "no" }))).toBe("malformed");
    expect(refusal(held({ closing: { refs: "none" } }))).toBe("malformed");
  });
});

describe("a merged pull request from the hub's copy", () => {
  const MERGED_AT = "2026-11-30T12:00:00Z";
  const merge = (
    extra: Record<string, unknown> = {},
    without: string[] = [],
  ) => ({
    ...held(
      {
        state: "closed",
        merged: true,
        mergedAt: MERGED_AT,
        mergeCommit: "b".repeat(40),
        ...extra,
      },
      without,
    ),
    open: false,
  });
  const code = (copy: HubHeld, withLabels = true) => {
    const read = heldMerge(copy, withLabels);
    return read.ok ? "served" : read.failure.code;
  };

  it("lists as the merged listing gives it, its labels and description only where the listing reads them, and no update time", () => {
    const listed = {
      number: 7,
      url: `https://github.com/${SLUG}/pull/7`,
      title: "Bump a dependency",
      head: "renovate/dep",
      headOid: "a".repeat(40),
      mergeOid: "b".repeat(40),
      mergedAt: MERGED_AT,
      createdAt: AT,
    };
    expect(heldMerge(merge(), true)).toEqual({
      ok: true,
      value: { ...listed, labels: ["dependencies", "drive"], body: "" },
    });
    expect(heldMerge(merge(), false)).toEqual({ ok: true, value: listed });
    const mergeOid = "c".repeat(40);
    expect(heldMerge(merge({ mergeCommit: mergeOid }), false)).toEqual({
      ok: true,
      value: { ...listed, mergeOid },
    });
  });

  it("is not served when the copy holds it open, unmerged or in part, and is malformed when a fact does not read", () => {
    expect(code({ ...merge(), open: true })).toBe("not-held");
    expect(code(merge({ merged: false }))).toBe("not-held");
    expect(code(merge({}, ["mergedAt"]))).toBe("not-held");
    expect(code(merge({}, ["labels"]))).toBe("not-held");
    expect(code(merge({}, ["labels"]), false)).toBe("served");
    expect(code(merge({}, ["mergeCommit"]))).toBe("not-held");
    // A copy without the head commit cannot match the pull request's branch.
    expect(code(merge({}, ["head"]))).toBe("not-held");
    expect(code(merge({ head: 7 }))).toBe("malformed");
    // A copy with no description is not one with an empty description.
    expect(code(merge({}, ["body"]))).toBe("not-held");
    expect(code(merge({}, ["body"]), false)).toBe("served");
    expect(code(merge({ labels: "drive" }))).toBe("malformed");
    expect(code(merge({ title: 7 }))).toBe("malformed");
    expect(code(merge({ mergedAt: "yesterday" }))).toBe("malformed");
    expect(code(merge({ body: 7 }))).toBe("malformed");
    expect(code(merge({ body: 7 }), false)).toBe("served");
  });

  describe("held at the hub's fixed limits", () => {
    const capped = () => merge({ [PULL_READ_INCOMPLETE]: "fact cap" });
    /** `copy` with `names` written by an earlier read than the hold's. */
    const earlier = (copy: HubHeld, names: readonly string[]) => {
      for (const name of names) {
        const one = copy.facts[name];
        if (one !== undefined)
          copy.facts[name] = { ...one, confirmedAt: 0, copiedAt: 0 };
      }
      return copy;
    };
    /** `copy` with `names` values written by a webhook after the hold's read. */
    const replaced = (copy: HubHeld, names: readonly string[]) => {
      for (const name of names) {
        const one = copy.facts[name];
        if (one !== undefined) copy.facts[name] = { ...one, copiedAt: 2 };
      }
      return copy;
    };

    it("is served as the merged listing gives it when the read that held it confirmed every fact the listing reads", () => {
      expect(heldMerge(capped(), true)).toEqual(heldMerge(merge(), true));
      expect(heldMerge(capped(), false)).toEqual(heldMerge(merge(), false));
    });

    it("lists its comments on the forge, since an earlier read may have left them behind", () => {
      expect(heldComments(merge())).not.toBeNull();
      expect(heldComments(capped())).toBeNull();
    });

    it("is not served when a fact the listing reads was confirmed by another read than the hold's, or the hold by none", () => {
      for (const name of [
        "url",
        "title",
        "headRef",
        "created",
        "merged",
        "mergedAt",
        "mergeCommit",
        "head",
        "labels",
        "body",
      ])
        expect(heldMerge(earlier(capped(), [name]), true)).toEqual({
          ok: false,
          failure: expect.objectContaining({
            code: "not-held",
            reason: "the copy of PR #7 is incomplete (fact cap)",
          }),
        });
      // Labels and description are not read where the listing reads none.
      expect(code(earlier(capped(), ["labels", "body"]), false)).toBe("served");
      const unconfirmed = capped();
      unconfirmed.facts[PULL_READ_INCOMPLETE] = {
        value: "fact cap",
        confirmedAt: null,
      };
      expect(code(unconfirmed)).toBe("not-held");
      expect(code(capped(), true)).toBe("served");
    });

    it("is not served when a fact the listing reads was written after the hold's read, even though an earlier read confirmed it", () => {
      for (const name of [
        "url",
        "title",
        "headRef",
        "created",
        "merged",
        "mergedAt",
        "mergeCommit",
        "head",
        "labels",
        "body",
      ])
        expect(heldMerge(replaced(capped(), [name]), true)).toEqual({
          ok: false,
          failure: expect.objectContaining({
            code: "not-held",
            reason: "the copy of PR #7 is incomplete (fact cap)",
          }),
        });
      expect(code(replaced(capped(), ["labels", "body"]), false)).toBe(
        "served",
      );
    });

    it("is not served when a fact it holds does not read, or it is missing, open or unmerged", () => {
      for (const extra of [
        { title: 7 },
        { mergedAt: "yesterday" },
        { labels: "drive" },
        { body: 7 },
        { head: 7 },
      ])
        expect(
          code(merge({ [PULL_READ_INCOMPLETE]: "fact cap", ...extra })),
        ).toBe("malformed");
      expect(
        code(merge({ [PULL_READ_INCOMPLETE]: "fact cap" }, ["mergeCommit"])),
      ).toBe("not-held");
      expect(code({ ...capped(), open: true })).toBe("not-held");
      expect(
        code(merge({ [PULL_READ_INCOMPLETE]: "fact cap", merged: false })),
      ).toBe("not-held");
    });
  });
});

describe("a pull request's comments from the hub's copy", () => {
  it("list as the comment listing lists them", () => {
    const listed = restComment({
      databaseId: 701,
      fullDatabaseId: "701",
      url: `https://github.com/${SLUG}/pull/7#issuecomment-701`,
      createdAt: AT,
      updatedAt: AT,
      authorAssociation: "NONE",
      body: "a ledger",
      author: { __typename: "Bot", login: "drive-bot" },
    });
    expect(listed).not.toBeNull();
    expect(heldComments(held())).toEqual([listed as Record<string, unknown>]);
  });

  it("serves associations as metadata without certifying comment authors", () => {
    for (const association of ["CONTRIBUTOR", "MEMBER", null]) {
      const comments = heldComments(
        held({
          "comment:702": {
            author: "maintainer",
            association,
            body: "a ledger",
            createdAt: AT,
            updatedAt: AT,
            url: null,
          },
        }),
      );
      expect(comments).toHaveLength(2);
      expect(comments?.at(-1)?.authorRepositoryWriter).toBeUndefined();
    }
  });

  it("are not served when the copy holds none of them, or one without its link", () => {
    expect(heldComments(held({ commentsHeld: false }))).toBeNull();
    expect(
      heldComments(
        held({
          "comment:702": { author: "a", body: "old", association: null },
        }),
      ),
    ).toBeNull();
  });
});

describe("a pull request whose drive may run", () => {
  const running = stoppedLedger(7, undefined);
  running.driver = { ...running.driver, state: "running" };
  const body = (text: string) => ({
    id: 1,
    body: text,
    user: { login: "maintainer" },
    author_association: "MEMBER",
    updated_at: AT,
  });
  it("is one whose ledger runs, is held elsewhere, or whose comments are not held", () => {
    expect(mayBeActive([ledgerComment(1, running)], null)).toBe(true);
    expect(mayBeActive([ledgerComment(1, stoppedLedger(7, 11))], null)).toBe(
      true,
    );
    expect(mayBeActive(null, null)).toBe(true);
    expect(
      mayBeActive([ledgerComment(1, stoppedLedger(7, undefined))], null),
    ).toBe(false);
    expect(mayBeActive([], null)).toBe(false);
  });

  it("is one whose ledger does not read: a damaged body or a version this reader does not know", () => {
    const ledgerData = (data: string) =>
      `<!-- drive-pr-ledger -->\n<!-- drive-pr-ledger-data\n${data}\n-->`;
    // A damaged body is an unreadable drive, not evidence that none runs.
    expect(
      mayBeActive([body(ledgerData('{"driver":{"state":"stopped"}}'))], null),
    ).toBe(true);
    expect(
      mayBeActive(
        [
          body(
            ledgerData('{"ledgerVersion":999,"driver":{"state":"stopped"}}'),
          ),
        ],
        null,
      ),
    ).toBe(true);
    // A comment that opens no ledger marker leaves nothing that could run.
    expect(mayBeActive([body("A conversation comment.")], null)).toBe(false);
  });
});
