// Scope: the decisions on people of a company's identity provider, on each
// engine: a session with groups, the end of the person's record, a changed
// mapping, a revocation before the first sign-in, the issuer of a stored name,
// and a group's part of a measurement read.
import { expect, test } from "bun:test";
import type { GroupGrant } from "../../packages/hub/src/core/viewer/group-access.ts";
import { viewerSubject } from "../../packages/hub/src/storage/viewers.ts";
import { open, recoveryFixture } from "./hub-storage-recovery-fixture.ts";

const ONE = `oidc:${"1".repeat(64)}`;
const TWO = `oidc:${"2".repeat(64)}`;
const profile = { email: "one@example.test", displayName: "One" };
const session = (principalId: string, key: string, groups = ["readers"]) => ({
  principalId,
  sessionHash: key.repeat(64),
  signedInAtMs: 1,
  expiresAtMs: Date.UTC(2100, 0, Number.parseInt(key, 16)),
  groups,
});
const READERS: GroupGrant = {
  group: "readers",
  repositories: ["sample/widgets"],
  capabilities: ["work.read"],
  fleetScope: "none",
};
const OTHERS: GroupGrant = { ...READERS, group: "others" };

test("a session's groups, the record's end and a narrowed mapping are decided alike on each engine", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const signIn = (
    person: string,
    key: string,
    groups?: string[],
    groupAccess = true,
  ) =>
    hub.admitSession(session(person, key, groups), key.repeat(32), {
      groupAccess,
      profile,
    });
  expect(await hub.adoptGroupGrants([READERS, OTHERS])).toMatchObject({
    ok: true,
    changed: true,
  });
  expect(await hub.adoptGroupGrants([OTHERS, READERS])).toMatchObject({
    changed: false,
  });

  expect(await signIn(ONE, "3", [], false)).toMatchObject({
    ok: false,
    code: "grant-unavailable",
  });
  expect(await signIn(ONE, "4")).toMatchObject({ ok: true });
  expect(await signIn(TWO, "5", ["others"])).toMatchObject({ ok: true });
  expect(hub.findViewer(ONE)).toMatchObject({
    grantRevision: 1,
    capabilities: [],
    expiresAtMs: session(ONE, "4").expiresAtMs,
  });
  expect(hub.viewerProfile(ONE)).toEqual(profile);
  expect(hub.findSession("4".repeat(64))).toMatchObject({
    groups: ["readers"],
  });
  // A later session moves the end, and an earlier one doesn't.
  await signIn(ONE, "6");
  await signIn(ONE, "3");
  expect(hub.findViewer(ONE)).toMatchObject({
    grantRevision: 2,
    signInEndsAtMs: session(ONE, "6").expiresAtMs,
  });

  // Terms of their own last beside the sessions, which stay open.
  await hub.grantViewer(
    {
      principalId: ONE,
      principalKind: "human",
      repositories: ["sample/widgets"],
      capabilities: ["work.read"],
      fleetScope: "none",
      expiresAtMs: Date.UTC(2099, 0),
    },
    "operator",
  );
  expect(hub.findViewer(ONE)).toMatchObject({
    grantRevision: 3,
    expiresAtMs: Date.UTC(2099, 0),
    signInEndsAtMs: session(ONE, "6").expiresAtMs,
  });

  // Only the person whose groups give less gets a new revision.
  await hub.adoptGroupGrants([READERS]);
  expect(hub.findViewer(ONE)).toMatchObject({ grantRevision: 3 });
  expect(hub.findViewer(TWO)).toMatchObject({ grantRevision: 2 });
});

test("a name keeps the issuer it was first written under, on each engine", async () => {
  using f = recoveryFixture();
  let nowMs = Date.UTC(2099, 0);
  using hub = await open(f, { now: () => nowMs });
  const startWith = (issuer: string) => {
    nowMs += 1;
    return hub.adoptGroupGrants([], { issuer, groupClaim: "groups" });
  };
  await startWith("https://one.example.test");
  await hub.revokeViewer(ONE, "operator");
  await startWith("https://two.example.test");
  await hub.revokeViewer(TWO, "operator");
  expect(hub.issuerNames()).toEqual([
    { principalId: ONE, issuer: "https://one.example.test" },
    { principalId: TWO, issuer: "https://two.example.test" },
  ]);
  // The old revocation is lifted, so nothing is left to deal with.
  await hub.grantViewer(
    {
      principalId: ONE,
      principalKind: "human",
      repositories: [],
      capabilities: [],
      fleetScope: "none",
      expiresAtMs: Date.UTC(2100, 0),
    },
    "operator",
  );
  expect(hub.issuerNames()).toMatchObject([{ principalId: TWO }]);
});

test("a group's part of a measurement read holds while its session is open, on each engine", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  await hub.admitSession(session(ONE, "4"), "4".repeat(32), {
    groupAccess: true,
    profile,
  });
  await hub.propagateGrant(viewerSubject(ONE));
  const totals = (sessionHash: string) =>
    hub.measurementTotals(
      {
        subject: viewerSubject(ONE),
        grantRevision: 1,
        repositories: [{ repositoryId: "1", repoId: "sample/widgets" }],
        parts: [
          {
            repositories: ["sample/widgets"],
            capabilities: ["work.read"],
            sessionHash,
          },
        ],
      },
      { resolution: "day", startMs: 0, measure: "merges" },
    );
  const outside = { ok: false, code: "outside-scope" };
  expect(totals("4".repeat(64))).toMatchObject({
    ok: true,
    covers: ["sample/widgets"],
  });
  expect(totals("5".repeat(64))).toMatchObject(outside);
  await hub.endSessions(ONE, "4".repeat(64));
  expect(totals("4".repeat(64))).toMatchObject(outside);
});

test("a person is revoked before any record of them, on each engine", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  expect(await hub.revokeViewer(ONE, "operator")).toMatchObject({ ok: true });
  expect(
    await hub.admitSession(session(ONE, "4"), "4".repeat(32), {
      groupAccess: true,
      profile,
    }),
  ).toMatchObject({ ok: false, code: "grant-unavailable" });
  expect(await hub.revokeViewer("front:nobody", "operator")).toMatchObject({
    ok: false,
    code: "not-found",
  });
});

test("signing out everywhere ends the tokens a session made, and another source of groups the provider's sessions, on each engine", async () => {
  using f = recoveryFixture();
  using hub = await open(f);
  const source = {
    issuer: "https://company.example.test",
    groupClaim: "groups",
  };
  const adopt = (asked?: typeof source) =>
    hub.adoptGroupGrants([READERS], asked);
  expect(await adopt(source)).toMatchObject({ ok: true, changed: true });
  expect(await adopt(source)).toMatchObject({ changed: false });
  const signIn = (key: string) =>
    hub.admitSession(session(ONE, key), key.repeat(32), {
      groupAccess: true,
      profile,
    });
  const token = (tokenId: string, sessionHash?: string) =>
    hub.admitToken(
      {
        tokenId,
        secretHash: tokenId.repeat(64),
        principalId: ONE,
        tokenClass: "human-cli",
        label: "laptop",
        repositories: ["sample/widgets"],
        capabilities: ["work.read"],
        createdAtMs: 1,
        renewedUntilMs: Date.UTC(2100, 0),
        expiresAtMs: Date.UTC(2100, 0),
        revokedAtMs: null,
        grantRevision: hub.findViewer(ONE)?.grantRevision ?? 0,
        ...(sessionHash ? { sessionHash } : {}),
      },
      `issue:${tokenId}`,
    );
  await signIn("6");
  await signIn("5");
  expect(await token("a", "6".repeat(64))).toMatchObject({ ok: true });
  expect(await token("b", "5".repeat(64))).toMatchObject({ ok: true });
  expect(await token("c")).toMatchObject({ ok: true });
  // One session's end leaves every token its record.
  await hub.endSessions(ONE, "5".repeat(64));
  expect(hub.findToken("b")?.revokedAtMs).toBeNull();
  await hub.endSessions(ONE, "6".repeat(64), true);
  expect(hub.findToken("a")?.revokedAtMs).toBeNumber();
  expect(hub.findToken("b")?.revokedAtMs).toBeNumber();
  expect(hub.findToken("c")?.revokedAtMs).toBeNull();

  await signIn("4");
  // A start without a provider keeps the source, so its return changes nothing.
  await adopt();
  await adopt(source);
  expect(hub.findSession("4".repeat(64))).toBeDefined();
  await adopt({ ...source, groupClaim: "roles" });
  expect(hub.findSession("4".repeat(64))).toBeUndefined();
});
