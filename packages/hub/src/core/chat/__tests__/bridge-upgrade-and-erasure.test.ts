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
import { createSlackActionBridge } from "../bridge.ts";
import type { ChatInteractionJournal } from "../bridge-types.ts";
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

describe("OP-EXT-02 upgrade compatibility, ack recovery window, and chat-link erasure", () => {
  test("replays, prunes, and erases main-format settled Slack journal rows after upgrade", async () => {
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

      const reopened = await h.fx.reopen();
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

      // Erase removes the legacy done row matched via inline attribution.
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
    } finally {
      h.close();
    }
  });

  test("recovers an accepted action when the post-ack journal update is interrupted", async () => {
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

      let ackReachedSlack = false;
      let ackCalls = 0;
      const interruptedJournal: ChatInteractionJournal = {
        ...h.journal,
        async acknowledge(input, signal) {
          ackCalls += 1;
          // Fail the post-ack confirm update after the pre-ack intent succeeded.
          if (
            input.phase === "confirm" ||
            (input.phase === undefined && ackReachedSlack)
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
          ackReachedSlack = true;
          return true;
        },
      });
      expect(ackReachedSlack).toBe(true);
      expect(ackCalls).toBeGreaterThan(0);

      // Fresh bridge after restart recovers and executes the accepted action once.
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
      const recovered = await freshBridge.recoverPending();
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.value).toHaveLength(1);
      expect(recovered.value[0]?.interactionId).toBe("trig-ack-window");
      expect(recovered.value[0]?.outcome.ok).toBe(true);
      expect(h.entries).toHaveLength(1);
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
