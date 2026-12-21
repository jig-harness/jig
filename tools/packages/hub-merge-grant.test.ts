import { strict as assert } from "node:assert";
import { expect, test } from "bun:test";
import { viewerCommands } from "../../packages/hub/src/program/viewer-commands.ts";
import { repoPartition } from "../../packages/hub/src/storage/index.ts";
import type { PublisherMergeRequest } from "../../packages/protocol/src/contract/entry.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import {
  browserPost,
  DESKTOP,
  keep,
  mergeTerms,
  publisherPoll,
  show,
  wish,
} from "./hub-merge-fixture.ts";
import {
  asAlice,
  browser,
  hello,
  issue,
  refused,
  terms,
  tokens,
} from "./hub-viewer-requests.ts";
import { FORGE, WIDGETS } from "./hub-work-fixture.ts";

test("merging is an explicit grant for a human with a forge login", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  await hub.admin.allowViewer(terms);
  expect((await hello(hub, asAlice)).payload).toMatchObject({
    capabilities: [...terms.capabilities].sort(),
  });

  const merge = {
    ...terms,
    capabilities: ["work.read", "work.merge"],
  } as const;
  await expect(hub.admin.allowViewer(merge)).rejects.toMatchObject({
    failure: { code: "outside-scope" },
  });
  const named = { ...merge, forgeLogin: "alice-github" };
  await expect(
    hub.admin.allowViewer({ ...named, viewer: "service:alice" }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  await expect(
    hub.admin.allowViewer({ ...named, forgeLogin: "alice@example.test" }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  expect(hub.admin.viewers()).toMatchObject([{ grantRevision: 1 }]);

  expect(await hub.admin.allowViewer(named)).toMatchObject({
    forgeLogin: named.forgeLogin,
  });
  expect((await hello(hub, await browser(hub))).payload).toMatchObject({
    capabilities: [...named.capabilities].sort(),
  });
  const token = await hub.admin.issueToken({
    viewer: terms.viewer,
    tokenClass: "human-cli",
    label: "CLI",
    lifetimeMs: 1_000,
  });
  expect(token.capabilities).toEqual(["work.read"]);
  expect(
    await tokens(
      hub,
      await browser(hub),
      "issue",
      issue("merge-capability", { capabilities: ["work.merge"] }),
    ),
  ).toEqual(refused(403, "outside-scope"));

  await hub.admin.allowViewer({ ...named, capabilities: ["work.merge"] });
  await expect(
    hub.admin.issueToken({
      viewer: terms.viewer,
      tokenClass: "human-cli",
      label: "Empty scope",
      lifetimeMs: 1_000,
    }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
});

const OTHER = { repositoryId: "2001", repoId: "other/widgets" };
const both = {
  ...terms,
  capabilities: mergeTerms.capabilities,
  repositories: [WIDGETS.repoId, OTHER.repoId],
  forgeLogins: { sample: "alice-github", other: "alice-at-other" },
};

test("a merge is asked for under the person's login for the repository's owner", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub", {
    repositories: [WIDGETS, OTHER],
  });
  const pulls = [WIDGETS, OTHER].map(({ repositoryId }) => ({
    workId: `pull:${FORGE}:${repositoryId}:7`,
    partition: repoPartition(FORGE, repositoryId),
  }));
  for (const { partition } of pulls)
    expect(await hub.hub.addPartition(partition)).toMatchObject({ ok: true });
  const host = openHost(scratch, hub);
  const enrollment = await host.join({
    ...request,
    scope: { ...request.scope, repositories: both.repositories },
  });
  let sent = 0;
  const signed = (payload: PublisherMergeRequest["payload"]) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/merge/send", {
      kind: "merge.send",
      v: 1,
      id: `publisher-${++sent}`,
      payload,
    })();
  const poll = {
    ...publisherPoll,
    identity: "app",
    repositories: both.repositories,
  } as const;
  await hub.admin.allowViewer(both);
  for (const repository of [WIDGETS, OTHER])
    await keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      repository,
    });
  expect(await signed(poll)).toMatchObject({ status: 200 });
  const headers = { ...(await browser(hub)), ...DESKTOP };
  const ask = async (workId: string) => {
    const [control] = (await show(hub, headers, [workId])).items;
    assert(control);
    return browserPost(
      hub,
      headers,
      "wish",
      wish(control.evidenceRevision, { workId, idempotencyKey: workId }),
    );
  };
  const offered = (forRepository: string) => signed({ ...poll, forRepository });
  const askedBy = [];
  for (const { workId } of pulls) {
    expect(await ask(workId)).toMatchObject({ status: 200 });
    askedBy.push((await show(hub, headers, [workId])).items[0]?.wish?.askedBy);
  }
  expect(askedBy).toEqual(["alice-github", "alice-at-other"]);
  for (const [repo, forgeLogin] of [
    [WIDGETS.repoId, "alice-github"],
    [OTHER.repoId, "alice-at-other"],
  ] as const)
    expect(await offered(repo)).toMatchObject({
      payload: { step: "prepare", target: { repo, forgeLogin } },
    });

  // Another login for one owner ends only what was asked for under the old one.
  await hub.admin.allowViewer({
    ...both,
    forgeLogins: { ...both.forgeLogins, other: "alice-renamed" },
  });
  expect(await offered(OTHER.repoId)).toMatchObject({
    payload: { step: "settled" },
  });
  expect(await offered(WIDGETS.repoId)).toMatchObject({
    payload: { step: "prepare", target: { forgeLogin: "alice-github" } },
  });
});

test("the merge capability needs a login for every owner of the grant's repositories", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const allow = (scope: object) =>
    viewerCommands.allow?.(hub.admin, {
      viewer: both.viewer,
      days: 1,
      actor: "operator",
      scope: {
        capabilities: both.capabilities,
        repositories: both.repositories,
        ...scope,
      },
    });
  const logins = both.forgeLogins;
  for (const [scope, problem] of [
    [{}, "no login for sample"],
    [{ forgeLogins: { sample: "alice-github" } }, "no login for other"],
    [{ forgeLogins: { ...logins, third: "x" } }, "no repository of third"],
    [{ forgeLogins: { ...logins, other: 7 } }, "no login for other"],
    [{ forgeLogins: ["alice-github"] }, "invalid scope forgeLogins"],
    [
      { forgeLogins: logins, forgeLogin: "alice-github" },
      "name forgeLogin or forgeLogins",
    ],
  ] as const)
    expect(() => allow(scope)).toThrow(problem);
  await expect(
    allow({ forgeLogins: { ...logins, other: "not a login" } }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  // The stored grant holds to the same rule, whoever asks for it.
  await expect(
    hub.admin.allowViewer({ ...both, forgeLogins: { sample: "alice-github" } }),
  ).rejects.toMatchObject({ failure: { code: "outside-scope" } });
  expect(hub.admin.viewers()).toEqual([]);
  expect(await allow({ forgeLogins: logins })).toMatchObject({
    forgeLogins: logins,
  });
  // Without the merge capability no login is needed.
  expect(
    await allow({ capabilities: ["work.read"], forgeLogins: { sample: "a" } }),
  ).toMatchObject({ capabilities: ["work.read"] });
});
