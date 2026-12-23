import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../../adapters/chat/sqlite-chat-links.ts";
import { refuse } from "../../viewer/ports.ts";
import { sha256 } from "../../viewer/authority.ts";
import { canonicalInteractionPayload } from "../bridge-validate.ts";
import { createSlackActionBridge } from "../bridge.ts";
import { CHAT_INTERACTION_RETENTION } from "../bridge-types.ts";
import { CHAT_LINK_RETENTION } from "../links.ts";
import {
  baseEnvelope,
  CONFIG,
  setupHarness,
} from "./bridge-hardening-fixture.ts";
import { FULL_MEMBER } from "./full-member.ts";

describe("OP-EXT-02 Slack bridge recovery, retention, and erasure", () => {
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

      // Verify pending row stores NO personal data or responseUrl in SQLite or immutable recovery payloads.
      const rawRow = h.db
        .query<{ arguments: string; receipt: string | null }, [string]>(
          "SELECT arguments, receipt FROM pending_delivery WHERE occurrence = ?",
        )
        .get("trig-crash-1");
      expect(rawRow?.receipt).toBeNull();
      expect(rawRow?.arguments).not.toContain("top-secret");
      expect(rawRow?.arguments).not.toContain("U_ALICE");
      expect(rawRow?.arguments).not.toContain("principal-alice");
      expect(JSON.parse(rawRow?.arguments ?? "{}").ackState).toBe("acked");

      const logDb = new Database(join(h.fx.dir, "anchor.sqlite"), {
        readonly: true,
      });
      try {
        const payloads = logDb
          .query<{ bytes: Uint8Array }, []>(
            "SELECT bytes FROM recovery_payload",
          )
          .all()
          .map((row) => new TextDecoder().decode(row.bytes))
          .filter((text) => text.includes('"pending_delivery"'))
          .join("\n");
        expect(payloads.length).toBeGreaterThan(0);
        expect(payloads).not.toContain("top-secret");
        expect(payloads).not.toContain("U_ALICE");
        expect(payloads).not.toContain("principal-alice");
        expect(payloads).not.toContain("pause for incident");
      } finally {
        logDb.close();
      }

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

      // Pending queue is now empty, settled row holds no input/PII, and prior input evidence is purged.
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
      expect(settledRow?.receipt).not.toContain("U_ALICE");
      expect(settledRow?.receipt).not.toContain("principal-alice");

      const postLogDb = new Database(join(h.fx.dir, "anchor.sqlite"), {
        readonly: true,
      });
      try {
        const evidenceRows = postLogDb
          .query<{ revision: number; bytes: Uint8Array }, []>(
            "SELECT revision, bytes FROM recovery_evidence WHERE object_id LIKE 'chat-action:%'",
          )
          .all()
          .map((r) => new TextDecoder().decode(r.bytes));
        expect(evidenceRows).toHaveLength(1);
        expect(evidenceRows[0]).not.toContain("pause for incident");
        const markers = postLogDb
          .query<{ object_id: string; through_rev: number }, []>(
            "SELECT object_id, through_rev FROM purge_marker",
          )
          .all();
        expect(
          markers.some((m) => m.object_id.startsWith("chat-action:")),
        ).toBe(true);
      } finally {
        postLogDb.close();
      }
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

      // Admit and acknowledge a newer pending row that must NOT be pruned by pruneSettled.
      await h.journal.admit(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-still-pending",
          payloadDigest: "digest-pending",
          nowMs: h.clock.wallMs(),
        },
        signal,
      );
      await h.journal.acknowledge(
        {
          workspaceId: CONFIG.teamId,
          interactionId: "trig-still-pending",
          acknowledgedAtMs: h.clock.wallMs(),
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

      // Verify erased/pruned interactions have zero remaining recovery_evidence rows.
      const logDb = new Database(join(h.fx.dir, "anchor.sqlite"), {
        readonly: true,
      });
      try {
        const remainingEvidence = logDb
          .query<{ count: number }, []>(
            "SELECT COUNT(*) AS count FROM recovery_evidence WHERE object_id LIKE 'chat-action:%'",
          )
          .get();
        expect(remainingEvidence?.count).toBe(0);
      } finally {
        logDb.close();
      }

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

  test("never executes unacknowledged admissions during crash recovery", async () => {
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
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      });
      const env = baseEnvelope({
        envelopeId: "env-unacked",
        interactionId: "trig-unacked",
      });
      const failedAck = await bridge.handleInteraction(env, {
        ack: () => false,
      });
      expect(failedAck.ok).toBe(false);
      if (!failedAck.ok) expect(failedAck.failure.acknowledged).toBe(false);

      const listed = await h.journal.listPending(
        { workspaceId: CONFIG.teamId },
        signal,
      );
      expect(listed).toEqual({ ok: true, value: [] });
      const recovered = await bridge.recoverPending();
      expect(recovered).toEqual({ ok: true, value: [] });
      expect(h.entries).toHaveLength(0);

      // Redelivery that succeeds in acknowledging executes once and settles.
      const retried = await bridge.handleInteraction(env, { ack: () => true });
      expect(retried.ok).toBe(true);
      expect(h.entries).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  test("erases pending and refused rows by either chatUserId or principalId across recovery storage", async () => {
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
      // 1. Pending row associated with principal-alice after a transient grant failure.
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
        baseEnvelope({
          interactionId: "trig-pending-principal",
          action: {
            kind: "work.hold",
            repoId: "sample/repo-a",
            workId: "work-1",
            expectedEvidenceRevision: 2,
            reason: "secret pending note",
          },
        }),
        { ack: () => true },
      );

      // 2. Refused row erased by principalId alone (e.g. out-of-scope repo).
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      });
      const refusedByScope = await bridge.handleInteraction(
        baseEnvelope({
          interactionId: "trig-refused-principal",
          action: {
            kind: "work.hold",
            repoId: "sample/forbidden",
            workId: "work-1",
            expectedEvidenceRevision: 2,
            reason: "secret refused note",
          },
        }),
        { ack: () => true },
      );
      expect(refusedByScope.ok).toBe(false);

      // Erasing by principalId removes BOTH the pending row and the refused row.
      const erasedByPrincipal = await h.journal.eraseSubject(
        { workspaceId: CONFIG.teamId, principalId: "principal-alice" },
        signal,
      );
      expect(erasedByPrincipal).toEqual({ ok: true, value: 2 });

      // 3. Refused row for an unlinked user erased by chatUserId.
      const refusedUnlinked = await bridge.handleInteraction(
        baseEnvelope({
          interactionId: "trig-refused-user",
          actor: { chatUserId: "U_UNLINKED", userTeamId: CONFIG.teamId },
        }),
        { ack: () => true },
      );
      expect(refusedUnlinked.ok).toBe(false);
      const erasedByUser = await h.journal.eraseSubject(
        { workspaceId: CONFIG.teamId, chatUserId: "U_UNLINKED" },
        signal,
      );
      expect(erasedByUser).toEqual({ ok: true, value: 1 });

      // Neither recovery_evidence nor recovery_payload retains the erased text or identifiers.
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
        const allPayloads = logDb
          .query<{ bytes: Uint8Array }, []>(
            "SELECT bytes FROM recovery_payload",
          )
          .all()
          .map((r) => new TextDecoder().decode(r.bytes))
          .join("\n");
        expect(allPayloads).not.toContain("secret pending note");
        expect(allPayloads).not.toContain("secret refused note");
        expect(allPayloads).not.toContain("U_UNLINKED");
      } finally {
        logDb.close();
      }
    } finally {
      h.close();
    }
  });

  test("advances past a full page of transiently failing pending entries using retry backoff and cursor pagination", async () => {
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
      for (let i = 0; i < 101; i += 1) {
        const id = `trig-page-${String(i).padStart(3, "0")}`;
        const env = baseEnvelope({
          envelopeId: `env-${i}`,
          interactionId: id,
        });
        await h.journal.admit(
          {
            workspaceId: CONFIG.teamId,
            interactionId: id,
            payloadDigest: await sha256(canonicalInteractionPayload(env)),
            nowMs: h.clock.wallMs(),
            input: {
              envelopeId: env.envelopeId,
              interactionId: env.interactionId,
              appId: env.appId,
              teamId: env.teamId,
              enterpriseId: env.enterpriseId,
              actor: env.actor,
              action: env.action,
            },
          },
          signal,
        );
        await h.journal.acknowledge(
          {
            workspaceId: CONFIG.teamId,
            interactionId: id,
            acknowledgedAtMs: h.clock.wallMs() + i,
          },
          signal,
        );
      }

      // Fail the first 100 deterministically with hub-busy; #101 must still execute in the same pass.
      let calls = 0;
      const pagedBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: {
          resolveGrant: (input, s) => {
            calls += 1;
            if (calls <= 100) return refuse("hub-busy", "temporary");
            return h.directory.resolveGrant(input, s);
          },
        },
        workRequests: h.workRequests,
        journal: h.journal,
      });
      await h.clock.advance(200);
      const recovered = await pagedBridge.recoverPending();
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.value).toHaveLength(101);
      expect(recovered.value[100]?.interactionId).toBe("trig-page-100");
      expect(recovered.value[100]?.outcome.ok).toBe(true);
      expect(h.entries).toHaveLength(1);

      // The 100 transient failures are deferred into the future so an immediate re-scan skips them.
      const immediate = await h.journal.listPending(
        { workspaceId: CONFIG.teamId, dueBeforeMs: h.clock.wallMs() },
        signal,
      );
      expect(immediate).toEqual({ ok: true, value: [] });
      // Once the backoff elapses, they become eligible for retry again.
      const later = await h.journal.listPending(
        { workspaceId: CONFIG.teamId, dueBeforeMs: h.clock.wallMs() + 1_000 },
        signal,
      );
      expect(later.ok && later.value.length).toBe(100);
    } finally {
      h.close();
    }
  });

  test("preserves a new principal's active chat link when erasing a former principal's historical binding", async () => {
    const h = await setupHarness();
    const signal = new AbortController().signal;
    try {
      const sharedKey = {
        workspaceId: CONFIG.teamId,
        enterpriseId: CONFIG.enterpriseId,
        chatUserId: "U_SHARED",
      };
      await h.linkStore.upsertLink(
        {
          ...sharedKey,
          forgeLogin: "alice",
          principalId: "principal-alice",
          linkedAtMs: h.clock.wallMs(),
        },
        signal,
      );
      // Backup taken while alice held rev 1.
      const backupAtAlice = join(h.fx.dir, "backup-alice.sqlite");
      h.db.query("VACUUM INTO ?").run(backupAtAlice);

      // Reassign U_SHARED to bob at rev 2.
      await h.linkStore.upsertLink(
        {
          ...sharedKey,
          forgeLogin: "bob",
          principalId: "principal-bob",
          linkedAtMs: h.clock.wallMs() + 100,
        },
        signal,
      );
      const backupAtBob = join(h.fx.dir, "backup-bob.sqlite");
      h.db.query("VACUUM INTO ?").run(backupAtBob);

      // Erase former principal alice: must remove rev 1 without deleting bob's active rev 2.
      const erased = await h.linkStore.erasePrincipal(
        "principal-alice",
        signal,
      );
      expect(erased).toEqual({ ok: true, value: 1 });
      const activeAfter = await h.linkStore.findLink(sharedKey, signal);
      expect(activeAfter.ok && activeAfter.value?.principalId).toBe(
        "principal-bob",
      );
      // Second erase is an idempotent no-op.
      expect(
        await h.linkStore.erasePrincipal("principal-alice", signal),
      ).toEqual({ ok: true, value: 0 });

      // Restoring backup taken at rev 1 replays the recovery log: alice's rev 1 stays erased/purged, bob's active rev 2 stands.
      const restoredAliceStorage = await h.fx.reopen("restore", backupAtAlice);
      const restoredAlice = createSqliteChatLinkStore(restoredAliceStorage);
      const afterRestoreAtAlice = await restoredAlice.findLink(
        sharedKey,
        signal,
      );
      expect(
        afterRestoreAtAlice.ok && afterRestoreAtAlice.value?.principalId,
      ).toBe("principal-bob");
      const restoredAliceDb = new Database(backupAtAlice, { readonly: true });
      try {
        const aliceRows = restoredAliceDb
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM event_record WHERE family = 'chat-link' AND binding = ?",
          )
          .get("principal-alice");
        expect(aliceRows?.count).toBe(0);
        const purge = restoredAliceDb
          .query<{ through_rev: number }, []>(
            "SELECT through_rev FROM applied_purge WHERE object_id LIKE 'chat-link:%'",
          )
          .get();
        expect(purge?.through_rev).toBe(1);
      } finally {
        restoredAliceDb.close();
      }

      // Restoring backup taken at rev 2 keeps bob's active link intact.
      const restoredBob = createSqliteChatLinkStore(
        await h.fx.reopen("restore", backupAtBob),
      );
      const bobAfterRestore = await restoredBob.findLink(sharedKey, signal);
      expect(bobAfterRestore.ok && bobAfterRestore.value?.principalId).toBe(
        "principal-bob",
      );
    } finally {
      h.close();
    }
  });

  test("pruneExpired removes only settled rows past the configured retention window", async () => {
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
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: { ...CONFIG, settledRetentionMs: 1_000 },
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: h.journal,
      });
      expect(
        (
          await bridge.handleInteraction(
            baseEnvelope({ interactionId: "trig-old" }),
            { ack: () => true },
          )
        ).ok,
      ).toBe(true);
      await h.clock.advance(500);
      expect(await bridge.pruneExpired()).toEqual({ ok: true, value: 0 });
      await h.clock.advance(600);
      expect(await bridge.pruneExpired()).toEqual({ ok: true, value: 1 });
    } finally {
      h.close();
    }
  });
});
