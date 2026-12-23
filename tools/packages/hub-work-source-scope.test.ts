import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { createRecoveredFeed } from "../../packages/hub/src/adapters/viewer/recovered-feed.ts";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { viewerRepositories } from "../../packages/hub/src/program/connectors-config.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import { viewerSubject } from "../../packages/hub/src/storage/viewers.ts";
import { withReviewRounds } from "../../packages/hub/src/viewer/work-rounds.ts";
import { FRONT_SECRET, enrollmentScratch } from "./hub-enrollment-fixture.ts";
import {
  FORGE,
  ISSUE,
  PULL,
  SECRETS,
  WIDGETS,
  keepIssue,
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
              visibility: "",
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

test("native-only feed, projection and standalone rounds exclude foreign pulls sharing a repository ID", async () => {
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
    facts: {
      sourceInstanceId,
      repo: "sample/other",
      title: "Foreign colliding pull",
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "changes-requested",
        coverage: "unknown",
        events: [],
      },
    },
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
  const access = viewer.session.access;
  const native = [
    {
      ...WIDGETS,
      workPartition: repoPartition(FORGE, WIDGETS.repositoryId),
      trackerWork: true,
    },
  ];
  const reader = {
    subject: viewerSubject(access.principalId),
    grantRevision: access.grantRevision,
    repositories: native,
  };
  expect(hub.hub.workRounds(reader, foreign)).toMatchObject({
    ok: false,
    code: "outside-scope",
  });
  expect(hub.hub.workRounds(reader, PULL)).toMatchObject({
    ok: true,
    workId: PULL,
  });
  expect(hub.hub.rowRounds(reader, [foreign, PULL]).has(foreign)).toBe(false);
  expect(hub.hub.rowRounds(reader, [foreign, PULL]).has(PULL)).toBe(true);

  const projection = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories: native,
    now,
  });
  expect(projection.repositoryOf(foreign)).toBeUndefined();
  expect(projection.repositoryOf(PULL)).toBe(WIDGETS.repoId);

  const feed = createRecoveredFeed({
    storage: hub.hub,
    repositories: native,
    cursorKey: new Uint8Array(32),
    recoveryEpoch: 1,
    now,
  });
  const snap = await feed.snapshotInSlices(
    { views: ["work", "merge", "inbox"] },
    access,
    false,
    signal,
    async () => access,
    false,
  );
  assert(snap.ok);
  expect(snap.value.page.totalEstimate).toBe(2);
  expect(snap.value.rows.map(({ workId }) => workId)).not.toContain(foreign);
  expect(snap.value.rows.map(({ workId }) => workId)).toContain(PULL);
  expect(snap.value.inbox.map(({ workId }) => workId)).not.toContain(foreign);

  const activeSnap = await feed.snapshotInSlices(
    { views: ["work", "merge", "inbox"] },
    access,
    false,
    signal,
    async () => access,
    true,
  );
  assert(activeSnap.ok);
  expect(activeSnap.value.rows.map(({ workId }) => workId)).not.toContain(
    foreign,
  );
  expect(activeSnap.value.rows.map(({ workId }) => workId)).toContain(PULL);
  expect(activeSnap.value.inbox.map(({ workId }) => workId)).not.toContain(
    foreign,
  );

  // An update on the foreign pull must not appear in normal or activeWork changes.
  scratch.advance(1_000);
  await keepPull(hub, now(), undefined, {
    facts: {
      sourceInstanceId,
      repo: "sample/other",
      title: "Foreign colliding pull updated",
      approvalEvidence: {
        baseRef: "main",
        forgeDecision: "changes-requested",
        coverage: "unknown",
        events: [],
      },
    },
  });
  assert(snap.value.cursor);
  const delta = feed.changes({ cursor: snap.value.cursor }, access, false);
  assert(delta.ok);
  expect(delta.value.updates.map(({ workId }) => workId)).not.toContain(
    foreign,
  );
  expect(delta.value.removals).not.toContain(foreign);

  assert(activeSnap.value.cursor);
  const preparedActive = await feed.prepareChanges(
    { cursor: activeSnap.value.cursor },
    { ...access, activeWork: true },
    signal,
  );
  const activeDelta = feed.changes(
    { cursor: activeSnap.value.cursor },
    { ...access, activeWork: true },
    false,
    undefined,
    preparedActive,
  );
  assert(activeDelta.ok);
  expect(activeDelta.value.updates.map(({ workId }) => workId)).not.toContain(
    foreign,
  );
  expect(activeDelta.value.removals).not.toContain(foreign);
});

test("a parent issue ref needs the native parent grant, not a connector sharing its ID", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  const otherName = "sample/other";
  const child = `issue:${FORGE}:${SECRETS.repositoryId}:12`;
  const parentIssueRef = {
    trackerInstanceId: FORGE,
    namespace: WIDGETS.repositoryId,
    issueId: "3",
    issueKey: "3",
  };
  const now = scratch.clock.now;
  await keepIssue(hub, child, now(), { issueKey: "12", parentIssueRef });
  const { signal } = new AbortController();
  const readViewer = async (identity: string, granted: readonly string[]) => {
    await hub.admin.allowViewer({
      viewer: `front:${identity}`,
      repositories: [...granted],
      capabilities: ["work.read"],
      fleetScope: "none",
      lifetimeMs: 60_000,
      actor: "operator",
    });
    const viewer = await hub.viewers.auth.front(
      { instanceId: hub.pin.instanceId, secret: FRONT_SECRET, identity },
      signal,
      0,
    );
    assert(viewer?.session);
    return viewer.session.access;
  };
  const viaConnector = await readViewer("bob@example.com", [
    SECRETS.repoId,
    otherName,
  ]);
  const viaParent = await readViewer("alice@example.com", [
    SECRETS.repoId,
    WIDGETS.repoId,
  ]);
  const repositories = viewerRepositories(
    {
      repositories: [
        { ...WIDGETS, sourceInstanceId: FORGE, name: WIDGETS.repoId },
        { ...SECRETS, sourceInstanceId: FORGE, name: SECRETS.repoId },
        {
          repositoryId: WIDGETS.repositoryId,
          sourceInstanceId: "forge.example",
          name: otherName,
        },
      ].map(({ repositoryId, sourceInstanceId, name }) => ({
        repositoryId,
        sourceInstanceId,
        name,
        formerNames: [],
      })),
      snapshotKeys: [],
    },
    [WIDGETS, SECRETS],
  );
  const show = createRecoveredWorkProjection({
    storage: hub.hub,
    repositories,
    now,
  })["work.show"];
  const rowFor = (access: typeof viaParent) => {
    const shown = show({ workId: child }, { access, signal });
    assert(shown.ok);
    return shown.value.row;
  };
  expect(rowFor(viaConnector).workId).toBe(child);
  expect(rowFor(viaConnector)).not.toHaveProperty("parentIssueRef");
  expect(rowFor(viaParent)).toHaveProperty("parentIssueRef", parentIssueRef);
});
