// Scope: a whole Hub of release A with two enrolled hosts, the signed files that
// lead to release B, and what an operator and a host do on the way.
import { strict as assert } from "node:assert";
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { randomId } from "../../../packages/protocol/src/hub-client.ts";
import type { Transition } from "../../../packages/protocol/src/rolling-upgrade/index.ts";
import {
  type HostStanding,
  type InstalledPackages,
  isHelloV2Reply,
  isSwitchReply,
  type SwitchReply,
} from "../../../packages/protocol/src/rolling-upgrade/host-messages.ts";
import { statusOf } from "../../../packages/hub/src/rollout/status.ts";
import { HUB_SCHEMA_VERSION } from "../../../packages/hub/src/storage/version.ts";
import { openHost, request, signedBy } from "../hub-enrollment-fixture.ts";
import { hex, workIdOf, workOffers } from "../hub-offer-fixture.ts";
import { feedOf, openOffers, SCOPE } from "../hub-offers-fixture.ts";
import {
  DAY,
  manifestOf,
  packageSet,
  type PackageSet,
  releaseKey,
  stepsBetween,
  transitionOf,
} from "./files-fixture.ts";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
const LEASE_MS = 5 * MINUTE;

/** The hosts of the enrollment tests say this in version 1 of the hello. */
const FIRST_DISPATCHER = `sha256:${"c".repeat(64)}`;
export const old = { ...packageSet("A"), dispatcher: FIRST_DISPATCHER };
export const next = packageSet("B");

/** What a host without the poller has installed. */
export const installed = (
  packages: PackageSet,
  change: Partial<InstalledPackages> = {},
): InstalledPackages => ({
  platform: "linux-x64",
  dispatcher: packages.dispatcher,
  harness: packages.harness,
  plugins: { "claude-code": packages.plugin },
  ...change,
});

export const operator = { actor: "operator" };

/** Every rollout table with its rows, as the database holds them. */
export function rolloutRows(databasePath: string) {
  using db = new Database(databasePath, { readonly: true });
  const names = db
    .query<{ name: string }, []>(
      "SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'rollout_*' ORDER BY name",
    )
    .all();
  return Object.fromEntries(
    names.map(({ name }) => [
      name,
      db.query(`SELECT * FROM ${name} ORDER BY 1,2`).all(),
    ]),
  );
}

type Offers = Awaited<ReturnType<typeof openOffers>>;

export function openMember(
  { hub, scratch }: Pick<Offers, "hub" | "scratch">,
  host: ReturnType<typeof openHost>,
) {
  const feed = feedOf(host, hub, scratch);
  const signed = (path: string, message: object, incarnation?: string) => {
    const enrollment = host.state.current();
    return signedBy(
      { ...enrollment, incarnation: incarnation ?? enrollment.incarnation },
      hub.pin,
      scratch.clock,
      path,
      message,
      { "x-jig-recovery-epoch": String(enrollment.recoveryEpoch) },
    )();
  };
  return {
    host,
    feed,
    get hostId() {
      return host.state.current().hostId;
    },
    /** Say hello with the packages of this process, or of the next one. */
    async hello(
      packages: InstalledPackages,
      process: "same" | "next" = "same",
      packageDigest = packages.dispatcher,
    ) {
      const { incarnation: before, ...enrollment } = host.state.current();
      const incarnation = process === "next" ? randomId() : before;
      const { status, ...message } = await signed(
        "/v1/hello",
        {
          kind: "host.hello",
          v: 2,
          id: randomId(),
          payload: {
            hostMode: "dispatcher",
            packageDigest,
            protocolVersions: [1],
            capabilities: [],
            ownerEligible: false,
            ...(process === "next" ? { previousIncarnation: before } : {}),
            installed: packages,
          },
        },
        incarnation,
      );
      if (status !== 200) return { status, code: message.payload.code };
      assert(isHelloV2Reply(message));
      const { grantRevision, rollout } = message.payload;
      host.state.write({ ...enrollment, incarnation, grantRevision });
      return { status, rollout: rollout satisfies HostStanding };
    },
    async askSwitch(
      {
        reservationId,
        generation,
      }: { reservationId: string; generation: number },
      incarnation?: string,
    ) {
      const { status, ...message } = await signed(
        "/v1/rollout/switch",
        {
          kind: "rollout.switch",
          v: 1,
          id: randomId(),
          payload: { reservationId, generation },
        },
        incarnation,
      );
      if (status !== 200) return { status, code: message.payload.code };
      assert(isSwitchReply(message));
      return {
        status,
        permission: message.payload satisfies SwitchReply["payload"],
      };
    },
  };
}
export type Member = ReturnType<typeof openMember>;

/** What a Hub of release A knows before anybody starts a rollout. `edit` changes
 * the transition before it is signed. */
export async function openRollout({
  edit = (transition: Transition) => transition,
  rollout = true,
} = {}) {
  const release = releaseKey();
  const trust = { roots: [release.root], revocationMaxAgeMs: 30 * DAY };
  const running = {
    hubDigest: old.hub,
    cleanStop: true,
    compatible: new Set([old.dispatcher]),
  };
  const offers = await openOffers(
    rollout ? { rollout: () => ({ ...running, trust }) } : {},
  );
  const { hub, scratch } = offers;
  const hosts = [offers.host, openHost(scratch, hub, "second")];
  for (const host of hosts)
    await host.join({ ...request, scope: SCOPE, totalSlots: 1 });
  const [first, second] = hosts.map((host) => openMember(offers, host)) as [
    Member,
    Member,
  ];

  const source = manifestOf(old, 1, HUB_SCHEMA_VERSION);
  const target = manifestOf(next, 2, HUB_SCHEMA_VERSION);
  const transition = edit(
    transitionOf(source, target, stepsBetween(old, next, [HUB_SCHEMA_VERSION])),
  );
  const add = (...files: unknown[]) =>
    hub.hub.addRolloutFiles({
      files,
      trust,
      hubDigest: running.hubDigest,
      ...operator,
    });
  const by = { ...operator, trust };
  let reservations = 0;

  /** Both hosts ask for their feed, so the Hub knows that they are there. */
  async function present(...members: readonly Member[]) {
    for (const { feed } of members.length ? members : [first, second])
      await feed.poll(null);
  }

  const status = () => {
    const snapshot = hub.hub.rolloutSnapshot();
    assert(snapshot);
    return statusOf(snapshot);
  };

  const reserve = (
    toStep: string,
    members: readonly Member[],
    { announcedPause = false }: { announcedPause?: boolean } = {},
  ) => {
    reservations += 1;
    return hub.hub.reserveHosts({
      ...by,
      reservationId: `reservation-${reservations}`,
      toStep,
      hostIds: members.map(({ hostId }) => hostId),
      announcedPause,
    });
  };

  const prepare = (toStep = "writer") =>
    hub.hub.prepareHandover({ ...by, handoverId: randomId(), toStep });

  /** Stop this Hub and start the package of `packages` in its place. */
  async function replaceHub(
    packages: PackageSet,
    {
      cleanStop = true,
      reason = "reconcile",
      whileStopped,
    }: {
      cleanStop?: boolean;
      reason?: "reconcile" | "restore";
      whileStopped?: () => void;
    } = {},
  ) {
    // The hosts know its address.
    const port = Number(new URL(hub.pin.hubUrl).port);
    await hub.restart(port, reason, () => {
      Object.assign(running, { hubDigest: packages.hub, cleanStop });
      whileStopped?.();
    });
  }

  const offer = await workOffers(hub, scratch);
  /** Work that waits for this host, and the host's claim of it. */
  async function offered(member: Member, item: number) {
    const offerId = hex(String(item % 10));
    await offer(member.host, { item, offerId });
    const caller = () => {
      const { hostId, incarnation, grantRevision } =
        member.host.state.current();
      return {
        hostId,
        boot: incarnation,
        grantRevision,
        authorityGeneration: 1,
      };
    };
    const held = { workId: workIdOf(item), attempt: 1, leaseId: offerId };
    const nowMs = scratch.clock.now;
    return {
      claim: () =>
        hub.hub.claimWork({
          ...caller(),
          id: `claim-${item}`,
          offerId,
          workId: held.workId,
          leaseId: held.leaseId,
          expectedEvidenceRevision: 1,
          evaluationGeneration: 1,
          expiresAtMs: nowMs() + LEASE_MS,
          nowMs: nowMs(),
        }),
      renew: () =>
        hub.hub.renewLeases({ ...caller(), nowMs: nowMs(), leases: [held] }),
      complete: () =>
        hub.hub.recordWorkResult({
          ...caller(),
          id: `result-${item}`,
          nowMs: nowMs(),
          result: {
            ...held,
            idempotencyKey: `result-${item}`,
            resultKind: "terminal",
            outcome: "completed",
            evidenceRevision: 1,
            completedAtMs: nowMs(),
          },
        }),
    };
  }

  const files: readonly unknown[] = [
    release.manifest(source),
    release.manifest(target),
    release.freshness([]),
    release.transition(transition),
  ];
  return {
    offers,
    hub,
    scratch,
    first,
    second,
    release,
    trust,
    by,
    running,
    transition,
    add,
    status,
    present,
    reserve,
    prepare,
    replaceHub,
    offered,
    files,
    /** Bring the files, let both hosts say what they run, and start. */
    async begin(maxUnavailable = 1, brought = files) {
      if (brought.length)
        expect(await add(...brought)).toMatchObject({ ok: true });
      for (const member of [first, second])
        expect(await member.hello(installed(old))).toMatchObject({
          status: 200,
        });
      await present();
      return hub.hub.startRollout({
        ...by,
        transitionId: transition.transitionId,
        approvedForMs: 3 * DAY,
        maxUnavailable,
      });
    },
    [Symbol.asyncDispose]: () => offers[Symbol.asyncDispose](),
  };
}
export type World = Awaited<ReturnType<typeof openRollout>>;
