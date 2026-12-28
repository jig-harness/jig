// Scope: the scripted GitHub forge, Hub and governed reader that the merge
// readiness suites share: one pull request read through the real transport
// into PostgreSQL recovery storage.
import { strict as assert } from "node:assert";
import { protectedPaths } from "../../packages/hub/src/work/merge-controls.ts";
import { expect } from "bun:test";
import {
  createHarness,
  TRACKER,
  uniqueRequestId,
} from "../../packages/hub/src/core/__tests__/harness.ts";
import { createGraphqlTransport } from "../../packages/hub/src/adapters/sources/graphql-transport.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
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
import { recoveryDatabase } from "./recovery-log/postgres-fixture.ts";

export const slug = "sample/widgets";
export const repository = { ...REPOSITORY, owner: "sample", name: "widgets" };
export const repositories = [
  { repositoryId: repository.repositoryId, repoId: slug },
];
export const workId = `pull:${FORGE}:${repository.repositoryId}:7`;
export const NEXT_HEAD = "9".repeat(40);
export const BASE_TREE = "4".repeat(40);
export const HEAD_TREE = "5".repeat(40);
export type ComparedFile = {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
};
export const policy = "ci:\n  required_checks: [gates]\n";
export type Reply = (
  variables: Record<string, unknown>,
) => Response | Promise<Response>;

export const threads = (resolved: readonly boolean[] = [], next?: string) => ({
  ...list(
    resolved.map((isResolved, index) => ({
      isResolved,
      id: `thread-${index}`,
    })),
    next,
  ),
  totalCount: resolved.length + (next ? 1 : 0),
});

export const pull = ({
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

export function check(conclusion = "SUCCESS", databaseId = 12) {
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

export function answer(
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

export async function setup(compareFiles = false) {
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
  let catalog: string | null = null;
  let catalogFails = false;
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
      if (query.includes("query JigChangeAreas")) {
        // `.config/jig.yaml` names the catalog only while the base holds one.
        const files: Record<string, string | null> = {
          [`${BASE}:.config/jig.yaml`]:
            catalog && "drive:\n  change_areas_catalog: .config/areas.yaml\n",
          [`${BASE}:.config/areas.yaml`]: catalog,
        };
        expect(Object.keys(files)).toContain(variables.file);
        const text = files[variables.file];
        return Response.json({
          ...(catalogFails
            ? { errors: [{ type: "FORBIDDEN", path: ["repository", "file"] }] }
            : {}),
          data: {
            repository: {
              databaseId: Number(repository.repositoryId),
              owner: { databaseId: Number(repository.ownerId) },
              file: text && {
                __typename: "Blob",
                isBinary: false,
                isTruncated: false,
                text,
              },
            },
          },
        });
      }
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
        assert.fail(JSON.stringify(defect));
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
    setCatalog: (text: string | null) => {
      catalog = text;
      reader = newReader();
    },
    /** The catalog read fails while the same reader keeps its comparison. */
    failCatalog: (fails: boolean) => {
      catalogFails = fails;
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

export async function establishReady(
  run: Awaited<ReturnType<typeof setup>>,
  elapsedMs?: number,
) {
  await run.read(elapsedMs);
  expect(run.row()).toMatchObject({
    mergeReadiness: "ready",
    mergeTarget: { headSha: HEAD, baseSha: BASE },
  });
}
