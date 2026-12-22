import { describe, expect, test } from "bun:test";
import { createMemoryInteractionJournal } from "../../../adapters/chat/memory-chat-links.ts";
import { ok } from "../../outcome.ts";
import { refuse } from "../../viewer/ports.ts";
import { createSlackActionBridge } from "../bridge.ts";
import type { SlackInteractionResponder } from "../bridge-types.ts";
import {
  baseEnvelope,
  CONFIG,
  setupHarness,
} from "./bridge-hardening-fixture.ts";
import { FULL_MEMBER } from "./full-member.ts";

describe("OP-EXT-02 Slack bridge security and failure-handling regressions", () => {
  test("never POSTs to responseUrl when app/workspace/enterprise verification fails", async () => {
    const h = await setupHarness();
    try {
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      });
      let replies = 0;
      const responder: SlackInteractionResponder = {
        ack: () => true,
        replyPrivate: () => {
          replies += 1;
        },
      };

      for (const bad of [
        baseEnvelope({ appId: "A_WRONG" }),
        baseEnvelope({ teamId: "T_WRONG" }),
        baseEnvelope({ enterpriseId: "E_WRONG" }),
      ]) {
        const outcome = await bridge.handleInteraction(bad, responder);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
          expect(outcome.failure.code).toBe("unauthorized");
          expect(outcome.failure.acknowledged).toBe(false);
        }
      }
      expect(replies).toBe(0);
    } finally {
      h.close();
    }
  });

  test("rejects malformed optional work action fields and binds multi-repo grants to action.repoId", async () => {
    const h = await setupHarness();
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
        new AbortController().signal,
      );
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      });
      const responder: SlackInteractionResponder = { ack: () => true };

      const badActions = [
        {
          kind: "work.hold",
          repoId: "sample/repo-a",
          workId: "work-1",
          expectedEvidenceRevision: 2,
          reason: "freeze",
          holdUntilAtMs: "never",
        },
        {
          kind: "work.hold",
          repoId: "sample/repo-a",
          workId: "work-1",
          expectedEvidenceRevision: 2,
          reason: "freeze",
          holdUntilAtMs: Number.NaN,
        },
        {
          kind: "work.stop",
          repoId: "sample/repo-a",
          workId: "work-1",
          scope: "attempt",
          attempt: null,
          reason: "halt",
        },
        {
          kind: "work.retry",
          repoId: "sample/repo-a",
          workId: "work-1",
          expectedEvidenceRevision: 2,
          reason: 12345,
        },
      ];
      for (let i = 0; i < badActions.length; i += 1) {
        const outcome = await bridge.handleInteraction(
          baseEnvelope({
            envelopeId: `env-bad-${i}`,
            interactionId: `trig-bad-${i}`,
            action: badActions[i] as never,
          }),
          responder,
        );
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.failure.code).toBe("invalid-request");
      }

      // Multi-repo grant: actor has access to repo-a AND repo-b, but claims repo-a while targeting work-2 (in repo-b).
      const crossRepo = await bridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-xrepo",
          interactionId: "trig-xrepo",
          action: {
            kind: "work.retry",
            repoId: "sample/repo-a",
            workId: "work-2",
            expectedEvidenceRevision: 2,
          },
        }),
        responder,
      );
      expect(crossRepo.ok).toBe(false);
      if (!crossRepo.ok) expect(crossRepo.failure.code).toBe("not-found");
    } finally {
      h.close();
    }
  });

  test("replays settled refused interactions without re-executing and prevents settle from clobbering done receipts", async () => {
    const h = await setupHarness();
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
        new AbortController().signal,
      );
      let recordCalls = 0;
      const countedWorkRequests: typeof h.workRequests = {
        record: async (access, request, signal, options) => {
          recordCalls += 1;
          return h.workRequests.record(access, request, signal, options);
        },
        show: (access, requestId, signal) =>
          h.workRequests.show(access, requestId, signal),
      };
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: countedWorkRequests,
        journal: h.journal,
      });
      const responder: SlackInteractionResponder = { ack: () => true };

      const first = await bridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-ref-1",
          interactionId: "trig-ref-1",
          action: {
            kind: "work.retry",
            repoId: "sample/repo-a",
            workId: "work-1",
            expectedEvidenceRevision: 1,
          },
        }),
        responder,
      );
      expect(first.ok).toBe(false);
      if (!first.ok) expect(first.failure.code).toBe("stale-revision");
      expect(recordCalls).toBe(1);

      const existingWork = h.works.get("work-1");
      expect(existingWork).toBeDefined();
      if (existingWork !== undefined) {
        h.works.set("work-1", { ...existingWork, evidenceRevision: 1 });
      }
      const replay = await bridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-ref-2",
          interactionId: "trig-ref-1",
          action: {
            kind: "work.retry",
            repoId: "sample/repo-a",
            workId: "work-1",
            expectedEvidenceRevision: 1,
          },
        }),
        responder,
      );
      expect(replay.ok).toBe(false);
      if (!replay.ok) expect(replay.failure.code).toBe("stale-revision");
      expect(recordCalls).toBe(1);

      const done = await bridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-done-1",
          interactionId: "trig-done-1",
          action: {
            kind: "work.retry",
            repoId: "sample/repo-a",
            workId: "work-1",
            expectedEvidenceRevision: 1,
            attempt: 1,
          },
        }),
        responder,
      );
      expect(done.ok).toBe(true);
      await h.journal.settle(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-done-1",
          status: "refused",
          refusalCode: "hub-busy",
          refusalReason: "Transient busy refusal",
        },
        new AbortController().signal,
      );
      const row = h.db
        .query<{ receipt: string; arguments: string }, [string]>(
          "SELECT receipt, arguments FROM pending_delivery WHERE occurrence = ?",
        )
        .get("trig-done-1");
      expect(row).not.toBeNull();
      if (row !== null) {
        expect(JSON.parse(row.receipt).status).toBe("done");
        // Persisted pending input is cleared upon settlement.
        expect(JSON.parse(row.arguments).input).toBeUndefined();
      }

      const memJournal = createMemoryInteractionJournal();
      await memJournal.admit(
        {
          workspaceId: "T1",
          interactionId: "I1",
          payloadDigest: "d1",
          nowMs: 1,
        },
        new AbortController().signal,
      );
      const memReceipt = {
        kind: "work-request",
        requestKind: "work.retry",
        idempotencyKey: "slack:T1:I1",
        receipt: {
          requestId: "req-mem-1",
          requestRevision: 1,
          state: "recorded",
          recordedAtMs: 1,
        },
        attribution: {
          via: "chat",
          bridgeIdentity: "jig-chat-bridge",
          workspaceId: "T1",
          enterpriseId: null,
          chatUserId: "U1",
          forgeLogin: "alice",
          principalId: "principal-alice",
          interactionId: "I1",
        },
      } as const;
      await memJournal.settle(
        {
          workspaceId: "T1",
          interactionId: "I1",
          status: "done",
          receipt: memReceipt,
        },
        new AbortController().signal,
      );
      await memJournal.settle(
        {
          workspaceId: "T1",
          interactionId: "I1",
          status: "refused",
          refusalCode: "hub-busy",
          refusalReason: "Busy",
        },
        new AbortController().signal,
      );
      const memCheck = await memJournal.admit(
        {
          workspaceId: "T1",
          interactionId: "I1",
          payloadDigest: "d1",
          nowMs: 2,
        },
        new AbortController().signal,
      );
      expect(memCheck.ok && memCheck.value.kind === "existing").toBe(true);
      if (memCheck.ok && memCheck.value.kind === "existing") {
        expect(memCheck.value.record.status).toBe("done");
      }
    } finally {
      h.close();
    }
  });

  test("fails closed on corrupt chat-link/journal rows, invalid keys, closed-socket acks, live membership refusal, and active deadline abort", async () => {
    const h = await setupHarness();
    try {
      const signal = new AbortController().signal;

      const invalidKey = await h.linkStore.findLink(
        { workspaceId: "bad space", enterpriseId: null, chatUserId: "U1" },
        signal,
      );
      expect(invalidKey.ok).toBe(false);
      if (!invalidKey.ok) expect(invalidKey.failure.code).toBe("invalid-link");

      await h.linkStore.upsertLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_CORRUPT",
          forgeLogin: "corrupt",
          principalId: "principal-corrupt",
          linkedAtMs: h.clock.wallMs(),
        },
        signal,
      );
      h.db.run(
        "UPDATE event_record SET body = '{corrupt' WHERE family = 'chat-link' AND binding = 'principal-corrupt'",
      );
      const foundCorrupt = await h.linkStore.findLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_CORRUPT",
        },
        signal,
      );
      expect(foundCorrupt.ok).toBe(false);
      if (!foundCorrupt.ok) {
        expect(foundCorrupt.failure.code).toBe("store-unavailable");
      }
      const revokeCorrupt = await h.linkStore.revokeLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_CORRUPT",
          revokedAtMs: h.clock.wallMs() + 1,
        },
        signal,
      );
      expect(revokeCorrupt.ok).toBe(false);

      await h.journal.admit(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-corrupt-j",
          payloadDigest: "abc",
          nowMs: h.clock.wallMs(),
        },
        signal,
      );
      h.db.run(
        "UPDATE pending_delivery SET arguments = '{broken' WHERE occurrence = ?",
        ["trig-corrupt-j"],
      );
      const corruptJournal = await h.journal.admit(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-corrupt-j",
          payloadDigest: "abc",
          nowMs: h.clock.wallMs(),
        },
        signal,
      );
      expect(corruptJournal.ok).toBe(false);
      if (!corruptJournal.ok) {
        expect(corruptJournal.failure.code).toBe("store-unavailable");
      }
      expect(h.diagnostics.some((d) => d.code === "corrupt-journal")).toBe(
        true,
      );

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
      const bridgeDiags: Array<{ phase: string; code: string }> = [];
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: { ...CONFIG, actionDeadlineMs: 40, ackDeadlineMs: 40 },
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
        onDiagnostic: (e) => bridgeDiags.push(e),
      });
      const unacked = await bridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-closed",
          interactionId: "trig-closed",
        }),
        { ack: () => false },
      );
      expect(unacked.ok).toBe(false);
      if (!unacked.ok) expect(unacked.failure.acknowledged).toBe(false);
      expect(bridgeDiags.some((d) => d.phase === "ack")).toBe(true);

      const guestBlockedBridge = createSlackActionBridge({
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
        membershipVerifier: {
          verifyMember: () =>
            ok({
              userTeamId: CONFIG.teamId,
              isGuest: false,
              isRestricted: true,
              isUltraRestricted: false,
              isBot: false,
            }),
        },
      });
      const demoted = await guestBlockedBridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-demoted",
          interactionId: "trig-demoted",
        }),
        { ack: () => true },
      );
      expect(demoted.ok).toBe(false);
      if (!demoted.ok) expect(demoted.failure.code).toBe("unauthorized");

      let signalAborted = false;
      const hangingGrantBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: { ...CONFIG, actionDeadlineMs: 30, ackDeadlineMs: 30 },
        clock: h.clock,
        linkStore: h.linkStore,
        directory: {
          resolveGrant: (_input, sig) =>
            new Promise((resolve) => {
              sig.addEventListener(
                "abort",
                () => {
                  signalAborted = true;
                  resolve(
                    refuse("deadline-passed", "aborted by action deadline"),
                  );
                },
                { once: true },
              );
            }),
        },
        workRequests: h.workRequests,
        journal: h.journal,
      });
      const timedOut = await hangingGrantBridge.handleInteraction(
        baseEnvelope({
          envelopeId: "env-hang",
          interactionId: "trig-hang",
        }),
        { ack: () => true },
      );
      expect(signalAborted).toBe(true);
      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) expect(timedOut.failure.code).toBe("deadline-passed");
    } finally {
      h.close();
    }
  });

  test("fails closed when no live membership verifier is configured", async () => {
    const h = await setupHarness();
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
        new AbortController().signal,
      );
      const bridge = createSlackActionBridge({
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      } as never);
      const outcome = await bridge.handleInteraction(baseEnvelope(), {
        ack: () => true,
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.failure.code).toBe("unauthorized");
    } finally {
      h.close();
    }
  });

  test("a recorded request replaces the refusal of a concurrent redelivery, never the reverse", async () => {
    const h = await setupHarness();
    try {
      const signal = new AbortController().signal;
      const key = { workspaceId: "T1", interactionId: "I1" };
      const admission = { ...key, payloadDigest: "d1", nowMs: 1 };
      const receipt = {
        kind: "work-request",
        requestKind: "work.stop",
        idempotencyKey: "slack:T1:I1",
        receipt: {
          requestId: "request-1",
          requestRevision: 1,
          state: "recorded",
          recordedAtMs: 1,
        },
        attribution: {
          via: "chat",
          bridgeIdentity: "jig-chat-bridge",
          workspaceId: "T1",
          enterpriseId: null,
          chatUserId: "U1",
          forgeLogin: "alice",
          principalId: "principal-alice",
          interactionId: "I1",
        },
      } as const;
      const refused = {
        ...key,
        status: "refused",
        refusalCode: "unauthorized",
        refusalReason: "No grant.",
      } as const;
      for (const journal of [h.journal, createMemoryInteractionJournal()]) {
        await journal.admit(admission, signal);
        await journal.settle(refused, signal);
        await journal.settle({ ...key, status: "done", receipt }, signal);
        await journal.settle(refused, signal);
        const again = await journal.admit(admission, signal);
        expect(again).toMatchObject({
          ok: true,
          value: { kind: "existing", record: { status: "done", receipt } },
        });
      }
    } finally {
      h.close();
    }
  });

  test("fails closed on a settled journal row with an incomplete receipt", async () => {
    const h = await setupHarness();
    try {
      const signal = new AbortController().signal;
      const input = {
        workspaceId: CONFIG.teamId,
        interactionId: "trig-half",
        payloadDigest: "abc",
        nowMs: h.clock.wallMs(),
      };
      await h.journal.admit(input, signal);
      for (const receipt of [
        '{"status":"done"}',
        '{"status":"done","receipt":{"kind":"work-request"}}',
        '{"status":"refused"}',
        // Has requestId and attribution.principalId only — missing required receipt & attribution fields.
        JSON.stringify({
          status: "done",
          receipt: {
            kind: "work-request",
            requestKind: "work.hold",
            idempotencyKey: `slack:${CONFIG.teamId}:trig-half`,
            receipt: { requestId: "req-1" },
            attribution: { principalId: "principal-alice" },
          },
        }),
        // Decision-answer missing workId/decisionKey/option/recordedAtMs.
        JSON.stringify({
          status: "done",
          receipt: {
            kind: "decision-answer",
            idempotencyKey: `slack:${CONFIG.teamId}:trig-half`,
            receipt: { requestId: "dec-1" },
            attribution: {
              via: "chat",
              bridgeIdentity: "jig-chat-bridge",
              workspaceId: CONFIG.teamId,
              enterpriseId: CONFIG.enterpriseId,
              chatUserId: "U_ALICE",
              forgeLogin: "alice",
              principalId: "principal-alice",
              interactionId: "trig-half",
            },
          },
        }),
        // Unknown refusal code.
        JSON.stringify({
          status: "refused",
          refusalCode: "not-a-real-code",
          refusalReason: "bad",
        }),
      ]) {
        h.db.run(
          "UPDATE pending_delivery SET receipt = ? WHERE occurrence = ?",
          [receipt, "trig-half"],
        );
        const again = await h.journal.admit(input, signal);
        expect(again.ok, receipt).toBe(false);
      }
    } finally {
      h.close();
    }
  });
});
