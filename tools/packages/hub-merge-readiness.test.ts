import { protectedPaths } from "../../packages/hub/src/work/merge-controls.ts";
import { expect, test } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import {
  createGithubReader,
  createPullLister,
  createSourceRefresher,
} from "../../packages/hub/src/intake/index.ts";
import {
  openPostgresRecoveryCoordinator,
  openPostgresRecoveryLog,
} from "../../packages/hub/src/recovery-log/postgres.ts";
import {
  attemptOnHub,
  opened,
  pullRequest,
  push,
  pushed,
} from "./hub-effects-fixture.ts";
import { BASE, FORGE, HEAD, openBindings } from "./hub-intake-fixture.ts";
import { list, PULL, pullData, REPOSITORY } from "./hub-read-fixture.ts";
import {
  postgresAddress,
  recoveryDatabase,
} from "./recovery-log/postgres-fixture.ts";

const slug = "sample/widgets";
const repository = { ...REPOSITORY, owner: "sample", name: "widgets" };
const repositories = [{ repositoryId: repository.repositoryId, repoId: slug }];
const workId = `pull:${FORGE}:${repository.repositoryId}:7`;
const NEXT_HEAD = "9".repeat(40);
const BASE_TREE = "4".repeat(40);
const HEAD_TREE = "5".repeat(40);
type ComparedFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
};
const policy = "ci:\n  required_checks: [gates]\n";
type Reply = (
  variables: Record<string, unknown>,
) => Response | Promise<Response>;

const threads = (resolved: readonly boolean[] = [], next?: string) => ({
  ...list(
    resolved.map((isResolved, index) => ({
      isResolved,
      id: `thread-${index}`,
    })),
    next,
  ),
  totalCount: resolved.length + (next ? 1 : 0),
});

const pull = ({
  baseRef = { target: { oid: BASE } },
  ...more
}: {
  baseRef?: { target: { oid: string } } | null;
  [key: string]: unknown;
} = {}) => ({
  ...pullData({
    reviewDecision: null,
    reviewThreads: threads(),
    mergeable: "MERGEABLE",
    headTreeRef: { target: { oid: HEAD, tree: { oid: HEAD_TREE } } },
    headRef: {
      target: { oid: HEAD, statusCheckRollup: { contexts: list([check()]) } },
    },
    ...more,
  }),
  baseRef,
});

function check(conclusion = "SUCCESS", databaseId = 12) {
  return {
    __typename: "CheckRun",
    databaseId,
    name: "gates",
    isRequired: true,
    startedAt:
      conclusion === "PENDING"
        ? null
        : databaseId === 12
          ? "2026-12-16T11:00:00Z"
          : "2026-12-16T12:00:00Z",
    status: conclusion === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
    conclusion,
    checkSuite: { app: { slug: "github-actions" } },
  };
}

test.each([
  [
    "enabled: true\n    prefix: 'ops:'",
    ["jig:hold", "ops:hold", "checks:held"],
  ],
  ["enabled: false\n    prefix: 'ops:'", ["jig:hold", "checks:held"]],
  ["prefix: 'ops:'", ["jig:hold", "checks:held"]],
  ["enabled: 'true'\n    prefix: 'ops:'", null],
  ["enabled: 1\n    prefix: 'ops:'", null],
  ["enabled:\n    prefix: 'ops:'", ["jig:hold", "checks:held"]],
  ["enabled: true\n    prefix: 'ops,team:'", null],
  ["enabled: true\n    prefix: ' ops:'", null],
  ["enabled: true\n    prefix: 'ops: '", null],
])("reads the merge policy hold labels for %j", (labels, expected) => {
  const { policy } = readReadiness(pull(), {
    __typename: "Blob",
    oid: "c".repeat(40),
    text: `ci:\n  hold_label: 'checks:held'\ndispatch:\n  labels:\n    ${labels}\n`,
    isTruncated: false,
  });
  if (expected === null) expect(policy).toBeNull();
  else expect(policy?.holdLabels).toEqual(expected);
});

test("readiness keeps checks and review threads beyond the first hundred", () => {
  const checks = Array.from({ length: 101 }, (_, index) =>
    check("SUCCESS", index + 1),
  );
  const threads = Array.from({ length: 101 }, (_, index) => ({
    id: `thread-${index}`,
    isResolved: true,
  }));
  const many = readReadiness(
    pull({
      reviewThreads: {
        nodes: threads,
        totalCount: threads.length,
        pageInfo: { hasNextPage: false, endCursor: null },
      },
      headRef: {
        target: {
          oid: HEAD,
          statusCheckRollup: {
            contexts: {
              nodes: checks,
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
    policy,
  );
  expect(many.checks).toHaveLength(101);
  expect(many.threadsComplete).toBe(true);
});

function answer(
  pullRequest: ReturnType<typeof pull> | null,
  configuredPolicy: string | null = policy,
  errors?: readonly object[],
): Response {
  return Response.json({
    ...(errors ? { errors } : {}),
    data: {
      repository: {
        databaseId: Number(repository.repositoryId),
        owner: { databaseId: Number(repository.ownerId) },
        nameWithOwner: slug,
        pullRequest: pullRequest && {
          ...pullRequest,
          baseRef: pullRequest.baseRef && {
            target: {
              oid: pullRequest.baseRef.target.oid,
              file:
                configuredPolicy === null
                  ? null
                  : {
                      object: {
                        __typename: "Blob",
                        oid: "c".repeat(40),
                        text: configuredPolicy,
                        isTruncated: false,
                      },
                    },
            },
          },
        },
      },
    },
  });
}

async function setup(compareFiles = false) {
  const database = await recoveryDatabase("hub", ["directory", "work"]);
  const recovery = {
    log: database.use(openPostgresRecoveryLog(database.login("writer"))),
    coordinator: database.use(
      openPostgresRecoveryCoordinator(database.login("operator")),
    ),
  };
  const on = await attemptOnHub({ recovery, repositories });
  const { hub, scratch, lease } = on;
  using ledger = on.open();
  expect(
    await ledger.perform(lease, push, async () => ({ applied: pushed })),
  ).toMatchObject({ state: "applied" });
  expect(
    await ledger.perform(lease, pullRequest, async () => ({ applied: opened })),
  ).toMatchObject({ state: "applied" });
  expect((await hub.hub.addPartition(PULL.partition)).ok).toBe(true);
  const { scope } = await openBindings();
  const governed = createHarness();
  const clock = { ...governed.clock, wallMs: scratch.clock.now };
  let reply: Reply = () => answer(pull());
  let requests = 0;
  let compareAnswer = {
    base_commit: { sha: BASE },
    merge_base_commit: { sha: BASE, commit: { tree: { sha: BASE_TREE } } },
    files: [
      {
        filename: "src/widget.ts",
        previous_filename: ".github/widget.ts",
        status: "renamed",
        additions: 2,
        deletions: 1,
      },
    ] as readonly ComparedFile[],
  };
  let comparison = () => answer(pull());
  const trees = new Map<string, unknown>();
  const treeReads: string[] = [];
  const transport = createGraphqlTransport({
    source: "github",
    key: TRACKER,
    token: () => "fake-read-only",
    requestId: () => uniqueRequestId("readiness-http"),
    clock,
    budget: governed.budget,
    store: governed.store,
    async fetch(url, init) {
      expect(new Headers(init.headers).get("authorization")).toBe(
        "Bearer fake-read-only",
      );
      if (init.method === "GET") {
        const commit = /\/git\/trees\/([a-f0-9]{40})\?recursive=1$/.exec(
          url,
        )?.[1];
        if (commit) {
          treeReads.push(commit);
          return trees.has(commit)
            ? Response.json(trees.get(commit))
            : new Response(null, { status: 404 });
        }
        expect(url).toBe(
          `https://api.github.com/repos/sample/widgets/compare/${BASE}...${HEAD}?per_page=1`,
        );
        return Response.json(compareAnswer);
      }
      const { variables, query } = JSON.parse(String(init.body));
      if (query.includes("query JigPullComparison")) return comparison();
      requests += 1;
      if (query.includes("query JigPullCheckReplay")) return reply(variables);
      expect(query).toContain("query JigPullReadiness");
      for (const required of [
        "statusCheckRollup",
        "reviewThreads",
        "isResolved",
        "reviewDecision",
        "headRefOid",
        "baseRefOid",
        'file(path: ".config/jig.yaml")',
      ])
        expect(query).toContain(required);
      return reply(variables);
    },
  });
  const newReader = () =>
    createGithubReader({
      forgeId: FORGE,
      repositories: [repository],
      scope,
      governed: { ...governed, clock },
      transport: transport.send,
      key: TRACKER,
      requestId: () => uniqueRequestId("readiness"),
      comparisonFiles: compareFiles,
      tracksReadiness: (repo, number) =>
        hub.hub.tracksPullReadiness(repo, number),
    });
  let reader = newReader();
  const read = (elapsedMs = 1_000) => {
    scratch.advance(elapsedMs);
    const refresher = createSourceRefresher({
      storage: hub.hub,
      readers: [reader],
      nowMs: scratch.clock.now,
      maxReads: 1,
    });
    const lister = createPullLister({
      targets: () =>
        hub.hub.capturePullsToRead(PULL.partition, slug, scratch.clock.now()),
      refresher,
      reader,
      onDefect: (defect) => {
        throw new Error(JSON.stringify(defect));
      },
    });
    return lister.list(repository.repositoryId, new AbortController().signal);
  };
  const row = () => {
    const result = createRecoveredWorkProjection({
      storage: hub.hub,
      repositories,
      now: scratch.clock.now,
    })["work.show"](
      { workId },
      {
        access: {
          instanceId: "hub",
          principalId: "viewer",
          principalKind: "human",
          audience: "browser",
          grantRevision: 1,
          grantExpiresAtMs: Number.MAX_SAFE_INTEGER,
          scopeDigest: "fixture",
          repositories: [slug],
          capabilities: ["work.read"],
          fleetScope: "none",
          teamIds: [],
          visibleHostIds: [],
        },
        signal: new AbortController().signal,
      },
    );
    return result instanceof Promise || !result.ok
      ? undefined
      : result.value.row;
  };
  return {
    hub,
    read,
    row,
    get requests() {
      return requests;
    },
    files: () =>
      hub.hub.workItem(workId, [repository.repositoryId])?.pullJudgment
        ?.changedFiles,
    protectedPaths: () =>
      protectedPaths(
        hub.hub.workItem(workId, [repository.repositoryId])?.pullJudgment
          ?.files,
      )?.paths,
    trees,
    treeReads,
    mergeBase: (sha: string) => {
      compareAnswer = {
        ...compareAnswer,
        merge_base_commit: { ...compareAnswer.merge_base_commit, sha },
      };
    },
    setFiles: (files: readonly ComparedFile[]) => {
      compareAnswer = { ...compareAnswer, files };
      // The scripted forge changes the files of the same immutable commits.
      // Use a cold reader to exercise the answer each time.
      reader = newReader();
    },
    forget: () => {
      reader = newReader();
    },
    setComparison: (next: typeof comparison) => {
      comparison = next;
    },
    setReply: (next: Reply) => {
      reply = next;
    },
    async [Symbol.asyncDispose]() {
      await on[Symbol.asyncDispose]();
      await database[Symbol.asyncDispose]();
    },
  };
}

async function establishReady(
  run: Awaited<ReturnType<typeof setup>>,
  elapsedMs?: number,
) {
  await run.read(elapsedMs);
  expect(run.row()).toMatchObject({
    mergeReadiness: "ready",
    mergeTarget: { headSha: HEAD, baseSha: BASE },
  });
}

test.skipIf(!postgresAddress)(
  "checks from the wrong commit on the first page retire readiness",
  async () => {
    await using run = await setup();
    await establishReady(run);
    run.setReply(() =>
      answer(
        pull({
          headRef: {
            target: {
              oid: NEXT_HEAD,
              statusCheckRollup: { contexts: list([check()]) },
            },
          },
        }),
      ),
    );
    await run.read();
    expect(run.row()?.mergeReadiness).toBe("checking");
  },
);

test.skipIf(!postgresAddress)(
  "a head moving between pages retires the earlier readiness",
  async () => {
    await using run = await setup();
    await establishReady(run);
    run.setReply(({ threads: cursor }) =>
      answer(
        cursor
          ? pull({
              headRefOid: NEXT_HEAD,
              headRef: {
                target: {
                  oid: NEXT_HEAD,
                  statusCheckRollup: { contexts: list([check()]) },
                },
              },
            })
          : pull({ reviewThreads: threads([], "next") }),
      ),
    );
    await run.read();
    expect(run.row()?.mergeReadiness).toBe("checking");
    run.setReply(({ threads: cursor }) =>
      answer(
        pull({
          reviewThreads: cursor ? threads([true]) : threads([true], "next"),
        }),
      ),
    );
    await run.read();
    expect(run.row()?.mergeReadiness).toBe("checking");
    run.setReply(() =>
      answer(
        pull({
          headRefOid: NEXT_HEAD,
          headRef: { target: { oid: NEXT_HEAD, statusCheckRollup: null } },
        }),
      ),
    );
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      mergeTarget: { headSha: NEXT_HEAD },
      ciStatus: "queued",
    });
  },
);

test.skipIf(!postgresAddress)(
  "a base branch without a policy file is read whole",
  async () => {
    await using run = await setup();
    const path = ["repository", "pullRequest", "baseRef", "target", "file"];
    const unanswered = (type: string) => () =>
      answer(pull(), null, [{ type, path }]);
    // GitHub reports a path that the commit does not hold as an error.
    run.setReply(unanswered("NOT_FOUND"));
    await establishReady(run);
    run.setReply(unanswered("FORBIDDEN"));
    await run.read();
    expect(run.row()?.mergeReadiness).not.toBe("ready");
  },
);

test.skipIf(!postgresAddress)(
  "a rerun turning red changes readiness at the same head",
  async () => {
    await using run = await setup();
    await establishReady(run);
    const rerun = (status: string) =>
      answer(
        pull({
          headRef: {
            target: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: list([check(), check(status, 13)]),
              },
            },
          },
        }),
      );
    run.setReply(() => rerun("PENDING"));
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      ciStatus: "queued",
    });
    run.setReply(() => rerun("FAILURE"));
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      ciStatus: "failed",
      mergeTarget: { headSha: HEAD },
    });
  },
);

test.skipIf(!postgresAddress)(
  "readiness follows the tip of the base branch",
  async () => {
    await using run = await setup();
    await establishReady(run);
    // GitHub keeps naming the base the head was last pushed against.
    run.setReply(() =>
      answer(pull({ baseRef: { target: { oid: NEXT_HEAD } } })),
    );
    const before = run.requests;
    await run.read();
    expect(run.requests - before).toBe(1);
    expect(run.row()?.mergeReadiness).toBe("checking");
    // The test merge names the current tip and the same head in its parents.
    run.setReply(() =>
      answer(
        pull({
          baseRef: { target: { oid: NEXT_HEAD } },
          potentialMergeCommit: {
            parents: { nodes: [{ oid: NEXT_HEAD }, { oid: HEAD }] },
          },
        }),
      ),
    );
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "ready",
      mergeTarget: { headSha: HEAD, baseSha: NEXT_HEAD },
    });
    run.setReply(() => answer(pull({ baseRef: null })));
    await run.read();
    expect(run.row()?.mergeReadiness).toBe("checking");
  },
);

test.skipIf(!postgresAddress)(
  "a check that is not required withholds nothing",
  async () => {
    await using run = await setup();
    const optional = (state: string) =>
      answer(
        pull({
          mergeStateStatus: state,
          headRef: {
            target: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: list([
                  check(),
                  { ...check("FAILURE", 13), name: "lint", isRequired: false },
                ]),
              },
            },
          },
        }),
      );
    run.setReply(() => optional("UNSTABLE"));
    await establishReady(run);
    run.setReply(() => optional("BLOCKED"));
    await run.read();
    expect(run.row()?.mergeReadiness).toBe("checking");
  },
);

test.skipIf(!postgresAddress)(
  "a newly unresolved thread blocks readiness",
  async () => {
    await using run = await setup();
    await establishReady(run);
    run.setReply(() => answer(pull({ reviewThreads: threads([false]) })));
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      unresolvedThreadCount: 1,
      reason: expect.stringContaining("review threads to be resolved"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "a late failed check beyond the first page blocks readiness",
  async () => {
    await using run = await setup();
    const headPage = (contexts: ReturnType<typeof list>) => ({
      target: { oid: HEAD, statusCheckRollup: { contexts } },
    });
    const first = headPage(list([check()], "checks-next"));
    const last = headPage(list([check("FAILURE", 13)]));
    run.setReply(({ checks, check0 }) =>
      answer(
        pull(
          check0 === null
            ? { checkPage0: first, checkPage1: last }
            : { headRef: checks ? last : first },
        ),
      ),
    );
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      ciStatus: "failed",
      blockerKinds: ["ci-failing"],
      reason: expect.stringContaining("a failed check to be repaired"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "a check page that cannot be read leaves readiness unknown",
  async () => {
    await using run = await setup();
    await establishReady(run);
    const before = run.requests;
    run.setReply(({ checks }) => {
      if (checks === "checks-next") return new Response(null, { status: 403 });
      return answer(
        pull({
          headRef: {
            target: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: list([check()], "checks-next"),
              },
            },
          },
        }),
      );
    });
    await run.read();
    expect(run.requests - before).toBe(2);
    expect(run.row()).toMatchObject({
      mergeReadiness: "checking",
      reason: expect.stringContaining("fresh facts from GitHub"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "readiness follows a thread beyond the first page",
  async () => {
    await using run = await setup();
    let resolved = true;
    run.setReply(({ threads: cursor }) =>
      answer(
        pull({
          reviewThreads: threads(
            cursor ? [resolved] : [],
            cursor ? undefined : "threads-next",
          ),
        }),
      ),
    );
    await establishReady(run);
    resolved = false;
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      unresolvedThreadCount: 1,
      reason: expect.stringContaining("review threads to be resolved"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "a thread page that cannot be read leaves readiness unknown",
  async () => {
    await using run = await setup();
    await establishReady(run);
    const before = run.requests;
    run.setReply(({ threads: cursor }) =>
      cursor === "threads-next"
        ? new Response(null, { status: 403 })
        : answer(pull({ reviewThreads: threads([], "threads-next") })),
    );
    await run.read();
    expect(run.requests - before).toBe(2);
    expect(run.row()).toMatchObject({
      mergeReadiness: "checking",
      reason: expect.stringContaining("fresh facts from GitHub"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "a cut-short check page cannot keep a ready verdict",
  async () => {
    await using run = await setup();
    await establishReady(run);
    run.setReply(() =>
      answer(
        pull({
          headRef: {
            target: {
              oid: HEAD,
              statusCheckRollup: { contexts: list([check()], "cut-short") },
            },
          },
        }),
      ),
    );
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "checking",
      reason: expect.stringContaining("fresh facts from GitHub"),
    });
  },
);

test.skipIf(!postgresAddress)(
  "a Hub restart keeps the comparison and original readiness expiry",
  async () => {
    await using run = await setup();
    await run.read();
    const original = run.row();
    expect(original).toMatchObject({
      mergeReadiness: "ready",
      mergeTarget: { headSha: HEAD, baseSha: BASE },
    });
    await run.hub.restart();
    expect(run.row()).toMatchObject({
      mergeReadiness: "ready",
      readinessExpiresAtMs: original?.readinessExpiresAtMs,
    });
    const before = run.requests;
    await run.read();
    expect(run.requests - before).toBe(1);
  },
);

for (const missing of ["403", "null"] as const) {
  test.skipIf(!postgresAddress)(
    `GitHub returning ${missing} retires readiness`,
    async () => {
      await using run = await setup();
      await establishReady(run);
      run.setReply(() =>
        missing === "403" ? new Response("", { status: 403 }) : answer(null),
      );
      await run.read();
      expect(run.row()).toMatchObject({
        mergeReadiness: "checking",
        reason: expect.stringContaining("fresh facts from GitHub"),
      });
    },
  );
}

test.skipIf(!postgresAddress)(
  "a pull waiting for approval says so between its slower polls",
  async () => {
    await using run = await setup();
    run.setReply(() => answer(pull({ reviewDecision: "REVIEW_REQUIRED" })));
    await run.read();
    // Six and a half minutes of passes: one slower poll and the wait for it.
    for (let pass = 0; pass < 13; pass += 1) {
      await run.read(30_000);
      expect(run.row()).toMatchObject({
        mergeReadiness: "blocked",
        blockerKinds: ["review-needed"],
      });
    }
    expect(run.requests).toBe(2);
  },
);

test.skipIf(!postgresAddress)(
  "a green reviewer check needs a witness for this head",
  async () => {
    await using run = await setup();
    const configured =
      policy +
      "review:\n  reviewer_app: reviewer\ndispatch:\n  labels:\n    enabled: true\n    prefix: 'ops:'\n";
    const config = (head: string, hold = false) =>
      answer(
        pull({
          labels: list(hold ? [{ name: "ops:hold" }] : []),
          headRef: {
            target: {
              oid: HEAD,
              statusCheckRollup: {
                contexts: list([
                  check(),
                  {
                    ...check("SUCCESS", 14),
                    name: "AI review",
                    isRequired: false,
                    checkSuite: { app: { slug: "reviewer" } },
                  },
                ]),
              },
            },
          },
          witnessComments: list([
            {
              body: `<!-- ai-code-review -->\n<!-- ai-reviewed-sha: ${head} -->`,
              author: { __typename: "Bot", login: "reviewer" },
              createdAt: "2026-12-16T12:00:00Z",
              updatedAt: "2026-12-16T12:00:00Z",
            },
          ]),
        }),
        configured,
      );
    run.setReply(() => config(NEXT_HEAD));
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      blockerKinds: ["review-needed"],
    });
    run.setReply(() => config(HEAD));
    // The review witness changed without a delivery. Let the quiet poll run.
    await establishReady(run, 300_000);
    run.setReply(() => config(HEAD, true));
    await run.read();
    expect(run.row()).toMatchObject({
      mergeReadiness: "blocked",
      blockerKinds: ["hold"],
    });
  },
);

test.skipIf(!postgresAddress)(
  "readiness keeps a complete pinned comparison including previous paths",
  async () => {
    await using run = await setup(true);
    await establishReady(run);
    expect(run.files()).toMatchObject({
      headSha: HEAD,
      baseSha: BASE,
      paths: ["src/widget.ts", ".github/widget.ts"],
      files: [
        {
          path: "src/widget.ts",
          previousPath: ".github/widget.ts",
          additions: 2,
          deletions: 1,
        },
      ],
    });
    run.setFiles(
      Array.from({ length: 300 }, (_, i) => ({
        filename: `src/${i}.ts`,
        previous_filename: `old/${i}.ts`,
        status: "renamed",
        additions: 0,
        deletions: 0,
      })),
    );
    await run.read();
    expect(run.files()).toBeUndefined();
    run.setFiles([]);
    run.setComparison(() =>
      answer(pull({ baseRef: { target: { oid: NEXT_HEAD } } })),
    );
    await run.read();
    expect(run.files()).toBeUndefined();
    expect(run.row()?.mergeReadiness).toBe("checking");
  },
);

test.skipIf(!postgresAddress)(
  "merge exemptions require ordinary Markdown modes on both sides of the comparison",
  async () => {
    await using run = await setup(true);
    const ordinary = "packages/front/guide.md";
    const link = "packages/front/link.md";
    const missing = "packages/front/incomplete.md";
    const added = "packages/front/new.md";
    const removed = "packages/front/removed.md";
    const module = "packages/dispatcher/module.md";
    const renamed = "packages/hub/renamed.md";
    const prior = "packages/hub/source.ts";
    const fixed = "packages/hub/hooks/guide.md";
    const odd = "packages/hub/odd\nname.md";
    const configured = await Bun.file(".config/jig.yaml").text();
    const paths = [ordinary, link, module, fixed, odd, missing];
    run.mergeBase("6".repeat(40));
    run.setFiles([
      ...paths.map((filename) => ({
        filename,
        status: "modified",
        additions: 1,
        deletions: 1,
      })),
      { filename: added, status: "added", additions: 1, deletions: 0 },
      { filename: removed, status: "removed", additions: 0, deletions: 1 },
      {
        filename: renamed,
        previous_filename: prior,
        status: "renamed",
        additions: 0,
        deletions: 0,
      },
    ]);
    const entries = (sha: string, before: boolean) => ({
      sha,
      truncated: false,
      tree: [
        ...paths.filter((path) => !before || path !== missing),
        ...(before ? [prior, removed] : [renamed, added]),
      ].map((path) => ({
        path,
        mode:
          path === module
            ? "160000"
            : path === link && before
              ? "120000"
              : "100644",
        type: path === module ? "commit" : "blob",
      })),
    });
    run.trees.set(BASE_TREE, entries(BASE_TREE, true));
    run.trees.set(HEAD_TREE, entries(HEAD_TREE, false));
    // The same commits are compared again once the policy exempts paths.
    const strict = configured.replaceAll(/^ +- "!.*\n/gm, "");
    run.setReply(() => answer(pull(), strict));
    await run.read();
    expect(run.treeReads).toEqual([]);
    run.setReply(() => answer(pull(), configured));
    await run.read();
    await run.read();
    expect(run.treeReads).toEqual([BASE_TREE, HEAD_TREE]);
    expect(run.protectedPaths()).toEqual([
      module,
      missing,
      link,
      fixed,
      odd,
      renamed,
      prior,
    ]);
    run.trees.set(HEAD_TREE, { sha: HEAD_TREE, truncated: true, tree: [] });
    run.forget();
    await run.read();
    expect(run.protectedPaths()).toBeUndefined();
  },
);

test.skipIf(!postgresAddress)(
  "ordinary src/hooks files are unprotected once regular-file modes are verified, while symlinks there stay protected",
  async () => {
    await using run = await setup(true);
    const regularHook = "src/hooks/useAuth.ts";
    const symlinkHook = "src/hooks/useLink.ts";
    const rootHook = "hooks/pre-commit";
    run.mergeBase("6".repeat(40));
    run.setFiles(
      [regularHook, symlinkHook, rootHook].map((filename) => ({
        filename,
        status: "added",
        additions: 1,
        deletions: 0,
      })),
    );
    run.trees.set(BASE_TREE, { sha: BASE_TREE, truncated: false, tree: [] });
    run.trees.set(HEAD_TREE, {
      sha: HEAD_TREE,
      truncated: false,
      tree: [
        { path: regularHook, mode: "100644", type: "blob" },
        { path: symlinkHook, mode: "120000", type: "blob" },
        { path: rootHook, mode: "100644", type: "blob" },
      ],
    });
    run.setReply(() =>
      answer(
        pull(),
        "pull_requests:\n  merge:\n    check: none\n    protected_paths: []\n",
      ),
    );
    await run.read();
    expect(run.treeReads).toEqual([BASE_TREE, HEAD_TREE]);
    expect(run.protectedPaths()).toEqual([rootHook, symlinkHook]);

    // A truncated recursive tree with no `!` exclusions keeps source-hook paths
    // protected rather than withholding merge evidence altogether.
    run.trees.set(HEAD_TREE, { sha: HEAD_TREE, truncated: true, tree: [] });
    run.forget();
    await run.read();
    expect(run.protectedPaths()).toEqual([rootHook, regularHook, symlinkHook]);
  },
);
