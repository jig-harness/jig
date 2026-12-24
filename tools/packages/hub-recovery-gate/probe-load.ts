// Scope: what one Hub process does while it owns a recovery probe: a claimed
// lease to renew, a viewer's grant, one dependency held open with its probe in
// flight, and load on the one writer. The probe owner's test runs it in its own
// process and in a child that it kills.
import { strict as assert } from "node:assert";
import {
  DELIVERY,
  probeRequest,
  TRACKER,
  uniqueRequestId,
  unreachableExhausted,
} from "../../../packages/hub/src/core/__tests__/harness.ts";
import type { ScriptedClock } from "../../../packages/hub/src/core/__tests__/scripted-clock.ts";
import { startDeadline } from "../../../packages/hub/src/core/clock.ts";
import {
  type GovernedDependencies,
  governedCall,
  type ProbeSend,
  runProbe,
  type SendResult,
} from "../../../packages/hub/src/core/governed-call.ts";
import { projectHolds } from "../../../packages/hub/src/core/health-holds.ts";
import { viewerSubject } from "../../../packages/hub/src/storage/viewers.ts";
import {
  registry,
  type startOutbound,
} from "../../design/hub-storage-outbound-fixture.ts";
import { offerToRunner } from "../../design/hub-storage-recovery-fixture.ts";

export type Process = Omit<
  Awaited<ReturnType<typeof startOutbound>>,
  typeof Symbol.dispose
>;

/** The hour's requests of each key. A block is a twentieth of them. */
export const ALLOWANCE = { [TRACKER]: 100, [DELIVERY]: 2_000 };
const LIFETIME_MS = 3_000_000;
/** Rounds that run beside each other. */
export const LANES = 4;

/** What happened, in order. */
export type Note =
  | { readonly kind: "sent"; readonly key: string }
  | { readonly kind: "renewing"; readonly renewal: number }
  | {
      readonly kind: "renewed";
      readonly renewal: number;
      readonly tookMs: number;
      /** CPU time the process spent while the renewal waited. A host that
       * stalls the process adds none. */
      readonly cpuMs: number;
      readonly ok: boolean;
    }
  | { readonly kind: "nonce" }
  | { readonly kind: "probing" };
export type Record = (note: Note) => void;

const VIEWER = "viewer-1";
/** The repository whose owner a hold of each public scope concerns. */
const CONCERNS: Readonly<{ [scopeId: string]: string }> = {
  "tracker-read-a": "repository-a",
  "delivery-b": "repository-b",
};

const CLAIMED = { leaseId: "lease", workId: "work-order", attempt: 1 };

/** Give the viewer exactly these repositories, everywhere. */
export async function grantViewer(
  { hub, clock }: Pick<Process, "hub" | "clock">,
  repositories: readonly string[],
) {
  const granted = await hub.grantViewer(
    {
      principalId: VIEWER,
      principalKind: "human",
      expiresAtMs: clock.wallMs() + LIFETIME_MS,
      repositories,
      capabilities: ["health.read"],
      fleetScope: "all",
    },
    "owner",
  );
  assert(granted.ok);
  const applied = await hub.propagateGrant(viewerSubject(VIEWER));
  assert(applied.ok);
}

/** The holds that the viewer's stored grant lets it see. */
export async function seenByViewer({ hub, store }: Process) {
  const viewer = hub.findViewer(VIEWER);
  assert(viewer && hub.admitsViewer(VIEWER, viewer.grantRevision));
  const records = await Promise.all(
    registry.list().map(async ({ key }) => {
      const read = await store.read(key);
      assert(read.ok);
      return read.value;
    }),
  );
  return projectHolds(registry, records, (scopeId) =>
    viewer.repositories.includes(CONCERNS[scopeId] ?? ""),
  );
}

/** Claim the work whose lease the host renews, and let a viewer see both. */
export async function takeWork(process: Pick<Process, "hub" | "clock">) {
  const { hub, clock } = process;
  const claimed = await hub.claimWork(
    await offerToRunner(hub, undefined, clock.wallMs() + LIFETIME_MS),
  );
  assert(claimed.ok);
  await grantViewer(process, ["repository-a", "repository-b"]);
}

function call(
  deps: GovernedDependencies,
  key: string,
  send: () => Promise<SendResult<string>>,
) {
  return governedCall(deps, {
    key,
    cost: 1,
    requestId: uniqueRequestId(),
    deadline: startDeadline(deps.clock, { allowancesMs: [10_000] }),
    send,
  });
}

/** Meet the outage, wait until the probe is due and start it. The returned
 * promise settles when the probe's one read has left. */
export async function holdAndProbe(
  hub: Process,
  clock: ScriptedClock,
  record: Record,
  answer: Promise<ProbeSend>,
) {
  await call(hub, TRACKER, async () => {
    record({ kind: "sent", key: TRACKER });
    return unreachableExhausted;
  });
  const held = await hub.store.read(TRACKER);
  assert(held.ok && held.value.nextProbeAtMs !== null);
  await clock.advance(held.value.nextProbeAtMs - clock.wallMs());
  const left = Promise.withResolvers<void>();
  const settled = contend(hub, () => {
    record({ kind: "sent", key: TRACKER });
    record({ kind: "probing" });
    left.resolve();
    return answer;
  });
  await left.promise;
  return { settled };
}

/** Try the one recovery probe of the held key, as the Hub's schedule does. */
export const contend = (hub: Process, send: () => Promise<ProbeSend>) =>
  runProbe(
    hub,
    probeRequest({
      send,
      owner: "hub",
      coordinatorFence: hub.hub.fence.coordinatorFenceToken,
      currentFence: () =>
        hub.hub.serving() ? hub.hub.fence.coordinatorFenceToken : -1,
    }),
  );

const cpuMs = ({ user, system }: NodeJS.CpuUsage) => (user + system) / 1_000;

/** Names each renewal of this process. */
let renewals = 0;

async function renew({ hub, clock }: Process, record: Record) {
  renewals += 1;
  const renewal = renewals;
  record({ kind: "renewing", renewal });
  const startedAt = performance.now();
  const cpuBefore = process.cpuUsage();
  const renewed = await hub.renewLeases({
    hostId: "runner",
    boot: "boot",
    grantRevision: 1,
    authorityGeneration: 1,
    nowMs: clock.wallMs(),
    leases: [CLAIMED],
  });
  record({
    kind: "renewed",
    renewal,
    tookMs: performance.now() - startedAt,
    cpuMs: cpuMs(process.cpuUsage(cpuBefore)),
    ok: renewed.ok && renewed.value[0]?.status === "renewed",
  });
}

/** Keep the writer busy until `done` answers true: renewals, nonces, ordinary
 * calls of a healthy dependency, calls that the hold refuses, and contenders
 * for the probe. A lane starts a renewal with a round when none of its own
 * is waiting, and goes on with the next rounds while one waits. */
export async function underLoad(
  process: Process,
  record: Record,
  done: () => boolean,
) {
  const round = () =>
    Promise.all([
      process.hub
        .recordNonce({
          credentialId: "runner",
          nonce: crypto.randomUUID(),
          retainUntilAtMs: process.clock.wallMs() + 60_000,
        })
        .then((stored) => {
          assert.equal(stored, "recorded");
          record({ kind: "nonce" });
        }),
      ...[DELIVERY, DELIVERY, TRACKER].map((key) =>
        call(process, key, async () => {
          record({ kind: "sent", key });
          return { kind: "success", value: "read" };
        }),
      ),
      contend(process, async () => {
        record({ kind: "sent", key: TRACKER });
        return { kind: "success" };
      }),
    ]);
  async function lane() {
    let renewing: Promise<void> | undefined;
    while (!done()) {
      renewing ??= renew(process, record).finally(() => {
        renewing = undefined;
      });
      await round();
      // Let the process read its input and the test look at the state.
      await new Promise((resolve) => setImmediate(resolve));
    }
    await renewing;
  }
  await Promise.all(Array.from({ length: LANES }, lane));
}
