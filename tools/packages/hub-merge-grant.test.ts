import { expect, test } from "bun:test";
import { enrollmentScratch, openHub } from "./hub-enrollment-fixture.ts";
import { asAlice, browser, hello, terms } from "./hub-viewer-requests.ts";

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
});
