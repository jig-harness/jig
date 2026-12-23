import { expect, test } from "bun:test";
import { readReleaseInventory } from "../github-releases.ts";
import { type PageReader, type PageRequest, unread } from "../read.ts";

const repository = {
  owner: "demo",
  name: "widgets",
  ownerId: "9",
  repositoryId: "10",
};
const base = { baseBranch: "main", baseSha: "a".repeat(40) };

function fixture(
  response: (request: PageRequest) => Record<string, unknown>,
): PageReader {
  return {
    startedAtMs: 1,
    authorityGeneration: 1,
    async page(request) {
      return {
        ok: true,
        value: {
          authorityGeneration: 1,
          data: {
            repository: {
              databaseId: 10,
              owner: { databaseId: 9 },
              ...response(request),
            },
          },
        },
      };
    },
  };
}

const blob = (text: string) => ({
  __typename: "Blob",
  isTruncated: false,
  text,
});
const config = blob("changelog:\n  file: CHANGES.md\n  tag_prefix: '1'\n");
const changelog = blob(
  "# Changelog\n\n## [Unreleased]\n\n## [1.2.4]\n\n## [1.2.3]\n\n## [11.2.3]\n",
);

test("finds versions still needing a tag after reading more than a thousand tags", async () => {
  const cursors: unknown[] = [];
  const pages = fixture(({ operation, variables }) => {
    if (operation === "JigReleaseConfig") return { file: config };
    if (operation === "JigReleaseChangelog") return { file: changelog };
    expect(operation).toBe("JigReleaseTags");
    cursors.push(variables.cursor);
    const page = Number(variables.cursor ?? 0);
    return {
      refs: {
        nodes: Array.from({ length: 100 }, (_, index) => ({
          name: `old-${page}-${index}`,
        })).concat(page === 10 ? [{ name: "11.2.3" }, { name: "1.2.4" }] : []),
        pageInfo: { hasNextPage: page < 10, endCursor: String(page + 1) },
      },
    };
  });

  const report = await readReleaseInventory(pages, repository, base, () => {
    throw new Error("direct releases do not read a pull request");
  });

  expect(cursors).toEqual([
    null,
    ...Array.from({ length: 10 }, (_, i) => String(i + 1)),
  ]);
  expect(report).toMatchObject({
    ok: true,
    value: {
      baseSha: base.baseSha,
      untagged: [
        { version: "1.2.4", tag: "11.2.4" },
        { version: "11.2.3", tag: "111.2.3" },
      ],
    },
  });
});

test("refuses a partial tag scan instead of reporting false missing tags", async () => {
  const pages = fixture(({ operation }) => {
    if (operation === "JigReleaseConfig") return { file: config };
    if (operation === "JigReleaseChangelog") return { file: changelog };
    return {
      refs: { nodes: [], pageInfo: { hasNextPage: true, endCursor: null } },
    };
  });
  const result = await readReleaseInventory(pages, repository, base, () => {
    throw new Error("direct releases do not read a pull request");
  });
  expect(result).toMatchObject({
    ok: false,
    failure: { code: "incomplete-read" },
  });
});

test("uses the immutable Git blob when GitHub truncates the changelog", async () => {
  const oid = "b".repeat(40);
  const bytes = Buffer.from(changelog.text);
  const pages = fixture(({ operation, variables }) => {
    if (operation === "JigReleaseConfig") return { file: config };
    if (operation === "JigReleaseChangelog") {
      expect(variables.file).toBe(`${base.baseSha}:CHANGES.md`);
      return {
        file: {
          __typename: "Blob",
          oid,
          byteSize: bytes.length,
          isTruncated: true,
        },
      };
    }
    return { refs: { nodes: [], pageInfo: { hasNextPage: false } } };
  });
  const result = await readReleaseInventory(
    {
      ...pages,
      async page(request) {
        if (request.operation !== "JigRepoIconBlob")
          return await pages.page(request);
        expect(request.variables.oid).toBe(oid);
        return {
          ok: true,
          value: {
            authorityGeneration: 1,
            data: {
              sha: oid,
              encoding: "base64",
              content: bytes.toString("base64"),
            },
          },
        };
      },
    },
    repository,
    base,
    () => {
      throw new Error("direct releases do not read a pull request");
    },
  );
  expect(result).toMatchObject({
    ok: true,
    value: {
      untagged: [{ tag: "11.2.4" }, { tag: "11.2.3" }, { tag: "111.2.3" }],
    },
  });
});

test.each([
  {
    state: "failed" as const,
    decision: "changes-requested" as const,
    conflict: true,
    expected: [
      "Required check gates is failed.",
      "Resolve 1 open review thread(s).",
      "Resolve the merge conflict.",
      "A reviewer requested changes.",
    ],
  },
  {
    state: "passed" as const,
    decision: "review-required" as const,
    conflict: false,
    expected: ["Review approval is required."],
  },
])(
  "reports the release pull request when its check is $state",
  async ({ state, decision, conflict, expected }) => {
    const branch = "release";
    const pages = fixture(({ operation, variables }) => {
      if (operation === "JigReleaseConfig")
        return {
          file: blob(
            "changelog:\n  file: CHANGES.md\n  release:\n    push: pull-request\n    branch: release\n",
          ),
        };
      if (operation === "JigReleaseChangelog") return { file: changelog };
      if (operation === "JigReleaseTags")
        return { refs: { nodes: [], pageInfo: { hasNextPage: false } } };
      expect(variables).toMatchObject({ base: base.baseBranch, head: branch });
      return {
        pullRequests: {
          nodes: [
            { number: 125, headRepository: { databaseId: 55 } },
            { number: 126, headRepository: { databaseId: 10 } },
          ],
          pageInfo: { hasNextPage: false },
        },
      };
    });

    const result = await readReleaseInventory(
      pages,
      repository,
      base,
      async (number) => {
        expect(number).toBe(126);
        return {
          ok: true,
          value: {
            kind: "found",
            coverage: "complete",
            sourceUpdatedAtMs: 1,
            links: [],
            reads: [
              {
                kind: "forge",
                repositoryId: repository.repositoryId,
                observation: {
                  sourceInstanceId: "github.com",
                  repo: "demo/widgets",
                  prNumber: number,
                  observedAtMs: 1,
                  headSha: "b".repeat(40),
                  baseSha: base.baseSha,
                  mergeableState: conflict ? "dirty" : "blocked",
                  unresolvedThreadCount: conflict ? 1 : 0,
                  state: "open",
                  isDraft: false,
                  pullLabels: [],
                  approvalEvidence: {
                    baseRef: base.baseBranch,
                    coverage: "complete",
                    forgeDecision: decision,
                    events: [],
                  },
                },
              },
            ],
            reviewThreads: conflict
              ? [{ threadId: "thread", resolved: false, comments: [] }]
              : [],
            pullReadiness: {
              headBranch: {
                name: branch,
                repositoryId: repository.repositoryId,
              },
              policy: {
                revision: null,
                requiredChecks: ["gates"],
                reviewerApp: null,
                reviewerPattern: null,
                reviewWitness: null,
                holdLabels: [],
              },
              checks: [
                {
                  id: "1",
                  kind: "CheckRun",
                  name: "gates",
                  app: null,
                  required: true,
                  status: state,
                  startedAtMs: 1,
                  reviewSkipped: false,
                },
              ],
              mergeable: conflict ? "CONFLICTING" : "MERGEABLE",
              mergeState: conflict ? "DIRTY" : "BLOCKED",
              threadsComplete: true,
              reviewedHead: true,
              points: [],
            },
          },
        };
      },
    );
    expect(result).toMatchObject({
      ok: true,
      value: {
        releasePull: {
          number: 126,
          url: "https://github.com/demo/widgets/pull/126",
          blockers: expected,
        },
      },
    });
  },
);

test("refuses the inventory if the source binding is lost during the pull read", async () => {
  const pages = fixture(({ operation }) => {
    if (operation === "JigReleaseConfig")
      return {
        file: blob(
          "changelog:\n  file: CHANGES.md\n  release:\n    push: pull-request\n    branch: release\n",
        ),
      };
    if (operation === "JigReleaseChangelog") return { file: changelog };
    if (operation === "JigReleaseTags")
      return { refs: { nodes: [], pageInfo: { hasNextPage: false } } };
    return {
      pullRequests: {
        nodes: [{ number: 126, headRepository: { databaseId: 10 } }],
        pageInfo: { hasNextPage: false },
      },
    };
  });

  const result = await readReleaseInventory(pages, repository, base, async () =>
    unread("outside-scope"),
  );
  expect(result).toMatchObject({
    ok: false,
    failure: { code: "outside-scope" },
  });
});
