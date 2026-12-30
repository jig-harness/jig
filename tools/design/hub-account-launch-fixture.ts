// Scope: two hosts of one Hub's storage that claim work and launch agents on
// accounts, and what the Hub answers.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import type { PayingAccounts } from "../../packages/hub/src/storage/launch-payer.ts";
import type { SpendCaps } from "../../packages/hub/src/storage/launch-spend.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import {
  effectDigest,
  journalGenesis,
} from "../../packages/protocol/src/effect-journal.ts";
import {
  accepted,
  grant,
  observation,
  trusted,
} from "./hub-storage-fixture.ts";
import {
  chainLink,
  type Fixture,
  initial,
  open,
  runner,
} from "./hub-storage-recovery-fixture.ts";
import { DAY, DAY_ONE, HOUR, NOON } from "./hub-measurement-fixture.ts";

export const DOLLAR = 1_000_000;
/** How long a restored Hub admits nothing. */
export const RESTORE_HOLD = 360_000;
export const FOREVER = DAY_ONE + 2_000 * DAY;
export const other = { ...runner, hostId: "2".repeat(32) };
export const hosts = [runner, other];
export const price = {
  input: DOLLAR,
  output: 4 * DOLLAR,
  cacheRead: DOLLAR / 10,
  cacheWrite: 2 * DOLLAR,
};

export const capsOf = (daily = 10, perRun = 2.5, timeZone = "UTC"): SpendCaps =>
  new Map([
    [
      "Cedar",
      {
        dailyMicros: daily * DOLLAR,
        perRunMicros: perRun * DOLLAR,
        timeZone,
        prices: new Map([["model-a", price]]),
      },
    ],
  ]);

export const payingFor = (...own: string[]): PayingAccounts => ({
  own: new Set(own),
  standIns: new Set(),
});

export type Route = NonNullable<
  Extract<
    Parameters<RecoveredHubStorage["reserveEffect"]>[0]["target"],
    { workflow: string }
  >["route"]
>;
export const metered: Route = {
  runner: "sample",
  account: "Cedar",
  metered: true,
};

export async function cappedHub(
  f: Fixture,
  spendCaps: SpendCaps | undefined = capsOf(),
  clock = { ms: NOON },
  payingAccounts?: PayingAccounts,
) {
  const { databasePath, instance } = f.config;
  const config = {
    databasePath,
    instance,
    ...(spendCaps ? { spendCaps } : {}),
    ...(payingAccounts ? { payingAccounts } : {}),
  };
  let hub = await open({ ...f, config }, { now: () => clock.ms });
  let owned = false;
  using _unwind = {
    [Symbol.dispose]() {
      if (!owned) hub[Symbol.dispose]();
    },
  };
  for (const { hostId } of hosts) {
    expect(await hub.addPartition(`host:${hostId}`)).toMatchObject({
      ok: true,
    });
    expect(
      await hub.recordDirectoryGrant({
        ...grant,
        subject: hostId,
        expiresAtMs: FOREVER,
        destinations: ["work", `host:${hostId}`],
      }),
    ).toEqual(accepted);
    for (const destination of ["work", `host:${hostId}`])
      expect(
        await hub.applyDirectoryGrant({
          subject: hostId,
          revision: grant.revision,
          destination,
        }),
      ).toEqual(accepted);
  }
  expect(
    await hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    }),
  ).toEqual(accepted);
  const input = hub.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  assert(input);
  const inputs = [input];
  expect(await hub.applySourceInvalidation(input)).toEqual(accepted);
  expect(await hub.confirmSourceInvalidation(input, clock.ms)).toEqual(
    accepted,
  );
  let count = 0;
  let authorityGeneration = 1;
  const seqs = new Map<string, { seq: number; prev: string }>();

  /** Claim a new piece of work on `host` and ask for its launch. */
  async function ask(
    host = runner,
    route: Route | null = metered,
    model = "model-a",
    claimed?: (workId: string, offerId: string) => void,
  ) {
    count += 1;
    const item = count;
    const id = item.toString(16).padStart(32, "0");
    const workId = `issue:tracker:1:${item}`;
    expect(
      await hub.recordWorkOffer({
        ...host,
        workId,
        offerId: `offer-${item}`,
        target: "target",
        evidenceRevision: 1,
        evaluation: 1,
        remaining: 1,
        expiresAtMs: FOREVER,
        targets: [
          {
            kind: "branch",
            sourceInstanceId: "forge",
            repositoryId: "repository",
            ref: `refs/heads/${workId}`,
          },
        ],
        inputs,
      }),
    ).toEqual(accepted);
    const base = {
      ...host,
      nowMs: clock.ms,
      workId,
      attempt: 1,
      leaseId: id,
      authorityGeneration,
      expectedEvidenceRevision: 1,
      id: `wire-${item}`,
    };
    expect(
      await hub.claimWork({
        ...base,
        offerId: `offer-${item}`,
        evaluationGeneration: 1,
        idempotencyKey: `claim-${item}`,
        expiresAtMs: FOREVER,
      }),
    ).toMatchObject(accepted);
    claimed?.(workId, `offer-${item}`);
    const target = {
      workflow: "pickup",
      model,
      ...(route ? { route } : {}),
      workspaceDigest: `sha256:${"1".repeat(64)}`,
      bindingAuthorityGeneration: authorityGeneration,
    } as const;
    const effect = { effectKind: "launch", target } as const;
    const request = {
      ...base,
      ...effect,
      reservationId: id,
      idempotencyKey: `reserve-${item}`,
      effectDigest: effectDigest({ ...effect, workId, attempt: 1 }),
      evidenceDeadlineAtMs: clock.ms + HOUR,
    };
    return { base, id, request, reply: await hub.reserveEffect(request) };
  }

  type Launch = Awaited<ReturnType<typeof ask>>;
  const settle = async (
    { base, id }: Launch,
    key: string,
    appliedProof: object,
  ) => {
    const settled = await hub.settleEffect(
      {
        ...base,
        reservationId: id,
        invocationId: id,
        id: `${key}-${id}`,
        idempotencyKey: `${key}-${id}`,
        nowMs: clock.ms,
      },
      { resolution: "confirmed-applied", appliedProof } as Parameters<
        typeof hub.settleEffect
      >[1],
    );
    expect(settled).toMatchObject({ ok: true });
  };

  /** Ask to hand the reserved launch over. */
  async function consume({ base, id }: Launch) {
    const at = seqs.get(base.hostId) ?? {
      seq: 0,
      prev: journalGenesis({
        instanceId: initial.instanceId,
        hostId: base.hostId,
        incarnation: base.boot,
      }),
    };
    const link = chainLink(at.seq + 1, at.prev, "consume-pending", id, id);
    const reply = await hub.consumeEffect({
      ...base,
      reservationId: id,
      invocationId: id,
      journalTipSeq: link.seq,
      journalTipDigest: link.entryDigest,
      anchorExtension: [link],
    });
    if (reply.ok)
      seqs.set(base.hostId, { seq: link.seq, prev: link.entryDigest });
    return reply;
  }

  owned = true;
  return {
    get hub() {
      return hub;
    },
    clock,
    ask,
    /** Start the Hub again with this setting. */
    async restart(paying?: PayingAccounts) {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator(initial.instanceId);
      assert(fence.ok);
      const { payingAccounts: _, ...rest } = config;
      hub = await open(
        {
          ...f,
          config: { ...rest, ...(paying ? { payingAccounts: paying } : {}) },
        },
        { now: () => clock.ms, expectedFence: fence.value },
      );
    },
    /** Go on from this backup, and wait until the restored Hub admits work
     * again. */
    async restore(backup: string) {
      hub[Symbol.dispose]();
      const fence = await f.anchor.readCoordinator(initial.instanceId);
      assert(fence.ok);
      hub = await open(
        { ...f, config: { ...config, databasePath: backup } },
        {
          now: () => clock.ms,
          expectedFence: fence.value,
          reason: "restore",
        },
      );
      authorityGeneration += 1;
      clock.ms += RESTORE_HOLD;
      expect(hub.quarantine().active).toBe(false);
    },
    /** Ask for a launch that must be admitted, and start its worker. */
    async start(host = runner, route = metered) {
      const launch = await ask(host, route);
      expect(launch.reply).toMatchObject({ ok: true });
      expect(await consume(launch)).toMatchObject({ ok: true });
      await settle(launch, "started", {
        kind: "launch-started",
        workerRunId: `run-${launch.id}`,
        startedAtMs: clock.ms,
      });
      return launch;
    },
    consume,
    exit: (launch: Launch) =>
      settle(launch, "exited", {
        kind: "launch-exited",
        workerRunId: `run-${launch.id}`,
        exitCode: 0,
        zeroLiveProcesses: true,
        exitedAtMs: clock.ms,
      }),
    async report(
      { base }: Launch,
      tokens: {
        input?: number;
        output?: number;
        cacheRead?: number;
        cacheWrite?: number;
      },
      {
        coverage = "complete",
        model = "model-a",
        key = "report",
        startedAtMs = NOON,
        sourceEventId,
      }: {
        coverage?: "complete" | "partial";
        model?: string;
        key?: string;
        startedAtMs?: number;
        sourceEventId?: string;
      } = {},
    ) {
      const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = tokens;
      const reply = await hub.recordWorkResult({
        id: `${key}-${base.workId}`,
        authorityGeneration: 1,
        nowMs: clock.ms,
        hostId: base.hostId,
        result: {
          idempotencyKey: `${key}-${base.workId}`,
          workId: base.workId,
          attempt: 1,
          leaseId: base.leaseId,
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          completedAtMs: clock.ms,
          runEvidence: {
            runId: `run-${base.workId}`,
            stage: "implement",
            coverage,
            billingClass: "metered",
            includesChildren: false,
          },
          usage: {
            inputTokens: input,
            outputTokens: output,
            tokenBreakdown: [
              {
                provider: "sample",
                model,
                stage: "implement",
                inputTokens: input,
                outputTokens: output,
                cacheReadTokens: cacheRead,
                cacheWriteTokens: cacheWrite,
                startedAtMs,
                endedAtMs: clock.ms,
                ...(sourceEventId ? { sourceEventId } : {}),
              },
            ],
          },
        },
      });
      expect(reply).toMatchObject({ ok: true });
    },
    [Symbol.dispose]() {
      hub[Symbol.dispose]();
    },
  };
}

export const REACHED = "The account has reached its daily spend cap";
export const refused = (reason: string, retryMs: number) =>
  ({ ok: false, code: "spend-cap", reason, retryMs }) as const;
export const reached = (retryMs: number) => refused(REACHED, retryMs);
export const admitted = { ok: true, changed: true };
