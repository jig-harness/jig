// Scope: access that was withdrawn after a backup, over the Hub's real listeners:
// tokens, sign-ins, viewers, hosts and a host's key. Restoring that backup, also
// for a second time, gives none of it back and leaves what was not withdrawn.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { copyDatabase } from "../../../packages/hub/src/storage/copy.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  request,
  type Scratch,
  type TestHub,
} from "../hub-enrollment-fixture.ts";
import {
  ALICE,
  asAlice,
  ask,
  bearer,
  browser,
  DAY,
  hello,
  issue,
  refreshOf,
  refused,
  revokeOf,
  signIn,
  terms,
  tokens,
} from "../hub-viewer-requests.ts";
import { HOLD_MS } from "./installation.ts";

/** Restore one backup over the Hub's database as often as a test asks. */
function backupOf(hub: TestHub, scratch: Scratch) {
  const { databasePath } = hub.config;
  const backup = join(scratch.directory, "old-backup.sqlite");
  copyDatabase(databasePath, backup);
  return {
    restore: () =>
      hub.restart(Number(new URL(hub.pin.hubUrl).port), "restore", () => {
        for (const suffix of ["", "-wal", "-shm"])
          rmSync(databasePath + suffix, { force: true });
        copyDatabase(backup, databasePath);
      }),
  };
}

/** The grants that each partition admits requests under. */
function admitted(hub: TestHub) {
  using db = new Database(hub.config.databasePath, { readonly: true });
  return db.query("SELECT * FROM access_revision ORDER BY p,subject").all();
}

/** Check before the restore, then while a restored Hub still waits and once it
 * admits again, for two restores of the same backup. */
async function throughRestores(
  hub: TestHub,
  scratch: Scratch,
  { restore }: ReturnType<typeof backupOf>,
  check: (admits: boolean) => Promise<void>,
) {
  await check(true);
  const grants = admitted(hub);
  for (const epoch of [1, 2]) {
    await restore();
    expect(admitted(hub)).toEqual(grants);
    expect(hub.hub.fence.recoveryEpoch).toBe(epoch);
    expect(hub.hub.quarantine().active).toBe(true);
    await check(false);
    scratch.advance(HOLD_MS);
    expect(hub.hub.quarantine().active).toBe(false);
    await check(true);
  }
}

const asBob = { ...asAlice, "x-jig-viewer": "bob" };
const asCarol = { ...asAlice, "x-jig-viewer": "carol" };

test("an old backup brings back no token, sign-in or viewer that was withdrawn since", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const carol = { ...terms, viewer: "front:carol" };
  for (const viewer of [ALICE, "front:bob", carol.viewer])
    await hub.admin.allowViewer({ ...terms, viewer });
  const alice = await browser(hub);
  const issued = async (key: string, headers = alice) =>
    (await tokens(hub, headers, "issue", issue(key))).payload;
  const kept = await issued("kept");
  const revoked = await issued("revoked");
  const replaced = await issued("replaced");
  const ofBob = await issued("bob", await browser(hub, asBob));
  const signedIn = await signIn(hub);
  const elsewhere = await signIn(hub);
  const backup = backupOf(hub, scratch);

  // The backup holds all of this as good.
  for (const { cookie } of [signedIn, elsewhere])
    expect((await ask(hub, "auth", "/auth/me", cookie)).status).toBe(200);
  for (const { token } of [kept, revoked, replaced, ofBob])
    expect(await hello(hub, bearer(token), "cli")).toMatchObject({
      status: 200,
    });
  expect(await tokens(hub, alice, "revoke", revokeOf(revoked.tokenId))).toEqual(
    expect.objectContaining({ status: 200 }),
  );
  const next = await tokens(
    hub,
    alice,
    "refresh",
    refreshOf(replaced.tokenId, "next"),
  );
  expect(next.status).toBe(200);
  expect(
    await ask(hub, "auth", "/auth/logout-all", signedIn.write),
  ).toMatchObject({ status: 200 });
  await hub.admin.revokeViewer({ viewer: "front:bob", actor: "operator" });
  await hub.admin.allowViewer({ ...carol, capabilities: ["work.read"] });
  // A replaced token keeps working for a minute.
  scratch.advance(60_000);

  await throughRestores(hub, scratch, backup, async () => {
    for (const { token } of [revoked, replaced, ofBob])
      expect(await hello(hub, bearer(token), "cli")).toEqual(
        refused(401, "token-revoked"),
      );
    for (const { cookie } of [signedIn, elsewhere])
      expect(await ask(hub, "auth", "/auth/me", cookie)).toEqual(
        refused(401, "unauthorized"),
      );
    expect((await hello(hub, asBob)).status).toBe(403);
    expect(await hello(hub, asCarol)).toMatchObject({
      status: 200,
      payload: { capabilities: ["work.read"], grantRevision: 2 },
    });
    for (const { token } of [kept, next.payload])
      expect(await hello(hub, bearer(token), "cli")).toMatchObject({
        status: 200,
      });
  });
});

const WIDGETS = "sample/widgets";
const OTHER = "sample/other";

test("an old backup brings back no host, host key or wider host grant that ended since", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const [revoked, rotated, narrowed, demoted] = [
    "revoked",
    "rotated",
    "narrowed",
    "demoted",
  ].map((name) => openHost(scratch, hub, name));
  assert(revoked && rotated && narrowed && demoted);
  /** Ask to own a repository, under the grant that the host knows. */
  const own = ({ state }: typeof revoked, repository: string) => {
    const { hostId, incarnation: boot, grantRevision } = state.current();
    const nowMs = scratch.clock.now();
    return hub.hub.acquireOwnerLease({
      hostId,
      boot,
      grantRevision,
      repository,
      leaseId: crypto.randomUUID(),
      nowMs,
      expiresAtMs: nowMs + 60_000,
    });
  };
  const owns = { ok: true };
  const wide = { ...request.scope, repositories: [WIDGETS, OTHER] };
  const { hostId } = await revoked.join();
  const enrollment = await rotated.join();
  const { hostId: narrowedId } = await narrowed.join({
    ...request,
    scope: wide,
  });
  const { hostId: demotedId } = await demoted.join();
  // A host may replace its key in the last days of its grant.
  scratch.advance(77 * DAY);
  // Each right that ends below is in use when the backup is made.
  expect(await own(narrowed, OTHER)).toMatchObject(owns);
  expect(await own(demoted, WIDGETS)).toMatchObject(owns);
  scratch.advance(HOLD_MS);
  const backup = backupOf(hub, scratch);

  const oldKey = openHost(scratch, hub, "old-key");
  oldKey.state.write(enrollment);
  await rotated.rotate();
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  await hub.admin.changeGrant({
    hostId: narrowedId,
    scope: { ...wide, repositories: [WIDGETS] },
    ownerEligible: true,
    actor: "operator",
  });
  await hub.admin.changeGrant({
    hostId: demotedId,
    scope: request.scope,
    ownerEligible: false,
    actor: "operator",
  });

  const ended = { code: "credential-revoked" };
  await throughRestores(hub, scratch, backup, async (admits) => {
    await expect(revoked.status()).rejects.toMatchObject(ended);
    await expect(oldKey.status()).rejects.toMatchObject(ended);
    for (const host of [rotated, narrowed, demoted])
      expect(await host.status()).toMatchObject({ grantRevision: 2 });
    if (!admits) {
      // While it waits, the restored Hub gives nobody a repository.
      for (const [host, repository] of [
        [narrowed, OTHER],
        [demoted, WIDGETS],
        [narrowed, WIDGETS],
      ] as const)
        expect(await own(host, repository)).toEqual({
          ok: false,
          code: "grant-unavailable",
        });
      return;
    }
    expect(await own(narrowed, OTHER)).toEqual({
      ok: false,
      code: "outside-scope",
    });
    expect(await own(demoted, WIDGETS)).toEqual({
      ok: false,
      code: "owner-ineligible",
    });
    expect(await own(narrowed, WIDGETS)).toMatchObject(owns);
  });
});
