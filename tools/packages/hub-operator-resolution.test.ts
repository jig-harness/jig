import { expect, test } from "bun:test";
import { trackerPartition } from "../../packages/hub/src/storage/index.ts";
import { observation } from "../design/hub-storage-fixture.ts";
import { reserveLaunch } from "./hub-enrollment-effects.ts";
import {
  enrollmentScratch,
  openHost,
  openHub,
} from "./hub-enrollment-fixture.ts";

test("only a matching operator decision can release an escalated invocation", async () => {
  using scratch = enrollmentScratch();
  await using server = await openHub(scratch, "hub");
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = await openHost(scratch, server).join();
  const { hub } = server;
  await hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const launch = await reserveLaunch(
    hub,
    { hostId, boot, grantRevision },
    scratch.clock.now(),
    "launch",
  );
  expect(await hub.consumeEffect(launch)).toMatchObject({ ok: true });
  const input = {
    reservationId: launch.reservationId,
    invocationId: launch.invocationId,
    operatorId: "operator",
    decision: "absent",
    senderExclusionProof: "host fenced",
    destinationExclusionProof: "runtime stopped and empty",
    reason: "lost host",
    externalCheckSummary: "checked runtime",
  } as const;
  expect(await hub.resolveEffect(input)).toMatchObject({ ok: false });
  expect(await hub.escalateEffect({ ...launch, id: "escalate" })).toMatchObject(
    { ok: true },
  );
  for (const bad of [
    { invocationId: "0".repeat(32) },
    { senderExclusionProof: " " },
    { destinationExclusionProof: "" },
    { reason: "bad\uD800" },
    { externalCheckSummary: "bad\uDC00" },
  ]) {
    expect(await hub.resolveEffect({ ...input, ...bad })).toMatchObject({
      ok: false,
    });
    expect(hub.effectStatus(input.reservationId)?.state).toBe("escalated");
  }
  expect(await server.admin.resolveEffect(input)).toMatchObject({
    changed: true,
  });
  expect(await hub.resolveEffect(input)).toMatchObject({
    ok: true,
    changed: false,
  });
  expect(
    await hub.resolveEffect({ ...input, reason: "different" }),
  ).toMatchObject({ ok: false, code: "key-reused" });
});

test("an applied decision observes the effect after it was consumed", async () => {
  using scratch = enrollmentScratch();
  await using server = await openHub(scratch, "hub");
  const {
    hostId,
    incarnation: boot,
    grantRevision,
  } = await openHost(scratch, server).join();
  const { hub } = server;
  await hub.addPartition(trackerPartition(observation.sourceInstanceId));
  const launch = await reserveLaunch(
    hub,
    { hostId, boot, grantRevision },
    scratch.clock.now(),
    "applied",
  );
  expect(await hub.consumeEffect(launch)).toMatchObject({ ok: true });
  expect(await hub.escalateEffect({ ...launch, id: "escalate" })).toMatchObject(
    { ok: true },
  );
  const input = {
    reservationId: launch.reservationId,
    invocationId: launch.invocationId,
    operatorId: "operator",
    decision: "applied" as const,
    appliedEvidence: {
      proofKind: "runtime-exit" as const,
      targetRef: "run",
      observedAtMs: 0,
    },
    reason: "checked the runtime journal",
    externalCheckSummary: "the runtime exited",
  };
  expect(await hub.resolveEffect(input)).toMatchObject({
    ok: false,
    code: "reconciliation-proof-invalid",
  });
  expect(
    await hub.resolveEffect({
      ...input,
      appliedEvidence: {
        ...input.appliedEvidence,
        observedAtMs: scratch.clock.now(),
      },
    }),
  ).toMatchObject({ ok: true, changed: true });
});
