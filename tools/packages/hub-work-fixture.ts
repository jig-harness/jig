// Scope: a whole Hub whose one enrolled host holds one claimed work item, for
// the tests of what that host reports.
import { strict as assert } from "node:assert";
import { expect } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { createHubClient } from "../../packages/dispatcher/src/enrollment/hub-client.ts";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { configuredRepositories } from "../../packages/hub/src/work/repository.ts";
import {
  isWorkResultReply,
  type WorkResultRequest,
} from "../../packages/protocol/src/contract/entry.ts";
import {
  assignment,
  branch,
  observation,
  trusted,
} from "../design/hub-storage-fixture.ts";
import {
  openHost,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";

export const WORK = "issue:github.com:12345:7";
export const LEASE = "9".repeat(32);
export const repositoryOf = configuredRepositories("github.com", [
  { repositoryId: "12345", ownerId: "1", owner: "Sample", name: "Widgets" },
]);

/** Enroll a host that holds one claimed work item. */
export async function claimedWork(hub: TestHub, scratch: Scratch) {
  const host = openHost(scratch, hub);
  const { hostId } = await host.join();
  await host.status();
  const enrollment = host.state.read();
  assert(enrollment);
  const nowMs = scratch.clock.now();
  const runner = {
    hostId,
    boot: enrollment.incarnation,
    grantRevision: 1,
    nowMs,
  };
  const ok = { ok: true, changed: true } as const;
  expect(
    await hub.hub.addPartition(trackerPartition(observation.sourceInstanceId)),
  ).toMatchObject(ok);
  expect(
    await hub.hub.recordSourceObservation({
      ...trusted,
      kind: "tracker",
      observation,
    }),
  ).toMatchObject(ok);
  const input = hub.hub.nextSourceInvalidation(
    trackerPartition(observation.sourceInstanceId),
  );
  assert(input);
  await hub.hub.applySourceInvalidation(input);
  expect(await hub.hub.confirmSourceInvalidation(input, nowMs)).toMatchObject(
    ok,
  );
  expect(
    await hub.hub.recordWorkOffer({
      ...runner,
      workId: WORK,
      offerId: "offer",
      target: WORK,
      evidenceRevision: 1,
      evaluation: 1,
      remaining: 1,
      expiresAtMs: nowMs + 60_000,
      targets: [branch, assignment],
      inputs: [input],
    }),
  ).toMatchObject(ok);
  expect(
    await hub.hub.claimWork({
      ...runner,
      workId: WORK,
      expectedEvidenceRevision: 1,
      evaluationGeneration: 1,
      authorityGeneration: 1,
      id: "claim",
      offerId: "offer",
      leaseId: LEASE,
      expiresAtMs: nowMs + 300_000,
    }),
  ).toMatchObject(ok);
  const client = createHubClient(hub.pin, scratch.clock);
  const signer = () => ({
    ...enrollment,
    key: createPrivateKey(enrollment.privateKey),
  });
  const report = (
    payload: Partial<WorkResultRequest["payload"]> = {},
    id = "1".repeat(32),
  ) =>
    client.signed(
      "/v1/work/result",
      {
        kind: "work.result",
        v: 1,
        id,
        payload: {
          idempotencyKey: "result",
          workId: WORK,
          attempt: 1,
          leaseId: LEASE,
          resultKind: "terminal",
          outcome: "completed",
          evidenceRevision: 1,
          completedAtMs: nowMs,
          ...payload,
        },
      } as { id: string },
      signer(),
      isWorkResultReply,
    );
  return { report, client, signer };
}
