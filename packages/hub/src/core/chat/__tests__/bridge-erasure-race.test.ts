import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { HostedRecoveryLog } from "../../../recovery-log/port.ts";
import { refuse } from "../../viewer/ports.ts";
import { createSlackActionBridge } from "../bridge.ts";
import {
  baseEnvelope,
  CONFIG,
  setupHarness,
} from "./bridge-hardening-fixture.ts";
import { FULL_MEMBER } from "./full-member.ts";

async function until(condition: () => boolean, deadlineMs = 5_000) {
  const end = Date.now() + deadlineMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error("condition not reached in time");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("OP-EXT-02 Slack bridge subject erasure under concurrent settlement", () => {
  test("erases a revision a concurrent settlement wrote after the erasure scan", async () => {
    let duringFirstPurge: (() => Promise<void>) | undefined;
    let evidenceReads = 0;
    const h = await setupHarness(
      (log: HostedRecoveryLog): HostedRecoveryLog => ({
        ...log,
        async readEvidence(fence, key) {
          const read = await log.readEvidence(fence, key);
          evidenceReads += 1;
          return read;
        },
        async purgeEvidence(fence, marker) {
          const hook = duringFirstPurge;
          duringFirstPurge = undefined;
          if (hook !== undefined) await hook();
          return log.purgeEvidence(fence, marker);
        },
      }),
    );
    const signal = new AbortController().signal;
    try {
      await h.linkStore.upsertLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_ALICE",
          forgeLogin: "alice",
          principalId: "principal-alice",
          linkedAtMs: h.clock.wallMs(),
        },
        signal,
      );
      const busyBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: { resolveGrant: () => refuse("hub-busy", "busy") },
        workRequests: h.workRequests,
        journal: h.journal,
      });
      await busyBridge.handleInteraction(
        baseEnvelope({ interactionId: "trig-race" }),
        { ack: () => true },
      );

      // While erasure purges the revision it scanned, a settlement queues a
      // newer evidence revision for the same row ahead of erasure's delete.
      let settlement: Promise<unknown> | undefined;
      duringFirstPurge = async () => {
        const rowBefore = () =>
          h.db
            .query<{ receipt: string | null }, [string]>(
              "SELECT receipt FROM pending_delivery WHERE occurrence = ?",
            )
            .get("trig-race")?.receipt;
        expect(rowBefore()).toBeNull();
        const readsBefore = evidenceReads;
        settlement = h.fx.storage.settleChatInteraction({
          workspaceId: CONFIG.teamId,
          interactionId: "trig-race",
          status: "refused",
          refusalCode: "outside-scope",
          refusalReason: "secret settled refusal",
        });
        // Once it has read the scanned evidence, the settlement queues its
        // write behind the writer this purge holds.
        await until(() => evidenceReads > readsBefore);
        await new Promise((resolve) => setTimeout(resolve, 0));
      };

      const erased = await h.journal.eraseSubject(
        { workspaceId: CONFIG.teamId, principalId: "principal-alice" },
        signal,
      );
      await settlement;
      expect(erased).toEqual({ ok: true, value: 1 });

      const logDb = new Database(join(h.fx.dir, "anchor.sqlite"), {
        readonly: true,
      });
      try {
        expect(
          logDb
            .query<{ count: number }, []>(
              "SELECT COUNT(*) AS count FROM recovery_evidence WHERE object_id LIKE 'chat-action:%'",
            )
            .get()?.count,
        ).toBe(0);
      } finally {
        logDb.close();
      }
    } finally {
      h.close();
    }
  });
});
