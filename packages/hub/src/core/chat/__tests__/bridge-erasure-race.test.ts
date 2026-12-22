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

  test("prevents settlement from writing subjectless evidence after erasure purge completes", async () => {
    let settleStarted = false;
    let settlePromise: Promise<unknown> | undefined;
    const h = await setupHarness(
      (log: HostedRecoveryLog): HostedRecoveryLog => ({
        ...log,
        async purgeEvidence(fence, marker) {
          const result = await log.purgeEvidence(fence, marker);
          return result;
        },
        async readEvidence(fence, key) {
          const result = await log.readEvidence(fence, key);
          return result;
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
        baseEnvelope({ interactionId: "trig-post-purge" }),
        { ack: () => true },
      );

      // Pause erasure right after purge committed (applied_purge >= 1) and
      // before deleteUnchangedRows runs, using a SQLite temp trigger isn't
      // needed: pause inside a wrapper on the storage's purgeEvidence wasn't
      // enough because applied_purge commits after purgeEvidence returns.
      // Instead, record the purge in a second test DB hook via setTimeout(0)
      // won't guarantee ordering — so intercept `onDecision`! `purge()` calls
      // `onDecision` right AFTER `applyPurgeMarkers` and `file.commit()` and
      // right BEFORE `deleteUnchangedRows` runs!
      const unsubscribe = h.fx.storage.onDecision(() => {
        if (settleStarted) return;
        const purged = h.db
          .query<{ through_rev: number }, []>(
            "SELECT through_rev FROM applied_purge WHERE object_id LIKE 'chat-action:%'",
          )
          .get();
        if (!purged || purged.through_rev < 1) return;
        settleStarted = true;
        // Schedule immediately after this exclusive turn releases; settlement
        // sees applied_purge >= 1 in readEvidencePayload and must NOT write
        // a new subjectless refused revision.
        settlePromise = h.fx.storage.settleChatInteraction({
          workspaceId: CONFIG.teamId,
          interactionId: "trig-post-purge",
          status: "refused",
          refusalCode: "outside-scope",
          refusalReason: "secret post-purge refusal",
        });
      });

      const erased = await h.journal.eraseSubject(
        { workspaceId: CONFIG.teamId, principalId: "principal-alice" },
        signal,
      );
      unsubscribe();
      expect(settleStarted).toBe(true);
      await settlePromise;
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
