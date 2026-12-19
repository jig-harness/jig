import { Database } from "bun:sqlite";
import { FULL_MEMBER } from "../../../core/chat/__tests__/full-member.ts";
import { describe, expect, test } from "bun:test";
import { createMemoryBreakerStore } from "../../memory-breaker-store.ts";
import { createMemoryBudget } from "../../memory-budget.ts";
import { createSqliteViewerWorkStore } from "../../viewer/sqlite-work-store.ts";
import { createMemoryActorDirectory } from "../memory-chat-links.ts";
import {
  createSqliteChatLinkStore,
  createSqliteInteractionJournal,
} from "../sqlite-chat-links.ts";
import { createSqliteDeliveryStore } from "../sqlite-delivery-store.ts";
import {
  parseSocketModeEnvelope,
  startSlackSocketModeClient,
} from "../slack-socket-mode.ts";
import { createSlackWebhookTransport } from "../slack-webhook-transport.ts";
import { createRegistry } from "../../../core/breaker-registry.ts";
import { createTimeTrust } from "../../../core/clock.ts";
import type { GovernedDependencies } from "../../../core/governed-call.ts";
import { createScriptedClock } from "../../../core/__tests__/scripted-clock.ts";
import { createSlackActionBridge } from "../../../core/chat/bridge.ts";
import { createSlackNotifier } from "../../../core/chat/notify.ts";
import { refuse, succeed } from "../../../core/viewer/ports.ts";
import {
  createWorkRequests,
  type ScopedWork,
} from "../../../core/viewer/work-requests.ts";
import { digestBytes } from "../../../recovery-log/integrity.ts";
import {
  EMPTY_RECOVERY_CHECKPOINT,
  type RecoveryEntry,
  type RecoveryFence,
  type RecoveryLogPort,
} from "../../../recovery-log/port.ts";
import { migrateHub } from "../../../storage/schema.ts";

async function waitUntil(
  check: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline)
      throw new Error("Timed out waiting for condition");
    await Bun.sleep(10);
  }
}

describe("Fake Slack end-to-end (OP-EXT-01 webhook + OP-EXT-02 Socket Mode)", () => {
  test("delivers read-only notification once over HTTP to fake Slack, handles 429 and refuses redirects", async () => {
    const received: Array<{
      headers: Record<string, string>;
      body: Record<string, unknown>;
    }> = [];
    let mode: "ok" | "rate-limit" | "redirect" = "ok";

    const fakeSlack = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === "/webhook") {
          if (mode === "rate-limit") {
            return new Response("rate_limited", {
              status: 429,
              headers: { "retry-after": "12" },
            });
          }
          if (mode === "redirect") {
            return new Response(null, {
              status: 302,
              headers: { location: "https://evil.example/steal" },
            });
          }
          const body = (await request.json()) as Record<string, unknown>;
          received.push({
            headers: Object.fromEntries(request.headers.entries()),
            body,
          });
          return new Response("ok", { status: 200 });
        }
        return new Response("not found", { status: 404 });
      },
    });

    using db = new Database(":memory:");
    migrateHub(db);
    try {
      const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
      const webhookUrl = `http://127.0.0.1:${fakeSlack.port}/webhook`;
      const registry = createRegistry([
        {
          key: "slack-default",
          scopeId: "slack-default",
          destination: webhookUrl,
          safeCheck: false,
          backoff: { baseMs: 5_000, capMs: 60_000 },
          probeLeaseMs: 10_000,
        },
      ]);
      if (!registry.ok) throw new Error("invalid registry");
      const trust = createTimeTrust(clock, {
        acceptedSkewMs: 1_000,
        settleMs: 30_000,
      });
      const governed: GovernedDependencies = {
        clock,
        store: createMemoryBreakerStore({ recoveryEpoch: 1 }),
        budget: createMemoryBudget({ capacity: 10, clock, trust }),
        registry: registry.value,
        trust,
      };
      const transport = createSlackWebhookTransport({
        allowLoopbackHttp: true,
      });
      const notifier = createSlackNotifier({
        governed,
        store: createSqliteDeliveryStore(db),
        transport,
      });

      const notice = {
        occurrence: "sample/widgets#pr:99:ready:1",
        destination: "slack-default",
        target: "PR #99",
        cause: "ready" as const,
        key: "sample/widgets PR #99 ready",
        summary: "PR #99 is ready to merge.",
        links: { pullRequest: "https://github.com/sample/widgets/pull/99" },
      };

      const first = await notifier.notify(notice);
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.value.status).toBe("delivered");
        expect(first.value.receipt.status).toBe(200);
        expect(first.value.receipt.host).toBe(`127.0.0.1:${fakeSlack.port}`);
      }
      expect(received).toHaveLength(1);
      expect(received[0]?.body.unfurl_links).toBe(false);
      expect(received[0]?.body.unfurl_media).toBe(false);
      expect("blocks" in (received[0]?.body ?? {})).toBe(false);
      expect("actions" in (received[0]?.body ?? {})).toBe(false);

      // Replay sends nothing
      const replay = await notifier.notify(notice);
      expect(replay.ok).toBe(true);
      if (replay.ok) expect(replay.value.status).toBe("already-delivered");
      expect(received).toHaveLength(1);

      // Redirect is refused (never followed)
      mode = "redirect";
      const redirected = await notifier.notify({
        ...notice,
        occurrence: "sample/widgets#pr:99:redirect:1",
      });
      expect(redirected.ok).toBe(false);
      if (!redirected.ok)
        expect(redirected.failure.code).toBe("dependency-unavailable");

      // Clear breaker then verify 429 rate-limited mapping
      await governed.store.transact("slack-default", (current) => ({
        next: { ...current, state: "closed", nextProbeAtMs: null, cause: null },
        answer: null,
      }));
      mode = "rate-limit";
      const limited = await notifier.notify({
        ...notice,
        occurrence: "sample/widgets#pr:99:limited:1",
      });
      expect(limited.ok).toBe(false);
      if (!limited.ok) expect(limited.failure.code).toBe("rate-limited");
    } finally {
      await fakeSlack.stop(true);
    }
  });

  test("connects outbound to fake Slack Socket Mode, acks interactions, deduplicates redeliveries, and refuses unlinked/wrong-scope actors", async () => {
    const appToken = "xapp-1-A0123456789-test-token";
    const acked: string[] = [];
    const ephemeralReplies: Array<Record<string, unknown>> = [];
    let socketServerPort = 0;
    let connectedSocket: Bun.ServerWebSocket<undefined> | null = null;
    const getSocket = () => connectedSocket;

    const fakeSlack = Bun.serve<undefined>({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request, server): Promise<Response | undefined> {
        const url = new URL(request.url);
        if (url.pathname === "/api/apps.connections.open") {
          if (request.headers.get("authorization") !== `Bearer ${appToken}`) {
            return Response.json({ ok: false, error: "invalid_auth" });
          }
          return Response.json({
            ok: true,
            url: `ws://127.0.0.1:${socketServerPort}/socket`,
          });
        }
        if (url.pathname === "/socket") {
          if (server.upgrade(request)) return undefined;
          return new Response("upgrade failed", { status: 400 });
        }
        if (url.pathname === "/response") {
          const body = (await request.json()) as Record<string, unknown>;
          ephemeralReplies.push(body);
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          connectedSocket = ws;
          ws.send(JSON.stringify({ type: "hello", num_connections: 1 }));
        },
        message(_ws, message) {
          const parsed = JSON.parse(String(message)) as {
            envelope_id?: string;
          };
          if (parsed.envelope_id) acked.push(parsed.envelope_id);
        },
      },
    });
    socketServerPort = fakeSlack.port ?? 0;

    using db = new Database(":memory:");
    migrateHub(db);
    db.run(
      "INSERT INTO instance_root VALUES (1, 'hub-socket-1', 1, 'manifest', 0)",
    );
    db.run(
      "INSERT INTO partition_head VALUES ('directory', 'directory', 0, NULL, NULL), ('work', 'work', 0, NULL, NULL)",
    );

    const clock = createScriptedClock({ wallMs: 1_800_000_000_000 });
    const entries: RecoveryEntry[] = [];
    let seq = 0;
    let lastDigest = EMPTY_RECOVERY_CHECKPOINT.digest;
    const fence: RecoveryFence = {
      instanceId: "hub-socket-1",
      coordinatorFenceToken: 1,
      recoveryEpoch: 1,
    };
    const recovery: RecoveryLogPort = {
      async append(input) {
        seq += 1;
        const digest = digestBytes(
          new TextEncoder().encode(`${lastDigest}:${seq}:${input.opId}`),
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
        "work-9",
        {
          repoId: "sample/widgets",
          evidenceRevision: 5,
          activeAttempt: 1,
          held: false,
          humanStopped: false,
          remainingRetries: 2,
        },
      ],
    ]);
    const workStore = createSqliteViewerWorkStore({
      database: db,
      recovery,
      fence: () => fence,
      nowMs: () => clock.wallMs(),
      withWriters: async (_signal, task) => task(),
      verifyAccess: () => succeed(undefined),
      readWork: (id) => {
        const found = works.get(id);
        return found ? succeed(found) : refuse("not-found", "Unknown work.");
      },
      applyControl: () => undefined,
      pause: () => undefined,
    });
    const linkStore = createSqliteChatLinkStore(db);
    await linkStore.upsertLink(
      {
        workspaceId: "T0123456789",
        enterpriseId: null,
        chatUserId: "U_ALICE",
        forgeLogin: "alice",
        principalId: "github:alice",
        linkedAtMs: clock.wallMs(),
      },
      AbortSignal.timeout(5_000),
    );
    const directory = createMemoryActorDirectory([
      {
        principalId: "github:alice",
        principalKind: "human",
        grantRevision: 1,
        expiresAtMs: clock.wallMs() + 60_000,
        scopeDigest: `sha256:${"c".repeat(64)}`,
        repositories: ["sample/widgets"],
        capabilities: ["work.read", "work.operate"],
        fleetScope: "none",
      },
    ]);
    const bridge = createSlackActionBridge({
      membershipVerifier: FULL_MEMBER,
      config: {
        instanceId: "hub-socket-1",
        appId: "A0123456789",
        teamId: "T0123456789",
        enterpriseId: null,
        bridgeIdentity: "jig-chat-bridge",
      },
      clock,
      linkStore,
      directory,
      workRequests: createWorkRequests(workStore, () => clock.wallMs()),
      journal: createSqliteInteractionJournal(db),
    });

    const clientResult = await startSlackSocketModeClient({
      appToken,
      apiBaseUrl: `http://127.0.0.1:${socketServerPort}/api`,
      allowLoopbackHttp: true,
      bridge,
    });
    expect(clientResult.ok).toBe(true);
    if (!clientResult.ok) return;
    const client = clientResult.value;

    try {
      await waitUntil(() => getSocket() !== null);
      const responseUrl = `http://127.0.0.1:${socketServerPort}/response`;
      const actionValue = JSON.stringify({
        kind: "work.retry",
        repoId: "sample/widgets",
        workId: "work-9",
        expectedEvidenceRevision: 5,
        reason: "Retry from Slack",
      });

      const makeInteractive = (
        envelopeId: string,
        userId: string,
        triggerId: string,
      ) =>
        JSON.stringify({
          envelope_id: envelopeId,
          type: "interactive",
          payload: {
            type: "block_actions",
            api_app_id: "A0123456789",
            trigger_id: triggerId,
            response_url: responseUrl,
            team: { id: "T0123456789" },
            user: { id: userId, team_id: "T0123456789" },
            actions: [{ action_id: "jig_work_action", value: actionValue }],
          },
        });

      // 1. Verified click
      getSocket()?.send(makeInteractive("env-ok-1", "U_ALICE", "trig-ok-1"));
      await waitUntil(
        () => acked.includes("env-ok-1") && ephemeralReplies.length >= 1,
      );

      // 2. Redelivered click (new envelope_id, same trigger_id) -> exact same receipt, still 1 recovery entry
      getSocket()?.send(makeInteractive("env-ok-2", "U_ALICE", "trig-ok-1"));
      await waitUntil(
        () => acked.includes("env-ok-2") && ephemeralReplies.length >= 2,
      );
      expect(entries).toHaveLength(1);
      expect(ephemeralReplies[0]?.text).toBe(ephemeralReplies[1]?.text);

      // 3. Unlinked actor -> refused with private reply, still 1 recovery entry
      getSocket()?.send(
        makeInteractive("env-unlinked", "U_STRANGER", "trig-unlinked"),
      );
      await waitUntil(
        () => acked.includes("env-unlinked") && ephemeralReplies.length >= 3,
      );
      expect(entries).toHaveLength(1);
      expect(String(ephemeralReplies[2]?.text)).toMatch(/unauthorized|linked/i);

      // 4. Slash command `/jig hold` over Socket Mode -> one checked Hub request, deduplicated on redelivery
      const makeSlash = (envelopeId: string, triggerId: string) =>
        JSON.stringify({
          envelope_id: envelopeId,
          type: "slash_commands",
          payload: {
            api_app_id: "A0123456789",
            team_id: "T0123456789",
            user_id: "U_ALICE",
            trigger_id: triggerId,
            response_url: responseUrl,
            command: "/jig",
            text: "hold sample/widgets work-9 5 emergency freeze",
          },
        });
      getSocket()?.send(makeSlash("env-slash-1", "trig-slash-1"));
      await waitUntil(
        () => acked.includes("env-slash-1") && ephemeralReplies.length >= 4,
      );
      getSocket()?.send(makeSlash("env-slash-2", "trig-slash-1"));
      await waitUntil(
        () => acked.includes("env-slash-2") && ephemeralReplies.length >= 5,
      );
      expect(entries).toHaveLength(2);
      expect(ephemeralReplies[3]?.text).toBe(ephemeralReplies[4]?.text);

      // 5. Disconnect frame triggers clean outbound reconnect without opening any server socket
      const previousSocket = getSocket();
      previousSocket?.send(
        JSON.stringify({ type: "disconnect", reason: "refresh_requested" }),
      );
      await waitUntil(
        () => getSocket() !== null && getSocket() !== previousSocket,
      );
    } finally {
      await client.stop();
      await fakeSlack.stop(true);
    }
  });

  test("pins response_url against arbitrary HTTPS SSRF and enforces /jig slash command validation", async () => {
    const forbiddenSlash = parseSocketModeEnvelope({
      envelope_id: "env-other-cmd",
      type: "slash_commands",
      payload: {
        api_app_id: "A0123456789",
        team_id: "T0123456789",
        user_id: "U_ALICE",
        command: "/other",
        text: "hold sample/widgets work-9 5 reason",
      },
    });
    expect(forbiddenSlash).toBeNull();

    const acked: string[] = [];
    const diagnostics: Array<{ phase: string; code: string }> = [];
    const fetchedUrls: string[] = [];
    let ssrfPort = 0;
    let activeSocket: Bun.ServerWebSocket<undefined> | null = null;
    const getActiveSocket = () => activeSocket;

    const fakeSlack = Bun.serve<undefined>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server): Response | undefined {
        const url = new URL(req.url);
        if (url.pathname === "/api/apps.connections.open") {
          return Response.json({
            ok: true,
            url: `ws://127.0.0.1:${ssrfPort}/ws`,
          });
        }
        if (url.pathname === "/ws") {
          if (server.upgrade(req)) return undefined;
          return new Response("upgrade failed", { status: 400 });
        }
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open(ws) {
          activeSocket = ws;
        },
        message(_ws, raw) {
          const parsed = JSON.parse(String(raw)) as { envelope_id?: string };
          if (typeof parsed.envelope_id === "string") {
            acked.push(parsed.envelope_id);
          }
        },
      },
    });
    ssrfPort = fakeSlack.port ?? 0;

    const db = new Database(":memory:");
    migrateHub(db);
    db.run(
      "INSERT INTO instance_root VALUES (1, 'hub-ssrf-1', 1, 'manifest', 0)",
    );
    db.run(
      "INSERT INTO partition_head VALUES ('directory', 'directory', 0, NULL, NULL), ('work', 'work', 0, NULL, NULL)",
    );
    const clock = createScriptedClock({ wallMs: 1_700_000_000_000 });
    let seq = 0;
    let lastDigest = EMPTY_RECOVERY_CHECKPOINT.digest;
    const fence: RecoveryFence = {
      instanceId: "hub-ssrf-1",
      coordinatorFenceToken: 1,
      recoveryEpoch: 1,
    };
    const recovery: RecoveryLogPort = {
      async append(input) {
        seq += 1;
        const digest = digestBytes(
          new TextEncoder().encode(`${lastDigest}:${seq}:${input.opId}`),
        );
        lastDigest = digest;
        return { ok: true, value: { seq, digest } };
      },
      async readTail() {
        return {
          ok: true,
          value: { entries: [], head: { seq, digest: lastDigest } },
        };
      },
    };
    const linkStore = createSqliteChatLinkStore(db);
    await linkStore.upsertLink(
      {
        workspaceId: "T0123456789",
        enterpriseId: null,
        chatUserId: "U_ALICE",
        forgeLogin: "alice",
        principalId: "principal-alice",
        linkedAtMs: clock.wallMs(),
      },
      new AbortController().signal,
    );
    const workStore = createSqliteViewerWorkStore({
      database: db,
      recovery,
      fence: () => fence,
      nowMs: () => clock.wallMs(),
      withWriters: async (_s, task) => task(),
      verifyAccess: () => succeed(undefined),
      readWork: () =>
        succeed({
          repoId: "sample/widgets",
          evidenceRevision: 5,
          activeAttempt: null,
          held: false,
          humanStopped: false,
          remainingRetries: 3,
        }),
      applyControl: () => undefined,
      pause: () => undefined,
    });
    const bridge = createSlackActionBridge({
      membershipVerifier: FULL_MEMBER,
      config: {
        instanceId: "hub-ssrf-1",
        appId: "A0123456789",
        teamId: "T0123456789",
        enterpriseId: null,
        bridgeIdentity: "jig-chat-bridge",
      },
      clock,
      linkStore,
      directory: createMemoryActorDirectory([
        {
          principalId: "principal-alice",
          principalKind: "human",
          grantRevision: 1,
          expiresAtMs: clock.wallMs() + 60_000,
          scopeDigest: `sha256:${"c".repeat(64)}`,
          repositories: ["sample/widgets"],
          capabilities: ["work.read", "work.operate"],
          fleetScope: "none",
        },
      ]),
      workRequests: createWorkRequests(workStore, () => clock.wallMs()),
      journal: createSqliteInteractionJournal(db),
    });

    const wrappedFetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input.toString();
        fetchedUrls.push(url);
        return fetch(input, init);
      },
      { preconnect: fetch.preconnect },
    ) as typeof fetch;
    const clientResult = await startSlackSocketModeClient({
      appToken: "xapp-test",
      apiBaseUrl: `http://127.0.0.1:${ssrfPort}/api`,
      allowLoopbackHttp: true,
      bridge,
      fetchImpl: wrappedFetch,
      onDiagnostic: (event) => diagnostics.push(event),
    });
    expect(clientResult.ok).toBe(true);
    if (!clientResult.ok) return;

    try {
      await waitUntil(() => getActiveSocket() !== null);
      // 1. Disallowed HTTPS host in response_url must NOT be fetched (SSRF guard).
      getActiveSocket()?.send(
        JSON.stringify({
          envelope_id: "env-ssrf-1",
          type: "interactive",
          payload: {
            type: "block_actions",
            api_app_id: "A0123456789",
            trigger_id: "trig-ssrf-1",
            response_url: "https://169.254.169.254/latest/meta-data",
            team: { id: "T0123456789" },
            user: { id: "U_ALICE", team_id: "T0123456789" },
            actions: [
              {
                action_id: "jig_work_action",
                value: JSON.stringify({
                  kind: "work.retry",
                  repoId: "sample/widgets",
                  workId: "work-9",
                  expectedEvidenceRevision: 5,
                }),
              },
            ],
          },
        }),
      );
      await waitUntil(
        () =>
          acked.includes("env-ssrf-1") &&
          diagnostics.some((d) => d.code === "disallowed-response-url"),
      );
      expect(fetchedUrls.some((url) => url.includes("169.254.169.254"))).toBe(
        false,
      );

      // 2. Malformed /jig slash frame emits invalid-envelope diagnostic and acks envelope_id.
      getActiveSocket()?.send(
        JSON.stringify({
          envelope_id: "env-bad-slash",
          type: "slash_commands",
          payload: {
            api_app_id: "A0123456789",
            team_id: "T0123456789",
            user_id: "U_ALICE",
            command: "/jig",
            text: "unknown-verb",
          },
        }),
      );
      await waitUntil(
        () =>
          acked.includes("env-bad-slash") &&
          diagnostics.some((d) => d.code === "invalid-envelope"),
      );
    } finally {
      await clientResult.value.stop();
      await fakeSlack.stop(true);
    }
  });
});
