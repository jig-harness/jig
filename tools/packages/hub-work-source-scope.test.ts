import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { createRecoveredWorkList } from "../../packages/hub/src/adapters/viewer/recovered-work-list.ts";
import { createRecoveredWorkProjection } from "../../packages/hub/src/adapters/viewer/recovered-work-projection.ts";
import { viewerRepositories } from "../../packages/hub/src/program/connectors-config.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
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
