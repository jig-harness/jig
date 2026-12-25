// Nothing that uses a right passes a change of rights that was asked for
// before it, however little time it has and whatever waits ahead of both.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { writeFirst } from "../../packages/hub/src/adapters/writer-turn.ts";
import type { HostedRecoveryLog } from "../../packages/hub/src/recovery-log/port.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { observation, trusted } from "../design/hub-storage-fixture.ts";
import { delivery } from "../design/hub-storage-read-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  scope,
} from "./hub-enrollment-fixture.ts";

const PARTITION = trackerPartition(observation.sourceInstanceId);

/** A Hub whose next entry of the log waits until the test lets it go. */
async function heldHub() {
  const scratch = enrollmentScratch();
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holding = false;
  const wrapLog = (log: HostedRecoveryLog): HostedRecoveryLog => ({
    ...log,
    async append(entry) {
      if (holding) {
        holding = false;
        reached.resolve();
        await release.promise;
      }
      return await log.append(entry);
    },
  });
  const hub = await openHub(scratch, "hub", { wrapLog });
  const { hostId, incarnation, grantRevision } = await openHost(
    scratch,
    hub,
  ).join();
  await hub.hub.addPartition(PARTITION);
  const host = { hostId, boot: incarnation, grantRevision };
  const nowMs = scratch.clock.now();
  const launch = await reserveLaunch(hub.hub, host, nowMs, "launch");
  const owner = await hub.hub.grantOwnerLease({
    ...host,
    authorityGeneration: 1,
    id: "owner",
    idempotencyKey: "owner",
    repository: scope.repositories[0] as string,
    leaseId: "9".repeat(32),
    nowMs,
    expiresAtMs: nowMs + 60_000,
  });
  if (!owner.ok) throw new Error(JSON.stringify(owner));
  const renewOwner = () =>
    hub.hub.renewOwnerLeases({
      ...host,
      authorityGeneration: 1,
      nowMs,
      ownerLeases: [
        {
          ownerLeaseId: owner.value.ownerLeaseId,
          repo: scope.repositories[0] as string,
          ownerGeneration: owner.value.ownerGeneration,
        },
      ],
    });
  const nonce = (value: string) =>
    hub.hub.recordNonce({
      credentialId: "key",
      nonce: value,
      retainUntilAtMs: nowMs + 60_000,
    });
  const renew = () =>
    hub.hub.renewLeases({
      ...host,
      authorityGeneration: 1,
      nowMs,
      leases: [{ leaseId: launch.leaseId, workId: "launch", attempt: 1 }],
    });
  const deliver = (id: string) =>
    hub.hub.recordWebhookDelivery(
      delivery({ partition: PARTITION, target: '["team","item"]' }, id),
    );
  const uses = {
    nonce: () => nonce("later"),
    renewal: () => renew(),
    "owner renewal": renewOwner,
    delivery: () => deliver("later"),
    effect: () => hub.hub.consumeEffect(launch),
    release: () =>
      hub.hub.releaseLease({
        ...host,
        id: "release",
        authorityGeneration: 1,
        nowMs,
        leaseId: launch.leaseId,
        workId: "launch",
        attempt: 1,
        reason: "host-draining",
      } as Parameters<typeof hub.hub.releaseLease>[0]),
    report: () =>
      hub.hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: { ...observation, itemId: "later" },
      }),
    signature: () => hub.hub.sign(() => "signed"),
  };
  return {
    hub: hub.hub,
    changeGrant: hub.admin.changeGrant,
    hostId,
    uses,
    /** Hold the writer, with one of each kind that others can join behind it. */
    async hold() {
      holding = true;
      const first = hub.hub.recordSourceObservation({
        ...trusted,
        kind: "tracker",
        observation: { ...observation, itemId: "first" },
      });
      await reached.promise;
      const kinds: ((id: string) => Promise<unknown>)[] = [
        deliver,
        nonce,
        renew,
      ];
      const ahead = kinds.flatMap((ask) => [
        ask("ahead"),
        writeFirst(() => ask("ahead-urgent")),
      ]);
      return () => {
        release.resolve();
        return Promise.all([first, ...ahead]);
      };
    },
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

for (const hurried of [false, true])
  test.each([
    "nonce",
    "renewal",
    "owner renewal",
    "delivery",
    "effect",
    "release",
    "report",
    "signature",
  ] as const)(
    `%s${hurried ? ", hurried," : ""} waits for the revocation asked for before it`,
    async (kind) => {
      await using world = await heldHub();
      const { hub, hostId, uses } = world;
      const letGo = await world.hold();
      const order: string[] = [];
      const revoked = hub
        .revokeHost({ hostId }, "administrator", "owner")
        .then((outcome) => {
          order.push("revocation");
          return outcome;
        });
      const run: () => Promise<unknown> = uses[kind];
      const used = (async () => {
        const outcome = await (hurried ? writeFirst(run) : run());
        order.push(kind);
        return outcome;
      })();
      await letGo();
      expect(await revoked).toMatchObject({ ok: true });
      const outcome = await used;
      expect(order).toEqual(["revocation", kind]);
      if (kind === "effect") expect(outcome).toMatchObject({ ok: false });
      if (kind === "renewal" || kind === "owner renewal")
        expect(JSON.stringify(outcome)).not.toContain('"renewed"');
    },
    10_000,
  );

test.each([
  ["a stop", "stop", { status: "work-stopped", stopReason: "stop" }],
  ["a hold", "hold", { status: "work-stopped", stopReason: "hold" }],
  ["a narrower grant", "grant", { status: "grant-stale" }],
] as const)(
  "a hurried renewal obeys %s asked for before it",
  async (_name, change, answer) => {
    await using world = await heldHub();
    const { hub, hostId, uses } = world;
    const letGo = await world.hold();
    const changed =
      change === "grant"
        ? world.changeGrant({
            hostId,
            scope: { repositories: [], queues: [] },
            ownerEligible: false,
            actor: "operator",
          })
        : hub.recordWorkControl({
            requestId: "control",
            target: "launch",
            action: change,
            actor: "operator",
            revision: 1,
          });
    const renewal = writeFirst(uses.renewal);
    await letGo();
    await changed;
    expect(await renewal).toMatchObject({ value: [answer] });
  },
);

test("a hurried renewal passes waiting deliveries and nonces, but no effect", async () => {
  await using world = await heldHub();
  const { uses } = world;
  const letGo = await world.hold();
  const order: string[] = [];
  const ask = async (name: string, run: () => Promise<unknown>) => {
    await run();
    order.push(name);
  };
  const asked = [
    ask("effect", () => writeFirst(uses.effect)),
    ask("delivery", uses.delivery),
    ask("nonce", uses.nonce),
    ask("renewal", () => writeFirst(uses.renewal)),
  ];
  await letGo();
  await Promise.all(asked);
  expect(order).toEqual(["effect", "renewal", "delivery", "nonce"]);
});

const storageSource = (file: string) =>
  readFileSync(
    new URL(`../../packages/hub/src/storage/${file}`, import.meta.url),
    "utf8",
  );
/** What the first group of `pattern` finds, in order. */
const named = (file: string, pattern: RegExp) =>
  [...storageSource(file).matchAll(pattern)].map(([, name]) => name);
/** The operations of a file that decide with `gathered`. */
const gathers = (file: string) =>
  storageSource(file)
    .split(/\bgathered\(/)
    .slice(0, -1)
    .map((before) => [...before.matchAll(/^ {4}(\w+)\(.*\{$/gm)].at(-1)?.[1]);

// A hurried renewal passes what is on this list. Before you add a kind, show
// that it changes nobody's rights.
test("only deliveries, renewals, nonces, page snapshots and signatures are harmless", () => {
  // Who may decide with `gathered`, which is harmless.
  expect(named("recovered.ts", /(\w+)\([^()]*\bwriter\.gathered\b/g)).toEqual([
    "sourceOperations",
    "leaseOperations",
    "ownerLeaseOperations",
  ]);
  expect(named("recovered.ts", /\bwriter\.(gathered)\b/g)).toHaveLength(3);
  expect(storageSource("recovered.ts")).toMatch(
    /recordWebhookDelivery: sourceOperations\(read, writer\.gathered\)\s*\.recordWebhookDelivery,/,
  );
  expect(gathers("lease.ts")).toEqual(["renewLeases"]);
  expect(gathers("owner-leases.ts")).toEqual(["renewOwnerLeases"]);
  // What else is marked: a gathered group, a signature and a page snapshot,
  // and in the other file a nonce.
  expect(named("recovered.ts", /, (true)\)/g)).toHaveLength(3);
  expect(named("gathered-decisions.ts", /, (true)\)/g)).toHaveLength(1);
  expect(named("feed.ts", /return (keepDerived)\(/g)).toHaveLength(1);
});
