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
  type LedgerOptions,
  type Observation,
} from "../../packages/dispatcher/src/effects/ledger.ts";
import {
  linuxRuntime,
  type Runtime,
} from "../../packages/dispatcher/src/effects/runtime.ts";
import {
  createHubClient,
  type HostSigner,
} from "../../packages/protocol/src/hub-client.ts";
import type { Enrollment } from "../../packages/protocol/src/enrollment-file.ts";
import { openEnrollmentState } from "../../packages/dispatcher/src/enrollment/state.ts";
import {
  trackerPartition,
  type WorkOffer,
} from "../../packages/hub/src/storage/index.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import {
  enrollmentScratch,
  joinUntilAnswered,
  openHost,
  openHub,
  request,
  scope,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

export const PATCH = `sha256:${"4".repeat(64)}`;
const NEW_HEAD = "5".repeat(40);
const digest = (digit: string) => `sha256:${digit.repeat(64)}`;

export const launch = {
  effectKind: "launch",
  target: {
    workflow: "pickup",
    model: "local",
    workspaceDigest: digest("1"),
    bindingAuthorityGeneration: 1,
  },
} as const satisfies Effect;
/** A launch whose agent the harness runs in an isolation. */
export const isolated = {
  ...launch,
  target: { ...launch.target, model: "claude-sonnet-5-5" },
} as const satisfies Effect;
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
  forgeRecordId: "7",
  pullRequest: {
    repo: "sample/widgets",
    baseBranch: "main",
    headBranch: "topic",
    headCommitSha: NEW_HEAD,
  },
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
 * the service this process runs in. It starts outside any service. */
export function machine(directory: string) {
  const at = (...names: string[]) => join(directory, "machine", ...names);
  const write = (name: string, text: string | number) =>
    writeFileSync(at(name), `${text}\n`);
  function start(boot: string, id = "m".repeat(32)) {
    mkdirSync(at("groups"), { recursive: true });
    write("id", id);
    write("boot", boot);
  }
  if (!existsSync(at("id"))) start("boot-1");
  const invocation = existsSync(at("invocation"))
    ? readFileSync(at("invocation"), "utf8").trim()
    : undefined;
  return {
    start,
    at,
    /** A run of a service, with the processes in its group and one below. */
    service(
      run: string,
      {
        name = "/jig.service",
        main = [process.pid],
        below = [] as number[],
      } = {},
    ) {
      mkdirSync(at("groups", name, "below"), { recursive: true });
      write("invocation", run);
      write("group", `0::${name}`);
      write("groups/cgroup.controllers", "");
      write(`groups${name}/cgroup.procs`, main.join("\n"));
      write(`groups${name}/below/cgroup.procs`, below.join("\n"));
    },
    runtime: linuxRuntime(
      {
        machine: at("id"),
        boot: at("boot"),
        group: at("group"),
        groups: at("groups"),
      },
      { pid: process.pid, invocation },
    ),
  };
}

export interface LedgerParts {
  readonly wrap?: (hub: EffectHub) => EffectHub;
  readonly observe?: (effect: EffectTry) => Observation;
  /** The text that an effect sent, as the publisher tells it. */
  readonly sentText?: LedgerOptions["sentText"];
  readonly onTextLost?: LedgerOptions["onTextLost"];
  /** The machine itself, instead of its stand-in. */
  readonly runtime?: Runtime;
  readonly isolatedModels?: ReadonlySet<string>;
}

/** The ledger of the host whose enrollment lies in `directory`. */
export function openLedger(
  directory: string,
  instanceId: string,
  now: () => number,
  {
    wrap = (hub) => hub,
    observe = () => undefined,
    runtime = machine(directory).runtime,
    isolatedModels,
    sentText,
    onTextLost,
  }: LedgerParts = {},
) {
  const enrollment = openEnrollmentState(directory, instanceId).current();
  const { hostId } = enrollment;
  const journal: EffectJournal = openEffectJournal(
    join(directory, "effects.sqlite"),
    join(directory, "guard", "handed-over"),
    { instanceId, hostId },
  );
  const client = createHubClient(enrollment, { now }, enrollment.recoveryEpoch);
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
    runtime,
    ...(isolatedModels ? { isolatedModels } : {}),
    ...(sentText ? { sentText } : {}),
    ...(onTextLost ? { onTextLost } : {}),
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
  ref: string = branch.ref,
  forge: {
    readonly sourceInstanceId: string;
    readonly repositoryId: string;
  } = branch,
  ownerDuty?: WorkOffer["ownerDuty"],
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
  const proof = ownerDuty
    ? {
        ownerLeaseId: ownerDuty.ownerLeaseId,
        ownerGeneration: ownerDuty.ownerGeneration,
      }
    : {};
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
      targets: [
        {
          ...branch,
          sourceInstanceId: forge.sourceInstanceId,
          repositoryId: forge.repositoryId,
          ref,
        },
        { ...assignment, itemId: workId },
      ],
      inputs: [input],
      ...(ownerDuty ? { ownerDuty } : {}),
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
    ...proof,
  });
  assert(claim.ok);
  return {
    workId,
    attempt: claim.value.attempt,
    leaseId,
    grantRevision: enrollment.grantRevision,
    evidenceRevision: 1,
    ...proof,
  };
}

/** Stands in for `work.result`, which records the attempt's proposal. */
export function recordProposal(hub: TestHub, { workId }: AttemptLease) {
  using db = new Database(hub.config.databasePath, { readwrite: true });
  // A checkpoint from here would change the main file under the running Hub,
  // which then pauses as if its database had been replaced.
  db.run("PRAGMA wal_autocheckpoint=0");
  db.query(
    "UPDATE attempt SET patch_digest=?,proposal='{}' WHERE work_id=?",
  ).run(PATCH, workId);
}

/** A Hub, its enrolled host and one claimed attempt with a proposal. */
export async function attemptOnHub({
  realTime = false,
  recovery,
  repositories,
  workId,
  forge,
}: {
  realTime?: boolean;
  workId?: string;
  /** The repository of the branch that the attempt may push to. */
  forge?: Parameters<typeof claimed>[5];
} & Pick<
  NonNullable<Parameters<typeof openHub>[2]>,
  "recovery" | "repositories"
> = {}) {
  // The Hub and the host flush each commit to disk, and on a busy disk that
  // alone passes the deadlines between them. Nothing here loses power, so the
  // files are kept in memory where the machine has it.
  const scratch = enrollmentScratch({
    realTime,
    parent: memoryScratchRoot(),
  });
  /** What GitHub answers to the Hub's reads, by path. */
  const github: Record<string, unknown> = {};
  const hub = await openHub(scratch, "hub", {
    ...(recovery ? { recovery } : {}),
    ...(repositories ? { repositories } : {}),
    forge: {
      rest: async ({ method = "GET", path }) =>
        method === "GET" && path in github
          ? { ok: true, value: { body: JSON.stringify(github[path]) } }
          : { ok: false, failure: { code: "unauthorized", reason: "none" } },
    },
  });
  const host = openHost(scratch, hub);
  const setUp = async () => {
    const enrollment = await joinUntilAnswered(
      host,
      repositories && {
        ...request,
        scope: {
          ...scope,
          repositories: repositories.map(({ repoId }) => repoId),
        },
      },
    );
    const lease = await claimed(
      hub,
      enrollment,
      scratch.clock.now(),
      workId,
      undefined,
      forge,
    );
    recordProposal(hub, lease);
    return { enrollment, lease };
  };
  const { enrollment, lease } = await setUp().catch(async (error: unknown) => {
    // A setup that fails hands back nothing to dispose, so it lets go here.
    await hub[Symbol.asyncDispose]();
    scratch[Symbol.dispose]();
    throw error;
  });
  const directory = join(scratch.directory, "host");
  return {
    scratch,
    hub,
    host,
    enrollment,
    lease,
    directory,
    github,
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
