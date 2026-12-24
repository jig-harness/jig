import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../../../adapters/chat/sqlite-chat-links.ts";
import { refuse } from "../../viewer/ports.ts";
import { failed, ok } from "../../outcome.ts";
import { sha256 } from "../../viewer/authority.ts";
import { UNCONFIRMED_ACK_REFUSAL_MS } from "../../../storage/chat-journal.ts";
import { createSlackActionBridge } from "../bridge.ts";
import type { ChatInteractionJournal } from "../bridge-types.ts";
import { chatLinkEntity } from "../links.ts";
import { canonicalInteractionPayload } from "../bridge-validate.ts";
import {
  baseEnvelope,
  CONFIG,
  setupHarness,
} from "./bridge-hardening-fixture.ts";
import { FULL_MEMBER } from "./full-member.ts";

function allPayloadsText(anchorPath: string): string {
  const logDb = new Database(anchorPath, { readonly: true });
  try {
    return logDb
      .query<{ bytes: Uint8Array }, []>("SELECT bytes FROM recovery_payload")
      .all()
      .map((r) => new TextDecoder().decode(r.bytes))
      .join("\n");
  } finally {
    logDb.close();
  }
}

function allEvidenceText(anchorPath: string): string {
  const logDb = new Database(anchorPath, { readonly: true });
  try {
    return logDb
      .query<{ bytes: Uint8Array }, []>("SELECT bytes FROM recovery_evidence")
      .all()
      .map((r) => new TextDecoder().decode(r.bytes))
      .join("\n");
  } finally {
    logDb.close();
  }
}

const legacyLink = {
  workspaceId: CONFIG.teamId,
  enterpriseId: CONFIG.enterpriseId,
  chatUserId: "U_LEGACY_LINK",
  forgeLogin: "legacy-member",
  principalId: "principal-legacy-member",
  linkedAtMs: 1_700_000_000_000,
  revokedAtMs: null,
};

function seedLegacyLink(db: Database): void {
  db.run(
    "INSERT INTO event_record (p, family, entity, revision, binding, occurred_ms, body) VALUES ('directory', 'chat-link', ?, 1, ?, ?, ?)",
    [
      chatLinkEntity(legacyLink),
      legacyLink.principalId,
      legacyLink.linkedAtMs,
      JSON.stringify(legacyLink),
    ],
  );
}

describe("OP-EXT-02 upgrade compatibility, ack recovery window, and chat-link erasure", () => {
  test("replays, prunes, and erases legacy Slack records without copying private data into the log", async () => {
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

      const destination = `slack-action:${CONFIG.teamId}`;
      const refusedEnv = baseEnvelope({ interactionId: "trig-legacy-refused" });
      const refusedDigest = await sha256(
        canonicalInteractionPayload(refusedEnv),
      );
      h.db.run(
        "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES ('work', ?, ?, ?, ?, NULL, ?, ?)",
        [
          `${destination}:trig-legacy-refused`,
          "trig-legacy-refused",
          destination,
          h.clock.wallMs(),
          JSON.stringify({
            payloadDigest: refusedDigest,
            admittedAtMs: h.clock.wallMs(),
          }),
          JSON.stringify({
            status: "refused",
            refusalCode: "outside-scope",
            refusalReason: "Legacy refusal kept on row.",
          }),
        ],
      );

      const doneEnv = baseEnvelope({ interactionId: "trig-legacy-done" });
      const doneDigest = await sha256(canonicalInteractionPayload(doneEnv));
      const doneReceipt = {
        kind: "work-request" as const,
        requestKind: "work.hold" as const,
        idempotencyKey: `slack:${CONFIG.teamId}:trig-legacy-done`,
        receipt: {
          requestId: "req-legacy-1",
          requestRevision: 1,
          state: "recorded" as const,
          recordedAtMs: h.clock.wallMs(),
        },
        attribution: {
          via: "chat" as const,
          bridgeIdentity: CONFIG.bridgeIdentity,
          workspaceId: CONFIG.teamId,
          enterpriseId: CONFIG.enterpriseId,
          chatUserId: "U_ALICE",
          forgeLogin: "alice",
          principalId: "principal-alice",
          interactionId: "trig-legacy-done",
        },
      };
      h.db.run(
        "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES ('work', ?, ?, ?, ?, NULL, ?, ?)",
        [
          `${destination}:trig-legacy-done`,
          "trig-legacy-done",
          destination,
          h.clock.wallMs(),
          JSON.stringify({
            payloadDigest: doneDigest,
            admittedAtMs: h.clock.wallMs(),
          }),
          JSON.stringify({ status: "done", receipt: doneReceipt }),
        ],
      );

      seedLegacyLink(h.db);
      const backup = join(h.fx.dir, "backup-legacy.sqlite");
      h.db.query("VACUUM INTO ?").run(backup);

      const reopened = await h.fx.reopen();
      const links = createSqliteChatLinkStore(reopened);
      const journal = createSqliteInteractionJournal(reopened);
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: createSqliteChatLinkStore(reopened),
        directory: h.directory,
        workRequests: h.workRequests,
        journal,
      });

      const replayedRefusal = await bridge.handleInteraction(refusedEnv, {
        ack: () => true,
      });
      expect(replayedRefusal.ok).toBe(false);
      if (!replayedRefusal.ok) {
        expect(replayedRefusal.failure.code).toBe("outside-scope");
        expect(replayedRefusal.failure.reason).toBe(
          "Legacy refusal kept on row.",
        );
      }

      const replayedDone = await bridge.handleInteraction(doneEnv, {
        ack: () => true,
      });
      expect(replayedDone).toEqual(
        ok({ acknowledged: true, result: doneReceipt }),
      );
      expect(h.entries).toHaveLength(0);

      // Rewriting the legacy receipt moves its payload to erasable evidence.
      expect(
        await journal.recordSubject(
          {
            workspaceId: CONFIG.teamId,
            interactionId: doneEnv.interactionId,
            subject: { principalId: "principal-alice" },
          },
          signal,
        ),
      ).toEqual(ok(undefined));
      const anchor = join(h.fx.dir, "anchor.sqlite");
      expect(allEvidenceText(anchor)).toContain("req-legacy-1");

      // Erasure removes the upgraded receipt and its evidence.
      expect(
        await journal.eraseSubject(
          { workspaceId: CONFIG.teamId, principalId: "principal-alice" },
          signal,
        ),
      ).toEqual({ ok: true, value: 1 });

      // Retention prunes the remaining legacy refused row.
      expect(
        await journal.pruneSettled(
          { workspaceId: CONFIG.teamId, settledBeforeMs: h.clock.wallMs() },
          signal,
        ),
      ).toEqual({ ok: true, value: 1 });

      expect(await links.findLink(legacyLink, signal)).toEqual(ok(legacyLink));
      expect(await links.eraseLink(legacyLink, signal)).toEqual(ok(true));

      const replayData = [allPayloadsText(anchor), allEvidenceText(anchor)];
      expect(
        [
          "Legacy refusal kept on row.",
          "req-legacy-1",
          legacyLink.principalId,
          legacyLink.forgeLogin,
          legacyLink.chatUserId,
        ].filter((value) => replayData.some((text) => text.includes(value))),
      ).toEqual([]);

      const restored = await h.fx.reopen("restore", backup);
      const restoredLinks = createSqliteChatLinkStore(restored);
      expect(await restoredLinks.findLink(legacyLink, signal)).toEqual(
        ok(undefined),
      );
      expect(
        await restoredLinks.findLink(
          {
            workspaceId: CONFIG.teamId,
            enterpriseId: CONFIG.enterpriseId,
            chatUserId: "U_ALICE",
          },
          signal,
        ),
      ).toMatchObject({ ok: true, value: { principalId: "principal-alice" } });
      using restoredDb = new Database(backup, { readonly: true });
      expect(
        restoredDb.query("SELECT receipt FROM pending_delivery").all(),
      ).toEqual([]);
      expect(
        restoredDb
          .query(
            "SELECT entity FROM event_record WHERE family = 'chat-link' AND entity = ?",
          )
          .all(chatLinkEntity(legacyLink)),
      ).toEqual([]);
    } finally {
      h.close();
    }
  });

  test("retention never copies a malformed legacy receipt into the replay log", async () => {
    const h = await setupHarness();
    try {
      const destination = `slack-action:${CONFIG.teamId}`;
      h.db.run(
        "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES ('work', ?, ?, ?, ?, NULL, ?, ?)",
        [
          `${destination}:trig-legacy-malformed`,
          "trig-legacy-malformed",
          destination,
          h.clock.wallMs(),
          JSON.stringify({
            payloadDigest: "legacy-malformed",
            admittedAtMs: h.clock.wallMs(),
          }),
          JSON.stringify({
            status: "refused",
            refusalReason: "Malformed legacy private text.",
            evidenceRev: "not-a-revision",
          }),
        ],
      );
      const reopened = await h.fx.reopen();
      const pruned = await createSqliteInteractionJournal(
        reopened,
      ).pruneSettled(
        { workspaceId: CONFIG.teamId, settledBeforeMs: h.clock.wallMs() },
        new AbortController().signal,
      );
      expect(pruned.ok).toBe(true);
      expect(
        allPayloadsText(join(h.fx.dir, "anchor.sqlite")).includes(
          "Malformed legacy private text.",
        ),
      ).toBe(false);
    } finally {
      h.close();
    }
  });

  test("recovery leaves an action pending while its acknowledgement is blocked before send", async () => {
    const h = await setupHarness();
    const enteredAck = Promise.withResolvers<void>();
    const sentAck = Promise.withResolvers<boolean>();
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
      const handling = bridge.handleInteraction(
        baseEnvelope({ interactionId: "trig-blocked-before-send" }),
        {
          ack: () => {
            enteredAck.resolve();
            return sentAck.promise;
          },
        },
      );
      try {
        await Promise.race([
          enteredAck.promise,
          handling.then(() => {
            throw new Error("interaction ended before reaching ack");
          }),
        ]);
        expect(await bridge.recoverPending()).toEqual(ok([]));
        expect(h.entries).toHaveLength(0);
        sentAck.resolve(true);
        expect((await handling).ok).toBe(true);
        expect(h.entries).toHaveLength(1);
      } finally {
        sentAck.resolve(false);
        await handling;
      }
    } finally {
      h.close();
    }
  });

  test("requires a fresh acknowledgement if a send succeeded without a durable confirmation", async () => {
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

      let ackSent = false;
      let ackCalls = 0;
      const interruptedJournal: ChatInteractionJournal = {
        ...h.journal,
        async acknowledge(input, signal) {
          ackCalls += 1;
          // Fail the post-ack confirm update after the pre-ack intent succeeded.
          if (
            input.phase === "confirm" ||
            (input.phase === undefined && ackSent)
          ) {
            return failed("store-unavailable");
          }
          return h.journal.acknowledge(input, signal);
        },
      };

      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: {
          resolveGrant: () => refuse("hub-busy", "process interrupted"),
        },
        workRequests: h.workRequests,
        journal: interruptedJournal,
      });

      const env = baseEnvelope({ interactionId: "trig-ack-window" });
      await bridge.handleInteraction(env, {
        ack: () => {
          ackSent = true;
          return true;
        },
      });
      expect(ackSent).toBe(true);
      expect(ackCalls).toBeGreaterThan(0);

      // A restart cannot distinguish this send from a crash before the frame.
      const reopened = await h.fx.reopen();
      const freshBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: createSqliteChatLinkStore(reopened),
        directory: h.directory,
        workRequests: h.workRequests,
        journal: createSqliteInteractionJournal(reopened),
      });
      expect(await freshBridge.recoverPending()).toEqual(ok([]));
      expect(h.entries).toHaveLength(0);
      expect(
        (await freshBridge.handleInteraction(env, { ack: () => true })).ok,
      ).toBe(true);
      expect(await freshBridge.recoverPending()).toEqual(ok([]));
      expect(h.entries).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  test("refuses an interaction whose acknowledgement send was never recorded once the redelivery window passes", async () => {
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
      // The ack frame reaches Slack, then the confirm update is lost.
      const interruptedJournal: ChatInteractionJournal = {
        ...h.journal,
        acknowledge: (input, signal) =>
          input.phase === "begin"
            ? h.journal.acknowledge(input, signal)
            : Promise.resolve(failed("store-unavailable")),
      };
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: {
          resolveGrant: () => refuse("hub-busy", "process interrupted"),
        },
        workRequests: h.workRequests,
        journal: interruptedJournal,
      });
      const env = baseEnvelope({ interactionId: "trig-ack-unrecorded" });
      await bridge.handleInteraction(env, { ack: () => true });

      const reopened = await h.fx.reopen();
      const freshBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: createSqliteChatLinkStore(reopened),
        directory: h.directory,
        workRequests: h.workRequests,
        journal: createSqliteInteractionJournal(reopened),
      });
      // Within the redelivery window the row waits for Slack.
      expect(await freshBridge.recoverPending()).toEqual(ok([]));
      // ADR-0022: an interrupted interaction is finished or refused, never lost.
      h.clock.stepWall(UNCONFIRMED_ACK_REFUSAL_MS + 1);
      expect(await freshBridge.recoverPending()).toMatchObject({
        ok: true,
        value: [
          {
            interactionId: env.interactionId,
            outcome: { ok: false, failure: { code: "confirmation-required" } },
          },
        ],
      });
      expect(await freshBridge.recoverPending()).toEqual(ok([]));
      // A late redelivery replays the refusal instead of running the action.
      expect(
        (await freshBridge.handleInteraction(env, { ack: () => true })).ok,
      ).toBe(false);
      expect(h.entries).toHaveLength(0);
    } finally {
      h.close();
    }
  });

  test("recovers a sent acknowledgement when the log append succeeds before the local commit is interrupted", async () => {
    let interruptNextAppend = false;
    let confirmationAppended = false;
    const h = await setupHarness((log) => ({
      ...log,
      async append(entry) {
        const result = await log.append(entry);
        if (!interruptNextAppend) return result;
        interruptNextAppend = false;
        confirmationAppended = result.ok;
        return { ok: false, code: "unavailable" };
      },
    }));
    try {
      // Put an overdue pre-send intent before the confirmation.
      const destination = `slack-action:${CONFIG.teamId}`;
      const beforeAck = h.clock.wallMs() - 1;
      h.db.run(
        "INSERT INTO pending_delivery (p, delivery_id, occurrence, destination, first_send, due_ms, arguments, receipt) VALUES ('work', ?, ?, ?, ?, ?, ?, NULL)",
        [
          `${destination}:old-intent`,
          "old-intent",
          destination,
          beforeAck,
          beforeAck,
          JSON.stringify({
            payloadDigest: "old-intent",
            admittedAtMs: beforeAck,
            ackState: "acking",
          }),
        ],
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
      const env = baseEnvelope({ interactionId: "trig-durable-ack" });
      await bridge.handleInteraction(env, {
        ack: () => {
          interruptNextAppend = true;
          return true;
        },
      });
      expect(confirmationAppended).toBe(true);
      expect(h.entries).toHaveLength(0);

      const reopened = await h.fx.reopen();
      const freshBridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: createSqliteChatLinkStore(reopened),
        directory: h.directory,
        workRequests: h.workRequests,
        journal: createSqliteInteractionJournal(reopened),
      });
      const recovered = await freshBridge.recoverPending({ limit: 2 });
      expect(recovered).toMatchObject({
        ok: true,
        value: [
          {
            interactionId: "old-intent",
            outcome: { ok: false, failure: { code: "confirmation-required" } },
          },
          { interactionId: env.interactionId, outcome: { ok: true } },
        ],
      });
      expect(await freshBridge.recoverPending()).toEqual(ok([]));
      expect(h.entries).toHaveLength(1);
    } finally {
      h.close();
    }
  });

  test("a stale revocation of a legacy link cannot overwrite its first upgraded reassignment", async () => {
    const appending = Promise.withResolvers<void>();
    const releaseAppend = Promise.withResolvers<void>();
    const h = await setupHarness((log) => ({
      ...log,
      async append(entry) {
        appending.resolve();
        await releaseAppend.promise;
        return log.append(entry);
      },
    }));
    const signal = new AbortController().signal;
    try {
      seedLegacyLink(h.db);
      const replacement = {
        workspaceId: legacyLink.workspaceId,
        enterpriseId: legacyLink.enterpriseId,
        chatUserId: legacyLink.chatUserId,
        forgeLogin: "replacement-member",
        principalId: "principal-replacement-member",
        linkedAtMs: h.clock.wallMs() + 1,
      };
      const reassigning = Promise.resolve(
        h.linkStore.upsertLink(replacement, signal),
      );
      try {
        await Promise.race([
          appending.promise,
          reassigning.then(() => {
            throw new Error("reassignment ended before append");
          }),
        ]);
        const revoking = h.linkStore.revokeLink(
          { ...legacyLink, revokedAtMs: h.clock.wallMs() + 2 },
          signal,
        );
        releaseAppend.resolve();
        expect(await reassigning).toEqual(
          ok({ ...replacement, revokedAtMs: null }),
        );
        expect(await revoking).toEqual(ok(false));
        expect(await h.linkStore.findLink(legacyLink, signal)).toEqual(
          ok({ ...replacement, revokedAtMs: null }),
        );
        const revokedAtMs = h.clock.wallMs() + 3;
        expect(
          await h.linkStore.revokeLink({ ...replacement, revokedAtMs }, signal),
        ).toEqual(ok(true));
        expect(await h.linkStore.findLink(legacyLink, signal)).toEqual(
          ok({ ...replacement, revokedAtMs }),
        );
      } finally {
        releaseAppend.resolve();
        await reassigning;
      }
    } finally {
      h.close();
    }
  });

  test("erases former principal A after A -> B -> A -> B with zero A data in recovery storage", async () => {
    const h = await setupHarness();
    const signal = new AbortController().signal;
    const sharedKey = {
      workspaceId: CONFIG.teamId,
      enterpriseId: CONFIG.enterpriseId,
      chatUserId: "U_SHARED_REASSIGN",
    };
    const alice = {
      ...sharedKey,
      forgeLogin: "alice-old",
      principalId: "principal-alice-old",
    };
    const bob = {
      ...sharedKey,
      forgeLogin: "bob-active",
      principalId: "principal-bob-active",
    };
    try {
      await h.linkStore.upsertLink(
        { ...alice, linkedAtMs: h.clock.wallMs() },
        signal,
      );
      await h.linkStore.upsertLink(
        { ...bob, linkedAtMs: h.clock.wallMs() + 10 },
        signal,
      );
      await h.linkStore.upsertLink(
        { ...alice, linkedAtMs: h.clock.wallMs() + 20 },
        signal,
      );
      await h.linkStore.upsertLink(
        { ...bob, linkedAtMs: h.clock.wallMs() + 30 },
        signal,
      );

      const backupBeforeErase = join(h.fx.dir, "backup-ab.sqlite");
      h.db.query("VACUUM INTO ?").run(backupBeforeErase);

      const erased = await h.linkStore.erasePrincipal(
        "principal-alice-old",
        signal,
      );
      expect(erased).toEqual({ ok: true, value: 1 });

      const active = await h.linkStore.findLink(sharedKey, signal);
      expect(active.ok && active.value?.principalId).toBe(
        "principal-bob-active",
      );

      const anchorPath = join(h.fx.dir, "anchor.sqlite");
      const payloads = allPayloadsText(anchorPath);
      expect(payloads).not.toContain("principal-alice-old");
      expect(payloads).not.toContain("alice-old");
      expect(payloads).not.toContain("U_SHARED_REASSIGN");
      expect(payloads).not.toContain("principal-bob-active");
      expect(payloads).not.toContain("bob-active");

      const evidence = allEvidenceText(anchorPath);
      expect(evidence).not.toContain("principal-alice-old");
      expect(evidence).not.toContain("alice-old");
      expect(evidence).toContain("principal-bob-active");

      const restored = await h.fx.reopen("restore", backupBeforeErase);
      const restoredStore = createSqliteChatLinkStore(restored);
      const restoredLink = await restoredStore.findLink(sharedKey, signal);
      expect(restoredLink.ok && restoredLink.value?.principalId).toBe(
        "principal-bob-active",
      );
    } finally {
      h.close();
    }
  });

  test("never sends Slack ack when persisting pre-ack intent fails", async () => {
    const h = await setupHarness();
    try {
      let ackSent = false;
      const failBeginJournal: ChatInteractionJournal = {
        ...h.journal,
        acknowledge: async () => failed("store-unavailable"),
      };
      const bridge = createSlackActionBridge({
        membershipVerifier: FULL_MEMBER,
        config: CONFIG,
        clock: h.clock,
        linkStore: h.linkStore,
        directory: h.directory,
        workRequests: h.workRequests,
        journal: failBeginJournal,
      });
      const outcome = await bridge.handleInteraction(
        baseEnvelope({ interactionId: "trig-begin-fails" }),
        {
          ack: () => {
            ackSent = true;
            return true;
          },
        },
      );
      expect(ackSent).toBe(false);
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.failure.code).toBe("store-unavailable");
        expect(outcome.failure.acknowledged).toBe(false);
      }
    } finally {
      h.close();
    }
  });
});
