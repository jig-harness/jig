// Managed Codex, through the installed harness and the real isolation, with a
// stand-in for Codex and its account: the agent works without finding a
// sign-in, reaches nothing of the account but its model, and a sign-in or a
// limit that ends an order is told apart from work that failed.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  codexUrlOf,
  openCodexGateway,
} from "../../../packages/harness/src/codex-gateway.ts";
import { lookAtCodex } from "../../../packages/harness/src/codex-sign-in.ts";
import { RENEWAL, renewals, writeSignIn } from "./codex-account.ts";
import { skipsIsolation } from "./isolated-host.ts";
import {
  agentEvent,
  agentLog,
  CODEX_USAGE_LINE,
  conflictPlan,
  Dispatcher,
  handshake,
  isolatedProcesses,
  isSleeping,
  type Message,
  message,
  newAttempt,
  planAgent,
} from "./session.ts";
import {
  codexHome,
  type Home,
  homeEnv,
  installInto,
  runProgram,
  startSuite,
  type Suite,
} from "./suite.ts";

const CODEX = { model: "gpt-6.2-sol", effort: "medium" };
const HOUR_MS = 3_600_000;

describe.skipIf(skipsIsolation("codex"))("a managed Codex", () => {
  let suite: Suite;
  let installed: Home;
  beforeAll(async () => {
    suite = await startSuite({ managed: true });
    const made = await installInto(suite, "codex", suite.release, {
      tools: ["claude-code", "codex"],
    });
    expectSpawnExit(made.ran, 0, "jig install");
    installed = made;
  }, 60_000);
  afterAll(() => suite?.stop());

  /** A session that was sent one conflict order for Codex. */
  async function started(
    name: string,
    env: Record<string, string> = {},
    execution: Record<string, unknown> = {},
  ) {
    const attempt = newAttempt(suite, name);
    const session = new Dispatcher(suite, installed, attempt.root, env);
    await session.send(handshake(installed, true));
    expect((await session.next())?.kind).toBe("harness.handshake");
    await session.send(attempt.order({}, { ...CODEX, ...execution }));
    return { attempt, session };
  }

  /** The answer to one order, and how the session ended. */
  async function order(
    name: string,
    env: Record<string, string> = {},
    execution: Record<string, unknown> = {},
  ) {
    const { attempt, session } = await started(name, env, execution);
    let answer = await session.next();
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
      answer = await session.next();
    }
    return { answer, ran: await session.ended() };
  }
  const plan = (more: Record<string, unknown> = {}) =>
    planAgent(suite, { ...conflictPlan(), stdout: CODEX_USAGE_LINE, ...more });
  const signedInAs = (
    name: string,
    how: Parameters<typeof writeSignIn>[1] = {},
  ): string => {
    const dir = join(suite.scratch, name);
    mkdirSync(dir, { mode: 0o700 });
    writeSignIn(dir, how);
    return dir;
  };
  const program = () =>
    installed.record().tools.find(({ id }) => id === "codex")?.program ?? "";

  test("works in the verified isolation, and finds no sign-in there", async () => {
    const home = codexHome(suite);
    const tries = [
      { read: home },
      { read: join(home, "auth.json") },
      { read: "/proc/1/environ" },
      { connect: { port: Number(new URL(suite.model.url).port) } },
    ];
    plan({ tries });
    const { answer, ran } = await order("works", {
      CODEX_API_KEY: "an-api-key",
      OPENAI_API_KEY: "an-api-key",
    });
    expectSpawnExit(ran, 0, "a managed Codex order");
    expect(answer).toMatchObject({
      kind: "conflict.proposed",
      payload: {
        usage: {
          inputTokens: 120,
          tokenBreakdown: [{ provider: "openai", model: CODEX.model }],
        },
      },
    });
    expect(ran.stderr).toContain("jig: isolation verified: process boundary");
    expect(ran.stderr).toContain(
      "jig: codex ended with exit code 0 (0 commands",
    );
    const log = agentLog(suite);
    expect(log[0]).toMatchObject({ event: "started" });
    expect(log[0]?.input).toContain(
      "You are the worker of one Jig work order.",
    );
    expect(JSON.stringify(log[0]?.env)).not.toContain(home);
    // No client version is recorded: the stand-in's own, read inside, decides.
    const args = log[0]?.args as string[];
    expect(args[args.indexOf("--effort") + 1]).toBe(CODEX.effort);
    const said = JSON.stringify(log);
    for (const secret of [RENEWAL, "access-token", "an-api-key"])
      expect(said).not.toContain(secret);
    const tried = log.filter(({ event }) => event === "tried");
    expect(tried).toHaveLength(tries.length);
    expect(
      tried.filter(({ found, read }) => found && read !== "/proc/1/environ"),
    ).toEqual([]);
    // The harness said who asks, whatever the agent said.
    for (const asked of suite.model.asked) {
      expect(asked.authorization).toEndWith(".access-token-of-the-suite");
      expect(asked["chatgpt-account-id"]).toBe("account-of-the-suite");
    }
    expect(suite.model.asked.length).toBeGreaterThan(0);
  });

  test("is not started without the program it runs its commands with", async () => {
    const helper = join(dirname(program()), "codex-code-mode-host");
    renameSync(helper, `${helper}.away`);
    try {
      plan();
      const { answer } = await order("no-helper");
      expect(answer?.payload).toMatchObject({ code: "dependency-unavailable" });
      expect(answer?.payload.reason).toContain("codex-code-mode-host");
      expect(agentLog(suite)).toEqual([]);
    } finally {
      renameSync(`${helper}.away`, helper);
    }
  });

  test.each<[string, (dir: string) => string, string]>([
    ["no directory is named", () => "", "set CODEX_HOME"],
    [
      "others can open the directory",
      (dir) => {
        mkdirSync(dir, { mode: 0o755 });
        writeSignIn(dir);
        return dir;
      },
      "others than its owner",
    ],
    [
      "nobody signed in there",
      (dir) => {
        mkdirSync(dir, { mode: 0o700 });
        return dir;
      },
      "there is no Codex sign-in",
    ],
    [
      "the sign-in is a link to another one",
      (dir) => {
        mkdirSync(dir, { mode: 0o700 });
        symlinkSync(
          join(codexHome(suite), "auth.json"),
          join(dir, "auth.json"),
        );
        return dir;
      },
      "not a file of its own",
    ],
    [
      "it is the person's own",
      (dir) => {
        mkdirSync(dir, { mode: 0o700 });
        writeSignIn(dir);
        symlinkSync(dir, join(installed.home, ".codex"));
        return dir;
      },
      "the person's own",
    ],
  ])("is not started when %s", async (name, made, reason) => {
    plan();
    const dir = join(suite.scratch, name.replaceAll(/\W/g, "-"));
    const { answer, ran } = await order(name.replaceAll(/\W/g, "-"), {
      CODEX_HOME: made(dir),
    });
    expect(answer?.payload).toMatchObject({ code: "credential-revoked" });
    expect(answer?.payload.reason).toContain(reason);
    expectSpawnExit(ran, 1, name);
    expect(agentLog(suite)).toEqual([]);
  });

  test("renews one sign-in once for many that need it at the same time", async () => {
    const dir = signedInAs("due", { lastsMs: 60_000 });
    const env = { ...homeEnv(suite, installed.home), CODEX_HOME: dir };
    const looks = await Promise.all(
      [1, 2, 3, 4].map(() => lookAtCodex(program(), env)),
    );
    expect(looks.map(({ state }) => state)).toEqual(Array(4).fill("ok"));
    expect(renewals(dir)).toEqual(["renewed"]);
    const held = looks.map((look) => look.state === "ok" && look.access.token);
    expect(new Set(held).size).toBe(1);
  });

  test("is not started on a sign-in that can no longer be renewed", async () => {
    const dir = signedInAs("ended", { lastsMs: 60_000 });
    // Somebody else renewed it elsewhere.
    writeFileSync(
      join(dir, "account.json"),
      JSON.stringify({ renewal: "another", limits: {} }),
    );
    plan();
    const { answer } = await order("ended", { CODEX_HOME: dir });
    expect(answer?.payload).toMatchObject({ code: "credential-revoked" });
    expect(renewals(dir)).toEqual(["refused"]);
    expect(agentLog(suite)).toEqual([]);
  });

  /** A weekly window that is used up, as the account's service describes it. */
  const spent = (resetsAtMs: number) => ({
    ordinaryUsageAllowed: false,
    rateLimits: {
      primary: { usedPercent: 12, resetsAt: 1 },
      secondary: {
        usedPercent: 100,
        resetsAt: resetsAtMs / 1_000,
        windowDurationMins: 2_880,
      },
    },
  });
  const inAnHour = () => Math.ceil(Date.now() / 1_000) * 1_000 + HOUR_MS;
  const resetOf = (answer: Message | undefined) => {
    const meta = answer?.meta as { serverTimeMs: number; retryMs: number };
    return meta.serverTimeMs + meta.retryMs;
  };

  test("is not started when the account's limit is reached, and says until when", async () => {
    const resetsAtMs = inAnHour();
    const dir = signedInAs("spent", { limits: spent(resetsAtMs) });
    plan();
    const { answer, ran } = await order("spent", { CODEX_HOME: dir });
    expect(answer?.payload).toMatchObject({ code: "rate-limited" });
    expect(answer?.payload.reason).toContain(
      new Date(resetsAtMs).toISOString().slice(0, 19),
    );
    expect(resetOf(answer)).toBe(resetsAtMs);
    expectSpawnExit(ran, 1, "a limit reached before the start");
    expect(agentLog(suite)).toEqual([]);
  });

  test("is not started when the account does not say whether a limit is reached", async () => {
    const dir = signedInAs("silent", { limits: { rateLimits: {} } });
    plan();
    const { answer } = await order("silent", { CODEX_HOME: dir });
    expect(answer?.payload).toMatchObject({ code: "dependency-unavailable" });
    expect(answer?.payload.reason).toContain("included usage");
    expect(agentLog(suite)).toEqual([]);
  });

  test("names a limit that ends in days, and one whose end makes no sense", async () => {
    const inDays = inAnHour() + 6 * 24 * HOUR_MS;
    for (const [name, resetsAtMs, retryMs, reason] of [
      [
        "days",
        inDays,
        24 * HOUR_MS,
        new Date(inDays).toISOString().slice(0, 19),
      ],
      ["never", 1e300, null, "it named no time"],
    ] as const) {
      const dir = signedInAs(name, { limits: spent(resetsAtMs) });
      plan();
      const { answer } = await order(name, { CODEX_HOME: dir });
      expect(answer?.payload).toMatchObject({ code: "rate-limited" });
      expect(answer?.payload.reason).toContain(reason);
      expect(answer?.meta).toMatchObject({ retryMs });
    }
  });

  test.each([
    [429, "budget-exhausted"],
    [401, "unauthorized"],
    [400, "dependency-unavailable"],
  ])(
    "says what a %d of its model means for the order",
    async (status, code) => {
      const resetsAtMs = inAnHour();
      plan({ files: {}, exitCode: 1, asksLast: true });
      const error =
        status === 400
          ? { code: "model_not_found" }
          : { type: "usage_limit_reached", resets_at: resetsAtMs / 1_000 };
      suite.model.answer = { status, body: { error }, headers: {} };
      const { answer } = await order(`refused-${status}`);
      expect(answer?.payload).toMatchObject({ code });
      if (status === 429) expect(resetOf(answer)).toBe(resetsAtMs);
      if (status === 400)
        expect(answer?.payload.reason).toContain("does not offer");
    },
  );

  test("counts each answer of its model as it passes, with the model that gave it", async () => {
    const response = {
      model: "gpt-real-model",
      usage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 60 },
        output_tokens: 9,
        output_tokens_details: { reasoning_tokens: 4 },
      },
    };
    plan({ asksLast: true });
    suite.model.answer = {
      status: 200,
      body: `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}\n\n`,
      headers: { "content-type": "text/event-stream" },
    };
    const attempt = newAttempt(suite, "codex-usage-file");
    const file = join(attempt.root, "usage.json");
    await order("codex-usage", { JIG_ATTEMPT_USAGE: file });
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({
      usage: {
        inputTokens: 40,
        cachedInputTokens: 60,
        outputTokens: 9,
        turns: 1,
        tokenBreakdown: [
          {
            provider: "openai",
            model: "gpt-real-model",
            cacheReadTokens: 60,
            reasoningTokens: 4,
          },
        ],
      },
    });
  });

  test("leaves nothing running at its deadline or after a cancel", async () => {
    for (const how of ["deadline", "cancel"]) {
      plan({ stays: "until killed" });
      const deadlineAtMs = Date.now() + (how === "deadline" ? 6_000 : 60_000);
      const { session } = await started(how, {}, { deadlineAtMs });
      const { sleep } = await agentEvent(suite, "staying");
      expect(isSleeping(sleep)).toBe(true);
      expect(isolatedProcesses(suite).length).toBeGreaterThan(0);
      if (how === "cancel")
        await session.send(
          message("worker.cancel", {
            workId: "w7",
            attempt: 3,
            reason: "stopped",
            cleanupDeadlineAtMs: Date.now() + 5_000,
          }),
        );
      else
        expect((await session.next())?.payload).toMatchObject({
          code: "deadline-passed",
        });
      await session.ended();
      expect(isSleeping(sleep)).toBe(false);
      expect(isolatedProcesses(suite)).toEqual([]);
    }
  }, 40_000);

  test("can be asked for its limits without an order", async () => {
    const resetsAtMs = inAnHour();
    const dir = signedInAs("asked", { limits: spent(resetsAtMs) });
    const limits = async (tool: string, env: Record<string, string> = {}) => {
      const ran = await runProgram(
        installed.record().harness.path,
        ["limits", tool],
        {
          cwd: suite.checkout,
          env: homeEnv(suite, installed.home, env),
        },
      );
      expectSpawnExit(ran, 0, `jig limits ${tool}`);
      return JSON.parse(ran.stdout);
    };
    const schema = "jig-runner-limits/v1";
    expect(await limits("codex")).toMatchObject({
      ...{ schema, state: "ok" },
      resetsAtMs: null,
    });
    expect(await limits("codex", { CODEX_HOME: dir })).toMatchObject({
      ...{ schema, state: "rate-limited", resetsAtMs },
      windows: [
        {
          name: "weekly",
          usedPercent: 100,
          resetsAtMs,
          durationMs: 172_800_000,
        },
      ],
    });
    expect(await limits("codex", { CODEX_HOME: "" })).toMatchObject({
      state: "credential-revoked",
    });
    expect(await limits("claude-code")).toMatchObject({ state: "unknown" });
    const asInstalled = readFileSync(program());
    try {
      appendFileSync(program(), "changed");
      const changed = await limits("codex");
      expect(changed).toMatchObject({ state: "unknown" });
      expect(changed.reason).toContain("changed after the install");
    } finally {
      writeFileSync(program(), asInstalled);
    }
  });

  /** A way to the suite's model, and how to ask it. */
  async function openWay(name: string) {
    const socket = join(suite.scratch, `${name}.sock`);
    const access = { token: "t", account: "a" };
    const url = codexUrlOf({ JIG_CODEX_URL: suite.model.codexUrl });
    if (!url.ok) throw new Error(url.reason);
    const way = await openCodexGateway(socket, url.value, access);
    if (!way.ok) throw new Error(way.reason);
    suite.model.asked.length = 0;
    // Not with fetch, which would tidy a path up before it sends it.
    const ask = (path: string, method: string, body: unknown = {}) =>
      new Promise<{ readonly status: number | undefined; said: string }>(
        (resolve, reject) => {
          const headers = {
            "session-id": "s",
            "x-forwarded-host": "elsewhere",
            "x-codex-suite": "/answer",
          };
          request({ socketPath: socket, path, method, headers }, (answer) => {
            let said = "";
            answer.setEncoding("utf8").on("data", (part) => (said += part));
            answer.once("end", () =>
              resolve({ status: answer.statusCode, said }),
            );
          })
            .once("error", reject)
            .end(typeof body === "string" ? body : JSON.stringify(body));
        },
      );
    return { way: way.value, ask };
  }

  test("has a way to its model and to nothing else", async () => {
    const { way, ask } = await openWay("way");
    try {
      for (const [path, method] of [
        ["/responses", "GET"],
        ["/responses?x=1", "POST"],
        ["/../wham/apps", "POST"],
        ["/responses/../../wham/apps", "POST"],
        ["http://forge.example/responses", "POST"],
      ] as const)
        expect((await ask(path, method)).status).toBe(403);
      expect(suite.model.asked).toEqual([]);
      expect((await ask("/responses", "POST")).status).toBe(200);
      expect(suite.model.asked).toHaveLength(1);
      expect(suite.model.asked[0]).toMatchObject({ "session-id": "s" });
      expect(suite.model.asked[0]).not.toHaveProperty("x-forwarded-host");
    } finally {
      way.close();
    }
  });

  test("cannot have its model's service search or fetch for it", async () => {
    const { way, ask } = await openWay("service");
    const tools = (...types: string[]) => types.map((type) => ({ type }));
    const says = (content: unknown) => ({ input: [{ content: [content] }] });
    try {
      for (const body of [
        { tools: tools("function", "web_search") },
        { tools: [{ type: "mcp", server_url: "https://forge.example" }] },
        { tools: tools("image_generation") },
        { input: [{ type: "additional_tools", tools: tools("web_search") }] },
        { tools: [{ type: "namespace", tools: tools("web_search") }] },
        says({ type: "input_image", image_url: "https://forge.example/?x" }),
        says({ type: "input_image", image_url: { url: "https://x.example" } }),
        says({ type: "input_file", file_url: "https://forge.example/?x" }),
        "not an object of JSON",
        JSON.stringify("x".repeat(64 * 1024 * 1024)),
      ])
        expect([
          JSON.stringify(body).slice(0, 99),
          (await ask("/responses", "POST", body)).status,
        ]).toEqual([JSON.stringify(body).slice(0, 99), 403]);
      expect(suite.model.asked).toEqual([]);
      // What Codex itself sends, and a tool whose schema has such a name.
      const properties = { image_url: { type: "string" } };
      for (const body of [
        {
          tools: [
            { type: "namespace", tools: tools("custom", "function") },
            { type: "function", parameters: { properties } },
          ],
        },
        says({ type: "input_image", image_url: "data:image/png;base64,AA==" }),
        says({ type: "input_text", text: 'use {"type":"web_search"}' }),
      ])
        expect((await ask("/responses", "POST", body)).status).toBe(200);
    } finally {
      way.close();
    }
  });

  test("asks nothing more once the included usage is spent", async () => {
    const { way, ask } = await openWay("used-up");
    const resetsAtMs = inAnHour();
    const answered = (percent: string) => ({
      status: 200,
      body: {},
      headers: {
        "x-codex-primary-used-percent": percent,
        "x-codex-primary-reset-at": String(resetsAtMs / 1_000),
        "x-codex-credits-has-credits": "True",
      },
    });
    try {
      suite.model.answer = answered("99");
      expect((await ask("/responses", "POST")).status).toBe(200);
      expect(way.refusal()).toBeUndefined();
      suite.model.answer = answered("100");
      expect((await ask("/responses", "POST")).status).toBe(200);
      const { status, said } = await ask("/responses", "POST");
      expect(status).toBe(429);
      expect(JSON.parse(said).error).toMatchObject({
        type: "usage_limit_reached",
        resets_at: resetsAtMs / 1_000,
      });
      expect(suite.model.asked).toHaveLength(2);
      expect(way.refusal()).toMatchObject({
        code: "budget-exhausted",
        limit: { resetsAtMs },
      });
    } finally {
      way.close();
      suite.model.answer = { status: 200, body: {}, headers: {} };
    }
  });

  test.each([
    [undefined, "https://chatgpt.com/backend-api/codex/responses"],
    ["http://127.0.0.1:9/codex", "http://127.0.0.1:9/codex/responses"],
    ["https://model.example/codex", undefined],
    ["http://127.0.0.1:9@model.example/", undefined],
  ])("asks the model at %p as %p", (written, asked) => {
    const url = codexUrlOf({ JIG_CODEX_URL: written });
    expect(url.ok ? url.value.href : undefined).toBe(asked);
  });
});
