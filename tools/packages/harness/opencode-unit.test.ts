// Unit and gateway tests for managed OpenCode in the standalone harness:
// model selection, base URL and extra-host validation, key-file checks,
// usage/refusal parsing, OpenCode Go usage reading, and the isolated gateway.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createNetServer,
  type Server as NetServer,
} from "node:net";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  askGateway,
  type ModelHost,
} from "../../../packages/harness/src/model-gateway.ts";
import {
  createOpencodeUsageStream,
  isOpencodeGoBaseUrl,
  lookAtOpencode,
  OPENCODE_BASE_URL_ENV,
  OPENCODE_HOSTS_ENV,
  OPENCODE_KEY_FILE_ENV,
  OPENCODE_PLACEHOLDER_KEY,
  opencodeAllowedHosts,
  opencodeBaseUrlOf,
  opencodeConfigContent,
  opencodeExtraHostsOf,
  opencodeModelArg,
  opencodeProviderOf,
  opencodeStdoutRefusal,
  opencodeUsage,
  readOpencodeKey,
} from "../../../packages/harness/src/opencode.ts";
import { openOpencodeGateway } from "../../../packages/harness/src/opencode-gateway.ts";
import { toolFor } from "../../../packages/harness/src/tools.ts";

const FAKE_KEY = "test-opencode-key-not-real-0001";

function writeKeyFile(
  dir: string,
  name: string,
  contents = `${FAKE_KEY}\n`,
  mode = 0o600,
): string {
  const path = join(dir, name);
  writeFileSync(path, contents, { mode });
  chmodSync(path, mode);
  return path;
}

describe("opencode model routing and configuration", () => {
  test("selects opencode for <provider>/<model> without colliding with other tools", () => {
    expect(toolFor("opencode-go/glm-5.3")).toBe("opencode");
    expect(toolFor("openrouter/anthropic/claude-sonnet-4")).toBe("opencode");
    expect(toolFor("melious/deepseek-v3")).toBe("opencode");
    expect(toolFor("opencode-go/kimi-k3#high")).toBe("opencode");
    expect(toolFor("openai/gpt-6.2-sol")).toBe("opencode");
    expect(toolFor("anthropic/claude-sonnet-5-5")).toBe("opencode");
    expect(toolFor("google/gemini-4-neon-high")).toBe("opencode");

    expect(toolFor("claude-sonnet-5-5")).toBe("claude-code");
    expect(toolFor("gpt-6.2-sol")).toBe("codex");
    expect(toolFor("o3-mini")).toBe("codex");
    expect(toolFor("gemini-4-neon-high")).toBe("antigravity");

    expect(toolFor("opencode-go/")).toBeUndefined();
    expect(toolFor("/glm-5.3")).toBeUndefined();
    expect(toolFor("UPPER/model")).toBeUndefined();
    expect(toolFor("unknown-model")).toBeUndefined();

    expect(opencodeProviderOf("opencode-go/glm-5.3")).toBe("opencode-go");
    expect(opencodeProviderOf("openrouter/anthropic/claude-sonnet-4")).toBe(
      "openrouter",
    );
    expect(opencodeModelArg("opencode-go/glm-5.3", undefined)).toBe(
      "opencode-go/glm-5.3",
    );
    expect(opencodeModelArg("opencode-go/glm-5.3", "high")).toBe(
      "opencode-go/glm-5.3#high",
    );
    expect(opencodeModelArg("opencode-go/glm-5.3#low", "high")).toBe(
      "opencode-go/glm-5.3#high",
    );
  });

  test("validates base URL and optional extra hosts", () => {
    const go = opencodeBaseUrlOf({
      [OPENCODE_BASE_URL_ENV]: "https://opencode.ai/zen/go/v1",
    });
    expect(go.ok).toBe(true);
    if (go.ok) {
      expect(isOpencodeGoBaseUrl(go.value)).toBe(true);
      expect(opencodeAllowedHosts(go.value, [])).toEqual([
        { host: "opencode.ai", port: 443 },
      ]);
    }

    const router = opencodeBaseUrlOf({
      [OPENCODE_BASE_URL_ENV]: "https://openrouter.ai/api/v1",
    });
    expect(router.ok).toBe(true);
    if (router.ok) expect(isOpencodeGoBaseUrl(router.value)).toBe(false);

    const local = opencodeBaseUrlOf({
      [OPENCODE_BASE_URL_ENV]: "http://127.0.0.1:8787/zen/go/v1",
    });
    expect(local.ok).toBe(true);
    if (local.ok) expect(isOpencodeGoBaseUrl(local.value)).toBe(true);

    for (const bad of [
      "",
      "http://openrouter.ai/api/v1",
      "https://user:pass@opencode.ai/zen/go/v1",
      "https://opencode.ai/zen/go/v1?x=1",
      "https://opencode.ai/zen/go/v1#frag",
      "https://opencode.ai/zen/../v1",
      "https://opencode.ai/zen/%2e%2e/v1",
      " https://opencode.ai/zen/go/v1",
    ]) {
      expect(opencodeBaseUrlOf({ [OPENCODE_BASE_URL_ENV]: bad })).toMatchObject(
        { ok: false, code: "dependency-unavailable" },
      );
    }

    expect(opencodeExtraHostsOf({})).toEqual({ ok: true, value: [] });
    expect(
      opencodeExtraHostsOf({
        [OPENCODE_HOSTS_ENV]: "proxy.example:443, mirror.example:8443",
      }),
    ).toEqual({
      ok: true,
      value: [
        { host: "proxy.example", port: 443 },
        { host: "mirror.example", port: 8443 },
      ],
    });
    for (const bad of ["proxy.example", "*.example:443", "a:99999", "a:443/x"])
      expect(opencodeExtraHostsOf({ [OPENCODE_HOSTS_ENV]: bad })).toMatchObject(
        { ok: false, code: "dependency-unavailable" },
      );
  });

  test("validates key file permissions, ownership, links, and checkout boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-oc-key-"));
    try {
      const good = writeKeyFile(
        dir,
        "good.key",
        `${FAKE_KEY}\n2099-01-01T00:00:00Z\n`,
      );
      expect(readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: good })).toEqual({
        ok: true,
        value: { path: good, key: FAKE_KEY },
      });

      const loose = writeKeyFile(dir, "loose.key", `${FAKE_KEY}\n`, 0o644);
      expect(readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: loose })).toMatchObject(
        {
          ok: false,
          code: "credential-revoked",
        },
      );

      const sym = join(dir, "sym.key");
      symlinkSync(good, sym);
      expect(readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: sym })).toMatchObject({
        ok: false,
        code: "credential-revoked",
      });

      const linkedA = writeKeyFile(dir, "linked-a.key");
      const linkedB = join(dir, "linked-b.key");
      linkSync(linkedA, linkedB);
      expect(
        readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: linkedA }),
      ).toMatchObject({
        ok: false,
        code: "credential-revoked",
      });

      const empty = writeKeyFile(dir, "empty.key", "\n");
      expect(readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: empty })).toMatchObject(
        {
          ok: false,
          code: "credential-revoked",
        },
      );

      const token = "CLAUDE_CODE_OAUTH_TOKEN=of-another-account\n";
      const variable = writeKeyFile(dir, "variable.key", token);
      const refused = readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: variable });
      expect(refused).toMatchObject({ ok: false, code: "credential-revoked" });
      expect(JSON.stringify(refused)).not.toContain("of-another-account");

      const repo = join(dir, "repo");
      mkdirSync(join(repo, ".git"), { recursive: true });
      const inRepo = writeKeyFile(repo, "inside.key");
      expect(
        readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: inRepo }),
      ).toMatchObject({
        ok: false,
        code: "credential-revoked",
      });

      expect(readOpencodeKey({})).toMatchObject({
        ok: false,
        code: "credential-revoked",
      });
      expect(
        readOpencodeKey({ [OPENCODE_KEY_FILE_ENV]: "relative.key" }),
      ).toMatchObject({
        ok: false,
        code: "credential-revoked",
      });

      const cfg = JSON.parse(opencodeConfigContent("opencode-go"));
      expect(cfg.providers["opencode-go"].settings.apiKey).toBe(
        OPENCODE_PLACEHOLDER_KEY,
      );
      expect(cfg.providers["opencode-go"].settings.baseURL).toBe(
        "http://127.0.0.1:8377",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("sums step_finish token usage and classifies provider refusals", () => {
    const stdout = [
      JSON.stringify({ type: "step_start", sessionID: "ses_abc12345" }),
      JSON.stringify({
        type: "step_finish",
        part: {
          cost: 0.01,
          tokens: {
            input: 100,
            output: 30,
            reasoning: 15,
            cache: { read: 40, write: 10 },
          },
        },
      }),
      JSON.stringify({
        type: "step_finish",
        part: {
          cost: 0.02,
          tokens: {
            input: 50,
            output: 20,
            reasoning: 5,
            cache: { read: 10, write: 0 },
          },
        },
      }),
    ].join("\n");
    expect(opencodeUsage(stdout, "opencode-go/glm-5.3")).toEqual([
      {
        provider: "opencode-go",
        model: "opencode-go/glm-5.3",
        input: 150,
        output: 50,
        cacheRead: 50,
        cacheWrite: 10,
        reasoning: 20,
      },
    ]);
    expect(opencodeUsage("", "opencode-go/glm-5.3")).toBeUndefined();
    expect(
      opencodeUsage(`${stdout}\n{not json`, "opencode-go/glm-5.3"),
    ).toBeUndefined();

    expect(
      opencodeStdoutRefusal(
        JSON.stringify({
          type: "error",
          error: { type: "provider.auth", status: 401, message: "bad key" },
        }),
      ),
    ).toMatchObject({ ok: false, code: "unauthorized" });

    expect(
      opencodeStdoutRefusal(
        JSON.stringify({
          type: "error",
          error: { type: "provider.quota", status: 402, message: "empty" },
        }),
      ),
    ).toMatchObject({ ok: false, code: "budget-exhausted" });

    const limited = opencodeStdoutRefusal(
      JSON.stringify({
        type: "error",
        error: {
          type: "provider.go-limit",
          status: 429,
          retryAfterMs: 120_000,
          message: "slow down",
        },
      }),
    );
    expect(limited).toMatchObject({ ok: false, code: "budget-exhausted" });
    expect(limited?.limit?.resetsAtMs).toBeGreaterThan(Date.now());

    expect(
      opencodeStdoutRefusal(
        JSON.stringify({
          type: "error",
          error: { type: "provider.no-route", message: "missing model" },
        }),
      ),
    ).toBeUndefined();

    // Streaming usage aggregation survives >4 MiB of output between step_finish lines.
    const stream = createOpencodeUsageStream("opencode-go/glm-5.3");
    stream.write(
      `${JSON.stringify({ type: "step_finish", part: { tokens: { input: 70, output: 20, cache: { read: 10, write: 5 } } } })}\n`,
    );
    const filler = `${"x".repeat(65_536)}\n`;
    for (let i = 0; i < 80; i += 1) stream.write(filler);
    stream.write(
      `${JSON.stringify({ type: "step_finish", part: { tokens: { input: 30, output: 10, reasoning: 4, cache: { read: 5, write: 0 } } } })}\n`,
    );
    expect(stream.finish()).toEqual([
      {
        provider: "opencode-go",
        model: "opencode-go/glm-5.3",
        input: 100,
        output: 30,
        cacheRead: 15,
        cacheWrite: 5,
        reasoning: 4,
      },
    ]);
  });
});

describe("opencode gateway and limits", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jig-oc-gw-"));
  const received: {
    method: string;
    path: string;
    headers: Record<string, string>;
  }[] = [];
  let nextStatus = 200;
  let nextHeaders: Record<string, string> = {};
  let nextBody: unknown = { ok: true };
  let upstream: ReturnType<typeof Bun.serve>;
  let extraServer: NetServer;
  let blockedServer: NetServer;
  let extraPort = 0;
  let blockedPort = 0;
  let extraHits = 0;
  let blockedHits = 0;

  beforeAll(async () => {
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        received.push({
          method: req.method,
          path: `${url.pathname}${url.search}`,
          headers: Object.fromEntries(req.headers),
        });
        return Response.json(nextBody, {
          status: nextStatus,
          headers: nextHeaders,
        });
      },
    });
    extraServer = createNetServer((s) => {
      extraHits += 1;
      s.end();
    });
    blockedServer = createNetServer((s) => {
      blockedHits += 1;
      s.end();
    });
    await new Promise<void>((r) => extraServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => blockedServer.listen(0, "127.0.0.1", r));
    const ea = extraServer.address();
    const ba = blockedServer.address();
    extraPort = typeof ea === "object" && ea !== null ? ea.port : 0;
    blockedPort = typeof ba === "object" && ba !== null ? ba.port : 0;
  });

  afterAll(() => {
    upstream.stop(true);
    extraServer.close();
    blockedServer.close();
    rmSync(scratch, { recursive: true, force: true });
  });

  function sendViaSocket(
    socketPath: string,
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body = "",
  ): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ socketPath, method, path, headers }, (res) => {
        let data = "";
        res.setEncoding("utf8").on("data", (c) => {
          data += c;
        });
        res.once("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: data,
          }),
        );
      });
      req.once("error", reject);
      if (body) req.write(body);
      req.end();
    });
  }

  test("injects key on base URL requests, allows extra CONNECT hosts, and refuses all others", async () => {
    const sock = join(scratch, "model.sock");
    const baseUrl = new URL(`http://127.0.0.1:${upstream.port}/zen/go/v1`);
    const allowed: readonly ModelHost[] = opencodeAllowedHosts(baseUrl, [
      { host: "127.0.0.1", port: extraPort },
    ]);
    const opened = await openOpencodeGateway(sock, baseUrl, FAKE_KEY, allowed);
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    try {
      received.length = 0;
      nextStatus = 200;
      nextHeaders = { "set-cookie": "session=secret" };
      nextBody = { choices: [] };

      const r1 = await sendViaSocket(
        sock,
        "POST",
        "/chat/completions",
        {
          authorization: `Bearer ${OPENCODE_PLACEHOLDER_KEY}`,
          "content-type": "application/json",
        },
        "{}",
      );
      expect(r1.status).toBe(200);
      expect(r1.headers["set-cookie"]).toBeUndefined();
      expect(received.at(-1)?.path).toBe("/zen/go/v1/chat/completions");
      expect(received.at(-1)?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);

      const r2 = await sendViaSocket(
        sock,
        "POST",
        "/messages",
        {
          "x-api-key": OPENCODE_PLACEHOLDER_KEY,
          "content-type": "application/json",
        },
        "{}",
      );
      expect(r2.status).toBe(200);
      expect(received.at(-1)?.headers["x-api-key"]).toBe(FAKE_KEY);

      const r3 = await sendViaSocket(
        sock,
        "GET",
        "/models/user?output_modalities=all",
        { "x-goog-api-key": OPENCODE_PLACEHOLDER_KEY },
      );
      expect(r3.status).toBe(200);
      expect(received.at(-1)?.path).toBe(
        "/zen/go/v1/models/user?output_modalities=all",
      );
      expect(received.at(-1)?.headers["x-goog-api-key"]).toBe(FAKE_KEY);

      // Path traversal (plain and percent-encoded) and write methods other than POST/GET are refused.
      expect((await sendViaSocket(sock, "POST", "/../secret")).status).toBe(
        403,
      );
      expect(
        (await sendViaSocket(sock, "POST", "/%2e%2e/%2e%2e/other")).status,
      ).toBe(403);
      expect((await sendViaSocket(sock, "POST", "/%2E%2E/secret")).status).toBe(
        403,
      );
      expect((await sendViaSocket(sock, "DELETE", "/models")).status).toBe(403);

      // IPv6 loopback authority matches bracketed CONNECT target.
      const v6Server = createNetServer((s) => s.end());
      await new Promise<void>((r) => v6Server.listen(0, "::1", r));
      const v6Addr = v6Server.address();
      const v6Port =
        typeof v6Addr === "object" && v6Addr !== null ? v6Addr.port : 0;
      const v6Dir = mkdtempSync(join(tmpdir(), "jig-opencode-v6-"));
      const v6Sock = join(v6Dir, "v6.sock");
      const v6Base = new URL(`http://[::1]:${v6Port}/zen/go/v1`);
      const v6Opened = await openOpencodeGateway(
        v6Sock,
        v6Base,
        FAKE_KEY,
        opencodeAllowedHosts(v6Base, []),
      );
      expect(v6Opened.ok).toBe(true);
      if (v6Opened.ok) {
        try {
          expect(await askGateway(v6Sock, `[::1]:${v6Port}`, 5_000)).toBe(
            "200",
          );
          expect(await askGateway(v6Sock, `[::1]:${v6Port + 1}`, 5_000)).toBe(
            "403",
          );
        } finally {
          v6Opened.value.close();
          rmSync(v6Dir, { recursive: true, force: true });
        }
      }
      v6Server.close();

      // CONNECT admits base URL host and operator-listed host, refuses unlisted host.
      expect(await askGateway(sock, `127.0.0.1:${extraPort}`, 5_000)).toBe(
        "200",
      );
      // The tunnel is held: the host is asked only for a request addressed to it.
      expect(extraHits).toBe(0);
      expect(await askGateway(sock, `127.0.0.1:${blockedPort}`, 5_000)).toBe(
        "403",
      );
      expect(await askGateway(sock, "forge.example:443", 5_000)).toBe("403");
      expect(blockedHits).toBe(0);

      // Upstream 401 and 429 are captured as agreed refusal codes.
      nextStatus = 401;
      nextHeaders = {};
      nextBody = { error: { type: "AuthError", message: "bad key" } };
      await sendViaSocket(sock, "POST", "/chat/completions", {}, "{}");
      expect(opened.value.refusal()).toMatchObject({
        ok: false,
        code: "unauthorized",
      });

      nextStatus = 429;
      nextHeaders = { "retry-after": "90" };
      nextBody = { error: { message: "rate limited" } };
      await sendViaSocket(sock, "POST", "/chat/completions", {}, "{}");
      const limited = opened.value.refusal();
      expect(limited).toMatchObject({ ok: false, code: "budget-exhausted" });
      expect(limited?.limit?.resetsAtMs).toBeGreaterThan(Date.now());
    } finally {
      opened.value.close();
    }
  });

  test("lookAtOpencode reads OpenCode Go usage windows and answers unknown for other providers", async () => {
    const keyFile = writeKeyFile(scratch, "limits.key");
    const future = new Date(Date.now() + 3_600_000).toISOString();

    // Non-Go provider answers unknown without calling the endpoint.
    received.length = 0;
    const other = await lookAtOpencode({
      [OPENCODE_KEY_FILE_ENV]: keyFile,
      [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${upstream.port}/v1`,
    });
    expect(other.state).toBe("unknown");
    expect(received).toHaveLength(0);

    // Missing key answers credential-revoked.
    expect(
      await lookAtOpencode({
        [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${upstream.port}/zen/go/v1`,
      }),
    ).toMatchObject({ state: "credential-revoked" });

    // OpenCode Go with clear windows answers ok.
    nextStatus = 200;
    nextHeaders = {};
    nextBody = {
      usage: {
        rolling: { status: "ok", percent: 25, resetsAt: future },
        weekly: { status: "ok", percent: 10, resetsAt: future },
        monthly: { status: "ok", percent: 5, resetsAt: future },
      },
    };
    const okLook = await lookAtOpencode({
      [OPENCODE_KEY_FILE_ENV]: keyFile,
      [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${upstream.port}/zen/go/v1`,
    });
    expect(okLook.state).toBe("ok");
    expect(received.at(-1)?.path).toBe("/zen/go/v1/usage");
    expect(received.at(-1)?.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);

    // OpenCode Go with capped window answers rate-limited with resetsAtMs.
    nextBody = {
      usage: {
        rolling: { status: "rate-limited", percent: 100, resetsAt: future },
        weekly: { status: "ok", percent: 10, resetsAt: future },
        monthly: { status: "ok", percent: 5, resetsAt: future },
      },
    };
    const capped = await lookAtOpencode({
      [OPENCODE_KEY_FILE_ENV]: keyFile,
      [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${upstream.port}/zen/go/v1`,
    });
    expect(capped.state).toBe("rate-limited");
    expect(capped.resetsAtMs).toBe(Date.parse(future));

    // OpenCode Go 401 answers credential-revoked.
    nextStatus = 401;
    nextBody = { error: { type: "AuthError" } };
    expect(
      await lookAtOpencode({
        [OPENCODE_KEY_FILE_ENV]: keyFile,
        [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${upstream.port}/zen/go/v1`,
      }),
    ).toMatchObject({ state: "credential-revoked" });
  });
});
