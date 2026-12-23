// Whole-hub host and attempt setup for the viewer's Inbox cases.
import { strict as assert } from "node:assert";
import { createPrivateKey } from "node:crypto";
import { join } from "node:path";
import { expect } from "bun:test";
import { EnrollmentFailure } from "../../packages/protocol/src/enrollment-failure.ts";
import { createHubClient } from "../../packages/protocol/src/hub-client.ts";
import {
  isEffectEscalateReply,
  isWorkResultReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import { sourceItemOf } from "../../packages/hub/src/storage/index.ts";
import { assignment, branch } from "../design/hub-storage-fixture.ts";
import { openLedger, PATCH, push } from "./hub-effects-fixture.ts";
import {
  type enrollmentScratch,
  openHost,
  request as defaultJoinRequest,
  scope,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { HIDDEN, MINUTE, WIDGETS } from "./hub-work-fixture.ts";

export async function enrollHost(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  repositories: readonly string[] = [WIDGETS.repoId],
) {
  const host = openHost(scratch, hub);
  const { hostId } = await host.join({
    ...defaultJoinRequest,
    scope: {
      ...scope,
      repositories: [...repositories],
    },
  });
  await host.status();
  const enrollment = host.state.read();
  assert(enrollment);
  const hubClient = createHubClient(hub.pin, scratch.clock);
  const signer = () => ({
    ...enrollment,
    key: createPrivateKey(enrollment.privateKey),
  });
  const report = (payload: WorkResultRequest["payload"]) =>
    hubClient.signed(
      "/v1/work/result",
      {
        kind: "work.result",
        v: 1,
        id: crypto.randomUUID(),
        payload,
      } as { id: string },
      signer(),
      isWorkResultReply,
    );
  return {
    host,
    hostId,
    boot: enrollment.incarnation,
    hubClient,
    signer,
    report,
  };
}

export async function claimItem(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  runner: { readonly hostId: string; readonly boot: string },
  workId: string,
  offerId: string,
  leaseId: string,
  remaining = 1,
  targetBranch = `topic-${offerId}`,
  repositoryId = WIDGETS.repositoryId,
) {
  const nowMs = scratch.clock.now();
  const ref = sourceItemOf(workId);
  assert(ref);
  const input = hub.hub.nextSourceInvalidation(ref.partition);
  const inputs = input ? [input] : [];
  if (input) {
    await hub.hub.applySourceInvalidation(input);
    await hub.hub.confirmSourceInvalidation(input, nowMs);
  }
  const offer = await hub.hub.recordWorkOffer({
    hostId: runner.hostId,
    boot: runner.boot,
    grantRevision: 1,
    workId,
    offerId,
    target: workId,
    evidenceRevision: 1,
    evaluation: 1,
    remaining,
    expiresAtMs: nowMs + 5 * MINUTE,
    targets: [
      { ...branch, repositoryId, ref: `refs/heads/${targetBranch}` },
      { ...assignment, itemId: workId },
    ],
    inputs,
  });
  expect(offer).toMatchObject({ ok: true });
  const claim = await hub.hub.claimWork({
    hostId: runner.hostId,
    boot: runner.boot,
    grantRevision: 1,
    nowMs,
    workId,
    expectedEvidenceRevision: 1,
    evaluationGeneration: 1,
    authorityGeneration: 1,
    id: `claim-${offerId}`,
    offerId,
    leaseId,
    expiresAtMs: nowMs + 10 * MINUTE,
  });
  expect(claim).toMatchObject({ ok: true });
  assert(claim.ok && claim.changed);
  return claim.value;
}

export async function escalatePush(
  hub: TestHub,
  scratch: ReturnType<typeof enrollmentScratch>,
  enrolled: Awaited<ReturnType<typeof enrollHost>>,
  workId: string,
  attempt: number,
  leaseId: string,
  keySuffix: string,
  targetBranch: string,
  repo = WIDGETS.repoId,
) {
  const nowMs = scratch.clock.now();
  await enrolled.report({
    idempotencyKey: `proposal-${keySuffix}`,
    workId,
    attempt,
    leaseId,
    resultKind: "proposal",
    outcome: "proposed",
    evidenceRevision: 1,
    completedAtMs: nowMs,
    patchDigest: PATCH,
  });
  let escalated:
    | {
        readonly reservationId: string;
        readonly invocationId: string;
        readonly inboxItemId: string;
      }
    | undefined;
  using ledger = openLedger(
    join(scratch.directory, "host"),
    "hub",
    scratch.clock.now,
    {
      wrap: (writer) => ({
        ...writer,
        async consume(payload) {
          const admitted = await writer.consume(payload);
          const reply = await enrolled.hubClient.signed(
            "/v1/effect/escalate",
            {
              kind: "effect.escalate",
              v: 1,
              id: crypto.randomUUID(),
              payload: {
                idempotencyKey: `escalate-${keySuffix}`,
                reservationId: payload.reservationId,
                invocationId: payload.invocationId,
                reason: "ambiguous-network-timeout",
                observedStateSummary: "No reply from destination",
                escalatedAtMs: nowMs,
              },
            } as { id: string },
            enrolled.signer(),
            isEffectEscalateReply,
          );
          escalated = {
            reservationId: payload.reservationId,
            invocationId: payload.invocationId,
            inboxItemId: reply.payload.inboxItemId,
          };
          return admitted;
        },
      }),
    },
  );
  await ledger.perform(
    {
      workId,
      attempt,
      leaseId,
      grantRevision: 1,
      evidenceRevision: 1,
    },
    {
      effectKind: push.effectKind,
      target: { ...push.target, repo, branch: targetBranch },
    },
    () => {
      throw new EnrollmentFailure("hub-unreachable", "No destination reply");
    },
  );
  assert(escalated);
  void hub;
  return escalated;
}

/** Directly seeded rows bypass the journal. Make a separate real Hub decision
 * in the hidden repository so a reader checks storage again. */
export async function publishSeededWork(hub: TestHub, sequence: number) {
  const ref = sourceItemOf(HIDDEN);
  assert(ref);
  const target = { partition: ref.partition, target: ref.item };
  const captured = hub.hub.captureSourceTarget(target);
  const result = await hub.hub.keepDispatchBaseRefusal(
    { workId: HIDDEN, target: JSON.stringify([ref.partition, ref.item]) },
    target,
    captured.watermark,
    `Fixture decision ${sequence}`,
  );
  expect(result).toMatchObject({ ok: true, changed: true });
}
