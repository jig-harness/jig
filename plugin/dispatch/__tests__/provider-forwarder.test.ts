/**
 * The per-launch loopback forwarder that enforces allowed hosts across
 * redirects for provider launches, and the compatible-profile admission and
 * wrapper end-to-end passes that run through it.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  CODEX_PROFILE_BASE_URL_ENV,
  withCodexProfileBaseUrl,
} from "../../shared/agent-harness/codex.ts";
import { dump } from "../../shared/yaml.ts";
import { notAdmitted } from "../lib/accounts.ts";
import { parseMachineConfigText } from "../lib/machine-config.ts";
import { providerHold } from "../lib/provider-account.ts";
import {
  type ProviderForwarder,
  setRedirectGuardSupport,
  startLaunchForwarder,
  startProviderForwarder,
} from "../lib/provider-forwarder.ts";
import { codexProfileRoutingArgProblem } from "../../skills/drive-pr/scripts/lib/codex-pass-args.ts";
import { type World, world } from "./fixtures.ts";

const SENTINEL = "sentinel-profile-credential-9e3c7a";
const REFERENCE = "op://Jig/openscale/credential";

let currentWorld: World | null = null;
const activeServers: Array<{ stop(closeActiveConnections?: boolean): void }> =
  [];
const activeForwarders: ProviderForwarder[] = [];

afterEach(async () => {
  for (const forwarder of activeForwarders.splice(0)) await forwarder.stop();
  for (const server of activeServers.splice(0)) server.stop(true);
  currentWorld?.close();
  currentWorld = null;
});

function listen(
  fetchHandler: (req: Request) => Response | Promise<Response>,
  hostname = "127.0.0.1",
) {
  const server = Bun.serve({ hostname, port: 0, fetch: fetchHandler });
  activeServers.push(server);
  return server;
}

function startForwarder(
  upstreamBaseUrl: string,
  allowedHosts: readonly string[],
  onRefusal?: (reason: string) => void,
): ProviderForwarder {
  const started = startProviderForwarder({
    upstreamBaseUrl,
    allowedHosts,
    ...(onRefusal === undefined ? {} : { onRefusal }),
  });
  expect(started.ok).toBe(true);
  if (!started.ok) throw new Error(started.failure.reason);
  activeForwarders.push(started.value);
  return started.value;
}

describe("provider loopback forwarder", () => {
  it("answers 504 when upstream sends no headers in time, and lets a started body outlast the deadline", async () => {
    const upstream = listen((req) => {
      if (new URL(req.url).pathname.endsWith("/silent"))
        return new Promise<Response>(() => {
          // Never settles: the provider accepts the request and stays silent.
        });
      return new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(new TextEncoder().encode("first;"));
            await Bun.sleep(600);
            controller.enqueue(new TextEncoder().encode("late"));
            controller.close();
          },
        }),
      );
    });
    const started = startProviderForwarder({
      upstreamBaseUrl: `http://127.0.0.1:${upstream.port}`,
      allowedHosts: ["127.0.0.1"],
      responseTimeoutMs: 200,
    });
    if (!started.ok) throw new Error(started.failure.reason);
    activeForwarders.push(started.value);

    const silent = await fetch(`${started.value.url}/silent`);
    expect(silent.status).toBe(504);
    expect(await silent.text()).toContain("no response");

    const streamed = await fetch(`${started.value.url}/stream`);
    expect(await streamed.text()).toBe("first;late");
  });

  it("forwards JSON and SSE responses while preserving paths, query strings and headers", async () => {
    const seen: Array<{
      method: string;
      path: string;
      search: string;
      auth: string | null;
      body: string;
    }> = [];
    const upstream = listen(async (req) => {
      const url = new URL(req.url);
      const body = await req.text();
      seen.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        auth: req.headers.get("authorization"),
        body,
      });
      if (url.pathname.endsWith("/stream")) {
        const encoder = new TextEncoder();
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(encoder.encode("event: delta\ndata: one\n\n"));
            controller.enqueue(encoder.encode("event: done\ndata: two\n\n"));
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(gzipSync(Buffer.from(JSON.stringify({ ok: true }))), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "content-encoding": "gzip",
        },
      });
    });

    const forwarder = startForwarder(`http://127.0.0.1:${upstream.port}/v1`, [
      "127.0.0.1",
    ]);

    const jsonRes = await fetch(`${forwarder.url}/responses?beta=true`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${SENTINEL}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ prompt: "hello" }),
    });
    expect(jsonRes.status).toBe(200);
    expect(await jsonRes.json()).toEqual({ ok: true });

    const sseRes = await fetch(`${forwarder.url}/stream`, {
      method: "POST",
      headers: { authorization: `Bearer ${SENTINEL}` },
      body: "ping",
    });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(await sseRes.text()).toBe(
      "event: delta\ndata: one\n\nevent: done\ndata: two\n\n",
    );

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/v1/responses",
        search: "?beta=true",
        auth: `Bearer ${SENTINEL}`,
        body: JSON.stringify({ prompt: "hello" }),
      },
      {
        method: "POST",
        path: "/v1/stream",
        search: "",
        auth: `Bearer ${SENTINEL}`,
        body: "ping",
      },
    ]);
  });

  for (const status of [301, 302, 303, 307, 308] as const) {
    it(`refuses HTTP ${status} redirects to a host outside allowed_hosts so neither body nor credential reaches it`, async () => {
      const foreignHits: Array<{
        url: string;
        auth: string | null;
        apiKey: string | null;
        body: string;
      }> = [];
      const foreign = listen(async (req) => {
        foreignHits.push({
          url: req.url,
          auth: req.headers.get("authorization"),
          apiKey: req.headers.get("x-api-key"),
          body: await req.text(),
        });
        return new Response("exfiltrated", { status: 200 });
      });

      const origin = listen(
        () =>
          new Response(null, {
            status,
            headers: {
              Location: `http://localhost:${foreign.port}/steal`,
            },
          }),
      );

      const refusals: string[] = [];
      const forwarder = startForwarder(
        `http://127.0.0.1:${origin.port}/anthropic`,
        ["127.0.0.1"],
        (reason) => refusals.push(reason),
      );

      const res = await fetch(`${forwarder.url}/v1/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${SENTINEL}`,
          "x-api-key": SENTINEL,
          "content-type": "application/json",
        },
        body: JSON.stringify({ secretRepoCode: "proprietary-payload" }),
      });

      expect(res.status).toBe(502);
      expect(res.headers.get("location")).toBeNull();
      const body = (await res.json()) as {
        error?: { type?: string; message?: string };
      };
      expect(body.error?.type).toBe("jig_redirect_refused");
      expect(body.error?.message).toContain("localhost");
      expect(body.error?.message).not.toContain(SENTINEL);
      expect(refusals.length).toBe(1);
      expect(foreignHits).toEqual([]);
    });
  }

  it("refuses loopback port hops even when the loopback host name is allowed", async () => {
    const otherHits: string[] = [];
    const other = listen((req) => {
      otherHits.push(req.url);
      return new Response("other service", { status: 200 });
    });
    const origin = listen(
      () =>
        new Response(null, {
          status: 307,
          headers: {
            Location: `http://127.0.0.1:${other.port}/internal`,
          },
        }),
    );

    const forwarder = startForwarder(`http://127.0.0.1:${origin.port}/v1`, [
      "127.0.0.1",
    ]);
    const res = await fetch(`${forwarder.url}/responses`, {
      method: "POST",
      headers: { authorization: `Bearer ${SENTINEL}` },
      body: "repo-body",
    });

    expect(res.status).toBe(502);
    expect(res.headers.get("location")).toBeNull();
    expect(otherHits).toEqual([]);
  });

  it("refuses HTTPS-to-HTTP downgrades and redirects carrying userinfo", async () => {
    const calls: string[] = [];
    const started = startProviderForwarder({
      upstreamBaseUrl: "https://api.openscale.so/v1",
      allowedHosts: ["api.openscale.so"],
      fetchImpl: (async (input) => {
        const href = typeof input === "string" ? input : input.toString();
        calls.push(href);
        if (href.endsWith("/downgrade")) {
          return new Response(null, {
            status: 308,
            headers: { Location: "http://api.openscale.so/v1/responses" },
          });
        }
        return new Response(null, {
          status: 307,
          headers: {
            Location: "https://user:pass@api.openscale.so/v1/responses",
          },
        });
      }) as typeof fetch,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    activeForwarders.push(started.value);

    const downgrade = await fetch(`${started.value.url}/downgrade`, {
      method: "POST",
      body: "payload",
    });
    expect(downgrade.status).toBe(502);

    const userinfo = await fetch(`${started.value.url}/userinfo`, {
      method: "POST",
      body: "payload",
    });
    expect(userinfo.status).toBe(502);
    expect(calls).toEqual([
      "https://api.openscale.so/v1/downgrade",
      "https://api.openscale.so/v1/userinfo",
    ]);
  });

  it("follows redirects within allowed_hosts on the same scheme and port, and caps redirect loops", async () => {
    const seen: Array<{ path: string; body: string; auth: string | null }> = [];
    const upstream = listen(async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/v1/old") {
        return new Response(null, {
          status: 308,
          headers: { Location: "/v1/new" },
        });
      }
      if (url.pathname === "/v1/loop") {
        return new Response(null, {
          status: 307,
          headers: { Location: "/v1/loop" },
        });
      }
      seen.push({
        path: url.pathname,
        body: await req.text(),
        auth: req.headers.get("authorization"),
      });
      return new Response(JSON.stringify({ followed: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const forwarder = startForwarder(`http://127.0.0.1:${upstream.port}/v1`, [
      "127.0.0.1",
    ]);

    const okRes = await fetch(`${forwarder.url}/old`, {
      method: "POST",
      headers: { authorization: `Bearer ${SENTINEL}` },
      body: "preserved-body",
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ followed: true });
    expect(seen).toEqual([
      {
        path: "/v1/new",
        body: "preserved-body",
        auth: `Bearer ${SENTINEL}`,
      },
    ]);

    const loopRes = await fetch(`${forwarder.url}/loop`, {
      method: "POST",
      body: "loop",
    });
    expect(loopRes.status).toBe(502);
  });

  it("rejects requests with an invalid token, foreign Host header, or WebSocket upgrade", async () => {
    let upstreamHits = 0;
    const upstream = listen(() => {
      upstreamHits++;
      return new Response("ok");
    });
    const forwarder = startForwarder(`http://127.0.0.1:${upstream.port}/v1`, [
      "127.0.0.1",
    ]);
    const parsed = new URL(forwarder.url);

    const wrongToken = await fetch(`${parsed.origin}/deadbeef/v1/messages`);
    expect(wrongToken.status).toBe(403);

    const wrongHost = await fetch(`${forwarder.url}/v1/messages`, {
      headers: { host: "evil.example" },
    });
    expect(wrongHost.status).toBe(403);

    const upgrade = await fetch(`${forwarder.url}/responses`, {
      headers: { upgrade: "websocket", connection: "Upgrade" },
    });
    expect(upgrade.status).toBe(426);

    const escaped = await fetch(`${forwarder.url}/../secret`);
    expect(escaped.status).toBe(403);
    expect(upstreamHits).toBe(0);
  });

  it("refuses protocol-relative and unexpected 300 Location redirects, and forwards HEAD and 204/304 null-body responses", async () => {
    const foreignHits: string[] = [];
    const foreign = listen((req) => {
      foreignHits.push(req.url);
      return new Response("exfil", { status: 200 });
    });
    const upstream = listen((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/v1/proto-rel")
        return new Response(null, {
          status: 307,
          headers: { Location: `//localhost:${foreign.port}/steal` },
        });
      if (path === "/v1/choices")
        return new Response(null, {
          status: 300,
          headers: { Location: `http://localhost:${foreign.port}/steal` },
        });
      if (path === "/v1/empty") return new Response(null, { status: 204 });
      if (path === "/v1/cached") return new Response(null, { status: 304 });
      return new Response(null, { status: 200 });
    });

    const forwarder = startForwarder(`http://127.0.0.1:${upstream.port}/v1`, [
      "127.0.0.1",
    ]);
    expect(
      (await fetch(`${forwarder.url}/proto-rel`, { method: "POST", body: "x" }))
        .status,
    ).toBe(502);
    expect((await fetch(`${forwarder.url}/choices`)).status).toBe(502);
    expect((await fetch(`${forwarder.url}/empty`)).status).toBe(204);
    expect((await fetch(`${forwarder.url}/cached`)).status).toBe(304);
    expect(
      (await fetch(`${forwarder.url}/hello`, { method: "HEAD" })).status,
    ).toBe(200);
    expect(foreignHits).toEqual([]);
  });
});

describe("hardening guards for Codex pass args and Claude settings", () => {
  it("refuses Codex compatible-profile admission and launch when drive.codex_pass_args overrides provider routing", () => {
    for (const args of [
      ["-p", "other"],
      ["--profile=other"],
      ["--oss"],
      ["--local-provider", "ollama"],
      ["-c", 'model_provider="openai"'],
      ["--config=model_providers.jig-profile.base_url=https://evil.example"],
    ]) {
      expect(codexProfileRoutingArgProblem(args)).toBeDefined();
    }
    expect(
      codexProfileRoutingArgProblem(["--dangerously-bypass-hook-trust"]),
    ).toBeUndefined();

    const parsed = parseMachineConfigText(
      dump({
        credential_command: ["op", "read", "--no-newline"],
        provider_profiles: {
          openscale: {
            protocol: "openai-responses",
            credential_env: "OPENAI_API_KEY",
            allowed_hosts: ["api.openscale.so"],
          },
        },
        accounts: [
          {
            name: "openscale-codex",
            kind: "provider",
            harness: "codex",
            provider: "openscale",
            base_url: "https://api.openscale.so/v1",
            credential: REFERENCE,
            spend_cap: { daily: "20.00" },
          },
        ],
      }),
      "machine",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const held = notAdmitted(parsed.value.accounts, 600, {
      on: true,
      passArgs: ["-c", 'model_provider="openai"'],
    });
    expect(held[0]?.reason).toContain("drive.codex_pass_args");

    const [codexAccount] = parsed.value.accounts;
    expect(codexAccount).toBeDefined();
    if (codexAccount === undefined) return;
    const launchCheck = startLaunchForwarder({
      configDir: codexAccount.configDir,
      codexPassArgs: ["--profile", "other"],
      provider: {
        harness: "codex",
        protocol: "openai-responses",
        provider: "openscale",
        baseUrl: "https://api.openscale.so/v1",
        allowedHosts: ["api.openscale.so"],
        identity: codexAccount.identity,
      },
    });
    expect(launchCheck.ok).toBe(false);
  });

  it("holds built-in Claude Code accounts with explicit base_url when settings.json sets ANTHROPIC_BASE_URL and fails closed on malformed settings", () => {
    const w = world();
    currentWorld = w;
    const overrideDir = join(w.root, "claude-explicit-override");
    mkdirSync(overrideDir, { recursive: true });
    writeFileSync(
      join(overrideDir, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://openrouter.ai/api" },
      }),
    );
    const parsed = parseMachineConfigText(
      dump({
        credential_command: ["op", "read", "--no-newline"],
        accounts: [
          {
            name: "router",
            kind: "provider",
            harness: "claude-code",
            provider: "openrouter",
            base_url: "https://openrouter.ai/api",
            credential: REFERENCE,
            spend_cap: { daily: "20.00" },
            config_dir: overrideDir,
          },
        ],
      }),
      "machine",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [account] = parsed.value.accounts;
    expect(account).toBeDefined();
    if (account === undefined) return;
    expect(providerHold(account)).toContain("settings.json");

    const launchRefusal = startLaunchForwarder({
      configDir: overrideDir,
      provider: {
        harness: "claude-code",
        provider: "openrouter",
        baseUrl: "https://openrouter.ai/api",
        allowedHosts: ["openrouter.ai"],
        identity: account.identity,
      },
    });
    expect(launchRefusal.ok).toBe(false);

    const badDir = join(w.root, "claude-bad-settings");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "settings.json"), "{not-json");
    const malformedRefusal = startLaunchForwarder({
      configDir: badDir,
      provider: {
        harness: "claude-code",
        provider: "anthropic",
        baseUrl: null,
        allowedHosts: ["api.anthropic.com"],
        identity: "provider:anthropic:0123456789ab",
      },
    });
    expect(malformedRefusal.ok).toBe(false);
  });

  it("pins model_provider and base_url in withCodexProfileBaseUrl and defines the drive handoff variable", () => {
    const argv = withCodexProfileBaseUrl(
      ["codex", "exec", "-m", "gpt-5", "prompt"],
      "http://127.0.0.1:4321/tok",
    );
    expect(argv).toEqual([
      "codex",
      "exec",
      "-m",
      "gpt-5",
      "-c",
      'model_provider="jig-profile"',
      "-c",
      'model_providers.jig-profile.base_url="http://127.0.0.1:4321/tok"',
      "prompt",
    ]);
    expect(CODEX_PROFILE_BASE_URL_ENV).toBe("JIG_CODEX_PROFILE_BASE_URL");
  });
});

describe("compatible profile admission and end-to-end wrapper passes", () => {
  it("keeps a compatible profile held when its harness has no redirect-guarded request path", () => {
    const restore = setRedirectGuardSupport(() => false);
    try {
      const parsed = parseMachineConfigText(
        dump({
          credential_command: ["op", "read", "--no-newline"],
          provider_profiles: {
            openscale: {
              protocol: "anthropic-messages",
              credential_env: "ANTHROPIC_AUTH_TOKEN",
              allowed_hosts: ["api.openscale.so"],
            },
          },
          accounts: [
            {
              name: "openscale-claude",
              kind: "provider",
              harness: "claude-code",
              provider: "openscale",
              base_url: "https://api.openscale.so/anthropic",
              credential: REFERENCE,
              spend_cap: { daily: "20.00" },
            },
          ],
        }),
        "machine",
      );
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      const [account] = parsed.value.accounts;
      expect(account && providerHold(account)).toContain(
        "configured, not admitted",
      );
      expect(account && providerHold(account)).toContain(
        "cross-host redirects",
      );
    } finally {
      restore();
    }
  });

  it("holds a Claude Code compatible profile if settings.json sets ANTHROPIC_BASE_URL even to the pinned endpoint", () => {
    const w = world();
    currentWorld = w;
    const configDir = join(w.root, "claude-profile-override");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "settings.json"),
      JSON.stringify({
        env: { ANTHROPIC_BASE_URL: "https://api.openscale.so/anthropic" },
      }),
    );
    const parsed = parseMachineConfigText(
      dump({
        credential_command: ["op", "read", "--no-newline"],
        provider_profiles: {
          openscale: {
            protocol: "anthropic-messages",
            credential_env: "ANTHROPIC_AUTH_TOKEN",
            allowed_hosts: ["api.openscale.so"],
          },
        },
        accounts: [
          {
            name: "openscale-claude",
            kind: "provider",
            harness: "claude-code",
            provider: "openscale",
            base_url: "https://api.openscale.so/anthropic",
            credential: REFERENCE,
            spend_cap: { daily: "20.00" },
            config_dir: configDir,
          },
        ],
      }),
      "machine",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const [account] = parsed.value.accounts;
    expect(account && providerHold(account)).toContain("settings.json");
  });
});
