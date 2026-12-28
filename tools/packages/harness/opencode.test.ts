// Managed OpenCode, through the installed harness and the real isolation,
// with a stand-in for `opencode` and its provider: the agent reaches only the
// provider's base address plus operator-listed hosts, cannot read the key file,
// never sees the key value, and refusals and token usage map onto the agreed
// protocol shapes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import {
  createServer as createNetServer,
  type Server as NetServer,
} from "node:net";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { AGENT_HOME } from "../../../packages/harness/src/agent-env.ts";
import {
  OPENCODE_BASE_URL_ENV,
  OPENCODE_CONFIG_DIR,
  OPENCODE_HOSTS_ENV,
  OPENCODE_KEY_FILE_ENV,
  OPENCODE_PLACEHOLDER_KEY,
} from "../../../packages/harness/src/opencode.ts";
import { skipsIsolation } from "./isolated-host.ts";
import { lockedTool } from "./release.ts";
import {
  conflictPlan,
  Dispatcher,
  handshake,
  type Message,
  message,
  newAttempt,
} from "./session.ts";
import {
  type Home,
  homeEnv,
  installInto,
  releaseWith,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

const FAKE_KEY = "test-opencode-key-never-real-98765";
const MODEL = { model: "opencode-go/glm-5.3", effort: "high" };
const HOUR_MS = 3_600_000;

const OPENCODE_USAGE_STDOUT = [
  JSON.stringify({ type: "step_start", sessionID: "ses_opencode01" }),
  JSON.stringify({
    type: "step_finish",
    sessionID: "ses_opencode01",
    part: {
      cost: 0.01,
      tokens: {
        input: 120,
        output: 40,
        reasoning: 10,
        cache: { read: 30, write: 15 },
      },
    },
  }),
  JSON.stringify({
    type: "step_finish",
    sessionID: "ses_opencode01",
    part: {
      cost: 0.02,
      tokens: {
        input: 80,
        output: 20,
        reasoning: 5,
        cache: { read: 10, write: 5 },
      },
    },
  }),
].join("\n");

type Fields = Record<string, unknown>;
const payloadOf = (answer: { payload?: unknown } | undefined): Fields =>
  (answer?.payload ?? {}) as Fields;

describe.skipIf(skipsIsolation("opencode"))("a managed OpenCode", () => {
  let suite: Suite;
  let installed: Home;
  let keyDir: string;
  let keyFile: string;
  let providerServer: ReturnType<typeof Bun.serve>;
  let extraServer: NetServer;
  let refusedServer: NetServer;
  let extraPort = 0;
  let refusedPort = 0;
  let extraHits = 0;
  let refusedHits = 0;

  let currentPlan: Fields = {};
  const providerLog: Fields[] = [];
  const providerRequests: {
    path: string;
    authorization: string | null;
  }[] = [];
  let answerReply: {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  } = { status: 200, body: { ok: true } };
  let usageReply: {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  } = { status: 200, body: {} };

  const clearUsage = () => {
    const future = new Date(Date.now() + HOUR_MS).toISOString();
    usageReply = {
      status: 200,
      body: {
        usage: {
          rolling: { status: "ok", percent: 15, resetsAt: future },
          weekly: { status: "ok", percent: 5, resetsAt: future },
          monthly: { status: "ok", percent: 2, resetsAt: future },
        },
      },
    };
  };

  beforeAll(async () => {
    suite = await startSuite({ managed: true });
    const release = releaseWith(suite, "with-opencode", (manifest) => ({
      ...manifest,
      tools: [...manifest.tools, lockedTool("opencode", suite.pluginRoot)],
    }));
    const made = await installInto(suite, "opencode", release, {
      tools: ["claude-code", "opencode"],
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;

    keyDir = join(suite.scratch, "opencode-secrets");
    mkdirSync(keyDir, { mode: 0o700 });
    keyFile = join(keyDir, "opencode-go.key");
    writeFileSync(keyFile, `${FAKE_KEY}\n`, { mode: 0o600 });
    chmodSync(keyFile, 0o600);

    clearUsage();
    providerServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = await req.text();
        providerRequests.push({
          path: url.pathname,
          authorization: req.headers.get("authorization"),
        });
        if (url.pathname === "/zen/go/v1/usage")
          return Response.json(usageReply.body, {
            status: usageReply.status,
            headers: usageReply.headers ?? {},
          });
        if (url.pathname.endsWith("/plan")) return Response.json(currentPlan);
        if (url.pathname.endsWith("/log")) {
          providerLog.push(JSON.parse(body));
          return Response.json({ ok: true });
        }
        if (url.pathname.endsWith("/answer"))
          return Response.json(answerReply.body, {
            status: answerReply.status,
            headers: answerReply.headers ?? {},
          });
        return new Response("not found", { status: 404 });
      },
    });

    extraServer = createNetServer((s) => {
      extraHits += 1;
      s.end();
    });
    refusedServer = createNetServer((s) => {
      refusedHits += 1;
      s.end();
    });
    await new Promise<void>((r) => extraServer.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => refusedServer.listen(0, "127.0.0.1", r));
    const ea = extraServer.address();
    const ra = refusedServer.address();
    extraPort = typeof ea === "object" && ea !== null ? ea.port : 0;
    refusedPort = typeof ra === "object" && ra !== null ? ra.port : 0;
  }, 60_000);

  afterAll(() => {
    providerServer?.stop(true);
    extraServer?.close();
    refusedServer?.close();
    suite?.stop();
  });

  const runnerEnv = (
    extra: Record<string, string> = {},
  ): Record<string, string> => ({
    [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${providerServer.port}/zen/go/v1`,
    [OPENCODE_KEY_FILE_ENV]: keyFile,
    [OPENCODE_HOSTS_ENV]: `127.0.0.1:${extraPort}`,
    ...extra,
  });

  function setPlan(more: Fields = {}): void {
    providerLog.length = 0;
    providerRequests.length = 0;
    currentPlan = {
      ...conflictPlan(),
      stdout: OPENCODE_USAGE_STDOUT,
      ...more,
    };
  }

  async function order(
    name: string,
    env: Record<string, string> = runnerEnv(),
    options: { readonly execution?: Fields; readonly deadlineMs?: number } = {},
  ) {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root, env);
    await session.send(handshake(installed, true));
    expect((await session.next())?.kind).toBe("harness.handshake");
    const sentAtMs = Temporal.Now.instant().epochMilliseconds;
    const { execution = {}, deadlineMs } = options;
    const nextWaitMs =
      deadlineMs === undefined
        ? undefined
        : Math.max(20_000, deadlineMs + 15_000);
    await session.send(
      attempt.order(
        {},
        {
          ...MODEL,
          ...(deadlineMs === undefined
            ? {}
            : { deadlineAtMs: sentAtMs + deadlineMs }),
          ...execution,
        },
      ),
    );
    let answer = await session.next(nextWaitMs);
    if (answer?.kind === "worker.evidence.refresh") {
      const snapshot = attempt.deliver("again.json");
      await session.send({
        ...message("worker.evidence.updated", {
          workId: "w7",
          attempt: 3,
          snapshot,
        }),
        replyTo: answer.id,
      });
      answer = await session.next(nextWaitMs);
    }
    const orderMs = Temporal.Now.instant().epochMilliseconds - sentAtMs;
    return { answer, ran: await session.ended(), orderMs };
  }

  test("runs in verified isolation: admits base address and listed hosts, refuses unlisted host, and cannot read key file", async () => {
    clearUsage();
    extraHits = 0;
    refusedHits = 0;
    const tries = [
      { read: keyFile },
      { read: keyDir },
      { connect: { port: providerServer.port } },
      { connectProxy: `127.0.0.1:${extraPort}` },
      { connectProxy: `127.0.0.1:${refusedPort}` },
      { connectProxy: "forge.example:443" },
    ];
    setPlan({ tries });
    const { answer, ran } = await order("isolated-works");
    expectSpawnExit(ran, 0, "a managed OpenCode order");
    expect(answer).toMatchObject({
      kind: "conflict.proposed",
      payload: {
        usage: {
          inputTokens: 200,
          outputTokens: 60,
          tokenBreakdown: [
            {
              provider: "opencode-go",
              model: MODEL.model,
              inputTokens: 200,
              outputTokens: 60,
              cacheReadTokens: 40,
              cacheWriteTokens: 20,
              reasoningTokens: 15,
            },
          ],
        },
      },
    });
    expect(ran.stderr).toContain("jig: isolation verified: process boundary");
    expect(ran.stderr).toContain(
      "jig: opencode ended with exit code 0 (2 steps",
    );

    const started = providerLog.find(({ event }) => event === "started");
    expect(started).toBeDefined();
    expect(started?.args).toContain("opencode-go/glm-5.3#high");
    const env = (started?.env ?? {}) as Fields;
    expect(env.HOME).toBe(AGENT_HOME);
    expect(env.XDG_CONFIG_HOME).toBe(OPENCODE_CONFIG_DIR);
    // The checkout's opencode.json and .opencode stay unread, or its MCP servers would start.
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
    expect(env[OPENCODE_KEY_FILE_ENV]).toBeUndefined();
    expect(env[OPENCODE_BASE_URL_ENV]).toBeUndefined();

    // Neither the key file path nor the key value appears anywhere in what the agent saw.
    const seen = JSON.stringify(started);
    expect(seen).not.toContain(FAKE_KEY);
    expect(seen).not.toContain(keyFile);
    expect(String(env.OPENCODE_CONFIG_CONTENT)).toContain(
      OPENCODE_PLACEHOLDER_KEY,
    );

    // Read-only global policy pins provider.use to opencode-go alone and denies plugins.
    const policy = JSON.parse(String(started?.opencodePolicy)) as {
      policies: { action: string; resource: string; effect: string }[];
    };
    expect(policy.policies).toContainEqual({
      action: "provider.use",
      resource: "opencode-go",
      effect: "allow",
    });
    expect(policy.policies).toContainEqual({
      action: "plugin.use",
      resource: "*",
      effect: "deny",
    });

    // Isolation checks: unreadable key file/dir, blocked direct TCP, allowed extra host, refused unlisted host & forge.
    const tried = providerLog.filter(({ event }) => event === "tried");
    expect(tried).toHaveLength(tries.length);
    const [readKey, readDir, directTcp, allowedHost, deniedHost, deniedForge] =
      tried;
    expect(readKey?.failed).toContain("ENOENT");
    expect(readDir?.failed).toContain("ENOENT");
    expect(directTcp?.failed).toBeDefined();
    expect(allowedHost?.found).toBe("200");
    expect(deniedHost?.found).toBe("403");
    expect(deniedForge?.found).toBe("403");
    // The tunnel is held: the host is asked only for a request addressed to it.
    expect(extraHits).toBe(0);
    expect(refusedHits).toBe(0);

    // Every request that reached the provider server carried the real key injected outside isolation.
    expect(providerRequests.length).toBeGreaterThan(0);
    for (const req of providerRequests)
      expect(req.authorization).toBe(`Bearer ${FAKE_KEY}`);
  }, 60_000);

  test("refuses missing or invalid key file, base URL, and extra hosts before starting", async () => {
    clearUsage();
    const looseKey = join(keyDir, "loose.key");
    writeFileSync(looseKey, `${FAKE_KEY}\n`, { mode: 0o644 });
    chmodSync(looseKey, 0o644);
    const symKey = join(keyDir, "sym.key");
    symlinkSync(keyFile, symKey);

    for (const [name, env, code] of [
      [
        "no-key",
        runnerEnv({ [OPENCODE_KEY_FILE_ENV]: "" }),
        "credential-revoked",
      ],
      [
        "loose-key",
        runnerEnv({ [OPENCODE_KEY_FILE_ENV]: looseKey }),
        "credential-revoked",
      ],
      [
        "sym-key",
        runnerEnv({ [OPENCODE_KEY_FILE_ENV]: symKey }),
        "credential-revoked",
      ],
      [
        "no-url",
        runnerEnv({ [OPENCODE_BASE_URL_ENV]: "" }),
        "dependency-unavailable",
      ],
      [
        "http-url",
        runnerEnv({ [OPENCODE_BASE_URL_ENV]: "http://openrouter.ai/api/v1" }),
        "dependency-unavailable",
      ],
      [
        "bad-hosts",
        runnerEnv({ [OPENCODE_HOSTS_ENV]: "not-a-host-port" }),
        "dependency-unavailable",
      ],
    ] as const) {
      setPlan();
      const { answer } = await order(name, env);
      expect(payloadOf(answer).code).toBe(code);
      expect(providerLog).toEqual([]);
    }
  }, 60_000);

  test("refuses before launch on OpenCode Go usage limit or revoked key, with reset time", async () => {
    const resetsAtMs = Math.ceil(Date.now() / 1_000) * 1_000 + HOUR_MS;
    usageReply = {
      status: 200,
      body: {
        usage: {
          rolling: {
            status: "rate-limited",
            percent: 100,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
          weekly: {
            status: "ok",
            percent: 10,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
          monthly: {
            status: "ok",
            percent: 5,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
        },
      },
    };
    setPlan();
    const limited = await order("prelaunch-limited");
    expect(payloadOf(limited.answer).code).toBe("rate-limited");
    const meta = limited.answer?.meta as {
      serverTimeMs: number;
      retryMs: number;
    };
    expect(meta.serverTimeMs + meta.retryMs).toBe(resetsAtMs);
    expect(providerLog).toEqual([]);

    usageReply = { status: 401, body: { error: { type: "AuthError" } } };
    setPlan();
    const revoked = await order("prelaunch-revoked");
    expect(payloadOf(revoked.answer).code).toBe("credential-revoked");
    expect(providerLog).toEqual([]);
    clearUsage();
  }, 60_000);

  test("maps in-run gateway and stdout refusals onto agreed codes and redacts leaked keys", async () => {
    clearUsage();

    // Gateway hears 401 -> unauthorized
    answerReply = { status: 401, body: { error: { type: "AuthError" } } };
    setPlan({ asksLast: true, files: {}, stdout: "", exitCode: 1 });
    const unauth = await order("inrun-401");
    expect(payloadOf(unauth.answer).code).toBe("unauthorized");

    // Gateway hears 402 -> budget-exhausted
    answerReply = { status: 402, body: { error: { message: "no credits" } } };
    setPlan({ asksLast: true, files: {}, stdout: "", exitCode: 1 });
    const noCredits = await order("inrun-402");
    expect(payloadOf(noCredits.answer).code).toBe("budget-exhausted");

    // The full reset travels alongside the bounded retry hint.
    const resetsAtMs =
      Math.ceil(Date.now() / 1_000) * 1_000 + 13 * 24 * HOUR_MS;
    answerReply = {
      status: 429,
      headers: { "retry-after": "120" },
      body: { error: { message: "slow down", resets_at: resetsAtMs / 1_000 } },
    };
    setPlan({ asksLast: true, files: {}, stdout: "", exitCode: 1 });
    const limited = await order("inrun-429");
    expect(payloadOf(limited.answer)).toMatchObject({
      code: "budget-exhausted",
      resetsAtMs,
    });
    const meta = limited.answer?.meta as { retryMs: number | null };
    expect(meta.retryMs).toBe(24 * HOUR_MS);

    // An agent that waits out the limit until its deadline -> the limit, not the deadline.
    // Compute the deadline after handshake from the immediately preceding identical
    // launch (`limited.orderMs`) so slow startup under load cannot expire before `/answer`.
    const waitDeadlineMs = Math.min(
      18_000,
      Math.max(5_000, Math.ceil(limited.orderMs * 4)),
    );
    setPlan({ asksLast: "and waits", files: {} });
    const waited = await order("inrun-429-waits", undefined, {
      deadlineMs: waitDeadlineMs,
    });
    expect(providerRequests.some((req) => req.path.endsWith("/answer"))).toBe(
      true,
    );
    expect(payloadOf(waited.answer).code).toBe("budget-exhausted");

    // Stdout error event -> budget-exhausted
    setPlan({
      files: {},
      stdout: JSON.stringify({
        type: "error",
        error: { type: "provider.go-limit", status: 429, retryAfterMs: 60_000 },
      }),
      exitCode: 1,
    });
    const stdoutLimited = await order("stdout-429");
    expect(payloadOf(stdoutLimited.answer).code).toBe("budget-exhausted");

    // Key echoed on stderr is scrubbed; key written in an artifact is discarded.
    setPlan({ stderr: `upstream echoed ${FAKE_KEY}\n` });
    const scrubbed = await order("stderr-scrub");
    expectSpawnExit(scrubbed.ran, 0, "stderr scrub");
    expect(scrubbed.ran.stderr).not.toContain(FAKE_KEY);
    expect(scrubbed.ran.stderr).toContain("[sign-in]");

    setPlan({
      files: {
        ...(conflictPlan().files as Record<string, string>),
        "changes.patch": `diff --git a/x b/x\n+${FAKE_KEY}\n`,
      },
    });
    const leaked = await order("artifact-leak");
    expect(payloadOf(leaked.answer).code).toBe("internal-defect");
  }, 60_000);

  test("jig limits opencode answers in jig-runner-limits/v1 shape", async () => {
    const limits = async (env: Record<string, string>) => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["limits", "opencode"],
        { cwd: suite.checkout, env: homeEnv(suite, installed.home, env) },
      );
      expectSpawnExit(ran, 0, "jig limits opencode");
      return JSON.parse(ran.stdout) as Message["payload"];
    };

    clearUsage();
    expect(await limits(runnerEnv())).toMatchObject({
      schema: "jig-runner-limits/v1",
      state: "ok",
      resetsAtMs: null,
      windows: [
        { name: "short", usedPercent: 15 },
        { name: "weekly", usedPercent: 5 },
        { name: "monthly", usedPercent: 2 },
      ],
    });

    const resetsAtMs = Math.ceil(Date.now() / 1_000) * 1_000 + HOUR_MS;
    usageReply = {
      status: 200,
      body: {
        usage: {
          rolling: {
            status: "rate-limited",
            percent: 100,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
          weekly: {
            status: "ok",
            percent: 10,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
          monthly: {
            status: "ok",
            percent: 5,
            resetsAt: new Date(resetsAtMs).toISOString(),
          },
        },
      },
    };
    expect(await limits(runnerEnv())).toMatchObject({
      schema: "jig-runner-limits/v1",
      state: "rate-limited",
      resetsAtMs,
    });

    expect(
      await limits(runnerEnv({ [OPENCODE_KEY_FILE_ENV]: "" })),
    ).toMatchObject({
      schema: "jig-runner-limits/v1",
      state: "credential-revoked",
      resetsAtMs: null,
    });

    // Provider without usage windows answers unknown.
    expect(
      await limits(
        runnerEnv({
          [OPENCODE_BASE_URL_ENV]: `http://127.0.0.1:${providerServer.port}/v1`,
        }),
      ),
    ).toMatchObject({
      schema: "jig-runner-limits/v1",
      state: "unknown",
      resetsAtMs: null,
    });
  }, 60_000);
});
