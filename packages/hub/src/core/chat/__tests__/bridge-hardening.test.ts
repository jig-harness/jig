import { FULL_MEMBER } from "./full-member.ts";
import { describe, expect, test } from "bun:test";
import { openRecoveredChatFixture } from "../../../adapters/chat/__tests__/recovered-chat-fixture.ts";
import {
  createMemoryActorDirectory,
  createMemoryInteractionJournal,
} from "../../../adapters/chat/memory-chat-links.ts";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../../adapters/chat/sqlite-chat-links.ts";
import { createScriptedClock } from "../../__tests__/scripted-clock.ts";
import { ok } from "../../outcome.ts";
import { type LiveViewerGrant, refuse } from "../../viewer/ports.ts";
import {
  createWorkRequests,
  type ScopedWork,
} from "../../viewer/work-requests.ts";
import { createScriptedWorkStore } from "./scripted-work-store.ts";
import { createSlackActionBridge } from "../bridge.ts";
import {
  CHAT_INTERACTION_RETENTION,
  type SlackBridgeConfig,
  type SlackInteractionEnvelope,
  type SlackInteractionResponder,
} from "../bridge-types.ts";
import { CHAT_LINK_RETENTION } from "../links.ts";

const CONFIG: SlackBridgeConfig = {
  instanceId: "hub-hardening-1",
  appId: "A0123456789",
  teamId: "T0123456789",
  enterpriseId: "E0123456789",
  bridgeIdentity: "jig-chat-bridge",
};

async function setupHarness() {
  const fx = await openRecoveredChatFixture(CONFIG.instanceId);
  const clock = createScriptedClock({ wallMs: 1_700_000_000_000 });
  const works = new Map<string, ScopedWork>([
    [
      "work-1",
      {
        repoId: "sample/repo-a",
        evidenceRevision: 2,
        activeAttempt: 1,
        newestAttempt: 1,
        holds: [],
        held: false,
        humanStopped: false,
      },
    ],
    [
      "work-2",
      {
        repoId: "sample/repo-b",
        evidenceRevision: 2,
        activeAttempt: 1,
        newestAttempt: 1,
        holds: [],
        held: false,
        humanStopped: false,
      },
    ],
  ]);
  const diagnostics: Array<{ phase: string; code: string }> = [];
  const linkStore = createSqliteChatLinkStore(fx.storage, {
    onDiagnostic: (e) => diagnostics.push(e),
  });
  const journal = createSqliteInteractionJournal(fx.storage, {
    onDiagnostic: (e) => diagnostics.push(e),
  });
  const grant: LiveViewerGrant = {
    principalId: "principal-alice",
    principalKind: "human",
    grantRevision: 1,
    expiresAtMs: clock.wallMs() + 60_000,
    scopeDigest: `sha256:${"a".repeat(64)}`,
    repositories: ["sample/repo-a", "sample/repo-b"],
    capabilities: ["work.read", "work.operate"],
    fleetScope: "none",
  };
  const directory = createMemoryActorDirectory([grant]);
  const { store, entries } = createScriptedWorkStore(works, () =>
    clock.wallMs(),
  );
  const workRequests = createWorkRequests(store);
  return {
    fx,
    db: fx.db,
    clock,
    works,
    entries,
    diagnostics,
    linkStore,
    journal,
    directory,
    workRequests,
    close: () => fx.close(),
  };
}

function baseEnvelope(
  overrides: Partial<SlackInteractionEnvelope> = {},
): SlackInteractionEnvelope {
  return {
    envelopeId: "env-h-1",
    interactionId: "trig-h-1",
    appId: CONFIG.appId,
    teamId: CONFIG.teamId,
    enterpriseId: CONFIG.enterpriseId,
    responseUrl: "https://hooks.slack.com/actions/T0123456789/1/secret",
    actor: { chatUserId: "U_ALICE", userTeamId: CONFIG.teamId },
    action: {
      kind: "work.retry",
      repoId: "sample/repo-a",
      workId: "work-1",
      expectedEvidenceRevision: 2,
      attempt: 1,
    },
    ...overrides,
  };
}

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

  test("recovers acknowledged pending interactions after a crash without duplicating requests or persisting responseUrl", async () => {
    const h = await setupHarness();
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

      // Simulate crash right after ack (before workRequests.record runs) via a transient failure
      // that leaves the admitted row pending in SQLite.
      const crashingBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: {
          resolveGrant: () => refuse("hub-busy", "Process crashed after ack"),
        },
        workRequests: h.workRequests,
        journal: h.journal,
      });
      const env = baseEnvelope({
        envelopeId: "env-crash-1",
        interactionId: "trig-crash-1",
        responseUrl: "https://hooks.slack.com/actions/T0123456789/1/top-secret",
      });
      const interrupted = await crashingBridge.handleInteraction(env, {
        ack: () => true,
      });
      expect(interrupted.ok).toBe(false);
      if (!interrupted.ok) {
        expect(interrupted.failure.acknowledged).toBe(true);
        expect(interrupted.failure.code).toBe("hub-busy");
      }
      expect(h.entries).toHaveLength(0);

      // Verify pending row persists validated action/actor input and NEVER persists responseUrl.
      const rawRow = h.db
        .query<{ arguments: string; receipt: string | null }, [string]>(
          "SELECT arguments, receipt FROM pending_delivery WHERE occurrence = ?",
        )
        .get("trig-crash-1");
      expect(rawRow?.receipt).toBeNull();
      expect(rawRow?.arguments).not.toContain("top-secret");
      expect(rawRow?.arguments).toContain("U_ALICE");

      const pendingBefore = await h.journal.listPending(
        { workspaceId: CONFIG.teamId },
        signal,
      );
      expect(pendingBefore.ok && pendingBefore.value.length).toBe(1);

      // Restart with a fresh recovered storage and bridge instance; recoverPending executes it once.
      const reopened = await h.fx.reopen();
      const recoveredBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: createSqliteChatLinkStore(reopened),
        directory: h.directory,
        workRequests: h.workRequests,
        journal: createSqliteInteractionJournal(reopened),
      });
      const recovered = await recoveredBridge.recoverPending();
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.value).toHaveLength(1);
      expect(recovered.value[0]?.interactionId).toBe("trig-crash-1");
      expect(recovered.value[0]?.outcome.ok).toBe(true);
      expect(h.entries).toHaveLength(1);
      expect(h.entries[0]?.attribution?.interactionId).toBe("trig-crash-1");

      // Pending queue is now empty and settled row has cleared persisted input.
      const pendingAfter = await createSqliteInteractionJournal(
        reopened,
      ).listPending({ workspaceId: CONFIG.teamId }, signal);
      expect(pendingAfter.ok && pendingAfter.value.length).toBe(0);
      const settledRow = h.db
        .query<{ arguments: string; receipt: string | null }, [string]>(
          "SELECT arguments, receipt FROM pending_delivery WHERE occurrence = ?",
        )
        .get("trig-crash-1");
      expect(settledRow?.receipt).not.toBeNull();
      expect(JSON.parse(settledRow?.arguments ?? "{}").input).toBeUndefined();
    } finally {
      h.close();
    }
  });

  test("declares retention classifications and executes link and journal erasure and pruning", async () => {
    expect(CHAT_LINK_RETENTION.containsPersonalData).toBe(true);
    expect(CHAT_LINK_RETENTION.retentionPolicy).toBe("until-erasure");
    expect(CHAT_INTERACTION_RETENTION.containsPersonalData).toBe(true);
    expect(
      CHAT_INTERACTION_RETENTION.defaultSettledRetentionMs,
    ).toBeGreaterThan(0);

    const h = await setupHarness();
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
      await h.linkStore.upsertLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_BOB",
          forgeLogin: "bob",
          principalId: "principal-bob",
          linkedAtMs: h.clock.wallMs(),
        },
        signal,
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
      expect(
        (
          await bridge.handleInteraction(
            baseEnvelope({ interactionId: "trig-old-settled" }),
            { ack: () => true },
          )
        ).ok,
      ).toBe(true);

      // Admit a newer pending row that must NOT be pruned by pruneSettled.
      await h.journal.admit(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-still-pending",
          payloadDigest: "digest-pending",
          nowMs: h.clock.wallMs(),
        },
        signal,
      );

      // Erase subject removes settled rows referencing principal-alice, leaves unrelated pending row.
      const erasedRows = await h.journal.eraseSubject(
        { workspaceId: CONFIG.teamId, principalId: "principal-alice" },
        signal,
      );
      expect(erasedRows).toEqual({ ok: true, value: 1 });
      const pendingStill = await h.journal.listPending(
        { workspaceId: CONFIG.teamId },
        signal,
      );
      expect(pendingStill.ok && pendingStill.value.length).toBe(1);

      // Re-run and prune settled rows older than cutoff while leaving pending intact.
      expect(
        (
          await bridge.handleInteraction(
            baseEnvelope({ interactionId: "trig-prune-me" }),
            { ack: () => true },
          )
        ).ok,
      ).toBe(true);
      const pruned = await h.journal.pruneSettled(
        { workspaceId: CONFIG.teamId, settledBeforeMs: h.clock.wallMs() },
        signal,
      );
      expect(pruned).toEqual({ ok: true, value: 1 });
      const pendingAfterPrune = await h.journal.listPending(
        { workspaceId: CONFIG.teamId },
        signal,
      );
      expect(pendingAfterPrune.ok && pendingAfterPrune.value.length).toBe(1);

      // Erase principal removes all chat-link rows for principal-alice, leaving bob intact.
      const erasedLinks = await h.linkStore.erasePrincipal(
        "principal-alice",
        signal,
      );
      expect(erasedLinks).toEqual({ ok: true, value: 1 });
      const aliceAfter = await h.linkStore.findLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_ALICE",
        },
        signal,
      );
      expect(aliceAfter).toEqual({ ok: true, value: undefined });
      const bobAfter = await h.linkStore.findLink(
        {
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_BOB",
        },
        signal,
      );
      expect(bobAfter.ok && bobAfter.value?.forgeLogin).toBe("bob");
    } finally {
      h.close();
    }
  });
});
