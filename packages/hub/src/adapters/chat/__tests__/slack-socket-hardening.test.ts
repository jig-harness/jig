import { describe, expect, test } from "bun:test";
import type { SlackActionBridge } from "../../../core/chat/bridge.ts";
import { startSlackSocketModeClient } from "../slack-socket-mode.ts";

const bridge = {
  handleInteraction: async () => ({ ok: true }),
  recoverPending: async () => ({ ok: true, value: [] }),
  pruneExpired: async () => ({ ok: true, value: 0 }),
} as unknown as SlackActionBridge;
const TOKEN = "xapp-1-A0123456789-test-token";

async function waitUntil(check: () => boolean, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await Bun.sleep(10);
  }
}

describe("Slack Socket Mode endpoint policy", () => {
  test("never sends the app token to a non-Slack API host", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: string) => {
      calls.push(String(url));
      return Response.json({ ok: true, url: "wss://wss-primary.slack.com/x" });
    }) as unknown as typeof fetch;
    const result = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: "https://internal.example/api",
      fetchImpl,
    });
    expect(result.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  test("refuses a returned socket URL outside Slack's domains", async () => {
    const fetchImpl = (async () =>
      Response.json({
        ok: true,
        url: "wss://internal.example/socket",
      })) as unknown as typeof fetch;
    const result = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      fetchImpl,
    });
    expect(result.ok).toBe(false);
  });
});

describe("Slack Socket Mode connection resilience", () => {
  function fakeSlack(failOpens: number) {
    let opens = 0;
    let sockets = 0;
    let current: Bun.ServerWebSocket<undefined> | null = null;
    const server: ReturnType<typeof Bun.serve<undefined>> =
      Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, srv) {
          const url = new URL(request.url);
          if (url.pathname === "/api/apps.connections.open") {
            opens += 1;
            if (opens > 1 && opens <= 1 + failOpens)
              return new Response("down", { status: 503 });
            return Response.json({
              ok: true,
              url: `ws://127.0.0.1:${server.port}/socket`,
            });
          }
          if (srv.upgrade(request)) return undefined;
          return new Response("no", { status: 400 });
        },
        websocket: {
          open(ws) {
            sockets += 1;
            current = ws;
          },
          message() {
            // Frames from the client are not needed here.
          },
        },
      });
    return {
      server,
      opens: () => opens,
      sockets: () => sockets,
      dropSocket: () => current?.close(),
    };
  }

  test("keeps retrying with pacing after a transient reconnect failure", async () => {
    const slack = fakeSlack(2);
    const handle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: `http://127.0.0.1:${slack.server.port}/api`,
      allowLoopbackHttp: true,
      reconnectDelayMs: 5,
    });
    try {
      expect(handle.ok).toBe(true);
      await waitUntil(() => slack.sockets() === 1);
      slack.dropSocket();
      await waitUntil(() => slack.sockets() === 2);
      expect(slack.opens()).toBe(4);
    } finally {
      if (handle.ok) await handle.value.stop();
      slack.server.stop(true);
    }
  });

  test("stops after a bounded number of attempts and reports it", async () => {
    const slack = fakeSlack(1_000);
    const events: string[] = [];
    const handle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: `http://127.0.0.1:${slack.server.port}/api`,
      allowLoopbackHttp: true,
      reconnectDelayMs: 1,
      maxReconnectAttempts: 3,
      onDiagnostic: (e) => events.push(`${e.phase}:${e.code}`),
    });
    try {
      expect(handle.ok).toBe(true);
      if (!handle.ok) return;
      expect(handle.value.status()).toEqual({ state: "connected" });
      await waitUntil(() => slack.sockets() === 1);
      slack.dropSocket();
      const closed = await handle.value.closed;
      expect(closed).toEqual({
        state: "failed",
        reason: "reconnect-exhausted",
      });
      expect(handle.value.status()).toEqual({
        state: "failed",
        reason: "reconnect-exhausted",
      });
      expect(events).toContain("connect:reconnect-exhausted");
      expect(slack.opens()).toBe(4);
    } finally {
      if (handle.ok) await handle.value.stop();
      slack.server.stop(true);
    }
  });

  test("exposes terminal unauthorized failure status and clean stopped status", async () => {
    let opens = 0;
    const socketRef: { ws: Bun.ServerWebSocket<undefined> | null } = {
      ws: null,
    };
    const server: ReturnType<typeof Bun.serve<undefined>> =
      Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, srv) {
          if (new URL(request.url).pathname === "/api/apps.connections.open") {
            opens += 1;
            if (opens > 1) return new Response("denied", { status: 401 });
            return Response.json({
              ok: true,
              url: `ws://127.0.0.1:${server.port}/socket`,
            });
          }
          if (srv.upgrade(request)) return undefined;
          return new Response("no", { status: 400 });
        },
        websocket: {
          open(ws) {
            socketRef.ws = ws;
          },
          message() {
            // Not needed here.
          },
        },
      });
    const handle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: `http://127.0.0.1:${server.port}/api`,
      allowLoopbackHttp: true,
      reconnectDelayMs: 1,
    });
    try {
      expect(handle.ok).toBe(true);
      if (!handle.ok) return;
      expect(handle.value.status()).toEqual({ state: "connected" });
      await waitUntil(() => socketRef.ws !== null);
      socketRef.ws?.close();
      const closed = await handle.value.closed;
      expect(closed).toEqual({ state: "failed", reason: "unauthorized" });
      expect(handle.value.status()).toEqual({
        state: "failed",
        reason: "unauthorized",
      });
    } finally {
      if (handle.ok) await handle.value.stop();
      server.stop(true);
    }

    const cleanSlack = fakeSlack(0);
    const cleanHandle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: `http://127.0.0.1:${cleanSlack.server.port}/api`,
      allowLoopbackHttp: true,
    });
    try {
      expect(cleanHandle.ok).toBe(true);
      if (!cleanHandle.ok) return;
      expect(cleanHandle.value.status()).toEqual({ state: "connected" });
      await cleanHandle.value.stop();
      expect(cleanHandle.value.status()).toEqual({ state: "stopped" });
      expect(await cleanHandle.value.closed).toEqual({ state: "stopped" });
    } finally {
      cleanSlack.server.stop(true);
    }
  });

  test("an endpoint that opens and closes at once is retried with a bound", async () => {
    let opens = 0;
    const events: string[] = [];
    const server: ReturnType<typeof Bun.serve<undefined>> =
      Bun.serve<undefined>({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request, srv) {
          if (new URL(request.url).pathname !== "/api/apps.connections.open")
            return srv.upgrade(request) ? undefined : new Response("no");
          opens += 1;
          return Response.json({
            ok: true,
            url: `ws://127.0.0.1:${server.port}/socket`,
          });
        },
        websocket: {
          open: (ws) => ws.close(),
          message() {
            // Frames from the client are not needed here.
          },
        },
      });
    const handle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge,
      apiBaseUrl: `http://127.0.0.1:${server.port}/api`,
      allowLoopbackHttp: true,
      reconnectDelayMs: 1,
      maxReconnectAttempts: 3,
      onDiagnostic: (event) => events.push(`${event.phase}:${event.code}`),
    });
    try {
      await waitUntil(() => events.includes("connect:reconnect-exhausted"));
      await Bun.sleep(50);
      expect(opens).toBe(4);
    } finally {
      if (handle.ok) await handle.value.stop();
      server.stop(true);
    }
  });

  test("a start that fails leaves no reconnect running behind it", async () => {
    let opens = 0;
    const server: ReturnType<typeof Bun.serve> = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        if (new URL(request.url).pathname !== "/api/apps.connections.open")
          return new Response("no upgrade", { status: 400 });
        opens += 1;
        return Response.json({
          ok: true,
          url: `ws://127.0.0.1:${server.port}/socket`,
        });
      },
    });
    const events: string[] = [];
    try {
      const result = await startSlackSocketModeClient({
        appToken: TOKEN,
        bridge,
        apiBaseUrl: `http://127.0.0.1:${server.port}/api`,
        allowLoopbackHttp: true,
        reconnectDelayMs: 1,
        maxReconnectAttempts: 2,
        onDiagnostic: (event) => events.push(`${event.phase}:${event.code}`),
      });
      expect(result.ok).toBe(false);
      // A stray loop would ask for a second socket URL at once.
      await Bun.sleep(100);
      expect(opens).toBe(1);
      expect(events.filter((event) => event.startsWith("disconnect"))).toEqual(
        [],
      );
    } finally {
      server.stop(true);
    }
  });

  test("a socket that never completes its handshake fails startup instead of hanging", async () => {
    const silent = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {
          // Accepts the TCP connection and never answers the handshake.
        },
        open() {
          // No upgrade response is ever written.
        },
      },
    });
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        Response.json({ ok: true, url: `ws://127.0.0.1:${silent.port}/s` }),
    });
    try {
      const result = await Promise.race([
        startSlackSocketModeClient({
          appToken: TOKEN,
          bridge,
          apiBaseUrl: `http://127.0.0.1:${api.port}/api`,
          allowLoopbackHttp: true,
          handshakeTimeoutMs: 100,
        }),
        Bun.sleep(3_000).then(() => "hung" as const),
      ]);
      expect(result).not.toBe("hung");
      if (result !== "hung") expect(result.ok).toBe(false);
    } finally {
      silent.stop(true);
      api.stop(true);
    }
  });

  test("runs recovery and retention loops on startup and periodically until stopped", async () => {
    const slack = fakeSlack(0);
    let recoveryCalls = 0;
    let retentionCalls = 0;
    let inFlightAfterStop = false;
    let stopped = false;
    const lifecycleBridge = {
      handleInteraction: async () => ({ ok: true }),
      recoverPending: async () => {
        if (stopped) inFlightAfterStop = true;
        recoveryCalls += 1;
        return { ok: true, value: [] };
      },
      pruneExpired: async () => {
        if (stopped) inFlightAfterStop = true;
        retentionCalls += 1;
        return { ok: true, value: 0 };
      },
    } as unknown as SlackActionBridge;
    const handle = await startSlackSocketModeClient({
      appToken: TOKEN,
      bridge: lifecycleBridge,
      apiBaseUrl: `http://127.0.0.1:${slack.server.port}/api`,
      allowLoopbackHttp: true,
      recoveryIntervalMs: 10,
      retentionIntervalMs: 15,
    });
    try {
      expect(handle.ok).toBe(true);
      if (!handle.ok) return;
      await waitUntil(() => recoveryCalls >= 2 && retentionCalls >= 2);
      await handle.value.stop();
      stopped = true;
      expect(handle.value.status()).toEqual({ state: "stopped" });
      expect(inFlightAfterStop).toBe(false);
    } finally {
      if (handle.ok) await handle.value.stop();
      slack.server.stop(true);
    }
  });
});
