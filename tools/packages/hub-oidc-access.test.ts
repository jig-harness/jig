// Scope: who of a company's people gets in, with what, and until when: access
// by provider group and per person, revocation, and the refusal page.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type {
  ViewerHelloReply,
  WorkListReply,
} from "../../packages/protocol/src/contract/entry.ts";
import { enrollmentScratch, type TestHub } from "./hub-enrollment-fixture.ts";
import { viewerCommands } from "../../packages/hub/src/program/viewer-commands.ts";
import {
  ISSUER,
  nameOf,
  oidcSettings,
  OPERATORS,
  person,
  READERS,
  refusedPage,
  type SignedIn,
  signedIn,
  storeOrders,
} from "./hub-oidc-fixture.ts";
import {
  ask,
  bearer,
  DAY,
  hello,
  HOUR,
  issue,
  refreshOf,
  refused,
  terms,
} from "./hub-viewer-requests.ts";
import {
  HIDDEN,
  ISSUE,
  openWork,
  SECRETS,
  storeWork,
  WIDGETS,
} from "./hub-work-fixture.ts";

const operator = { actor: "operator" };
const none = {
  capabilities: [],
  repositories: [],
  fleetScope: "none",
} as const;
const personal = (sub: string, changed: object = {}) => ({
  ...terms,
  viewer: `oidc-subject:${sub}`,
  ...changed,
});

async function seen(browser: SignedIn): Promise<string[]> {
  const reply = await browser.read("/feed/work/list", "work.list");
  expect(reply.status).toBe(200);
  const { items } = reply.payload as unknown as WorkListReply["payload"];
  return [...new Set(items.map(({ repoId }) => repoId))].sort();
}

const hold = (browser: SignedIn, workId: string, key = "hold") =>
  browser.read("/feed/requests/hold", "work.hold", {
    workId,
    idempotencyKey: key,
    expectedEvidenceRevision: 1,
    reason: "wait",
  });

const revisionOf = (hub: TestHub, sub: string) =>
  hub.hub.findViewer(nameOf(sub))?.grantRevision;

test("a person without a mapped group or a grant gets the page, no session and no record", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const page = await refusedPage(hub, {
    ...person("stranger", ["cooks"]),
    name: "<script>alert(1)</script>\u202e",
  });
  expect(page).toContain(nameOf("stranger"));
  expect(page).toContain("stranger@company.example.test");
  expect(page).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(page).not.toContain("<script");
  expect(page).not.toContain("\u202e");
  expect(page).toContain("None of your groups has access");
  expect(hub.hub.findViewer(nameOf("stranger"))).toBeUndefined();
  expect(hub.hub.viewerProfile(nameOf("stranger"))).toEqual({});
  using db = new Database(hub.config.databasePath, { readonly: true });
  expect(
    db.query("SELECT 1 FROM credential WHERE kind='viewer-session'").all(),
  ).toEqual([]);
  // An email that the provider has not verified is no way to know the person.
  expect(
    await refusedPage(hub, person("stranger", [], { email_verified: false })),
  ).not.toContain("stranger@company");
});

test.each([
  [undefined, {}, "named no groups"],
  ["readers", {}, "does not read"],
  [["readers", 7], {}, "does not read"],
  [undefined, { _claim_names: { groups: "src1" } }, "more groups than"],
  [undefined, { hasgroups: true }, "more groups than"],
  [
    Array.from({ length: 201 }, (_, n) => `readers-${n}`),
    {},
    "more groups than",
  ],
])(
  "groups sent as %p %p count as none, and the page says why",
  async (groups, more, why) => {
    using scratch = enrollmentScratch();
    const { oidc } = oidcSettings(READERS);
    await using hub = await openWork(scratch, { oidc });
    expect(await refusedPage(hub, person("one", groups, more))).toContain(why);
  },
);

test("two groups never add up to a pair that neither gives", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, OPERATORS);
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  const both = await signedIn(hub, "both", ["readers", "operators"]);
  expect((await both.me()).payload).toMatchObject({
    capabilities: ["health.read", "work.operate", "work.read"],
  });
  // Reads the first repository only, and operates the second only.
  expect(await seen(both)).toEqual([WIDGETS.repoId]);
  expect(
    await both.read("/feed/work/show", "work.show", { workId: HIDDEN }),
  ).toEqual(refused(404, "not-found"));
  expect(await hold(both, ISSUE)).toEqual(refused(404, "not-found"));
  // A hold, like every request on work, takes both rights in its repository.
  expect(await hold(both, HIDDEN)).toEqual(refused(404, "not-found"));
  // A token cannot ask for the combination either.
  const asked = (repositories: string[]) =>
    both.read("/feed/tokens/issue", "viewer.token.issue", {
      ...issue(repositories.join()).payload,
      capabilities: ["work.read", "work.operate"],
      repositories,
    });
  expect(await asked([WIDGETS.repoId])).toEqual(refused(403, "outside-scope"));
  expect(await asked([SECRETS.repoId])).toEqual(refused(403, "outside-scope"));
});

test("a group and the person's own terms never add up either", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  await hub.admin.allowViewer(
    personal("mixed", { repositories: [SECRETS.repoId] }),
  );
  const mixed = await signedIn(hub, "mixed", ["readers"]);
  expect(await seen(mixed)).toEqual([SECRETS.repoId, WIDGETS.repoId]);
  expect(await hold(mixed, ISSUE)).toEqual(refused(404, "not-found"));
  expect(await hold(mixed, HIDDEN)).toMatchObject({ status: 200 });
  // Signing in wrote nothing of the group into the person's own terms.
  expect(hub.hub.findViewer(nameOf("mixed"))).toMatchObject({
    repositories: [SECRETS.repoId],
    capabilities: terms.capabilities,
  });
});

test("the repeat of a recorded request takes both rights in its repository", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings({ ...READERS, repositories: [SECRETS.repoId] });
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  await hub.admin.allowViewer(personal("mixed"));
  const again = async () =>
    hold(await signedIn(hub, "mixed", ["readers"]), ISSUE);
  expect(await again()).toMatchObject({ status: 200 });
  expect(await again()).toMatchObject({ status: 200 });
  // Acts here and reads only elsewhere, through the group.
  await hub.admin.allowViewer(
    personal("mixed", { capabilities: ["work.operate"] }),
  );
  expect(await again()).toEqual(refused(404, "not-found"));
});

test("a page that asks learns where the person may read and not act", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS, OPERATORS);
  await using hub = await openWork(scratch, { oidc });
  const rights = async (browser: SignedIn, asks: object) => {
    const { status, payload } = await browser.read(
      "/feed/hello",
      "viewer.hello",
      { clientKind: "browser", protocolVersions: [1] },
      { "x-jig-active-work": "1", ...asks },
    );
    expect(status).toBe(200);
    const hello = payload as unknown as ViewerHelloReply["payload"];
    return [hello.repositories, hello.operateRepositories];
  };
  const asks = { "x-jig-operate-repositories": "1" };
  const both = await signedIn(hub, "both", ["readers", "operators"]);
  expect(await rights(both, asks)).toEqual([[WIDGETS.repoId], []]);
  // A page from before the field refuses a reply that has it.
  expect(await rights(both, {})).toEqual([[WIDGETS.repoId], undefined]);
  await hub.admin.allowViewer(
    personal("mixed", { repositories: [SECRETS.repoId] }),
  );
  const mixed = await signedIn(hub, "mixed", ["readers"]);
  const [reads, acts] = await rights(mixed, asks);
  expect([...(reads ?? [])].sort()).toEqual([SECRETS.repoId, WIDGETS.repoId]);
  expect(acts).toEqual([SECRETS.repoId]);
  // Who may act wherever they read is told nothing more.
  await hub.admin.allowViewer(personal("own"));
  const own = await signedIn(hub, "own");
  expect((await rights(own, asks))[1]).toBeUndefined();
});

test("the group's `all` is what the Hub serves", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings({ ...READERS, repositories: "all" });
  await using hub = await openWork(scratch, { oidc });
  expect(await seen(await signedIn(hub, "one", ["readers"]))).toEqual([
    SECRETS.repoId,
    WIDGETS.repoId,
  ]);
});

test("a person revoked by subject before the first sign-in stays out until allowed", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.revokeViewer({ viewer: "oidc-subject:early", ...operator });
  await refusedPage(hub, person("early", ["readers"]));
  expect(hub.hub.findViewer(nameOf("early"))).toMatchObject({
    status: "revoked",
    grantRevision: 1,
  });
  await hub.admin.allowViewer(personal("early", none));
  expect(await seen(await signedIn(hub, "early", ["readers"]))).toEqual([
    WIDGETS.repoId,
  ]);
});

test("revoking a member of a group ends their sessions and tokens at once, and signing in again is refused until allowed", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const member = await signedIn(hub, "member", ["readers"]);
  const { payload } = await member.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("one").payload,
  );
  const cli = bearer(payload.token);
  expect(await hello(hub, cli, "cli")).toMatchObject({ status: 200 });
  await hub.admin.revokeViewer({ viewer: nameOf("member"), ...operator });
  expect(await member.me()).toEqual(refused(401, "unauthorized"));
  expect((await hello(hub, cli, "cli")).status).toBe(401);
  await refusedPage(hub, person("member", ["readers"]));
  scratch.advance(30 * DAY);
  await refusedPage(hub, person("member", ["readers"]));
  await hub.admin.allowViewer(personal("member", none));
  await signedIn(hub, "member", ["readers"]);
  // The ended session and token do not come back with it.
  expect(await member.me()).toEqual(refused(401, "unauthorized"));
  expect((await hello(hub, cli, "cli")).status).toBe(401);
});

test("a revoked member of a mapped group is not told that their groups have no access", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.revokeViewer({ viewer: "oidc-subject:member", ...operator });
  const page = await refusedPage(hub, person("member", ["readers"]));
  expect(page).toContain("nobody has given you access");
  expect(page).not.toContain("groups");
});

test.each([
  ["issuer", { issuer: "https://moved.example.test" }],
  ["groupClaim", { groupClaim: "roles" }],
])(
  "another %s ends the provider's open sessions and their tokens, and a start that changes nothing doesn't",
  async (_setting, changed) => {
    using scratch = enrollmentScratch();
    const { settings, oidc } = oidcSettings(READERS);
    await using hub = await openWork(scratch, { oidc });
    await hub.admin.allowViewer(terms);
    const front = await hub.viewers.openSession("front:alice:40example.com");
    const member = await signedIn(hub, "member", ["readers"]);
    const { payload } = await member.read(
      "/feed/tokens/issue",
      "viewer.token.issue",
      issue("one").payload,
    );
    // Somebody allowed by name has a token of a session, and one of the server.
    const { viewer } = await hub.admin.allowViewer(personal("allowed"));
    const { payload: made } = await (
      await signedIn(hub, "allowed", ["readers"])
    ).read("/feed/tokens/issue", "viewer.token.issue", issue("two").payload);
    const given = await hub.admin.issueToken({
      viewer,
      tokenClass: "human-cli",
      label: "server",
      lifetimeMs: HOUR,
    });
    const named = () =>
      Promise.all(
        [made.token, given.token].map(
          async (token) => (await hello(hub, bearer(token), "cli")).status,
        ),
      );
    await hub.restart();
    expect(await named()).toEqual([200, 200]);
    expect((await member.me()).status).toBe(200);
    Object.assign(settings, changed);
    await hub.restart();
    expect(await member.me()).toEqual(refused(401, "unauthorized"));
    expect(
      (await hello(hub, bearer(payload.token), "cli")).status,
    ).toBeGreaterThanOrEqual(401);
    const { sessionHash } = hub.hub.findToken(payload.tokenId) ?? {};
    expect(hub.hub.findSession(sessionHash ?? "")).toBeUndefined();
    expect(await named()).toEqual([401, 200]);
    // A session that no provider opened is not concerned.
    const alice = { Cookie: `__Host-jig_session=${front.token}` };
    expect((await ask(hub, "auth", "/auth/me", alice)).status).toBe(200);
  },
);

test("a token's request is refused when its group part ends after it was admitted", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.allowViewer(
    personal("both", { repositories: [SECRETS.repoId] }),
  );
  const session = await signedIn(hub, "both", ["readers"]);
  const { payload } = await session.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("one").payload,
  );
  const admitted = async () => {
    const principal = await hub.viewers.auth.bearer(
      { instanceId: "hub", token: payload.token, path: "/feed/hello" },
      new AbortController().signal,
      0,
    );
    if (!principal?.session) throw new Error("the token admits nobody");
    return principal.session.access;
  };
  const before = await admitted();
  expect(hub.viewers.verifyAccess(before)).toMatchObject({ ok: true });
  await session.leave();
  // The grant's revision and the token are the same; only the group is gone.
  expect(hub.viewers.verifyAccess(before)).toMatchObject({
    ok: false,
    code: "grant-changed",
  });
  expect(hub.viewers.verifyAccess(await admitted())).toMatchObject({
    ok: true,
  });
});

test("allow without terms lifts a revocation and clears the old terms, only for a person of the provider", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.allowViewer(
    personal("back", {
      capabilities: ["work.read", "work.merge"],
      forgeLogin: "back-github",
    }),
  );
  await hub.admin.revokeViewer({ viewer: "oidc-subject:back", ...operator });
  await hub.admin.allowViewer(personal("back", none));
  expect(hub.hub.findViewer(nameOf("back"))).toMatchObject({
    status: "active",
    repositories: [],
    capabilities: [],
  });
  expect(hub.hub.findViewer(nameOf("back"))).not.toHaveProperty("forgeLogin");
  await refusedPage(hub, person("back", []));
  const back = await signedIn(hub, "back", ["readers"]);
  expect((await back.me()).payload).toMatchObject({
    capabilities: ["work.read"],
  });
  await expect(hub.admin.allowViewer({ ...terms, ...none })).rejects.toThrow();
});

test("the command allows without a scope only a person of the provider", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const allow = (viewer: string, more: object = {}) =>
    viewerCommands.allow?.(hub.admin, {
      viewer,
      days: 1,
      actor: "operator",
      ...more,
    });
  await hub.admin.revokeViewer({ viewer: "oidc-subject:one", ...operator });
  await refusedPage(hub, person("one", ["readers"]));
  expect(await allow("oidc-subject:one")).toMatchObject({
    viewer: nameOf("one"),
    capabilities: [],
  });
  await signedIn(hub, "one", ["readers"]);
  for (const [viewer, more] of [
    ["front:alice@example.com", {}],
    ["service:one", {}],
    ["oidc-subject:one", { scope: {} }],
    ["oidc-subject:one", { scope: null }],
  ] as const)
    expect(() => allow(viewer, more)).toThrow("invalid scope capabilities");
  // Only a group of the provider puts anybody in a team.
  for (const fleetScope of ["team-scoped", "owned"]) {
    const scope = {
      capabilities: ["fleet.read"],
      repositories: [],
      fleetScope,
    };
    expect(() => allow("oidc-subject:one", { scope })).toThrow(
      "invalid scope fleetScope",
    );
  }
});

test("a name that is no digest revokes and allows nobody", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  for (const viewer of [
    "oidc:member",
    "oidc-subject:",
    "oidc-subject:\u00e9",
  ]) {
    await expect(
      hub.admin.revokeViewer({ viewer, ...operator }),
    ).rejects.toThrow();
    await expect(hub.admin.allowViewer({ ...terms, viewer })).rejects.toThrow();
  }
});

test("a sign-in's record ends with the newest session, and moving it leaves other sessions and tokens working", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const first = await signedIn(hub, "member", ["readers"]);
  expect(hub.hub.findViewer(nameOf("member"))).toMatchObject({
    grantRevision: 1,
    expiresAtMs: first.expiresAtMs,
    capabilities: [],
  });
  const { payload } = await first.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("one", { ttlMs: 11 * HOUR }).payload,
  );
  scratch.advance(HOUR);
  const second = await signedIn(hub, "member", ["readers"]);
  expect(hub.hub.findViewer(nameOf("member"))).toMatchObject({
    grantRevision: 2,
    expiresAtMs: second.expiresAtMs,
  });
  expect(await seen(first)).toEqual([WIDGETS.repoId]);
  expect(await seen(second)).toEqual([WIDGETS.repoId]);
  const cli = bearer(payload.token);
  expect(await hello(hub, cli, "cli")).toMatchObject({ status: 200 });
  // A sign-in that moves nothing raises no revision, also with another name.
  await hub.signIn(person("member", ["readers"], { name: "New Name" }));
  expect(revisionOf(hub, "member")).toBe(2);
  expect(hub.admin.viewers()).toContainEqual(
    expect.objectContaining({
      viewer: nameOf("member"),
      email: "member@company.example.test",
      displayName: "New Name",
    }),
  );
  // The first session ends at its own time, and its token's access with it.
  scratch.advance(11 * HOUR);
  expect(await first.me()).toEqual(refused(401, "unauthorized"));
  expect((await hello(hub, cli, "cli")).status).toBeGreaterThanOrEqual(401);
  expect(await seen(second)).toEqual([WIDGETS.repoId]);
  scratch.advance(HOUR);
  expect(await second.me()).toEqual(refused(401, "unauthorized"));
});

test("a replaced token keeps its grace when only the record's end moves, and loses it when the access changes", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const first = await signedIn(hub, "member", ["readers"]);
  const { payload } = await first.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("one").payload,
  );
  const cli = bearer(payload.token);
  const refreshed = await first.read(
    "/feed/tokens/refresh",
    "viewer.token.refresh",
    refreshOf(payload.tokenId, "two").payload,
  );
  expect(refreshed.status).toBe(200);
  expect(revisionOf(hub, "member")).toBe(1);
  scratch.advance(1000);
  await signedIn(hub, "member", ["readers"]);
  expect(revisionOf(hub, "member")).toBe(2);
  expect(await hello(hub, cli, "cli")).toMatchObject({ status: 200 });
  await hub.admin.allowViewer(
    personal("member", { repositories: [SECRETS.repoId] }),
  );
  expect((await hello(hub, cli, "cli")).status).toBeGreaterThanOrEqual(401);
});

test("own terms given to a signed-in person last as long as they say", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  const early = await signedIn(hub, "later", ["readers"]);
  await hub.admin.allowViewer(
    personal("later", { repositories: [SECRETS.repoId] }),
  );
  scratch.advance(11 * HOUR);
  const { payload } = await early.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("long", { ttlMs: 24 * HOUR }).payload,
  );
  scratch.advance(2 * HOUR);
  // The session is over and with it the group; the own part goes on.
  expect(await early.me()).toEqual(refused(401, "unauthorized"));
  const now = await hello(hub, bearer(payload.token), "cli");
  expect(now).toMatchObject({ status: 200 });
  expect(await seen(await signedIn(hub, "later"))).toEqual([SECRETS.repoId]);
});

test("shorter own terms do not cut off the session of a group", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  const member = await signedIn(hub, "short", ["readers"]);
  await hub.admin.allowViewer(
    personal("short", { repositories: [SECRETS.repoId], lifetimeMs: HOUR }),
  );
  expect(await seen(member)).toEqual([SECRETS.repoId, WIDGETS.repoId]);
  scratch.advance(HOUR);
  // The person's own terms give nothing any more, and stop nothing.
  expect(await seen(member)).toEqual([WIDGETS.repoId]);
  expect(await hold(member, HIDDEN)).toEqual(refused(403, "outside-scope"));
  const again = await signedIn(hub, "short", ["readers"]);
  expect(await seen(again)).toEqual([WIDGETS.repoId]);
  await refusedPage(hub, person("short", []));
});

test("a token has its session's group access only while that session is open", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await hub.admin.allowViewer(
    personal("both", { repositories: [SECRETS.repoId] }),
  );
  const session = await signedIn(hub, "both", ["readers"]);
  const issued = await session.read(
    "/feed/tokens/issue",
    "viewer.token.issue",
    issue("one").payload,
  );
  // Refreshed in another session, it still names the one that made it.
  const other = await signedIn(hub, "both", ["readers"]);
  const refreshed = await other.read(
    "/feed/tokens/refresh",
    "viewer.token.refresh",
    refreshOf(issued.payload.tokenId, "two").payload,
  );
  expect(refreshed.status).toBe(200);
  const cli = bearer(refreshed.payload.token);
  const repositories = async () => {
    const reply = await fetch(`${hub.listeners.feed?.origin}/feed/work/list`, {
      method: "POST",
      headers: { ...cli, "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: "work.list",
        v: 1,
        id: "list",
        payload: {},
      }),
    });
    const { payload } = (await reply.json()) as WorkListReply;
    return [...new Set(payload.items.map(({ repoId }) => repoId))].sort();
  };
  expect(await repositories()).toEqual([SECRETS.repoId, WIDGETS.repoId]);
  // The other session is still open, and lends it nothing.
  expect((await session.leave()).status).toBe(200);
  expect(await repositories()).toEqual([SECRETS.repoId]);
});

test("a person taken out of a group at the provider loses it at the next sign-in", async () => {
  using scratch = enrollmentScratch();
  const { oidc } = oidcSettings(READERS);
  await using hub = await openWork(scratch, { oidc });
  await signedIn(hub, "left", ["readers"]);
  await refusedPage(hub, person("left", ["cooks"]));
});

test("a narrowed mapping holds from the first request after the start, and raises only whom it narrows", async () => {
  using scratch = enrollmentScratch();
  const { settings, oidc } = oidcSettings(READERS, OPERATORS);
  await using hub = await openWork(scratch, { oidc });
  storeOrders(hub);
  const reader = await signedIn(hub, "reader", ["readers"]);
  const worker = await signedIn(hub, "worker", ["operators"]);
  expect(await seen(reader)).toEqual([WIDGETS.repoId]);
  settings.groupGrants = [
    READERS,
    { ...OPERATORS, capabilities: ["health.read"] },
  ];
  await hub.restart();
  expect(revisionOf(hub, "reader")).toBe(1);
  expect(revisionOf(hub, "worker")).toBe(2);
  expect(await seen(reader)).toEqual([WIDGETS.repoId]);
  expect(await hold(worker, HIDDEN)).toEqual(refused(403, "outside-scope"));
  settings.groupGrants = [];
  await hub.restart();
  expect(revisionOf(hub, "reader")).toBe(2);
  expect(await reader.me()).toEqual(refused(403, "outside-scope"));
  // Whoever has nothing left can still sign out.
  expect(await reader.leave()).toMatchObject({
    status: 200,
  });
  // The same mapping again changes nobody.
  await hub.restart();
  expect(revisionOf(hub, "worker")).toBe(3);
});

test("turning company sign-in off ends every way in that it opened, also once it is on again", async () => {
  using scratch = enrollmentScratch();
  const { settings } = oidcSettings(READERS);
  let on = true;
  await using hub = await openWork(scratch, {
    oidc: () => (on ? settings : undefined),
  });
  await hub.admin.allowViewer(personal("allowed"));
  const browsers = [
    await signedIn(hub, "allowed", ["readers"]),
    await signedIn(hub, "member", ["readers"]),
  ];
  const headers: Record<string, string>[] = [];
  for (const { read } of browsers) {
    const { payload } = await read(
      "/feed/tokens/issue",
      "viewer.token.issue",
      issue("cli").payload,
    );
    headers.push(bearer(payload.token));
  }
  const answers = async () => ({
    sessions: await Promise.all(
      browsers.map(async ({ me }) => (await me()).status),
    ),
    tokens: await Promise.all(
      headers.map(async (proof) => (await hello(hub, proof, "cli")).status),
    ),
  });
  expect(await answers()).toEqual({ sessions: [200, 200], tokens: [200, 200] });
  const shut = { sessions: [401, 401], tokens: [401, 401] };
  on = false;
  await hub.restart();
  expect(await answers()).toEqual(shut);
  on = true;
  await hub.restart();
  expect(await answers()).toEqual(shut);
  // Nobody was revoked: each signs in again and has what they had.
  expect((await (await signedIn(hub, "allowed")).me()).status).toBe(200);
  const member = await signedIn(hub, "member", ["readers"]);
  expect((await member.me()).status).toBe(200);
});

test("a Hub without a provider keeps no mapping and signs nobody in", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openWork(scratch);
  await expect(hub.signIn(person("one", ["readers"]))).rejects.toThrow();
  storeWork(hub, (db) =>
    expect(
      db
        .query("SELECT 1 FROM event_record WHERE family IN ('group-grants')")
        .all(),
    ).toEqual([]),
  );
});

test("the person's name is a digest of the issuer and the subject", () => {
  expect(ISSUER).toStartWith("https://");
  expect(nameOf("one")).toMatch(/^oidc:[0-9a-f]{64}$/);
  expect(nameOf("one")).not.toBe(nameOf("two"));
});
