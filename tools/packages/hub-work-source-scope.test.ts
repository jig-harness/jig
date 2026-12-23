import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { viewerRepositories } from "../../packages/hub/src/program/connectors-config.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { withReviewRounds } from "../../packages/hub/src/viewer/work-rounds.ts";
import { FRONT_SECRET, enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  FORGE,
  ISSUE,
  PULL,
  WIDGETS,
  keepPull,
  openWork,
} from "./hub-work-fixture.ts";

test("work excludes a retained pull from another forge with the same repository ID", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const sourceInstanceId = "forge.example";
  const foreign = `pull:${sourceInstanceId}:${WIDGETS.repositoryId}:7`;
  expect(
    await hub.hub.addPartition(
      repoPartition(sourceInstanceId, WIDGETS.repositoryId),
    ),
  ).toMatchObject({ ok: true });
  const now = scratch.clock.now;
  await keepPull(hub, now(), undefined, {
    facts: { sourceInstanceId, repo: "sample/other", title: "Not your widget" },
    closes: [ISSUE],
  });
  const { signal } = new AbortController();
  const viewer = await hub.viewers.auth.front(
    {
      instanceId: hub.pin.instanceId,
      secret: FRONT_SECRET,
      identity: "alice@example.com",
    },
    signal,
    0,
  );
  assert(viewer?.session);
  const repositories = viewerRepositories(
    {
      repositories: [
        {
          repositoryId: WIDGETS.repositoryId,
          sourceInstanceId: FORGE,
          name: WIDGETS.repoId,
          formerNames: [],
        },
      ],
      snapshotKeys: [],
    },
    [WIDGETS],
  );
  const options = { storage: hub.hub, repositories, now };
  const show = createRecoveredWorkProjection(options)["work.show"];
  expect(
    show({ workId: foreign }, { access: viewer.session.access, signal }),
  ).toMatchObject({ ok: false, code: "not-found" });
  const issue = show(
    { workId: ISSUE },
    { access: viewer.session.access, signal },
  );
  assert(issue.ok);
  expect(issue.value.row.linkedPulls).toBeUndefined();
  const list = createRecoveredWorkList({
    ...options,
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 1,
  });
  expect(list({ limit: 1 }, viewer.session.access)).toMatchObject({
    ok: true,
    value: { page: { totalEstimate: 2 } },
  });
  expect(
    list(
      { filter: { group: "pulls", query: "widget" } },
      viewer.session.access,
    ),
  ).toMatchObject({
    ok: true,
    value: {
      items: [{ workId: PULL, repoId: WIDGETS.repoId }],
      page: { totalEstimate: 1 },
      groupCounts: { pulls: 1 },
    },
  });
});

test("coinciding numeric IDs stay scoped per forge and do not leak tracker work or review rounds", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const sourceInstanceId = "forge.example";
  const otherName = "sample/other";
  const foreign = `pull:${sourceInstanceId}:${WIDGETS.repositoryId}:7`;
  expect(
    await hub.hub.addPartition(
      repoPartition(sourceInstanceId, WIDGETS.repositoryId),
    ),
  ).toMatchObject({ ok: true });
  const now = scratch.clock.now;
  await keepPull(hub, now(), undefined, {
    facts: { sourceInstanceId, repo: otherName, title: "Other widget pull" },
  });
  await hub.admin.allowViewer({
    viewer: "front:bob@example.com",
    repositories: [otherName],
    capabilities: ["work.read"],
    fleetScope: "none",
    lifetimeMs: 60_000,
    actor: "operator",
  });
  await hub.admin.allowViewer({
    viewer: "front:alice@example.com",
    repositories: [WIDGETS.repoId, otherName],
    capabilities: ["work.read"],
    fleetScope: "none",
    lifetimeMs: 60_000,
    actor: "operator",
  });
  const { signal } = new AbortController();
  const readViewer = async (identity: string) => {
    const viewer = await hub.viewers.auth.front(
      {
        instanceId: hub.pin.instanceId,
        secret: FRONT_SECRET,
        identity,
      },
      signal,
      0,
    );
    assert(viewer?.session);
    return viewer.session.access;
  };
  const alice = await readViewer("alice@example.com");
  const bob = await readViewer("bob@example.com");
  const repositories = viewerRepositories(
    {
      repositories: [
        {
          repositoryId: WIDGETS.repositoryId,
          sourceInstanceId: FORGE,
          name: WIDGETS.repoId,
          formerNames: [],
        },
        {
          repositoryId: WIDGETS.repositoryId,
          sourceInstanceId,
          name: otherName,
          formerNames: [],
        },
      ],
      snapshotKeys: [],
    },
    [WIDGETS],
  );
  const options = { storage: hub.hub, repositories, now };
  const show = createRecoveredWorkProjection(options)["work.show"];
  expect(show({ workId: foreign }, { access: bob, signal })).toMatchObject({
    ok: true,
    value: { row: { workId: foreign, repoId: otherName } },
  });
  expect(show({ workId: PULL }, { access: bob, signal })).toMatchObject({
    ok: false,
    code: "not-found",
  });
  expect(show({ workId: ISSUE }, { access: bob, signal })).toMatchObject({
    ok: false,
    code: "not-found",
  });
  const list = createRecoveredWorkList({
    ...options,
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 1,
  });
  expect(
    list({ filter: { group: "pulls", workScope: "everyone" } }, bob),
  ).toMatchObject({
    ok: true,
    value: {
      items: [{ workId: foreign, repoId: otherName }],
      page: { totalEstimate: 1 },
      groupCounts: { pulls: 1 },
    },
  });
  const queried: string[] = [];
  const rounds = withReviewRounds(
    {
      rowRounds(_reader, workIds) {
        queried.push(...workIds);
        return new Map(
          workIds.map((workId) => [
            workId,
            {
              repositoryId: WIDGETS.repositoryId,
              prNumber: 7,
              count: 1,
              newComments: [0],
              openComments: [0],
              comments: 0,
              openThreads: 0,
            },
          ]),
        );
      },
    },
    [WIDGETS],
    alice,
    [
      {
        workId: foreign,
        repoId: otherName,
        state: "waiting",
        evidenceRevision: 1,
        updatedAtMs: 0,
      },
    ],
  );
  expect(queried).toEqual([]);
  expect(rounds[0]?.reviewRounds).toBeUndefined();
});

test("connector-only github.com pull honors configured GitHub login in Mine filter", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const githubPrivate = {
    sourceInstanceId: FORGE,
    repositoryId: "2002",
    name: "sample/github-private",
  };
  const minePull = `pull:${FORGE}:${githubPrivate.repositoryId}:9`;
  const otherPull = `pull:${FORGE}:${githubPrivate.repositoryId}:10`;
  expect(
    await hub.hub.addPartition(
      repoPartition(githubPrivate.sourceInstanceId, githubPrivate.repositoryId),
    ),
  ).toMatchObject({ ok: true });
  const now = scratch.clock.now;
  await keepPull(hub, now(), undefined, {
    repository: {
      repositoryId: githubPrivate.repositoryId,
      repoId: githubPrivate.name,
    },
    facts: {
      sourceInstanceId: FORGE,
      repo: githubPrivate.name,
      prNumber: 9,
      author: "Alice",
      title: "Alice pull",
    },
  });
  await keepPull(hub, now(), undefined, {
    repository: {
      repositoryId: githubPrivate.repositoryId,
      repoId: githubPrivate.name,
    },
    facts: {
      sourceInstanceId: FORGE,
      repo: githubPrivate.name,
      prNumber: 10,
      author: "someone-else",
      title: "Unrelated pull",
    },
  });
  await hub.admin.allowViewer({
    viewer: "front:alice@example.com",
    repositories: [WIDGETS.repoId, githubPrivate.name],
    capabilities: ["work.read"],
    fleetScope: "none",
    forgeLogin: "alice",
    workIdentities: [{ source: "linear", id: "linear-alice" }],
    lifetimeMs: 60_000,
    actor: "operator",
  });
  const { signal } = new AbortController();
  const viewer = await hub.viewers.auth.front(
    {
      instanceId: hub.pin.instanceId,
      secret: FRONT_SECRET,
      identity: "alice@example.com",
    },
    signal,
    0,
  );
  assert(viewer?.session);
  const repositories = viewerRepositories(
    {
      repositories: [
        {
          repositoryId: WIDGETS.repositoryId,
          sourceInstanceId: FORGE,
          name: WIDGETS.repoId,
          formerNames: [],
        },
        { ...githubPrivate, formerNames: [] },
      ],
      snapshotKeys: [],
    },
    [WIDGETS],
  );
  const list = createRecoveredWorkList({
    storage: hub.hub,
    repositories,
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 1,
    now,
  });
  expect(
    list(
      {
        filter: {
          group: "pulls",
          workScope: "everyone",
          repoIds: [githubPrivate.name],
        },
      },
      viewer.session.access,
    ),
  ).toMatchObject({
    ok: true,
    value: {
      page: { totalEstimate: 2 },
      groupCounts: { pulls: 2 },
    },
  });
  expect(
    list(
      {
        filter: {
          group: "pulls",
          workScope: "mine",
          repoIds: [githubPrivate.name],
        },
      },
      viewer.session.access,
    ),
  ).toMatchObject({
    ok: true,
    value: {
      items: [{ workId: minePull, repoId: githubPrivate.name }],
      page: { totalEstimate: 1 },
      groupCounts: { pulls: 1 },
    },
  });
  expect(
    list(
      { filter: { group: "pulls", workScope: "mine" } },
      viewer.session.access,
    ),
  ).toMatchObject({
    ok: true,
    value: {
      items: expect.not.arrayContaining([
        expect.objectContaining({ workId: otherPull }),
      ]),
    },
  });
});
