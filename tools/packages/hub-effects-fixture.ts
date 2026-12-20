// Scope: an enrolled host with one claimed attempt on a whole Hub, and the
// ledger its dispatcher and publisher use. The offer, the claim and the
// recorded proposal belong to other requests, so they are made directly.
import { Database } from "bun:sqlite";
import { strict as assert } from "node:assert";
import { randomBytes, createPrivateKey } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  type EffectHub,
  hubEffects,
} from "../../packages/dispatcher/src/effects/hub.ts";
import {
  type EffectJournal,
  type EffectTry,
  openEffectJournal,
} from "../../packages/dispatcher/src/effects/journal.ts";
import {
  type AttemptLease,
  type Effect,
  effectLedger,
  type Observation,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import { linuxRuntime } from "../../packages/dispatcher/src/effects/runtime.ts";
import {
  createHubClient,
  type HostSigner,
} from "../../packages/dispatcher/src/enrollment/hub-client.ts";
import {
  type Enrollment,
  openEnrollmentState,
} from "../../packages/dispatcher/src/enrollment/state.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

export const PATCH = `sha256:${"4".repeat(64)}`;
const NEW_HEAD = "5".repeat(40);
const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

export const launch: Effect = {
  effectKind: "launch",
  target: {
    workflow: "pickup",
    model: "local",
    workspaceDigest: digest("1"),
    bindingAuthorityGeneration: 1,
  },
};
export const push = {
  effectKind: "git.push",
  target: {
    repo: "sample/widgets",
    branch: "topic",
    expectedHeadSha: null,
    expectedNewHeadSha: NEW_HEAD,
    patchDigest: PATCH,
    bindingAuthorityGeneration: 1,
  },
} as const satisfies Effect;
export const pullRequest = {
  effectKind: "forge.write",
  target: {
    action: "pr-open",
    repo: "sample/widgets",
    baseBranch: "main",
    headBranch: "topic",
    titleDigest: digest("2"),
    bodyDigest: digest("3"),
    bindingAuthorityGeneration: 1,
  },
} as const satisfies Effect;

export const pushed = {
  kind: "git-push-applied",
  observedCommitSha: NEW_HEAD,
  observedAtMs: 1,
} as const;
export const opened = {
  kind: "forge-write-applied",
  forgeRecordId: "pull-7",
  observedAtMs: 1,
} as const;
export const launched = {
  kind: "launch-started",
  workerRunId: "run-1",
  startedAtMs: 1,
} as const;
export const exited = {
  kind: "launch-exited",
  workerRunId: "run-1",
  exitCode: 0,
  zeroLiveProcesses: true,
  exitedAtMs: 2,
} as const;

export const signerOf = (enrollment: Enrollment): HostSigner => ({
  credentialId: enrollment.credentialId,
  incarnation: enrollment.incarnation,
  authorityGeneration: enrollment.authorityGeneration,
  key: createPrivateKey(enrollment.privateKey),
});

/** The stand-in for a destination: one line for each effect that reached it. */
export function destination(directory: string) {
  const path = join(directory, "sent");
  const sent = () =>
    existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1) : [];
  return {
    sent,
    send: (what: string) => {
      appendFileSync(path, `${what}\n`);
    },
  };
}

/** The stand-in for the host's machine: what Linux tells of its boot and of
 * the processes in the dispatcher's service. It starts with a worker running. */
export function machine(directory: string) {
  const at = (name: string) => join(directory, "machine", name);
  const unit = at("groups/user.slice/jig.service");
  const write = (path: string, text: string) => writeFileSync(path, text);
  function start(boot: string) {
    mkdirSync(join(unit, "worker"), { recursive: true });
    write(at("id"), "m".repeat(32));
    write(at("boot"), `${boot}\n`);
    write(at("group"), "0::/user.slice/jig.service\n");
    write(at("groups/cgroup.controllers"), "");
    write(join(unit, "cgroup.procs"), "");
    write(join(unit, "worker", "cgroup.procs"), "4242\n");
  }
  if (!existsSync(unit)) start("boot-1");
  return {
    unit,
    start,
    processes: (pids: readonly number[], group = "worker") =>
      write(join(unit, group, "cgroup.procs"), `${pids.join("\n")}\n`),
    runtime: linuxRuntime({
      machine: at("id"),
      boot: at("boot"),
      group: at("group"),
      groups: at("groups"),
    }),
  };
}

export interface LedgerParts {
  readonly wrap?: (hub: EffectHub) => EffectHub;
  readonly observe?: (effect: EffectTry) => Observation;
}

/** The ledger of the host whose enrollment lies in `directory`. */
export function openLedger(
  directory: string,
  instanceId: string,
  now: () => number,
  { wrap = (hub) => hub, observe = () => undefined }: LedgerParts = {},
) {
  const enrollment = openEnrollmentState(directory, instanceId).current();
  const { hostId } = enrollment;
  const journal: EffectJournal = openEffectJournal(
    join(directory, "effects.sqlite"),
    join(directory, "guard", "handed-over"),
    { instanceId, hostId },
  );
  const client = createHubClient(
    enrollment,
    { now, sleep: () => Promise.resolve() },
    enrollment.recoveryEpoch,
  );
  const signer = signerOf(enrollment);
  const hub = hubEffects(client, () => signer);
  const ledger = effectLedger({
    journal,
    hub: wrap(hub),
    identity: () => ({
      instanceId,
      hostId,
      incarnation: enrollment.incarnation,
      key: signer.key,
    }),
    now,
    observe: async (effect) => observe(effect),
    runtime: machine(directory).runtime,
  });
  return {
    ...ledger,
    hub,
    journal,
    client,
    signer,
    [Symbol.dispose]: () => journal[Symbol.dispose](),
  };
}

/** Offer work to a host and claim it, as the dispatcher would. */
export async function claimed(
  hub: TestHub,
  enrollment: Enrollment,
  nowMs: number,
  workId = "work-1",
): Promise<AttemptLease> {
  const store = hub.hub;
  const ok = (result: { readonly ok: boolean }) =>
    assert(result.ok, JSON.stringify(result));
  const host = {
    hostId: enrollment.hostId,
    boot: enrollment.incarnation,
    grantRevision: enrollment.grantRevision,
    nowMs,
  };
  const tracker = trackerPartition(observation.sourceInstanceId);
  ok(await store.addPartition(tracker));
  ok(
    await store.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation: { ...observation, itemId: workId },
    }),
  );
  const input = store.nextSourceInvalidation(tracker);
  assert(input);
  ok(await store.applySourceInvalidation(input));
  ok(await store.confirmSourceInvalidation(input, nowMs));
  const leaseId = randomBytes(16).toString("hex");
  ok(
    await store.recordWorkOffer({
      ...host,
      workId,
      offerId: workId,
      target: workId,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 60_000,
      targets: [branch, { ...assignment, itemId: workId }],
      inputs: [input],
    }),
  );
  const claim = await store.claimWork({
    ...host,
    workId,
    offerId: workId,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${workId}`,
    leaseId,
    expiresAtMs: nowMs + 600_000,
  });
  assert(claim.ok);
  return {
    workId,
    attempt: claim.value.attempt,
    leaseId,
    grantRevision: enrollment.grantRevision,
    evidenceRevision: 1,
  };
}

/** Stands in for `work.result`, which records the attempt's proposal. */
export function recordProposal(hub: TestHub, { workId }: AttemptLease) {
  using db = new Database(hub.config.databasePath, { readwrite: true });
  db.query(
    "UPDATE attempt SET patch_digest=?,proposal='{}' WHERE work_id=?",
  ).run(PATCH, workId);
}

/** A Hub, its enrolled host and one claimed attempt with a proposal. */
export async function attemptOnHub({ realTime = false } = {}) {
  const scratch = enrollmentScratch({ realTime });
  const hub = await openHub(scratch, "hub");
  const host = openHost(scratch, hub);
  const enrollment = await host.join();
  const lease = await claimed(hub, enrollment, scratch.clock.now());
  recordProposal(hub, lease);
  const directory = join(scratch.directory, "host");
  return {
    scratch,
    hub,
    host,
    enrollment,
    lease,
    directory,
    destination: destination(directory),
    machine: machine(directory),
    open: (parts?: LedgerParts) =>
      openLedger(directory, "hub", scratch.clock.now, parts),
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}
