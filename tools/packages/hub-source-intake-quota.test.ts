/** Each integration credential reports within its own quota and page bound. */
import { expect, test } from "bun:test";
import { createIntakeQuota } from "../../packages/hub/src/server/intake-quota.ts";
import { RequestRefusal } from "../../packages/hub/src/server/refusal.ts";
import { CLOCK_MS } from "./hub-server-data.ts";
import {
  accepted,
  credentialId,
  forge,
  otherCredentialId,
  refused,
  tracker,
  withIntake,
} from "./hub-source-intake-fixture.ts";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const MEBIBYTE = 1024 * 1024;

test("a credential over its minute quota is refused while another reports", async () => {
  let now = CLOCK_MS;
  const nextMinuteMs = MINUTE_MS - (CLOCK_MS % MINUTE_MS);
  await withIntake(
    async ({ db, report }) => {
      const batch = {
        kind: "tracker.observed" as const,
        observations: [tracker],
      };
      accepted(await report(batch));
      for (let sent = 1; sent < 120; sent++) accepted(await report(batch));
      const newer = {
        ...batch,
        observations: [{ ...tracker, sourceRevision: 5 }],
      };
      const reply = await report(newer);
      refused(reply, 429, "rate-limited");
      expect(JSON.parse(reply.body)).toMatchObject({
        meta: { retryMs: nextMinuteMs },
      });
      const count = () =>
        db.query("SELECT COUNT(*) FROM observation").values()[0]?.[0];
      expect(count()).toBe(1);

      accepted(
        await report(
          { ...batch, observations: [{ ...tracker, itemId: "other" }] },
          otherCredentialId,
        ),
      );
      now = CLOCK_MS + nextMinuteMs;
      expect(accepted(await report(newer)).acceptedCount).toBe(1);
      expect(count()).toBe(3);
    },
    undefined,
    () => now,
  );
}, 60_000);

test("reported bytes are bounded for each credential and hour", () => {
  const spend = createIntakeQuota();
  const hour = Math.ceil(CLOCK_MS / HOUR_MS) * HOUR_MS;
  function refusal(call: () => void) {
    try {
      call();
    } catch (error) {
      if (error instanceof RequestRefusal) return error.failure;
      throw error;
    }
    return undefined;
  }
  // The largest report fits 64 times, spread over the minutes of one hour.
  for (let sent = 0; sent < 64; sent++)
    spend("reader", MEBIBYTE, hour + Math.floor(sent / 2) * MINUTE_MS);
  const late = hour + 40 * MINUTE_MS;
  for (let retry = 0; retry < 2; retry++)
    expect(refusal(() => spend("reader", 1, late))).toMatchObject({
      code: "rate-limited",
      retryMs: 20 * MINUTE_MS,
    });
  expect(refusal(() => spend("other", MEBIBYTE, late))).toBeUndefined();
  expect(
    refusal(() => spend("reader", MEBIBYTE, hour + HOUR_MS)),
  ).toBeUndefined();
});

test("approval pages are retained apart for each reporting credential", async () => {
  await withIntake(async ({ db, report }) => {
    const page = {
      ...forge,
      approvalEvidence: {
        baseRef: "main",
        coverage: "partial" as const,
        forgeDecision: "none" as const,
        events: [],
        historySnapshot: {
          snapshotDigest: `sha256:${"1".repeat(64)}`,
          page: 0,
          totalPages: 2,
          complete: false,
        },
      },
    };
    const batch = { kind: "forge.observed" as const, observations: [page] };
    for (const caller of [credentialId, otherCredentialId])
      accepted(await report(batch, caller));
    expect(
      db
        .query(
          "SELECT json_extract(entity,'$[2]') FROM event_record WHERE family='connector-slice' ORDER BY 1",
        )
        .values(),
    ).toEqual([[otherCredentialId], [credentialId]]);
  });
});
