// Scope: what the running Hub tells `doctor` about company sign-in: the names
// that another issuer made, who comes in through the front, and what became of
// the groups of each sign-in.
import { expect, test } from "bun:test";
import { oidcPrincipal } from "../../packages/hub/src/identity/viewer-names.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import {
  ISSUER,
  newBrowser,
  signInProvider,
} from "./hub-oidc-sign-in-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { MINUTE, openWork } from "./hub-work-fixture.ts";

const NEXT = "https://next.example.test";

test("the names that another issuer made are told until each is dealt with", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  let issuer = ISSUER;
  await using hub = await openWork(scratch, {
    oidc: () => ({ ...provider.oidc(), issuer }),
  });
  const actor = "operator";
  const allow = (
    viewer: string,
    { admin }: Pick<TestHub, "admin"> = hub,
    more = {},
  ) => admin.allowViewer({ ...terms, viewer, ...more });
  const nameOf = (subject: string, by = issuer) =>
    oidcPrincipal(by, subject) ?? "";
  const names = () =>
    Object.fromEntries(
      hub.admin
        .signIn()
        .names.map((one) => [one.issuer, one.viewers.toSorted()]),
    );
  scratch.advance(MINUTE);
  await allow("oidc-subject:ada");
  await allow("oidc-subject:brief", hub, { lifetimeMs: MINUTE });
  await hub.admin.revokeViewer({ viewer: "oidc-subject:ben", actor });
  const ada = nameOf("ada");
  const ben = nameOf("ben");
  scratch.advance(2 * MINUTE);
  // A grant that has ended leaves nothing behind.
  expect(names()).toEqual({ [ISSUER]: [ada, ben].toSorted() });

  issuer = NEXT;
  await hub.restart();
  scratch.advance(MINUTE);
  expect(hub.admin.signIn().issuer).toBe(NEXT);
  expect(names()).toEqual({ [ISSUER]: [ada, ben].toSorted() });

  // Allowing the old name again does not make it a name of this issuer.
  await allow(ada);
  expect(names()).toEqual({ [ISSUER]: [ada, ben].toSorted() });

  await allow("oidc-subject:ada");
  await hub.admin.revokeViewer({ viewer: "oidc-subject:ben", actor });
  const renamed = [nameOf("ada"), nameOf("ben")].toSorted();
  expect(names()).toEqual({
    [ISSUER]: [ada, ben].toSorted(),
    [NEXT]: renamed,
  });
  // The old grant is revoked, and the old revocation is lifted without terms.
  await hub.admin.revokeViewer({ viewer: ada, actor });
  await allow(ben, hub, { capabilities: [], repositories: [] });
  expect(names()).toEqual({ [NEXT]: renamed });

  // Back under the first issuer, its own old names need nothing.
  scratch.advance(MINUTE);
  issuer = ISSUER;
  await hub.restart();
  scratch.advance(MINUTE);
  expect(names()).toEqual({ [NEXT]: renamed });
}, 30_000);

test("each sign-in is counted by what became of its groups, and each front grant is named", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  await using hub = await openWork(scratch, { oidc: provider.oidc });
  const none = {
    signIns: 0,
    missing: 0,
    malformed: 0,
    "too-many": 0,
    unmapped: 0,
  };
  expect(hub.admin.signIn()).toMatchObject({
    issuer: ISSUER,
    frontViewers: [terms.viewer],
    groups: none,
  });
  for (const claims of [
    { groups: ["readers"] },
    { groups: ["nobody-mapped-this"] },
    { groups: undefined },
    { groups: "readers" },
    { groups: undefined, hasgroups: true },
  ]) {
    // A claim that is undefined is not in the token.
    Object.assign(provider.person, { hasgroups: undefined, ...claims });
    await newBrowser(hub).signIn(provider);
  }
  const { groups } = hub.admin.signIn();
  expect(groups).toEqual({
    signIns: 5,
    missing: 1,
    malformed: 1,
    "too-many": 1,
    unmapped: 1,
  });

  const bo = "front:bo@example.com";
  await hub.admin.allowViewer({ ...terms, viewer: bo });
  expect(hub.admin.signIn().frontViewers).toContain(bo);
  await hub.admin.revokeViewer({ viewer: bo, actor: "operator" });
  // A grant that ended and a person of the company are nobody at the front.
  await hub.admin.allowViewer({ ...terms, viewer: bo, lifetimeMs: MINUTE });
  await hub.admin.allowViewer({ ...terms, viewer: "oidc-subject:ada" });
  scratch.advance(2 * MINUTE);
  expect(hub.admin.signIn().frontViewers).toEqual([terms.viewer]);
}, 30_000);

test("whom company sign-in lets in is counted without a name", async () => {
  using scratch = enrollmentScratch();
  const provider = await signInProvider();
  let settings = {
    ...provider.oidc(),
    groupGrants: provider.oidc().groupGrants,
  };
  await using hub = await openWork(scratch, { oidc: () => settings });
  const letsIn = () => hub.admin.signIn().letsIn;
  const groups = settings.groupGrants.length;
  expect(groups).toBeGreaterThan(0);
  // The front's own viewer does not come in by the company's sign-in.
  expect(letsIn()).toEqual({ groups, people: 0 });

  const ada = { ...terms, viewer: "oidc-subject:ada" };
  await hub.admin.allowViewer(ada);
  await hub.admin.allowViewer({
    ...terms,
    viewer: "oidc-subject:brief",
    lifetimeMs: MINUTE,
  });
  await hub.admin.revokeViewer({
    viewer: "oidc-subject:ben",
    actor: "operator",
  });
  expect(letsIn()).toEqual({ groups, people: 2 });
  // Neither a grant that ended nor a revocation lets anybody in.
  scratch.advance(2 * MINUTE);
  expect(letsIn()).toEqual({ groups, people: 1 });

  // Under another issuer the old name is nobody's, and an empty mapping opens nothing.
  settings = { ...settings, issuer: NEXT, groupGrants: [] };
  await hub.restart();
  scratch.advance(MINUTE);
  expect(letsIn()).toEqual({ groups: 0, people: 0 });
  await hub.admin.allowViewer(ada);
  expect(letsIn()).toEqual({ groups: 0, people: 1 });
  await hub.admin.revokeViewer({ viewer: ada.viewer, actor: "operator" });
  expect(letsIn()).toEqual({ groups: 0, people: 0 });
}, 30_000);
