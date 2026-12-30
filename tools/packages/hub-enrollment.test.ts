import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { createPrivateKey } from "node:crypto";
import { once } from "node:events";
import { readFileSync, statSync } from "node:fs";
import { type AddressInfo, createServer } from "node:net";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import { joinHub } from "../../packages/dispatcher/src/enrollment/join.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import {
  openHubStorage,
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import { observation } from "../design/hub-storage-fixture.ts";
import { attemptOnHub } from "./hub-effects-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import { isHostHelloReply } from "../../packages/protocol/src/contract/entry.ts";
import traces from "../formal/fixtures/hub-storage-quint-traces.json";
import {
  enrollmentScratch,
  hello,
  ignore,
  openHost,
  openHub,
  request,
  scope,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { openLocalRecoveryAnchor } from "./recovery-log/local-anchor.ts";

const DAY = 86_400_000;

const refused = (code: string) => expect.objectContaining({ code });

test("a host that attemptOnHub enrolls joins although the Hub stalled past the deadline", async () => {
  using stalled = enrollmentScratch({
    realTime: true,
    parent: memoryScratchRoot(),
  });
  using anchor = openLocalRecoveryAnchor(
    join(stalled.directory, "recovery.sqlite"),
    { instanceId: "hub", partitions: ["directory", "work"] },
  );
  let stalls = 0;
  const log: HostedRecoveryLog = {
    ...anchor,
    append(entry) {
      // The Hub gives a join 2 s. A slow sync holds its thread like this.
      if (stalls === 0) {
        stalls += 1;
        Bun.sleepSync(2_100);
      }
      return anchor.append(entry);
    },
  };
  await using on = await attemptOnHub({
    realTime: true,
    recovery: { log, coordinator: anchor },
  });
  expect(stalls).toBe(1);
  expect(on.hub.admin.hosts()).toHaveLength(1);
  expect(on.hub.admin.hosts()[0]?.hostId).toBe(on.enrollment.hostId);
}, 60_000);

test("attemptOnHub asks no second join once the Hub enrolled its host too late", async () => {
  using stalled = enrollmentScratch({
    realTime: true,
    parent: memoryScratchRoot(),
  });
  using anchor = openLocalRecoveryAnchor(
    join(stalled.directory, "recovery.sqlite"),
    { instanceId: "hub", partitions: ["directory", "work"] },
  );
  let commits = 0;
  const log: HostedRecoveryLog = {
    ...anchor,
    append(entry) {
      // The join, its approval, then the redemption, which the Hub gives 5 s
      // and answers late after it enrolled the host.
      if (commits++ === 2) Bun.sleepSync(5_200);
      return anchor.append(entry);
    },
  };
  const outcome = await attemptOnHub({
    realTime: true,
    recovery: { log, coordinator: anchor },
  }).then(
    async (on) => {
      const hosts = on.hub.admin.hosts().length;
      await on[Symbol.asyncDispose]();
      return `enrolled ${hosts} hosts`;
    },
    (error: unknown) => String(error),
  );
  expect(outcome).toMatch(/may have enrolled this computer as host \w+/);
}, 60_000);

test("a host joins, inspects its status and leaves", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  await expect(host.join()).rejects.toEqual(refused("already-enrolled"));
  expect(await host.status()).toMatchObject({
    hostId,
    grantRevision: 1,
    scope,
  });
  expect(hub.admin.hosts()).toMatchObject([{ hostId, status: "active" }]);
  expect(await host.leave("operator-leave")).toMatchObject({
    hostId,
    alreadyRevoked: false,
  });
  expect(host.state.read()).toBeUndefined();
  expect(hub.admin.hosts()).toMatchObject([{ status: "revoked" }]);
});

async function holdWithRestoredEffect(
  hub: Awaited<ReturnType<typeof openHub>>,
  scratch: ReturnType<typeof enrollmentScratch>,
  enrollment: { hostId: string; incarnation: string; grantRevision: number },
  id: string,
) {
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const launch = await reserveLaunch(
    hub.hub,
    {
      hostId: enrollment.hostId,
      boot: enrollment.incarnation,
      grantRevision: enrollment.grantRevision,
    },
    scratch.clock.now(),
    id,
  );
  expect(await hub.hub.consumeEffect(launch)).toMatchObject({ ok: true });
}

function claimDuringHold(
  enrollment: Parameters<typeof signedBy>[0],
  hub: Awaited<ReturnType<typeof openHub>>,
  scratch: ReturnType<typeof enrollmentScratch>,
  id: string,
) {
  return signedBy(
    enrollment,
    hub.pin,
    scratch.clock,
    "/v1/work/claim",
    {
      kind: "work.claim",
      v: 1,
      id,
      payload: {
        idempotencyKey: id,
        offerId: "a".repeat(32),
        workId: "test-work",
        expectedEvidenceRevision: 1,
        evaluationGeneration: 1,
        grantRevision: enrollment.grantRevision,
      },
    },
    { "x-jig-recovery-epoch": String(hub.hub.fence.recoveryEpoch) },
  )();
}

test.each([359_999, 360_000])("allows leave after %i ms", async (elapsed) => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const holder = openHost(scratch, hub, "holder");
  const held = await holder.join();
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  const other = openHost(scratch, hub, "other");
  const otherEnrollment = await other.join();
  await holdWithRestoredEffect(hub, scratch, held, "leave-hold");
  await hub.restart(0, "restore");
  expect(await host.status()).toMatchObject({
    quarantineActive: true,
    recoveryEpoch: 1,
  });
  const deadline = scratch.clock.now() + 360_000;
  scratch.advance(elapsed);
  const quarantine = {
    active: true,
    endsAtMs: elapsed < 360_000 ? deadline : null,
  };
  expect(hub.hub.quarantine()).toEqual(quarantine);
  expect(
    await claimDuringHold(otherEnrollment, hub, scratch, "claim-leave"),
  ).toMatchObject({
    status: 503,
    kind: "error",
    payload: { code: "quarantine-active" },
  });
  expect(await host.leave("operator-leave")).toMatchObject({
    hostId,
    alreadyRevoked: false,
  });
  expect(hub.admin.hosts()).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ hostId, status: "revoked" }),
    ]),
  );
  expect(hub.hub.quarantine()).toEqual(quarantine);
  expect(await other.status()).toMatchObject({ quarantineActive: true });
});

test("a restored Hub without outstanding effects reopens at the deadline", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  await host.join();
  await hub.restart(0, "restore");
  scratch.advance(359_999);
  expect(await host.status()).toMatchObject({ quarantineActive: true });
  scratch.advance(1);
  expect(await host.status()).toMatchObject({ quarantineActive: false });
});

test.each([0, 360_000])("allows refresh after %i ms", async (elapsed) => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  scratch.advance(77 * DAY);
  await holdWithRestoredEffect(hub, scratch, enrollment, "refresh-hold");
  await hub.restart(0, "restore");
  const deadline = scratch.clock.now() + 360_000;
  scratch.advance(elapsed);
  const quarantine = {
    active: true,
    endsAtMs: elapsed < 360_000 ? deadline : null,
  };
  expect(hub.hub.quarantine()).toEqual(quarantine);
  expect(await host.status()).toMatchObject({ quarantineActive: true });
  expect(
    await claimDuringHold(enrollment, hub, scratch, "claim-refresh"),
  ).toMatchObject({
    status: 503,
    kind: "error",
    payload: { code: "quarantine-active" },
  });
  expect(await host.rotate()).toMatchObject({
    quarantineActive: true,
    grantRevision: 2,
  });
  expect(host.state.read()?.privateKey).not.toBe(enrollment.privateKey);
  expect(hub.hub.quarantine()).toEqual(quarantine);
});

test("an approval needs both fingerprints and grants at most what was asked", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const wrong = `sha256:${"0".repeat(64)}`;
  await expect(
    host.join(request, {
      scope: { repositories: ["sample/other"], queues: [] },
    }),
  ).rejects.toEqual(
    expect.objectContaining({ failure: refused("outside-scope") }),
  );
  scratch.advance(700_000);
  for (const field of ["keyFingerprint", "encryptionKeyFingerprint"]) {
    await expect(host.join(request, { [field]: wrong })).rejects.toEqual(
      refused("join-denied"),
    );
  }
  // Only the fifth mismatch denies the join, and it does so for good.
  let attempts = 0;
  const clock = {
    ...scratch.clock,
    async sleep() {
      const pending = hub.admin.joins().at(-1);
      assert(pending);
      attempts += 1;
      expect(
        await hub.admin.approve({
          ...pending,
          keyFingerprint: wrong,
          ownerEligible: true,
          actor: "operator",
        }),
      ).toMatchObject({ attempts });
    },
  };
  await expect(
    joinHub(hub.pin, request, host.state, ignore, clock),
  ).rejects.toEqual(refused("join-denied"));
  expect(attempts).toBe(5);
  expect(hub.admin.hosts()).toEqual([]);
  const narrow = { repositories: ["sample/widgets"], queues: [] };
  expect(
    await host.join(request, { scope: narrow, ownerEligible: false }),
  ).toMatchObject({ scope: narrow });
  expect(hub.admin.hosts()).toMatchObject([
    { scope: narrow, ownerEligible: false },
  ]);
});

test("revoking a host withdraws an approval that nobody redeemed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const approveAndRevoke = async (rejoinHostId?: string) => {
    const revoked: object[] = [];
    const clock = {
      ...scratch.clock,
      async sleep() {
        const pending = hub.admin.joins().at(-1);
        assert(pending);
        const { hostId = "" } = await hub.admin.approve({
          ...pending,
          ownerEligible: true,
          actor: "operator",
          ...(rejoinHostId ? { rejoinHostId } : {}),
        });
        for (const _ of [1, 2])
          revoked.push(
            await hub.admin
              .revokeHost({ hostId, actor: "operator" })
              .catch((error) => error),
          );
      },
    };
    const { state } = openHost(scratch, hub, `rejoin-${rejoinHostId}`);
    await expect(
      joinHub(hub.pin, request, state, ignore, clock),
    ).rejects.toEqual(refused("join-denied"));
    expect(hub.admin.joins()).toEqual([]);
    return revoked;
  };
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  expect(await approveAndRevoke(hostId)).toMatchObject([
    { hostId, alreadyRevoked: false },
    { hostId, alreadyRevoked: true },
  ]);
  expect(hub.admin.hosts()).toMatchObject([{ hostId, status: "revoked" }]);
  // A host that never joined has only its approval to lose.
  expect(await approveAndRevoke()).toMatchObject([
    { alreadyRevoked: false, releasedLeases: 0 },
    { failure: { code: "not-found" } },
  ]);
  expect(hub.admin.hosts()).toHaveLength(1);
});

test("an approval outlives the revocation and the leave of other hosts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const [revoked, leaving, joining] = ["revoked", "leaving", "joining"].map(
    (name) => openHost(scratch, hub, name),
  );
  assert(revoked && leaving && joining);
  const { hostId } = await revoked.join();
  await leaving.join();
  let approved = "";
  const clock = {
    ...scratch.clock,
    async sleep() {
      const pending = hub.admin.joins().at(-1);
      assert(pending);
      const approval = { ...pending, ownerEligible: true, actor: "operator" };
      approved = (await hub.admin.approve(approval)).hostId ?? "";
      await hub.admin.revokeHost({ hostId, actor: "operator" });
      await leaving.leave("operator-leave");
    },
  };
  expect(
    await joinHub(hub.pin, request, joining.state, ignore, clock),
  ).toMatchObject({ hostId: approved });
});

test("a join that nobody approves runs out", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  let polls = 0;
  const clock = {
    ...scratch.clock,
    async sleep(ms: number) {
      polls += 1;
      scratch.advance(ms * 50);
    },
  };
  await expect(
    joinHub(hub.pin, request, host.state, ignore, clock),
  ).rejects.toEqual(refused("join-expired"));
  expect(polls).toBeGreaterThan(2);
  expect(hub.admin.joins()).toEqual([]);
});

test("a signed request counts once, also after the Hub restarts", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const enrollment = await openHost(scratch, hub).join();
  const first = signedBy(
    enrollment,
    hub.pin,
    scratch.clock,
    "/v1/hello",
    hello(),
  );
  const reused = { status: 401, payload: { code: "nonce-reused" } };
  expect(await first()).toMatchObject({ status: 200 });
  expect(await first()).toMatchObject(reused);
  await hub.restart();
  expect(await first()).toMatchObject(reused);
});

test("a new incarnation fences the old one, which can still leave after revocation", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const old = openHost(scratch, hub, "old");
  old.state.write(enrollment);
  const restarted = await host.restart();
  expect(restarted).toMatchObject({
    fencedIncarnation: enrollment.incarnation,
    grantRevision: 2,
  });
  const fenced = refused("incarnation-fenced");
  await expect(old.status()).rejects.toEqual(fenced);
  await expect(old.restart()).rejects.toEqual(fenced);
  // A retired incarnation never returns, whoever it names as its predecessor.
  const back = signedBy(
    enrollment,
    hub.pin,
    scratch.clock,
    "/v1/hello",
    hello(restarted.incarnation),
  );
  expect(await back()).toMatchObject({
    status: 409,
    payload: { code: "incarnation-fenced" },
  });
  // Losing the reply to the change leaves the host free to ask again.
  host.state.write({
    ...enrollment,
    nextIncarnation: restarted.incarnation,
  });
  expect(await host.restart()).toMatchObject({
    incarnation: restarted.incarnation,
    fencedIncarnation: enrollment.incarnation,
    grantRevision: 2,
  });
  const { hostId } = enrollment;
  const revoked = await hub.admin.revokeHost({ hostId, actor: "operator" });
  expect(revoked).toMatchObject({ alreadyRevoked: false });
  await expect(host.status()).rejects.toEqual(refused("credential-revoked"));
  old.state.write(enrollment);
  for (const copy of [old, host])
    expect(await copy.leave("decommission")).toMatchObject({
      hostId,
      alreadyRevoked: true,
      revokedAtMs: revoked.revokedAtMs,
    });
});

test("a host that lost its owner eligibility still learns its grant", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  expect(hub.admin.hosts()).toMatchObject([{ ownerEligible: true }]);
  await hub.admin.changeGrant({
    hostId,
    scope,
    ownerEligible: false,
    actor: "operator",
  });
  expect(await host.status()).toMatchObject({ grantRevision: 2 });
  expect(await host.restart()).toMatchObject({ grantRevision: 3 });
});

test("a late leave cannot end the enrollment that followed", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const first = openHost(scratch, hub);
  const { hostId } = await first.join();
  await expect(
    openHost(scratch, hub, "twin").join(request, { rejoinHostId: hostId }),
  ).rejects.toEqual(
    expect.objectContaining({ failure: refused("host-conflict") }),
  );
  scratch.advance(700_000);
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  const second = openHost(scratch, hub, "second");
  expect(await second.join(request, { rejoinHostId: hostId })).toMatchObject({
    hostId,
    grantRevision: 3,
  });
  expect(await first.leave("operator-leave")).toMatchObject({
    alreadyRevoked: true,
  });
  expect(await second.status()).toMatchObject({ hostId, grantRevision: 3 });
});

test("a host replaces its key in the last 14 days and the old key ends", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  await expect(host.rotate()).rejects.toEqual(refused("outside-scope"));
  expect(host.state.read()).toEqual(enrollment);
  scratch.advance(77 * DAY);
  const old = openHost(scratch, hub, "old");
  old.state.write(enrollment);
  const rotated = await host.rotate();
  expect(rotated).toMatchObject({
    grantRevision: 2,
    grantExpiresAtMs: scratch.clock.now() + 90 * DAY,
  });
  expect(host.state.read()?.privateKey).not.toBe(enrollment.privateKey);
  const ended = refused("credential-revoked");
  await expect(old.status()).rejects.toEqual(ended);
  // A key that leaked before the rotation cannot end the live enrollment.
  await expect(old.leave("operator-leave")).rejects.toEqual(ended);
  scratch.advance(20 * DAY);
  expect(await host.status()).toMatchObject({ grantRevision: 2 });
  scratch.advance(90 * DAY);
  await expect(host.status()).rejects.toEqual(ended);
  expect(await host.leave("operator-leave")).toMatchObject({
    alreadyRevoked: false,
  });
});

test("an unused replacement is repeated for its key and leaves the old key working", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  scratch.advance(80 * DAY);
  const ask = (idempotencyKey: string) =>
    signedBy(enrollment, hub.pin, scratch.clock, "/v1/refresh", {
      kind: "credential.refresh",
      v: 1,
      id: `refresh-${idempotencyKey}`,
      payload: { idempotencyKey },
    })();
  const first = await ask("one");
  expect(first).toMatchObject({
    status: 200,
    payload: { rotatedKey: false, grantRevision: 1 },
  });
  expect((await ask("one")).payload).toEqual(first.payload);
  expect((await ask("two")).payload).not.toEqual(first.payload);
  expect(await ask("one")).toMatchObject({
    status: 409,
    payload: { code: "key-reused" },
  });
  for (const key of ["three", "four", "five", "six"])
    expect(await ask(key)).toMatchObject({ status: 200 });
  expect(await ask("seven")).toMatchObject({
    status: 429,
    payload: { code: "rate-limited" },
  });
  expect(await host.status()).toMatchObject({ grantRevision: 1 });
});

test("the Quint revocation race ends in a refusal, and only a fresh request passes", async () => {
  const trace = traces.traces.find(
    ({ fault }) => fault === "fault-enabled-only",
  );
  using scratch = enrollmentScratch();
  const pause = {
    partition: "",
    reached: ignore as () => void,
    resume: () => Promise.resolve(),
  };
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    async append(entry) {
      if (entry.partition === pause.partition) {
        pause.partition = "";
        pause.reached();
        await pause.resume();
      }
      return await log.append(entry);
    },
  });
  await using hub = await openHub(scratch, "hub", { wrapLog });
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const { hostId } = enrollment;
  await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const before = {
    hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
  };
  let revoking: ReturnType<typeof hub.admin.revokeHost> | undefined;
  let confirmed = false;
  let prepared: Awaited<ReturnType<typeof reserveLaunch>> | undefined;
  const again = openHost(scratch, hub, "again");
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  for (const action of trace?.actions ?? []) {
    switch (action) {
      case "init":
        break;
      case "check":
        prepared = await reserveLaunch(
          hub.hub,
          before,
          scratch.clock.now(),
          "checked",
        );
        break;
      case "beginRevoke":
        pause.partition = `host:${hostId}`;
        pause.reached = reached.resolve;
        pause.resume = () => resume.promise;
        revoking = hub.admin.revokeHost({ hostId, actor: "operator" });
        void revoking.then(() => {
          confirmed = true;
        });
        break;
      case "closeDeciding":
        // The work partition has applied the revocation and the host's own
        // partition has not, so nothing may be reported yet.
        await reached.promise;
        expect(hub.hub.outstandingDirectoryGrants(hostId, 2)).toEqual([
          `host:${hostId}`,
          "work",
        ]);
        expect(confirmed).toBe(false);
        break;
      case "closeOther":
        resume.resolve();
        break;
      case "confirm":
        expect(await revoking).toMatchObject({ alreadyRevoked: false });
        expect(hub.hub.outstandingDirectoryGrants(hostId, 2)).toEqual([]);
        break;
      case "regrant":
        expect(
          await again.join(request, { rejoinHostId: hostId }),
        ).toMatchObject({ grantRevision: 3 });
        break;
      case "admit":
        assert(prepared);
        expect(await hub.hub.consumeEffect(prepared)).toMatchObject({
          ok: false,
          code: "grant-stale",
        });
        expect(hub.hub.effectStatus(prepared.reservationId)?.state).toBe(
          "escalated",
        );
        break;
      default:
        throw new Error(`Unmapped Quint action ${action}`);
    }
  }
  expect(confirmed).toBe(true);
  const regranted = again.state.current();
  const fresh = await reserveLaunch(
    hub.hub,
    { hostId, boot: regranted.incarnation, grantRevision: 3 },
    scratch.clock.now(),
    "fresh",
  );
  expect(await hub.hub.consumeEffect(fresh)).toMatchObject({ ok: true });
});

test("a changed or revoked grant reaches every partition it touches", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const tracker = trackerPartition("tracker");
  const repo = repoPartition("forge", "repository");
  await hub.hub.addPartition(tracker);
  await hub.hub.addPartition(repo);
  const binding = (sourceInstanceId: string) => ({
    sourceInstanceId,
    scope: "sample/widgets",
    factFamilies: ["inventory" as const],
  });
  const poller = {
    repositories: ["sample/widgets"],
    queues: [],
    sourceBindings: [binding("tracker"), binding("forge")],
  };
  const host = openHost(scratch, hub);
  const asked = { ...request, role: "integration", scope: poller } as const;
  // An integration runs no work, so it can never own a repository.
  await expect(host.join(asked)).rejects.toEqual(
    expect.objectContaining({ failure: refused("outside-scope") }),
  );
  scratch.advance(700_000);
  const { hostId } = await host.join(asked, { ownerEligible: false });
  using db = new Database(hub.config.databasePath, { readonly: true });
  const access = () =>
    Object.fromEntries(
      db
        .query<{ p: string; grant_rev: number; enabled: number }, [string]>(
          "SELECT p,grant_rev,enabled FROM access_revision WHERE subject=?",
        )
        .all(hostId)
        .map(({ p, grant_rev, enabled }) => [p, [grant_rev, enabled]]),
    );
  const all = (revision: number, enabled: number) =>
    Object.fromEntries(
      ["directory", "work", `host:${hostId}`, tracker, repo].map((p) => [
        p,
        [revision, enabled],
      ]),
    );
  expect(access()).toEqual(all(1, 1));
  // Nor may a later grant give it a queue to take work from.
  await expect(
    hub.admin.changeGrant({
      hostId,
      scope: { ...poller, queues: ["default"] },
      ownerEligible: false,
      actor: "operator",
    }),
  ).rejects.toEqual(
    expect.objectContaining({ failure: refused("outside-scope") }),
  );
  const narrowed = { ...poller, sourceBindings: [binding("tracker")] };
  expect(
    await hub.admin.changeGrant({
      hostId,
      scope: narrowed,
      ownerEligible: false,
      actor: "operator",
    }),
  ).toMatchObject({ grantRevision: 2, scope: narrowed });
  expect(access()).toEqual({ ...all(2, 1), [repo]: [2, 0] });
  expect(await host.status()).toMatchObject({ scope: narrowed });
  await hub.admin.revokeHost({ hostId, actor: "operator" });
  expect(access()).toEqual(all(3, 0));
});

test("a revocation that stops halfway is not reported, and the next start finishes it", async () => {
  using scratch = enrollmentScratch();
  const broken = { partition: "" };
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    append: async (entry) =>
      entry.partition === broken.partition
        ? { ok: false, code: "unavailable" }
        : await log.append(entry),
  });
  await using hub = await openHub(scratch, "hub", { wrapLog });
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  broken.partition = `host:${hostId}`;
  await expect(
    hub.admin.revokeHost({ hostId, actor: "operator" }),
  ).rejects.toEqual(
    expect.objectContaining({ failure: refused("recovery-paused") }),
  );
  await expect(host.status()).rejects.toThrow();
  broken.partition = "";
  await hub.restart();
  expect(hub.hub.unconfirmedDirectoryGrants()).toEqual([]);
  expect(await hub.admin.revokeHost({ hostId, actor: "operator" })).toEqual(
    expect.objectContaining({ alreadyRevoked: true }),
  );
});

test("two Hubs with the same local names never accept each other's proofs", async () => {
  using scratch = enrollmentScratch();
  await using one = await openHub(scratch, "one", { seed: "same" });
  await using two = await openHub(scratch, "two", { seed: "same" });
  const a = openHost(scratch, one, "a");
  const b = openHost(scratch, two, "b");
  const inOne = await a.join();
  const inTwo = await b.join();
  expect(inOne.hostId).toBe(inTwo.hostId);
  expect(inOne.credentialId).toBe(inTwo.credentialId);
  const untouched = ["directory", "work", `host:${inTwo.hostId}`].map((p) =>
    two.hub.partitionHead(p),
  );
  const at = (changed: object) =>
    signedBy(
      { ...inOne, incarnation: inTwo.incarnation },
      two.pin,
      scratch.clock,
      "/v1/leave",
      {
        kind: "host.leave",
        v: 1,
        id: "leave",
        payload: { idempotencyKey: "leave", reason: "operator-leave" },
      },
      changed,
    )();
  // A credential of one Hub, with and without the other Hub's name on it.
  for (const [changed, status, code] of [
    [{}, 403, "instance-mismatch"],
    [{ "x-jig-instance-id": "two" }, 401, "signature-invalid"],
  ] as const) {
    const answer = await at(changed);
    expect(answer).toMatchObject({ status, payload: { code } });
    expect(JSON.stringify(answer)).not.toContain(inTwo.hostId);
  }
  // A signed reply of one Hub, read by a host that trusts the other.
  for (const [pin, reason] of [
    [{ hubKeyFingerprint: two.pin.hubKeyFingerprint }, "another key"],
    [{ instanceId: "two" }, "another instance"],
  ] as const)
    await expect(
      createHubClient({ ...one.pin, ...pin }, scratch.clock).fetchEpoch(),
    ).rejects.toThrow(reason);
  const misled = createHubClient(
    { ...two.pin, hubUrl: one.pin.hubUrl },
    scratch.clock,
  );
  await expect(misled.fetchEpoch()).rejects.toEqual(
    refused("unverified-reply"),
  );
  await expect(
    misled.signed(
      "/v1/hello",
      hello(),
      {
        credentialId: inTwo.credentialId,
        incarnation: inTwo.incarnation,
        authorityGeneration: 1,
        key: createPrivateKey(inTwo.privateKey),
      },
      isHostHelloReply,
    ),
  ).rejects.toEqual(refused("unverified-reply"));
  // A database of one Hub, opened as the other.
  const image = join(scratch.directory, "copied.sqlite");
  {
    using live = new Database(one.config.databasePath);
    live.query("VACUUM INTO ?").run(image);
  }
  const fence = await two.anchor.readCoordinator("two");
  // The program makes this check before it moves the anchor's fence.
  expect(() => openHubStorage({ ...two.config, databasePath: image })).toThrow(
    "identity mismatch",
  );
  expect(await two.anchor.readCoordinator("two")).toEqual(fence);
  expect(
    ["directory", "work", `host:${inTwo.hostId}`].map((p) =>
      two.hub.partitionHead(p),
    ),
  ).toEqual(untouched);
  expect(await b.status()).toMatchObject({ grantRevision: 1 });
});

test("an approval or a poll token of one Hub is nothing to another", async () => {
  using scratch = enrollmentScratch();
  await using one = await openHub(scratch, "one", { seed: "same" });
  await using two = await openHub(scratch, "two", { seed: "same" });
  const sent: { path: string; body: string }[] = [];
  const real = globalThis.fetch;
  const spy = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({
        path: new URL(String(url)).pathname,
        body: String(init?.body),
      });
      return await real(url, init);
    },
    { preconnect: real.preconnect },
  );
  globalThis.fetch = spy;
  try {
    await openHost(scratch, one, "a").join();
  } finally {
    globalThis.fetch = real;
  }
  for (const [path, status] of [
    ["/v1/join-status", 401],
    ["/v1/join-redeem", 401],
  ] as const) {
    const copied = sent.find((message) => message.path === path);
    assert(copied);
    const response = await fetch(`${two.pin.hubUrl}${path}`, {
      method: "POST",
      body: copied.body,
      headers: {
        "Content-Type": "application/json",
        "X-Jig-Recovery-Epoch": "0",
      },
    });
    expect(response.status).toBe(status);
    // The same approval also cannot be spent again where it was given.
    const again = await fetch(`${one.pin.hubUrl}${path}`, {
      method: "POST",
      body: copied.body,
      headers: {
        "Content-Type": "application/json",
        "X-Jig-Recovery-Epoch": "0",
      },
    });
    const { payload } = (await again.json()) as { payload: object };
    expect(payload).toMatchObject(
      path === "/v1/join-redeem"
        ? { code: "not-found" }
        : { status: "expired" },
    );
  }
  expect(two.admin.hosts()).toEqual([]);
});

test("the host keeps its key in a private file", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const { privateKey, credentialSecret } = await openHost(scratch, hub).join();
  const file = join(scratch.directory, "host", "hub.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(join(scratch.directory, "host")).mode & 0o777).toBe(0o700);
  expect(readFileSync(file, "utf8")).toContain(credentialSecret);
  // The server keeps only the public key and the secret's digest.
  const stored = readFileSync(hub.config.databasePath).toString("latin1");
  expect(stored).not.toContain(credentialSecret);
  expect(stored).not.toContain(privateKey.split("\n")[1]);
});

test("a restarted Hub binds a fresh host port while keeping enrolled hosts reachable, and still refuses an occupied port", async () => {
  using scratch = enrollmentScratch();
  await using hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  await host.join();
  const oldPort = Number(hub.listeners.host.port);
  expect(oldPort).toBeGreaterThan(0);

  // Occupy the released port during the restart if nothing else already took it.
  const occupied = createServer();
  let holdingOld = false;
  const taken = createServer();
  taken.listen({ host: "127.0.0.1", port: 0 });
  await once(taken, "listening");
  const takenPort = (taken.address() as AddressInfo).port;
  try {
    await hub.restart(0, undefined, async () => {
      try {
        await new Promise<void>((resolve, reject) => {
          occupied.once("error", reject);
          occupied.listen({ host: "127.0.0.1", port: oldPort }, () => {
            occupied.off("error", reject);
            resolve();
          });
        });
        holdingOld = true;
      } catch (error) {
        if ((error as { code?: string }).code !== "EADDRINUSE") throw error;
      }
    });
    expect(Number(hub.listeners.host.port)).not.toBe(oldPort);
    expect(await host.status()).toMatchObject({ grantRevision: 1 });
    await expect(hub.restart(takenPort)).rejects.toThrow(
      "listener-bind-failed",
    );
  } finally {
    if (holdingOld)
      await new Promise<void>((resolve) => occupied.close(() => resolve()));
    await new Promise<void>((resolve) => taken.close(() => resolve()));
  }
});
