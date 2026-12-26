// Scope: the text of a write that waits for a person, in the storage: kept once
// under the host's grant, restored with a backup, and purged with its write.
import { expect, test } from "bun:test";
import { join } from "node:path";
import { digestBytes } from "../../packages/hub/src/recovery-log/integrity.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import {
  excerptOf,
  SENT_TEXT_LENGTH,
} from "../../packages/protocol/src/sent-text.ts";
import {
  open,
  recoveryFixture,
  reservationId,
  reserveLaunch,
} from "./hub-storage-recovery-fixture.ts";

const digestOf = (value: string) =>
  digestBytes(new TextEncoder().encode(value));
const sent = excerptOf(null, "Moved it.");
const reply = JSON.stringify({
  action: "reply-thread",
  bodyDigest: digestOf(sent.text),
});

const resolution = JSON.stringify({ action: "resolve-thread" });

/** A consumed effect, turned into a reply to a review thread. */
async function sentReply(f: ReturnType<typeof recoveryFixture>) {
  const hub = await open(f);
  const consume = await reserveLaunch(hub);
  expect(await hub.consumeEffect(consume)).toMatchObject({ ok: true });
  const invocationId = hub.effectStatus(reservationId)?.invocationId ?? "";
  const become = (status: string, target = reply) =>
    f.db.run(
      "UPDATE effect SET effect_kind='forge.write',target_body=?,status=? WHERE reservation=?",
      [target, status, reservationId],
    );
  become("possibly-sent");
  const { hostId, boot, grantRevision, nowMs, workId, attempt } = consume;
  const { authorityGeneration } = consume;
  const input = {
    ...{ hostId, boot, grantRevision, nowMs, workId, attempt },
    ...{ authorityGeneration, reservationId, invocationId, sent },
  };
  return { hub, input, become };
}

test("a text is kept once, under the grant of its host, and read while the write waits", async () => {
  using f = recoveryFixture();
  const { hub, input, become } = await sentReply(f);
  using _hub = hub;
  expect(
    await hub.recordSentText({ ...input, grantRevision: 9 }),
  ).toMatchObject({ ok: false, code: "grant-stale" });
  expect(await hub.recordSentText({ ...input, hostId: "other" })).toMatchObject(
    {
      ok: false,
    },
  );
  // It has a text that nobody told. A resolved thread has none.
  expect(await hub.readSentText(reservationId)).toBeNull();
  become("possibly-sent", resolution);
  expect(await hub.readSentText(reservationId)).toBeUndefined();
  become("possibly-sent");
  expect(await hub.recordSentText(input)).toMatchObject({ changed: true });
  expect(await hub.recordSentText(input)).toMatchObject({
    ok: true,
    changed: false,
  });
  become("escalated");
  await hub.forgetSettledTexts();
  expect(await hub.readSentText(reservationId)).toEqual(sent);
});

test("only the text that was reserved is taken, and only while the write waits", async () => {
  using f = recoveryFixture();
  const { hub, input, become } = await sentReply(f);
  using _hub = hub;
  const refused = { ok: false, code: "reconciliation-proof-invalid" };
  for (const other of [
    excerptOf(null, "Something else."),
    excerptOf("A title", sent.text),
    { ...sent, cut: true },
    { ...sent, text: "z".repeat(SENT_TEXT_LENGTH - 2), cut: true },
    { ...sent, text: "z".repeat(SENT_TEXT_LENGTH), cut: false },
  ])
    expect(await hub.recordSentText({ ...input, sent: other })).toMatchObject(
      refused,
    );
  become("confirmed-applied");
  expect(await hub.recordSentText(input)).toMatchObject({
    ok: false,
    code: "lease-lost",
  });
  become("escalated");
  // Half of a character may have ended it, so one less than the bound is cut.
  const cut = {
    title: null,
    text: "z".repeat(SENT_TEXT_LENGTH - 1),
    cut: true,
  };
  expect(await hub.recordSentText({ ...input, sent: cut })).toMatchObject({
    changed: true,
  });
});

test("a settled write loses its text for good, also in a restored backup", async () => {
  using f = recoveryFixture();
  const { hub, input, become } = await sentReply(f);
  using _hub = hub;
  expect(await hub.recordSentText(input)).toMatchObject({ changed: true });
  const databasePath = join(f.dir, "backup.sqlite");
  f.db.query("VACUUM INTO ?").run(databasePath);
  become("confirmed-applied");
  expect(await hub.readSentText(reservationId)).toBeUndefined();
  await hub.forgetSettledTexts();
  expect(await hub.readEffectEvidence(reservationId, 1)).toEqual({
    ok: true,
    value: undefined,
  });
  const next = await storage.recoverHubStorage(
    { ...f.config, databasePath },
    {
      log: f.anchor,
      coordinator: f.anchor,
      expectedFence: hub.fence,
      reason: "restore",
      now: () => 300,
    },
  );
  if (!next.ok) throw new Error(next.code);
  using restored = next.value;
  // The backup is of the time when the write still waited.
  expect(restored.effectStatus(reservationId)?.state).toBe("possibly-sent");
  expect(await restored.readSentText(reservationId)).toBeNull();
  expect(await restored.readEffectEvidence(reservationId, 1)).toEqual({
    ok: true,
    value: undefined,
  });
});

test("the words of an owner's decision are never taken for a text", async () => {
  using f = recoveryFixture();
  const { hub, become } = await sentReply(f);
  using _hub = hub;
  become("escalated");
  expect(
    await hub.resolveEffect({
      reservationId,
      invocationId: hub.effectStatus(reservationId)?.invocationId ?? null,
      operatorId: "owner",
      externalCheckSummary: "Looked at the thread",
      decision: "absent",
      senderExclusionProof: "The machine is off",
      destinationExclusionProof: "The thread is locked",
    }),
  ).toMatchObject({ ok: true });
  await hub.forgetSettledTexts();
  expect(await hub.readEffectEvidence(reservationId, 1)).toMatchObject({
    ok: true,
    value: expect.any(Uint8Array),
  });
});

test("an unconsumed escalated reservation has no sent text", async () => {
  using f = recoveryFixture();
  const hub = await open(f);
  using _hub = hub;
  await reserveLaunch(hub);
  f.db.run(
    "UPDATE effect SET effect_kind='forge.write',target_body=?,status='escalated' WHERE reservation=?",
    [reply, reservationId],
  );
  expect(await hub.readSentText(reservationId)).toBeUndefined();
});
