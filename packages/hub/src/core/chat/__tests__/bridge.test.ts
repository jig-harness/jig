import { Database } from "bun:sqlite";
import { FULL_MEMBER } from "./full-member.ts";
import { describe, expect, test } from "bun:test";
import {
  createMemoryActorDirectory,
  createMemoryChatLinkStore,
  createMemoryInteractionJournal,
} from "../../../adapters/chat/memory-chat-links.ts";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../../adapters/chat/sqlite-chat-links.ts";
import { createSqliteViewerWorkStore } from "../../../adapters/viewer/sqlite-work-store.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryEntry,
  type RecoveryFence,
  type RecoveryLogPort,
} from "../../../recovery-log/port.ts";
import { digestBytes } from "../../../recovery-log/integrity.ts";
import { migrateHub } from "../../../storage/schema.ts";
import { createScriptedClock } from "../../__tests__/scripted-clock.ts";
import { refuse, succeed, type LiveViewerGrant } from "../../viewer/ports.ts";
import {
  createWorkRequests,
  type ScopedWork,
} from "../../viewer/work-requests.ts";
import { createSlackActionBridge } from "../bridge.ts";
import type {
  BridgeDecisionPort,
  BridgeFailureCode,
  SlackBridgeConfig,
  SlackInteractionEnvelope,
  SlackInteractionResponder,
} from "../bridge-types.ts";

const INSTANCE_ID = "hub-test-1";
const APP_ID = "A0123456789";
const TEAM_ID = "T0123456789";
const ENTERPRISE_ID = "E0123456789";

function createTestHubWork(nowMs: () => number) {
  const db = new Database(":memory:");
  migrateHub(db);
  db.run("INSERT INTO instance_root VALUES (1, ?, 1, 'manifest-digest', 0)", [
    INSTANCE_ID,
  ]);
  db.run(
    "INSERT INTO partition_head VALUES ('directory', 'directory', 0, NULL, NULL), ('work', 'work', 0, NULL, NULL)",
  );
  const fence: RecoveryFence = {
    instanceId: INSTANCE_ID,
    coordinatorFenceToken: 1,
    recoveryEpoch: 1,
  };
  const entries: RecoveryEntry[] = [];
  let seq = 0;
  let lastDigest = EMPTY_RECOVERY_CHECKPOINT.digest;
  const recovery: RecoveryLogPort = {
    async append(input) {
      if (
        input.expectedPrevSeq !== seq ||
        input.expectedPrevDigest !== lastDigest
      ) {
        return { ok: false, code: "checkpoint-mismatch" };
      }
      seq += 1;
      const digest = digestBytes(
        new TextEncoder().encode(
          `${lastDigest}:${seq}:${input.opId}:${input.payloadDigest}`,
        ),
      );
      lastDigest = digest;
      entries.push({ ...input, seq, digest });
      return { ok: true, value: { seq, digest } };
    },
    async readTail() {
      return {
        ok: true,
        value: { entries: [], head: { seq, digest: lastDigest } },
      };
    },
  };

  const works = new Map<string, ScopedWork>([
    [
      "work-42",
      {
        repoId: "sample/widgets",
        evidenceRevision: 7,
        activeAttempt: 2,
        held: false,
        humanStopped: false,
        remainingRetries: 3,
      },
    ],
    [
      "work-other-repo",
      {
        repoId: "sample/secret-repo",
        evidenceRevision: 3,
        activeAttempt: 1,
        held: false,
        humanStopped: false,
        remainingRetries: 2,
      },
    ],
  ]);

  const applied: string[] = [];
  const workStore = createSqliteViewerWorkStore({
    database: db,
    recovery,
    fence: () => fence,
    nowMs,
    withWriters: async (_signal, task) => task(),
    verifyAccess: () => succeed(undefined),
    readWork(workId) {
      const found = works.get(workId);
      return found ? succeed(found) : refuse("not-found", "Unknown work.");
    },
    applyControl(decision) {
      applied.push(decision.receipt.requestId);
    },
    pause: () => undefined,
  });

  const workRequests = createWorkRequests(workStore, nowMs);
  return { db, entries, works, applied, workRequests };
}

function baseConfig(
  overrides: Partial<SlackBridgeConfig> = {},
): SlackBridgeConfig {
  return {
    instanceId: INSTANCE_ID,
    appId: APP_ID,
    teamId: TEAM_ID,
    enterpriseId: ENTERPRISE_ID,
    bridgeIdentity: "jig-chat-bridge",
    ...overrides,
  };
}

function sampleGrant(
  overrides: Partial<LiveViewerGrant> = {},
): LiveViewerGrant {
  return {
    principalId: "github:1001",
    principalKind: "human",
    grantRevision: 4,
    expiresAtMs: 1_900_000_000_000,
    scopeDigest: `sha256:${"b".repeat(64)}`,
    repositories: ["sample/widgets"],
    capabilities: ["work.read", "work.operate"],
    fleetScope: "none",
    ...overrides,
  };
}

function sampleEnvelope(
  overrides: Partial<SlackInteractionEnvelope> = {},
): SlackInteractionEnvelope {
  return {
    envelopeId: "env-1",
    interactionId: "trig-100",
    appId: APP_ID,
    teamId: TEAM_ID,
    enterpriseId: ENTERPRISE_ID,
    channelId: "C0123456789",
    actor: {
      chatUserId: "U0123456789",
      userTeamId: TEAM_ID,
    },
    action: {
      kind: "work.hold",
      repoId: "sample/widgets",
      workId: "work-42",
      expectedEvidenceRevision: 7,
      reason: "Waiting for release freeze",
    },
    ...overrides,
  };
}

describe("OP-EXT-02 Slack Socket Mode action bridge", () => {
  test("turns one verified click into one checked Hub request and keeps redeliveries to the same receipt", async () => {
    const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
    const hub = createTestHubWork(() => clock.wallMs());
    try {
      const linkStore = createSqliteChatLinkStore(hub.db);
      const journal = createSqliteInteractionJournal(hub.db);
      const directory = createMemoryActorDirectory([sampleGrant()]);
      const acks: string[] = [];
      const replies: Array<{
        ok: boolean;
        code: BridgeFailureCode | undefined;
        requestId: string | undefined;
      }> = [];
      const responder: SlackInteractionResponder = {
        ack(envelopeId) {
          acks.push(envelopeId);
        },
        replyPrivate(reply) {
          replies.push({
            ok: reply.ok,
            code: reply.code,
            requestId: reply.requestId,
          });
        },
      };

      const linked = await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U0123456789",
          forgeLogin: "alice",
          principalId: "github:1001",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      expect(linked.ok).toBe(true);

      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: baseConfig(),
        clock,
        linkStore,
        directory,
        workRequests: hub.workRequests,
        journal,
      });

      const first = await bridge.handleInteraction(sampleEnvelope(), responder);
      expect(first.ok).toBe(true);
      if (!first.ok) return;
      expect(first.value.acknowledged).toBe(true);
      expect(first.value.result.kind).toBe("work-request");
      if (first.value.result.kind !== "work-request") return;
      expect(first.value.result.idempotencyKey).toBe(
        `slack:${TEAM_ID}:trig-100`,
      );
      expect(first.value.result.attribution).toEqual({
        via: "chat",
        bridgeIdentity: "jig-chat-bridge",
        workspaceId: TEAM_ID,
        enterpriseId: ENTERPRISE_ID,
        chatUserId: "U0123456789",
        forgeLogin: "alice",
        principalId: "github:1001",
        interactionId: "trig-100",
      });
      expect(hub.entries).toHaveLength(1);
      expect(hub.applied).toHaveLength(1);

      // Redelivery with a new Socket Mode envelopeId but same interactionId yields the EXACT same receipt
      const redelivery = await bridge.handleInteraction(
        sampleEnvelope({ envelopeId: "env-2" }),
        responder,
      );
      expect(redelivery.ok).toBe(true);
      if (!redelivery.ok) return;
      expect(redelivery.value.result).toEqual(first.value.result);
      expect(hub.entries).toHaveLength(1);
      expect(hub.applied).toHaveLength(1);
      expect(acks).toEqual(["env-1", "env-2"]);
      expect(replies).toHaveLength(2);
      expect(replies.every((r) => r.ok)).toBe(true);

      // Different payload under the same interactionId is refused as key-reused
      const tampered = await bridge.handleInteraction(
        sampleEnvelope({
          envelopeId: "env-3",
          action: {
            kind: "work.hold",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
            reason: "Tampered reason",
          },
        }),
        responder,
      );
      expect(tampered.ok).toBe(false);
      if (!tampered.ok) expect(tampered.failure.code).toBe("key-reused");
      expect(hub.entries).toHaveLength(1);
    } finally {
      hub.db.close();
    }
  });

  test("rejects unlinked actors, revoked links, wrong workspace/app/enterprise, guests, and wrong scopes", async () => {
    const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
    const hub = createTestHubWork(() => clock.wallMs());
    try {
      const linkStore = createMemoryChatLinkStore();
      const journal = createMemoryInteractionJournal();
      const directory = createMemoryActorDirectory([
        sampleGrant(),
        sampleGrant({
          principalId: "github:readonly",
          capabilities: ["work.read"],
        }),
        sampleGrant({
          principalId: "service:bot",
          principalKind: "service",
        }),
        sampleGrant({
          principalId: "github:expired",
          expiresAtMs: clock.wallMs() - 1,
        }),
      ]);
      const responder: SlackInteractionResponder = { ack: () => undefined };

      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_LINKED",
          forgeLogin: "alice",
          principalId: "github:1001",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_READONLY",
          forgeLogin: "bob",
          principalId: "github:readonly",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_SERVICE",
          forgeLogin: "svc",
          principalId: "service:bot",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_EXPIRED",
          forgeLogin: "carol",
          principalId: "github:expired",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );

      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: baseConfig(),
        clock,
        linkStore,
        directory,
        workRequests: hub.workRequests,
        journal,
      });

      const cases: Array<{
        name: string;
        envelope: SlackInteractionEnvelope;
        code: BridgeFailureCode;
      }> = [
        {
          name: "unlinked actor",
          envelope: sampleEnvelope({
            interactionId: "trig-unlinked",
            actor: { chatUserId: "U_UNKNOWN", userTeamId: TEAM_ID },
          }),
          code: "unauthorized",
        },
        {
          name: "wrong appId",
          envelope: sampleEnvelope({
            interactionId: "trig-app",
            appId: "A_WRONG",
            actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
          }),
          code: "unauthorized",
        },
        {
          name: "wrong teamId",
          envelope: sampleEnvelope({
            interactionId: "trig-team",
            teamId: "T_WRONG",
            actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
          }),
          code: "unauthorized",
        },
        {
          name: "wrong enterpriseId",
          envelope: sampleEnvelope({
            interactionId: "trig-ent",
            enterpriseId: "E_OTHER",
            actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
          }),
          code: "unauthorized",
        },
        {
          name: "guest user",
          envelope: sampleEnvelope({
            interactionId: "trig-guest",
            actor: {
              chatUserId: "U_LINKED",
              userTeamId: TEAM_ID,
              isGuest: true,
            },
          }),
          code: "unauthorized",
        },
        {
          name: "shared-channel external user",
          envelope: sampleEnvelope({
            interactionId: "trig-ext",
            actor: { chatUserId: "U_LINKED", userTeamId: "T_EXTERNAL" },
          }),
          code: "unauthorized",
        },
        {
          name: "wrong repository scope",
          envelope: sampleEnvelope({
            interactionId: "trig-repo",
            actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
            action: {
              kind: "work.hold",
              repoId: "sample/secret-repo",
              workId: "work-other-repo",
              expectedEvidenceRevision: 3,
              reason: "Hold secret repo",
            },
          }),
          code: "outside-scope",
        },
        {
          name: "missing work.operate capability",
          envelope: sampleEnvelope({
            interactionId: "trig-cap",
            actor: { chatUserId: "U_READONLY", userTeamId: TEAM_ID },
          }),
          code: "outside-scope",
        },
        {
          name: "service principal cannot invoke chat actions",
          envelope: sampleEnvelope({
            interactionId: "trig-svc",
            actor: { chatUserId: "U_SERVICE", userTeamId: TEAM_ID },
          }),
          code: "outside-scope",
        },
        {
          name: "expired grant",
          envelope: sampleEnvelope({
            interactionId: "trig-exp",
            actor: { chatUserId: "U_EXPIRED", userTeamId: TEAM_ID },
          }),
          code: "grant-stale",
        },
      ];

      for (const testCase of cases) {
        const result = await bridge.handleInteraction(
          testCase.envelope,
          responder,
        );
        expect(result.ok, testCase.name).toBe(false);
        if (!result.ok) {
          expect(result.failure.code, testCase.name).toBe(testCase.code);
        }
      }
      expect(hub.entries).toHaveLength(0);

      // Revoking a link immediately blocks subsequent actions and redeliveries
      const okResult = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-revoke-test",
          actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
        }),
        responder,
      );
      expect(okResult.ok).toBe(true);

      await linkStore.revokeLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_LINKED",
          revokedAtMs: clock.wallMs() + 100,
        },
        AbortSignal.timeout(5_000),
      );
      const afterRevoke = await bridge.handleInteraction(
        sampleEnvelope({
          envelopeId: "env-after-revoke",
          interactionId: "trig-revoke-test",
          actor: { chatUserId: "U_LINKED", userTeamId: TEAM_ID },
        }),
        responder,
      );
      expect(afterRevoke.ok).toBe(false);
      if (!afterRevoke.ok)
        expect(afterRevoke.failure.code).toBe("unauthorized");
    } finally {
      hub.db.close();
    }
  });

  test("enforces guarded confirmation, attested class refusal, and ADR-0022 decision deduplication", async () => {
    const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
    const hub = createTestHubWork(() => clock.wallMs());
    try {
      const linkStore = createMemoryChatLinkStore();
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U0123456789",
          forgeLogin: "alice",
          principalId: "github:1001",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      const decisionSubmissions: string[] = [];
      const decisions: BridgeDecisionPort = {
        submitAnswer(input) {
          decisionSubmissions.push(input.idempotencyKey);
          return succeed({
            requestId: "dec-req-1",
            workId: input.action.workId,
            decisionKey: input.action.decisionKey,
            option: input.action.option,
            recordedAtMs: clock.wallMs(),
          });
        },
      };
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: baseConfig(),
        clock,
        linkStore,
        directory: createMemoryActorDirectory([sampleGrant()]),
        workRequests: hub.workRequests,
        journal: createMemoryInteractionJournal(),
        decisions,
      });
      const responder: SlackInteractionResponder = { ack: () => undefined };

      // Attested class refused
      const attested = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-attested",
          action: {
            kind: "decision.answer",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
            decisionKey: "release-key",
            digest: "sha256:1234",
            occurrence: "occ-1",
            option: "ship",
            attested: true,
          },
        }),
        responder,
      );
      expect(attested.ok).toBe(false);
      if (!attested.ok) expect(attested.failure.code).toBe("outside-scope");

      // Unconfirmed guarded pick requires confirmation
      const guarded = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-guarded",
          action: {
            kind: "decision.answer",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
            decisionKey: "schema-change",
            digest: "sha256:1234",
            occurrence: "occ-2",
            option: "drop-column",
            guarded: true,
            confirmed: false,
          },
        }),
        responder,
      );
      expect(guarded.ok).toBe(false);
      if (!guarded.ok)
        expect(guarded.failure.code).toBe("confirmation-required");

      // Confirmed guarded pick succeeds once and deduplicates redeliveries
      const confirmedEnvelope = sampleEnvelope({
        interactionId: "trig-confirmed",
        action: {
          kind: "decision.answer",
          repoId: "sample/widgets",
          workId: "work-42",
          expectedEvidenceRevision: 7,
          decisionKey: "schema-change",
          digest: "sha256:1234",
          occurrence: "occ-2",
          option: "drop-column",
          guarded: true,
          confirmed: true,
        },
      });
      const first = await bridge.handleInteraction(
        confirmedEnvelope,
        responder,
      );
      expect(first.ok).toBe(true);
      const second = await bridge.handleInteraction(
        { ...confirmedEnvelope, envelopeId: "env-dup" },
        responder,
      );
      expect(second.ok).toBe(true);
      if (first.ok && second.ok) {
        expect(second.value.result).toEqual(first.value.result);
      }
      expect(decisionSubmissions).toHaveLength(1);
    } finally {
      hub.db.close();
    }
  });

  test("blocks cross-repo workId spoofing, actor-swapped interaction reuse, work preconditions, and unacknowledged admission failure", async () => {
    const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
    const hub = createTestHubWork(() => clock.wallMs());
    try {
      const linkStore = createSqliteChatLinkStore(hub.db);
      const journal = createSqliteInteractionJournal(hub.db);
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_ALICE",
          forgeLogin: "alice",
          principalId: "github:1001",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );
      await linkStore.upsertLink(
        {
          workspaceId: TEAM_ID,
          enterpriseId: ENTERPRISE_ID,
          chatUserId: "U_BOB",
          forgeLogin: "bob",
          principalId: "github:1002",
          linkedAtMs: clock.wallMs(),
        },
        AbortSignal.timeout(5_000),
      );

      const directory = createMemoryActorDirectory([
        sampleGrant({ principalId: "github:1001" }),
        sampleGrant({ principalId: "github:1002" }),
      ]);
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: baseConfig(),
        clock,
        linkStore,
        directory,
        workRequests: hub.workRequests,
        journal,
      });
      const acks: string[] = [];
      const responder: SlackInteractionResponder = {
        ack(id) {
          acks.push(id);
        },
      };

      // Cross-repo spoofing: Slack payload claims sample/widgets, but work-other-repo is in sample/secret-repo
      const spoofed = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-spoof",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.hold",
            repoId: "sample/widgets",
            workId: "work-other-repo",
            expectedEvidenceRevision: 3,
            reason: "Spoof attempt",
          },
        }),
        responder,
      );
      expect(spoofed.ok).toBe(false);
      if (!spoofed.ok) expect(spoofed.failure.code).toBe("not-found");

      // work.stop with scope "hub" is refused as outside-scope
      const hubStop = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-hub-stop",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.stop",
            repoId: "sample/widgets",
            workId: "work-42",
            scope: "hub" as "drive",
            reason: "Stop whole hub",
          },
        }),
        responder,
      );
      expect(hubStop.ok).toBe(false);
      if (!hubStop.ok) expect(hubStop.failure.code).toBe("outside-scope");

      // Stale revision refused
      const stale = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-stale",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.retry",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 6,
          },
        }),
        responder,
      );
      expect(stale.ok).toBe(false);
      if (!stale.ok) expect(stale.failure.code).toBe("stale-revision");

      // Valid work.retry, work.release, and work.stop(stage) each succeed once
      const retried = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-retry-1",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.retry",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
          },
        }),
        responder,
      );
      expect(retried.ok).toBe(true);

      // Different user trying to reuse trig-retry-1 is refused as key-reused
      const swappedActor = await bridge.handleInteraction(
        sampleEnvelope({
          envelopeId: "env-bob",
          interactionId: "trig-retry-1",
          actor: { chatUserId: "U_BOB", userTeamId: TEAM_ID },
          action: {
            kind: "work.retry",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
          },
        }),
        responder,
      );
      expect(swappedActor.ok).toBe(false);
      if (!swappedActor.ok)
        expect(swappedActor.failure.code).toBe("key-reused");

      const released = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-release-1",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.release",
            repoId: "sample/widgets",
            workId: "work-42",
            expectedEvidenceRevision: 7,
          },
        }),
        responder,
      );
      expect(released.ok).toBe(true);

      const stoppedStage = await bridge.handleInteraction(
        sampleEnvelope({
          interactionId: "trig-stop-stage-1",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
          action: {
            kind: "work.stop",
            repoId: "sample/widgets",
            workId: "work-42",
            scope: "stage",
            stage: "drive",
            reason: "Pause drive stage",
          },
        }),
        responder,
      );
      expect(stoppedStage.ok).toBe(true);
      expect(hub.entries).toHaveLength(3);

      // Admission failure leaves the interaction unacknowledged so Slack redelivers
      const failingBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: baseConfig(),
        clock,
        linkStore,
        directory,
        workRequests: hub.workRequests,
        journal: {
          admit: () => ({ ok: false, failure: { code: "store-unavailable" } }),
          settle: () => ({ ok: true, value: undefined }),
        },
      });
      const acksBefore = acks.length;
      const unadmitted = await failingBridge.handleInteraction(
        sampleEnvelope({
          envelopeId: "env-no-ack",
          interactionId: "trig-no-ack",
          actor: { chatUserId: "U_ALICE", userTeamId: TEAM_ID },
        }),
        responder,
      );
      expect(unadmitted.ok).toBe(false);
      if (!unadmitted.ok) {
        expect(unadmitted.failure.code).toBe("store-unavailable");
        expect(unadmitted.failure.acknowledged).toBe(false);
      }
      expect(acks).toHaveLength(acksBefore);
    } finally {
      hub.db.close();
    }
  });
});
