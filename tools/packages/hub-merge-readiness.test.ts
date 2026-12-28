import { expect, test } from "bun:test";
import { readReadiness } from "../../packages/hub/src/intake/github-readiness.ts";
import { BASE, HEAD } from "./hub-intake-fixture.ts";
import { list } from "./hub-read-fixture.ts";
import { postgresAddress } from "./recovery-log/postgres-fixture.ts";

import {
  BASE_TREE,
  HEAD_TREE,
  NEXT_HEAD,
  answer,
  check,
  establishReady,
  policy,
  pull,
  setup,
  threads,
} from "./hub-merge-readiness-fixture.ts";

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

test.skipIf(!postgresAddress)(
  "readiness counts change areas from the catalog at the comparison's base",
  async () => {
    await using run = await setup(true);
    run.setCatalog(`areas:
  source:
    paths: ["src/**"]
    reviewRisk: high
  ci:
    paths: [".github/**"]
    reviewRisk: high
`);
    await establishReady(run);
    // The renamed file is in both high-risk areas and counts once.
    expect(run.files()?.areas).toEqual({
      state: "known",
      revision: BASE,
      areas: [
        { area: "source", additions: 2, deletions: 1, highRisk: true },
        { area: "ci", additions: 2, deletions: 1, highRisk: true },
      ],
      highRisk: { additions: 2, deletions: 1 },
    });
    expect(run.row()?.changeAreas).toMatchObject({
      headSha: HEAD,
      state: "known",
      highRiskAdditions: 2,
      highRiskDeletions: 1,
    });
    run.setCatalog(null);
    await run.read();
    expect(run.files()?.areas).toEqual({
      state: "unknown",
      reason: "no-declaration",
    });
    expect(run.row()?.changeAreas).toEqual({
      headSha: HEAD,
      state: "unknown",
      reason: "no-declaration",
    });
  },
);

test.skipIf(!postgresAddress)(
  "a failed read of the change areas is asked again for the same comparison",
  async () => {
    await using run = await setup(true);
    run.setCatalog('areas:\n  source:\n    paths: ["src/**"]\n');
    run.failCatalog(true);
    await establishReady(run);
    expect(run.files()?.areas).toEqual({
      state: "unknown",
      reason: "declaration-unread",
    });
    run.failCatalog(false);
    await run.read();
    expect(run.files()?.areas).toMatchObject({
      state: "known",
      revision: BASE,
    });
    expect(run.row()?.changeAreas).toMatchObject({
      headSha: HEAD,
      state: "known",
    });
  },
);
